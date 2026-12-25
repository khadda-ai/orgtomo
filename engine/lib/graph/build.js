// Builds the org graph from a folder of source-format metadata: every component
// becomes a node, every relation a typed link with the place it was seen. Nothing
// here is written by a model. The same input always gives the same graph.
//
// The folder is either the local source tree (source/<org>, "brain build") or
// the mirror of one snapshot of the org (snapshots.js). For a snapshot the
// caller also hands in what the org said that no file holds: which version of
// each flow is active, which components the org would not show, which folders
// are outside the scope.
//
// Confidence of a link:
//   confirmed  two independent sources agree (the source file and the org's own dependency data)
//   proven     one reader found it at an exact file and line
//   inferred   a weaker signal: an assumed relationship target, a name match, or a rule of thumb
// The label of a link (semantic) says what was seen more exactly: see semantics.js.
import path from 'node:path';
import { parseRef, folderOfRef } from '../metadata.js';
import { parseXml, xmlComplete } from '../xml.js';
import { PLUGIN_ROOT, rel } from '../paths.js';
import { exists, readText, readJson, nowIso, globToRegex } from '../util.js';
import { makeContext, forComponent } from './resolve.js';
import { analyzeApex } from './apex.js';
import { analyzeFlow } from './flow.js';
import { extractComponent, SUPPORT } from './extract.js';
import { writeGraph, sqliteAvailable, graphFile } from './store.js';
import { readWitness } from './witness.js';
import { S, defaultSemantic, strongest, activeLabel } from './semantics.js';

/** Raised when the readers change what they emit, so that a snapshot built by older readers is read again in full. */
export const PARSER_REV = '4.0';

