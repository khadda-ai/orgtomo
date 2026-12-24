// Claims: a statement about the org that the engine itself checked.
//
// An agent does not say "it passed". It says what should be true (subject,
// field, comparison, expected value) and which receipt shows it. The engine
// then reads the actual value out of that receipt and decides:
//   PASS   the receipt is sound, fits the claim, and the value compares as expected
//   FAIL   the receipt is sound and fits, and the value is something else
//          (the tool worked; the business expectation did not hold)
//   HOLD   the receipt cannot stand behind this claim: missing, changed, about
//          another subject, another org or another user, older than the current
//          build, made by the builder, or not an observation of saved state
// A HOLD is never a pass. A failed tool run is a HOLD, not a FAIL: nothing was observed.
//
// Every claim records what it rests on (its receipt, the build it was made
// against, the components it names). When one of those changes, the claims that
// rest on it are revoked. A revoked claim stays visible with its old outcome; it
// just no longer backs a verdict.
import path from 'node:path';
import { layout } from './paths.js';
import { defineSchema, openStore, hasStore } from './store.js';
import { verifyReceipt, listReceipts } from './receipts.js';
import { readTicket } from './ticketstore.js';
import { readJson, nowIso, getPath, fail } from './util.js';

defineSchema('claims', 1, `
CREATE TABLE IF NOT EXISTS claims (
  ticket TEXT NOT NULL, id TEXT NOT NULL, acceptance TEXT, subject TEXT NOT NULL, field TEXT, operator TEXT NOT NULL,
  expected TEXT NOT NULL, actual TEXT, receipt TEXT NOT NULL, outcome TEXT NOT NULL, tool_ok INTEGER,
  reasons TEXT NOT NULL DEFAULT '[]', scope TEXT NOT NULL DEFAULT '{}', critical INTEGER NOT NULL DEFAULT 1,
  deps_complete INTEGER NOT NULL DEFAULT 0, asserted_by TEXT, created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'current', revoked_at TEXT, revoked_reason TEXT,
  PRIMARY KEY (ticket, id)
);
CREATE INDEX IF NOT EXISTS claims_ac ON claims (ticket, acceptance, status);
CREATE TABLE IF NOT EXISTS deps (
  ticket TEXT NOT NULL, from_kind TEXT NOT NULL, from_id TEXT NOT NULL, to_kind TEXT NOT NULL, to_id TEXT NOT NULL,
  PRIMARY KEY (ticket, from_kind, from_id, to_kind, to_id)
);
CREATE INDEX IF NOT EXISTS deps_to ON deps (to_kind, to_id);
`);

const db = (root) => openStore(root).use('claims');

/** Receipt kinds that observe what is saved or running in an org. A file an agent handed in, a page capture or a document is not one of them. */
export const STATE_KINDS = ['record-read', 'soql', 'apex-test', 'ui-journey', 'flow-version', 'deploy-job', 'deploy', 'parity', 'describe', 'retrieve', 'jest'];
export const OPERATORS = ['equals', 'not_equals', 'is_null', 'not_null', 'contains', 'not_contains', 'in', 'gte', 'lte', 'count_equals', 'count_gte', 'changed', 'unchanged'];

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const COMPARE = {
  equals: (a, e) => same(a, e),
  not_equals: (a, e) => !same(a, e),
  is_null: (a) => a === null || a === undefined || a === '',
  not_null: (a) => !(a === null || a === undefined || a === ''),
  contains: (a, e) => (Array.isArray(a) ? a.some((x) => same(x, e)) : String(a ?? '').includes(String(e))),
  not_contains: (a, e) => !(Array.isArray(a) ? a.some((x) => same(x, e)) : String(a ?? '').includes(String(e))),
  in: (a, e) => Array.isArray(e) && e.some((x) => same(x, a)),
  gte: (a, e) => typeof a === 'number' && a >= Number(e),
  lte: (a, e) => typeof a === 'number' && a <= Number(e),
  count_equals: (a, e) => Number(a) === Number(e),
  count_gte: (a, e) => Number(a) >= Number(e),
  changed: (a) => isPair(a) && !same(a.before, a.after),
  unchanged: (a) => isPair(a) && same(a.before, a.after),
};
/**
 * A comparison says what it compares with. Without this, "equals" with nothing given would pass on every empty field
 * and "contains" with an empty text on every value. A claim that does not say it is refused; nothing is stored.
 */
