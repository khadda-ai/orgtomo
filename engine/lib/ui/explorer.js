// The field and save explorer: one component of the org map with who reads
// it, who writes it, who may see or edit it, where each of these is known from
// and what ran. The answers come from the org map and the snapshots; this
// module only puts them into one list of rows.
//
// One list, two views. The panel draws the picture and the table from the
// same rows, so a person who cannot see the picture gets the same evidence.
//
// Three things are never hidden:
//   - what was left out. When a filter or a limit removes rows, the answer
//     carries the numbers: how many the map holds, how many match, how many
//     are shown.
//   - what does not run. A link that only a draft or an old version of a flow
//     has is marked as not running.
//   - what the map cannot know. The blind spots are part of every answer, also
//     when the list of links is empty.
import { loadConfig, org as getOrg, isProduction } from '../config.js';
import { parseRef } from '../metadata.js';
import * as G from '../graph/query.js';
import { consumers } from '../graph/explain.js';
import { fieldAccess } from '../graph/access.js';
import { S, SEMANTICS } from '../graph/semantics.js';
import { graphBuilt } from '../graph/store.js';
import { flowVersions, listSnapshots, currentSnapshot, timeline, freshness } from '../snapshots.js';
import { snapshotsAvailable } from '../snapshot-store.js';
import { packOrg } from '../brain.js';
import { projectOf } from '../scope.js';
import { isDemo } from '../demo.js';
import { observedActor } from '../decisions.js';
import { langOf } from './projects.js';
import { fail, OrgtomoError, nowIso } from '../util.js';

export const RELATIONS = ['reads', 'writes', 'access', 'runs', 'tests', 'refers'];
const WRITES = [S.MAY_WRITE, S.MAY_PERSIST, S.MAY_DELETE, S.ASSIGNS];
const READS = [S.READS, S.READS_PARENT, S.QUERIES, S.QUERIES_CHILD, S.DISPLAYS];
const RUNS = [S.CALLS, S.CALL_CANDIDATE, S.SCHEDULES, S.RUNS_ON, S.GUARDED_BY];
const TESTS = [S.TEST_REFERENCE, S.TEST_CANDIDATE];
const ACCESS_KINDS = ['grants', 'mutes', 'withholds'];
/** Which of the six relations a link is, from its label and its kind. */
export const relationOf = (kind, semantic) => (ACCESS_KINDS.includes(kind) ? 'access' : WRITES.includes(semantic) ? 'writes' : READS.includes(semantic) ? 'reads' : RUNS.includes(semantic) ? 'runs' : TESTS.includes(semantic) ? 'tests' : 'refers');

const quiet = (fn, fallback) => { try { return fn(); } catch (e) { return typeof fallback === 'function' ? fallback(e) : fallback; } };
const snapOpt = (snapshot) => (snapshot && snapshot !== 'default' ? String(snapshot) : undefined);
const whereOf = (proofs) => (proofs || []).map((p) => ({ file: p.file || null, line: p.line || null, detail: p.detail || null, witness: p.witness || null, running: p.scope !== 'not_active' }));
const rights = (detail) => String(detail || '').split(',').map((x) => x.trim()).filter(Boolean);

/** One link as a row. dir "in": the other component acts on the selected one; "out": the selected one acts on the other. */
function row(dir, other, link, { running = true } = {}) {
  const relation = relationOf(link.kind, link.semantic);
  const where = whereOf(link.proofs);
  return {
    id: `${dir}|${other}|${link.kind}`, dir, other, other_type: parseRef(other).type, relation, kind: link.kind, label: link.semantic, means: SEMANTICS[link.semantic]?.means || '',
    confidence: link.confidence || null, running, ...(relation === 'access' ? { rights: rights(link.detail), takes_away: link.kind !== 'grants' } : {}),
    where, known_from: where.some((w) => w.file) ? 'file' : where.some((w) => w.witness) ? 'org' : 'not recorded',
  };
}
/** A row of a snapshot is known from the org: the file it names is the copy the snapshot took. */
const fromOrg = (r) => (r.known_from === 'file' ? { ...r, known_from: 'org' } : r);

/** Every row of one component in one generation of one org, before any filter. */
function allRows(root, orgName, ref, snapshot) {
  const cons = consumers(root, orgName, ref, { snapshot, limit: 1000 });
  const out = G.links(root, orgName, ref, { dir: 'out', limit: 500, snapshot });
  const rows = [
    ...cons.items.map((i) => row('in', i.ref, i)),
    ...cons.not_running.map((i) => row('in', i.ref, { ...i, semantic: i.would_be || i.semantic }, { running: false })),
    ...out.items.filter((e) => !['part_of', 'version_of'].includes(e.kind)).map((e) => row('out', e.dst, e)),
  ];
  return { rows, cons, out_total: out.total, out_read: out.items.length };
}