const STRONG = new Set(['reads', 'writes', 'queries', 'dml', 'calls', 'enqueues', 'extends', 'implements', 'shows', 'grants', 'runs_on', 'lookup', 'uses', 'includes', 'instance_of', 'part_of', 'guarded_by', 'mutes', 'withholds', 'version_of']);
const MAX_PROOFS = 6;
/** Types whose object is given by where the file sits or how it is named, not by a line inside it. */
const PLACED = new Set(['ValidationRule', 'Workflow', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules', 'DuplicateRule', 'ApprovalProcess', 'EntitlementProcess', 'CustomMetadata']);
/** Types worth naming in the coverage table even when the source has none of them. */
const EXPECTED = ['ApexClass', 'ApexTrigger', 'Flow', 'CustomObject', 'CustomField', 'ValidationRule', 'Layout', 'FlexiPage', 'PermissionSet', 'Profile', 'ListView', 'Workflow', 'Report', 'Dashboard', 'EmailTemplate'];
/** Types that live inside another type's file or folder: they are retrieved with their parent. */
const CHILD_OF = { CustomField: 'CustomObject', ValidationRule: 'CustomObject', ListView: 'CustomObject', RecordType: 'CustomObject', CompactLayout: 'CustomObject', WebLink: 'CustomObject', FieldSet: 'CustomObject', BusinessProcess: 'CustomObject' };
/** Types the platform never ships a "standard" component of: a name without "__" is still a component of this org. */
const NEVER_STANDARD = new Set(['Report', 'Dashboard', 'EmailTemplate', 'ReportFolder', 'DashboardFolder', 'EmailFolder', 'MutingPermissionSet', 'FlowVersion']);
/** A name with a namespace prefix (ns__Thing or ns__Thing__c) belongs to a managed package. */
const isManaged = (leaf) => /^[A-Za-z][A-Za-z0-9]{0,14}__[A-Za-z]/.test(String(leaf).replace(/__(c|mdt|e|b|x|r|pc|pr|share|history|feed)$/i, ''));

/**
 * Components the configuration leaves out on purpose: what sits in a folder named under brain.exclude_folders.
 * Their names are known when something else points at them. They are kept out of answers, searches and counts.
 * @returns {(ref: string) => boolean}
 */
export function outsideScope(cfg) {
  const globs = (cfg.pipeline?.brain?.exclude_folders || []).map((g) => globToRegex(String(g), { nocase: true }));
  if (!globs.length) return () => false;
  return (ref) => { const folder = folderOfRef(ref); return Boolean(folder) && globs.some((re) => re.test(folder) || re.test(folder.split('/')[0])); };
}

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
 * @param {string} root workspace root
 * @param {object} cfg configuration
 * @param {string} orgName
 * @param {object} opts
 * @param {string} opts.sourceDir  the folder that was read
 * @param {Map<string, object>} opts.comps  ref -> component as the Brain build parsed it (type, name, files, path, sha256, facts, deps)
 * @param {string} [opts.file]  write the graph here instead of the local graph file of the org
 * @param {object} [opts.live]  what a snapshot knows beyond the files:
 *   flows       Map(api name -> { identity, active: {tree, file}|null, latest: {tree, file}|null })  version identity and bodies
 *   restricted  [{ ref, reason }]  components the org lists or listed and did not hand out
 *   hidden      (ref) => boolean   components outside the scope of this workspace
 *   inventory   [{ type, status, visible, reason, semantic }]  what the org listed per metadata type
 *   snapshot    { id, seq }
 * @returns {{skipped?: string, nodes?: number, edges?: number, by_confidence?: object, unknowns?: number, file?: string}}
 */
export function buildGraph(root, cfg, orgName, { sourceDir, comps, file, live = null }) {
  if (!sqliteAvailable()) return { skipped: `The org graph needs Node 22.16 or newer (this is Node ${process.versions.node}). The Brain notes were built without it.` };
  const base = makeContext(comps, { standardObjects: cfg.pipeline.brain?.standard_objects || [] });
  const nodes = new Map();
  const edges = new Map();
  const unknowns = [];
  const parsedOk = {};
  const parsedBad = {};
  const apex = new Map(); // ref -> what the Apex reader returned, for the checks that need two files

  const objectOf = (c) => c.facts?.object || (c.name.includes('.') && !['CustomMetadata'].includes(c.type) ? c.name.split('.')[0] : c.type === 'CustomObject' ? c.name : null);
  // What the configuration leaves out is not read and gets no entry: a name that is not in the graph cannot leak
  // through a search, a count or a page. The coverage table says that the type was read in part.
  const outside = live?.hidden || outsideScope(cfg);
  const leftOut = new Set();
  for (const [ref, c] of [...comps]) if (outside(ref)) { comps.delete(ref); leftOut.add(c.type); }
  for (const c of comps.values()) {
    const flags = [];
    if (isManaged(c.name.split('.').pop())) flags.push('managed');
    nodes.set(c.ref, { ref: c.ref, type: c.type, name: c.name, object: objectOf(c), path: c.path, sha256: c.sha256, label: c.facts?.label, in_source: 1, flags, facts: smallFacts(c.facts) });
  }

  const pointsOutside = new Map(); // component -> types of what it points at outside the scope
  const add = (src, kind, dst, proof, sure, detail) => {
    if (!dst || dst === src || dst.endsWith(':') || dst.endsWith('.')) return null;
    if (outside(dst)) { leftOut.add(parseRef(dst).type); pointsOutside.set(src, new Set([...(pointsOutside.get(src) || []), parseRef(dst).type])); return null; }
    const key = `${src}|${kind}|${dst}`;
    let e = edges.get(key);
    if (!e) { e = { src, kind, dst, sure: false, detail: detail || null, proofs: [], seen: 0 }; edges.set(key, e); }
    e.sure = e.sure || Boolean(sure);
    e.seen += 1;
    if (!e.detail && detail) e.detail = detail;
    if (e.proofs.length < MAX_PROOFS) e.proofs.push(proof);
    return e;
  };

  /** The functions a reader gets for one component (or for one version of a flow, under another node). */
  const readerFor = (c, { ref = c.ref, mainFile = c.path, scope = null } = {}) => {
    const fileOf = (f) => (f ? rel(root, path.join(sourceDir, f)) : mainFile);
    const emit = (kind, dst, line, detail, sure = true, extra) => {
      const x = typeof extra === 'string' ? { file: extra } : extra || {};
      const placed = kind === 'part_of' || ((kind === 'runs_on' || kind === 'instance_of') && PLACED.has(c.type));
      return add(ref, kind, dst, {
        witness: 'source', file: x.path || fileOf(x.file), line: placed ? null : line || null,
        detail: placed ? [detail, 'known from where the file sits and how it is named'].filter(Boolean).join('; ') : detail || null,
        semantic: x.semantic || defaultSemantic(kind), scope: x.scope || scope || null, condition: x.condition || null, phase: x.phase || null, via: x.via || null,
        param: x.param, receiver: x.receiver,
      }, sure, detail);
    };
    const unknown = (kind, detail, line) => unknowns.push({ ref, kind, detail, file: mainFile, line: line || null });
    const node = nodes.get(ref);
    const fact = (k, v) => { node.facts[k] = v; };
    return { emit, unknown, fact, node: (r, n) => { if (!nodes.has(r)) nodes.set(r, { ref: r, type: n.type, name: n.name, object: n.object || null, path: mainFile, label: n.label, in_source: 1, flags: ['part_of_file'], facts: {} }); add(r, 'part_of', c.ref, { witness: 'source', file: mainFile, line: null, detail: `defined in this file${n.line ? ` at line ${n.line}` : ''}`, semantic: S.STRUCTURE }, true); } };
  };
  /** Put what the flow reader found for one body under one node. */
  const readFlow = (c, tree, api, { fileName, scope } = {}) => {
    const r = analyzeFlow(tree, base);
    for (const e of r.edges) api.emit(e.kind, e.dst, e.line, e.detail, e.sure, { file: fileName, semantic: e.semantic, condition: e.condition, phase: e.phase, via: e.via, scope: scope || e.scope });
    for (const u of r.unknowns) api.unknown(u.kind, u.detail, u.line);
    return r;
  };

  for (const c of comps.values()) {
    const api = readerFor(c);
    const { emit, unknown } = api;
    const node = nodes.get(c.ref);
    try {
      if (c.type === 'ApexClass' || c.type === 'ApexTrigger') {
        const codeFile = c.files.find((f) => /\.(cls|trigger)$/.test(f));
        const r = analyzeApex(codeFile ? readText(path.join(sourceDir, codeFile)) : '', forComponent(base, c));
        for (const e of r.edges) emit(e.kind, e.dst, e.line, e.detail, e.sure, { file: codeFile, semantic: e.semantic, scope: e.scope, condition: e.condition, phase: e.phase, via: e.via, param: e.param, receiver: e.receiver });
        for (const u of r.unknowns) unknown(u.kind, u.detail, u.line);
        Object.assign(node.facts, smallFacts(r.facts));
        if (r.facts.restricted) node.flags.push('restricted');
        apex.set(c.ref, r);
        const metaFile = c.files.find((f) => f.endsWith('-meta.xml'));
        const meta = metaFile ? readText(path.join(sourceDir, metaFile)) : '';
        const api2 = /<apiVersion>([\d.]+)<\/apiVersion>/.exec(meta)?.[1];
        const status = /<status>(\w+)<\/status>/.exec(meta)?.[1];
        if (api2) node.facts.api_version = api2;
        if (status) node.facts.status = status;
      } else if (c.type === 'Flow') {
        const f = c.files.find((n) => n.endsWith('.flow-meta.xml'));
        const flowText = f ? readText(path.join(sourceDir, f)) : '<Flow/>';
        if (f && !xmlComplete(flowText)) throw new Error('the file ends before its root element is closed');
        const fileTree = parseXml(flowText);
        const known = live?.flows?.get(c.name);
        if (!known) {
          // the local source tree, or a flow the org did not list: one body, and nothing is claimed about which version it is.
          // A file that says it is a draft or obsolete does not run: every place it is seen in is marked so.
          const fileStatus = /<status>(\w+)<\/status>/.exec(f ? readText(path.join(sourceDir, f)) : '')?.[1];
          const r = readFlow(c, fileTree, api, { fileName: f, scope: fileStatus && fileStatus !== 'Active' ? 'not_active' : undefined });
          Object.assign(node.facts, smallFacts(r.facts));
          if (r.facts.object && !node.object) node.object = r.facts.object;
          if (live) { node.flags.push('version_unknown'); unknown('flow_version', 'The org did not say which version of this flow is active, so the body that was read is not known to be the one that runs.', null); }
        } else flowVersions(c, node, api, known, f);
      } else extractComponent(sourceDir, c, base, api);
      parsedOk[c.type] = (parsedOk[c.type] || 0) + 1;
    } catch (e) {
      parsedBad[c.type] = (parsedBad[c.type] || 0) + 1;
      unknowns.push({ ref: c.ref, kind: 'not_read', detail: `This file could not be read by the graph builder: ${e.message}`, file: c.path, line: null });
      if (process.env.ORGTOMO_DEBUG) throw e;
    }
  }

  /**
   * A flow of a snapshot. The node Flow:<name> stands for what runs: it only gets the links of the ACTIVE version.
   * A latest version that is not active is a node of its own (FlowVersion:<name>@<number>), so that a draft is
   * never read as something that runs. A body the org did not hand out is said to be unknown; it is never replaced
   * by the body of another version.
   */
  function flowVersions(c, node, api, known, fileName) {
    const v = known.identity;
    const facts = {
      active_version_id: v.active_version_id || undefined, active_version: v.active_version_number ?? undefined, active_modified_at: v.active_modified_at || undefined,
      latest_version_id: v.latest_version_id || undefined, latest_version: v.latest_version_number ?? undefined, latest_status: v.latest_status || undefined, latest_modified_at: v.latest_modified_at || undefined,
      active_body: v.active_body, latest_body: v.latest_body,
    };
    for (const k of Object.keys(facts)) if (facts[k] === undefined) delete facts[k];
    const noActive = !v.active_version_id;
    if (noActive) { node.flags.push('inactive'); facts.version_semantic = S.INACTIVE; }
    else if (v.active_version_number !== null && v.active_version_number !== undefined) facts.version_semantic = activeLabel(v.active_version_number);
    if (known.active?.tree) {
      const r = readFlow(c, known.active.tree, api, { fileName: known.active.file === 'retrieved' ? fileName : undefined, scope: 'active' });
      Object.assign(node.facts, smallFacts(r.facts));
      if (r.facts.object && !node.object) node.object = r.facts.object;
      if (known.active.file && known.active.file !== 'retrieved') node.facts.active_body_file = known.active.file;
    } else if (!noActive) {
      node.flags.push('active_body_unknown');
      node.facts.status = 'Active';
      api.unknown('active_version_body', `The body of the active version${v.active_version_number ? ` (${v.active_version_number})` : ''} was not handed out by the org. What the running flow reads, writes and calls is not known. The retrieved file is another version and is not used in its place.`, null);
    } else {
      // nothing runs: the node keeps no links of a body. What the newest version would do is on its own node.
      node.facts.status = v.latest_status || node.facts.status;
    }
    Object.assign(node.facts, facts);
    // the latest version, when it is not the active one
    const separate = v.latest_version_id && v.latest_version_id !== v.active_version_id;
    if (!separate) return;
    const name = `${c.name}@${v.latest_version_number ?? 'latest'}`;
    const ref = `FlowVersion:${name}`;
    const draftFlags = ['not_active', String(v.latest_status || 'unknown').toLowerCase()];
    nodes.set(ref, { ref, type: 'FlowVersion', name, object: node.object, path: c.path, sha256: v.latest_digest || null, label: c.facts?.label, in_source: 1, flags: draftFlags, facts: { flow: c.name, version: v.latest_version_number ?? undefined, version_id: v.latest_version_id, status: v.latest_status || undefined, modified_at: v.latest_modified_at || undefined, body: v.latest_body } });
    const vApi = readerFor(c, { ref, scope: 'not_active' });
    add(ref, 'version_of', c.ref, { witness: 'org', file: null, line: null, detail: `version ${v.latest_version_number ?? '?'} (${v.latest_status || 'status not known'}); the active version is ${v.active_version_number ?? 'none'}`, semantic: S.STRUCTURE }, true, 'a version that is not active');
    if (known.latest?.tree) {
      const r = readFlow(c, known.latest.tree, vApi, { fileName: known.latest.file === 'retrieved' ? fileName : undefined, scope: 'not_active' });
      const vn = nodes.get(ref);
      Object.assign(vn.facts, smallFacts({ ...r.facts, status: v.latest_status || r.facts.status }));
      if (r.facts.object && !vn.object) vn.object = r.facts.object;
    } else vApi.unknown('version_body', 'The body of this version was not handed out by the org.', null);
  }

  // ---- checks that need more than one file
  const implementers = new Map();
  for (const e of edges.values()) if (e.kind === 'implements' || e.kind === 'extends') implementers.set(e.dst, [...(implementers.get(e.dst) || []), e.src]);
  const allImplementers = (ref, seen = new Set()) => { for (const i of implementers.get(ref) || []) if (!seen.has(i)) { seen.add(i); allImplementers(i, seen); } return [...seen]; };
  for (const e of [...edges.values()]) {
    if (e.kind !== 'calls' || !e.dst.startsWith('ApexClass:')) continue;
    const target = nodes.get(e.dst);
    // a call through an interface or a class that can be overridden can reach every implementation
    if (target && (target.facts.declares === 'interface' || target.facts.open_to_override)) {
      const through = e.proofs.filter((p) => p.receiver);
      if (through.length) for (const impl of allImplementers(e.dst)) if (impl !== e.src) add(e.src, 'calls', impl, { ...through[0], semantic: S.CALL_CANDIDATE, detail: `${String(through[0].detail || 'a method').split(' ')[0]} (through ${target.name}; one of the classes this call can reach)` }, false, `through ${target.name}`);
    }
    // a call of a method that is marked to run later starts asynchronous work
    const later = new Set((target?.facts.future_methods || []).map((m) => m.toLowerCase()));
    for (const p of e.proofs) if (later.has(String(p.detail || '').toLowerCase())) add(e.src, 'enqueues', e.dst, { ...p, semantic: S.SCHEDULES, phase: 'after_commit', detail: `${p.detail} (a future method)` }, true, 'future');
  }
  // a before trigger hands the records it is saving to a class: what that method assigns on them is saved with them
  for (const [ref, r] of apex) {
    const before = (r.facts.events || []).some((ev) => /^before (insert|update)$/.test(ev));
    if (!before) continue;
    for (const h of r.handoffs || []) {
      // only the method of that class itself (not a method of the same name in an inner class), and only the
      // parameter that got the records: another parameter of the same method is another record
      const scope = `${h.cls}.${h.method}`.toLowerCase();
      for (const e of edges.values()) {
        if (e.src !== `ApexClass:${h.cls}` || e.kind !== 'writes') continue;
        for (const p of e.proofs) if (p.param !== undefined && h.positions.includes(p.param) && String(p.scope || '').toLowerCase() === scope && p.semantic === S.ASSIGNS) { p.semantic = S.MAY_WRITE; p.detail = `set on the records the before trigger ${parseRef(ref).name} is saving (handed in at line ${h.line})`; }
      }
    }
  }

  // a "refers" link says nothing new when a stronger link joins the same two components
  for (const [key, e] of edges) if (e.kind === 'refers' && [...STRONG].some((k) => edges.has(`${e.src}|${k}|${e.dst}`))) edges.delete(key);

  // what the older name-matching reader found and the new readers did not: kept, and marked as inferred
  const joined = new Set([...edges.values()].map((e) => `${e.src}|${e.dst}`));
  for (const c of comps.values()) for (const d of c.deps || []) {
    if (joined.has(`${c.ref}|${d}`)) continue;
    // in a snapshot a flow's file can be a version that does not run: its names are not put on the flow that runs
    if (live && c.type === 'Flow' && live.flows?.get(c.name)) continue;
    add(c.ref, 'refers', d, { witness: 'name-match', file: c.path, line: null, detail: 'the name appears in the file', semantic: S.REFERENCES }, false, 'found by name matching');
  }

  // tests: a test class names the classes it calls, and (weaker) may start the automation on the objects it saves.
  // Neither is coverage: no run was measured.
  const automationOn = new Map();
  for (const e of edges.values()) if (e.kind === 'runs_on' && ['ApexTrigger', 'Flow'].includes(parseRef(e.src).type)) automationOn.set(e.dst, [...(automationOn.get(e.dst) || []), e.src]);
  for (const e of [...edges.values()]) {
    const src = comps.get(e.src);
    if (!src?.facts?.is_test) continue;
    const target = comps.get(e.dst);
    if (['calls', 'enqueues', 'refers', 'extends'].includes(e.kind) && target?.type === 'ApexClass' && !target.facts?.is_test) add(e.src, 'tests', e.dst, { ...e.proofs[0], semantic: S.TEST_REFERENCE }, e.sure, e.kind === 'calls' ? `calls ${e.detail || 'it'}` : 'uses it');
    if (e.kind === 'dml') for (const a of automationOn.get(e.dst) || []) add(e.src, 'tests', a, { ...e.proofs[0], witness: 'rule', semantic: S.TEST_CANDIDATE, detail: `the test saves ${parseRef(e.dst).name} records, and this runs when one is saved` }, false, 'saves records of the object it runs on');
  }

  // every link target that has no file of its own still becomes a node, marked as not retrieved
  for (const e of edges.values()) {
    if (nodes.has(e.dst)) continue;
    const { type, name } = parseRef(e.dst);
    const leaf = name.split('.').pop();
    const flags = ['not_retrieved'];
    if (!/__/.test(leaf) && !NEVER_STANDARD.has(type)) flags.push('standard');
    if (isManaged(leaf)) flags.push('managed');
    nodes.set(e.dst, { ref: e.dst, type, name, object: ['CustomField', 'RecordType'].includes(type) && name.includes('.') ? name.split('.')[0] : type === 'CustomObject' ? name : null, path: null, in_source: 0, flags, facts: {} });
  }
  for (const o of base.objects()) {
    const ref = `CustomObject:${o}`;
    const hasChildren = [...comps.values()].some((c) => c.name.startsWith(`${o}.`) && ['CustomField', 'ValidationRule', 'RecordType'].includes(c.type));
    if (!nodes.has(ref) && hasChildren) nodes.set(ref, { ref, type: 'CustomObject', name: o, object: o, path: null, in_source: 0, flags: ['not_retrieved', ...(o.includes('__') ? [] : ['standard'])], facts: {} });
  }

  // ---- what a snapshot knows beyond the files
  for (const r of live?.restricted || []) {
    const n = nodes.get(r.ref) || { ref: r.ref, ...parseRef(r.ref), object: null, path: null, in_source: 0, flags: [], facts: {} };
    if (!n.flags.includes('restricted')) n.flags.push('restricted');
    n.flags = n.flags.filter((f) => f !== 'not_retrieved');
    n.facts.restricted_reason = String(r.reason || '').slice(0, 300);
    nodes.set(r.ref, n);
    unknowns.push({ ref: r.ref, kind: 'restricted', detail: `The org did not hand out this component in this snapshot (${r.reason || 'no reason given'}). It is not counted as deleted. What it reads, writes and calls is not known.`, file: null, line: null });
  }
  for (const [src, types] of pointsOutside) unknowns.push({ ref: src, kind: 'outside_scope', detail: `This component points at something outside the scope of this workspace (${[...types].sort().join(', ')} in a folder named under brain.exclude_folders). It is not shown and not followed.`, file: nodes.get(src)?.path || null, line: null });

  // second witness: what the org's own dependency data says, when it was collected
  const witness = live ? null : readWitness(root, orgName);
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
        add(d.src, 'refers', d.dst, { witness: 'dependency-api', file: null, line: null, detail: 'the org lists this dependency; the source readers did not find it', semantic: S.REFERENCES }, true, 'listed by the org only');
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

  const outEdges = [...edges.values()].map((e) => ({
    src: e.src, kind: e.kind, dst: e.dst, confidence: e.confirmed ? 'confirmed' : e.sure ? 'proven' : 'inferred', witnesses: [...new Set(e.proofs.map((p) => p.witness))], detail: e.detail,
    semantic: strongest(e.proofs.map((p) => p.semantic)) || defaultSemantic(e.kind),
    proofs: e.seen > e.proofs.length ? [...e.proofs, { witness: 'source', file: null, line: null, detail: `seen ${e.seen} times; the first ${e.proofs.length} places are listed` }] : e.proofs,
  })).sort((a, b) => a.src.localeCompare(b.src) || a.kind.localeCompare(b.kind) || a.dst.localeCompare(b.dst));

  // coverage: what was read per type, and where the map is blind
  const linked = new Set();
  for (const e of outEdges) { linked.add(e.src); linked.add(e.dst); }
  const byType = {};
  for (const n of nodes.values()) if (n.in_source && !n.flags.includes('part_of_file')) (byType[n.type] ||= []).push(n.ref);
  const inv = new Map((live?.inventory || []).map((r) => [r.type, r]));
  const configured = new Set((cfg.pipeline.brain?.types || []).map((t) => String(t).split(':')[0]));
  const scanned = (type) => configured.has(type) || configured.has(CHILD_OF[type]) || (type === 'CustomObject' && (cfg.pipeline.brain?.standard_objects || []).length > 0);
  const coverage = Object.entries(byType).sort(([a], [b]) => a.localeCompare(b)).map(([type, refs]) => {
    const [support, note] = SUPPORT[type] || ['no', 'This type is retrieved but its links are not read yet. It only has the links other components make to it.'];
    const row = inv.get(type);
    const cut = leftOut.has(type) ? 'Folders named under brain.exclude_folders were left out.' : null;
    return { type, in_source: refs.length, parsed: (parsedOk[type] || 0), with_links: refs.filter((r) => linked.has(r)).length, in_org: row ? row.visible ?? null : witness?.counts?.[type] ?? null, links_supported: support,
      note: [note, parsedBad[type] ? `${parsedBad[type]} file(s) could not be read.` : null, row?.reason || null, cut].filter(Boolean).join(' ') || null, status: row?.status || (cut ? 'partial' : null), semantic: row?.semantic || (cut ? S.PARTIAL : null) };
  });
  for (const type of leftOut) if (!byType[type] && !inv.has(type)) coverage.push({ type, in_source: 0, parsed: 0, with_links: 0, in_org: null, links_supported: SUPPORT[type] ? SUPPORT[type][0] : 'no', note: 'Folders named under brain.exclude_folders were left out.', status: 'partial', semantic: S.PARTIAL });
  for (const type of new Set([...EXPECTED, ...inv.keys()])) {
    if (byType[type] || (leftOut.has(type) && !inv.has(type))) continue;
    const row = inv.get(type);
    if (row) coverage.push({ type, in_source: 0, parsed: 0, with_links: 0, in_org: row.visible ?? null, links_supported: SUPPORT[type] ? SUPPORT[type][0] : 'no', note: row.reason || (row.visible === 0 ? 'The org lists none of this type.' : 'Nothing of this type was read.'), status: row.status, semantic: row.semantic || null });
    else {
      // not in the source: say whether the type was looked for at all
      const off = !scanned(type);
      coverage.push({ type, in_source: 0, parsed: 0, with_links: 0, in_org: witness?.counts?.[type] ?? null, links_supported: SUPPORT[type] ? SUPPORT[type][0] : 'no',
        note: `Not retrieved, so the map cannot see it. ${SUPPORT[type] ? 'Add it to brain.types in pipeline.yaml to map it.' : 'This type is not read for links yet.'}`, status: off ? 'not_scanned' : null, semantic: off ? S.NOT_SCANNED : S.UNKNOWN });
    }
  }
  coverage.push({ type: '(outside the org metadata)', in_source: 0, parsed: 0, with_links: 0, in_org: null, links_supported: 'no', note: 'Integrations and API clients read and write fields without leaving a trace in metadata. No tool can see them. Never call a field unused because the map shows no link.', status: null, semantic: S.UNKNOWN });

  const count = (list, key) => list.reduce((m, x) => { m[x[key]] = (m[x[key]] || 0) + 1; return m; }, {});
  const pkg = readJson(path.join(PLUGIN_ROOT, 'package.json'), {});
  const meta = {
    org: orgName, built_at: nowIso(), source: rel(root, sourceDir), engine: pkg.version || '', parser_rev: PARSER_REV,
    nodes: nodes.size, edges: outEdges.length, in_source: [...nodes.values()].filter((n) => n.in_source).length,
    by_kind: count(outEdges, 'kind'), by_confidence: { confirmed: 0, proven: 0, inferred: 0, ...count(outEdges, 'confidence') }, by_semantic: count(outEdges, 'semantic'),
    unknowns: unknowns.length, unknowns_by_kind: count(unknowns, 'kind'),
    second_witness: mcd, witness_at: witness?.collected_at || null, not_read: parsedBad,
    origin: live ? 'snapshot' : 'local', snapshot: live?.snapshot || null, scope_limited: leftOut.size > 0 || (cfg.pipeline.brain?.exclude_folders || []).length > 0,
  };
  const written = writeGraph(root, orgName, { nodes: [...nodes.values()], edges: outEdges, coverage, unknowns, meta }, { file });
  return { nodes: meta.nodes, edges: meta.edges, by_confidence: meta.by_confidence, unknowns: meta.unknowns, file: rel(root, written), parsed: parsedOk, not_read: parsedBad };
}

export const graphFileOf = (root, orgName) => (exists(graphFile(root, orgName)) ? rel(root, graphFile(root, orgName)) : null);