function needExpected(op, e) {
  if (['is_null', 'not_null', ...TWO_READINGS].includes(op)) return;
  if (e === undefined) fail(`"${op}" compares with an expected value, and none was given (--expected <JSON>, for example --expected '"Auto"' or --expected null). To check that a field is empty, use is_null.`, 'BAD_CLAIM');
  if (['contains', 'not_contains'].includes(op) && (e === null || e === '')) fail(`"${op}" needs a text to look for (--expected '"Auto"'). An empty text is part of every value, so the check would say nothing.`, 'BAD_CLAIM');
  if (op === 'in' && !(Array.isArray(e) && e.length)) fail('"in" needs a list of the values that are allowed (--expected \'["New","Working"]\').', 'BAD_CLAIM');
  if (['gte', 'lte'].includes(op) && !(typeof e === 'number' && Number.isFinite(e))) fail(`"${op}" needs a number to compare with (--expected 3).`, 'BAD_CLAIM');
  if (['count_equals', 'count_gte'].includes(op) && !(Number.isInteger(e) && e >= 0)) fail(`"${op}" needs a number of rows to compare with (--expected 0, --expected 3).`, 'BAD_CLAIM');
}
/** Operators that compare a value with the value the same receipt holds from before. */
const TWO_READINGS = ['changed', 'unchanged'];
/** Two readings of one field, as a record read made with an earlier read gives them. */
const isPair = (a) => Boolean(a) && typeof a === 'object' && !Array.isArray(a) && Object.hasOwn(a, 'before') && Object.hasOwn(a, 'after');
const oneReading = (what, op) => `${what} holds one reading, and "${op}" compares two. Read the record before the action and again after it, naming the first read (orgtomo org read ... --before <E###>), then assert on the second read`;

/**
 * What a receipt is about and the value it holds for a field. The engine reads
 * this from the payload it stored; nothing an agent says afterwards changes it.
 * @returns {{subjects: string[], value: (field: string|null, operator: string) => {found: boolean, value?: unknown, why?: string}}}
 */
