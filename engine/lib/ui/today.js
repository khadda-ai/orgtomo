// The Today view of one project: what can go on, what waits for a person,
// what is blocked, which facts are out of date, what the work has cost so far
// and the next safe thing to do.
//
// Rules of this view:
//   - one project only. Nothing here is read from another workspace.
//   - a thing that is not known is said to be not known. A cost that nobody
//     recorded is "not recorded", never 0. An org that was never read is
//     "never read", never "fresh".
//   - a job that waits for a sign-in is listed next to the work that goes on,
//     never instead of it.
//   - texts that came from a ticket or from an org are passed on as plain
//     strings. The panel shows them as text.
import { loadConfig, validateConfig, approvalStages, isProduction } from '../config.js';
import * as T from '../ticket.js';
import { listJobs } from '../leases.js';
import { pausedJobs } from '../browser/index.js';
import { brainStatus } from '../brain.js';
import { currentSnapshot, dirtyNow } from '../snapshots.js';
import { currentBinding } from '../binding.js';
import { mayApprove, observedActor } from '../decisions.js';
import { hasStore } from '../store.js';
import { projectOf } from '../scope.js';
import { isDemo, demoProblems } from '../demo.js';
import { langOf } from './projects.js';
import { nowIso } from '../util.js';

/**
 * The default reader of cost: nothing is recorded. The part of the engine that counts usage is given to todayView
 * as `usage`; it returns { recorded: true, since, metrics: [{ id, value, unit, state? }], budget?: {...} }.
 */
export const notRecorded = () => ({ recorded: false });

const waitOf = (t) => t.await || {};

/** What a person can do about a ticket that waits, and whether this person may. */
function decisionOf(cfg, t, actor) {
  const a = waitOf(t);
  const base = { key: t.key, title: t.title || '', stage: a.stage || t.stage, since: a.since || t.updated_at || null, rev: t.rev };
  if (t.status === 'escalated') return { ...base, kind: 'direction', reason: a.reason || '', can_act: true };
  if (a.kind === 'approval') {
    const may = mayApprove(cfg, a.stage, actor);
    return { ...base, kind: 'approval', digest: a.digest || null, can_act: may, ...(may ? {} : { why_not: 'not_approver' }) };
  }
  if (a.kind === 'deploy') return { ...base, kind: a.block_kind === 'parity_hold' ? 'parity_hold' : a.problem ? 'parity_failed' : 'deploy', org: a.org, owner: a.owner || null, problem: a.problem || '', can_act: true };
  return { ...base, kind: a.kind === 'not_reproduced' ? 'not_reproduced' : 'question', details: a.details || [], can_act: true };
}

/** How fresh the facts about one org are. A value that was never taken is null, and the state says "unknown". */
function freshnessOf(root, cfg, name) {
  const out = [];
  const brain = brainStatus(root, cfg, name);
  // the map of the local source files matters for the orgs the team works from; for the others the snapshot is what counts
  if (brain.exists || [cfg.pipeline.build_org, cfg.pipeline.brain_base].includes(name)) out.push(!brain.exists
    ? { org: name, what: 'map', state: 'unknown', as_of: null, count: null, fix: `orgtomo brain sync ${name}` }
    : { org: name, what: 'map', state: brain.stale.length ? 'stale' : 'fresh', as_of: brain.built_at || null, count: brain.stale.length, examples: brain.stale.slice(0, 5), ...(brain.stale.length ? { fix: `orgtomo brain build ${name}` } : {}) });
  const snap = hasStore(root) ? currentSnapshot(root, name) : null;
  const marks = hasStore(root) ? dirtyNow(root, name) : [];
  out.push(!snap
    ? { org: name, what: 'snapshot', state: 'unknown', as_of: null, count: null, fix: `orgtomo snapshot refresh ${name}` }
    : { org: name, what: 'snapshot', state: marks.length ? 'stale' : 'fresh', as_of: snap.verified_at || null, count: marks.length, examples: marks.slice(0, 5).map((m) => m.ref), reasons: [...new Set(marks.map((m) => m.reason))].slice(0, 3), ...(marks.length ? { fix: `orgtomo snapshot refresh ${name}` } : {}) });
  const b = hasStore(root) ? currentBinding(root, name) : null;
  const maxAge = Number(cfg.safety.verify_org_max_age_minutes ?? 720) * 60_000;
  out.push(!b
    ? { org: name, what: 'identity', state: 'unknown', as_of: null, count: null, fix: `orgtomo org verify ${name}` }
    : { org: name, what: 'identity', state: b.status === 'suspended' ? 'conflict' : new Date(nowIso()) - new Date(b.checked_at) > maxAge ? 'stale' : 'fresh', as_of: b.checked_at, count: null, ...(b.status === 'suspended' ? { reasons: [b.reason], fix: `orgtomo human org-changed ${name}` } : {}) });
  return out;
}

/** The cost so far, as the reader of usage gave it. Anything else than a recorded answer is "not recorded". */
function costOf(root, usage) {
  let u = null;
  try { u = usage(root); } catch (e) { return { state: 'inaccessible', reason: String(e.message || e).slice(0, 200) }; }
  if (!u || u.recorded !== true) return { state: 'not_recorded' };
  const metrics = (Array.isArray(u.metrics) ? u.metrics : []).map((m) => ({ id: String(m.id), unit: m.unit ? String(m.unit) : '', ...(typeof m.value === 'number' && Number.isFinite(m.value) ? { value: m.value, state: 'recorded' } : { value: null, state: 'not_recorded' }) }));
  return { state: 'recorded', since: u.since || null, metrics, budget: u.budget && typeof u.budget === 'object' ? u.budget : null };
}

