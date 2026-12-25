// Questions the agents and the control panel ask the org graph. Every answer
// starts with counts, so a caller can decide what to open next instead of
// reading whole files. Every link in an answer carries its confidence, its
// exact label (see semantics.js) and the place it was seen.
//
// Every question takes { snapshot } as an option: not given, the map of the
// local source tree is asked (or the current snapshot when there is no local
// map); 'head', 'previous' or a snapshot id asks that generation of the org.
//
// A component that the configuration puts outside the scope (flag "hidden")
// is not shown, not counted and not found by a search. Asking for it by name
// gives the same answer as asking for a name that does not exist.
import { parseRef } from '../metadata.js';
import { fail } from '../util.js';
import { graphBuiltAnywhere, sqliteAvailable, withGraph } from './store.js';
import { runsOnData, automationByObject, runState } from './exec.js';
import { defaultSemantic, S } from './semantics.js';
import { openDirtyMarks } from '../snapshot-store.js';

const KIND_RANK = ['writes', 'reads', 'dml', 'queries', 'calls', 'enqueues', 'runs_on', 'guarded_by', 'tests', 'extends', 'implements', 'uses', 'shows', 'lookup', 'includes', 'instance_of', 'version_of', 'grants', 'mutes', 'withholds', 'refers', 'part_of'];
const rank = (kind) => { const i = KIND_RANK.indexOf(kind); return i < 0 ? KIND_RANK.length : i; };
const CONF_RANK = { confirmed: 0, proven: 1, inferred: 2 };
/** The kinds of component that are switched on or off as a whole. Only for these is "does it run" asked. */
const RUN_TYPES = new Set(['Flow', 'FlowVersion', 'ApexTrigger', 'ValidationRule', 'DuplicateRule', 'EntitlementProcess', 'Workflow', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules']);
/** Links that carry a dependency further: if A calls B and B changes, A is touched too. */
const CARRY = new Set(['calls', 'enqueues', 'extends', 'implements', 'uses', 'includes']);
const BLIND = {
  CustomField: ['Reports, dashboards and e-mail templates are read only when they are retrieved (they are not in the default list of types), so a field can be used there without a link here.', 'Integrations and API clients read and write fields without any trace in metadata.'],
  CustomObject: ['Integrations and API clients use objects without any trace in metadata.'],
  ApexClass: ['A class created by name at run time (Type.forName) or called from a managed package leaves no link.'],
  Flow: ['A flow started from a button URL, an external system or a managed package leaves no link.'],
};

export const parseNode = (r) => (r ? { ...r, in_source: Boolean(r.in_source), flags: JSON.parse(r.flags || '[]'), facts: JSON.parse(r.facts || '{}') } : null);
export const parseEdge = (r) => ({ src: r.src, kind: r.kind, dst: r.dst, confidence: r.confidence, semantic: r.semantic || defaultSemantic(r.kind), witnesses: JSON.parse(r.witnesses || '[]'), detail: r.detail || undefined });
/** The places a link was seen, with what each place says (a graph built by Orgtomo 0.3 has the first four only). */
export const proofsOf = (g, edgeId) => g.all('SELECT * FROM proofs WHERE edge_id = ?', edgeId).map((p) => ({ witness: p.witness, file: p.file || undefined, line: p.line || undefined, detail: p.detail || undefined, semantic: p.semantic || undefined, scope: p.scope || undefined, condition: p.condition || undefined, phase: p.phase || undefined, via: p.via || undefined }));

/** What is outside the scope of this workspace: never shown, never counted. */
const HIDDEN = `flags LIKE '%"hidden"%'`;
const NOT_HIDDEN = `flags NOT LIKE '%"hidden"%'`;
/** SQL that keeps a link only when the component in `col` is in scope. Empty when nothing is hidden, so the common case costs nothing. */
export function scopeOf(g) {
  const any = g.get(`SELECT COUNT(*) AS n FROM nodes WHERE ${HIDDEN}`).n > 0;
  // the note depends on the configuration only, never on what was asked: it cannot be used to probe for a name
  const limited = any || g.meta('scope_limited') === true;
  return {
    limited,
    not: (col) => (any ? ` AND ${col} NOT IN (SELECT ref FROM nodes WHERE ${HIDDEN})` : ''),
    note: limited ? 'Some components are outside the scope of this workspace (brain.exclude_folders). They are not shown and not counted here.' : undefined,
  };
}

/** How many single-letter edits turn a into b (capped: stops caring above `max`). */
function editDistance(a, b, max = 4) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); best = Math.min(best, cur[j]); }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Names close to a name that is not in the graph: same type first, a few typing mistakes away. */
function suggestions(g, text) {
  const type = text.includes(':') ? text.split(':')[0] : null;
  const name = text.split(':').pop().toLowerCase();
  const leaf = name.split('.').pop();
  const pool = type ? g.all(`SELECT ref, name FROM nodes WHERE lower(type) = lower(?) AND ${NOT_HIDDEN} LIMIT 20000`, type) : g.all(`SELECT ref, name FROM nodes WHERE ${NOT_HIDDEN} LIMIT 20000`);
  const scored = [];
  for (const r of pool) {
    const n = r.name.toLowerCase();
    const d = Math.min(editDistance(n, name), editDistance(n.split('.').pop(), leaf) + (n.split('.')[0] === name.split('.')[0] ? 0 : 1));
    if (d <= Math.max(2, Math.floor(leaf.length / 4))) scored.push([d, r.ref]);
    else if (leaf.length > 4 && n.includes(leaf)) scored.push([5, r.ref]);
  }
  return scored.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1])).slice(0, 5).map((x) => x[1]);
}

