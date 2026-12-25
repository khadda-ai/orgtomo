// Where snapshots of an org are kept: the tables in the workspace store and the
// folders on disk. This file only stores and reads; snapshots.js decides.
//
// A snapshot is what the org said during one refresh: an observed interval,
// not a moment. Each refresh makes a new generation next to the old ones.
//
//   .orgtomo/snapshots/<org>/<snapshot id>/
//       mirror/          what was retrieved from the org (an sfdx project). Never the developer's source tree.
//       graph.db         the org map built from the mirror
//       flow-versions/   the body of a flow version that is not the retrieved file
//
//   snapshots            one row per generation: who answered, when, what was covered, status
//   snapshot_heads       the one current generation per org, with its checkpoint (written in the same commit)
//   snapshot_components  what each generation held: name, namespace, version id, digest, state
//   snapshot_inventory   per metadata type: planned, visible, retrieved, parsed, denied, failed, not supported, unknown
//   flow_versions        per flow: the active and the latest version, each with id, number, status, time and body
//   change_events        the inbox: everything that says "the org or the local files may have changed"
//   dirty_marks          facts that may be out of date, and why. Written with the event, before any other work.
//   scans                when the org was last asked, and how that ended
//   timeline             what happened to a component: structural events and observed events, on two tracks
import path from 'node:path';
import { defineSchema, openStore, hasStore } from './store.js';

defineSchema('snapshots', 1, `
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY, org_name TEXT NOT NULL, binding_id TEXT, org_id TEXT, auth_epoch INTEGER,
  seq INTEGER NOT NULL, parent TEXT, mode TEXT NOT NULL, api_version TEXT, parser_rev TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, verified_at TEXT, start_marker TEXT, end_marker TEXT,
  tree_digest TEXT, manifest_digest TEXT, status TEXT NOT NULL, reason TEXT, dir TEXT NOT NULL, graph_file TEXT,
  coverage TEXT NOT NULL DEFAULT '{}', counts TEXT NOT NULL DEFAULT '{}', namespaces TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, published_at TEXT,
  UNIQUE (org_name, seq)
);
CREATE INDEX IF NOT EXISTS snapshots_org ON snapshots (org_name, status);
CREATE TABLE IF NOT EXISTS snapshot_heads (
  org_name TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL, seq INTEGER NOT NULL, published_at TEXT NOT NULL, checkpoint TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS snapshot_components (
  snapshot_id TEXT NOT NULL, ref TEXT NOT NULL, type TEXT NOT NULL, namespace TEXT, full_name TEXT NOT NULL,
  org_component_id TEXT, version_id TEXT, digest TEXT, active TEXT, state TEXT NOT NULL, modified_at TEXT, detail TEXT,
  PRIMARY KEY (snapshot_id, ref)
);
CREATE INDEX IF NOT EXISTS snapshot_components_ref ON snapshot_components (ref);
CREATE TABLE IF NOT EXISTS snapshot_inventory (
  snapshot_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
  planned INTEGER, visible INTEGER, retrieved INTEGER, parsed INTEGER, denied INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
  not_supported INTEGER NOT NULL DEFAULT 0, unknown INTEGER NOT NULL DEFAULT 0,
  namespaces TEXT NOT NULL DEFAULT '{}', api_version TEXT, reason TEXT, gaps TEXT NOT NULL DEFAULT '[]', pagination TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (snapshot_id, type)
);
CREATE TABLE IF NOT EXISTS flow_versions (
  snapshot_id TEXT NOT NULL, api_name TEXT NOT NULL, namespace TEXT,
  active_version_id TEXT, active_version_number INTEGER, active_status TEXT, active_modified_at TEXT, active_body TEXT NOT NULL, active_digest TEXT,
  latest_version_id TEXT, latest_version_number INTEGER, latest_status TEXT, latest_modified_at TEXT, latest_body TEXT NOT NULL, latest_digest TEXT,
  checked_at TEXT NOT NULL, note TEXT,
  PRIMARY KEY (snapshot_id, api_name)
);
CREATE TABLE IF NOT EXISTS change_events (
  id TEXT PRIMARY KEY, org_name TEXT NOT NULL, binding_id TEXT, org_id TEXT, kind TEXT NOT NULL, source TEXT,
  clock TEXT NOT NULL, seq INTEGER NOT NULL, refs TEXT NOT NULL DEFAULT '[]', payload TEXT NOT NULL DEFAULT '{}',
  ok INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, note TEXT, recorded_at TEXT NOT NULL, applied_by TEXT
);
CREATE INDEX IF NOT EXISTS change_events_org ON change_events (org_name, seq);
CREATE TABLE IF NOT EXISTS dirty_marks (
  org_name TEXT NOT NULL, ref TEXT NOT NULL, track TEXT NOT NULL, reason TEXT NOT NULL, event_id TEXT NOT NULL,
  since TEXT NOT NULL, depth INTEGER NOT NULL DEFAULT 0, cleared_by TEXT, cleared_at TEXT,
  PRIMARY KEY (org_name, ref, track, event_id)
);
CREATE INDEX IF NOT EXISTS dirty_open ON dirty_marks (org_name, cleared_at);
CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_name TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, ok INTEGER NOT NULL,
  found INTEGER, error TEXT, code TEXT, next_after TEXT, covers TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS scans_org ON scans (org_name, id);
CREATE TABLE IF NOT EXISTS timeline (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_name TEXT NOT NULL, track TEXT NOT NULL, at TEXT NOT NULL, ref TEXT, run TEXT,
  kind TEXT NOT NULL, snapshot_id TEXT, event_id TEXT, ticket TEXT, receipt TEXT, detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS timeline_ref ON timeline (org_name, ref);
CREATE INDEX IF NOT EXISTS timeline_run ON timeline (org_name, run);
`);