/** The orgs of a project with what can be asked about each: the local map, and the snapshots of the org itself. */
export function explorerOrgs(root) {
  const cfg = loadConfig(root);
  return Object.entries(cfg.orgs.orgs || {}).map(([name, o]) => ({
    org: name, role: o.role, production: isProduction(o),
    local_map: graphBuilt(root, name),
    snapshots: snapshotsAvailable(root) ? listSnapshots(root, name).filter((s) => ['published', 'superseded'].includes(s.status)).map((s) => ({ id: s.id, seq: s.seq, status: s.status, verified_at: s.verified_at, current: currentSnapshot(root, name)?.id === s.id })) : [],
    personas: Object.keys(o.personas || {}),
  }));
}

/** Search the map of one org by words. The answer says how many matched and how many are shown. */
export function explorerFind(root, { org, q, snapshot, limit = 25 } = {}) {
  const cfg = loadConfig(root);
  const orgName = getOrg(cfg, org || packOrg(root, cfg)).name;
  const r = G.findAll(root, orgName, q, { limit: Math.max(1, Math.min(Number(limit) || 25, 100)), snapshot: snapOpt(snapshot) });
  return { org: orgName, query: String(q || ''), total: r.total, shown: r.shown, not_shown: Math.max(0, r.total - r.shown), items: r.items.map((i) => ({ ref: i.ref, type: i.type, name: i.name, object: i.object || null, label: i.label || null })), scope: r.scope || null };
}

/**
 * @param {string} root workspace folder of the project
 * @param {{org?: string, ref: string, snapshot?: string, relation?: string, running?: string, limit?: number, offset?: number}} q
 *   snapshot: not given = the local map (or the current snapshot when there is no local map); 'head', 'previous' or a snapshot id
 *   relation: one of RELATIONS, or 'all'; running: 'all' | 'yes' | 'no'
 * @returns {object} the view model of the explorer for one component
 */
