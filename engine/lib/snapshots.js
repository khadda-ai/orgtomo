// Snapshots of an org: what the org itself said, kept as generations.
//
// A refresh reads the org (never the developer's source tree, and never into
// it), builds a complete new generation next to the old ones, checks it, and
// then publishes it: the new head and its checkpoint are written in one
// commit. Until that commit every question is answered from the old head. A
// refresh that dies leaves the old head in place.
//
//   A  list     which metadata types the org has, and per type what it lists (folders included)
//   B  fetch    retrieve what is new or changed into a mirror folder under .orgtomo/; copy the rest from the parent
//   C  flows    which version of each flow is active and which is the latest, and the body of each where the org gives it
//   D  build    read the mirror with the same readers as the local source tree; write the graph of this generation
//   E  check    the org is still the same org, and the flow versions did not move while it was being read
//   F  publish  one commit: status, head, checkpoint, marks cleared, conclusions that rested on a changed flow withdrawn
//
// A type the org refuses, a folder that fails or a listing that is cut never
// counts as "there is nothing": the components it held before are kept as
// "restricted" or "unknown", not as deleted, and nothing is read from an older
// generation to fill the hole.
//
// Interfaces other parts of the engine use (stable):
//   currentSnapshot(root, orgName)
//   freshness(root, cfg, orgName, refs)
//   timeline(root, orgName, refOrRun)
//   recordChange(root, cfg, orgName, event)
//   inventory(root, orgName)
import fs from 'node:fs';
import path from 'node:path';
import { org as getOrg } from './config.js';
import { rel, layout } from './paths.js';
import * as O from './org.js';
import { currentBinding, epochCurrent } from './binding.js';
import { acquire, release, assertCurrent } from './leases.js';
import { invalidate } from './claims.js';
import { newId } from './store.js';
import { parseRef, refFromPath, FOLDER_TYPES, folderOfRef } from './metadata.js';
import { parseXml } from './xml.js';
import { parseSource, scanSource } from './brain.js';
import { buildGraph, outsideScope, PARSER_REV } from './graph/build.js';
import { flowTreeFromMetadata } from './graph/flow.js';
import { witnessSettings, collectWitness } from './graph/witness.js';
import { loadSqlite } from './sqlite.js';
import { S, activeLabel, revokeLabel } from './graph/semantics.js';
import { snapDb, snapshotsAvailable, headRow, getSnapshot, listSnapshotRows, snapRow, snapshotDir, snapshotDirRel, mirrorDir, mirrorSource, openDirtyMarks } from './snapshot-store.js';
import { recordChange, settleChange, recordObservation, observeTestRun, timeline, listChanges, dirtyNow, observationsOf, CHANGE_KINDS } from './snapshot-inbox.js';
import { exists, readText, readJson, writeJson, sha256, nowIso, now, fail, OrgtomoError, uniq, SOURCE_IGNORE, listFiles } from './util.js';

export { recordChange, settleChange, recordObservation, observeTestRun, timeline, listChanges, dirtyNow, observationsOf, CHANGE_KINDS };

/**
 * The parts of an object. They are retrieved with their object, and the org lists each kind on its own. Only that
 * list can say that a part is gone, or that it was renamed (the same org id under another name).
 */
const OBJECT_PARTS = ['CustomField', 'ValidationRule', 'RecordType', 'ListView', 'CompactLayout', 'WebLink', 'FieldSet', 'BusinessProcess'];
const CHILD_OF = { ...Object.fromEntries(OBJECT_PARTS.map((t) => [t, 'CustomObject'])), CustomLabel: 'CustomLabels' };
/** One file that holds many things. The list does not say when one of them changed, so the file is read every time. */
const ALWAYS_READ = ['CustomLabels'];
/** An object is in the scope when it is a custom one, or a standard one the configuration names. */
const objectInScope = (set, o) => /__/.test(o) || set.standard_objects.includes(o);
const UNFILED = ['Report', 'EmailTemplate'];
const id15 = (id) => String(id || '').slice(0, 15);
const CHUNK = 60;
const fault = (name) => (process.env.ORGTOMO_FAULT || '').split(',').includes(name);

/** What the configuration says about snapshots. */
export function snapshotSettings(cfg) {
  const b = cfg.pipeline?.brain || {};
  const sn = b.snapshots || {};
  const types = uniq((b.types || []).map(String));
  // a standard object named on its own under brain.types (CustomObject:Account) is in scope like one under brain.standard_objects
  const namedObjects = types.filter((t) => /^CustomObject:[A-Za-z0-9]+$/.test(t)).map((t) => t.slice('CustomObject:'.length));
  return {
    types,
    standard_objects: uniq([...(b.standard_objects || []).map(String), ...namedObjects]),
    exclude_folders: b.exclude_folders || [],
    keep: Math.max(2, Number(sn.keep ?? 3)),
    race_retries: Math.max(0, Math.min(Number(sn.race_retries ?? 2), 5)),
    flow_bodies: sn.flow_bodies !== false,
    backoff_minutes: Math.max(1, Number(sn.backoff_minutes ?? 15)),
    discovery: witnessSettings(cfg).discovery,
    dependencies: witnessSettings(cfg).dependencies,
  };
}

// ------------------------------------------------------------------ reading what is stored

const view = (root, s) => (s ? {
  id: s.id, org: s.org_name, seq: s.seq, status: s.status, parent: s.parent || null, mode: s.mode,
  binding: s.binding_id, org_id: s.org_id, auth_epoch: s.auth_epoch, api_version: s.api_version || null, parser_rev: s.parser_rev,
  started_at: s.started_at, ended_at: s.ended_at, verified_at: s.verified_at, published_at: s.published_at || null,
  observed_window: { from: s.started_at, to: s.ended_at },
  tree_digest: s.tree_digest, manifest_digest: s.manifest_digest, namespaces: s.namespaces, counts: s.counts, coverage: s.coverage,
  graph_file: s.graph_file, mirror: rel(root, mirrorSource(root, s.org_name, s.id)), reason: s.reason || undefined,
} : null);

/**
 * The current snapshot of an org: the one generation every question about the live org is answered from.
 * @returns {object|null} null when the org was never read into a snapshot
 */
export const currentSnapshot = (root, orgName) => { const h = headRow(root, orgName); return h ? { ...view(root, h), checkpoint: h.checkpoint } : null; };
/** Every generation of an org, newest first. An older one stays readable until the retention rule removes its files. */
export const listSnapshots = (root, orgName) => listSnapshotRows(root, orgName).map((s) => view(root, s));
export const snapshotById = (root, orgName, id) => { const s = getSnapshot(root, id); return s && s.org_name === orgName ? view(root, s) : null; };

const pick = (root, orgName, which) => {
  if (!which || which === 'head') return headRow(root, orgName);
  if (which === 'previous') { const h = headRow(root, orgName); return h?.parent ? getSnapshot(root, h.parent) : null; }
  const s = getSnapshot(root, which);
  return s && s.org_name === orgName ? s : null;
};
const invRow = (r) => ({
  type: r.type, status: r.status, planned: r.planned, visible: r.visible, retrieved: r.retrieved, parsed: r.parsed, denied: Number(r.denied), failed: Number(r.failed),
  not_supported: Number(r.not_supported), unknown: Number(r.unknown), namespaces: JSON.parse(r.namespaces || '{}'), api_version: r.api_version || null,
  reason: r.reason || undefined, gaps: JSON.parse(r.gaps || '[]'), pagination: JSON.parse(r.pagination || '{}'),
  semantic: { complete: undefined, partial: S.PARTIAL, denied: S.RESTRICTED, failed: S.UNKNOWN, not_supported: S.NOT_SCANNED, not_scanned: S.NOT_SCANNED }[r.status],
});

/**
 * What the org listed and what was read, per metadata type.
 * "complete" is about the named scope only: the types and folders the configuration asks for.
 * @returns {{org: string, snapshot: string|null, complete: boolean, types: object[], gaps: object[]}}
 */
export function inventory(root, orgName, { snapshot } = {}) {
  const s = snapshotsAvailable(root) ? pick(root, orgName, snapshot) : null;
  if (!s) return { org: orgName, snapshot: null, complete: false, types: [], gaps: [], note: `No snapshot of "${orgName}" yet. Take one: orgtomo snapshot refresh ${orgName}` };
  const types = snapDb(root).all('SELECT * FROM snapshot_inventory WHERE snapshot_id = ? ORDER BY type', s.id).map(invRow);
  const gaps = types.flatMap((t) => [...(t.status !== 'complete' && t.reason ? [{ type: t.type, kind: t.status, reason: t.reason, semantic: t.semantic }] : []), ...t.gaps.map((g) => ({ type: t.type, ...g }))]);
  return { org: orgName, snapshot: s.id, seq: s.seq, status: s.status, api_version: s.api_version, observed_window: { from: s.started_at, to: s.ended_at }, complete: types.length > 0 && types.every((t) => t.status === 'complete'), types, gaps };
}

const flowRow = (r) => (r ? {
  flow: r.api_name, namespace: r.namespace || null,
  semantic: r.active_version_id ? (r.active_version_number !== null ? activeLabel(r.active_version_number) : S.ACTIVE) : S.INACTIVE,
  active: r.active_version_id ? { id: r.active_version_id, number: r.active_version_number, status: r.active_status, modified_at: r.active_modified_at, body: r.active_body, digest: r.active_digest } : null,
  latest: r.latest_version_id ? { id: r.latest_version_id, number: r.latest_version_number, status: r.latest_status, modified_at: r.latest_modified_at, body: r.latest_body, digest: r.latest_digest } : null,
  latest_is_active: Boolean(r.active_version_id) && r.active_version_id === r.latest_version_id,
  checked_at: r.checked_at, note: r.note || undefined,
} : null);
/** The versions of one flow, or of every flow, as a snapshot recorded them. */
export function flowVersions(root, orgName, name = null, { snapshot } = {}) {
  const s = snapshotsAvailable(root) ? pick(root, orgName, snapshot) : null;
  if (!s) return name ? null : [];
  const db = snapDb(root);
  if (name) return flowRow(db.get('SELECT * FROM flow_versions WHERE snapshot_id = ? AND lower(api_name) = lower(?)', s.id, String(name).replace(/^Flow:/, '')));
  return db.all('SELECT * FROM flow_versions WHERE snapshot_id = ? ORDER BY api_name', s.id).map(flowRow);
}
const componentsOf = (root, id) => new Map(snapDb(root).all('SELECT * FROM snapshot_components WHERE snapshot_id = ?', id).map((r) => [r.ref, { ...r, detail: JSON.parse(r.detail || '{}') }]));

// ------------------------------------------------------------------ asking the org