/** Find the node a caller means: exact ref, exact ref in another letter case, or a unique name. */
export function resolve(g, ref) {
  const text = String(ref || '').trim();
  if (!text) fail('Name a component, for example ApexClass:CaseService or CustomField:Case.Priority.', 'NO_REF');
  let n = g.get(`SELECT * FROM nodes WHERE ref = ? AND ${NOT_HIDDEN}`, text) || g.get(`SELECT * FROM nodes WHERE lower(ref) = lower(?) AND ${NOT_HIDDEN}`, text);
  if (!n && !text.includes(':')) {
    const hits = g.all(`SELECT * FROM nodes WHERE lower(name) = lower(?) AND ${NOT_HIDDEN} ORDER BY in_source DESC LIMIT 6`, text);
    if (hits.length === 1) [n] = hits;
    else if (hits.length > 1) fail(`"${text}" is the name of ${hits.length} components: ${hits.map((h) => h.ref).join(', ')}. Use the full form Type:Name.`, 'AMBIGUOUS');
  }
  if (!n) {
    const near = suggestions(g, text);
    fail(`${text} is not in the org graph.${near.length ? ` Did you mean: ${near.join(', ')}?` : ''} Check the exact API name with: orgtomo brain find <org> <words>`, 'NOT_IN_GRAPH');
  }
  return parseNode(n);
}

/** True when the org has a map to ask: of the local source tree, or of a snapshot. */
export function graphExists(root, orgName) { return sqliteAvailable() && graphBuiltAnywhere(root, orgName); }

/** The coverage table, with the label of each row when the graph has one. */
export const coverageRows = (g) => g.all(`SELECT type, in_source, parsed, with_links, in_org, links_supported, note${g.has('coverage', 'semantic') ? ', status, semantic' : ''} FROM coverage ORDER BY in_source DESC, type`).map((c) => ({ ...c, status: c.status || undefined, semantic: c.semantic || undefined }));

/** Size, confidence, coverage and health of the graph of one org. */
export function graphSummary(root, orgName, opts = {}) {
  return withGraph(root, orgName, (g) => ({
    org: orgName, built_at: g.meta('built_at'), source: g.meta('source'), engine: g.meta('engine'),
    origin: g.meta('origin') || 'local', snapshot: g.meta('snapshot') || undefined,
    nodes: g.meta('nodes'), in_source: g.meta('in_source'), edges: g.meta('edges'),
    by_kind: g.meta('by_kind') || {}, by_confidence: g.meta('by_confidence') || {}, by_semantic: g.meta('by_semantic') || undefined,
    unknowns: g.meta('unknowns') || 0, unknowns_by_kind: g.meta('unknowns_by_kind') || {},
    second_witness: g.meta('second_witness'), witness_at: g.meta('witness_at'),
    coverage: coverageRows(g),
    health: g.meta('health'),
    busiest_objects: automationByObject(g, { limit: 12 }),
  }), opts);
}

