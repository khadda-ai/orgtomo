// Browser sessions: one isolated, checked browser per project, org and user.
//
// Opening a session:
//   1. the org itself is asked, now, who it is and whether it is a sandbox
//      (org.js: browserLoginUrl refuses production and an org that says "not a sandbox")
//   2. the dedicated profile of this project, org and user is taken (identity.js)
//      under a lease, so only one session uses it at a time
//   3. the browser is signed in through a one-time link made by the Salesforce
//      CLI. The link is a credential for about a minute: it goes to the driver
//      and nowhere else. It is never logged, stored or returned.
//   4. the page itself is asked where it is and who is logged in, and both are
//      compared with what the org answered in step 1
//
// The same check (verifySession) runs after the login, after every step (so
// after every redirect and every new window), and again before every step that
// changes the org. A page on a host that is not this org, a user that is not
// the expected one, a profile that holds a session of another org, or an org
// that did not confirm "I am a sandbox" in this very open: each of them stops
// the work before anything is clicked.
//
// The engine decides. A driver only reports what it sees (an address, a user
// id) and does what it is told; it never decides who it is or what is allowed.
//
// Salesforce facts this file rests on, and where they come from:
//   - "sf org open --url-only" returns { url, orgId, username }; the url is a
//     front-door link from /services/oauth2/singleaccess (Salesforce CLI 2.159,
//     plugin-org lib/commands/org/open.js and @salesforce/core lib/org/org.js)
//   - that link works once, for up to one minute, on a My Domain host only
//     (help.salesforce.com: "Generate a Frontdoor URL to Bridge into UI Sessions")
import path from 'node:path';
import { org as getOrg, isProduction } from '../config.js';
import * as O from '../org.js';
import { currentBinding, identify, epochCurrent, scopeReceipts } from '../binding.js';
import { acquire, release, renew, assertCurrent, listLeases } from '../leases.js';
import { allowedBrowserHosts, orgForHost } from '../guards/mcp.js';
import { ensureIdentity, checkMarker, touchIdentity, listIdentities } from './identity.js';
import { summarizeTrace, safeLocation, artifactPolicy } from './proof.js';
import { Hold } from './locator.js';
import { assertHandle } from './driver.js';
import { nowIso, fail } from '../util.js';

const id15 = (v) => String(v || '').slice(0, 15);
const stop = (code, message, detail) => { throw new Hold(code, message, detail); };
export const leaseName = (orgName, persona) => `browser:${orgName}:${persona || '-'}`;

/** The hosts that belong to one configured org (its My Domain host and the Lightning, Setup and site hosts derived from it). */
export const orgHosts = (cfg, orgName) => allowedBrowserHosts(cfg).filter((h) => orgForHost(cfg, h) === orgName);

/**
 * Does a host that holds a session cookie belong to this org? The org's own
 * hosts do. So do the other Salesforce hosts of the same sandbox (files,
 * Visualforce, packages): their first label is the org's first label, or that
 * label followed by "--" and a package name. This is used for cookies only; a
 * page must always be on one of the org's own hosts.
 * The host formats are the ones Salesforce documents for enhanced domains;
 * they were not checked against a real org in this build (docs/VERIFICATION.md).
 */
export function sameOrgHost(hosts, host) {
  if (hosts.includes(host)) return true;
  if (!/\.(force\.com|salesforce\.com|salesforce-setup\.com|site\.com|documentforce\.com)$/.test(host)) return false;
  const label = host.split('.')[0];
  return hosts.some((own) => { const mine = own.split('.')[0]; return label === mine || label.startsWith(`${mine}--`); });
}

/** Settings of engine-run journeys (safety.yaml: browser.journeys), with their defaults. */
export function journeySettings(cfg) {
  const j = cfg?.safety?.browser?.journeys || {};
  return {
    driver: j.driver || 'playwright',
    headless: j.headless !== false,
    stepTimeoutMs: Math.max(1, Number(j.step_timeout_seconds ?? 30)) * 1000,
    leaseMs: Math.max(1, Number(j.lease_minutes ?? 10)) * 60_000,
    playwrightModule: j.playwright_module || '',
  };
}

