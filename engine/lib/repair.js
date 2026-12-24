// The repair meter: how often the team may go back and fix one ticket by itself.
//
// One count per ticket, from zero to at most two, across everything that can
// send a ticket back: a failed test in the build org, changes the reviewer asks
// for, and a failure in a target org after a human deploy that was confirmed in
// the build org. The first one opens repair 1, the second repair 2, the third
// stops the ticket for a human. There is no fourth build.
//
// The count is kept in the workspace store and changes in one transaction:
//   1. every failure has a key made from the ticket, the stage, the build, the
//      target and the result. The same failure reported twice (a retried
//      submit, a duplicate notification, a resume) gets the recorded decision
//      back and is never charged twice.
//   2. a failure that is not a failed expectation is a hold, not a repair:
//      missing data, the wrong version in the target, drift, an assertion the
//      engine could not verify, no access, a login that needs a human. Nothing
//      is charged. A hold does not loop by itself.
//   3. trouble with tools has its own small retry count, so that it can never
//      be used to run a failed business test again and again.
//   4. a human who resumes a ticket keeps the count. Only a new, explicitly
//      linked line of work that a human opens after an adopted change of the
//      requirement starts from zero again. No setting raises the limit above two.
import { defineSchema, openStore, hasStore } from './store.js';
import { nowIso, sha256, fail } from './util.js';

defineSchema('repair', 1, `
CREATE TABLE IF NOT EXISTS repairs (
  lineage TEXT NOT NULL, n INTEGER NOT NULL, failure_key TEXT NOT NULL UNIQUE, ticket TEXT NOT NULL, ticket_rev INTEGER,
  stage TEXT NOT NULL, target TEXT, kind TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (lineage, n)
);
CREATE TABLE IF NOT EXISTS failure_decisions (
  failure_key TEXT PRIMARY KEY, lineage TEXT NOT NULL, ticket TEXT NOT NULL, ticket_rev INTEGER, stage TEXT NOT NULL, target TEXT,
  kind TEXT NOT NULL, decision TEXT NOT NULL, repair_n INTEGER, used INTEGER NOT NULL, cap INTEGER NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS infra_retries (lineage TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (lineage, kind));
CREATE TABLE IF NOT EXISTS lineages (
  lineage TEXT PRIMARY KEY, ticket TEXT NOT NULL, n INTEGER NOT NULL, opened_at TEXT NOT NULL, opened_by TEXT, reason TEXT, requirement_rev INTEGER, previous TEXT
);
`);

export const REPAIR_HARD_CAP = 2;
export const INFRA_RETRY_MAX = 2;

/** What a failure is. charge: it uses one repair. hold: it stops and waits, nothing is charged. infra: a bounded retry of its own. */
export const FAILURE_KINDS = {
  'failed-assertion': { charge: true, text: 'an expectation of the ticket did not hold in the build org' },
  'review-changes': { charge: true, text: 'the reviewer asked for changes' },
  'target-regression': { charge: true, text: 'a failure in a target org, confirmed in the build org' },
  'missing-data': { hold: 'missing_fixture', text: 'the data the test needs is not there' },
  'wrong-version': { hold: 'parity_drift', text: 'the target runs another version than the one that was built' },
  'target-drift': { hold: 'parity_drift', text: 'the target differs from the build in something the ticket did not change' },
  'untrusted-assertion': { hold: 'needs_evidence', text: 'the failure is reported, but the engine could not verify an assertion that failed' },
  'denied-access': { hold: 'infra', text: 'access was denied' },
  mfa: { hold: 'infra', text: 'a login needs a human' },
  'customer-decision': { hold: 'customer_decision', text: 'the owner of the requirement has to decide' },
  transient: { infra: true, text: 'a tool or the network failed' },
};

const db = (root) => openStore(root).use('repair');
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/** The limit for this project: 0, 1 or 2. A project may be stricter, never looser. */
export function repairCap(cfg) {
  // pipeline.yaml: loop.max (the name since 0.1). repair.max is read too; the stricter of the two counts.
  const set = [cfg.pipeline?.loop?.max, cfg.pipeline?.repair?.max].filter((v) => v !== undefined && v !== null && v !== '').map(Number).filter(Number.isFinite);
  return clamp(Math.floor(Math.min(...set, REPAIR_HARD_CAP)), 0, REPAIR_HARD_CAP);
}

/** The line of work a ticket is on. A ticket starts on the line named after its key. */
export const lineageOf = (t) => t.lineage || t.key;
export const repairsUsed = (root, lineage) => (hasStore(root) ? Number(db(root).get('SELECT COUNT(*) AS n FROM repairs WHERE lineage = ?', lineage).n) : 0);

/** One failure, named so that the same failure always has the same name. */
export function failureKey({ lineage, stage, target = null, artifact = null, result = '' }) {
  return `F-${sha256(JSON.stringify([lineage, stage, target, artifact, result])).slice(0, 20)}`;
}

/**
 * Decide what a failure means for the ticket and record it.
 * @param {{ticket: object, stage: string, kind: keyof FAILURE_KINDS, target?: string, artifact?: string, result?: string, reason: string}} f
 *   artifact: the build the failure was seen on; result: text that names this result (for example a digest of the report)
 * @returns {{failure_key: string, decision: 'repair'|'escalate'|'hold'|'retry'|'blocked', repair_n?: number, used: number, cap: number, hold?: string, replayed: boolean, reason: string}}
 */
