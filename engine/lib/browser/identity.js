// Browser identities: one dedicated browser profile per project, org and
// test user (persona).
//
// A browser profile holds cookies, and a cookie is a login. So a profile is
// never shared: not with the person's own browser, not between two clients,
// not between two orgs of one client, not between two users of one org.
//
//   <ORGTOMO_HOME>/browser/<project id>/<identity id>/      the profile folder
//   <ORGTOMO_HOME>/browser/<project id>/<identity id>/orgtomo-identity.json
//
// The marker file says which project, org and user the folder was made for.
// Before a profile is opened the marker is compared with the store. A folder
// that carries another project, another org or another user is a leak: it is
// not opened. When an org name starts to mean another org or another user, the
// old profile is retired and its folder is removed, so old cookies are never
// carried into the new org.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineSchema, openStore, hasStore, newId } from '../store.js';
import { orgtomoHome, projectOf, canonical } from '../scope.js';
import { nowIso, readJson, fail } from '../util.js';

defineSchema('browser', 1, `
CREATE TABLE IF NOT EXISTS browser_identities (
  id TEXT PRIMARY KEY, org_name TEXT NOT NULL, persona TEXT NOT NULL DEFAULT '', org_id TEXT NOT NULL, principal TEXT,
  status TEXT NOT NULL, created_at TEXT NOT NULL, last_login_at TEXT, last_verified_at TEXT, retired_at TEXT, reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS browser_identity_active ON browser_identities (org_name, persona) WHERE status = 'active';
CREATE TABLE IF NOT EXISTS journeys (
  id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, assertion_digest TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'authored', healed_from INTEGER, heal TEXT, body TEXT NOT NULL, registered_at TEXT NOT NULL, registered_by TEXT,
  PRIMARY KEY (id, version)
);
CREATE TABLE IF NOT EXISTS journey_runs (
  id TEXT PRIMARY KEY, journey TEXT NOT NULL, version INTEGER NOT NULL, ticket TEXT, org TEXT NOT NULL, persona TEXT NOT NULL DEFAULT '',
  job TEXT, state TEXT NOT NULL, outcome TEXT, step INTEGER NOT NULL DEFAULT 0, receipt TEXT, context TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS journey_runs_state ON journey_runs (state);
CREATE TABLE IF NOT EXISTS browser_image_approvals (digest TEXT PRIMARY KEY, approved_at TEXT NOT NULL, source TEXT, note TEXT);
`);

export const browserDb = (root) => openStore(root).use('browser');
export const MARKER = 'orgtomo-identity.json';
const id15 = (v) => String(v || '').slice(0, 15);

/** Folders where a person's own browser keeps its profiles. A dedicated profile is never inside one of them. */
export function personalBrowserRoots(home = os.homedir(), env = process.env) {
  const mac = ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium', 'Microsoft Edge', 'BraveSoftware', 'Firefox', 'Arc'].map((p) => path.join(home, 'Library', 'Application Support', p));
  const linux = ['google-chrome', 'google-chrome-beta', 'chromium', 'microsoft-edge', 'BraveSoftware'].map((p) => path.join(home, '.config', p)).concat([path.join(home, '.mozilla'), path.join(home, 'snap', 'chromium')]);
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const win = ['Google\\Chrome\\User Data', 'Chromium\\User Data', 'Microsoft\\Edge\\User Data', 'BraveSoftware'].map((p) => path.join(local, ...p.split('\\')));
  return [...mac, ...linux, ...win];
}

/** Where the profiles of this project live. */
export const profileRoot = (root) => path.join(orgtomoHome(), 'browser', projectOf(root).projectId);
const within = (base, p) => p === base || p.startsWith(base + path.sep);

/**
 * Refuse a profile folder that is not one of this project's own dedicated
 * folders. Symbolic links are resolved first, so a link cannot point a
 * dedicated name at a person's own browser profile.
 */
export function assertDedicated(root, dir) {
  const real = canonical(dir);
  const base = canonical(profileRoot(root));
  if (!within(base, real) || real === base) fail('This browser profile folder is not one of the dedicated folders of this project. It was not opened.', 'SESSION_LEAK');
  for (const p of personalBrowserRoots()) if (within(canonical(p), real)) fail('This folder belongs to a browser that a person uses. Orgtomo never opens a personal browser profile.', 'SESSION_LEAK');
  return real;
}

const view = (root, r) => (r ? { id: r.id, org: r.org_name, persona: r.persona || null, org_id: r.org_id, principal: r.principal, status: r.status, created_at: r.created_at, last_login_at: r.last_login_at, last_verified_at: r.last_verified_at, dir: path.join(profileRoot(root), r.id) } : null);