export function explorerView(root, { org, ref, snapshot, relation = 'all', running = 'all', limit = 40, offset = 0 } = {}) {
  const cfg = loadConfig(root);
  const orgName = getOrg(cfg, org || packOrg(root, cfg)).name;
  const snap = snapOpt(snapshot);
  const project = { id: projectOf(root).projectId, label: String(cfg.orgs.company || ''), demo: isDemo(root), lang: langOf(cfg), actor: observedActor() };
  if (!G.graphExists(root, orgName)) return { project, org: orgName, built: false, build: `orgtomo brain sync ${orgName}`, orgs: explorerOrgs(root) };
  // no component named yet: the screen shows the search and the orgs
  if (!String(ref || '').trim()) return { project, org: orgName, built: true, orgs: explorerOrgs(root), component: null, asked: { snapshot: snap || 'default' } };
  const card = G.card(root, orgName, ref, { snapshot: snap });
  const got = allRows(root, orgName, card.ref, snap);
  const { cons, out_total: outTotal, out_read: outRead } = got;
  const rows = card.freshness?.from === 'snapshot' ? got.rows.map(fromOrg) : got.rows;
  const wanted = RELATIONS.includes(relation) ? relation : 'all';
  const run = ['yes', 'no'].includes(running) ? running : 'all';
  const matching = rows.filter((r) => (wanted === 'all' || r.relation === wanted) && (run === 'all' || r.running === (run === 'yes')));
  const max = Math.max(1, Math.min(Number(limit) || 40, 200));
  const from = Math.max(0, Number(offset) || 0);
  const shown = matching.slice(from, from + max);
  // what the map holds for this component, counted by the map itself: the list above may be shorter than that
  const inHeld = Object.entries(card.in || {}).filter(([k]) => !['part_of', 'version_of'].includes(k)).reduce((n, [, v]) => n + v, 0);
  const outHeld = Object.entries(card.out || {}).filter(([k]) => !['part_of', 'version_of'].includes(k)).reduce((n, [, v]) => n + v, 0);
  const read = rows.length;
  const counts = {
    held: inHeld + outHeld, read, matching: matching.length, shown: shown.length,
    filtered_out: read - matching.length, not_shown: matching.length - shown.length, not_read: Math.max(0, inHeld + outHeld - read),
    partial: inHeld + outHeld > read || outTotal > outRead,
    by_relation: Object.fromEntries(RELATIONS.map((r) => [r, rows.filter((x) => x.relation === r).length])),
    not_running: rows.filter((r) => !r.running).length,
    offset: from, limit: max,
  };

  // who may see or edit it: the grants that were read, and an answer per described person
  const isField = card.type === 'CustomField';
  const personas = Object.keys(cfg.orgs.orgs[orgName]?.personas || {});
  const access = !isField ? null : {
    grants: rows.filter((r) => r.relation === 'access').map((r) => ({ by: r.other, rights: r.rights, takes_away: r.takes_away, where: r.where })),
    personas: personas.map((p) => ({ persona: p, ...Object.fromEntries(['read', 'edit'].map((action) => [action, quiet(() => { const a = fieldAccess(root, cfg, orgName, { field: card.name, action, persona: p, snapshot: snap }); return { label: a.semantic, basis: a.basis, reasons: a.reasons }; }, (e) => ({ label: S.UNKNOWN, basis: 'the question could not be answered', reasons: [String(e.message || e)] }))])) })),
    note: personas.length ? null : 'no_persona',
  };

  // flows around this component, with the version that runs in this org
  const flows = [...new Set([card.ref, ...rows.map((r) => r.other)].filter((r) => /^Flow:/.test(r)).map((r) => parseRef(r).name))];
  const versions = flows.map((name) => {
    const v = snapshotsAvailable(root) ? quiet(() => flowVersions(root, orgName, name, snap && snap !== 'local' ? { snapshot: snap } : {}), null) : null;
    return v ? { flow: name, known: true, label: v.semantic, active: v.active ? { number: v.active.number, status: v.active.status, id: v.active.id, body: v.active.body, modified_at: v.active.modified_at } : null, latest: v.latest ? { number: v.latest.number, status: v.latest.status, id: v.latest.id, body: v.latest.body, modified_at: v.latest.modified_at } : null, latest_is_active: v.latest_is_active, checked_at: v.checked_at } : { flow: name, known: false };
  });

  // what may run on a save, and what was seen
  const objectName = card.type === 'CustomObject' ? card.name : card.object || null;
  const save = !objectName ? null : quiet(() => { const r = G.runsOn(root, orgName, objectName, 'update', { snapshot: snap }); return { object: objectName, event: 'update', label: S.CANDIDATE, steps: r.steps.filter((s) => s.items.length).map((s) => ({ step: s.step, title: s.title, ordered: s.ordered, items: s.items.map((i) => ({ ref: i.ref, status: i.status || null, reads: (i.reads || []).includes(card.name.split('.').pop()), writes: (i.writes || []).includes(card.name.split('.').pop()) })) })), not_covered: r.not_covered || [] }; }, (e) => ({ object: objectName, error: String(e.message || e) }));
  const tl = snapshotsAvailable(root) ? quiet(() => timeline(root, orgName, card.ref, { limit: 100 }), { structural: [], observed: [] }) : { structural: [], observed: [] };
  const fresh = quiet(() => freshness(root, cfg, orgName, [card.ref]).items[0], null);

  const mine = quiet(() => G.unknownsOf(root, orgName, card.ref, { snapshot: snap }), { unknowns: [], also: [] });
  const blind = [
    ...cons.limits.map((l) => ({ area: l.area, label: l.semantic, reason: l.reason || '' })),
    ...(mine.also || []).map((text) => ({ area: card.type, label: S.UNKNOWN, reason: text })),
    ...(mine.unknowns || []).map((u) => ({ area: 'this component', label: S.UNKNOWN, reason: `${u.kind}: ${u.detail || ''}`.trim(), file: u.file || null, line: u.line || null })),
    ...(card.scope ? [{ area: 'scope', label: S.PARTIAL, reason: card.scope }] : []),
    ...(card.note ? [{ area: 'this component', label: card.flags.includes('restricted') ? S.RESTRICTED : S.UNKNOWN, reason: card.note }] : []),
  ];
  // the list is never empty: an answer without a named gap still is not proof that nothing else uses the component
  if (!blind.length) blind.push({ area: 'the map', label: S.NO_STATIC_EDGE, reason: SEMANTICS[S.NO_STATIC_EDGE].means });

  return {
    project, org: orgName, built: true, orgs: explorerOrgs(root),
    asked: { snapshot: snap || 'default', relation: wanted, running: run },
    from: card.freshness?.from || 'local source tree', snapshot: card.freshness?.snapshot || null, built_at: card.built_at || null,
    component: { ref: card.ref, type: card.type, name: card.name, object: card.object || null, label: card.label || null, path: card.path || null, in_source: card.in_source, flags: card.flags, facts: card.facts || {}, version: card.version || null },
    rows: shown, counts,
    access, versions, save,
    ran: { label: tl.observed.length ? S.OBSERVED : S.NOT_OBSERVED, events: tl.observed.map((o) => ({ at: o.at, kind: o.kind, run: o.run || null, receipt: o.receipt || null, ticket: o.ticket || null, backed: o.detail?.backed === true, detail: { method: o.detail?.method || null, subject: o.detail?.subject || null, value: o.detail?.value ?? null, has_value: o.detail ? Object.hasOwn(o.detail, 'value') : false } })) },
    timeline: tl.structural.map((x) => ({ at: x.at, kind: x.kind, snapshot: x.snapshot || null, event: x.event || null, ticket: x.ticket || null, detail: x.detail || {} })),
    freshness: { stale: Boolean(card.freshness?.stale), reasons: card.freshness?.reasons || [], parity: fresh?.parity || null, verified_at: fresh?.verifiedAt || null, state: fresh?.state || null, label: fresh?.semantic || null },
    blind_spots: blind,
    loaded_at: nowIso(),
  };
}

