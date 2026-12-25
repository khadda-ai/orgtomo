// Usage records: what the work on a ticket cost, and how reliably the tools
// answered.
//
// The engine keeps counters, not a log. There is one row per ticket, stage,
// agent, metric and source, and a row only ever gets its numbers raised. So the
// table stays small however long a workspace lives.
//
//   count    how often (calls, runs, reports)
//   total    the sum of what was measured (milliseconds, seconds, tokens)
//   failed   how many of the count did not succeed. A failed attempt is counted
//            like any other; it is never left out.
//
// What is never stored: a record value, an e-mail address, a login link, the
// text of a query or of a command. recordCall() does not even take such text.
// The only words a row holds are the ticket key and short labels (stage, agent,
// metric, source), and each label must look like a label.
//
// Token numbers are different from everything else: the engine cannot measure
// them. They are stored only when a host reported them, with the name of that
// source, and the report shows "not reported" where nothing was reported. It
// never shows zero and never an estimate.
import { defineSchema, openStore, hasStore, readLayout } from './store.js';
import { readTicket, readTickets } from './ticketstore.js';
import { nowIso, sha256, fail } from './util.js';
import { assertStoreReadable } from './evals/health.js';

defineSchema('usage', 1, `
CREATE TABLE IF NOT EXISTS usage (
  ticket TEXT NOT NULL, stage TEXT NOT NULL, agent TEXT NOT NULL, metric TEXT NOT NULL, source TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, last_at TEXT NOT NULL,
  PRIMARY KEY (ticket, stage, agent, metric, source)
);
`);

/** Every metric a row can hold, with what its numbers mean. */
export const METRICS = {
  sf_calls: 'Salesforce CLI calls: count is the number of calls, failed the number that did not succeed',
  sf_retries: 'Salesforce CLI calls that repeated a call that had just failed',
  sf_wall_ms: 'Wall time of Salesforce CLI calls: count is the number of timed calls, total the milliseconds',
  browser_seconds: 'Time a browser worked: count is the number of runs, total the seconds, failed the runs that ended without an observation',
  tokens_in: 'Input tokens that were not read from a cache, as a host reported them',
  tokens_out: 'Output tokens, as a host reported them',
  tokens_cache_read: 'Input tokens read from a cache, as a host reported them',
  tokens_cache_write: 'Input tokens written to a cache, as a host reported them',
};
export const TOKEN_METRICS = ['tokens_in', 'tokens_out', 'tokens_cache_read', 'tokens_cache_write'];
/** The label for "no ticket", "no stage" or "no agent". */
export const NONE = '-';
/** The source of everything the engine measured itself. */
export const ENGINE = 'engine';
export const NOT_REPORTED = 'not reported';
export const NOT_MEASURED = 'not measured';

const TICKET = /^[A-Z][A-Z0-9_]*-[0-9]+$/;
const LABEL = /^[a-z][a-z0-9_-]{0,39}$/;
const SOURCE = /^[a-z][a-z0-9._-]{1,39}$/;
const db = (root) => openStore(root).use('usage');

const okTicket = (v) => v === NONE || TICKET.test(String(v));
const okLabel = (v) => v === NONE || LABEL.test(String(v));

/** Refuse a label that does not look like one. A row never holds free text. */
function checked({ ticket, stage, agent, metric, source }) {
  if (!okTicket(ticket)) fail('A usage record names a ticket by its key (ABC-123). Nothing was stored.', 'BAD_USAGE');
  if (!okLabel(stage)) fail('The stage of a usage record is a short lowercase name (for example "build"). Nothing was stored.', 'BAD_USAGE');
  if (!okLabel(agent)) fail('The agent of a usage record is a short lowercase name (for example "tester"). Nothing was stored.', 'BAD_USAGE');
  if (!Object.hasOwn(METRICS, metric)) fail(`Unknown metric "${String(metric).slice(0, 40)}". Known: ${Object.keys(METRICS).join(', ')}.`, 'BAD_USAGE');
  if (!SOURCE.test(String(source))) fail('The source of a usage record is one short lowercase word that says where the number comes from (for example "claude-code-session"). A sentence, an address or a link is not a source. Nothing was stored.', 'BAD_USAGE');
  return { ticket, stage, agent, metric, source };
}
const amount = (v, what) => (Number.isFinite(v) && v >= 0 ? v : fail(`${what} must be a number that is zero or more. Nothing was stored.`, 'BAD_USAGE'));