/**
 * @param {string} root workspace folder of the project
 * @param {{usage?: (root: string) => object}} opts usage: the reader of recorded cost (see notRecorded)
 * @returns {object} the view model of the Today screen
 */
export function todayView(root, { usage = notRecorded } = {}) {
  const actor = observedActor();
  const demo = isDemo(root);
  let cfg;
  // A configuration file that cannot even be read is a problem to show, not a reason to show nothing.
  try { cfg = loadConfig(root); } catch (e) {
    const why = `A file under orgtomo.config/ cannot be read: ${String(e.message || e).split('\n')[0]}`;
    return { project: { id: projectOf(root).projectId, label: '', demo, lang: 'en', build_org: null, targets: [], actor }, state: 'degraded', loaded_at: nowIso(), problems: { demo: [], config: [why], warnings: [] }, approvals_after: [],
      resume: [], decisions: [], blocked: [], jobs: { paused: [], waiting: [], going_on: [] }, going_on: { tickets: 0, jobs: 0 }, stale: [], production: [], cost: { state: 'not_recorded' }, next: { kind: 'fix_config', count: 1 }, counts: { tickets: null, done: null } };
  }
  const { errors, warnings } = validateConfig(cfg);
  const broken = demo ? demoProblems(root) : [];
  const project = { id: projectOf(root).projectId, label: String(cfg.orgs.company || ''), demo, lang: langOf(cfg), build_org: cfg.pipeline.build_org, targets: (cfg.pipeline.targets || []).map((x) => x.org), actor };
  const tickets = T.listTickets(root);
  const resume = tickets.filter((t) => t.status === 'running' || t.status === 'hold').map((t) => ({ key: t.key, title: t.title || '', stage: t.stage, status: t.status, since: t.updated_at || null, by: t.status === 'hold' ? 'human' : 'team', rev: t.rev }));
  const decisions = tickets.filter((t) => t.status === 'awaiting_human' || t.status === 'escalated').map((t) => decisionOf(cfg, t, actor)).sort((a, b) => String(a.since).localeCompare(String(b.since)));
  const blocked = tickets.filter((t) => t.status === 'blocked').map((t) => ({ key: t.key, title: t.title || '', stage: t.stage, block_kind: waitOf(t).block_kind || null, reason: waitOf(t).reason || '', by: waitOf(t).by || null, since: waitOf(t).since || t.updated_at || null, rev: t.rev }));
  const jobs = listJobs(root).filter((j) => !['done', 'failed'].includes(j.state));
  const paused = pausedJobs(root);
  const pausedIds = new Set(paused.map((p) => p.job));
  const going = jobs.filter((j) => ['queued', 'running'].includes(j.state)).map((j) => ({ job: j.id, kind: j.kind, org: j.org, ticket: j.ticket, state: j.state, since: j.updated_at }));
  const waitingJobs = jobs.filter((j) => !pausedIds.has(j.id) && ['awaiting_login', 'awaiting_human', 'uncertain'].includes(j.state)).map((j) => ({ job: j.id, kind: j.kind, org: j.org, ticket: j.ticket, state: j.state, since: j.updated_at }));
  const stale = errors.length ? [] : Object.entries(cfg.orgs.orgs || {}).filter(([, o]) => !isProduction(o)).flatMap(([name]) => freshnessOf(root, cfg, name));
  const production = Object.entries(cfg.orgs.orgs || {}).filter(([, o]) => isProduction(o)).map(([name]) => ({ org: name, access: cfg.safety?.production?.access || 'disconnected' }));

  // The next safe thing to do: the first of these that applies. It is a pointer, never an action that runs by itself.
  const oldest = (list) => [...list].sort((a, b) => String(a.since).localeCompare(String(b.since)))[0];
  const next = broken.length ? { kind: 'demo_broken' }
    : errors.length ? { kind: 'fix_config', count: errors.length }
      : decisions.some((d) => d.can_act) ? { kind: 'decide', ticket: oldest(decisions.filter((d) => d.can_act)).key, decision: oldest(decisions.filter((d) => d.can_act)).kind }
        : blocked.length ? { kind: 'unblock', ticket: oldest(blocked).key, block_kind: oldest(blocked).block_kind }
          : paused.length ? { kind: 'sign_in', job: paused[0].job, org: paused[0].org }
            : stale.some((s) => s.state === 'stale') ? { kind: 'refresh', org: stale.find((s) => s.state === 'stale').org, command: stale.find((s) => s.state === 'stale').fix }
              : resume.length ? { kind: 'watch', count: resume.length }
                : { kind: 'none' };

  return {
    project,
    state: broken.length ? 'inaccessible' : errors.length ? 'degraded' : tickets.length || jobs.length ? 'ready' : 'empty',
    loaded_at: nowIso(),
    problems: { demo: broken, config: errors, warnings },
    approvals_after: errors.length ? [] : approvalStages(cfg),
    resume, decisions, blocked,
    jobs: { paused, waiting: waitingJobs, going_on: going },
    // A paused sign-in holds up only itself: this is the work that goes on meanwhile.
    going_on: { tickets: resume.filter((r) => r.status === 'running').length, jobs: going.length },
    stale, production,
    cost: costOf(root, usage),
    next,
    counts: { tickets: tickets.length, done: tickets.filter((t) => t.status === 'done').length },
  };
}
