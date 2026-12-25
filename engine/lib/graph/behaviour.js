// What happens when a record is saved: three answers that are never mixed.
//
//   may_run             what metadata says can run on this object and event (a CANDIDATE: nobody saw it run)
//   ran                 what was observed running in one run (OBSERVED), with the run id and the receipt;
//                       work that started later under its own id is tied to the run that started it
//   failed_assertions   which assertion failed in that run, with its message
//
// A business step (an acceptance criterion, a step of an approved plan) is
// joined to all three: the components it names, which of them may run, which
// were observed, and which tests name them. A candidate that was also observed
// in the run is a SUPPORTED_CAUSE. Nothing here is ever a proven cause, and a
// test that names a class or saves a record is never coverage.
import path from 'node:path';
import { layout } from '../paths.js';
import { parseRef } from '../metadata.js';
import { readJson } from '../util.js';
import { withGraph } from './store.js';
import { runsOnData } from './exec.js';
import { resolve } from './query.js';
import { observationsOf } from '../snapshot-inbox.js';
import { snapshotsAvailable } from '../snapshot-store.js';
import { S } from './semantics.js';

/**
 * The acceptance criteria of a ticket as business steps. Each one is joined to every component the ticket's
 * understanding names: the understanding does not say which component belongs to which criterion.
 */
export function stepsOfTicket(root, key) {
  const dir = layout(root).ticketDir(key);
  const u = readJson(path.join(dir, '01-understanding.json'), null);
  const t = readJson(path.join(dir, '00-ticket.json'), null);
  const criteria = u?.acceptance_criteria || t?.acceptance_criteria || [];
  const refs = [...new Set((u?.affected || []).map((a) => a.component).filter(Boolean))];
  return criteria.map((c) => ({ id: c.id, text: c.text, refs, refs_from: 'every component the understanding of the ticket names' }));
}

/**
 * @param {string} root
 * @param {object} cfg
 * @param {string} orgName
 * @param {{object: string, event?: string, run?: string, steps?: {id: string, text?: string, refs?: string[]}[], ticket?: string, snapshot?: string}} q
 *   run: the id of an observed run (see recordObservation in snapshots.js). Without it, nothing is in "ran".
 *   steps: business steps, each with the components it is about
 */
export function behaviour(root, cfg, orgName, { object, event = 'update', run = null, steps = null, ticket = null, snapshot } = {}) {
  const wanted = steps || (ticket ? stepsOfTicket(root, ticket) : []);
  return withGraph(root, orgName, (g) => {
    const data = runsOnData(g, object, event);
    // the steps of a save hold only what is active (see runsOnData): each of those is a candidate
    const may = [];
    for (const st of data.steps) for (const item of st.items) {
      may.push({ ref: item.ref, type: item.type, name: item.name, step: st.step, step_title: st.title, semantic: S.CANDIDATE, order_known: st.ordered, entry: item.entry || undefined, asynchronous: st.step === '20' ? true : undefined, started_by: item.started_by || undefined, writes: item.writes?.length ? item.writes : undefined });
    }
    // what is switched off, and the versions of a flow that are not active (a snapshot keeps them as separate components)
    const idle = data.does_not_run.map((i) => ({ ref: i.ref, type: i.type, name: i.name, ...(i.step ? { step: i.step, step_title: i.step_title } : {}), why: i.why }));
    // what may run and cannot be placed: a body the org did not hand out, a status nobody stated
    const unknown = [
      ...(data.unknown_flows || []).map((name) => ({ ref: `Flow:${name}`, why: 'its active version has a body the org did not hand out; it may run here' })),
      ...data.not_known.map((i) => ({ ref: i.ref, type: i.type, name: i.name, step: i.step, step_title: i.step_title, why: `${i.why}; it may run here` })),
    ];

    // what was seen, in this run and in the work it started
    const seen = run && snapshotsAvailable(root) ? observationsOf(root, orgName, run) : [];
    const ran = seen.filter((o) => o.kind === 'executed').map((o) => ({ ref: o.ref, run: o.run, at: o.at, semantic: S.OBSERVED, started_by_run: o.detail.parent_run || undefined, receipt: o.receipt || null, backed_by_receipt: o.detail.backed === true, detail: o.detail }));
    const failed = seen.filter((o) => o.kind === 'assertion_failed').map((o) => ({ ref: o.ref, method: o.detail.method || undefined, message: o.detail.message || undefined, run: o.run, at: o.at, receipt: o.receipt || null }));
    const ranRefs = new Set(ran.map((r) => r.ref));

    // tests that name what may run: a place to look, never a measured run
    const tests = [];
    for (const m of may) for (const e of g.all("SELECT * FROM edges WHERE dst = ? AND kind = 'tests' ORDER BY src", m.ref)) tests.push({ test: parseRef(e.src).name, names: m.ref, link: e.semantic || S.TEST_REFERENCE, coverage: S.NOT_MEASURED });

    const mayRefs = new Set(may.map((m) => m.ref));
    const joined = wanted.map((st) => {
      const refs = [];
      const notInMap = [];
      for (const r of st.refs || []) { try { refs.push(resolve(g, r).ref); } catch { notInMap.push(r); } }
      const candidates = refs.filter((r) => mayRefs.has(r)).map((r) => ({ ref: r, semantic: S.CANDIDATE }));
      const observed = ran.filter((o) => refs.includes(o.ref)).map((o) => ({ ref: o.ref, run: o.run, semantic: S.OBSERVED }));
      const both = candidates.filter((c) => ranRefs.has(c.ref));
      return {
        id: st.id, text: st.text, refs_from: st.refs_from,
        candidates, observed,
        supported: both.map((c) => ({ ref: c.ref, semantic: S.SUPPORTED_CAUSE, why: 'metadata says it may run on this save, and it was observed in this run. This supports the step; it does not prove it.' })),
        not_observed: candidates.filter((c) => !ranRefs.has(c.ref)).map((c) => ({ ref: c.ref, semantic: run ? S.NOT_OBSERVED : S.CANDIDATE })),
        named_but_not_on_this_save: refs.filter((r) => !mayRefs.has(r)),
        not_in_map: notInMap,
        tests: tests.filter((t) => refs.includes(t.names)),
      };
    });
    return {
      org: orgName, object: data.object, event: data.event, run,
      may_run: may, does_not_run: idle, unknown,
      ran, ran_semantic: ran.length ? S.OBSERVED : S.NOT_OBSERVED,
      failed_assertions: failed, tests, steps: joined,
      not_covered: data.not_covered,
      from: g.snapshot ? 'snapshot' : 'local source tree', built_at: g.meta('built_at'),
      how_to_read: 'may_run comes from metadata: nobody saw it run. ran holds only what was observed in the named run. A component in may_run that is not in ran did not run as far as anybody saw; that is not proof that it did not.',
    };
  }, { snapshot });
}
