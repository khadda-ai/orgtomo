// The org graph on disk: one SQLite file per org, built by the engine only.
// It uses the SQLite that ships inside Node (node:sqlite), so there is no
// dependency to install. The file is rebuilt from the retrieved source and can
// be deleted at any time.
//
//   .orgtomo/graph/<org>.db
//     nodes      one row per component (and per thing a component points at)
//     edges      one row per typed link: src --kind--> dst, with a confidence
//     proofs     where each link was seen: witness, file, line, detail
//     coverage   per metadata type: how much was read and where the map is blind
//     unknowns   places the map could not see into (dynamic code and so on)
//     meta       when and from what the graph was built, and its health report
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { exists, fail } from '../util.js';

const require = createRequire(import.meta.url);
let sqlite = null;

/** Load node:sqlite once. Node 22 prints an "experimental" warning for it; that one line is kept out of the output. */
function loadSqlite() {
  if (sqlite) return sqlite;
  const emit = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const text = String(warning?.message || warning || '');
    const kind = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type || warning?.name || '';
    if (kind === 'ExperimentalWarning' && /sqlite/i.test(text)) return undefined;
    return emit.call(process, warning, ...rest);
  };
  try {
    sqlite = require('node:sqlite');
  } catch {
    process.emitWarning = emit;
    fail(`The org graph needs the SQLite that is built into Node 22.16 or newer. This is Node ${process.versions.node}. Update Node and run the command again.`, 'NODE_TOO_OLD');
  }
  return sqlite;
}

/** Can this Node run the graph at all? */
export function sqliteAvailable() {
  try { loadSqlite(); return true; } catch { return false; }
}

export const graphFile = (root, orgName) => path.join(root, '.orgtomo', 'graph', `${orgName}.db`);
export const graphBuilt = (root, orgName) => exists(graphFile(root, orgName));

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE nodes (
  ref TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, object TEXT, path TEXT, sha256 TEXT,
  label TEXT, in_source INTEGER NOT NULL DEFAULT 0, flags TEXT NOT NULL DEFAULT '[]', facts TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE edges (
  id INTEGER PRIMARY KEY, src TEXT NOT NULL, kind TEXT NOT NULL, dst TEXT NOT NULL,
  confidence TEXT NOT NULL, witnesses TEXT NOT NULL DEFAULT '[]', detail TEXT,
  UNIQUE (src, kind, dst)
);
CREATE TABLE proofs (edge_id INTEGER NOT NULL, witness TEXT NOT NULL, file TEXT, line INTEGER, detail TEXT);
CREATE TABLE coverage (
  type TEXT PRIMARY KEY, in_source INTEGER NOT NULL DEFAULT 0, parsed INTEGER NOT NULL DEFAULT 0, with_links INTEGER NOT NULL DEFAULT 0,
  in_org INTEGER, links_supported TEXT NOT NULL DEFAULT 'no', note TEXT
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
export function writeGraph(root, orgName, g) {
  const { DatabaseSync } = loadSqlite();
  const file = graphFile(root, orgName);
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
    const edge = db.prepare('INSERT INTO edges (id, src, kind, dst, confidence, witnesses, detail) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const proof = db.prepare('INSERT INTO proofs (edge_id, witness, file, line, detail) VALUES (?, ?, ?, ?, ?)');
    let id = 0;
    for (const e of g.edges) {
      id += 1;
      edge.run(id, e.src, e.kind, e.dst, e.confidence, JSON.stringify(e.witnesses || []), e.detail ?? null);
      for (const p of e.proofs || []) proof.run(id, p.witness, p.file ?? null, p.line ?? null, p.detail ?? null);
    }
    const cov = db.prepare('INSERT INTO coverage (type, in_source, parsed, with_links, in_org, links_supported, note) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const c of g.coverage) cov.run(c.type, c.in_source || 0, c.parsed || 0, c.with_links || 0, c.in_org ?? null, c.links_supported || 'no', c.note ?? null);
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
 * Open the graph of an org for reading. Returns small helpers; call close().
 * @returns {{all:(sql:string,...a:any[])=>object[], get:(sql:string,...a:any[])=>object|undefined, meta:(key:string)=>any, setMeta:(key:string,value:any)=>void, close:()=>void}}
 */
export function openGraph(root, orgName, { write = false } = {}) {
  const file = graphFile(root, orgName);
  if (!exists(file)) fail(`No org graph for "${orgName}" yet. Build it first: orgtomo brain build ${orgName}`, 'NO_GRAPH');
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file, write ? {} : { readOnly: true });
  const cache = new Map();
  const stmt = (sql) => { if (!cache.has(sql)) cache.set(sql, db.prepare(sql)); return cache.get(sql); };
  const parse = (v) => { try { return JSON.parse(v); } catch { return v; } };
  return {
    all: (sql, ...args) => stmt(sql).all(...args),
    get: (sql, ...args) => stmt(sql).get(...args),
    meta: (key) => { const r = stmt('SELECT value FROM meta WHERE key = ?').get(key); return r ? parse(r.value) : null; },
    setMeta: (key, value) => { stmt('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, typeof value === 'string' ? value : JSON.stringify(value)); },
    close: () => db.close(),
  };
}

/** Run fn with an open graph and always close it. */
export function withGraph(root, orgName, fn, opts) {
  const g = openGraph(root, orgName, opts);
  try { return fn(g); } finally { g.close(); }
}