const likeText = (w) => w.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Search by words: every word must appear in the name, the label or the object. "%" and "_" are plain text.
 * An exact name always comes first, however many other matches there are.
 * @returns {{total:number, shown:number, items:object[]}}
 */
export function findAll(root, orgName, text, { limit = 25, snapshot } = {}) {
  const words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!words.length) return { total: 0, shown: 0, items: [] };
  return withGraph(root, orgName, (g) => {
    const where = `${NOT_HIDDEN} AND ${words.map(() => "(lower(name) LIKE ? ESCAPE '\\' OR lower(ifnull(label, '')) LIKE ? ESCAPE '\\' OR lower(ifnull(object, '')) LIKE ? ESCAPE '\\')").join(' AND ')}`;
    const args = words.flatMap((w) => [`%${likeText(w)}%`, `%${likeText(w)}%`, `%${likeText(w)}%`]);
    const q = words.join(' ');
    const total = g.get(`SELECT COUNT(*) AS n FROM nodes WHERE ${where}`, ...args).n;
    const exact = g.all(`SELECT ref, type, name, object, label, in_source FROM nodes WHERE ${NOT_HIDDEN} AND (lower(name) = ? OR lower(name) LIKE ? ESCAPE '\\') LIMIT 300`, q, `%.${likeText(q)}`);
    const rest = g.all(`SELECT ref, type, name, object, label, in_source FROM nodes WHERE ${where} ORDER BY length(name), name LIMIT 4000`, ...args);
    const seen = new Set();
    const items = [...exact, ...rest].filter((r) => (seen.has(r.ref) ? false : seen.add(r.ref))).map((r) => {
      const name = r.name.toLowerCase();
      const leaf = name.split('.').pop();
      const score = (name === q || leaf === q ? 100 : leaf.startsWith(q) || name.startsWith(q) ? 60 : words.every((w) => name.includes(w)) ? 40 : 20) + (r.in_source ? 5 : 0) - Math.min(name.length, 60) / 100;
      return { ref: r.ref, type: r.type, name: r.name, object: r.object || undefined, label: r.label || undefined, in_source: Boolean(r.in_source), score: Math.round(score * 100) / 100 };
    }).sort((x, y) => y.score - x.score || x.ref.localeCompare(y.ref)).slice(0, limit);
    return { total: Math.max(total, items.length), shown: items.length, items, scope: scopeOf(g).note };
  }, { snapshot });
}
/** The matches only (see findAll for the total). */
export const find = (root, orgName, text, opts) => findAll(root, orgName, text, opts).items;

/**
 * The objects among a list of plain words. A word is an object when it is the API name of one, with or without
 * the "__c" at the end ("case" is Case, "shipment" is Shipment__c). Letter case does not matter.
 * @returns {{ref: string, name: string, word: string, in_source: boolean}[]} one row per object, with the word that named it
 */
export function objectsNamed(root, orgName, words, { snapshot } = {}) {
  const want = [...new Set((words || []).map((w) => String(w).toLowerCase()).filter((w) => /^[a-z][a-z0-9_]*$/.test(w)))].slice(0, 80);
  if (!want.length) return [];
  return withGraph(root, orgName, (g) => {
    const names = [...want, ...want.filter((w) => !w.includes('__')).map((w) => `${w}__c`)];
    const rows = g.all(`SELECT ref, name, in_source FROM nodes WHERE type = 'CustomObject' AND ${NOT_HIDDEN} AND lower(name) IN (${names.map(() => '?').join(',')}) ORDER BY ref`, ...names);
    return rows.map((r) => { const n = r.name.toLowerCase(); return { ref: r.ref, name: r.name, word: want.find((w) => w === n) || want.find((w) => `${w}__c` === n), in_source: Boolean(r.in_source) }; });
  }, { snapshot });
}

/**
 * Is what the map says about a component still believed? A change that was reported for it (an admin activated
 * another version, a deployment was accepted, a poll saw a difference) makes it stale at once, before any refresh.
 */