export const SNAPSHOT_STATES = ['staged', 'published', 'superseded', 'discarded', 'failed', 'unstable', 'expired'];

/** The tables of this module, opened. */
export const snapDb = (root) => openStore(root).use('snapshots');
export const snapshotsAvailable = (root) => hasStore(root);

/** Workspace-relative folder of one generation. Org names are checked by the configuration; ids are made by the engine. */
export const snapshotDirRel = (orgName, id) => path.posix.join('.orgtomo', 'snapshots', orgName, id);
export const snapshotDir = (root, orgName, id) => path.join(root, '.orgtomo', 'snapshots', orgName, id);
export const mirrorDir = (root, orgName, id) => path.join(snapshotDir(root, orgName, id), 'mirror');
export const mirrorSource = (root, orgName, id) => path.join(mirrorDir(root, orgName, id), 'force-app', 'main', 'default');

const parse = (v, fallback) => { try { return JSON.parse(v); } catch { return fallback; } };
/** A snapshot row with its JSON columns opened. */
export const snapRow = (r) => (r ? { ...r, seq: Number(r.seq), auth_epoch: r.auth_epoch === null ? null : Number(r.auth_epoch), coverage: parse(r.coverage, {}), counts: parse(r.counts, {}), namespaces: parse(r.namespaces, []) } : null);

/** The current generation of an org, or null. Never creates anything. */
export function headRow(root, orgName) {
  if (!hasStore(root)) return null;
  const s = snapDb(root);
  const h = s.get('SELECT * FROM snapshot_heads WHERE org_name = ?', orgName);
  if (!h) return null;
  const snap = snapRow(s.get('SELECT * FROM snapshots WHERE id = ?', h.snapshot_id));
  return snap ? { ...snap, checkpoint: parse(h.checkpoint, {}), head_published_at: h.published_at } : null;
}
export const getSnapshot = (root, id) => (hasStore(root) ? snapRow(snapDb(root).get('SELECT * FROM snapshots WHERE id = ?', id)) : null);
export const listSnapshotRows = (root, orgName) => (hasStore(root) ? snapDb(root).all('SELECT * FROM snapshots WHERE org_name = ? ORDER BY seq DESC', orgName).map(snapRow) : []);

/**
 * The graph file of a generation: 'head' (the current one), 'previous' (the one before it), or a snapshot id.
 * Returns null when there is no such generation or its graph was removed by the retention rule.
 */
export function snapshotGraphFile(root, orgName, which = 'head') {
  const head = headRow(root, orgName);
  let snap = null;
  if (which === 'head') snap = head;
  else if (which === 'previous') snap = head?.parent ? getSnapshot(root, head.parent) : null;
  else { snap = getSnapshot(root, which); if (snap && snap.org_name !== orgName) snap = null; }
  if (!snap || !snap.graph_file || !['published', 'superseded'].includes(snap.status)) return null;
  return { file: path.join(root, snap.graph_file), snapshot: snap };
}

/** Marks that say "this may be out of date" and are still open, for the given components (or for all of them). */
export function openDirtyMarks(root, orgName, refs = null) {
  if (!hasStore(root)) return [];
  const s = snapDb(root);
  const rows = s.all("SELECT * FROM dirty_marks WHERE org_name = ? AND cleared_at IS NULL ORDER BY since, ref", orgName);
  if (!refs) return rows;
  // names in the org do not care about letter case; a mark on "*" means: something in this org changed and nobody said what
  const want = new Set(refs.map((r) => String(r).toLowerCase()));
  return rows.filter((m) => want.has(String(m.ref).toLowerCase()) || m.ref === '*');
}