/** Raise one counter. Call it through record(), recordCall() or recordTokens(). */
function add(root, key, { count = 1, total = 0, failed = 0 }) {
  const s = db(root);
  const at = nowIso();
  s.tx(() => {
    s.run(`INSERT INTO usage (ticket, stage, agent, metric, source, count, total, failed, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (ticket, stage, agent, metric, source) DO UPDATE SET count = count + excluded.count, total = total + excluded.total, failed = failed + excluded.failed, last_at = excluded.last_at`,
    key.ticket, key.stage, key.agent, key.metric, key.source, count, total, failed, at);
    if (LOST > 0) { s.setMeta('usage_not_stored', Number(s.meta('usage_not_stored') || 0) + LOST); LOST = 0; }
    // From this moment on, "no row" for a metric means "nothing happened", not "nobody counted".
    if (!s.meta(`usage_counted_since:${key.metric}`)) s.setMeta(`usage_counted_since:${key.metric}`, at);
  });
}

/** Nothing can be counted without a store. The next step differs: a workspace of 0.3 is upgraded, a new one is set up. */
const noStore = (root) => fail(readLayout(root).layout === 3
  ? 'This workspace was made by Orgtomo 0.3 or older and has no Orgtomo store yet, so nothing can be counted. See what the upgrade will do: orgtomo migrate plan'
  : 'This workspace has no Orgtomo store, so nothing can be counted. Run: orgtomo setup', 'NO_STORE');

/** Since when this workspace counts a metric, or null when it never did. Without a start, "no row" means "not measured", not zero. */
export const countedSince = (root, metric) => (hasStore(root) ? openStore(root).meta(`usage_counted_since:${metric}`) : null);

/** The stage a ticket is in right now, as a label, or "-" when that cannot be told. */
function stageOf(root, ticket) {
  if (ticket === NONE) return NONE;
  try { const st = readTicket(root, ticket)?.stage; return LABEL.test(String(st)) ? st : NONE; } catch { return NONE; }
}

/**
 * Raise a counter by name. For parts of the engine that measure something themselves.
 * @param {string} root
 * @param {{ticket?: string, stage?: string, agent?: string, metric: string, source?: string, count?: number, total?: number, failed?: number}} r
 */
export function record(root, r) {
  if (!hasStore(root)) noStore(root);
  const ticket = r.ticket || NONE;
  const key = checked({ ticket, stage: r.stage || stageOf(root, ticket), agent: r.agent || NONE, metric: r.metric, source: r.source || ENGINE });
  const count = amount(r.count ?? 1, 'count');
  const failed = amount(r.failed ?? 0, 'failed');
  if (!Number.isInteger(count) || !Number.isInteger(failed) || failed > count) fail('count and failed are whole numbers, and failed is never larger than count. Nothing was stored.', 'BAD_USAGE');
  add(root, key, { count, total: amount(r.total ?? 0, 'total'), failed });
  return { recorded: true, ...key };
}

/**
 * Count one Salesforce CLI call. It takes no command text on purpose.
 * @param {string} root
 * @param {{ticket?: string|null, stage?: string|null, agent?: string|null, ms?: number|null, ok: boolean, retry?: boolean}} call
 *   ms: how long the call took; leave it out when it was not timed (the wall time then stays "not measured" for that call)
 */