/**
 * Who the session must be: the org id the org answered with and the id of the
 * user the login belongs to. For a persona the user's own CLI login is asked,
 * and it must answer from the same org.
 */
/** The same answer for a caller that only needs to know who the session must be (no login link is made). */
export const expectedIdentity = (root, cfg, orgName, persona = null) => expectedActor(root, cfg, getOrg(cfg, orgName), persona, { link: 'none' });

function expectedActor(root, cfg, o, persona, { link }) {
  const started = nowIso();
  let url = null;
  let principal;
  let personaScope = null;
  if (persona) {
    const p = o.personas?.[persona];
    if (!p?.alias) fail(`"${o.name}" has no test user called "${persona}" (orgs.yaml: personas). The journey is not run as another user instead.`, 'NO_PERSONA');
    // The org is checked live through its own login; the link is made from the test user's login in the same login folder.
    if (link === 'fresh') {
      const r = O.orgCall(root, cfg, o.name, 'browser', ['org', 'open', '--target-org', p.alias, '--url-only']);
      if (!r.ok || !r.result?.url) fail(`Could not get a login link for "${persona}" on "${o.name}": ${r.message || 'the CLI returned no URL'}`, 'SF_ERROR');
      url = r.result.url;
    } else O.verifyOrg(root, cfg, o.name);
    const who = identify((args) => O.orgCall(root, cfg, o.name, 'read', args), { name: o.name, alias: p.alias });
    const bound = currentBinding(root, o.name);
    if (!bound || id15(who.org_id) !== id15(bound.org_id)) fail(`The login of "${persona}" (${p.alias}) answers from another org than "${o.name}". Nothing was opened.`, 'PERSONA_ORG_MISMATCH');
    if (!who.is_sandbox) fail(`The login of "${persona}" answers from an org that is not a sandbox. Nothing was opened.`, 'NO_SANDBOX_CONFIRMATION');
    principal = who.principal;
    personaScope = { name: persona, principal };
  } else if (link === 'fresh') url = O.browserLoginUrl(root, cfg, o.name);
  else O.verifyOrg(root, cfg, o.name);

  // "This is a sandbox" must have been said by the org during this very open, not remembered from earlier.
  const b = currentBinding(root, o.name);
  if (!b || b.status !== 'active' || b.is_sandbox !== true || b.checked_at < started) {
    fail(`"${o.name}" did not confirm just now that it is a sandbox. Without that answer no browser is opened on it.`, 'NO_SANDBOX_CONFIRMATION');
  }
  if (!persona) principal = b.principal;
  if (!principal) fail(`Nobody knows which user the login of "${o.name}" is. Nothing was opened.`, 'ACTOR_UNKNOWN');
  const q = O.query(root, cfg, { org: o.name, soql: `SELECT Id FROM User WHERE Username = '${String(principal).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' LIMIT 1` });
  const userId = q.records?.[0]?.Id;
  if (!/^005[a-zA-Z0-9]{12,15}$/.test(String(userId || ''))) fail(`"${o.name}" did not return the user record of its own login, so the browser user cannot be checked. Nothing was opened.`, 'ACTOR_UNKNOWN');
  const sr = scopeReceipts(root, { org: o.name }).filter((r) => r.ok && r.verb === 'browser').at(-1)?.id || null;
  return {
    url,
    expected: { org_id: b.org_id, user_id: userId, principal },
    scope: { binding: b.id, org_id: b.org_id, principal: b.principal, environment: b.environment, auth_epoch: b.auth_epoch, scope_receipt: sr, ...(personaScope ? { persona: personaScope } : {}) },
  };
}

/**
 * Open a checked browser session.
 * @param {string} root
 * @param {object} cfg
 * @param {{org: string, persona?: string|null, driver: object, holder: string, mutable?: boolean, link?: 'fresh'|'none', ttlMs?: number}} opts
 *   link "none": no new login link; the profile must already be signed in (after a person finished a sign-in by hand)
 * @returns {Promise<object>} the session; close it with closeSession()
 */