function freshnessOf(root, orgName, g, ref) {
  const marks = openDirtyMarks(root, orgName, [ref]).filter((m) => m.track === 'live' || !g.snapshot);
  const snap = g.snapshot;
  return {
    stale: marks.length > 0,
    reasons: marks.slice(0, 5).map((m) => ({ reason: m.reason, since: m.since, event: m.event_id, track: m.track })),
    from: snap ? 'snapshot' : 'local source tree',
    snapshot: snap ? { id: snap.id, seq: snap.seq, verified_at: snap.verified_at } : undefined,
  };
}

/** One component: what it is, how many links of each kind go out and come in, and what the map could not see. */
export function card(root, orgName, ref, { snapshot } = {}) {
  return withGraph(root, orgName, (g) => {
    const n = resolve(g, ref);
    const sc = scopeOf(g);
    const counts = (col, other) => Object.fromEntries(g.all(`SELECT kind, COUNT(*) AS n FROM edges WHERE ${col} = ?${sc.not(col === 'src' ? 'dst' : 'src')} GROUP BY kind`, n.ref).sort((a, b) => rank(a.kind) - rank(b.kind)).map((r) => [r.kind, r.n]).concat(other || []));
    const unknowns = g.all('SELECT kind, detail, file, line FROM unknowns WHERE ref = ? LIMIT 25', n.ref);
    const f = n.facts;
    // a flow of a snapshot: which version runs, and which other version exists
    const version = n.type === 'Flow' && f.version_semantic ? {
      semantic: f.version_semantic, active: f.active_version ?? null, active_version_id: f.active_version_id || null, active_body: f.active_body, active_modified_at: f.active_modified_at || undefined,
      latest: f.latest_version ?? null, latest_version_id: f.latest_version_id || null, latest_status: f.latest_status || undefined, latest_body: f.latest_body, latest_modified_at: f.latest_modified_at || undefined,
      other_versions: g.all("SELECT src FROM edges WHERE dst = ? AND kind = 'version_of' ORDER BY src", n.ref).map((r) => r.src),
    } : undefined;
    return {
      ref: n.ref, type: n.type, name: n.name, object: n.object || undefined, label: n.label || undefined, path: n.path || undefined, in_source: n.in_source,
      flags: n.flags, facts: n.facts, out: counts('src'), in: counts('dst'), unknowns,
      built_at: g.meta('built_at'), version, freshness: freshnessOf(root, orgName, g, n.ref), scope: sc.note,
      note: n.flags.includes('restricted') ? 'The org did not hand out this component. It is not deleted; what it does is not known.' : n.in_source ? undefined : 'This component is named by others but its own file was not retrieved, so the map knows who points at it and nothing about what it does.',
    };
  }, { snapshot });
}

/** The links of one component, with where each was seen. */
export function links(root, orgName, ref, { dir = 'both', kind, limit = 60, offset = 0, snapshot } = {}) {
  return withGraph(root, orgName, (g) => {
    const n = resolve(g, ref);
    const sc = scopeOf(g);
    const side = dir === 'out' ? 'src = ?' : dir === 'in' ? 'dst = ?' : '(src = ? OR dst = ?)';
    const args = dir === 'both' ? [n.ref, n.ref] : [n.ref];
    const filter = `${kind ? ' AND kind = ?' : ''}${sc.not('src')}${sc.not('dst')}`;
    if (kind) args.push(kind);
    const total = g.get(`SELECT COUNT(*) AS n FROM edges WHERE ${side}${filter}`, ...args).n;
    const rows = g.all(`SELECT * FROM edges WHERE ${side}${filter} ORDER BY kind, src, dst LIMIT ? OFFSET ?`, ...args, Math.min(Number(limit) || 60, 500), Number(offset) || 0);
    const items = rows.sort((a, b) => rank(a.kind) - rank(b.kind) || a.src.localeCompare(b.src) || a.dst.localeCompare(b.dst)).map((r) => ({ ...parseEdge(r), proofs: proofsOf(g, r.id) }));
    return { ref: n.ref, dir, kind: kind || undefined, total, shown: items.length, items, scope: sc.note };
  }, { snapshot });
}

/** The most links one question reads to the end by itself. A list that is longer is cut, and the answer says so. */
export const MAX_LINKS = 5000;