export function decide(root, cfg, f) {
  const meta = FAILURE_KINDS[f.kind] || fail(`Unknown kind of failure "${f.kind}".`, 'INTERNAL');
  const lineage = lineageOf(f.ticket);
  const key = failureKey({ lineage, stage: f.stage, target: f.target, artifact: f.artifact, result: f.result });
  const cap = repairCap(cfg);
  const s = db(root);
  return s.tx(() => {
    const before = s.get('SELECT * FROM failure_decisions WHERE failure_key = ?', key);
    if (before) return { failure_key: key, decision: before.decision, repair_n: before.repair_n === null ? undefined : Number(before.repair_n), used: repairsUsedIn(s, lineage), cap: Number(before.cap), hold: meta.hold, kind: before.kind, replayed: true, reason: before.reason };
    const used = repairsUsedIn(s, lineage);
    let decision;
    let n;
    if (meta.hold) decision = 'hold';
    else if (meta.infra) {
      s.run('INSERT INTO infra_retries (lineage, kind, n) VALUES (?, ?, 1) ON CONFLICT (lineage, kind) DO UPDATE SET n = n + 1', lineage, `${f.stage}:${f.target || ''}`);
      const tries = Number(s.get('SELECT n FROM infra_retries WHERE lineage = ? AND kind = ?', lineage, `${f.stage}:${f.target || ''}`).n);
      decision = tries > INFRA_RETRY_MAX ? 'blocked' : 'retry';
    } else if (used >= cap) decision = 'escalate';
    else {
      n = used + 1;
      // The primary key (lineage, n) makes this a reservation: two writers cannot both take the same number.
      s.run('INSERT INTO repairs (lineage, n, failure_key, ticket, ticket_rev, stage, target, kind, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', lineage, n, key, f.ticket.key, f.ticket.rev ?? null, f.stage, f.target || null, f.kind, String(f.reason || meta.text).slice(0, 600), nowIso());
      decision = 'repair';
    }
    const nowUsed = decision === 'repair' ? used + 1 : used;
    s.run('INSERT INTO failure_decisions (failure_key, lineage, ticket, ticket_rev, stage, target, kind, decision, repair_n, used, cap, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      key, lineage, f.ticket.key, f.ticket.rev ?? null, f.stage, f.target || null, f.kind, decision, n ?? null, nowUsed, cap, String(f.reason || meta.text).slice(0, 600), nowIso());
    return { failure_key: key, decision, repair_n: n, used: nowUsed, cap, hold: meta.hold, kind: f.kind, replayed: false, reason: String(f.reason || meta.text) };
  });
}
const repairsUsedIn = (s, lineage) => Number(s.get('SELECT COUNT(*) AS n FROM repairs WHERE lineage = ?', lineage).n);

/** Where the meter of a ticket stands, with every decision that was taken. */
export function repairStatus(root, cfg, t) {
  const lineage = lineageOf(t);
  const cap = repairCap(cfg);
  if (!hasStore(root)) return { ticket: t.key, lineage, used: 0, cap, left: cap, repairs: [], decisions: [] };
  const s = db(root);
  const repairs = s.all('SELECT n, stage, target, kind, reason, at, failure_key FROM repairs WHERE lineage = ? ORDER BY n', lineage).map((r) => ({ ...r, n: Number(r.n) }));
  const decisions = s.all('SELECT failure_key, stage, target, kind, decision, repair_n, reason, at FROM failure_decisions WHERE lineage = ? ORDER BY at, failure_key', lineage);
  const lines = s.all('SELECT lineage, n, opened_at, opened_by, reason, previous FROM lineages WHERE ticket = ? ORDER BY n', t.key);
  return { ticket: t.key, lineage, used: repairs.length, cap, left: Math.max(0, cap - repairs.length), repairs, decisions, lineages: lines.length ? lines : undefined };
}

/**
 * A human opens a new line of work on a ticket whose requirement has changed
 * since the current line began. The old line and its count stay on record and
 * linked; the new line starts at zero. New notes or a plain "try again" are not
 * a reason: without an adopted change of the requirement this is refused.
 */
export function openLineage(root, t, { reason, by = 'human' }) {
  if (!String(reason || '').trim() || String(reason).trim().length < 20) fail('Say why this is a new line of work: what changed in the requirement, in one clear sentence.', 'BAD_LINEAGE');
  const s = db(root);
  return s.tx(() => {
    const current = lineageOf(t);
    const rows = s.all('SELECT lineage, n, requirement_rev FROM lineages WHERE ticket = ? ORDER BY n', t.key);
    const startedAtRev = rows.length ? Number(rows.at(-1).requirement_rev || 1) : 1;
    const rev = Number(t.requirement_rev || 1);
    if (rev <= startedAtRev) fail(`The requirement of ${t.key} has not changed since this line of work began (revision ${rev}). The repair count stays. Adopt the changed requirement first, or take the ticket over yourself.`, 'SAME_REQUIREMENT');
    const n = (rows.length ? Number(rows.at(-1).n) : 1) + 1;
    const lineage = `${t.key}~${n}`;
    if (!rows.length) s.run('INSERT INTO lineages (lineage, ticket, n, opened_at, opened_by, reason, requirement_rev, previous) VALUES (?, ?, 1, ?, ?, ?, 1, NULL)', t.key, t.key, t.created_at || nowIso(), 'engine', 'the ticket as opened');
    s.run('INSERT INTO lineages (lineage, ticket, n, opened_at, opened_by, reason, requirement_rev, previous) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', lineage, t.key, n, nowIso(), by, String(reason).trim().slice(0, 600), rev, current);
    return { lineage, previous: current, requirement_rev: rev };
  });
}