export function observationOf(receipt, payload) {
  const p = payload || {};
  const missing = (why) => ({ found: false, why });
  switch (receipt.kind) {
    case 'record-read':
    case 'ui-journey': {
      const obs = receipt.kind === 'ui-journey' ? p.readback || {} : p;
      return {
        subjects: [obs.subject].filter(Boolean),
        value(field, op) {
          if (!field) return missing('name the field to compare');
          // Two things can be asked about the read itself: could the user read the record at all, and was it there.
          if (field === '@readable') return { found: true, value: obs.readable !== false };
          if (field === '@found') return { found: true, value: obs.found !== false };
          if (!obs.fields || !(field in obs.fields)) return missing(obs.readable === false ? `the receipt holds no value for ${field}: the record or the field could not be read by this user. That it is refused can be asserted with --field @readable --op equals --expected false` : `the receipt holds no value for ${field}`);
          if ((obs.masked || []).includes(field)) return missing(`${field} is masked in this receipt, so its value cannot be compared`);
          if (TWO_READINGS.includes(op)) return obs.before && Object.hasOwn(obs.before, field) ? { found: true, value: { before: obs.before[field], after: obs.fields[field] } } : missing(oneReading(`this receipt has no earlier value of ${field}: it`, op));
          return { found: true, value: obs.fields[field] };
        },
      };
    }
    case 'soql': {
      const rows = p.records || [];
      return {
        subjects: ['query', ...rows.map((r) => r.Id).filter(Boolean)],
        value(field, op, subject) {
          if (op === 'count_equals' || op === 'count_gte') return { found: true, value: Number(p.total ?? rows.length) };
          if (TWO_READINGS.includes(op)) return missing(oneReading('a query result', op));
          const row = rows.find((r) => r.Id === subject);
          if (!row) return missing(`the query result holds no row ${subject}`);
          if (!field || !(field in row)) return missing(`the row holds no value for ${field}`);
          if (p.masked && typeof row[field] === 'string' && /^\[masked/i.test(row[field])) return missing(`${field} is masked in this receipt, so its value cannot be compared`);
          return { found: true, value: row[field] };
        },
      };
    }
    case 'apex-test':
    case 'jest': {
      const methods = p.methods || [];
      return {
        subjects: [...methods.map((m) => m.name), ...new Set(methods.map((m) => m.name.split('.')[0]))],
        value(field, op, subject) {
          if (TWO_READINGS.includes(op)) return missing(oneReading('a test run', op));
          const mine = methods.filter((m) => m.name === subject || m.name.split('.')[0] === subject);
          if (!mine.length) return missing(`the test run holds no result for ${subject}`);
          if (field && field !== 'outcome') return missing('a test result has one field: outcome');
          // a test that was skipped did not run: it is neither a pass nor a fail
          if (mine.some((m) => m.outcome === 'skipped')) return missing(`${subject} was skipped in this run, so it shows nothing`);
          return { found: true, value: mine.every((m) => m.outcome === 'pass') ? 'pass' : 'fail' };
        },
      };
    }
    default:
      return {
        subjects: [p.subject, p.ref, ...(p.refs || []), ...(p.found || []), ...(p.rows || []).map((r) => r.ref)].filter(Boolean),
        value(field, op) {
          if (TWO_READINGS.includes(op)) return missing(oneReading(`"${receipt.kind}" evidence`, op));
          if (!field) return missing('name the field (a path into the stored result) to compare');
          const v = getPath(p, field);
          return v === undefined ? missing(`the receipt holds nothing at ${field}`) : { found: true, value: v };
        },
      };
  }
}

/** The build a claim is made against: the last successful real deploy to the build org, or null before any build. */
export function currentArtifact(root, key) {
  const builds = listReceipts(root, key).filter((e) => e.kind === 'deploy' && e.ok && !e.meta?.check_only && !e.meta?.restore);
  return builds.length ? builds.at(-1) : null;
}
/** When a human last confirmed a deploy to this org for the ticket (a target org), or null. */
function deployedAt(t, org) {
  const target = (t?.handoff?.targets || []).find((x) => x.org === org);
  return target?.deployed_at || null;
}
function acceptanceIds(root, key) {
  const dir = layout(root).ticketDir(key);
  const u = readJson(path.join(dir, '01-understanding.json'), null);
  const tk = readJson(path.join(dir, '00-ticket.json'), null);
  return new Set([...(u?.acceptance_criteria || []), ...(tk?.acceptance_criteria || [])].map((a) => a.id));
}

const row = (r) => (r ? { ...r, expected: JSON.parse(r.expected), actual: r.actual === null ? undefined : JSON.parse(r.actual), reasons: JSON.parse(r.reasons), scope: JSON.parse(r.scope), tool_ok: r.tool_ok === null ? null : r.tool_ok === 1, critical: r.critical === 1, deps_complete: r.deps_complete === 1 } : null);
export const listClaims = (root, key, { acceptance, current } = {}) => (hasStore(root)
  ? db(root).all(`SELECT * FROM claims WHERE ticket = ? ${acceptance ? 'AND acceptance = ?' : ''} ${current ? "AND status = 'current'" : ''} ORDER BY CAST(SUBSTR(id, 4) AS INTEGER)`, ...[key, acceptance].filter(Boolean)).map(row)
  : []);
export const getClaim = (root, key, id) => row(db(root).get('SELECT * FROM claims WHERE ticket = ? AND id = ?', key, id));

/**
 * Check one claim against a receipt and store the result.
 * @param {string} root
 * @param {string} key ticket key
 * @param {{acceptance?: string, subject: string, field?: string, operator: string, expected?: unknown, receipt: string, org?: string, persona?: string, critical?: boolean, depends_on?: string[]}} c
 * @param {{actor?: string}} who
 * @returns {object} the stored claim, with outcome PASS, FAIL or HOLD
 */
export function assertClaim(root, key, c, { actor = null } = {}) {
  const t = readTicket(root, key) || fail(`No ticket ${key}.`, 'NO_TICKET');
  if (!c || typeof c !== 'object') fail('Give the claim as an object.', 'BAD_CLAIM');
  if (!String(c.subject || '').trim()) fail('A claim names its subject: the record, the test or the component it is about.', 'BAD_CLAIM');
  if (!OPERATORS.includes(c.operator)) fail(`operator must be one of ${OPERATORS.join(', ')}.`, 'BAD_CLAIM');
  if (!/^E[0-9]{3,}$/.test(String(c.receipt || ''))) fail('A claim names the receipt that shows it (E###).', 'BAD_CLAIM');
  needExpected(c.operator, c.expected);
  if (actor === 'builder') fail('The Builder does not check its own work. A claim is asserted by the Tester, the Lead or a human.', 'WRONG_ACTOR');
  const holds = [];
  let actual;
  let toolOk = null;
  let scope = {};
  const v = verifyReceipt(root, key, c.receipt);
  const build = currentArtifact(root, key);
  if (!v.ok) holds.push(v.reason);
  else {
    const r = v.receipt;
    toolOk = r.ok;
    scope = { org: r.org, org_id: r.scope?.org_id || null, principal: r.scope?.principal || null, persona: r.scope?.persona?.name || null, observer: r.actor, observed_at: r.at, kind: r.kind, artifact: build?.id || null, ticket_rev: t.rev ?? null, receipt_origin: r.origin };
    if (r.origin === 'v3') holds.push(`${c.receipt} was recorded by Orgtomo 0.3, before a receipt said which org and which user it came from. It stays as history; observe again to prove something now`);
    if (!STATE_KINDS.includes(r.kind)) holds.push(`${c.receipt} is "${r.kind}" evidence. That does not show what is saved in the org; use a record read, a query, a test run or a journey with a read-back`);
    if (r.actor === 'builder') holds.push(`${c.receipt} was produced by the builder. A claim needs an observation by someone who did not build the change`);
    if (c.org && r.org !== c.org) holds.push(`${c.receipt} is from "${r.org}", the claim is about "${c.org}"`);
    if (c.persona && scope.persona !== c.persona) holds.push(`${c.receipt} was observed ${scope.persona ? `as "${scope.persona}"` : 'as the administrator login'}, the claim is about "${c.persona}"`);
    if (c.acceptance && !acceptanceIds(root, key).has(c.acceptance)) holds.push(`${c.acceptance} is not an acceptance criterion of this ticket`);
    if (build && r.org === build.org && r.at <= build.at) holds.push(`${c.receipt} is older than the current build (${build.id}). Observe again on the new build`);
    const handed = deployedAt(t, r.org);
    if (handed && r.at <= handed) holds.push(`${c.receipt} is older than the human deploy to "${r.org}". Observe again after the deploy`);
    if (t.fresh_after?.[r.org] && r.at <= t.fresh_after[r.org]) holds.push(`${c.receipt} is older than the change a human made in "${r.org}". Observe again`);
    // A test run that reported its methods did observe something, also when a method failed: that failure is the observation.
    const reported = ['apex-test', 'jest'].includes(r.kind) && (v.payload?.methods || []).length > 0;
    if (!toolOk && !reported) holds.push(`${c.receipt} records a tool run that did not succeed, so nothing was observed`);
    const obs = observationOf(r, v.payload);
    if (!obs.subjects.includes(c.subject)) holds.push(`${c.receipt} is about ${obs.subjects.slice(0, 3).join(', ') || 'something else'}, not about ${c.subject}`);
    if (!holds.length) {
      const got = obs.value(c.field || null, c.operator, c.subject);
      if (!got.found) holds.push(got.why);
      // whatever kind the receipt is: without a value from before there is nothing to compare with
      else if (TWO_READINGS.includes(c.operator) && !isPair(got.value)) holds.push(oneReading(c.receipt, c.operator));
      else actual = got.value;
    }
  }
  const outcome = holds.length ? 'HOLD' : COMPARE[c.operator](actual, c.expected) ? 'PASS' : 'FAIL';
  const s = db(root);
  const deps = [...new Set((c.depends_on || []).map(String))];
  const id = s.tx(() => {
    const cid = `CL-${s.nextCounter(`claim:${key}`)}`;
    // An earlier check of the same thing: a hold is replaced by the new check. A pass or a fail is replaced only by a check on a newer build;
    // on the same build both stay, so a result that flips without a change cannot quietly turn green.
    for (const old of s.all("SELECT id, outcome, scope FROM claims WHERE ticket = ? AND status = 'current' AND COALESCE(acceptance, '') = ? AND subject = ? AND COALESCE(field, '') = ? AND operator = ?", key, c.acceptance || '', String(c.subject), c.field || '', c.operator)) {
      const o = JSON.parse(old.scope);
      if ((o.want?.org || null) !== (c.org || null) || (o.want?.persona || null) !== (c.persona || null)) continue;
      if (old.outcome === 'HOLD' || (o.artifact || null) !== (build?.id || null)) s.run("UPDATE claims SET status = 'superseded', revoked_at = ?, revoked_reason = ? WHERE ticket = ? AND id = ?", nowIso(), `checked again as ${cid}`, key, old.id);
    }
    s.run('INSERT INTO claims (ticket, id, acceptance, subject, field, operator, expected, actual, receipt, outcome, tool_ok, reasons, scope, critical, deps_complete, asserted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      key, cid, c.acceptance || null, String(c.subject), c.field || null, c.operator, JSON.stringify(c.expected ?? null), actual === undefined ? null : JSON.stringify(actual), c.receipt, outcome,
      toolOk === null ? null : toolOk ? 1 : 0, JSON.stringify(holds), JSON.stringify({ ...scope, want: { org: c.org || null, persona: c.persona || null } }), c.critical === false ? 0 : 1, deps.length ? 1 : 0, actor, nowIso());
    const link = (kind, to) => s.run('INSERT OR IGNORE INTO deps (ticket, from_kind, from_id, to_kind, to_id) VALUES (?, ?, ?, ?, ?)', key, 'claim', cid, kind, to);
    link('receipt', c.receipt);
    if (c.acceptance) link('intent', `${key}:${c.acceptance}`);
    if (build) link('artifact', build.id);
    for (const d of deps) link('component', d);
    return cid;
  });
  return getClaim(root, key, id);
}

/**
 * A human decided that one failing check on a build was a false alarm (a
 * flaky test, a record somebody else changed in between). The check is not
 * deleted: it is marked as settled, with the reason and who said so, and no
 * longer counts against the build. Only a FAIL that has a PASS twin on the same
 * build can be settled this way.
 */
export function settleFlake(root, key, id, { reason, by = 'human' }) {
  const s = db(root);
  if (!String(reason || '').trim() || String(reason).trim().length < 20) fail('Say why this failing check is not a real failure, in a full sentence.', 'BAD_CLAIM');
  return s.tx(() => {
    const c = getClaim(root, key, id) || fail(`No claim ${id} on ${key}.`, 'NO_CLAIM');
    if (c.status !== 'current' || c.outcome !== 'FAIL') fail(`${id} is not a current failing check.`, 'BAD_CLAIM');
    const twin = listClaims(root, key, { current: true }).find((x) => x.outcome === 'PASS' && x.subject === c.subject && (x.field || '') === (c.field || '') && x.operator === c.operator && JSON.stringify(x.expected) === JSON.stringify(c.expected) && (x.scope.artifact || null) === (c.scope.artifact || null));
    if (!twin) fail(`${id} has no passing check of the same thing on the same build. A failure nobody saw pass is a failure, not a flake.`, 'NOT_A_FLAKE');
    s.run("UPDATE claims SET status = 'settled', revoked_at = ?, revoked_reason = ? WHERE ticket = ? AND id = ?", nowIso(), `settled as a flaky result by ${by}: ${String(reason).trim().slice(0, 300)} (passing twin: ${twin.id})`, key, id);
    return getClaim(root, key, id);
  });
}

/** Record that one thing rests on another (a pack on its claims, an approval on a plan, a verdict on a test run). */
export function addDependency(root, key, from, to) {
  db(root).tx((s) => s.run('INSERT OR IGNORE INTO deps (ticket, from_kind, from_id, to_kind, to_id) VALUES (?, ?, ?, ?, ?)', key, from.kind, String(from.id), to.kind, String(to.id)));
}
export const dependenciesOf = (root, key, from) => db(root).all('SELECT to_kind AS kind, to_id AS id FROM deps WHERE ticket = ? AND from_kind = ? AND from_id = ?', key, from.kind, String(from.id));
export const dependentsOf = (root, to, { ticket } = {}) => db(root).all(`SELECT ticket, from_kind AS kind, from_id AS id FROM deps WHERE to_kind = ? AND to_id = ? ${ticket ? 'AND ticket = ?' : ''}`, ...[to.kind, String(to.id), ticket].filter(Boolean));

/**
 * Something a conclusion rested on has changed (a flow got another active
 * version, a build was replaced, a receipt turned out to be damaged).
 *
 *   complete: true    the caller knows everything that depends on the change:
 *                     only claims that recorded this dependency are revoked
 *   complete: false   the reach of the change is not known: every current claim
 *                     of the affected tickets that touches the same area, and
 *                     every claim that never said what it depends on, is revoked
 *
 * @param {{kind: 'component'|'receipt'|'artifact'|'binding'|'intent', id: string, reason: string, complete?: boolean, ticket?: string, area?: string}} change
 * @returns {{revoked: object[], kept: number}}
 */
export function invalidate(root, change) {
  if (!hasStore(root)) return { revoked: [], kept: 0 };
  const s = db(root);
  const reason = String(change.reason || '').trim() || fail('Say why the conclusions are withdrawn.', 'BAD_CLAIM');
  return s.tx(() => {
    const hit = new Map();
    const add = (ticket, id) => hit.set(`${ticket} ${id}`, { ticket, id });
    for (const d of dependentsOf(root, { kind: change.kind, id: change.id }, { ticket: change.ticket })) if (d.kind === 'claim') add(d.ticket, d.id);
    if (change.complete === false) {
      const area = String(change.area || change.id).split(':').pop().split('.')[0].toLowerCase();
      const pool = s.all(`SELECT ticket, id, subject, field, deps_complete FROM claims WHERE status = 'current' ${change.ticket ? 'AND ticket = ?' : ''}`, ...(change.ticket ? [change.ticket] : []));
      for (const c of pool) {
        const touches = `${c.subject} ${c.field || ''}`.toLowerCase().includes(area) || s.all("SELECT to_id FROM deps WHERE ticket = ? AND from_kind = 'claim' AND from_id = ? AND to_kind = 'component'", c.ticket, c.id).some((d) => String(d.to_id).toLowerCase().includes(area));
        if (touches || c.deps_complete === 0) add(c.ticket, c.id);
      }
    }
    const at = nowIso();
    const revoked = [];
    for (const { ticket, id } of hit.values()) {
      const r = s.run("UPDATE claims SET status = 'revoked', revoked_at = ?, revoked_reason = ? WHERE ticket = ? AND id = ? AND status = 'current'", at, reason.slice(0, 400), ticket, id);
      if (Number(r.changes) === 1) revoked.push(getClaim(root, ticket, id));
    }
    const kept = Number(s.get(`SELECT COUNT(*) AS n FROM claims WHERE status = 'current' ${change.ticket ? 'AND ticket = ?' : ''}`, ...(change.ticket ? [change.ticket] : [])).n);
    return { revoked, kept };
  });
}

/**
 * Does a claim speak about the build that is in the org now? In the build org: it was made against the current build.
 * In a target org: it was observed after the last human deploy there.
 * @returns {(claim: object) => boolean}
 */
export function freshness(root, key) {
  const build = currentArtifact(root, key);
  const t = readTicket(root, key);
  return (c) => {
    // A human changed this org since (removed a difference, put data in): what was seen before does not count.
    const since = t?.fresh_after?.[c.scope.org];
    if (since && String(c.scope.observed_at || '') <= since) return false;
    if (build && c.scope.org === build.org) return (c.scope.artifact || null) === build.id;
    const handed = deployedAt(t, c.scope.org);
    return !handed || String(c.scope.observed_at || '') > handed;
  };
}

/**
 * Was a receipt taken from the build that is in its org now? In the build org: after the current build went in.
 * In a target org: after the last deploy a human confirmed there. What was seen before says nothing about now.
 * @returns {(receipt: {org: string, at: string}) => boolean}
 */
export function receiptFreshness(root, key) {
  const build = currentArtifact(root, key);
  const t = readTicket(root, key);
  return (e) => {
    const at = String(e?.at || '');
    const since = t?.fresh_after?.[e?.org];
    if (since && at <= since) return false;
    if (build && e?.org === build.org) return at > String(build.at || '');
    const handed = deployedAt(t, e?.org);
    return !handed || at > handed;
  };
}

/**
 * Where the acceptance criteria of a ticket stand, from current claims only.
 * @returns {{id: string, outcome: 'PASS'|'FAIL'|'HOLD'|'NONE', claims: string[], revoked: string[]}[]}
 */
export function acceptanceStatus(root, key, { org } = {}) {
  const all = listClaims(root, key).filter((c) => !org || c.scope.org === org);
  const fresh = freshness(root, key);
  return [...acceptanceIds(root, key)].sort().map((id) => {
    const mine = all.filter((c) => c.acceptance === id);
    // A check made on an earlier build (the reproduction of the bug, a test of the build before the repair) says nothing about this build.
    const cur = mine.filter((c) => c.status === 'current' && fresh(c));
    const outcome = !cur.length ? 'NONE' : cur.some((c) => c.outcome === 'FAIL') ? 'FAIL' : cur.some((c) => c.outcome === 'PASS') && cur.every((c) => c.outcome !== 'HOLD' || !c.critical) ? 'PASS' : 'HOLD';
    return { id, outcome, claims: cur.map((c) => c.id), revoked: mine.filter((c) => c.status === 'revoked').map((c) => c.id), earlier: mine.filter((c) => c.status === 'current' && !fresh(c)).map((c) => c.id) };
  });
}
