// The org graph on disk: SQLite files written by the engine only. It uses the
// SQLite that ships inside Node (node:sqlite), so there is no dependency to
// install.
//
// There are two kinds of graph file, with the same tables:
//   .orgtomo/graph/<org>.db                     the map of the local source tree (source/<org>). Rebuilt by
//                                               "brain build"; it can be deleted at any time.
//   .orgtomo/snapshots/<org>/<id>/graph.db      the map of one snapshot of the org. One file per generation;
//                                               an older generation stays readable after a newer one is published.
//
//     nodes      one row per component (and per thing a component points at)
//     edges      one row per typed link: src --kind--> dst, with a confidence and its exact label (semantic)
//     proofs     where each link was seen: witness, file, line, detail, and per place the label, the method,
//                the condition around it, the phase (before save, after commit, a scheduled path) and the path walked
//     coverage   per metadata type: how much was read and where the map is blind
//     unknowns   places the map could not see into (dynamic code and so on)
//     meta       when and from what the graph was built, and its health report
import fs from 'node:fs';
import path from 'node:path';
import { exists, fail } from '../util.js';
import { ownOrg } from '../paths.js';
import { loadSqlite, sqliteAvailable } from '../sqlite.js';
import { snapshotGraphFile } from '../snapshot-store.js';

export { sqliteAvailable };

