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
//
// A stored PASS is not trusted by itself either. Whoever counts one (the status
// of a criterion here, the gates, the test matrix) asks claimStands() first:
// the receipt behind the claim must still be the one that was recorded. A saved
// result that was edited or is gone turns the PASS into a hold for that reader.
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

/** Operators that ask how many rows a query found. */
const COUNTS = ['count_equals', 'count_gte'];
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const sameText = (a, b) => flat(a).toLowerCase() === flat(b).toLowerCase();

/**
 * What a stored query is about: the object it reads, its filter, its LIMIT, and whether its total is a number of
 * records. Read from the query text the engine itself sent. Words inside a quoted text or inside brackets (a
 * sub-query, a list of values) are not parts of the query.
 * @param {string} soql
 * @returns {{object: string, where: string|null, limit: number|null, counts_rows: boolean, other: string|null}|null}
 *   other: a part that changes which rows come back and is not the filter (USING SCOPE, WITH DATA CATEGORY, OFFSET).
 *   null: not a query this engine can read.
 */
export function queryShape(soql) {
  const text = String(soql || '').trim();
  const word = /(select|from|where|with|group\s+by|having|order\s+by|limit|offset|for)\b/iy;
  const marks = [];
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (ch === '\\') i += 1; else if (ch === "'") quoted = false; continue; }
    if (ch === "'") { quoted = true; continue; }
    if (ch === '(') { depth += 1; continue; }
    if (ch === ')') { depth -= 1; continue; }
    if (depth !== 0 || !/[A-Za-z]/.test(ch) || (i > 0 && /[A-Za-z0-9_.]/.test(text[i - 1]))) continue;
    word.lastIndex = i;
    const m = word.exec(text);
    if (m) { marks.push({ word: m[1].toLowerCase().replace(/\s+/g, ' '), at: i, end: i + m[0].length }); i += m[0].length - 1; }
  }
  const from = marks.find((m) => m.word === 'from');
  if (marks[0]?.word !== 'select' || marks[0].at !== 0 || !from) return null;
  const part = (name) => { const k = marks.findIndex((m) => m.word === name && m.at > from.at); return k < 0 ? null : flat(text.slice(marks[k].end, marks[k + 1]?.at ?? text.length)); };
  const source = flat(text.slice(from.end, marks.find((m) => m.at > from.at)?.at ?? text.length));
  const object = /^[A-Za-z][A-Za-z0-9_]*/.exec(source)?.[0];
  if (!object) return null;
  const limit = /^\d+/.exec(part('limit') ?? '')?.[0];
  // COUNT() counts records. COUNT(Id), SUM(...) and a GROUP BY give result lines: one line also when no record matches.
  const sums = /\b(count_distinct|count|sum|avg|min|max)\s*\(\s*[^)\s]/i.test(text.slice(marks[0].end, from.at)) || marks.some((m) => m.word === 'group by');
  const beside = source.slice(object.length).trim();
  const other = [
    /^((as\s+)?[A-Za-z][A-Za-z0-9_]*)?$/i.test(beside) ? null : beside,
    part('with') && !/^(security_enforced|user_mode|system_mode)$/i.test(part('with')) ? `WITH ${part('with')}` : null,
    part('offset') !== null ? `OFFSET ${part('offset')}` : null,
  ].filter(Boolean).join(', ');
  return { object, where: part('where') || null, limit: limit === undefined ? null : Number(limit), counts_rows: !sums, other: other || null };
}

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
      const q = queryShape(receipt.command);
      return {
        subjects: [...(q ? [`query:${q.object}`] : []), ...rows.map((r) => r.Id).filter(Boolean)],
        value(field, op, subject) {
          if (COUNTS.includes(op)) {
            // A count is a count of something: the query of the receipt has to be the query the claim describes.
            if (!q) return missing('the query of this receipt cannot be read, so it is not known what it counted');
            if (q.other) return missing(`this query also narrows its rows with "${q.other}", which a count claim cannot name. Count with a plain query: SELECT COUNT() FROM ${q.object} WHERE ...`);
            if (!q.counts_rows) return missing(`this query groups or sums its rows, so its total is the number of result lines, not the number of ${q.object} records. Count with SELECT COUNT() FROM ${q.object} ..., or select the rows themselves`);
            if (!sameText(field, q.where)) return missing(!q.where ? `the query has no filter, the claim is about ${q.object} rows where "${flat(field)}"` : !flat(field) ? `the query counts ${q.object} rows where "${q.where}", and the claim names no filter. Say what was counted: --where "${q.where}"` : `the query counts ${q.object} rows where "${q.where}", the claim is about rows where "${flat(field)}"`);
            const total = Number(p.total ?? rows.length);
            return Number.isInteger(total) && total >= 0 ? { found: true, value: total, query: q } : missing('the receipt holds no total');
          }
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
      // What the run was asked for and what did not come back, when the receipt says so.
      const asked = p.requested && typeof p.requested === 'object' ? [].concat(p.requested.classes || []).map(String) : null;
      const lost = Array.isArray(p.missing) ? p.missing.map(String) : [];
      // The run did not complete: the receipt says so, or, for a receipt that does not say, the run failed with a
      // problem of its own (a time-out, a run that was cut). A method that failed is not such a problem: it is a result.
      const cut = p.complete === false || (p.complete === undefined && receipt.ok === false && flat(p.problem) !== '');
      return {
        subjects: [...methods.map((m) => m.name), ...new Set(methods.map((m) => m.name.split('.')[0]))],
        value(field, op, subject) {
          if (TWO_READINGS.includes(op)) return missing(oneReading('a test run', op));
          const mine = methods.filter((m) => m.name === subject || m.name.split('.')[0] === subject);
          if (!mine.length) return missing(`the test run holds no result for ${subject}`);
          if (field && field !== 'outcome') return missing('a test result has one field: outcome');
          // a test that was skipped did not run: it is neither a pass nor a fail
          if (mine.some((m) => m.outcome === 'skipped')) return missing(`${subject} was skipped in this run, so it shows nothing`);
          // A claim about a whole class says how all of its methods ended. A run that was cut, that did not return
          // what it was asked for, or that was asked for single methods only, does not show that.
          if (!methods.some((m) => m.name === subject)) {
            const again = `Run the class again; a method that did report can be asserted by its own name (${mine[0].name})`;
            if (cut) return missing(`the test run did not complete${flat(p.problem) ? ` (${flat(p.problem).slice(0, 160)})` : ''}, so it does not show how the whole class ${subject} ended. ${again}`);
            const mineLost = lost.filter((n) => n === subject || n.split('.')[0] === subject);
            if (mineLost.length) return missing(`the test run did not return ${mineLost.slice(0, 3).join(', ')}, so it does not show how the whole class ${subject} ended. ${again}`);
            if (asked && !asked.includes(subject)) return missing(`the test run was asked for ${mine.length} method(s) of ${subject}, not for the whole class. Assert each method by its own name, or run the whole class`);
          }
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
/** Why a receipt says nothing about the org as it is now, or null: it is older than the build, the last human deploy or a change a human made there. */
function staleWhy(t, build, r) {
  if (build && r.org === build.org && r.at <= build.at) return `is older than the current build (${build.id}). Observe again on the new build`;
  const handed = deployedAt(t, r.org);
  if (handed && r.at <= handed) return `is older than the human deploy to "${r.org}". Observe again after the deploy`;
  if (t.fresh_after?.[r.org] && r.at <= t.fresh_after[r.org]) return `is older than the change a human made in "${r.org}". Observe again`;
  return null;
}

/**
 * A count of zero needs a control: a query on the same object, in the same org, on the same build, that does find
 * rows. Without it nobody knows whether the filter matched nothing or the query could not see anything.
 * @returns {string|null} why the zero cannot be accepted, or null when the control stands
 */
function controlProblem(root, key, c, r, q, { t, build }) {
  const how = `A zero shows nothing until a query on ${q.object} in "${r.org}" is seen to find rows. Run one (orgtomo org query ${r.org} "SELECT Id FROM ${q.object} LIMIT 1" --ticket ${key}) and name its receipt: --control <E###>`;
  if (!c.control) return `${c.receipt} found no ${q.object} rows, and the claim names no control. ${how}`;
  const v = verifyReceipt(root, key, c.control);
  if (!v.ok) return `the control ${c.control} cannot be used: ${v.reason}`;
  const k = v.receipt;
  const name = `the control ${c.control}`;
  if (k.kind !== 'soql') return `${name} is "${k.kind}" evidence, not a query. ${how}`;
  const kq = queryShape(k.command);
  if (!kq) return `${name} is a query this engine cannot read. ${how}`;
  if (k.origin === 'v3') return `${name} was recorded by Orgtomo 0.3 and proves nothing now`;
  if (!k.ok) return `${name} records a query that did not succeed`;
  if (k.actor === 'builder') return `${name} was produced by the builder. A control is run by whoever checks the change`;
  if (k.org !== r.org) return `${name} is from "${k.org}", the count is from "${r.org}"`;
  if (kq.object.toLowerCase() !== q.object.toLowerCase()) return `${name} reads ${kq.object}, the count is about ${q.object}`;
  if (!kq.counts_rows) return `${name} groups or sums its rows, so it gives a result line also when no record matches. ${how}`;
  if (!(Number(v.payload?.total ?? (v.payload?.records || []).length) > 0)) return `${name} found no rows either, so it shows nothing. ${how}`;
  const old = staleWhy(t, build, k);
  return old ? `${name} ${old}` : null;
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
 * @param {{acceptance?: string, subject: string, field?: string, operator: string, expected?: unknown, receipt: string, org?: string, persona?: string, critical?: boolean, depends_on?: string[], where?: string, control?: string}} c
 *   A count (count_equals, count_gte) has the subject "query:<Object>", the filter of the query as `where`, and for a result of zero rows a `control`.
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
  const counting = COUNTS.includes(c.operator);
  if (counting && !/^query:[A-Za-z][A-Za-z0-9_]*$/.test(String(c.subject))) fail('A count claim says what was counted: --subject query:<Object> (for example query:Case), and --where "<condition>" when the query has a filter. The receipt has to be exactly that query.', 'BAD_CLAIM');
  if (!counting && c.where !== undefined) fail('--where belongs to a count claim (count_equals, count_gte): it is the filter of the query that was counted.', 'BAD_CLAIM');
  if (!counting && c.control !== undefined) fail('--control belongs to a count claim (count_equals, count_gte): it is the query that shows a zero is real.', 'BAD_CLAIM');
  if (c.control !== undefined && !/^E[0-9]{3,}$/.test(String(c.control))) fail('The control of a count is a receipt of a query (--control E###).', 'BAD_CLAIM');
  // For a count the "field" of the claim is the filter of the query: it is part of what the claim is about.
  const field = counting ? flat(c.where ?? c.field) || null : c.field || null;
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
    const old = staleWhy(t, build, r);
    if (old) holds.push(`${c.receipt} ${old}`);
    // A test run that reported its methods did observe something, also when a method failed: that failure is the observation.
    const reported = ['apex-test', 'jest'].includes(r.kind) && (v.payload?.methods || []).length > 0;
    if (!toolOk && !reported) holds.push(`${c.receipt} records a tool run that did not succeed, so nothing was observed`);
    const obs = observationOf(r, v.payload);
    // an object name is the same name in any letter case
    const about = (x) => (counting ? String(x).toLowerCase() : x);
    if (!obs.subjects.some((x) => about(x) === about(c.subject))) holds.push(`${c.receipt} is about ${obs.subjects.slice(0, 3).join(', ') || 'something else'}, not about ${c.subject}`);
    if (!holds.length) {
      const got = obs.value(field, c.operator, c.subject);
      if (!got.found) holds.push(got.why);
      // whatever kind the receipt is: without a value from before there is nothing to compare with
      else if (TWO_READINGS.includes(c.operator) && !isPair(got.value)) holds.push(oneReading(c.receipt, c.operator));
      else if (counting) {
        const q = got.query;
        const n = got.value;
        scope.query = { object: q.object, where: q.where, limit: q.limit };
        // A result that reached its LIMIT is "at least this many". That is enough for count_gte when the number is reached, and for nothing else.
        if (q.limit !== null && n >= q.limit && !(c.operator === 'count_gte' && n >= c.expected)) holds.push(`${c.receipt} stopped at its LIMIT of ${q.limit}, so the result may be cut: there can be more than ${n} row(s). Count without a row limit (SELECT COUNT() FROM ${q.object}${q.where ? ` WHERE ${q.where}` : ''}), or raise the LIMIT above the number you expect`);
        if (n === 0) { const why = controlProblem(root, key, c, r, q, { t, build }); if (why) holds.push(why); else scope.control = c.control; }
        if (!holds.length) actual = n;
      } else actual = got.value;
    }
  }
  const outcome = holds.length ? 'HOLD' : COMPARE[c.operator](actual, c.expected) ? 'PASS' : 'FAIL';
  const s = db(root);
  const deps = [...new Set((c.depends_on || []).map(String))];
  const id = s.tx(() => {
    const cid = `CL-${s.nextCounter(`claim:${key}`)}`;
    // An earlier check of the same thing: a hold is replaced by the new check. A pass or a fail is replaced only by a check on a newer build;
    // on the same build both stay, so a result that flips without a change cannot quietly turn green.
    // A pass whose receipt no longer verifies counts as a hold already (claimStands); the new check takes its place.
    for (const old of s.all("SELECT id, outcome, scope, receipt FROM claims WHERE ticket = ? AND status = 'current' AND COALESCE(acceptance, '') = ? AND subject = ? AND COALESCE(field, '') = ? AND operator = ?", key, c.acceptance || '', String(c.subject), field || '', c.operator)) {
      const o = JSON.parse(old.scope);
      if ((o.want?.org || null) !== (c.org || null) || (o.want?.persona || null) !== (c.persona || null)) continue;
      if (old.outcome === 'HOLD' || (o.artifact || null) !== (build?.id || null) || (old.outcome === 'PASS' && !claimStands(root, key, { receipt: old.receipt, scope: o }).ok)) s.run("UPDATE claims SET status = 'superseded', revoked_at = ?, revoked_reason = ? WHERE ticket = ? AND id = ?", nowIso(), `checked again as ${cid}`, key, old.id);
    }
    s.run('INSERT INTO claims (ticket, id, acceptance, subject, field, operator, expected, actual, receipt, outcome, tool_ok, reasons, scope, critical, deps_complete, asserted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      key, cid, c.acceptance || null, String(c.subject), field, c.operator, JSON.stringify(c.expected ?? null), actual === undefined ? null : JSON.stringify(actual), c.receipt, outcome,
      toolOk === null ? null : toolOk ? 1 : 0, JSON.stringify(holds), JSON.stringify({ ...scope, want: { org: c.org || null, persona: c.persona || null } }), c.critical === false ? 0 : 1, deps.length ? 1 : 0, actor, nowIso());
    const link = (kind, to) => s.run('INSERT OR IGNORE INTO deps (ticket, from_kind, from_id, to_kind, to_id) VALUES (?, ?, ?, ?, ?)', key, 'claim', cid, kind, to);
    link('receipt', c.receipt);
    if (scope.control) link('receipt', scope.control);
    if (c.acceptance) link('intent', `${key}:${c.acceptance}`);
    if (build) link('artifact', build.id);
    for (const d of deps) link('component', d);
    return cid;
  });
  return getClaim(root, key, id);
}

/**
 * Does a stored claim still rest on what the engine saw? The receipt it names (and, for a count of zero, its control)
 * must still verify: committed, its saved result present and unchanged. Everyone who counts a PASS asks this first.
 *
 * retained: the saved result was removed by retention (a person ran it, on a closed ticket). Such a claim is history:
 * it is not damaged, and it still cannot stand behind anything that is decided now.
 * @param {string} root
 * @param {string} key ticket key
 * @param {{id?: string, receipt: string, scope?: {control?: string}}} claim a claim as listClaims() or getClaim() returns it
 * @returns {{ok: true} | {ok: false, why: string, retained: boolean}}
 */
export function claimStands(root, key, claim) {
  for (const id of [claim.receipt, claim.scope?.control].filter(Boolean)) {
    const v = verifyReceipt(root, key, id);
    if (v.ok) continue;
    const gone = v.receipt?.meta?.retention;
    return gone
      ? { ok: false, retained: true, why: `the saved result of ${id} was removed by retention on ${String(gone.removed_at).slice(0, 10)}. The check stays as history and cannot stand behind a verdict now. Observe again and assert again` }
      : { ok: false, retained: false, why: `${v.reason}, so the check that rested on it no longer counts. Observe again and assert again` };
  }
  return { ok: true };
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
    const twin = listClaims(root, key, { current: true }).find((x) => x.outcome === 'PASS' && x.subject === c.subject && (x.field || '') === (c.field || '') && x.operator === c.operator && JSON.stringify(x.expected) === JSON.stringify(c.expected) && (x.scope.artifact || null) === (c.scope.artifact || null) && claimStands(root, key, x).ok);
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
 *
 * A stored PASS counts only while its receipt still verifies (claimStands). When it does not, the check is a hold for
 * its criterion and is listed under not_standing with the reason. One case is not damage: a saved result that
 * retention removed from a closed ticket. There the check keeps its outcome and is listed under history. The same
 * check on a ticket that is open (again) is a hold.
 * @returns {{id: string, outcome: 'PASS'|'FAIL'|'HOLD'|'NONE', claims: string[], revoked: string[], earlier: string[], not_standing?: {id: string, why: string}[], history?: string[]}[]}
 */
export function acceptanceStatus(root, key, { org } = {}) {
  const all = listClaims(root, key).filter((c) => !org || c.scope.org === org);
  const fresh = freshness(root, key);
  const closed = readTicket(root, key)?.status === 'done';
  return [...acceptanceIds(root, key)].sort().map((id) => {
    const mine = all.filter((c) => c.acceptance === id);
    // A check made on an earlier build (the reproduction of the bug, a test of the build before the repair) says nothing about this build.
    const cur = mine.filter((c) => c.status === 'current' && fresh(c));
    const lost = [];
    const history = [];
    // What each check counts as now. A FAIL stays a FAIL whatever happened to its receipt: removing a saved result never removes a failure.
    const counts = new Map(cur.map((c) => {
      if (c.outcome !== 'PASS') return [c.id, c.outcome];
      const st = claimStands(root, key, c);
      if (st.ok) return [c.id, 'PASS'];
      if (st.retained && closed) { history.push(c.id); return [c.id, 'PASS']; }
      lost.push({ id: c.id, why: st.why });
      return [c.id, 'HOLD'];
    }));
    const is = (c, outcome) => counts.get(c.id) === outcome;
    const outcome = !cur.length ? 'NONE' : cur.some((c) => is(c, 'FAIL')) ? 'FAIL' : cur.some((c) => is(c, 'PASS')) && cur.every((c) => !is(c, 'HOLD') || !c.critical) ? 'PASS' : 'HOLD';
    return { id, outcome, claims: cur.map((c) => c.id), revoked: mine.filter((c) => c.status === 'revoked').map((c) => c.id), earlier: mine.filter((c) => c.status === 'current' && !fresh(c)).map((c) => c.id), ...(lost.length ? { not_standing: lost } : {}), ...(history.length ? { history } : {}) };
  });
}
