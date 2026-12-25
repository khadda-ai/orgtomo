// Where things live. A workspace is the folder that contains orgtomo.config/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { exists, fail, nowIso } from './util.js';
import { parse } from './yaml.js';

/** How a ticket key looks. One rule for every module that names a ticket folder. */
export const TICKET_KEY = /^[A-Z][A-Z0-9_]*-[0-9]+$/;

/** Root of the installed plugin (the repo). */
export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SPEC_DIR = path.join(PLUGIN_ROOT, 'spec');

/**
 * Find the workspace root: ORGTOMO_WORKSPACE, CLAUDE_PROJECT_DIR, or the
 * nearest parent of `start` that holds an orgtomo.config folder.
 * @returns {string|null}
 */
export function findWorkspace(start = process.cwd()) {
  for (const candidate of [process.env.ORGTOMO_WORKSPACE, start, process.env.CLAUDE_PROJECT_DIR]) {
    const dir = nearest(candidate);
    if (dir) return dir;
  }
  return null;
}

/** The nearest folder at or above `start` that holds an orgtomo.config folder, or null. */
function nearest(start) {
  if (!start) return null;
  let dir = path.resolve(start);
  for (;;) {
    if (exists(path.join(dir, 'orgtomo.config'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// ---- one session, one workspace
//
// A session of a coding tool belongs to one workspace. Two things say which one: the project folder the host names
// (CLAUDE_PROJECT_DIR), and the note the hook makes when it stamps an engine command for a session. The note lives in the
// machine-level folder, one small file per session id, so that the engine can read it from whatever folder it was started in.
const sessionFile = (id) => path.join(path.resolve(process.env.ORGTOMO_HOME || path.join(os.homedir(), '.orgtomo')), 'sessions', `${crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 32)}.json`);

/**
 * Note in which workspace a session works. Called by the hook when it lets an engine command of that session through.
 * @param {string} id the host's session id
 * @param {string} root the workspace of the session
 */
export function noteSession(id, root) {
  if (!id || !root) return;
  const file = sessionFile(id);
  const want = real(root);
  try {
    let have = null;
    try { have = JSON.parse(fs.readFileSync(file, 'utf8')).root; } catch { /* not noted yet */ }
    if (have === want) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ root: want, at: nowIso() }), { mode: 0o600 });
  } catch { /* a note that cannot be written closes nothing; the hook's own rule still holds */ }
}

/**
 * The workspace of the session this process belongs to, as far as the process can know it: the note for its session
 * stamp, else the project folder the host names. A workspace a person named on purpose (ORGTOMO_WORKSPACE) is not
 * second-guessed by the project folder. Null for a person at a terminal with no session variables.
 * @returns {string|null}
 */
export function sessionWorkspace(env = process.env) {
  if (env.ORGTOMO_SESSION) {
    try { const r = JSON.parse(fs.readFileSync(sessionFile(env.ORGTOMO_SESSION), 'utf8')).root; if (r) return r; } catch { /* no note for this session */ }
  }
  return env.ORGTOMO_WORKSPACE ? null : nearest(env.CLAUDE_PROJECT_DIR);
}

/**
 * The workspace a hook event belongs to: the session's own. The folder the event names comes last, because the shell of
 * a session can stand anywhere, also inside another workspace.
 * @returns {string|null}
 */
export const hookWorkspace = (cwd) => nearest(process.env.ORGTOMO_WORKSPACE) || nearest(process.env.CLAUDE_PROJECT_DIR) || nearest(cwd);

/**
 * The workspace a command works in. Refuses when the session of the command belongs to another workspace than the one
 * found from the folder it was started in.
 */
export function requireWorkspace(start) {
  const found = findWorkspace(start) || fail('No Orgtomo workspace found here. Run "orgtomo setup" in the folder you want to use.', 'NO_WORKSPACE');
  const owner = sessionWorkspace();
  if (owner && real(owner) !== real(found)) fail(`This session works in the workspace ${owner}. The command was started in ${found}, which is another workspace. One session works in one workspace: nothing was read or changed there.`, 'OTHER_WORKSPACE');
  return found;
}

/** How an org is named: one plain word. No slash, no dot, no space. */
const ORG_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const orgsOf = new Map(); // orgs.yaml of a workspace -> { stamp, names }
/** The org names a workspace has in its own orgs.yaml (own entries only). A file that is not there or cannot be read names none. */
function configuredOrgs(root) {
  const file = path.join(root, 'orgtomo.config', 'orgs.yaml');
  let stamp;
  try { const st = fs.statSync(file); stamp = `${st.ino}:${st.mtimeMs}:${st.size}`; } catch { return new Set(); }
  const known = orgsOf.get(file);
  if (known && known.stamp === stamp) return known.names;
  let names = new Set();
  try { const doc = parse(fs.readFileSync(file, 'utf8')); if (doc?.orgs && typeof doc.orgs === 'object' && !Array.isArray(doc.orgs)) names = new Set(Object.keys(doc.orgs)); } catch { /* names stays empty */ }
  orgsOf.set(file, { stamp, names });
  return names;
}
/**
 * The name of an org of this workspace, as it stands in orgs.yaml, or an error.
 * An org name is a name, never a path: "../other/vault/orgs/dev", a name in another letter case, an empty text and a
 * name the workspace does not have lead to no folder and to no map. Nothing is read or written for them.
 * @returns {string} the name
 */
export function ownOrg(root, name) {
  if (typeof name !== 'string' || !ORG_NAME.test(name) || !configuredOrgs(root).has(name)) fail(`"${String(name).slice(0, 80)}" is not an org of this workspace (orgs.yaml). Nothing is read or written for it.`, 'UNKNOWN_ORG');
  return name;
}

/** All well-known locations inside a workspace. */
export function layout(root) {
  const vault = path.join(root, 'vault');
  const state = path.join(root, '.orgtomo', 'state');
  return {
    root,
    config: path.join(root, 'orgtomo.config'),
    state,
    ticketsState: path.join(state, 'tickets'),
    vault,
    tickets: path.join(vault, 'tickets'),
    claude: path.join(root, '.claude'),
    // A ticket key is a name, never a path: anything else ("../x", a lower-case twin of another key, an empty text) has no folder.
    ticketDir: (key) => (TICKET_KEY.test(String(key ?? '')) ? path.join(vault, 'tickets', String(key)) : fail(`"${key}" is not a ticket key (ABC-123). Nothing is read or written for it.`, 'BAD_KEY')),
    ticketState: (key) => path.join(state, 'tickets', `${key}.json`),
    // The folder of an org exists only for an org of this workspace, named as orgs.yaml names it. A path is not a name.
    orgVault: (org) => path.join(vault, 'orgs', ownOrg(root, org)),
  };
}

/** Workspace-relative path with forward slashes. */
export const rel = (root, p) => path.relative(root, path.resolve(root, p)).split(path.sep).join('/');