/**
 * Every link of a component, read page by page (links() hands out 500 at a time).
 * `total` is what the map holds. `items` is shorter than that only when the list is longer than `max`,
 * and then `truncated` is true: a caller must say so and must not report the part as the whole.
 * @param {{dir?: string, kind?: string, snapshot?: string, max?: number}} opts
 * @returns {{ref: string, dir: string, kind?: string, total: number, shown: number, truncated: boolean, items: object[], scope?: string}}
 */
export function linksAll(root, orgName, ref, { dir = 'in', kind, snapshot, max = MAX_LINKS } = {}) {
  const most = Math.max(1, Math.min(Number(max) || MAX_LINKS, 100_000));
  const items = [];
  let first = null;
  let total = 0;
  while (items.length < most) {
    const page = links(root, orgName, ref, { dir, kind, snapshot, limit: Math.min(500, most - items.length), offset: items.length });
    first = first || page;
    total = page.total;
    items.push(...page.items);
    if (!page.items.length || items.length >= total) break;
  }
  return { ref: first.ref, dir, kind: kind || undefined, total, shown: items.length, truncated: total > items.length, items, scope: first.scope };
}

/** The component with its nearest links, sized for a picture. */
export function neighborhood(root, orgName, ref, { limit = 36, snapshot } = {}) {
  return withGraph(root, orgName, (g) => {
    const n = resolve(g, ref);
    const sc = scopeOf(g);
    const pick = (rows) => rows.sort((a, b) => rank(a.kind) - rank(b.kind) || CONF_RANK[a.confidence] - CONF_RANK[b.confidence] || a.src.localeCompare(b.src) || a.dst.localeCompare(b.dst));
    const out = pick(g.all(`SELECT * FROM edges WHERE src = ?${sc.not('dst')}`, n.ref));
    const inn = pick(g.all(`SELECT * FROM edges WHERE dst = ?${sc.not('src')}`, n.ref));
    const half = Math.max(4, Math.floor(limit / 2));
    const takeOut = out.slice(0, inn.length < half ? limit - inn.length : half);
    const takeIn = inn.slice(0, out.length < half ? limit - out.length : half);
    const edges = [...takeIn, ...takeOut].map(parseEdge);
    const refs = [...new Set(edges.flatMap((e) => [e.src, e.dst]).filter((r) => r !== n.ref))];
    const nodes = refs.map((r) => { const x = g.get('SELECT ref, type, name, in_source FROM nodes WHERE ref = ?', r); return x ? { ref: x.ref, type: x.type, name: x.name, in_source: Boolean(x.in_source) } : { ref: r, ...parseRef(r), in_source: false }; });
    return { center: { ref: n.ref, type: n.type, name: n.name, in_source: n.in_source }, nodes, edges, total: { in: inn.length, out: out.length }, truncated: inn.length + out.length - edges.length };
  }, { snapshot });
}

/**
 * What runs when a record of this object is saved (insert, update or delete), step by step.
 * `steps` and `components` are about what runs. What is configured for the event and switched off is in
 * `does_not_run` (counted in `not_running`); what has no stated status is in `not_known` (`status_not_known`).
 */
export function runsOn(root, orgName, object, event = 'update', { snapshot } = {}) {
  if (!['insert', 'update', 'delete'].includes(String(event || 'update').toLowerCase())) fail('The event is one of: insert, update, delete.', 'BAD_EVENT');
  return withGraph(root, orgName, (g) => {
    const r = runsOnData(g, object, event);
    // An object the map has never seen is an error, not an empty answer: "nothing runs here" must not come from a typing mistake.
    if (!r.known_object && !r.steps.length && !r.does_not_run.length && !r.not_known.length) {
      const near = suggestions(g, `CustomObject:${object}`).map((x) => parseRef(x).name);
      fail(`"${object}" is not an object the org graph knows.${near.length ? ` Did you mean: ${near.join(', ')}?` : ''} Check the name with: orgtomo brain find <org> <words>`, 'NOT_IN_GRAPH');
    }
    return {
    org: orgName, built_at: g.meta('built_at'), components: r.steps.reduce((n, st) => n + st.items.length, 0), not_running: r.does_not_run.length, status_not_known: r.not_known.length, ...r,
    how_to_read: 'What a trigger reads, writes and saves includes its handler classes, three calls deep. A class is taken as a whole: the map does not know which of its methods a caller uses, so a step can list more than one save really does.',
    };
  }, { snapshot });
}