/** The map file of an org of this workspace. A name that is not one of its orgs (a path, for example) has no map: UNKNOWN_ORG. */
export const graphFile = (root, orgName) => path.join(root, '.orgtomo', 'graph', `${ownOrg(root, orgName)}.db`);
export const graphBuilt = (root, orgName) => exists(graphFile(root, orgName));

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE nodes (
  ref TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, object TEXT, path TEXT, sha256 TEXT,
  label TEXT, in_source INTEGER NOT NULL DEFAULT 0, flags TEXT NOT NULL DEFAULT '[]', facts TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE edges (
  id INTEGER PRIMARY KEY, src TEXT NOT NULL, kind TEXT NOT NULL, dst TEXT NOT NULL,
  confidence TEXT NOT NULL, witnesses TEXT NOT NULL DEFAULT '[]', detail TEXT, semantic TEXT,
  UNIQUE (src, kind, dst)
);
CREATE TABLE proofs (edge_id INTEGER NOT NULL, witness TEXT NOT NULL, file TEXT, line INTEGER, detail TEXT,
  semantic TEXT, scope TEXT, condition TEXT, phase TEXT, via TEXT);
CREATE TABLE coverage (
  type TEXT PRIMARY KEY, in_source INTEGER NOT NULL DEFAULT 0, parsed INTEGER NOT NULL DEFAULT 0, with_links INTEGER NOT NULL DEFAULT 0,
  in_org INTEGER, links_supported TEXT NOT NULL DEFAULT 'no', note TEXT, status TEXT, semantic TEXT
);
CREATE TABLE unknowns (ref TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, file TEXT, line INTEGER);
CREATE INDEX edges_src ON edges (src, kind);
CREATE INDEX edges_dst ON edges (dst, kind);
CREATE INDEX proofs_edge ON proofs (edge_id);
CREATE INDEX nodes_type ON nodes (type);
CREATE INDEX nodes_object ON nodes (object);
CREATE INDEX unknowns_ref ON unknowns (ref);
`;

/**
 * Write a whole graph. The new file is built next to the old one and then
 * swapped in, so a reader never sees a half-written graph.
 * @param {{nodes:object[], edges:object[], coverage:object[], unknowns:object[], meta:object}} g
 */
export function writeGraph(root, orgName, g, { file: target } = {}) {
  const { DatabaseSync } = loadSqlite();
  const file = target || graphFile(root, orgName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.building-${process.pid}`;
  fs.rmSync(tmp, { force: true });
  const db = new DatabaseSync(tmp);
  try {
    db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
    db.exec(SCHEMA);
    db.exec('BEGIN');
    const node = db.prepare('INSERT INTO nodes (ref, type, name, object, path, sha256, label, in_source, flags, facts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const n of g.nodes) node.run(n.ref, n.type, n.name, n.object ?? null, n.path ?? null, n.sha256 ?? null, n.label ?? null, n.in_source ? 1 : 0, JSON.stringify(n.flags || []), JSON.stringify(n.facts || {}));
    const edge = db.prepare('INSERT INTO edges (id, src, kind, dst, confidence, witnesses, detail, semantic) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const proof = db.prepare('INSERT INTO proofs (edge_id, witness, file, line, detail, semantic, scope, condition, phase, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    let id = 0;
    for (const e of g.edges) {
      id += 1;
      edge.run(id, e.src, e.kind, e.dst, e.confidence, JSON.stringify(e.witnesses || []), e.detail ?? null, e.semantic ?? null);
      for (const p of e.proofs || []) proof.run(id, p.witness, p.file ?? null, p.line ?? null, p.detail ?? null, p.semantic ?? null, p.scope ?? null, p.condition ?? null, p.phase ?? null, p.via ?? null);
    }
    const cov = db.prepare('INSERT INTO coverage (type, in_source, parsed, with_links, in_org, links_supported, note, status, semantic) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const c of g.coverage) cov.run(c.type, c.in_source || 0, c.parsed || 0, c.with_links || 0, c.in_org ?? null, c.links_supported || 'no', c.note ?? null, c.status ?? null, c.semantic ?? null);
    const unk = db.prepare('INSERT INTO unknowns (ref, kind, detail, file, line) VALUES (?, ?, ?, ?, ?)');
    for (const u of g.unknowns) unk.run(u.ref, u.kind, u.detail ?? null, u.file ?? null, u.line ?? null);
    const meta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(g.meta || {})) meta.run(k, typeof v === 'string' ? v : JSON.stringify(v));
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  fs.renameSync(tmp, file);
  return file;
}

/**
 * Which graph file a question is asked of.
 *   snapshot not given   the map of the local source tree; when there is none, the current snapshot of the org
 *   snapshot 'local'     the map of the local source tree only
 *   snapshot 'head' | 'previous' | <snapshot id>   that generation of the org
 * @returns {{file: string, snapshot: object|null}}
 */
export function locateGraph(root, orgName, { snapshot, file } = {}) {
  // every question about a map starts here: the org is one of this workspace, whatever is asked and of which generation
  ownOrg(root, orgName);
  if (file) return { file, snapshot: null };
  const local = graphFile(root, orgName);
  if (!snapshot || snapshot === 'local') {
    if (exists(local) || snapshot === 'local') return { file: local, snapshot: null };
    const head = snapshotGraphFile(root, orgName, 'head');
    return head && exists(head.file) ? head : { file: local, snapshot: null };
  }
  const found = snapshotGraphFile(root, orgName, snapshot);
  if (!found || !exists(found.file)) fail(`There is no ${snapshot === 'head' ? 'current' : snapshot === 'previous' ? 'earlier' : `"${snapshot}"`} snapshot of "${orgName}" to ask. Take one: orgtomo snapshot refresh ${orgName}`, 'NO_SNAPSHOT');
  return found;
}
export const graphBuiltAnywhere = (root, orgName) => exists(locateGraph(root, orgName).file);

/**
 * Open the graph of an org for reading. Returns small helpers; call close().
 * @param {{write?: boolean, snapshot?: string, file?: string}} opts see locateGraph
 * @returns {{all:(sql:string,...a:any[])=>object[], get:(sql:string,...a:any[])=>object|undefined, meta:(key:string)=>any, setMeta:(key:string,value:any)=>void, close:()=>void, snapshot: object|null, has:(table:string,column:string)=>boolean}}
 */
export function openGraph(root, orgName, { write = false, snapshot, file: given } = {}) {
  const where = locateGraph(root, orgName, { snapshot, file: given });
  const file = where.file;
  if (!exists(file)) fail(`No org graph for "${orgName}" yet. Build it first: orgtomo brain build ${orgName}`, 'NO_GRAPH');
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file, write ? {} : { readOnly: true });
  const columns = new Map();
  const cache = new Map();
  const stmt = (sql) => { if (!cache.has(sql)) cache.set(sql, db.prepare(sql)); return cache.get(sql); };
  const parse = (v) => { try { return JSON.parse(v); } catch { return v; } };
  return {
    all: (sql, ...args) => stmt(sql).all(...args),
    get: (sql, ...args) => stmt(sql).get(...args),
    meta: (key) => { const r = stmt('SELECT value FROM meta WHERE key = ?').get(key); return r ? parse(r.value) : null; },
    setMeta: (key, value) => { stmt('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, typeof value === 'string' ? value : JSON.stringify(value)); },
    /** A graph built by Orgtomo 0.3 has fewer columns. Ask before reading one of the newer ones. */
    has: (table, column) => { if (!columns.has(table)) columns.set(table, new Set(db.prepare(`PRAGMA table_info(${table.replace(/[^a-z_]/g, '')})`).all().map((c) => c.name))); return columns.get(table).has(column); },
    snapshot: where.snapshot,
    file,
    close: () => db.close(),
  };
}

/** Run fn with an open graph and always close it. */
export function withGraph(root, orgName, fn, opts) {
  const g = openGraph(root, orgName, opts);
  try { return fn(g); } finally { g.close(); }
}
