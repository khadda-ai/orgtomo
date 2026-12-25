// A replay: several tickets taken through their stages in one fresh workspace,
// each decided by its seed alone. The same seeds must end the same way, every
// time: the same outcome for every acceptance criterion, resting on the same
// checks, and the same usage counts.
//
// What a seed decides: the kind of ticket (bug, feature, configuration) and
// how its check ends (the test passes; the org holds the wrong value, so the
// check fails; the tester offers a note instead of an observation, so the
// check is a hold).
//
// Counting Salesforce CLI calls: the engine counts a call where it starts the
// CLI (usage.timed). Where that is not wired in, this replay counts the calls
// of each stage from the journal of the stand-in CLI through the same
// function the engine uses (usage.recordCall). It never does both.
import fs from 'node:fs';
import { makeWorkspace, cleanup, fakeState } from '../../helpers.mjs';
import { driver, TARGET_CASE } from '../delivery.mjs';
import { readSfJournal, rng } from '../sim.mjs';
import { addEvidence } from '../../../engine/lib/evidence.js';
import { assertClaim, acceptanceStatus, listClaims } from '../../../engine/lib/claims.js';
import * as U from '../../../engine/lib/usage.js';

const TYPES = ['bug', 'feature', 'config'];
const MODES = ['pass', 'pass', 'fail', 'hold'];

/** Plan faults of the stand-in CLI from now on (an empty list clears them). The counters of earlier faults are dropped. */
function planFaults(ws, faults) {
  fs.rmSync(`${ws.stateFile}.faults.json`, { force: true });
  fakeState(ws, { faults });
}

/** What a seed decides about its ticket. */
export function ticketPlan(seed) {
  const r = rng(seed);
  return { type: TYPES[Math.floor(r() * TYPES.length)], mode: MODES[Math.floor(r() * MODES.length)] };
}

/** The acceptance outcomes of a ticket: for each criterion its outcome and the checks it rests on, by subject and value, never by id. */
export function outcomesOf(root, key) {
  const claims = new Map(listClaims(root, key).map((c) => [c.id, c]));
  return acceptanceStatus(root, key).map((a) => ({
    criterion: a.id, outcome: a.outcome,
    rests_on: a.claims.map((id) => claims.get(id)).map((c) => ({ subject: c.subject, field: c.field, operator: c.operator, expected: c.expected, actual: c.actual ?? null, outcome: c.outcome, org: c.scope.org, observed_as: c.scope.kind }))
      .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
  }));
}

/** The part of a usage report that must be the same in two replays: counts, never times. */
export function countsOf(report) {
  return report.tickets.map((t) => ({
    ticket: t.ticket, calls: t.salesforce_cli.calls, failed: t.salesforce_cli.failed, retries: t.salesforce_cli.retries,
    human: t.human_reviews, answers_given: t.answers_given, journey_runs: t.browser.journey_runs, tokens: t.tokens,
    rows: t.rows.filter((r) => r.metric !== 'sf_wall_ms').map((r) => ({ stage: r.stage, agent: r.agent, metric: r.metric, source: r.source, count: r.count, failed: r.failed })),
  }));
}

/**
 * Take one ticket per seed through its stages.
 * @param {number[]} seeds
 * @param {{overrides?: object, keep?: boolean}} opts keep: return the workspace instead of removing it (the caller removes it)
 * @returns {{tickets: object, outcomes: object, usage: object[], report: object, ws?: object}}
 */
export function replay(seeds, { overrides = {}, keep = false } = {}) {
  const ws = makeWorkspace({ production: null, overrides });
  const { root } = ws;
  try {
    let seen = readSfJournal(ws.stateFile).length;
    const counted = (key) => U.ticketUsage(root, key).salesforce_cli.calls;
    /** Run one stage and make sure its CLI calls are counted once. */
    const stage = (key, name, agent, fn) => {
      const before = counted(key);
      const out = fn();
      const journal = readSfJournal(ws.stateFile);
      const fresh = journal.slice(seen);
      seen = journal.length;
      // A call is a retry when it repeats the command that had just failed.
      let failedOp = null;
      if (counted(key) === before) for (const e of fresh) { const ok = e.outcome === 'ok'; U.recordCall(root, { ticket: key, stage: name, agent, ok, retry: failedOp === e.op }); failedOp = ok ? null : e.op; }
      return out;
    };
    const tickets = {};
    const outcomes = {};
    for (const [i, seed] of seeds.entries()) {
      const key = `RP-${i + 1}`;
      const plan = ticketPlan(seed);
      const d = driver(ws, key, { type: plan.type });
      stage(key, 'open', 'lead', () => d.open());
      stage(key, 'understand', 'analyst', () => d.understand());
      stage(key, 'repro', 'reproducer', () => d.repro());
      stage(key, 'plan', 'planner', () => d.plan());
      stage(key, 'build', 'builder', () => d.build());
      if (plan.mode === 'pass') stage(key, 'test', 'tester', () => d.test());
      // The org holds the wrong value on this build: the engine's check of the criterion is a FAIL.
      // On the way there the org does not answer once: that attempt failed, is counted as failed, and the read is made again.
      else if (plan.mode === 'fail') stage(key, 'test', 'reproducer', () => {
        // the first query of a read for a ticket asks the org which org it is; the one after it is the read itself
        planFaults(ws, [{ op: 'data query', org: 't-dev', skip: 1, times: 1, message: 'ECONNRESET: the org did not answer' }]);
        let first = null;
        try { d.reproduceInBuild({ shows: true }); } catch (e) { first = e.code; }
        planFaults(ws, []);
        if (first !== 'SF_ERROR') throw new Error(`the planned failure of the first read did not happen (${first})`);
        return d.reproduceInBuild({ shows: true });
      });
      // A note is offered instead of an observation of the org: the engine's check is a HOLD.
      else stage(key, 'test', 'tester', () => {
        const note = addEvidence(root, key, { kind: 'file', org: 'dev', actor: 'tester', summary: 'a note about the case', payload: { subject: TARGET_CASE, Escalation_Reason__c: null } });
        return assertClaim(root, key, { acceptance: 'AC1', subject: TARGET_CASE, field: 'Escalation_Reason__c', operator: 'is_null', receipt: note.id, org: 'dev' }, { actor: 'tester' });
      });
      tickets[key] = { seed, ...plan, status: d.ticket().status, stage: d.ticket().stage };
      outcomes[key] = outcomesOf(root, key);
    }
    const report = U.report(root);
    return { tickets, outcomes, usage: countsOf(report), report, ...(keep ? { ws } : {}) };
  } finally { if (!keep) cleanup(ws); }
}