/** Where the map could not look, as rows a caller can show next to any answer about "who uses this". */
export function limitsOf(g, node) {
  const out = [];
  for (const c of coverageRows(g)) {
    if (c.type === '(outside the org metadata)') { out.push({ area: 'outside the org metadata', semantic: S.UNKNOWN, reason: 'Integrations, reporting tools and API clients read and write fields without leaving a trace in metadata.' }); continue; }
    if ([S.PARTIAL, S.NOT_SCANNED, S.RESTRICTED].includes(c.semantic)) out.push({ area: c.type, semantic: c.semantic, reason: c.note || undefined });
  }
  const restricted = g.get(`SELECT COUNT(*) AS n FROM nodes WHERE flags LIKE '%"restricted"%' AND ${NOT_HIDDEN}`).n;
  if (restricted) out.push({ area: 'components the org did not hand out', semantic: S.RESTRICTED, reason: `${restricted} component(s) are listed and could not be read in this build. They may point at this${node ? '' : ' or at anything else'}. See: orgtomo brain unknowns` });
  const unknownBodies = g.get(`SELECT COUNT(*) AS n FROM nodes WHERE flags LIKE '%"active_body_unknown"%'`).n;
  if (unknownBodies) out.push({ area: 'active flows whose body is not known', semantic: S.UNKNOWN, reason: `${unknownBodies} active flow(s) run a version whose body the org did not hand out.` });
  return out;
}

/**
 * What is touched when this component changes: everything that points at it,
 * then everything that calls or uses those, level by level.
 */
export function impact(root, orgName, ref, { depth = 2, kinds, snapshot } = {}) {
  return withGraph(root, orgName, (g) => {
    const n = resolve(g, ref);
    const sc = scopeOf(g);
    const only = kinds ? new Set([].concat(kinds).flatMap((k) => String(k).split(','))) : null;
    const max = Math.max(1, Math.min(Number(depth) || 2, 4));
    const seen = new Set([n.ref]);
    const levels = [];
    const states = new Map();
    /** Whether the component a link comes from runs at all (see runState). A name with no node of its own has no status to read. */
    const stateOf = (src) => { if (!states.has(src)) { const row = g.get('SELECT type, flags, facts FROM nodes WHERE ref = ?', src); states.set(src, row && RUN_TYPES.has(row.type) ? runState(parseNode(row)) : { runs: 'yes' }); } return states.get(src); };
    const tests = new Map();
    let frontier = [n.ref];
    let truncated = 0;
    for (let d = 1; d <= max && frontier.length; d++) {
      const level = [];
      for (const target of frontier) {
        // the strongest link from each component is the one shown as the reason
        for (const e of g.all(`SELECT * FROM edges WHERE dst = ?${sc.not('src')}`, target).sort((a, b) => rank(a.kind) - rank(b.kind))) {
          // a test that names the component is a place to look, never a measured run
          if (e.kind === 'tests') { if (!tests.has(e.src)) tests.set(e.src, { ref: e.src, tests: e.dst, confidence: e.confidence, link: e.semantic || S.TEST_REFERENCE, coverage: 'not measured' }); continue; }
          if (e.kind === 'part_of' && d > 1) continue;
          if (d > 1 && !CARRY.has(e.kind)) continue;
          if (only && !only.has(e.kind)) continue;
          if (seen.has(e.src)) continue;
          seen.add(e.src);
          if (level.length >= 400) { truncated += 1; continue; }
          const item = { ref: e.src, via: { src: e.src, kind: e.kind, dst: e.dst }, confidence: e.confidence, semantic: e.semantic || defaultSemantic(e.kind) };
          // A component that is switched off is still touched by a change, so it is listed. It is never labelled as
          // something that runs: a draft, an obsolete or invalid flow, an inactive rule or trigger, a version that is
          // not active. The label says so, and the label the link would have is kept next to it.
          const state = stateOf(e.src);
          if (state.runs === 'no') Object.assign(item, { not_running: true, would_be: item.semantic, semantic: state.semantic, why: state.why });
          else if (state.runs === 'unknown') Object.assign(item, { status_not_known: true, would_be: item.semantic, semantic: S.UNKNOWN, why: state.why });
          level.push(item);
        }
      }
      if (!level.length) break;
      level.sort((a, b) => rank(a.via.kind) - rank(b.via.kind) || a.ref.localeCompare(b.ref));
      levels.push(level);
      frontier = level.filter((x) => !['PermissionSet', 'Profile', 'Layout', 'ListView', 'FlexiPage', 'CompactLayout'].includes(parseRef(x.ref).type)).map((x) => x.ref);
    }
    const all = levels.flat();
    const byType = {};
    const byKind = {};
    for (const x of all) { const t = parseRef(x.ref).type; byType[t] = (byType[t] || 0) + 1; }
    for (const x of levels[0] || []) byKind[x.via.kind] = (byKind[x.via.kind] || 0) + 1;
    const unknowns = [...(BLIND[n.type] || [])];
    const dyn = g.get('SELECT COUNT(DISTINCT ref) AS n FROM unknowns WHERE kind IN (\'dynamic_soql\', \'dynamic_field\', \'dynamic_type\', \'dynamic_describe\')').n;
    if (dyn && ['CustomField', 'CustomObject', 'ApexClass'].includes(n.type)) unknowns.push(`${dyn} component(s) in this org use names that are only known at run time. They can touch this without a link. See: orgtomo brain unknowns ${orgName}`);
    if (!n.in_source) unknowns.push('This component\'s own file was not retrieved.');
    return {
      ref: n.ref, depth: levels.length, total: all.length, by_type: byType, direct_by_kind: byKind, inferred: all.filter((x) => x.confidence === 'inferred').length,
      not_running: all.filter((x) => x.not_running).length, status_not_known: all.filter((x) => x.status_not_known).length,
      levels, tests: [...tests.values()].sort((a, b) => a.ref.localeCompare(b.ref)), truncated, unknowns, limits: limitsOf(g, n), built_at: g.meta('built_at'), scope: sc.note,
    };
  }, { snapshot });
}

