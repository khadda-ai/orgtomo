// Budget: how much work one ticket may use, and what happens when it is used up.
//
// A budget limits three things per ticket: Salesforce CLI calls, seconds a
// browser worked, and tokens (only as far as a host reported them). The limits
// are in pipeline.yaml (budget.per_ticket). A limit that is missing means "no
// limit"; it never stops a ticket.
//
// Work is of two kinds, and the budget treats them differently:
//
//   optional    work that makes a result nicer and that the result does not
//               depend on: a refresh, one more regression class than the plan
//               names, a better order of search results. When a limit is
//               reached it is paused or refused. The caller goes on without it
//               and never reports a result for it.
//   mandatory   a gate, the check of which org answers, a claim check, a
//               read-back after a save, a test the plan names, a backup. It is
//               never skipped, never made smaller and never replaced by
//               something cheaper because of a budget. When a limit is reached
//               and such work is next, the ticket waits for a person.
//
// A budget is about how much is done. It is never about which model does it:
// the model of an agent is what agents.yaml says, with or without budget left.
import { budgetSettings, BUDGET_METRICS } from './evals/settings.js';
import { ticketUsage, NOT_REPORTED, NOT_MEASURED } from './usage.js';
import { defineSchema, openStore, hasStore } from './store.js';
import { readTicket } from './ticketstore.js';
import { block } from './ticket.js';
import { loadCatalogue, resolveModel } from './models.js';
import { nowIso, fail } from './util.js';
import { assertStoreReadable } from './evals/health.js';

defineSchema('budget', 1, `
CREATE TABLE IF NOT EXISTS budget_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, metric TEXT NOT NULL, extra INTEGER NOT NULL,
  note TEXT NOT NULL, source TEXT NOT NULL, at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS budget_grants_ticket ON budget_grants (ticket);
`);

const db = (root) => openStore(root).use('budget');
const WORK = /^[a-z][a-z0-9-]{1,39}$/;

/**
 * Kinds of work that are always mandatory. A caller that passes one of them as
 * "optional" is not believed.
 */
export const MANDATORY = ['gate', 'org-identity', 'preflight', 'claim-check', 'read-back', 'planned-test', 'reconcile', 'backup'];
export const isMandatoryKind = (work) => MANDATORY.some((m) => work === m || String(work).startsWith(`${m}-`));

/** What a person added to the limits of one ticket. */
export const listGrants = (root, key) => (hasStore(root) ? db(root).all('SELECT * FROM budget_grants WHERE ticket = ? ORDER BY id', key).map((g) => ({ ...g, extra: Number(g.extra) })) : []);

/** What the ticket used of one limited thing, or null when nobody measured it. */
function usedOf(metric, u) {
  if (metric === 'sf_calls') return u.salesforce_cli.calls === NOT_MEASURED ? { used: null, why: 'no Salesforce CLI call was counted in this workspace yet' } : { used: u.salesforce_cli.calls };
  if (metric === 'browser_seconds') {
    if (u.browser.seconds !== NOT_MEASURED) return { used: u.browser.seconds };
    // No measured browser time: the time between the start and the last update of each journey run is an upper limit.
    return { used: u.browser.journey_wall_seconds, basis: 'the run times of the journeys (an upper limit)' };
  }
  const parts = [u.tokens.in, u.tokens.out];
  if (parts.every((p) => p === NOT_REPORTED)) return { used: null, why: 'no host reported token numbers for this ticket' };
  const missing = ['in', 'out'].filter((k) => u.tokens[k] === NOT_REPORTED);
  return { used: parts.reduce((a, p) => a + (p === NOT_REPORTED ? 0 : p.total), 0), ...(missing.length ? { basis: `only what was reported (${missing.join(' and ')} not reported)` } : {}) };
}

/**
 * Where a ticket stands against its limits.
 * @param {string} root
 * @param {object} cfg
 * @param {string} key ticket key
 * @returns {{ticket: string, limited: boolean, metrics: object, reached: string[], warning: string[], unknown: string[], on_limit: string}}
 */
export function budgetStatus(root, cfg, key) {
  assertStoreReadable(root);
  if (!readTicket(root, key)) fail(`No ticket ${key}.`, 'NO_TICKET');
  const set = budgetSettings(cfg);
  const u = ticketUsage(root, key);
  const grants = listGrants(root, key);
  const metrics = {};
  const reached = [];
  const warning = [];
  const unknown = [];
  for (const m of Object.keys(BUDGET_METRICS)) {
    const base = set.limits[m];
    if (base === null) { metrics[m] = { what: BUDGET_METRICS[m], limit: 'no limit', state: 'no limit' }; continue; }
    const extra = grants.filter((g) => g.metric === m).reduce((a, g) => a + g.extra, 0);
    const limit = base + extra;
    const got = usedOf(m, u);
    if (got.used === null) { metrics[m] = { what: BUDGET_METRICS[m], limit, ...(extra ? { added_by_a_person: extra } : {}), used: m === 'tokens' ? NOT_REPORTED : NOT_MEASURED, state: 'cannot be checked', why: got.why }; unknown.push(m); continue; }
    const state = got.used >= limit ? 'reached' : got.used >= limit * set.warnAt ? 'warning' : 'ok';
    metrics[m] = { what: BUDGET_METRICS[m], limit, ...(extra ? { added_by_a_person: extra } : {}), used: got.used, left: Math.max(0, limit - got.used), state, ...(got.basis ? { counted_from: got.basis } : {}) };
    if (state === 'reached') reached.push(m);
    if (state === 'warning') warning.push(m);
  }
  return { ticket: key, limited: Object.values(set.limits).some((l) => l !== null), metrics, reached, warning, unknown, on_limit: set.onLimit };
}