export function recordCall(root, { ticket = null, stage = null, agent = null, ms = null, ok, retry = false } = {}) {
  if (typeof ok !== 'boolean') fail('recordCall needs ok: true or false. A call whose end is not known is counted as failed by the caller, never left out.', 'BAD_USAGE');
  if (!hasStore(root)) return { recorded: false, why: 'no store' };
  const t = ticket || NONE;
  const base = { ticket: t, stage: stage || stageOf(root, t), agent: agent || NONE, source: ENGINE };
  checked({ ...base, metric: 'sf_calls' });
  const wall = ms === null || ms === undefined ? null : amount(Number(ms), 'ms');
  // one call is one change of the table: its count, its retry mark and its time are stored together or not at all
  db(root).tx(() => {
    add(root, { ...base, metric: 'sf_calls' }, { count: 1, failed: ok ? 0 : 1 });
    if (retry) add(root, { ...base, metric: 'sf_retries' }, { count: 1 });
    if (wall !== null) add(root, { ...base, metric: 'sf_wall_ms' }, { count: 1, total: wall });
  });
  return { recorded: true, ...base };
}

// ------------------------------------------------------------------ the hook for the one place that starts the CLI

let CTX = { ticket: null, stage: null, agent: null };
let LAST_FAILED = null;
let LOST = 0;

/** Say which ticket, stage and agent the next CLI calls belong to. Each call replaces the earlier context. */
export function setContext({ ticket = null, stage = null, agent = null } = {}) {
  CTX = { ticket: ticket && TICKET.test(String(ticket)) ? String(ticket) : null, stage: stage && LABEL.test(String(stage)) ? String(stage) : null, agent: agent && LABEL.test(String(agent)) ? String(agent) : null };
  return CTX;
}
export const getContext = () => ({ ...CTX });
/** Run fn with a context and put the earlier one back afterwards. */
export function withContext(ctx, fn) {
  const before = CTX;
  setContext(ctx);
  try { return fn(); } finally { CTX = before; }
}

/**
 * Run one CLI call and count it: how long it took, whether it succeeded, and
 * whether it repeated the call that had just failed. Counting never changes
 * what the call returns and never makes it fail. If a count cannot be stored,
 * that fact is counted and shown in the report ("not stored").
 * @param {string} root
 * @param {() => {ok?: boolean}} fn the call; an answer with ok false, or a throw, is a failed call
 * @param {{args?: string[]}} opts args: used only to tell a repeat from a new call. They are compared by digest in memory and never stored.
 */
export function timed(root, fn, { args = null } = {}) {
  const started = process.hrtime.bigint();
  let ok = false;
  try {
    const out = fn();
    ok = Boolean(out) && out.ok !== false;
    return out;
  } finally {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const digest = Array.isArray(args) ? sha256(`${CTX.ticket}|${args.join('\u0000')}`) : null;
    const retry = digest !== null && digest === LAST_FAILED;
    // The mark stays until the same call is made again: a look at which org answers, made in between, is not the repeat.
    if (!ok) LAST_FAILED = digest; else if (retry) LAST_FAILED = null;
    try { recordCall(root, { ticket: CTX.ticket, stage: CTX.stage, agent: CTX.agent, ms, ok, retry }); } catch { LOST += 1; }
  }
}

// ------------------------------------------------------------------ tokens: only what a host reported

const TOKEN_FIELDS = { in: 'tokens_in', out: 'tokens_out', cache_read: 'tokens_cache_read', cache_write: 'tokens_cache_write' };

/**
 * Store token numbers that a host reported.
 * @param {string} root
 * @param {{ticket: string, stage?: string, agent?: string, source: string, in?: number, out?: number, cache_read?: number, cache_write?: number}} r
 *   source: where the numbers come from. Without it nothing is stored: a number nobody reported is not a measurement.
 */