/** Test classes that exercise the given components, from the graph's "tests" links. */
export function testsOf(root, orgName, refs, { snapshot } = {}) {
  return withGraph(root, orgName, (g) => {
    const by = {};
    for (const r of refs) { const n = resolve(g, r); by[n.ref] = g.all('SELECT * FROM edges WHERE dst = ? AND kind = \'tests\' ORDER BY confidence, src', n.ref).map((e) => ({ test: parseRef(e.src).name, confidence: e.confidence, link: e.semantic || S.TEST_REFERENCE })); }
    return { org: orgName, by_component: by, tests: [...new Set(Object.values(by).flat().map((t) => t.test))].sort(), note: 'These tests name the component or save records it runs on. That is where to look; it is not coverage.' };
  }, { snapshot });
}

/** Where the map is blind: for one component, or for the whole org grouped by kind. */
export function unknownsOf(root, orgName, ref, { limit = 60, snapshot } = {}) {
  return withGraph(root, orgName, (g) => {
    if (ref) { const n = resolve(g, ref); return { ref: n.ref, in_source: n.in_source, flags: n.flags, unknowns: g.all('SELECT kind, detail, file, line FROM unknowns WHERE ref = ? LIMIT ?', n.ref, limit), also: BLIND[n.type] || [] }; }
    const kinds = g.all('SELECT kind, COUNT(*) AS places, COUNT(DISTINCT ref) AS components FROM unknowns GROUP BY kind ORDER BY places DESC');
    return {
      org: orgName, total: kinds.reduce((s, k) => s + k.places, 0), by_kind: kinds,
      examples: Object.fromEntries(kinds.map((k) => [k.kind, g.all('SELECT ref, file, line, detail FROM unknowns WHERE kind = ? LIMIT 5', k.kind)])),
      not_retrieved: g.all(`SELECT type, COUNT(*) AS n FROM nodes WHERE in_source = 0 AND ${NOT_HIDDEN} GROUP BY type ORDER BY n DESC`),
      coverage_notes: g.all('SELECT type, links_supported, note FROM coverage WHERE note IS NOT NULL ORDER BY type'),
    };
  }, { snapshot });
}