export async function openSession(root, cfg, { org: orgName, persona = null, driver, holder, mutable = true, link = 'fresh', ttlMs } = {}) {
  const o = getOrg(cfg, orgName);
  if (isProduction(o)) fail('Orgtomo never opens production in a browser.', 'PRODUCTION');
  if (!driver || typeof driver.open !== 'function') fail('No browser driver is available.', 'NO_DRIVER');
  if (!holder) fail('A session needs a holder (the run it belongs to).', 'INTERNAL');
  const hosts = orgHosts(cfg, orgName);
  if (!hosts.length) fail(`"${orgName}" has no host in orgs.yaml (host:). Without it nobody can check that a page belongs to this org, so no browser is opened.`, 'NO_HOST');
  const settings = journeySettings(cfg);

  let { url, expected, scope } = expectedActor(root, cfg, o, persona, { link });
  if (url) {
    const loc = safeLocation(url);
    if (!loc || !url.startsWith('https://') || !hosts.includes(loc.host)) fail(`The login link of "${orgName}" points to a host that orgs.yaml does not list for this org. It was not opened. Check host: in orgs.yaml.`, 'LINK_HOST_MISMATCH');
  }
  const identity = ensureIdentity(root, { org: orgName, persona, orgId: expected.org_id, principal: expected.principal });
  const lease = acquire(root, leaseName(orgName, persona), { holder, ttlMs: ttlMs || settings.leaseMs, meta: { identity: identity.id, mutable } });
  const session = { id: holder, org: orgName, persona, mutable, identity, lease, hosts, expected, scope, events: [], opened_at: nowIso(), safety: cfg.safety, handle: null, closed: false, home: `https://${String(o.host).replace(/^https?:\/\//, '').replace(/\/.*$/, '')}` };
  try {
    checkMarker(root, identity);
    session.handle = await driver.open({ profileDir: identity.dir, headless: settings.headless, timeoutMs: settings.stepTimeoutMs, artifacts: artifactPolicy(cfg), artifactsDir: path.join(root, '.orgtomo', 'browser-raw', String(holder).replace(/[^A-Za-z0-9_-]/g, '')), hosts });
    // A profile that already holds a session of another org is a leak. Stop before any page is opened.
    assertHandle(session.handle, `The browser driver "${driver.name || 'unnamed'}"`);
    const foreign = (await session.handle.sessionHosts()).map((h) => String(h).toLowerCase().replace(/^\./, '')).filter((h) => !sameOrgHost(hosts, h));
    if (foreign.length) stop('SESSION_LEAK', `The browser profile of "${orgName}" holds a session of another site (${foreign.length} host(s)). One profile is never used for two orgs. Nothing was opened.`, { hosts: foreign.length });
    if (url) {
      // An error of the browser can quote the address it was given. The link is a credential, so the error text is not passed on.
      try { await session.handle.goto(url, { secret: true }); } catch (e) { url = null; stop('LOGIN_FAILED', `The browser could not open the one-time login link of "${orgName}" (${e.code || e.name || 'error'}). Nothing was clicked.`); }
      url = null;
      note(session, { type: 'login', host: hosts[0], note: 'signed in through a one-time link; the link is not kept' });
      touchIdentity(root, identity.id, 'login');
    } else await session.handle.goto(`${session.home}/lightning/page/home`);
    await verifySession(root, cfg, session, 'login');
    return session;
  } catch (e) {
    await closeSession(root, session);
    throw e;
  }
}

function note(session, e) {
  session.events.push({ seq: session.events.length + 1, at: nowIso(), ...e });
}

/**
 * Where is the browser, and who is logged in? Compare both with what the org
 * answered when the session was opened. Throws a Hold when anything differs;
 * SESSION_EXPIRED and LOGIN_NEEDS_HUMAN mean the session can be signed in again.
 * @param {string} reason login | step | popup | before-effect | resume
 */
