// Bindings: which real org and which user an org name of this project means,
// and the one check every operation on an org goes through (preflight).
//
// The configuration says what an org is supposed to be ("dev is the build
// sandbox"). A binding says what answered: the org id and the user the Salesforce
// CLI is logged in as. Before anything is written, run or tested in an org, the
// org is asked again on the same connection. A cached answer is good enough to
// show a read view; it never authorises a write.
//
//   - production: no contact at all unless safety.yaml opens the read service
//     (production.access), and never a write, whatever any setting says
//     (prodread.js is the only caller that may pass service: 'production-read')
//   - an alias that starts answering as another org, or as another user,
//     suspends the binding: nothing is read or written there until a human confirms
//   - an org that says it is not a sandbox is never written to
import { org as getOrg, isProduction, canWriteData, canWriteMetadata, ROLES, PRODUCTION_ACCESS } from './config.js';
import { defineSchema, openStore, hasStore } from './store.js';
import { nowIso, now, sha256, fail, OrgtomoError } from './util.js';

defineSchema('scope', 1, `
CREATE TABLE IF NOT EXISTS bindings (
  id TEXT PRIMARY KEY, org_name TEXT NOT NULL, alias TEXT NOT NULL, org_id TEXT NOT NULL, principal TEXT,
  environment TEXT NOT NULL, is_sandbox INTEGER NOT NULL, org_type TEXT, auth_epoch INTEGER NOT NULL,
  policy_rev TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, checked_at TEXT NOT NULL,
  ended_at TEXT, reason TEXT, confirmed_by TEXT
);
CREATE INDEX IF NOT EXISTS bindings_org ON bindings (org_name, status);
CREATE TABLE IF NOT EXISTS scope_receipts (
  id TEXT PRIMARY KEY, binding_id TEXT, org_name TEXT NOT NULL, org_id TEXT, principal TEXT, verb TEXT NOT NULL,
  surface TEXT, actor TEXT, ticket TEXT, ok INTEGER NOT NULL, code TEXT, detail TEXT, live INTEGER NOT NULL, checked_at TEXT NOT NULL
);
`);

/** What can be asked of an org. live: the org must answer now, on this connection, before the operation. */
export const VERBS = {
  identify: { live: true, what: 'anything' },
  read: { live: false, what: 'data' },
  retrieve: { live: false, what: 'metadata' },
  'parity-read': { live: true, what: 'metadata' },
  'test-run': { live: true, what: 'tests' },
  'data-write': { live: true, what: 'data' },
  'apex-run': { live: true, what: 'data' },
  'metadata-write': { live: true, what: 'metadata' },
  browser: { live: true, what: 'the browser' },
};
export { PRODUCTION_ACCESS };
export const productionAccess = (cfg) => (PRODUCTION_ACCESS.includes(cfg.safety?.production?.access) ? cfg.safety.production.access : 'disconnected');

const db = (root) => openStore(root).use('scope');
/** The rules a binding was made under. A change of the org list or the safety rules is a new policy revision. */
export const policyRev = (cfg) => sha256(JSON.stringify([cfg.orgs?.orgs || {}, cfg.safety?.production || {}, cfg.safety?.credentials || {}])).slice(0, 12);

const row = (r) => (r ? { ...r, is_sandbox: r.is_sandbox === 1, auth_epoch: Number(r.auth_epoch) } : null);
/** The binding in force for an org name (active or suspended), or null. */
export const currentBinding = (root, orgName) => (hasStore(root) ? row(db(root).get("SELECT * FROM bindings WHERE org_name = ? AND status IN ('active', 'suspended') ORDER BY auth_epoch DESC LIMIT 1", orgName)) : null);
export const listBindings = (root) => (hasStore(root) ? db(root).all('SELECT * FROM bindings ORDER BY org_name, auth_epoch').map(row) : []);
export const scopeReceipts = (root, { org } = {}) => (hasStore(root) ? db(root).all(`SELECT * FROM scope_receipts ${org ? 'WHERE org_name = ?' : ''} ORDER BY checked_at, id`, ...(org ? [org] : [])).map((r) => ({ ...r, ok: r.ok === 1, live: r.live === 1 })) : []);