/** One org call through the gate of org.js. A failure comes back as { ok: false }, with a class: denied, quota, not_supported or failed. */
function call(root, cfg, orgName, verb, args, opts) {
  let r;
  try { r = O.orgCall(root, cfg, orgName, verb, args, opts); } catch (e) {
    if (e instanceof OrgtomoError && ['ORG_CHANGED', 'PRODUCTION', 'PRODUCTION_DISCONNECTED', 'ORG_UNREACHABLE', 'ROLE_MISMATCH', 'MIGRATION_NEEDED', 'UNKNOWN_ROLE'].includes(e.code)) throw e;
    r = { ok: false, message: e.message, name: e.code };
  }
  if (r.ok) return r;
  const text = `${r.name || ''} ${r.message || ''}`;
  const kind = /REQUEST_LIMIT_EXCEEDED|TotalRequests Limit exceeded/i.test(text) ? 'quota'
    : /INSUFFICIENT_ACCESS|insufficient access|not have access|not permitted|permission/i.test(text) ? 'denied'
      : /INVALID_TYPE|Unknown type|not supported|is not a valid|no such metadata type/i.test(text) ? 'not_supported' : 'failed';
  return { ok: false, kind, message: String(r.message || r.name || 'the org did not answer').slice(0, 300) };
}

/**
 * The listed items that are in the scope of this workspace. A standard object is in scope only when the configuration
 * names it (brain.standard_objects); the same holds for its fields and rules. What sits in an excluded folder is out.
 */
function inScope(set, outside, type, items) {
  return items.filter((it) => {
    if (outside(`${type}:${it.name}`)) return false;
    if (type === 'CustomObject') return objectInScope(set, it.name);
    if (OBJECT_PARTS.includes(type)) return objectInScope(set, it.name.split('.')[0]);
    return true;
  });
}

/** List the components of one type (one folder of it, for a type that lives in folders). */
function listOne(root, cfg, o, type, { folder, api } = {}) {
  const args = ['org', 'list', 'metadata', '--metadata-type', type, '--target-org', o.alias];
  if (folder) args.push('--folder', folder);
  if (api) args.push('--api-version', api);
  const r = call(root, cfg, o.name, 'retrieve', args);
  if (!r.ok) return r;
  const items = [].concat(r.result || []).filter((x) => x && x.fullName).map((x) => ({ type, name: String(x.fullName), id: x.id || null, namespace: x.namespacePrefix || '', state: x.manageableState || null, modified: x.lastModifiedDate || null }));
  return { ok: true, items };
}

/**
 * List one type with everything that can go wrong kept apart: the whole type refused, one folder refused, a folder
 * outside the scope. Returns the items the org listed and the gaps.
 */
function listType(root, cfg, o, type, { api, outside }) {
  const folderType = FOLDER_TYPES[type];
  if (!folderType) {
    const r = listOne(root, cfg, o, type, { api });
    return r.ok ? { status: 'complete', items: r.items, gaps: [], calls: 1 } : { status: r.kind === 'quota' ? 'failed' : r.kind, items: [], gaps: [], calls: 1, reason: r.message, quota: r.kind === 'quota' };
  }
  const folders = listOne(root, cfg, o, folderType, { api });
  if (!folders.ok) return { status: folders.kind === 'quota' ? 'failed' : folders.kind, items: [], gaps: [], calls: 1, reason: `The folders of ${type} could not be listed: ${folders.message}`, quota: folders.kind === 'quota' };
  const items = [];
  const gaps = [];
  let calls = 1;
  let quota = false;
  // reports and e-mail templates that sit in no folder are kept by the org under this name; it is not in the list of folders
  const names = uniq([...folders.items.map((x) => x.name), ...(UNFILED.includes(type) ? ['unfiled$public'] : [])]).sort();
  for (const f of names) {
    if (outside(`${folderType}:${f}`)) { gaps.push({ folder: f, kind: 'out_of_scope', reason: 'This folder is named under brain.exclude_folders. It was not read.', semantic: S.PARTIAL }); continue; }
    const r = listOne(root, cfg, o, type, { folder: f, api });
    calls += 1;
    if (!r.ok) { quota = quota || r.kind === 'quota'; gaps.push({ folder: f, kind: r.kind === 'quota' ? 'failed' : r.kind, reason: r.message, semantic: r.kind === 'denied' ? S.RESTRICTED : S.PARTIAL }); continue; }
    items.push(...r.items);
  }
  return { status: gaps.length ? 'partial' : 'complete', items, gaps, calls, folders: folders.items.map((x) => x.name), reason: gaps.length ? `${gaps.length} folder(s) of ${type} were not read: ${gaps.map((g) => `${g.folder} (${g.kind.replace(/_/g, ' ')})`).join(', ')}.` : undefined, quota };
}

/** A read-only query that is not a record read: flow definitions and versions. */
function ask(root, cfg, o, soql, { tooling = false } = {}) {
  const args = ['data', 'query', '--target-org', o.alias, '--query', soql];
  if (tooling) args.push('--use-tooling-api');
  const r = call(root, cfg, o.name, 'read', args);
  if (!r.ok) return r;
  const rows = r.result?.records || [];
  const total = Number(r.result?.totalSize ?? rows.length);
  // an answer the org cut short is said to be cut, never taken as the whole list
  return { ok: true, rows, truncated: r.result?.done === false || total > rows.length };
}

/**
 * Which version of each flow is active and which is the latest: one query for the definitions, one per chunk for the versions.
 * @param {{markerOnly?: boolean}} opts markerOnly: only the ids are wanted (to see whether they moved), so the versions are not asked for
 */
function readFlowIdentity(root, cfg, o, { markerOnly = false } = {}) {
  const defs = ask(root, cfg, o, 'SELECT ApiName, ActiveVersionId, LatestVersionId, NamespacePrefix FROM FlowDefinitionView');
  if (!defs.ok) return { ok: false, reason: defs.message, kind: defs.kind };
  const ids = markerOnly ? [] : uniq(defs.rows.flatMap((r) => [r.ActiveVersionId, r.LatestVersionId]).filter(Boolean));
  const versions = new Map();
  let partial = defs.truncated;
  for (let i = 0; i < ids.length; i += 100) {
    const part = ask(root, cfg, o, `SELECT Id, VersionNumber, Status, LastModifiedDate FROM Flow WHERE Id IN (${ids.slice(i, i + 100).map((x) => `'${String(x).replace(/[^A-Za-z0-9]/g, '')}'`).join(',')})`, { tooling: true });
    if (!part.ok) { partial = true; continue; }
    for (const r of part.rows) versions.set(id15(r.Id), r);
  }
  const flows = new Map();
  for (const r of defs.rows) {
    if (!r.ApiName) continue;
    const a = r.ActiveVersionId ? versions.get(id15(r.ActiveVersionId)) : null;
    const l = r.LatestVersionId ? versions.get(id15(r.LatestVersionId)) : null;
    // the name as the metadata files spell it: a flow of a package has its namespace in front
    const full = r.NamespacePrefix ? `${r.NamespacePrefix}__${r.ApiName}` : String(r.ApiName);
    flows.set(full, {
      api_name: full, namespace: r.NamespacePrefix || null,
      active_version_id: r.ActiveVersionId || null, active_version_number: a ? Number(a.VersionNumber) : null, active_status: a?.Status || (r.ActiveVersionId ? 'Active' : null), active_modified_at: a?.LastModifiedDate || null,
      latest_version_id: r.LatestVersionId || null, latest_version_number: l ? Number(l.VersionNumber) : null, latest_status: l?.Status || null, latest_modified_at: l?.LastModifiedDate || null,
    });
  }
  return { ok: true, flows, partial, marker: sha256(JSON.stringify([...flows.entries()].map(([k, v]) => [k, v.active_version_id, v.latest_version_id]).sort())) };
}

/** The body of one flow version, as data. Null when the org does not hand it out. */
function readFlowBody(root, cfg, o, versionId) {
  const r = ask(root, cfg, o, `SELECT Id, Metadata FROM Flow WHERE Id = '${String(versionId).replace(/[^A-Za-z0-9]/g, '')}'`, { tooling: true });
  const m = r.ok ? r.rows[0]?.Metadata : null;
  return m && typeof m === 'object' ? m : null;
}

// ------------------------------------------------------------------ building one generation

/** The API version a snapshot is taken with: the configuration, else the project of the build org, else what the org says. */
function apiVersionOf(root, cfg, o) {
  if (cfg.pipeline.api_version) return String(cfg.pipeline.api_version);
  const project = readJson(path.join(O.sfdxProjectDir(root, cfg), 'sfdx-project.json'), {});
  if (project.sourceApiVersion) return String(project.sourceApiVersion);
  const d = call(root, cfg, o.name, 'read', ['org', 'display', '--target-org', o.alias]);
  // only the version is taken from this answer; the rest of it (it holds a token) is dropped here
  return d.ok && d.result?.apiVersion ? String(d.result.apiVersion) : null;
}

function retrieveInto(root, cfg, o, dir, members, api) {
  const args = ['project', 'retrieve', 'start', '--target-org', o.alias, ...members.flatMap((m) => ['--metadata', m]), '--wait', '60'];
  if (api) args.push('--api-version', api);
  return call(root, cfg, o.name, 'retrieve', args, { cwd: dir });
}

/** Staged generations whose build is gone (no process holds the lease any more) are thrown away. */
function reconcileStaged(root, orgName, { except = null } = {}) {
  const s = snapDb(root);
  const dead = s.all("SELECT id FROM snapshots WHERE org_name = ? AND status = 'staged' AND id != ?", orgName, except || '').map((r) => r.id);
  for (const id of dead) {
    s.tx(() => s.run("UPDATE snapshots SET status = 'discarded', reason = COALESCE(reason, 'the build stopped before it was published') WHERE id = ? AND status = 'staged'", id));
    fs.rmSync(snapshotDir(root, orgName, id), { recursive: true, force: true });
  }
  return dead;
}

/**
 * Build a complete new generation next to the current one. Nothing is published.
 * @param {{full?: boolean, lease?: object}} opts
 * @returns {{snapshot: object, raced: boolean, changes: object, checkpoint: object, hold?: object}}
 */