const say = (st, m) => `${st.metrics[m].used} of ${st.metrics[m].limit} ${BUDGET_METRICS[m]}`;

/**
 * May this work be done now, as far as the budget of the ticket goes?
 *
 *   run              go on
 *   pause | refuse   optional work only: it is not done. The caller goes on without it and reports no result for it.
 *   wait_for_human   mandatory work and a limit is reached: nothing is skipped or replaced. The ticket is blocked until a person decides.
 *
 * @param {string} root
 * @param {object} cfg
 * @param {string} key ticket key
 * @param {{work: string, optional?: boolean}} what work: a short name for the work; optional: true only for work the result does not depend on
 * @returns {{decision: 'run'|'pause'|'refuse'|'wait_for_human', work: string, mandatory: boolean, message: string}}
 */
export function allow(root, cfg, key, { work, optional = false } = {}) {
  if (!WORK.test(String(work || ''))) fail('Name the work in one short lowercase word (for example "gate", "read-back", "extra-regression").', 'BAD_WORK');
  const mandatory = optional !== true || isMandatoryKind(work);
  const st = budgetStatus(root, cfg, key);
  const out = { work, mandatory, ...(optional === true && mandatory ? { note: `"${work}" is always mandatory. It was asked for as optional; that was not accepted.` } : {}) };
  if (!st.limited) return { decision: 'run', ...out, message: 'This workspace has no budget limits.' };
  if (st.reached.length) {
    const used = st.reached.map((m) => say(st, m)).join('; ');
    if (!mandatory) return { decision: st.on_limit, ...out, reached: st.reached, message: `The budget of ${key} is used up (${used}). "${work}" is optional, so it is not done. Go on without it and do not report a result for it.` };
    const how = st.reached.map((m) => `orgtomo human budget-extend ${key} ${m} <how many more> <why>`).join('  or  ');
    const message = `The budget of ${key} is used up (${used}). "${work}" is required: it is not skipped, not made smaller and not replaced by something cheaper. A person decides whether the ticket may use more: ${how} (or raise budget.per_ticket in pipeline.yaml), then resume the ticket.`;
    const t = readTicket(root, key);
    let blocked = t.status === 'blocked';
    if (['running', 'awaiting_human', 'escalated', 'hold'].includes(t.status)) { block(root, cfg, key, { reason: message, source: 'engine', kind: 'customer_decision' }); blocked = true; }
    return { decision: 'wait_for_human', ...out, reached: st.reached, ticket_blocked: blocked, message };
  }
  if (st.unknown.length && !mandatory) {
    const why = st.unknown.map((m) => `${BUDGET_METRICS[m]}: ${st.metrics[m].why}`).join('; ');
    return { decision: 'pause', ...out, cannot_be_checked: st.unknown, message: `A limit of ${key} cannot be checked (${why}). "${work}" is optional, so it waits. Remove the limit in pipeline.yaml, or have the numbers reported (orgtomo usage record), then ask again.` };
  }
  return {
    decision: 'run', ...out,
    ...(st.warning.length ? { warning: st.warning.map((m) => say(st, m)) } : {}),
    ...(st.unknown.length ? { cannot_be_checked: st.unknown } : {}),
    message: st.warning.length ? `Close to a limit: ${st.warning.map((m) => say(st, m)).join('; ')}.` : 'Within the budget.',
  };
}

/**
 * A person lets one ticket use more than the limit. Reached only through the human doors.
 * @param {{metric: string, extra: number, note: string, source?: string}} g
 */
export function extend(root, cfg, key, { metric, extra, note = '', source = 'terminal' } = {}) {
  if (!readTicket(root, key)) fail(`No ticket ${key}.`, 'NO_TICKET');
  if (!Object.hasOwn(BUDGET_METRICS, metric)) fail(`Name what to raise: ${Object.keys(BUDGET_METRICS).join(', ')}.`, 'BAD_BUDGET');
  if (budgetSettings(cfg).limits[metric] === null) fail(`${key} has no limit for ${BUDGET_METRICS[metric]}, so there is nothing to raise.`, 'BAD_BUDGET');
  if (!Number.isInteger(extra) || extra <= 0) fail('Say how many more, as a whole number above zero.', 'BAD_BUDGET');
  if (String(note).trim().length < 10) fail('Say why this ticket may use more, in a few words.', 'BAD_BUDGET');
  const s = db(root);
  s.tx(() => s.run('INSERT INTO budget_grants (ticket, metric, extra, note, source, at) VALUES (?, ?, ?, ?, ?, ?)', key, metric, extra, String(note).trim().slice(0, 300), String(source), nowIso()));
  const st = budgetStatus(root, cfg, key);
  return { ticket: key, raised: metric, by: extra, now: st.metrics[metric], next: readTicket(root, key).status === 'blocked' ? `Resume the ticket: /orgtomo:resume ${key} <note>` : `orgtomo next ${key}` };
}

/**
 * The model an agent runs on. The budget is not an input of this function, and
 * nothing in the engine changes a model because a limit was reached.
 * @returns {{agent: string, model: string, resolved: string, effort: string}}
 */
export function agentModel(root, cfg, agent) {
  const def = cfg.agents?.agents?.[agent] || fail(`Unknown agent "${agent}".`, 'UNKNOWN_AGENT');
  return { agent, model: def.model, resolved: resolveModel(loadCatalogue(root), def.model), effort: def.effort };
}
