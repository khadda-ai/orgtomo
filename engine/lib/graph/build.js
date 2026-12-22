// Builds the org graph from the retrieved source: every component becomes a
// node, every relation a typed link with the place it was seen. Nothing here
// is written by a model. The same input always gives the same graph.
//
// Confidence of a link:
//   confirmed  two independent sources agree (the source file and the org's own dependency data)
//   proven     one reader found it at an exact file and line
//   inferred   a weaker signal: an assumed relationship target, a name match, or a rule of thumb
import path from 'node:path';
import { parseRef } from '../metadata.js';
import { parseXml } from '../xml.js';
import { PLUGIN_ROOT, rel } from '../paths.js';
import { exists, readText, readJson, nowIso } from '../util.js';
import { makeContext, forComponent } from './resolve.js';
import { analyzeApex } from './apex.js';
import { analyzeFlow } from './flow.js';
import { extractComponent, SUPPORT } from './extract.js';
import { writeGraph, sqliteAvailable, graphFile } from './store.js';
import { readWitness } from './witness.js';

const STRONG = new Set(['reads', 'writes', 'queries', 'dml', 'calls', 'enqueues', 'extends', 'implements', 'shows', 'grants', 'runs_on', 'lookup', 'uses', 'includes', 'instance_of', 'part_of']);
const MAX_PROOFS = 6;
/** Types whose object is given by where the file sits or how it is named, not by a line inside it. */
const PLACED = new Set(['ValidationRule', 'Workflow', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules', 'DuplicateRule', 'ApprovalProcess', 'EntitlementProcess', 'CustomMetadata']);
/** Types worth naming in the coverage table even when the source has none of them. */
const EXPECTED = ['ApexClass', 'ApexTrigger', 'Flow', 'CustomObject', 'CustomField', 'ValidationRule', 'Layout', 'FlexiPage', 'PermissionSet', 'Profile', 'ListView', 'Workflow', 'Report', 'Dashboard', 'EmailTemplate'];
/** A name with a namespace prefix (ns__Thing or ns__Thing__c) belongs to a managed package. */
const isManaged = (leaf) => /^[A-Za-z][A-Za-z0-9]{0,14}__[A-Za-z]/.test(String(leaf).replace(/__(c|mdt|e|b|x|r|pc|pr|share|history|feed)$/i, ''));

const smallFacts = (facts) => {
  const out = {};
  for (const [k, v] of Object.entries(facts || {})) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') { if (v.length <= 320) out[k] = v; }
    else if (Array.isArray(v)) { if (v.length <= 24 && v.every((x) => typeof x === 'string')) out[k] = v; }
    else if (typeof v === 'object') { if (JSON.stringify(v).length <= 320) out[k] = v; }
    else out[k] = v;
  }
  return out;
};

/**
 * @param {Map<string, object>} comps  ref -> component as the Brain build parsed it (type, name, files, path, sha256, facts, deps)
 * @returns {{skipped?: string, nodes?: number, edges?: number, by_confidence?: object, unknowns?: number, file?: string}}
 */
export function buildGraph(root, cfg, orgName, { sourceDir, comps }) {
  if (!sqliteAvailable()) return { skipped: `The org graph needs Node 22.16 or newer (this is Node ${process.versions.node}). The Brain notes were built without it.` };
  const base = makeContext(comps, { standardObjects: cfg.pipeline.brain?.standard_objects || [] });
  const nodes = new Map();
  const edges = new Map();
  const unknowns = [];
  const parsedOk = {};
  const parsedBad = {};

  const objectOf = (c) => c.facts?.object || (c.name.includes('.') && !['CustomMetadata'].includes(c.type) ? c.name.split('.')[0] : c.type === 'CustomObject' ? c.name : null);
  for (const c of comps.values()) {
    const flags = [];
    if (isManaged(c.name.split('.').pop())) flags.push('managed');
    nodes.set(c.ref, { ref: c.ref, type: c.type, name: c.name, object: objectOf(c), path: c.path, sha256: c.sha256, label: c.facts?.label, in_source: 1, flags, facts: smallFacts(c.facts) });
  }

  const add = (src, kind, dst, proof, sure, detail) => {
    if (!dst || dst === src || dst.endsWith(':') || dst.endsWith('.')) return;
    const key = `${src}|${kind}|${dst}`;
    let e = edges.get(key);
    if (!e) { e = { src, kind, dst, sure: false, detail: detail || null, proofs: [], seen: 0 }; edges.set(key, e); }
    e.sure = e.sure || Boolean(sure);
    e.seen += 1;
    if (!e.detail && detail) e.detail = detail;
    if (e.proofs.length < MAX_PROOFS) e.proofs.push(proof);
  };

  for (const c of comps.values()) {
    const mainFile = c.path;
    const fileOf = (f) => (f ? rel(root, path.join(sourceDir, f)) : mainFile);
    const emit = (kind, dst, line, detail, sure = true, f) => {
      const placed = kind === 'part_of' || ((kind === 'runs_on' || kind === 'instance_of') && PLACED.has(c.type));
      add(c.ref, kind, dst, { witness: 'source', file: fileOf(f), line: placed ? null : line || null, detail: placed ? [detail, 'known from where the file sits and how it is named'].filter(Boolean).join('; ') : detail || null }, sure, detail);
    };
    const unknown = (kind, detail, line) => unknowns.push({ ref: c.ref, kind, detail, file: mainFile, line: line || null });
    const node = nodes.get(c.ref);
    const fact = (k, v) => { node.facts[k] = v; };
    const api = { emit, unknown, fact, node: (ref, n) => { if (!nodes.has(ref)) nodes.set(ref, { ref, type: n.type, name: n.name, object: n.object || null, path: mainFile, label: n.label, in_source: 1, flags: ['part_of_file'], facts: {} }); add(ref, 'part_of', c.ref, { witness: 'source', file: mainFile, line: null, detail: `defined in this file${n.line ? ` at line ${n.line}` : ''}` }, true); } };
    try {
      if (c.type === 'ApexClass' || c.type === 'ApexTrigger') {
        const codeFile = c.files.find((f) => /\.(cls|trigger)$/.test(f));
        const r = analyzeApex(codeFile ? readText(path.join(sourceDir, codeFile)) : '', forComponent(base, c));
        for (const e of r.edges) emit(e.kind, e.dst, e.line, e.detail, e.sure, codeFile);
        for (const u of r.unknowns) unknown(u.kind, u.detail, u.line);
        Object.assign(node.facts, smallFacts(r.facts));
        const metaFile = c.files.find((f) => f.endsWith('-meta.xml'));
        const meta = metaFile ? readText(path.join(sourceDir, metaFile)) : '';
        const api2 = /<apiVersion>([\d.]+)<\/apiVersion>/.exec(meta)?.[1];
        const status = /<status>(\w+)<\/status>/.exec(meta)?.[1];
        if (api2) node.facts.api_version = api2;
        if (status) node.facts.status = status;
      } else if (c.type === 'Flow') {
        const f = c.files.find((n) => n.endsWith('.flow-meta.xml'));
        const r = analyzeFlow(parseXml(f ? readText(path.join(sourceDir, f)) : '<Flow/>'), base);
        for (const e of r.edges) emit(e.kind, e.dst, e.line, e.detail, e.sure, f);
        for (const u of r.unknowns) unknown(u.kind, u.detail, u.line);
        Object.assign(node.facts, smallFacts(r.facts));
        if (r.facts.object && !node.object) node.object = r.facts.object;
      } else extractComponent(sourceDir, c, base, api);
      parsedOk[c.type] = (parsedOk[c.type] || 0) + 1;
    } catch (e) {
      parsedBad[c.type] = (parsedBad[c.type] || 0) + 1;
      unknowns.push({ ref: c.ref, kind: 'not_read', detail: `This file could not be read by the graph builder: ${e.message}`, file: mainFile, line: null });
    }
  }

  // a "refers" link says nothing new when a stronger link joins the same two components
  for (const [key, e] of edges) if (e.kind === 'refers' && [...STRONG].some((k) => edges.has(`${e.src}|${k}|${e.dst}`))) edges.delete(key);

  // what the older name-matching reader found and the new readers did not: kept, and marked as inferred
  const joined = new Set([...edges.values()].map((e) => `${e.src}|${e.dst}`));
  for (const c of comps.values()) for (const d of c.deps || []) {
    if (joined.has(`${c.ref}|${d}`)) continue;
    add(c.ref, 'refers', d, { witness: 'name-match', file: c.path, line: null, detail: 'the name appears in the file' }, false, 'found by name matching');
  }

  // tests: a test class tests the classes it calls, and (weaker) the automation on the objects it saves
  const automationOn = new Map();
  for (const e of edges.values()) if (e.kind === 'runs_on' && ['ApexTrigger', 'Flow'].includes(parseRef(e.src).type)) automationOn.set(e.dst, [...(automationOn.get(e.dst) || []), e.src]);
  for (const e of [...edges.values()]) {
    const src = comps.get(e.src);
    if (!src?.facts?.is_test) continue;
    const target = comps.get(e.dst);
    if (['calls', 'enqueues', 'refers', 'extends'].includes(e.kind) && target?.type === 'ApexClass' && !target.facts?.is_test) add(e.src, 'tests', e.dst, e.proofs[0], e.sure, e.kind === 'calls' ? `calls ${e.detail || 'it'}` : 'uses it');
    if (e.kind === 'dml') for (const a of automationOn.get(e.dst) || []) add(e.src, 'tests', a, { ...e.proofs[0], witness: 'rule', detail: `the test saves ${parseRef(e.dst).name} records, and this runs when one is saved` }, false, 'saves records of the object it runs on');
  }

  // every link target that has no file of its own still becomes a node, marked as not retrieved
  for (const e of edges.values()) {
    if (nodes.has(e.dst)) continue;
    const { type, name } = parseRef(e.dst);
    const leaf = name.split('.').pop();
    const flags = ['not_retrieved'];
    if (!/__/.test(leaf)) flags.push('standard');
    if (isManaged(leaf)) flags.push('managed');
    nodes.set(e.dst, { ref: e.dst, type, name, object: ['CustomField', 'RecordType'].includes(type) && name.includes('.') ? name.split('.')[0] : type === 'CustomObject' ? name : null, path: null, in_source: 0, flags, facts: {} });
  }
  for (const o of base.objects()) {
    const ref = `CustomObject:${o}`;
    const hasChildren = [...comps.values()].some((c) => c.name.startsWith(`${o}.`) && ['CustomField', 'ValidationRule', 'RecordType'].includes(c.type));
    if (!nodes.has(ref) && hasChildren) nodes.set(ref, { ref, type: 'CustomObject', name: o, object: o, path: null, in_source: 0, flags: ['not_retrieved', ...(o.includes('__') ? [] : ['standard'])], facts: {} });
  }

  // second witness: what the org's own dependency data says, when it was collected
  const witness = readWitness(root, orgName);
  // "collected" means the org answered the dependency questions; an empty or failed answer is not a second witness
  const depsAnswered = Boolean(witness?.dependencies) && (witness.asked ? witness.asked.dependencies === true : witness.dependencies.length > 0);
  const mcd = { both: 0, api_only: 0, source_only: 0, collected: depsAnswered };
  if (depsAnswered) {
    const pairs = new Map();
    for (const e of edges.values()) pairs.set(`${e.src}|${e.dst}`, [...(pairs.get(`${e.src}|${e.dst}`) || []), e]);
    const seen = new Set();
    // a link to a field of an object is also a link to that object
    const touchesObject = new Set();
    for (const e of edges.values()) if (e.dst.startsWith('CustomField:')) touchesObject.add(`${e.src}|CustomObject:${parseRef(e.dst).name.split('.')[0]}`);
    for (const raw of witness.dependencies) {
      // an object named by Id has no suffix in that data: use the spelling the graph already knows
      const d = nodes.has(raw.dst) || !raw.alt ? raw : { ...raw, dst: raw.alt.find((a) => nodes.has(a)) || raw.dst };
      const k = `${d.src}|${d.dst}`;
      if (seen.has(k) || !nodes.has(d.src)) continue;
      seen.add(k);
      const same = pairs.get(k);
      if (!same && touchesObject.has(k)) { mcd.both += 1; continue; }
      if (same) { for (const e of same) { e.confirmed = true; if (e.proofs.length < MAX_PROOFS + 1) e.proofs.push({ witness: 'dependency-api', file: null, line: null, detail: 'the org lists this dependency' }); } mcd.both += 1; }
      else {
        if (!nodes.has(d.dst)) nodes.set(d.dst, { ref: d.dst, ...parseRef(d.dst), object: null, path: null, in_source: 0, flags: ['not_retrieved', ...(raw.alt ? ['name_ending_assumed'] : [])], facts: {} });
        add(d.src, 'refers', d.dst, { witness: 'dependency-api', file: null, line: null, detail: 'the org lists this dependency; the source readers did not find it' }, true, 'listed by the org only');
        mcd.api_only += 1;
      }
    }
    const types = new Set(witness.dependency_types || []);
    for (const [k, list] of pairs) if (!seen.has(k) && types.has(parseRef(list[0].src).type) && list.some((e) => ['calls', 'reads', 'writes', 'refers', 'queries', 'dml', 'extends', 'implements'].includes(e.kind))) mcd.source_only += 1;
  }
  if (witness?.records) for (const [o, n] of Object.entries(witness.records)) { const node = nodes.get(`CustomObject:${o}`); if (node) node.facts.records = n; }
  if (witness?.flows && witness.asked?.flows !== false) for (const f of witness.flows) {
    const n = nodes.get(`Flow:${f.api_name}`);
    if (!n) continue;
    n.facts.active_in_org = f.active;
    n.facts.latest_is_active = f.latest_is_active;
    if (f.active && !f.latest_is_active) n.flags.push('source_is_not_the_active_version');
  }

  const outEdges = [...edges.values()].map((e) => ({ src: e.src, kind: e.kind, dst: e.dst, confidence: e.confirmed ? 'confirmed' : e.sure ? 'proven' : 'inferred', witnesses: [...new Set(e.proofs.map((p) => p.witness))], detail: e.detail, proofs: e.seen > e.proofs.length ? [...e.proofs, { witness: 'source', file: null, line: null, detail: `seen ${e.seen} times; the first ${e.proofs.length} places are listed` }] : e.proofs }))
    .sort((a, b) => a.src.localeCompare(b.src) || a.kind.localeCompare(b.kind) || a.dst.localeCompare(b.dst));

  // coverage: what was read per type, and where the map is blind
  const linked = new Set();
  for (const e of outEdges) { linked.add(e.src); linked.add(e.dst); }
  const byType = {};
  for (const n of nodes.values()) if (n.in_source && !n.flags.includes('part_of_file')) (byType[n.type] ||= []).push(n.ref);
  const coverage = Object.entries(byType).sort(([a], [b]) => a.localeCompare(b)).map(([type, refs]) => {
    const [support, note] = SUPPORT[type] || ['no', 'This type is retrieved but its links are not read yet. It only has the links other components make to it.'];
    return { type, in_source: refs.length, parsed: (parsedOk[type] || 0), with_links: refs.filter((r) => linked.has(r)).length, in_org: witness?.counts?.[type] ?? null, links_supported: support, note: [note, parsedBad[type] ? `${parsedBad[type]} file(s) could not be read.` : null].filter(Boolean).join(' ') || null };
  });
  for (const type of EXPECTED) if (!byType[type]) coverage.push({ type, in_source: 0, parsed: 0, with_links: 0, in_org: witness?.counts?.[type] ?? null, links_supported: SUPPORT[type] ? SUPPORT[type][0] : 'no', note: `Not retrieved, so the map cannot see it. ${SUPPORT[type] ? 'Add it to brain.types in pipeline.yaml to map it.' : 'This type is not read for links yet.'}` });
  coverage.push({ type: '(outside the org metadata)', in_source: 0, parsed: 0, with_links: 0, in_org: null, links_supported: 'no', note: 'Integrations and API clients read and write fields without leaving a trace in metadata. No tool can see them. Never call a field unused because the map shows no link.' });

  const count = (list, key) => list.reduce((m, x) => { m[x[key]] = (m[x[key]] || 0) + 1; return m; }, {});
  const pkg = readJson(path.join(PLUGIN_ROOT, 'package.json'), {});
  const meta = {
    org: orgName, built_at: nowIso(), source: rel(root, sourceDir), engine: pkg.version || '',
    nodes: nodes.size, edges: outEdges.length, in_source: [...nodes.values()].filter((n) => n.in_source).length,
    by_kind: count(outEdges, 'kind'), by_confidence: { confirmed: 0, proven: 0, inferred: 0, ...count(outEdges, 'confidence') },
    unknowns: unknowns.length, unknowns_by_kind: count(unknowns, 'kind'),
    second_witness: mcd, witness_at: witness?.collected_at || null, not_read: parsedBad,
  };
  const file = writeGraph(root, orgName, { nodes: [...nodes.values()], edges: outEdges, coverage, unknowns, meta });
  return { nodes: meta.nodes, edges: meta.edges, by_confidence: meta.by_confidence, unknowns: meta.unknowns, file: rel(root, file) };
}

export const graphFileOf = (root, orgName) => (exists(graphFile(root, orgName)) ? rel(root, graphFile(root, orgName)) : null);