/** Every identity this project ever made, newest last. Retired ones are listed too; their folders are gone. */
export const listIdentities = (root) => (hasStore(root) ? browserDb(root).all('SELECT * FROM browser_identities ORDER BY created_at, id').map((r) => view(root, r)) : []);
export const getIdentity = (root, orgName, persona = null) => view(root, browserDb(root).get("SELECT * FROM browser_identities WHERE org_name = ? AND persona = ? AND status = 'active'", orgName, persona || ''));

function retire(root, row, reason) {
  const s = browserDb(root);
  const dir = path.join(profileRoot(root), row.id);
  s.tx(() => s.run("UPDATE browser_identities SET status = 'retired', retired_at = ?, reason = ? WHERE id = ?", nowIso(), reason, row.id));
  // The folder holds the cookies of the old org or user. It is removed, never reused.
  if (fs.existsSync(dir)) { assertDedicated(root, dir); fs.rmSync(dir, { recursive: true, force: true }); }
}

/**
 * The dedicated browser identity for one org and one user of this project.
 * It is created on first use. An identity made for another org id or another
 * user is retired first.
 * @param {{org: string, persona?: string|null, orgId: string, principal: string}} who orgId and principal are what the org itself answered
 * @returns {{id: string, org: string, persona: string|null, org_id: string, principal: string, dir: string, created: boolean}}
 */
export function ensureIdentity(root, who) {
  if (!who.orgId || !who.principal) fail('A browser identity needs the org id and the user the org answered with.', 'INTERNAL');
  const s = browserDb(root);
  const persona = who.persona || '';
  let row = s.get("SELECT * FROM browser_identities WHERE org_name = ? AND persona = ? AND status = 'active'", who.org, persona);
  if (row && id15(row.org_id) !== id15(who.orgId)) { retire(root, row, `"${who.org}" now answers as another org`); row = null; }
  if (row && row.principal !== who.principal) { retire(root, row, 'the login is now another user'); row = null; }
  let created = false;
  if (!row) {
    const id = newId('bid');
    const dir = path.join(profileRoot(root), id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertDedicated(root, dir);
    fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ id, project: projectOf(root).projectId, org: who.org, org_id: who.orgId, persona, principal: who.principal, created_at: nowIso() }, null, 2) + '\n', { mode: 0o600 });
    // Two processes can ask for the same new identity at once. Only one row can be the active one; the other process uses it and drops its own folder.
    const won = s.tx(() => Number(s.run("INSERT OR IGNORE INTO browser_identities (id, org_name, persona, org_id, principal, status, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?)", id, who.org, persona, who.orgId, who.principal, nowIso()).changes) === 1);
    if (!won) fs.rmSync(dir, { recursive: true, force: true });
    row = s.get("SELECT * FROM browser_identities WHERE org_name = ? AND persona = ? AND status = 'active'", who.org, persona);
    created = won;
  }
  const identity = { ...view(root, row), created };
  checkMarker(root, identity);
  return identity;
}

/**
 * Compare the marker inside a profile folder with what the store says the
 * folder is for. Any difference is a leak: the profile is not opened.
 */
export function checkMarker(root, identity) {
  const dir = assertDedicated(root, identity.dir);
  const m = readJson(path.join(dir, MARKER), null);
  const want = { id: identity.id, project: projectOf(root).projectId, org: identity.org, org_id: identity.org_id, persona: identity.persona || '', principal: identity.principal };
  if (!m) fail(`The browser profile of "${identity.org}" has no identity marker. It may be a folder from somewhere else, so it was not opened. Remove it: orgtomo journey sessions shows where it is.`, 'SESSION_LEAK');
  for (const k of Object.keys(want)) {
    const same = k === 'org_id' ? id15(m[k]) === id15(want[k]) : m[k] === want[k];
    if (!same) fail(`The browser profile of "${identity.org}" was made for another ${k === 'project' ? 'project' : k === 'org' || k === 'org_id' ? 'org' : 'user'}. It was not opened. One profile is never used for two.`, 'SESSION_LEAK');
  }
  return true;
}

/** Note that a login or a check happened (for the session list). */
export function touchIdentity(root, id, what) {
  const col = what === 'login' ? 'last_login_at' : 'last_verified_at';
  const s = browserDb(root);
  s.tx(() => s.run(`UPDATE browser_identities SET ${col} = ? WHERE id = ?`, nowIso(), id));
}