function receipt(root, rec) {
  if (!hasStore(root)) return { id: null, ...rec };
  const s = db(root);
  return s.tx(() => {
    const id = `SR-${String(s.nextCounter('scope_receipt')).padStart(5, '0')}`;
    s.run('INSERT INTO scope_receipts (id, binding_id, org_name, org_id, principal, verb, surface, actor, ticket, ok, code, detail, live, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, rec.binding || null, rec.org, rec.org_id || null, rec.principal || null, rec.verb, rec.surface || null, rec.actor || null, rec.ticket || null, rec.ok ? 1 : 0, rec.code || null, rec.detail || null, rec.live ? 1 : 0, rec.checked_at);
    return { id, ...rec };
  });
}

/**
 * Ask the org who it is, through the given runner (org.js passes the Salesforce CLI).
 * Only four facts leave this function. The CLI's answer to "org display" also
 * holds an access token; it is dropped here and never stored, logged or returned.
 * @returns {{org_id: string, is_sandbox: boolean, type: string, principal: string}}
 */
export function identify(run, o, { principal = true } = {}) {
  const q = run(['data', 'query', '--target-org', o.alias, '--query', 'SELECT Id, IsSandbox, OrganizationType, InstanceName FROM Organization LIMIT 1'], o);
  if (!q.ok) fail(`Could not reach "${o.name}" (${o.alias}): ${q.message}${/refresh token|inactive|expired|No authorization/i.test(q.message) ? ` Log in again yourself: sf org login web --alias ${o.alias}` : ''}`, 'ORG_UNREACHABLE');
  const rec = q.result?.records?.[0] || {};
  if (!rec.Id) fail(`"${o.name}" (${o.alias}) answered without an org id. Nothing was done.`, 'ORG_UNREACHABLE');
  let user = null;
  if (principal) {
    const d = run(['org', 'display', '--target-org', o.alias], o);
    if (!d.ok || !d.result?.username) fail(`Could not find out which user "${o.alias}" is logged in as: ${d.message || 'the CLI gave no user name'}. Nothing was done.`, 'ORG_UNREACHABLE');
    if (d.result.id && String(d.result.id).slice(0, 15) !== String(rec.Id).slice(0, 15)) fail(`"${o.alias}" gives two different org ids (${rec.Id} from the org, ${d.result.id} from the CLI login). Nothing was done.`, 'ORG_CHANGED');
    user = String(d.result.username);
  }
  return { org_id: String(rec.Id), is_sandbox: rec.IsSandbox === true, type: rec.OrganizationType || null, principal: user };
}

function deny(root, base, code, message) {
  receipt(root, { ...base, ok: false, code, detail: message.slice(0, 300), checked_at: nowIso() });
  throw new OrgtomoError(message, code);
}

/**
 * The one check before an operation on an org.
 * @param {string} root
 * @param {object} cfg
 * @param {{org: string, verb: keyof VERBS, run: Function, surface?: string, actor?: string, key?: string, service?: string, maxAgeMinutes?: number}} req
 *   run(args, org) runs the Salesforce CLI; service 'production-read' is passed by prodread.js only
 * @returns {{id: string|null, binding: string|null, org: string, org_id: string|null, principal: string|null, environment: string, verb: string, live: boolean, auth_epoch: number, policy_rev: string, checked_at: string}}
 */
export function preflight(root, cfg, { org: orgName, verb, run, surface = 'engine', actor = null, key = null, service = null }) {
  const o = getOrg(cfg, orgName);
  const v = VERBS[verb] || fail(`Unknown operation "${verb}".`, 'INTERNAL');
  const base = { org: orgName, verb, surface, actor, ticket: key, live: v.live };
  // ---- rules that need no contact with the org
  if (!ROLES.includes(o.role)) deny(root, base, 'UNKNOWN_ROLE', `"${orgName}" has the role "${o.role}", which Orgtomo does not know. Nothing was done.`);
  if (isProduction(o)) {
    const access = productionAccess(cfg);
    const reads = { identify: ['read-parity', 'masked-read'], 'parity-read': ['read-parity', 'masked-read'], retrieve: ['read-parity', 'masked-read'], read: ['masked-read'] }[verb];
    if (!reads) deny(root, base, 'PRODUCTION', `"${orgName}" is production. Orgtomo never writes ${v.what} to production, never runs anything there and never opens it in a browser.`);
    if (service !== 'production-read' || !reads.includes(access)) {
      deny(root, base, 'PRODUCTION_DISCONNECTED', access === 'disconnected'
        ? `"${orgName}" is production and production is not connected (safety.yaml: production.access is "disconnected"). Nothing was contacted. A human checks production by hand, or opens the read service on purpose.`
        : `"${orgName}" is production. With production.access "${access}" only ${access === 'read-parity' ? 'the parity check' : 'the masked read service'} may contact it.`);
    }
  }
  if (verb === 'metadata-write' && !canWriteMetadata(o)) deny(root, base, 'NOT_BUILD_ORG', `"${orgName}" does not accept metadata from agents. Only the build org does; other orgs are deployed by a human.`);
  if ((verb === 'data-write' || verb === 'apex-run') && !canWriteData(o)) deny(root, base, 'NO_DATA_WRITE', `Agents may not run Apex in "${orgName}" (role ${o.role}).`);

  if (!hasStore(root)) {
    // A workspace of Orgtomo 0.3 that is not upgraded yet: it can be read, it cannot be changed.
    if (v.live) fail('This workspace was made by Orgtomo 0.3 or older. Upgrade it before anything is written or run in an org: orgtomo migrate plan', 'MIGRATION_NEEDED');
    return { id: null, binding: null, ...base, org_id: null, principal: null, environment: o.role, auth_epoch: 0, policy_rev: policyRev(cfg), checked_at: nowIso() };
  }
  const s = db(root);
  let b = currentBinding(root, orgName);
  if (b?.status === 'suspended') deny(root, { ...base, binding: b.id, org_id: b.org_id }, 'ORG_CHANGED', `"${orgName}" is suspended: ${b.reason} Nothing is read or written there until a human confirms: orgtomo human org-changed ${orgName}`);

  const maxAge = Number(cfg.safety.verify_org_max_age_minutes ?? 720) * 60_000;
  const fresh = b && now() - new Date(b.checked_at) <= maxAge && b.alias === o.alias;
  // A stored answer serves only a look that leaves no receipt. A read for a ticket is stored as evidence under the org id of
  // the binding, so the org itself says which org it is, now, before that read: a name that answers as another org stops here.
  if (!v.live && fresh && !key) return { id: null, binding: b.id, ...base, org_id: b.org_id, principal: b.principal, environment: b.environment, auth_epoch: b.auth_epoch, policy_rev: b.policy_rev, checked_at: b.checked_at };
  const idOnly = !v.live && fresh; // one query for the org id; the user is asked again when the stored answer is old or the operation is live

  // ---- ask the org, now
  let who;
  try { who = identify(run, o, { principal: idOnly ? false : (v.live || !b || b.principal !== null) }); } catch (e) {
    if (e instanceof OrgtomoError) deny(root, { ...base, binding: b?.id }, e.code, e.message);
    throw e;
  }
  const suspend = (why) => {
    s.tx(() => { s.run("UPDATE bindings SET status = 'suspended', reason = ?, ended_at = ? WHERE id = ?", why, nowIso(), b.id); });
    deny(root, { ...base, binding: b.id, org_id: who.org_id, principal: who.principal }, 'ORG_CHANGED', `${why} Nothing is read or written there until a human confirms: orgtomo human org-changed ${orgName}`);
  };
  if (b && b.org_id !== who.org_id) suspend(`"${orgName}" (${o.alias}) now answers as org ${who.org_id}; it was ${b.org_id} when it was last checked. The alias points to a different org than before (a refreshed sandbox, or another login).`);
  if (b && b.principal && who.principal && b.principal !== who.principal) suspend(`"${orgName}" (${o.alias}) is now logged in as another user than when it was last checked.`);
  if (!who.is_sandbox && !isProduction(o)) deny(root, { ...base, binding: b?.id, org_id: who.org_id }, 'ROLE_MISMATCH', `"${orgName}" reports IsSandbox = false but orgs.yaml gives it role "${o.role}". Treat it as production: set role: production. No write was made.`);
  const at = nowIso();
  if (!b) {
    b = s.tx(() => {
      const id = `B-${String(s.nextCounter('binding')).padStart(4, '0')}`;
      const epoch = 1 + Number(s.get('SELECT COALESCE(MAX(auth_epoch), 0) AS n FROM bindings WHERE org_name = ?', orgName).n);
      s.run("INSERT INTO bindings (id, org_name, alias, org_id, principal, environment, is_sandbox, org_type, auth_epoch, policy_rev, status, created_at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
        id, orgName, o.alias, who.org_id, who.principal, o.role, who.is_sandbox ? 1 : 0, who.type, epoch, policyRev(cfg), at, at);
      return row(s.get('SELECT * FROM bindings WHERE id = ?', id));
    });
  } else {
    s.tx(() => s.run('UPDATE bindings SET checked_at = ?, alias = ?, principal = COALESCE(?, principal), policy_rev = ?, is_sandbox = ?, org_type = ? WHERE id = ?', at, o.alias, who.principal, policyRev(cfg), who.is_sandbox ? 1 : 0, who.type, b.id));
    b = row(s.get('SELECT * FROM bindings WHERE id = ?', b.id));
  }
  return receipt(root, { ...base, binding: b.id, org_id: b.org_id, principal: b.principal, environment: b.environment, auth_epoch: b.auth_epoch, policy_rev: b.policy_rev, ok: true, checked_at: at });
}

/**
 * A human confirms that an org name now means another org or another user.
 * The old binding ends; a new one starts with the next auth epoch, so that
 * anything still holding the old epoch can no longer commit.
 */
export function confirmOrgChange(root, cfg, orgName, { run, by = 'human' }) {
  const o = getOrg(cfg, orgName);
  if (isProduction(o) && productionAccess(cfg) === 'disconnected') fail(`"${orgName}" is production and production is not connected. There is nothing to confirm.`, 'PRODUCTION_DISCONNECTED');
  const s = db(root);
  const who = identify(run, o);
  if (!who.is_sandbox && !isProduction(o)) fail(`"${orgName}" reports IsSandbox = false but orgs.yaml gives it role "${o.role}". Treat it as production: set role: production. No write was made.`, 'ROLE_MISMATCH');
  const at = nowIso();
  return s.tx(() => {
    const old = currentBinding(root, orgName);
    if (old) s.run("UPDATE bindings SET status = 'superseded', ended_at = COALESCE(ended_at, ?), reason = COALESCE(reason, 'replaced after a human confirmed the change') WHERE id = ?", at, old.id);
    const id = `B-${String(s.nextCounter('binding')).padStart(4, '0')}`;
    const epoch = 1 + Number(s.get('SELECT COALESCE(MAX(auth_epoch), 0) AS n FROM bindings WHERE org_name = ?', orgName).n);
    s.run("INSERT INTO bindings (id, org_name, alias, org_id, principal, environment, is_sandbox, org_type, auth_epoch, policy_rev, status, created_at, checked_at, confirmed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)",
      id, orgName, o.alias, who.org_id, who.principal, o.role, who.is_sandbox ? 1 : 0, who.type, epoch, policyRev(cfg), at, at, by);
    return row(s.get('SELECT * FROM bindings WHERE id = ?', id));
  });
}

/** True while `epoch` is still the auth epoch of the active binding of the org. A job checks this before it commits. */
export function epochCurrent(root, orgName, epoch) {
  const b = currentBinding(root, orgName);
  return Boolean(b && b.status === 'active' && b.auth_epoch === Number(epoch));
}