export function recordTokens(root, r = {}) {
  if (!hasStore(root)) noStore(root);
  if (!r.source) fail('Say where the token numbers come from (--source <name of the host report>). The engine cannot count tokens itself, so it stores only numbers that a host reported.', 'NO_SOURCE');
  if (r.source === ENGINE) fail('"engine" is not a source of token numbers: the engine cannot count tokens. Name the host report the numbers come from.', 'NO_SOURCE');
  if (!TICKET.test(String(r.ticket || ''))) fail('Name the ticket the tokens were used for (ABC-123).', 'BAD_USAGE');
  if (!readTicket(root, r.ticket)) fail(`No ticket ${r.ticket}. Token numbers are stored for a ticket of this workspace.`, 'NO_TICKET');
  const given = Object.keys(TOKEN_FIELDS).filter((k) => r[k] !== undefined && r[k] !== null);
  if (!given.length) fail('Give at least one number: in, out, cache_read or cache_write.', 'BAD_USAGE');
  for (const k of given) if (!Number.isInteger(r[k]) || r[k] < 0 || r[k] > 1e12) fail(`${k} must be a whole number of tokens, zero or more (got ${JSON.stringify(r[k])}). Nothing was stored.`, 'BAD_USAGE');
  const base = { ticket: r.ticket, stage: r.stage || stageOf(root, r.ticket), agent: r.agent || NONE, source: r.source };
  for (const k of given) checked({ ...base, metric: TOKEN_FIELDS[k] });
  const s = db(root);
  // all numbers of one report, or none
  s.tx(() => { for (const k of given) add(root, { ...base, metric: TOKEN_FIELDS[k] }, { count: 1, total: r[k] }); });
  return { recorded: true, ticket: r.ticket, stage: base.stage, agent: base.agent, source: r.source, stored: Object.fromEntries(given.map((k) => [TOKEN_FIELDS[k], r[k]])), note: 'Stored as reported by the source. The engine did not check these numbers.' };
}

// ------------------------------------------------------------------ reading

/** The rows as stored, for one ticket or for all. */
export function listUsage(root, { ticket } = {}) {
  if (!hasStore(root)) return [];
  return db(root).all(`SELECT * FROM usage ${ticket ? 'WHERE ticket = ?' : ''} ORDER BY ticket, stage, agent, metric, source`, ...(ticket ? [ticket] : []))
    .map((r) => ({ ticket: r.ticket, stage: r.stage, agent: r.agent, metric: r.metric, source: r.source, count: Number(r.count), total: Number(r.total), failed: Number(r.failed), last_at: r.last_at }));
}

/** What other parts of the engine already keep about a ticket. Read here, never copied into the usage table. */
function derived(root, ticket) {
  const s = openStore(root);
  const has = (t) => Boolean(s.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t));
  const n = (sql, ...a) => Number(s.get(sql, ...a)?.n || 0);
  const human = { approvals: 0, rejections: 0, answers: 0 };
  if (has('decisions')) {
    human.approvals = n("SELECT COUNT(*) AS n FROM decisions WHERE ticket = ? AND verb = 'approve'", ticket);
    human.rejections = n("SELECT COUNT(*) AS n FROM decisions WHERE ticket = ? AND verb = 'reject'", ticket);
  }
  if (has('ticket_events')) human.answers = n("SELECT COUNT(*) AS n FROM ticket_events WHERE key = ? AND event = 'answered'", ticket);
  const answers = has('receipts') ? n("SELECT COUNT(*) AS n FROM receipts WHERE ticket = ? AND kind = 'answer' AND status = 'committed'", ticket) : 0;
  const journeys = { runs: 0, by_outcome: {}, wall_seconds: 0 };
  if (has('journey_runs')) {
    for (const r of s.all('SELECT outcome, state, started_at, updated_at FROM journey_runs WHERE ticket = ?', ticket)) {
      journeys.runs += 1;
      const o = r.outcome || `not finished (${r.state})`;
      journeys.by_outcome[o] = (journeys.by_outcome[o] || 0) + 1;
      const span = (new Date(r.updated_at) - new Date(r.started_at)) / 1000;
      if (Number.isFinite(span) && span > 0) journeys.wall_seconds += span;
    }
    journeys.wall_seconds = Math.round(journeys.wall_seconds * 1000) / 1000;
  }
  return { human, answers, journeys };
}