const sideOf = (cfg, side) => { const s = typeof side === 'string' ? { org: side.split('@')[0], snapshot: side.split('@')[1] } : side || {}; return { org: getOrg(cfg, s.org).name, snapshot: snapOpt(s.snapshot) }; };

/**
 * What differs for one component between two orgs, or between two snapshots of one org.
 * @param {{ref: string, a: string|{org: string, snapshot?: string}, b: string|{org: string, snapshot?: string}}} q  a side as text: "org" or "org@snapshot"
 * @returns {{ref: string, a: object, b: object, only_a: object[], only_b: object[], changed: object[], same: number, flows: object[]}}
 */
export function explorerDiff(root, { ref, a, b } = {}) {
  const cfg = loadConfig(root);
  if (!String(ref || '').trim()) fail('Name the component to compare.', 'NO_REF');
  const sides = [sideOf(cfg, a), sideOf(cfg, b)];
  const read = (s) => {
    if (!G.graphExists(root, s.org)) return { ...s, state: 'no_map', rows: [], build: `orgtomo brain sync ${s.org}` };
    try {
      const card = G.card(root, s.org, ref, { snapshot: s.snapshot });
      return { ...s, state: 'present', from: card.freshness?.from, snapshot_id: card.freshness?.snapshot?.id || null, built_at: card.built_at, version: card.version || null, rows: allRows(root, s.org, card.ref, s.snapshot).rows };
    } catch (e) {
      if (e instanceof OrgtomoError && ['NOT_IN_GRAPH', 'NO_SNAPSHOT', 'NO_GRAPH'].includes(e.code)) return { ...s, state: e.code === 'NOT_IN_GRAPH' ? 'not_in_map' : 'no_map', rows: [], reason: e.message };
      throw e;
    }
  };
  const [A, B] = sides.map(read);
  const key = (r) => r.id;
  const byA = new Map(A.rows.map((r) => [key(r), r]));
  const byB = new Map(B.rows.map((r) => [key(r), r]));
  const sig = (r) => JSON.stringify([r.label, r.confidence, r.running, r.rights || null]);
  const changed = [...byA.keys()].filter((k) => byB.has(k) && sig(byA.get(k)) !== sig(byB.get(k))).map((k) => ({ id: k, other: byA.get(k).other, relation: byA.get(k).relation, a: { label: byA.get(k).label, confidence: byA.get(k).confidence, running: byA.get(k).running }, b: { label: byB.get(k).label, confidence: byB.get(k).confidence, running: byB.get(k).running } }));
  const names = [...new Set([ref, ...A.rows.map((r) => r.other), ...B.rows.map((r) => r.other)].filter((r) => /^Flow:/.test(r)).map((r) => parseRef(r).name))];
  const versionOf = (s, name) => { const v = snapshotsAvailable(root) ? quiet(() => flowVersions(root, s.org, name, s.snapshot && s.snapshot !== 'local' ? { snapshot: s.snapshot } : {}), null) : null; return v ? { known: true, label: v.semantic, active: v.active?.number ?? null, latest: v.latest?.number ?? null, latest_status: v.latest?.status || null } : { known: false }; };
  const flows = names.map((name) => { const va = versionOf(sides[0], name); const vb = versionOf(sides[1], name); return { flow: name, a: va, b: vb, differs: !va.known || !vb.known ? null : va.active !== vb.active || va.latest !== vb.latest }; });
  const strip = ({ rows, ...rest }) => ({ ...rest, links: rows.length });
  return {
    ref, a: strip(A), b: strip(B),
    only_a: A.rows.filter((r) => !byB.has(key(r))), only_b: B.rows.filter((r) => !byA.has(key(r))), changed,
    same: [...byA.keys()].filter((k) => byB.has(k) && sig(byA.get(k)) === sig(byB.get(k))).length,
    flows,
    comparable: A.state === 'present' && B.state === 'present',
  };
}