export function stageSnapshot(root, cfg, orgName, { full = false } = {}) {
  const o = getOrg(cfg, orgName);
  const set = snapshotSettings(cfg);
  const s = snapDb(root);
  const binding = currentBinding(root, orgName) || fail(`"${orgName}" has not answered yet. Check it first: orgtomo org verify ${orgName}`, 'ORG_UNREACHABLE');
  const head = headRow(root, orgName);
  const startedAt = nowIso();
  const id = newId('snap', 6);
  const seq = s.tx(() => s.nextCounter(`snapshot_seq:${orgName}`));
  const dir = snapshotDir(root, orgName, id);
  const mirror = mirrorDir(root, orgName, id);
  const source = mirrorSource(root, orgName, id);
  fs.mkdirSync(source, { recursive: true });
  const api = apiVersionOf(root, cfg, o);
  writeJson(path.join(mirror, 'sfdx-project.json'), { packageDirectories: [{ path: 'force-app', default: true }], ...(api ? { sourceApiVersion: api } : {}) });
  s.tx(() => s.run("INSERT INTO snapshots (id, org_name, binding_id, org_id, auth_epoch, seq, parent, mode, api_version, parser_rev, started_at, status, dir, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?, ?)",
    id, orgName, binding.id, binding.org_id, binding.auth_epoch, seq, head?.id || null, 'full', api, PARSER_REV, startedAt, snapshotDirRel(orgName, id), startedAt));
  const outside = outsideScope(cfg);

  // ---- A: what the org has
  const described = call(root, cfg, orgName, 'retrieve', ['org', 'list', 'metadata-types', '--target-org', o.alias, ...(api ? ['--api-version', api] : [])]);
  const supported = described.ok ? new Set([].concat(described.result?.metadataObjects || []).flatMap((m) => [m.xmlName, ...(m.childXmlNames || [])])) : null;
  const identityStart = set.discovery ? readFlowIdentity(root, cfg, o) : { ok: false, reason: 'asking the org for flow versions is switched off (brain.flow_versions)', off: true };
  const scopeTypes = uniq(set.types.map((t) => t.split(':')[0]));
  const named = set.types.filter((t) => t.includes(':'));
  const listTypes = uniq([...scopeTypes, ...(scopeTypes.includes('CustomObject') ? OBJECT_PARTS : [])]);
  const listing = new Map();
  let quota = false;
  for (const type of listTypes) {
    if (supported && !supported.has(type) && !FOLDER_TYPES[type]) { listing.set(type, { status: 'not_supported', items: [], gaps: [], calls: 0, reason: `The org does not offer the metadata type ${type} at API version ${api || 'default'}.` }); continue; }
    const l = listType(root, cfg, o, type, { api, outside });
    quota = quota || Boolean(l.quota);
    l.items = inScope(set, outside, type, l.items);
    listing.set(type, l);
  }
  const listedNs = uniq([described.ok ? String(described.result?.organizationNamespace || '') : '', ...[...listing.values()].flatMap((l) => l.items.map((i) => i.namespace || ''))].filter(Boolean)).sort();
  // every list the configuration asks for came back whole (a folder the configuration leaves out does not count against that)
  const listsWhole = described.ok && [...listing.values()].every((l) => l.status === 'complete' || (l.status === 'partial' && (l.gaps || []).every((g) => g.kind === 'out_of_scope')));

  // ---- how much has to be read again
  // A snapshot of another org (the name was pointed at a new org and a human confirmed it) is history, not a base:
  // nothing of it is compared with this org and nothing of it is carried over.
  const sameOrg = Boolean(head) && id15(head.org_id) === id15(binding.org_id);
  const before = sameOrg ? componentsOf(root, head.id) : new Map();
  const prevNs = sameOrg ? head.namespaces || [] : [];
  // A namespace that is missing from the lists is only gone when every list came back whole. When a list was
  // refused, the namespace may sit in that list: it is carried over, and nothing is read again because of it.
  const namespaces = listsWhole ? listedNs : uniq([...listedNs, ...prevNs]).sort();
  const scopeDigest = sha256(JSON.stringify({ types: [...set.types].sort(), standard_objects: [...set.standard_objects].sort(), exclude_folders: [...set.exclude_folders].map(String).sort() }));
  let mode = 'incremental';
  let modeReason = null;
  let modeSemantic;
  if (!head) { mode = 'full'; modeReason = 'the first snapshot of this org'; }
  else if (!sameOrg) { mode = 'full'; modeReason = `"${orgName}" now means another org (${binding.org_id}) than the snapshot before (${head.org_id}): this is its first snapshot`; }
  else if (full) { mode = 'full'; modeReason = 'asked for'; }
  else if (head.parser_rev !== PARSER_REV) { mode = 'full'; modeReason = 'the readers changed since the last snapshot'; }
  else if ((head.api_version || null) !== (api || null)) { mode = 'full'; modeReason = `the API version changed from ${head.api_version} to ${api}`; }
  else if (JSON.stringify(prevNs) !== JSON.stringify(namespaces)) { mode = 'full'; modeSemantic = S.REINVENTORY; modeReason = `the namespaces of the org changed from [${prevNs.join(', ') || 'none'}] to [${namespaces.join(', ') || 'none'}]: differences are not trusted one by one`; }
  // another list of types, objects or folders: files of the snapshot before must not stand in for what is no longer asked for
  else if ((head.checkpoint?.scope || null) !== scopeDigest) { mode = 'full'; modeReason = 'what the snapshot covers changed (brain.types, brain.standard_objects or brain.exclude_folders)'; }
  else if (!exists(mirrorSource(root, orgName, head.id))) { mode = 'full'; modeReason = 'the files of the last snapshot are gone'; }
  /** A name as the org spells it: a mark that was written in another letter case means the same component. */
  const spelling = new Map();
  const spell = (ref) => spelling.get(String(ref).toLowerCase()) || String(ref);
  for (const ref of before.keys()) spelling.set(ref.toLowerCase(), ref);
  for (const [type, l] of listing) for (const it of l.items) spelling.set(`${type}:${it.name}`.toLowerCase(), `${type}:${it.name}`);
  const dirty = new Set(openDirtyMarks(root, orgName).filter((m) => m.track === 'live').map((m) => spell(m.ref)));

  // ---- B: fetch. A type that fails does not lose the others.
  const fetchNotes = new Map(); // type -> { status, reason }: a retrieve of components of this type failed
  const failedRefs = new Map(); // ref -> { status, reason }: a member that is named in the configuration did not come
  const listedRefs = new Map(); // ref -> listed item
  for (const [type, l] of listing) for (const it of l.items) listedRefs.set(`${type}:${it.name}`, { ...it, type });
  /** Did the org's list hold this component when it was last seen? Only then can a list say that it is gone. */
  const wasListed = (p) => (p.detail?.listed !== undefined ? Boolean(p.detail.listed) : Boolean(p.org_component_id || p.modified_at));
  /** Is this component (still) something the configuration asks for? */
  const inScopeNow = (ref) => { const { type, name } = parseRef(ref); const top = CHILD_OF[type] || type; return scopeTypes.includes(top) && (top !== 'CustomObject' || objectInScope(set, name.split('.')[0])); };
  /** What has to be asked for to read a component again: the component itself, or the object it is a part of. */
  const memberOf = (ref) => { const { type, name } = parseRef(ref); return CHILD_OF[type] === 'CustomObject' ? `CustomObject:${name.split('.')[0]}` : CHILD_OF[type] ? null : ref; };
  const planned = {};
  const refetch = new Set();
  const changedListed = (ref, it) => { const p = before.get(ref); return !p || p.state !== 'present' || !it.modified || /^1970/.test(it.modified) || p.modified_at !== it.modified || (p.org_component_id || null) !== (it.id || null) || dirty.has(ref) || dirty.has('*'); };
  if (mode === 'incremental') fs.cpSync(mirrorSource(root, orgName, head.id), source, { recursive: true });
  const standardRefs = set.standard_objects.map((x) => `CustomObject:${x}`);
  for (const type of scopeTypes) {
    const l = listing.get(type);
    if (!l || ['denied', 'failed', 'not_supported'].includes(l.status)) { if (mode === 'incremental') removeType(root, source, type); continue; }
    const inFolders = Boolean(FOLDER_TYPES[type]);
    const all = l.items.map((it) => `${type}:${it.name}`);
    planned[type] = all.length;
    let members;
    if (mode === 'full') members = inFolders ? all : [type];
    else if (ALWAYS_READ.includes(type)) members = all;
    else {
      members = all.filter((ref) => changedListed(ref, listedRefs.get(ref)));
      if (type === 'CustomObject') {
        // Which object changed is told by the lists of its parts. When one of those lists is missing, nobody can
        // say which object changed, so every object is read again: an old file must not stand in for a new one.
        if (OBJECT_PARTS.some((child) => listing.get(child)?.status !== 'complete')) members = all;
        else {
          // an object is read again when one of its parts changed, appeared or went away
          for (const child of OBJECT_PARTS) for (const it of listing.get(child).items) { if (changedListed(`${child}:${it.name}`, it)) members.push(`CustomObject:${it.name.split('.')[0]}`); }
          for (const [ref, p] of before) if (OBJECT_PARTS.includes(p.type) && p.state === 'present' && wasListed(p) && !listedRefs.has(ref)) members.push(`CustomObject:${p.full_name.split('.')[0]}`);
        }
      }
      // a mark names a component: it is read again whatever the list says about its date
      for (const ref of dirty) { const m = ref === '*' ? null : memberOf(ref); if (m && parseRef(m).type === type && listedRefs.has(m)) members.push(m); }
      members = uniq(members);
    }
    // the list has no date for a standard object that can be trusted: a standard object is read every time
    if (type === 'CustomObject') members = uniq([...members, ...standardRefs]);
    for (const m of members) refetch.add(m);
    for (let i = 0; i < members.length; i += CHUNK) {
      const part = members.slice(i, i + CHUNK);
      if (mode === 'incremental') for (const m of part) removeComponent(source, before.get(m), m);
      const r = retrieveInto(root, cfg, o, mirror, part, api);
      if (!r.ok) { quota = quota || r.kind === 'quota'; fetchNotes.set(type, { status: r.kind === 'denied' ? 'denied' : 'failed', reason: `Retrieve of ${part.length > 3 ? `${part.slice(0, 3).join(', ')} and ${part.length - 3} more` : part.join(', ')} failed: ${r.message}` }); }
    }
  }
  // What no list holds has no sign of change at all, so it is asked for by name, on every refresh: a member that
  // brain.types names one by one, a component an earlier snapshot got although its list did not hold it, and a
  // component under a mark that its list does not hold. What was there before is taken out first: when the org
  // does not hand it out this time, the older file must not be taken for the answer. These go in calls of their
  // own, so that a name the org does not know cannot fail the retrieve of a whole type.
  const askable = (ref) => /^[A-Za-z]+:.+/.test(ref) && inScopeNow(ref) && !outside(ref);
  const neverListed = mode === 'incremental' ? [...before].filter(([ref, p]) => p.state !== 'deleted' && !wasListed(p) && !listedRefs.has(ref) && askable(ref)).map(([ref]) => memberOf(ref)) : [];
  const marked = [...dirty].filter((ref) => ref !== '*' && askable(ref)).map(memberOf).filter((m) => m && !listedRefs.has(m));
  const stillToGet = uniq([...named, ...neverListed, ...marked].filter(Boolean)).filter((m) => !refetch.has(m) && !(mode === 'full' && refetch.has(parseRef(m).type) && !standardRefs.includes(m)));
  for (let i = 0; i < stillToGet.length; i += CHUNK) {
    const part = stillToGet.slice(i, i + CHUNK);
    if (mode === 'incremental') for (const m of part) removeComponent(source, before.get(m), m);
    for (const m of part) refetch.add(m);
    const r = retrieveInto(root, cfg, o, mirror, part, api);
    if (!r.ok) { quota = quota || r.kind === 'quota'; for (const m of part) failedRefs.set(m, { status: r.kind === 'denied' ? 'denied' : 'failed', reason: `Retrieve of ${m} failed: ${r.message}` }); }
  }
  // What a list held before and no longer holds is taken out of the mirror: either the org no longer has it, or the
  // list is not complete, and then an older generation must not fill the hole of a newer one.
  if (mode === 'incremental') for (const [ref, p] of before) { const t = parseRef(ref).type; if (listing.get(t) && p.state === 'present' && wasListed(p) && !listedRefs.has(ref) && !CHILD_OF[t] && !refetch.has(ref)) removeComponent(source, p, ref); }

  // ---- C + D: read the mirror, attribute flow bodies, build the graph
  const comps = parseSource(root, cfg, source);
  const flows = new Map();
  const flowRows = [];
  const versionDir = path.join(dir, 'flow-versions');
  if (identityStart.ok) for (const [name, v] of identityStart.flows) {
    const c = comps.get(`Flow:${name}`);
    const file = c?.files.find((f) => f.endsWith('.flow-meta.xml'));
    const text = file ? readText(path.join(source, file)) : null;
    const fileStatus = text ? /<status>(\w+)<\/status>/.exec(text)?.[1] || null : null;
    const same = v.active_version_id && v.active_version_id === v.latest_version_id;
    // which version the retrieved file is: "Active" can only be the active one; otherwise it is the latest when the status agrees
    const fileIs = !text ? null : same ? 'both' : fileStatus === 'Active' && v.active_version_id ? 'active' : fileStatus && fileStatus === v.latest_status ? 'latest' : null;
    const body = { active: null, latest: null };
    const row = { ...v, active_body: v.active_version_id ? 'unknown' : 'none', latest_body: v.latest_version_id ? 'unknown' : 'none', active_digest: null, latest_digest: null, note: null };
    const fromFile = () => ({ tree: parseXml(text), file: 'retrieved' });
    const fromOrg = (versionId, number) => {
      if (!set.flow_bodies) return null;
      const m = readFlowBody(root, cfg, o, versionId);
      if (!m) return null;
      // the name comes from the org: only letters, digits and underscores go into a file name
      const f = path.join(versionDir, `${String(name).replace(/[^A-Za-z0-9_]/g, '_')}@${String(number ?? id15(versionId)).replace(/[^A-Za-z0-9]/g, '')}.json`);
      writeJson(f, m);
      return { tree: flowTreeFromMetadata(m), file: rel(root, f), digest: sha256(JSON.stringify(m)) };
    };
    if (fileIs === 'both' || fileIs === 'active') { body.active = fromFile(); row.active_body = 'retrieved'; row.active_digest = c.sha256; }
    else if (v.active_version_id && c) { const b = fromOrg(v.active_version_id, v.active_version_number); if (b) { body.active = b; row.active_body = 'from the org, as data'; row.active_digest = b.digest; } }
    if (fileIs === 'both') { row.latest_body = 'retrieved'; row.latest_digest = c.sha256; }
    else if (fileIs === 'latest') { body.latest = fromFile(); row.latest_body = 'retrieved'; row.latest_digest = c.sha256; }
    else if (v.latest_version_id && !same && c) { const b = fromOrg(v.latest_version_id, v.latest_version_number); if (b) { body.latest = b; row.latest_body = 'from the org, as data'; row.latest_digest = b.digest; } }
    if (text && !fileIs) row.note = `The retrieved file has the status ${fileStatus || 'none'}; it could not be matched to the active or to the latest version, so it is used for neither.`;
    flowRows.push(row);
    if (c) flows.set(name, { identity: row, active: body.active, latest: body.latest });
  }

  // ---- inventory per type, and what happened to the components of the generation before
  const scanned = scanSource(root, source);
  const present = new Map([...scanned].filter(([ref]) => !outside(ref)));
  const byType = (m) => { const out = {}; for (const ref of m.keys()) { const t = parseRef(ref).type; out[t] = (out[t] || 0) + 1; } return out; };
  const retrievedBy = byType(present);
  const restricted = [];
  const compRows = [];
  for (const [ref, c] of present) {
    const it = listedRefs.get(ref);
    const leaf = c.name.split('.').pop();
    const ns = it?.namespace || /^([A-Za-z][A-Za-z0-9]{0,14})__[A-Za-z]/.exec(leaf.replace(/__(c|mdt|e|b|x)$/i, ''))?.[1] || '';
    const fv = c.type === 'Flow' ? flows.get(c.name)?.identity : null;
    compRows.push({ ref, type: c.type, namespace: ns, full_name: c.name, org_component_id: it?.id || null, version_id: fv?.active_version_id || null, digest: c.sha256, active: c.type === 'Flow' ? (fv ? (fv.active_version_id ? 'active' : 'inactive') : 'unknown') : null, state: 'present', modified_at: it?.modified || null, detail: { files: c.files, listed: Boolean(it) } });
  }
  /**
   * What the org's answers allow to be said about one component that was not handed out.
   * "ok" means: the list that covers it came back whole and no retrieve failed. Only then is "not in the list" a fact.
   * A type that has no list of its own (it came with another type) is never ok.
   */
  const judge = (ref, type) => {
    const l = listing.get(type);
    const f = failedRefs.get(ref) || failedRefs.get(memberOf(ref) || '') || fetchNotes.get(type) || fetchNotes.get(CHILD_OF[type]);
    // a list that is whole covers its type; a list in folders covers every folder that was read
    const covered = Boolean(l) && (l.status === 'complete' || (l.status === 'partial' && Boolean(FOLDER_TYPES[type]) && !(l.gaps || []).some((g) => g.folder === folderOfRef(ref))));
    return { listed: l, fetch: f, ok: covered && !f };
  };
  const changes = { added: [], changed: [], deleted: [], renamed: [], restricted: [], unknown: [], relinked: [], flows: [], out_of_scope: [] };
  const byOrgId = new Map([...listedRefs].filter(([, it]) => it.id).map(([ref, it]) => [`${it.type}|${id15(it.id)}`, ref]));
  for (const [ref, p] of before) {
    if (present.has(ref) || outside(ref)) continue;
    // the configuration no longer asks for it. That is not a deletion, and nothing is kept about it.
    if (!inScopeNow(ref)) { if (p.state === 'present') changes.out_of_scope.push(ref); continue; }
    const stillListed = listedRefs.has(ref);
    if (p.state === 'deleted' && !stillListed) { compRows.push({ ...p, detail: p.detail }); continue; } // a tombstone stays a tombstone
    const st = judge(ref, p.type);
    const lastSeen = p.state === 'present' ? head.id : p.detail?.last_seen || null;
    if (st.ok && !stillListed && wasListed(p)) {
      // the list held it and a complete list no longer does. Same org id under another name: it was renamed, not deleted.
      const now2 = p.org_component_id ? byOrgId.get(`${p.type}|${id15(p.org_component_id)}`) : null;
      if (now2 && now2 !== ref) changes.renamed.push({ from: ref, to: now2, semantic: S.REINDEX_BOTH });
      else changes.deleted.push({ ref, semantic: S.TOMBSTONE });
      compRows.push({ ref, type: p.type, namespace: p.namespace, full_name: p.full_name, org_component_id: p.org_component_id, version_id: null, digest: null, active: null, state: 'deleted', modified_at: p.modified_at, detail: { last_seen: lastSeen, listed: true, renamed_to: now2 && now2 !== ref ? now2 : undefined } });
      continue;
    }
    // not handed out, and no list that held it says it is gone: it is not deleted
    const why = st.fetch?.reason
      || (st.ok && !stillListed ? `The org's list of ${p.type} never held this component, so the list cannot say that it is gone. It was not in what the org handed out this time.` : null)
      || (stillListed ? null : st.listed?.reason) || (st.listed?.gaps || []).find((g) => g.folder === folderOfRef(ref))?.reason
      || (stillListed ? 'the org lists it and did not hand it out' : st.listed ? 'the listing of its type was not complete' : `the org was not asked for a list of ${p.type}, so nothing says whether it is gone`);
    const denied = st.fetch?.status === 'denied' || (!stillListed && st.listed?.status === 'denied') || (st.listed?.gaps || []).some((g) => g.folder === folderOfRef(ref) && g.kind === 'denied');
    (denied ? changes.restricted : changes.unknown).push({ ref, semantic: denied ? S.RESTRICTED_NOT_DELETED : S.UNKNOWN, reason: why });
    restricted.push({ ref, reason: why });
    compRows.push({ ref, type: p.type, namespace: p.namespace, full_name: p.full_name, org_component_id: p.org_component_id, version_id: null, digest: null, active: null, state: denied ? 'restricted' : 'unknown', modified_at: p.modified_at, detail: { reason: why, last_seen: lastSeen, listed: stillListed || wasListed(p) } });
  }
  // listed now, and not handed out: restricted too (a first snapshot has no "before" to compare with)
  const rowOf = new Set(compRows.map((r) => r.ref));
  for (const [ref, it] of listedRefs) {
    if (present.has(ref) || rowOf.has(ref) || outside(ref)) continue;
    const st = judge(ref, it.type);
    const why = st.fetch?.reason || 'the org lists it and the retrieve did not return it';
    restricted.push({ ref, reason: why });
    compRows.push({ ref, type: it.type, namespace: it.namespace, full_name: it.name, org_component_id: it.id, version_id: null, digest: null, active: null, state: st.fetch?.status === 'denied' ? 'restricted' : 'unknown', modified_at: it.modified, detail: { reason: why, listed: true } });
    rowOf.add(ref);
  }
  // named in the configuration, in no list, and not handed out
  for (const m of named) {
    if (present.has(m) || rowOf.has(m) || outside(m)) continue;
    const { type, name } = parseRef(m);
    const f = failedRefs.get(m) || fetchNotes.get(type);
    const why = f?.reason || 'it is named in brain.types and the org did not hand it out';
    restricted.push({ ref: m, reason: why });
    compRows.push({ ref: m, type, namespace: '', full_name: name, org_component_id: null, version_id: null, digest: null, active: null, state: f?.status === 'denied' ? 'restricted' : 'unknown', modified_at: null, detail: { reason: why, listed: false } });
    rowOf.add(m);
  }
  for (const [ref, c] of present) { const p = before.get(ref); if (!p || p.state !== 'present') changes.added.push(ref); else if (p.digest !== c.sha256) changes.changed.push(ref); }
  const beforeFlows = sameOrg ? new Map(snapDb(root).all('SELECT * FROM flow_versions WHERE snapshot_id = ?', head.id).map((r) => [r.api_name, r])) : new Map();
  for (const row of flowRows) {
    const p = beforeFlows.get(row.api_name);
    if (p && (p.active_version_id || null) !== (row.active_version_id || null)) changes.flows.push({ flow: row.api_name, from: p.active_version_number, from_id: p.active_version_id, to: row.active_version_number, to_id: row.active_version_id, semantic: p.active_version_number !== null && p.active_version_id ? revokeLabel(p.active_version_number) : S.REVOKE, body_known: !row.active_version_id || row.active_body !== 'unknown' });
  }

  const invRows = [];
  const allTypes = uniq([...listTypes, ...Object.keys(retrievedBy), ...compRows.map((r) => r.type)]).sort();
  for (const type of allTypes) {
    const l = listing.get(type);
    const f = fetchNotes.get(type) || fetchNotes.get(CHILD_OF[type]);
    const notCome = [...failedRefs].filter(([ref]) => parseRef(ref).type === type);
    const lost = compRows.filter((r) => r.type === type && (r.state === 'restricted' || r.state === 'unknown'));
    // a type the org was not asked to list came with another type: nothing says whether some of it is missing
    // a retrieve that failed for some of the type, while others of it are in the mirror, leaves the type in part
    let st = !l ? 'partial' : f && l.status === 'complete' ? ((retrievedBy[type] || 0) > 0 ? 'partial' : f.status) : l.status;
    if (st === 'complete' && (notCome.length || lost.length)) st = 'partial';
    const ns = {};
    for (const it of l?.items || []) ns[it.namespace || '(none)'] = (ns[it.namespace || '(none)'] || 0) + 1;
    invRows.push({
      type, status: st, planned: planned[type] ?? (l ? l.items.length : null), visible: l && !['denied', 'failed', 'not_supported'].includes(l.status) ? l.items.length : null,
      retrieved: retrievedBy[type] || 0, parsed: 0,
      denied: lost.filter((r) => r.state === 'restricted').length + (l?.gaps || []).filter((g) => g.kind === 'denied').length + (st === 'denied' && !lost.length ? 1 : 0),
      failed: (l?.gaps || []).filter((g) => g.kind === 'failed').length + (st === 'failed' ? 1 : 0),
      not_supported: st === 'not_supported' ? 1 : 0, unknown: lost.filter((r) => r.state === 'unknown').length,
      namespaces: ns, api_version: api,
      reason: f?.reason || l?.reason || notCome[0]?.[1].reason || (!l ? `The org was not asked for a list of ${type}: its components came with another type. Whether some are missing is not known.` : lost.length ? `${lost.length} component(s) of this type were not handed out.` : null),
      gaps: [...(l?.gaps || []), ...notCome.map(([ref, x]) => ({ member: ref, kind: x.status, reason: x.reason, semantic: x.status === 'denied' ? S.RESTRICTED : S.UNKNOWN }))],
      pagination: { calls: l?.calls || 0, complete: l ? l.status === 'complete' : null, folders: l?.folders?.length },
    });
  }
  if (identityStart.ok && identityStart.partial) { const r = invRows.find((x) => x.type === 'Flow'); if (r) { r.status = r.status === 'complete' ? 'partial' : r.status; r.gaps = [...r.gaps, { kind: 'truncated', reason: 'The answer about flow versions was cut short by the org. Some flows have no version identity in this snapshot.', semantic: S.PARTIAL }]; r.reason = r.reason || 'The answer about flow versions was cut short.'; } }
  if (!identityStart.ok) { const r = invRows.find((x) => x.type === 'Flow'); if (r) { r.gaps = [...r.gaps, { kind: identityStart.off ? 'not_scanned' : 'failed', reason: `Which flow version is active is not known: ${identityStart.reason}`, semantic: identityStart.off ? S.NOT_SCANNED : S.UNKNOWN }]; if (r.status === 'complete') r.status = 'partial'; r.reason = r.reason || `Flow versions are not known: ${identityStart.reason}`; } }

  const graphFile = path.join(dir, 'graph.db');
  const liveInv = invRows.map((r) => ({ type: r.type, status: r.status, visible: r.visible, reason: r.reason, semantic: invRow({ ...r, namespaces: '{}', gaps: '[]', pagination: '{}' }).semantic }));
  const graph = buildGraph(root, cfg, orgName, { sourceDir: source, comps, file: graphFile, live: { flows, restricted, hidden: outside, inventory: liveInv, snapshot: { id, seq } } });
  if (graph.skipped) fail(graph.skipped, 'NODE_TOO_OLD');
  for (const r of invRows) { r.parsed = graph.parsed?.[r.type] || 0; if (graph.not_read?.[r.type]) { r.failed += graph.not_read[r.type]; r.reason = [r.reason, `${graph.not_read[r.type]} file(s) could not be read.`].filter(Boolean).join(' '); if (r.status === 'complete') r.status = 'partial'; } }
  // a reference that pointed at nothing before and points at a component now
  if (sameOrg && head.graph_file && exists(path.join(root, head.graph_file))) changes.relinked = relinked(path.join(root, head.graph_file), graphFile);

  // ---- E: did the org move while it was read?
  const identityEnd = identityStart.ok ? readFlowIdentity(root, cfg, o, { markerOnly: true }) : identityStart;
  const raced = Boolean(identityStart.ok && (!identityEnd.ok || identityEnd.marker !== identityStart.marker));
  const endedAt = nowIso();
  const treeDigest = sha256(JSON.stringify(compRows.filter((r) => r.state === 'present').map((r) => [r.ref, r.digest]).sort()));
  const manifest = sha256(JSON.stringify([...listedRefs].map(([ref, it]) => [ref, it.id, it.modified]).sort()));
  const coverage = Object.fromEntries(invRows.map((r) => [r.type, r.status]));
  const counts = { components: compRows.filter((r) => r.state === 'present').length, restricted: compRows.filter((r) => r.state === 'restricted').length, unknown: compRows.filter((r) => r.state === 'unknown').length, deleted: compRows.filter((r) => r.state === 'deleted').length, nodes: graph.nodes, edges: graph.edges, unknowns: graph.unknowns, refetched: refetch.size };
  s.tx(() => {
    s.run('UPDATE snapshots SET mode = ?, ended_at = ?, start_marker = ?, end_marker = ?, tree_digest = ?, manifest_digest = ?, graph_file = ?, coverage = ?, counts = ?, namespaces = ?, reason = ? WHERE id = ?',
      mode, endedAt, identityStart.marker || null, identityEnd.marker || null, treeDigest, manifest, rel(root, graphFile), JSON.stringify(coverage), JSON.stringify(counts), JSON.stringify(namespaces), modeReason, id);
    const ci = 'INSERT INTO snapshot_components (snapshot_id, ref, type, namespace, full_name, org_component_id, version_id, digest, active, state, modified_at, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    for (const r of compRows) s.run(ci, id, r.ref, r.type, r.namespace || null, r.full_name, r.org_component_id || null, r.version_id || null, r.digest || null, r.active || null, r.state, r.modified_at || null, JSON.stringify(r.detail || {}));
    for (const r of invRows) s.run('INSERT INTO snapshot_inventory (snapshot_id, type, status, planned, visible, retrieved, parsed, denied, failed, not_supported, unknown, namespaces, api_version, reason, gaps, pagination) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, r.type, r.status, r.planned ?? null, r.visible ?? null, r.retrieved, r.parsed, r.denied, r.failed, r.not_supported, r.unknown, JSON.stringify(r.namespaces), r.api_version || null, r.reason || null, JSON.stringify(r.gaps), JSON.stringify(r.pagination));
    for (const r of flowRows) s.run('INSERT INTO flow_versions (snapshot_id, api_name, namespace, active_version_id, active_version_number, active_status, active_modified_at, active_body, active_digest, latest_version_id, latest_version_number, latest_status, latest_modified_at, latest_body, latest_digest, checked_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, r.api_name, r.namespace, r.active_version_id, r.active_version_number, r.active_status, r.active_modified_at, r.active_body, r.active_digest, r.latest_version_id, r.latest_version_number, r.latest_status, r.latest_modified_at, r.latest_body, r.latest_digest, endedAt, r.note);
  });
  // ---- which marks this read answers. A component was read again when it was asked for in this run; a component the
  // snapshot does not cover, or one the org did not hand out, is answered by nothing here.
  const stateOf = new Map(compRows.map((r) => [r.ref, r.state]));
  for (const ref of stateOf.keys()) spelling.set(ref.toLowerCase(), ref);
  const readAgain = (ref) => { const { type, name } = parseRef(ref); return mode === 'full' || refetch.has(ref) || ALWAYS_READ.includes(type) || (CHILD_OF[type] === 'CustomObject' && refetch.has(`CustomObject:${name.split('.')[0]}`)); };
  const answers = (asked) => {
    const ref = spell(asked);
    if (!/^[A-Za-z]+:.+/.test(ref) || outside(ref) || !inScopeNow(ref)) return false;
    const { type, name } = parseRef(ref);
    const state = stateOf.get(ref);
    // a flow is only answered when the org also said which of its versions is active
    if (state === 'present') return readAgain(ref) && (type !== 'Flow' || Boolean(identityStart.off) || (identityStart.ok && identityStart.flows.has(name)));
    // not handed out: the question stays open
    if (state && state !== 'deleted') return false;
    // a tombstone, or a name that was never seen: only a list that came back whole, with no failed retrieve, says "the org does not have it"
    return judge(ref, type).ok && !listedRefs.has(ref);
  };
  // Everything the configuration asks for, and the org offers, was read: a type is whole, or the org does not offer
  // it at all, or the only thing left out is what the configuration leaves out.
  const allRead = invRows.every((r) => r.status === 'complete' || r.status === 'not_supported' || (r.status === 'partial' && r.gaps.length > 0 && r.gaps.every((g) => ['out_of_scope', 'not_scanned'].includes(g.kind)) && !r.denied && !r.failed && !r.unknown));
  const checkpoint = {
    scope: scopeDigest,
    flows: identityStart.ok ? Object.fromEntries([...identityStart.flows].map(([k, v]) => [k, [v.active_version_id, v.latest_version_id]])) : null,
    listing: Object.fromEntries([...listing].map(([t, l]) => [t, { status: l.status, count: l.items.length, digest: sha256(JSON.stringify(l.items.map((i) => [i.name, i.id, i.modified]).sort())) }])),
    namespaces, api_version: api, parser_rev: PARSER_REV, started_at: startedAt, ended_at: endedAt,
  };
  return { snapshot: snapRow(s.get('SELECT * FROM snapshots WHERE id = ?', id)), raced, quota, changes, checkpoint, mode: { mode, reason: modeReason, semantic: modeSemantic }, restricted, answers, all_read: allRead };
}

/** Remove the files of one component from a mirror (before it is fetched again, or because the org no longer has it). */
function removeComponent(source, prev, ref) {
  const files = prev?.detail?.files || [];
  for (const f of files) fs.rmSync(path.join(source, f), { force: true });
  // an object is a folder: its fields and rules go with it and come back with the retrieve
  const { type, name } = parseRef(ref);
  if (type === 'CustomObject') fs.rmSync(path.join(source, 'objects', name), { recursive: true, force: true });
  if (type.endsWith('Bundle')) fs.rmSync(path.join(source, type === 'LightningComponentBundle' ? 'lwc' : 'aura', name), { recursive: true, force: true });
}
/** Remove every file of one type from a mirror: the org refused the type, so nothing older may stand in for it. */
function removeType(root, source, type) {
  for (const f of listFiles(source, { ignore: SOURCE_IGNORE })) { const ref = refFromPath(f); if (ref && (parseRef(ref).type === type || CHILD_OF[parseRef(ref).type] === type)) fs.rmSync(path.join(source, f), { force: true }); }
}

/** References that pointed at a component without a file in the older graph and point at one that exists in the newer graph. */
function relinked(olderFile, newerFile) {
  const { DatabaseSync } = loadSqlite();
  const a = new DatabaseSync(olderFile, { readOnly: true });
  const b = new DatabaseSync(newerFile, { readOnly: true });
  try {
    const dangling = a.prepare(`SELECT ref FROM nodes WHERE in_source = 0 AND flags NOT LIKE '%"standard"%' AND flags NOT LIKE '%"restricted"%'`).all().map((r) => r.ref);
    const out = [];
    const isThere = b.prepare('SELECT in_source FROM nodes WHERE ref = ?');
    const pointing = b.prepare('SELECT src, kind, confidence FROM edges WHERE dst = ? ORDER BY src LIMIT 50');
    for (const ref of dangling) if (isThere.get(ref)?.in_source === 1) out.push({ ref, semantic: S.RELINK, by: pointing.all(ref).map((e) => ({ ref: e.src, kind: e.kind, confidence: e.confidence })) });
    return out;
  } finally { a.close(); b.close(); }
}

/**
 * Check a staged generation before it may become the head: what the store says it holds must be what is on disk.
 * @returns {string[]} what is wrong; empty when the generation is sound
 */
export function verifyStaged(root, orgName, staged) {
  const snap = getSnapshot(root, staged.snapshot.id);
  const problems = [];
  if (!snap) return ['the snapshot is not in the store'];
  if (!snap.ended_at || snap.ended_at < snap.started_at) problems.push('the read has no end time, or it ends before it starts');
  const source = mirrorSource(root, orgName, snap.id);
  const rows = snapDb(root).all("SELECT ref, digest, detail FROM snapshot_components WHERE snapshot_id = ? AND state = 'present'", snap.id);
  for (const r of rows) {
    const files = JSON.parse(r.detail || '{}').files || [];
    if (!r.digest) problems.push(`${r.ref} has no digest`);
    else if (!files.length || !files.every((f) => exists(path.join(source, f)))) problems.push(`the files of ${r.ref} are not in the mirror`);
    if (problems.length >= 8) break;
  }
  const counted = Number(snapDb(root).get('SELECT COALESCE(SUM(retrieved), 0) AS n FROM snapshot_inventory WHERE snapshot_id = ?', snap.id).n);
  if (counted !== rows.length) problems.push(`the inventory counts ${counted} retrieved component(s), the component list holds ${rows.length}`);
  const file = snap.graph_file ? path.join(root, snap.graph_file) : null;
  if (!file || !exists(file)) problems.push('the graph of this generation is missing');
  else {
    const { DatabaseSync } = loadSqlite();
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const meta = db.prepare("SELECT value FROM meta WHERE key = 'snapshot'").get();
      if (JSON.parse(meta?.value || 'null')?.id !== snap.id) problems.push('the graph file belongs to another generation');
      const nodes = db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE in_source = 1').get().n;
      if (rows.length && !nodes) problems.push('the graph holds no component although the mirror does');
    } catch (e) { problems.push(`the graph of this generation cannot be read: ${e.message}`); } finally { try { db?.close(); } catch { /* not opened */ } }
  }
  return problems;
}

/**
 * Publish a staged generation: the new head and its checkpoint in one commit.
 * Refused, with nothing changed, when a newer generation is already the head, when another writer published in the
 * meantime, when the lease is no longer held, or when the org name now means another org.
 * @returns {{status: 'published'|'discarded', semantic?: string, reason?: string, snapshot: object, revoked?: object[]}}
 */
export function publishSnapshot(root, cfg, orgName, staged, { lease } = {}) {
  const s = snapDb(root);
  const snap = staged.snapshot;
  const discard = (semantic, reason) => {
    // Only a build that is still staged is thrown away. One that was published before (the same build handed in a
    // second time) keeps its row and its files: they are the current snapshot.
    const was = s.tx(() => {
      const cur = s.get('SELECT status FROM snapshots WHERE id = ?', snap.id)?.status;
      if (cur === 'staged') s.run("UPDATE snapshots SET status = 'discarded', reason = ? WHERE id = ? AND status = 'staged'", reason.slice(0, 400), snap.id);
      return cur;
    });
    if (was === 'staged') fs.rmSync(snapshotDir(root, orgName, snap.id), { recursive: true, force: true });
    return { status: 'discarded', semantic, reason, snapshot: view(root, getSnapshot(root, snap.id)), head: currentSnapshot(root, orgName) };
  };
  const at = nowIso();
  let refused = null;
  let revoked = [];
  const expired = [];
  // a generation that is not what the store says it is never becomes the head
  const staleStatus = s.get('SELECT status FROM snapshots WHERE id = ?', snap.id)?.status;
  const problems = staleStatus === 'staged' ? verifyStaged(root, orgName, staged) : [];
  if (problems.length) {
    s.tx(() => s.run("UPDATE snapshots SET status = 'failed', reason = ? WHERE id = ? AND status = 'staged'", `not published: ${problems.join('; ')}`.slice(0, 400), snap.id));
    fs.rmSync(snapshotDir(root, orgName, snap.id), { recursive: true, force: true });
    return { status: 'failed', reason: 'The new snapshot did not pass its own checks, so it was not published. The snapshot before stays current.', problems, snapshot: view(root, getSnapshot(root, snap.id)), head: currentSnapshot(root, orgName) };
  }
  s.tx(() => {
    if (lease) assertCurrent(root, lease, `the snapshot of "${orgName}"`);
    const cur = s.get('SELECT status FROM snapshots WHERE id = ?', snap.id);
    if (cur?.status !== 'staged') { refused = [S.KEEP_NEWER, `This build was already ${cur?.status || 'removed'}.`]; return; }
    const head = s.get('SELECT * FROM snapshot_heads WHERE org_name = ?', orgName);
    if (head && Number(head.seq) >= snap.seq) { refused = [S.KEEP_NEWER, `A newer snapshot (number ${head.seq}) is already current. This build (number ${snap.seq}) started earlier and is not published over it.`]; return; }
    if ((head?.snapshot_id || null) !== (snap.parent || null)) { refused = [S.KEEP_NEWER, 'Another build was published while this one was running. This build compared itself with an older snapshot, so it is not published.']; return; }
    if (!epochCurrent(root, orgName, snap.auth_epoch)) { refused = [S.HOLD_IDENTITY, `"${orgName}" answers as another org or another user than when this build started. It is not published.`]; return; }
    s.run("UPDATE snapshots SET status = 'published', published_at = ?, verified_at = ended_at WHERE id = ?", at, snap.id);
    if (head) s.run("UPDATE snapshots SET status = 'superseded' WHERE id = ? AND status = 'published'", head.snapshot_id);
    s.run('INSERT INTO snapshot_heads (org_name, snapshot_id, seq, published_at, checkpoint) VALUES (?, ?, ?, ?, ?) ON CONFLICT (org_name) DO UPDATE SET snapshot_id = excluded.snapshot_id, seq = excluded.seq, published_at = excluded.published_at, checkpoint = excluded.checkpoint',
      orgName, snap.id, snap.seq, at, JSON.stringify(staged.checkpoint || {}));
    // A mark from before this read began is cleared only when the read answers it: the component was read again, or
    // a list that came back whole shows the org does not have it. A component the org did not hand out keeps its
    // mark, and so does one the snapshot does not cover. A deployment that was accepted keeps its mark until the
    // job ends. What was marked because it depends on a changed component is cleared together with that component.
    const answers = typeof staged.answers === 'function' ? staged.answers : () => false;
    const open = s.all("SELECT m.ref, m.event_id, m.track, m.depth, e.kind FROM dirty_marks m LEFT JOIN change_events e ON e.id = m.event_id WHERE m.org_name = ? AND m.track = 'live' AND m.cleared_at IS NULL AND m.since <= ?", orgName, snap.started_at);
    const clear = (m) => s.run('UPDATE dirty_marks SET cleared_at = ?, cleared_by = ? WHERE org_name = ? AND ref = ? AND track = ? AND event_id = ?', at, snap.id, orgName, m.ref, m.track, m.event_id);
    const kept = new Set();
    for (const m of open.filter((x) => Number(x.depth) === 0)) {
      if (m.kind !== 'deploy_accepted' && (m.ref === '*' ? staged.all_read === true : answers(m.ref))) clear(m);
      else kept.add(m.event_id);
    }
    for (const m of open.filter((x) => Number(x.depth) > 0)) if (!kept.has(m.event_id)) clear(m);
    s.run("UPDATE change_events SET status = 'applied', applied_by = ? WHERE org_name = ? AND status = 'new' AND clock <= ? AND kind != 'local_save' AND NOT EXISTS (SELECT 1 FROM dirty_marks d WHERE d.org_name = change_events.org_name AND d.event_id = change_events.id AND d.cleared_at IS NULL)", snap.id, orgName, snap.started_at);
    const line = (ref, kind, detail) => s.run("INSERT INTO timeline (org_name, track, at, ref, kind, snapshot_id, detail) VALUES (?, 'structural', ?, ?, ?, ?, ?)", orgName, snap.ended_at, ref, kind, snap.id, JSON.stringify(detail || {}));
    line(null, 'snapshot_published', { seq: snap.seq, mode: snap.mode, window: { from: snap.started_at, to: snap.ended_at } });
    const c = staged.changes || {};
    for (const ref of c.added || []) line(ref, 'added', {});
    for (const ref of c.changed || []) line(ref, 'changed', {});
    for (const x of c.deleted || []) line(x.ref, 'deleted', { semantic: x.semantic });
    for (const x of c.renamed || []) { line(x.from, 'renamed', { to: x.to, semantic: x.semantic }); line(x.to, 'renamed', { from: x.from, semantic: x.semantic }); }
    for (const x of [...(c.restricted || []), ...(c.unknown || [])]) line(x.ref, 'not_handed_out', { semantic: x.semantic, reason: x.reason });
    for (const ref of c.out_of_scope || []) line(ref, 'out_of_scope', { reason: 'The configuration no longer asks for it. It was not deleted in the org.' });
    for (const x of c.relinked || []) line(x.ref, 'relinked', { semantic: x.semantic, by: x.by.map((b) => b.ref) });
    // another version of a flow is active now: every conclusion that rested on the flow is withdrawn in the same commit
    for (const f of c.flows || []) {
      line(`Flow:${f.flow}`, 'active_version_changed', { from: f.from, to: f.to, semantic: f.semantic });
      const r = invalidate(root, { kind: 'component', id: `Flow:${f.flow}`, reason: `The active version of ${f.flow} changed from ${f.from ?? 'none'} to ${f.to ?? 'none'} (seen by snapshot ${snap.seq}).`, complete: Boolean(f.body_known), area: f.flow });
      revoked = revoked.concat(r.revoked.map((x) => ({ ticket: x.ticket, claim: x.id, flow: f.flow, semantic: f.semantic })));
    }
    // retention: the head, its parent and the newest ones stay; older generations keep their row and lose their files
    const keep = snapshotSettings(cfg).keep;
    const old = s.all("SELECT id FROM snapshots WHERE org_name = ? AND status = 'superseded' ORDER BY seq DESC", orgName).map((r) => r.id).slice(Math.max(1, keep - 1));
    for (const id of old) {
      s.run("UPDATE snapshots SET status = 'expired', graph_file = NULL WHERE id = ?", id);
      // what it held in detail goes with its files; tombstones are carried by every later generation, so nothing is forgotten
      for (const table of ['snapshot_components', 'snapshot_inventory', 'flow_versions']) s.run(`DELETE FROM ${table} WHERE snapshot_id = ?`, id);
      expired.push(id);
    }
  });
  if (refused) return discard(refused[0], refused[1]);
  for (const id of expired) fs.rmSync(snapshotDir(root, orgName, id), { recursive: true, force: true });
  return { status: 'published', snapshot: currentSnapshot(root, orgName), changes: staged.changes, revoked, mode: staged.mode, expired };
}

/**
 * Read the org into a new snapshot and publish it.
 * The answer always says how it ended:
 *   published   the new snapshot is current
 *   failed      the new snapshot did not pass its own checks (see problems); the old snapshot stays current
 *   hold        nothing was read: the org name means another org now, production is not connected, or the org did not answer
 *   busy        another refresh of this org is running
 *   unstable    the org kept changing while it was read; the old snapshot stays current
 *   discarded   a newer snapshot was published first
 * @param {{full?: boolean, holder?: string}} opts
 */
export function refreshSnapshot(root, cfg, orgName, { full = false, holder } = {}) {
  getOrg(cfg, orgName);
  const s = snapDb(root);
  const hold = (e, semantic) => {
    const out = { status: 'hold', semantic, code: e.code, reason: e.message, head: currentSnapshot(root, orgName), next: e.code === 'ORG_CHANGED' ? `A human confirms the change: orgtomo human org-changed ${orgName}` : undefined };
    s.tx(() => s.run("INSERT INTO scans (org_name, kind, at, ok, error, code) VALUES (?, 'refresh', ?, 0, ?, ?)", orgName, nowIso(), e.message.slice(0, 300), e.code));
    return out;
  };
  // the org itself is asked, now: a snapshot is never taken on the strength of an older answer
  try { O.verifyOrg(root, cfg, orgName); } catch (e) {
    if (!(e instanceof OrgtomoError)) throw e;
    return hold(e, e.code === 'ORG_CHANGED' ? S.HOLD_IDENTITY : S.STALE);
  }
  let lease;
  try { lease = acquire(root, `snapshot:${orgName}`, { holder: holder || `pid-${process.pid}`, ttlMs: 45 * 60_000, meta: { org: orgName } }); } catch (e) {
    if (e instanceof OrgtomoError && e.code === 'LEASE_HELD') return { status: 'busy', reason: e.message, head: currentSnapshot(root, orgName) };
    throw e;
  }
  try {
    reconcileStaged(root, orgName);
    const tries = snapshotSettings(cfg).race_retries + 1;
    let last = null;
    for (let attempt = 1; attempt <= tries; attempt++) {
      let staged;
      try { staged = stageSnapshot(root, cfg, orgName, { full }); } catch (e) {
        if (e instanceof OrgtomoError && ['ORG_CHANGED', 'PRODUCTION', 'PRODUCTION_DISCONNECTED', 'ORG_UNREACHABLE'].includes(e.code)) { reconcileStaged(root, orgName); return hold(e, e.code === 'ORG_CHANGED' ? S.HOLD_IDENTITY : S.STALE); }
        throw e;
      }
      last = staged;
      if (staged.raced && attempt < tries) { s.tx(() => s.run("UPDATE snapshots SET status = 'discarded', reason = 'the org changed while it was being read; read again' WHERE id = ?", staged.snapshot.id)); fs.rmSync(snapshotDir(root, orgName, staged.snapshot.id), { recursive: true, force: true }); continue; }
      if (staged.raced) break;
      if (fault('snapshot:before-publish')) throw new Error('simulated stop just before the snapshot is published');
      if (fault('snapshot:broken-build')) fs.rmSync(path.join(root, staged.snapshot.graph_file), { force: true }); // a build that lost a file on the way
      const out = publishSnapshot(root, cfg, orgName, staged, { lease });
      // a look only counts as a look when what it found was kept: a build that was not published checked nothing
      const kept = out.status === 'published';
      s.tx(() => s.run("INSERT INTO scans (org_name, kind, at, ok, found, covers, error, code, next_after) VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?, ?)", orgName, nowIso(), kept ? 1 : 0,
        kept ? (staged.changes.added.length + staged.changes.changed.length + staged.changes.deleted.length) : null, kept ? JSON.stringify(Object.keys(staged.snapshot.coverage || {})) : '[]',
        staged.quota ? 'The org refused some calls: the request limit is used up.' : kept ? null : String(out.reason || 'the snapshot was not published').slice(0, 300),
        staged.quota ? 'REQUEST_LIMIT_EXCEEDED' : kept ? null : 'NOT_PUBLISHED', staged.quota ? backoff(root, cfg, orgName) : null));
      return out;
    }
    // the org did not hold still: nothing is published, the old head stays, and the answer says so
    s.tx(() => s.run("UPDATE snapshots SET status = 'unstable', reason = ? WHERE id = ?", `Flow versions changed while the org was being read, ${tries} time(s) in a row.`, last.snapshot.id));
    fs.rmSync(snapshotDir(root, orgName, last.snapshot.id), { recursive: true, force: true });
    return { status: 'unstable', semantic: 'UNSTABLE', reason: `The org changed while it was being read, ${tries} time(s) in a row. The previous snapshot stays current. Try again when the org is quiet.`, head: currentSnapshot(root, orgName) };
  } finally { release(root, lease); }
}

/** When the org may be asked again after it refused for quota: longer after each failure in a row, up to four hours. */
function backoff(root, cfg, orgName) {
  const base = snapshotSettings(cfg).backoff_minutes;
  const recent = snapDb(root).all('SELECT ok FROM scans WHERE org_name = ? ORDER BY id DESC LIMIT 6', orgName);
  let failures = 0;
  for (const r of recent) { if (r.ok === 1) break; failures += 1; }
  return new Date(now().getTime() + Math.min(base * 2 ** failures, 240) * 60_000).toISOString();
}
const lastScan = (root, orgName) => { const r = snapshotsAvailable(root) ? snapDb(root).get('SELECT * FROM scans WHERE org_name = ? ORDER BY id DESC LIMIT 1', orgName) : null; return r ? { at: r.at, kind: r.kind, ok: r.ok === 1, found: r.found ?? undefined, error: r.error || undefined, code: r.code || undefined, next_after: r.next_after || undefined } : null; };

/**
 * Compare the local source tree with the local map: which files were saved since the map was built?
 * Each one goes into the inbox as a local_save event (once per saved content) and is marked on the local track.
 * A mark is cleared when the local map was built again from the saved file. Nothing here asks the org, and nothing
 * here touches what the org said.
 * @returns {{changed: string[], cleared: string[]}}
 */
export function scanLocal(root, cfg, orgName) {
  getOrg(cfg, orgName);
  const index = readJson(path.join(layout(root).orgVault(orgName), '_index.json'), null);
  if (!index) return { changed: [], cleared: [], note: `No local map of "${orgName}" to compare with.` };
  const dir = path.join(root, index.source);
  const here = exists(dir) ? scanSource(root, dir) : new Map();
  const changed = [];
  for (const [ref, c] of Object.entries(index.components)) { const now2 = here.get(ref); if (!now2 || now2.sha256 !== c.sha256) changed.push([ref, now2?.sha256 || 'gone']); }
  for (const [ref, c] of here) if (!index.components[ref]) changed.push([ref, c.sha256]);
  for (const [ref, digest] of changed) recordChange(root, cfg, orgName, { id: `local-${sha256(`${orgName}|${ref}|${digest}`).slice(0, 20)}`, kind: 'local_save', refs: [ref], source: 'local scan' });
  // the local map was built again from the saved file: that mark is answered
  const still = new Set(changed.map(([ref]) => ref));
  const s = snapDb(root);
  const cleared = [];
  s.tx(() => {
    for (const m of s.all("SELECT ref, event_id FROM dirty_marks WHERE org_name = ? AND track = 'local' AND cleared_at IS NULL", orgName)) {
      if (still.has(m.ref)) continue;
      s.run("UPDATE dirty_marks SET cleared_at = ?, cleared_by = 'the local map was built again' WHERE org_name = ? AND ref = ? AND track = 'local' AND event_id = ?", nowIso(), orgName, m.ref, m.event_id);
      cleared.push(m.ref);
    }
  });
  return { changed: changed.map(([ref]) => ref).sort(), cleared: uniq(cleared).sort() };
}

/**
 * A cheap look at the org between snapshots: did a flow get another active version, did a listing change?
 * What differs is written to the inbox (and marked dirty at once). A look that fails marks nothing, clears nothing and
 * moves no "verified" time: it only records that it failed, and when the org may be asked again.
 * @returns {{ok: boolean, changed?: string[], semantic?: string, reason?: string, next_after?: string}}
 */
export function pollChanges(root, cfg, orgName) {
  const o = getOrg(cfg, orgName);
  const s = snapDb(root);
  // the local side first: it needs no org, and it must not wait for one
  const local = scanLocal(root, cfg, orgName);
  const head = headRow(root, orgName);
  if (!head) return { ok: false, local_saves: local.changed, reason: `No snapshot of "${orgName}" to compare with. Take one: orgtomo snapshot refresh ${orgName}` };
  const prev = lastScan(root, orgName);
  if (prev && !prev.ok && prev.next_after && prev.next_after > nowIso()) return { ok: false, skipped: true, semantic: S.STALE, reason: `The org refused the last look (${prev.code || 'error'}). It is not asked again before ${prev.next_after}.`, next_after: prev.next_after, verified_at: head.verified_at };
  const failed = (message, code, quota) => {
    const next = quota ? backoff(root, cfg, orgName) : null;
    s.tx(() => s.run("INSERT INTO scans (org_name, kind, at, ok, error, code, next_after) VALUES (?, 'poll', ?, 0, ?, ?, ?)", orgName, nowIso(), String(message).slice(0, 300), code, next));
    recordChange(root, cfg, orgName, { kind: 'poll', ok: false, source: 'poll', payload: { error: String(message).slice(0, 200), code } });
    return { ok: false, semantic: S.STALE, reason: `The look at the org failed (${message}). Nothing counts as checked; the facts are as old as the last snapshot.`, next_after: next || undefined, verified_at: head.verified_at };
  };
  let identity = null;
  try {
    if (snapshotSettings(cfg).discovery) {
      identity = readFlowIdentity(root, cfg, o, { markerOnly: true });
      if (!identity.ok) return failed(identity.reason, identity.kind === 'quota' ? 'REQUEST_LIMIT_EXCEEDED' : 'SF_ERROR', identity.kind === 'quota');
    }
  } catch (e) { if (e instanceof OrgtomoError) return { ok: false, semantic: e.code === 'ORG_CHANGED' ? S.HOLD_IDENTITY : S.STALE, reason: e.message, code: e.code, verified_at: head.verified_at }; throw e; }
  const changed = [];
  const was = head.checkpoint?.flows || {};
  if (identity) for (const [name, v] of identity.flows) { const p = was[name]; if (!p || (p[0] || null) !== (v.active_version_id || null) || (p[1] || null) !== (v.latest_version_id || null)) changed.push(`Flow:${name}`); }
  const covers = identity ? ['Flow'] : [];
  const outside = outsideScope(cfg);
  for (const [type, cp] of Object.entries(head.checkpoint?.listing || {})) {
    if (cp.status !== 'complete' || FOLDER_TYPES[type]) continue;
    const l = listOne(root, cfg, o, type, { api: head.api_version });
    if (!l.ok) { if (l.kind === 'quota') return failed(l.message, 'REQUEST_LIMIT_EXCEEDED', true); continue; }
    covers.push(type);
    const items = inScope(snapshotSettings(cfg), outside, type, l.items);
    if (sha256(JSON.stringify(items.map((i) => [i.name, i.id, i.modified]).sort())) === cp.digest) continue;
    const before = componentsOf(root, head.id);
    for (const it of items) { const p = before.get(`${type}:${it.name}`); if (!p || p.modified_at !== it.modified || (p.org_component_id || null) !== (it.id || null)) changed.push(`${type}:${it.name}`); }
    const names = new Set(items.map((i) => `${type}:${i.name}`));
    // only what the list held before can be missed in it now
    for (const [ref, p] of before) if (p.type === type && p.state === 'present' && p.detail?.listed !== false && !names.has(ref)) changed.push(ref);
  }
  const refs = uniq(changed);
  s.tx(() => s.run("INSERT INTO scans (org_name, kind, at, ok, found, covers) VALUES (?, 'poll', ?, 1, ?, ?)", orgName, nowIso(), refs.length, JSON.stringify(covers)));
  const event = refs.length ? recordChange(root, cfg, orgName, { kind: 'poll', refs, source: 'poll', payload: { found: refs.length } }) : null;
  return { ok: true, changed: refs, local_saves: local.changed, event: event?.id, covers, note: refs.length ? `Marked as possibly out of date. Read the org again: orgtomo snapshot refresh ${orgName}` : 'Nothing differs from the current snapshot in what was looked at.' };
}

/**
 * Where a deployment job stands, asked of the org now. A job that has not ended (it can stay in "Finalizing" for a
 * while) is PENDING: the org is not read as changed and not read as unchanged. An end state goes into the inbox.
 * @returns {{job: string, status: string, state: 'pending'|'ended'|'hold', semantic?: string, event?: string}}
 */
export function deployJob(root, cfg, orgName, jobId, { refs = [] } = {}) {
  const o = getOrg(cfg, orgName);
  if (!/^0Af[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/.test(String(jobId || ''))) fail('Name the deployment job by its id (it starts with 0Af).', 'BAD_JOB');
  const r = call(root, cfg, orgName, 'retrieve', ['project', 'deploy', 'report', '--job-id', jobId, '--target-org', o.alias], { cwd: O.sfdxProjectDir(root, cfg) });
  if (!r.ok) return { job: jobId, state: 'hold', semantic: S.STALE, reason: `The org did not say where job ${jobId} stands: ${r.message}` };
  const status = String(r.result?.status || 'unknown');
  const payload = { job_id: jobId, status, check_only: r.result?.checkOnly === true, deployed: Number(r.result?.numberComponentsDeployed) || 0, errors: Number(r.result?.numberComponentErrors) || 0 };
  if (['Pending', 'InProgress', 'Canceling', 'Finalizing', 'Queued'].includes(status)) {
    const ev = recordChange(root, cfg, orgName, { id: `deploy-accepted-${jobId}`, kind: 'deploy_accepted', refs, source: 'deploy report', payload });
    return { job: jobId, status, state: 'pending', semantic: S.PENDING, event: ev.id, reason: `The job is ${status}. What the org holds is not known until it ends.` };
  }
  if (status === 'FinalizingFailed' || !['Succeeded', 'SucceededPartial', 'Failed', 'Canceled'].includes(status)) {
    const ev = recordChange(root, cfg, orgName, { id: `deploy-unclear-${jobId}`, kind: 'admin_hint', refs, source: 'deploy report', payload: { ...payload, note: `deployment ${jobId} ended as ${status}: what was applied is not known` } });
    return { job: jobId, status, state: 'hold', semantic: S.HOLD, event: ev.id, reason: `The job ended as ${status}. Nobody knows what was applied. Read the org again before anything relies on it.` };
  }
  // a check-only job changes nothing in the org
  if (payload.check_only) return { job: jobId, status, state: 'ended', check_only: true, reason: 'A check-only job changes nothing in the org.' };
  const ev = recordChange(root, cfg, orgName, { id: `deploy-ended-${jobId}`, kind: 'deploy_ended', refs, source: 'deploy report', payload });
  return { job: jobId, status, state: 'ended', event: ev.id, dirty: ev.dirty.map((d) => d.ref), reason: 'The job ended. The org was not read again yet.' };
}

// ------------------------------------------------------------------ freshness

/**
 * How far each component can be trusted right now.
 *   localMatch     the local file is the one the local map was built from (the check Orgtomo 0.3 made)
 *   parity         the local file has the same content as the org had in the current snapshot: MATCH, PARITY_HOLD or UNKNOWN
 *   liveCheckedAt  when the org was last asked about it with success; a failed look and a look that found a difference do not count
 *   verifiedAt     the end of the read of the current snapshot. Only a published snapshot moves it.
 *   observedWindow the interval in which the current snapshot was read
 *   active ids     for a flow: the active and the latest version as the snapshot saw them
 *   dirty          why it may be out of date, when something was reported since
 * @param {string[]} refs components as Type:Name
 */
export function freshness(root, cfg, orgName, refs = []) {
  getOrg(cfg, orgName);
  const head = snapshotsAvailable(root) ? headRow(root, orgName) : null;
  const scan = lastScan(root, orgName);
  const index = readJson(path.join(layout(root).orgVault(orgName), '_index.json'), null);
  const sourceDir = path.join(root, cfg.pipeline.source_dir || 'source', orgName);
  const local = exists(sourceDir) ? scanSource(root, sourceDir) : new Map();
  const comps = head ? componentsOf(root, head.id) : new Map();
  const marks = snapshotsAvailable(root) ? openDirtyMarks(root, orgName) : [];
  const events = new Map((snapshotsAvailable(root) ? listChanges(root, orgName, { limit: 500 }) : []).map((e) => [e.id, e]));
  const lastOkPoll = snapshotsAvailable(root) ? snapDb(root).get("SELECT at, covers FROM scans WHERE org_name = ? AND ok = 1 ORDER BY id DESC LIMIT 1", orgName) : null;
  const covered = new Set(lastOkPoll ? JSON.parse(lastOkPoll.covers || '[]') : []);
  const waiting = scan && !scan.ok && scan.next_after && scan.next_after > nowIso();
  const items = uniq(refs.map(String)).map((ref) => {
    const { type, name } = parseRef(ref);
    const built = index?.components?.[ref];
    const here = local.get(ref);
    const live = comps.get(ref);
    const mine = marks.filter((m) => m.ref === '*' || String(m.ref).toLowerCase() === ref.toLowerCase());
    const liveMarks = mine.filter((m) => m.track === 'live');
    const fv = type === 'Flow' && head ? flowVersions(root, orgName, name) : null;
    let parity = 'UNKNOWN';
    if (here && live?.state === 'present') {
      parity = here.sha256 === live.digest ? 'MATCH' : S.PARITY_HOLD;
      // a flow file that equals a version that does not run is not parity with what runs
      if (fv && parity === 'MATCH' && fv.active && fv.active.body !== 'retrieved') parity = S.PARITY_HOLD;
    }
    const pending = liveMarks.some((m) => events.get(m.event_id)?.kind === 'deploy_accepted');
    const semantic = live && live.state !== 'present' ? (live.state === 'deleted' ? S.TOMBSTONE : live.state === 'restricted' ? S.RESTRICTED_NOT_DELETED : S.UNKNOWN)
      : pending ? S.PENDING : liveMarks.length || waiting ? S.STALE : parity === S.PARITY_HOLD ? S.PARITY_HOLD : !head ? S.UNKNOWN : undefined;
    return {
      ref,
      localMatch: built ? Boolean(here) && here.sha256 === built.sha256 : null,
      parity,
      state: live?.state || (head ? 'not in the snapshot' : 'no snapshot'),
      verifiedAt: head?.verified_at || null,
      liveCheckedAt: head ? (!liveMarks.length && lastOkPoll && covered.has(type) && lastOkPoll.at > head.verified_at ? lastOkPoll.at : head.verified_at) : null,
      ...(fv ? { activeVersionId: fv.active?.id || null, activeVersion: fv.active?.number ?? null, latestVersionId: fv.latest?.id || null, latestVersion: fv.latest?.number ?? null, version: fv.semantic } : {}),
      dirty: mine.length ? { reason: mine[0].reason, since: mine[0].since, track: mine[0].track, event: mine[0].event_id, more: mine.length - 1 || undefined } : null,
      semantic,
    };
  });
  return {
    org: orgName, snapshot: head ? { id: head.id, seq: head.seq } : null,
    verifiedAt: head?.verified_at || null, liveCheckedAt: head ? (lastOkPoll && lastOkPoll.at > head.verified_at && !marks.some((m) => m.track === 'live') ? lastOkPoll.at : head.verified_at) : null,
    observedWindow: head ? { from: head.started_at, to: head.ended_at } : null,
    lastScan: scan, semantic: waiting ? S.STALE : undefined,
    localBuiltAt: index?.built_at || null, items,
    how_to_read: 'localMatch is about your files and the local map. Everything else is about the org as the current snapshot saw it. A value that is null was never checked.',
  };
}

/** Ask the org for what "brain sync" needs after a retrieve: flow versions always (when switched on), dependency rows only when switched on by name. */
export function discover(root, cfg, orgName, { dependencies } = {}) {
  const set = witnessSettings(cfg);
  if (!set.discovery) return { skipped: 'switched off in pipeline.yaml (brain.flow_versions or brain.witness is false)', dependency_witness: 'off' };
  const want = dependencies === undefined ? set.dependencies : Boolean(dependencies);
  const w = collectWitness(root, cfg, orgName, { dependencies: want });
  return { flows: w.flows, flows_where_latest_is_not_active: w.flows_where_latest_is_not_active, dependency_witness: w.dependency_witness, dependencies: want ? w.dependencies : undefined, cut_at_2000: want ? w.cut_at_2000 : undefined, counts: w.counts, notes: w.notes };
}