export async function verifySession(root, cfg, session, reason) {
  const h = session.handle;
  const okHost = (host) => session.hosts.includes(host);
  // Everything the browser did since the last look: redirects and new windows included. Filtered first, then checked.
  const seen = summarizeTrace(await h.drain(), { safety: cfg.safety });
  for (const e of seen.events) {
    if (e.type !== 'navigate' && e.type !== 'popup' && e.type !== 'redirect') continue;
    note(session, { type: e.type, host: e.host, path: e.path, note: e.note });
    if (!okHost(e.host)) stop('UNEXPECTED_ORIGIN', `The browser ${e.type === 'popup' ? 'opened a window on' : 'went to'} a host that is not "${session.org}". The work stopped before the next action.`, { during: reason, kind: e.type });
  }
  const pages = await h.pages();
  for (const [i, p] of pages.entries()) {
    const loc = safeLocation(p.url);
    if (!loc || !String(p.url).startsWith('https://') || !okHost(loc.host)) stop('UNEXPECTED_ORIGIN', `${i === 0 ? 'The page' : 'A second window'} is on a host that is not "${session.org}". The work stopped before the next action.`, { during: reason, page: i });
  }
  const state = await h.signedIn();
  if (state === 'challenge') stop('LOGIN_NEEDS_HUMAN', `"${session.org}" asks for a second step to sign in. Only a person can do that.`, { during: reason });
  if (state !== 'yes') stop('SESSION_EXPIRED', `The browser is not signed in to "${session.org}" (any more).`, { during: reason, state });
  for (const [i] of pages.entries()) {
    const who = await h.whoami(i);
    if (!who?.user_id) stop('ACTOR_UNKNOWN', `The page does not say which user is logged in to "${session.org}". Without that nothing is clicked.`, { during: reason, page: i });
    if (id15(who.user_id) !== id15(session.expected.user_id)) stop('ACTOR_CHANGED', `The browser is logged in to "${session.org}" as another user than the one this session was opened for. The work stopped before the next action.`, { during: reason, page: i });
    if (who.org_id && id15(who.org_id) !== id15(session.expected.org_id)) stop('UNEXPECTED_ORIGIN', `The page belongs to another org than "${session.org}". The work stopped before the next action.`, { during: reason, page: i });
  }
  note(session, { type: 'check', reason, outcome: 'ok', host: safeLocation(pages[0]?.url)?.host });
  touchIdentity(root, session.identity.id, 'verify');
  return { ok: true, pages: pages.length };
}

/**
 * The check before a step that changes the org: the page and the user (again),
 * the lease, the org binding and the kind of session.
 */
export async function assertSafeForEffect(root, cfg, session, what = 'this action') {
  if (!session.mutable) stop('READ_ONLY_SESSION', `This session was opened to look, not to change. ${what} was not taken.`);
  assertCurrent(root, session.lease, what);
  if (!epochCurrent(root, session.org, session.scope.auth_epoch)) stop('ORG_CHANGED', `"${session.org}" is no longer bound to the org and user this session was opened for. ${what} was not taken.`);
  const b = currentBinding(root, session.org);
  if (!b || b.is_sandbox !== true) stop('NO_SANDBOX_CONFIRMATION', `"${session.org}" is not confirmed as a sandbox. ${what} was not taken.`);
  await verifySession(root, cfg, session, 'before-effect');
}

/** Keep the lease while a long journey runs. Fails when the lease was lost. */
export function keepAlive(root, cfg, session) {
  session.lease = renew(root, session.lease, { ttlMs: journeySettings(cfg).leaseMs });
}

/** Close the browser and give the lease back. Safe to call twice. */
export async function closeSession(root, session) {
  if (!session || session.closed) return;
  session.closed = true;
  try { if (session.handle) await session.handle.close(); } catch { /* the browser is gone already */ }
  try { release(root, session.lease); } catch { /* the lease ran out by itself */ }
}

/** The identities of this project, each with whether a session uses it right now. */
export function listSessions(root) {
  const leases = new Map(listLeases(root).filter((l) => l.name.startsWith('browser:')).map((l) => [l.name, l]));
  return listIdentities(root).filter((i) => i.status === 'active').map((i) => {
    const l = leases.get(leaseName(i.org, i.persona));
    return { identity: i.id, org: i.org, persona: i.persona, user: i.principal, profile: `browser/${i.id}`, last_login_at: i.last_login_at, last_verified_at: i.last_verified_at, in_use: Boolean(l?.live), used_by: l?.live ? l.holder : null };
  });
}