const sum = (rows, metric, field) => rows.filter((r) => r.metric === metric).reduce((a, r) => a + r[field], 0);

/**
 * The usage of one ticket, in the form the report and the budget use.
 * @returns {object} numbers the engine measured, numbers other tables hold, and tokens as "not reported" or as reported
 */
export function ticketUsage(root, ticket) {
  const rows = listUsage(root, { ticket });
  const d = derived(root, ticket);
  const counted = rows.some((r) => r.metric === 'sf_calls') || Boolean(countedSince(root, 'sf_calls'));
  const calls = sum(rows, 'sf_calls', 'count');
  const timedCalls = sum(rows, 'sf_wall_ms', 'count');
  const browserRows = rows.filter((r) => r.metric === 'browser_seconds');
  const tokens = {};
  for (const m of TOKEN_METRICS) {
    const mine = rows.filter((r) => r.metric === m);
    tokens[m.replace(/^tokens_/, '')] = mine.length ? { total: sum(mine, m, 'total'), reports: sum(mine, m, 'count'), reported_by: [...new Set(mine.map((r) => r.source))].sort() } : NOT_REPORTED;
  }
  return {
    ticket,
    // A workspace in which no Salesforce CLI call was ever counted cannot say "0 calls": it says "not measured".
    salesforce_cli: counted ? {
      calls, failed: sum(rows, 'sf_calls', 'failed'), retries: sum(rows, 'sf_retries', 'count'),
      wall_ms: timedCalls ? Math.round(sum(rows, 'sf_wall_ms', 'total')) : NOT_MEASURED,
      ...(timedCalls && timedCalls < calls ? { wall_ms_note: `timed for ${timedCalls} of ${calls} calls` } : {}),
    } : { calls: NOT_MEASURED, failed: NOT_MEASURED, retries: NOT_MEASURED, wall_ms: NOT_MEASURED, note: 'No Salesforce CLI call was counted in this workspace yet.' },
    browser: {
      seconds: browserRows.length ? Math.round(sum(rows, 'browser_seconds', 'total') * 1000) / 1000 : NOT_MEASURED,
      journey_runs: d.journeys.runs, journey_runs_by_outcome: d.journeys.by_outcome,
      journey_wall_seconds: d.journeys.wall_seconds,
      journey_wall_seconds_note: 'From the start of each run to its last update. A run that waited for a login counts its wait too, so this is an upper limit for the time a browser worked.',
    },
    human_reviews: d.human,
    answers_given: d.answers,
    tokens,
    rows: rows.map(({ ticket: _t, ...r }) => r),
  };
}

/**
 * The usage report: every ticket that has records, or one ticket.
 * @param {string} root
 * @param {{ticket?: string}} opts
 */
export function report(root, { ticket } = {}) {
  if (!hasStore(root)) return { tickets: [], note: 'This workspace has no Orgtomo store yet, so nothing was counted.' };
  assertStoreReadable(root);
  if (ticket && !readTicket(root, ticket)) fail(`No ticket ${ticket}.`, 'NO_TICKET');
  const keys = ticket ? [ticket] : [...new Set([...readTickets(root).map((t) => t.key), ...listUsage(root).map((r) => r.ticket)])].sort();
  const tickets = keys.map((k) => ticketUsage(root, k));
  const withTokens = tickets.filter((t) => t.ticket !== NONE && Object.values(t.tokens).some((v) => v !== NOT_REPORTED)).length;
  const real = tickets.filter((t) => t.ticket !== NONE).length;
  return {
    tickets,
    tokens_reported_for: `${withTokens} of ${real} ticket(s)`,
    not_stored: Number(openStore(root).meta('usage_not_stored') || 0) + LOST,
    notes: [
      'Token numbers are shown only where a host reported them, with the name of that report. "not reported" does not mean zero.',
      'A failed call or run is counted in "failed" and in the count. Nothing is left out.',
      `Work that belongs to no ticket is listed under the ticket "${NONE}".`,
    ],
  };
}
