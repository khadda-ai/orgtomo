// The workspace database: one SQLite file per workspace, written by the engine
// only. Everything that must not be lost or counted twice lives here: ticket
// state, receipt numbers, claims, leases, the repair meter, human decisions.
// Files in the vault and in .orgtomo/state are read models written from it.
//
//   .orgtomo/layout.json     which layout this workspace uses, and which store file is current
//   .orgtomo/v4/store.db     the database
//
// Each part of the engine declares its own tables with defineSchema(); the
// tables are created the first time that part asks for them. A write is always
// inside tx(): BEGIN IMMEDIATE, so two processes can never both think they
// reserved the same number.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadSqlite } from './sqlite.js';
import { exists, readJson, nowIso, fail } from './util.js';

export const LAYOUT = 4;
export const v4Dir = (root) => path.join(root, '.orgtomo', 'v4');
export const layoutFile = (root) => path.join(root, '.orgtomo', 'layout.json');
export const defaultStoreFile = (root) => path.join(v4Dir(root), 'store.db');

const MODULES = new Map();
/**
 * Declare the tables of one part of the engine.
 * @param {string} name module name
 * @param {number} version raise it when `upgrades` gets a new step
 * @param {string} ddl CREATE TABLE IF NOT EXISTS ... statements
 * @param {Record<number,string>} [upgrades] SQL to run when a store holds an older version
 */
export function defineSchema(name, version, ddl, upgrades = {}) {
  MODULES.set(name, { version, ddl, upgrades });
}

defineSchema('core', 1, `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS schema_modules (name TEXT PRIMARY KEY, version INTEGER NOT NULL, applied_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
`);

/**
 * What kind of workspace is this?
 *   { layout: 4, store }   current
 *   { layout: 3 }          written by Orgtomo 0.3 or older and not migrated yet
 *   { layout: 0 }          nothing durable yet (a new workspace)
 *   { layout: 'unknown', found }   a layout this engine does not know (a newer Orgtomo, or a damaged pointer)
 *   { layout: 'unknown', found, pointer_missing: true }   the store file is there and the pointer is not
 */
export function readLayout(root) {
  const f = layoutFile(root);
  if (exists(f)) {
    let p;
    try { p = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return { layout: 'unknown', found: 'layout.json is not valid JSON' }; }
    if (p.layout !== LAYOUT) return { layout: 'unknown', found: `layout ${JSON.stringify(p.layout)}` };
    const store = path.join(root, '.orgtomo', String(p.store || 'v4/store.db'));
    if (!exists(store)) return { layout: 'unknown', found: `layout.json points at ${p.store}, which is missing` };
    return { ...p, layout: LAYOUT, store };
  }
  // No pointer, and a store file all the same: this is not a workspace of Orgtomo 0.3 and not a new one. The pointer was
  // lost, or an upgrade stopped between its two last steps. Nothing may be built over that file, so nobody is told to upgrade.
  if (exists(defaultStoreFile(root))) return { layout: 'unknown', found: 'the store .orgtomo/v4/store.db is here and .orgtomo/layout.json is missing', pointer_missing: true };
  return hasV3State(root) ? { layout: 3 } : { layout: 0 };
}

/** What a person is told when the store is there and its pointer is not: what was found, that nothing was changed, and the way back. */
export const LOST_POINTER = 'The store of this workspace is here (.orgtomo/v4/store.db), and .orgtomo/layout.json, the file that points at it, is missing. Nothing was changed, and nothing is built over a store that is already there. The way back: put .orgtomo/layout.json back from your own backup of this folder. Without a backup, "orgtomo migrate status" shows what the file said, as far as the store knows it, and how to write it again.';

/** Durable records of Orgtomo 0.3 or older. Hook scratch files do not count. */
export function hasV3State(root) {
  const state = path.join(root, '.orgtomo', 'state');
  if (!exists(state)) return false;
  const tickets = path.join(state, 'tickets');
  if (exists(tickets) && fs.readdirSync(tickets).some((f) => f.endsWith('.json'))) return true;
  return ['approvals.jsonl', 'orgs-verified.json', 'meetings.json', 'people.json', path.join('learning', 'observations.jsonl'), path.join('learning', 'lessons.json')].some((f) => exists(path.join(state, f)));
}

const OPEN = new Map();

function connect(file, { readOnly = false } = {}) {
  const { DatabaseSync } = loadSqlite();
  let db;
  try {
    db = new DatabaseSync(file, readOnly ? { readOnly: true } : {});
    db.exec('PRAGMA busy_timeout = 20000;');
    db.prepare('SELECT count(*) FROM sqlite_master').get(); // a file that is not a database shows here, before anything relies on it
  } catch (e) {
    try { db?.close(); } catch { /* nothing to close */ }
    // one wording for a damaged store, wherever it is met (the release check in evals/health.js reads the same fields)
    const parts = file.split(path.sep);
    const shown = parts.lastIndexOf('.orgtomo') >= 0 ? parts.slice(parts.lastIndexOf('.orgtomo')).join('/') : path.basename(file);
    const why = String(e.message || e).split('\n')[0].slice(0, 160);
    try {
      fail(`The store of this workspace cannot be read (${shown}: ${why}). Nothing was changed. Orgtomo keeps one copy of its store. Put ${shown} back from your own backup of this folder, then check again: orgtomo eval release. The files of the tickets in the vault (contracts, saved results) are not affected.`, 'STORE_DAMAGED');
    } catch (err) { err.file = shown; err.why = why; throw err; }
  }
  if (!readOnly) db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  const cache = new Map();
  const stmt = (sql) => { if (!cache.has(sql)) cache.set(sql, db.prepare(sql)); return cache.get(sql); };
  let depth = 0;
  const ensured = new Set();
  const h = {
    file,
    get: (sql, ...a) => stmt(sql).get(...a),
    all: (sql, ...a) => stmt(sql).all(...a),
    run: (sql, ...a) => stmt(sql).run(...a),
    exec: (sql) => db.exec(sql),
    /** Run fn in one transaction. Nested calls become savepoints, so a helper can be used alone or inside a larger write. */
    tx(fn) {
      const name = `sp${depth}`;
      db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
      depth += 1;
      try {
        const out = fn(h);
        depth -= 1;
        db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
        return out;
      } catch (e) {
        depth -= 1;
        try { db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`); } catch { /* the first error is the one to report */ }
        throw e;
      }
    },
    /** Make sure the tables of a module exist (once per connection). */
    use(name) {
      if (ensured.has(name)) return h;
      const m = MODULES.get(name) || fail(`Unknown store module "${name}".`, 'INTERNAL');
      if (readOnly) { ensured.add(name); return h; }
      h.tx(() => {
        db.exec(MODULES.get('core').ddl);
        const have = name === 'core' ? null : stmt('SELECT version FROM schema_modules WHERE name = ?').get(name);
        db.exec(m.ddl);
        for (const v of Object.keys(m.upgrades).map(Number).sort((a, b) => a - b)) if (have && have.version < v) db.exec(m.upgrades[v]);
        stmt('INSERT INTO schema_modules (name, version, applied_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version').run(name, m.version, nowIso());
      });
      ensured.add(name);
      return h;
    },
    meta: (key) => { const r = stmt('SELECT value FROM meta WHERE key = ?').get(key); if (!r) return null; try { return JSON.parse(r.value); } catch { return r.value; } },
    setMeta: (key, value) => { stmt('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value)); },
    /** Next value of a named counter. Call inside tx(). */
    nextCounter(name) {
      stmt('INSERT INTO counters (name, value) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET value = value + 1').run(name);
      return Number(stmt('SELECT value FROM counters WHERE name = ?').get(name).value);
    },
    close: () => { try { db.close(); } catch { /* already closed */ } },
  };
  if (!readOnly) h.use('core');
  return h;
}

/**
 * The store of a workspace (one connection per process and file).
 * @param {{file?: string, create?: boolean}} opts create false: fail instead of creating a missing store
 */
export function openStore(root, { file, create = false } = {}) {
  const lay = file ? null : readLayout(root);
  const target = file || (lay.layout === LAYOUT ? lay.store : null);
  if (!target) {
    if (lay.layout === 3) fail('This workspace was made by Orgtomo 0.3 or older. See what the upgrade will do: orgtomo migrate plan. Then a human runs: orgtomo migrate apply', 'MIGRATION_NEEDED');
    if (lay.pointer_missing) fail(LOST_POINTER, 'UNKNOWN_LAYOUT');
    if (lay.layout === 'unknown') fail(`This workspace has a layout this version of Orgtomo does not know (${lay.found}). Nothing was changed. Use the Orgtomo version that wrote it, or restore .orgtomo/layout.json from a backup.`, 'UNKNOWN_LAYOUT');
    if (!create) fail('This workspace has no Orgtomo store yet. Run: orgtomo setup', 'NO_STORE');
    return initStore(root);
  }
  const cached = OPEN.get(target);
  if (cached) {
    // The folder can be deleted and made again by a test or a restore: never keep writing into an unlinked file.
    let ino = null;
    try { ino = fs.statSync(target).ino; } catch { /* gone */ }
    if (ino !== null && ino === cached.ino) return cached.h;
    cached.h.close();
    OPEN.delete(target);
  }
  if (!exists(target)) fail(`The Orgtomo store is missing: ${path.relative(root, target)}.`, 'NO_STORE');
  const h = connect(target);
  OPEN.set(target, { h, ino: fs.statSync(target).ino });
  return h;
}

/** Create the store of a new workspace and point the layout file at it. */
export function initStore(root, { projectId } = {}) {
  const lay = readLayout(root);
  if (lay.layout === LAYOUT) return openStore(root);
  if (lay.layout !== 0) fail('initStore is for a new workspace only.', 'INTERNAL');
  const file = defaultStoreFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const h = connect(file);
  h.tx(() => {
    h.setMeta('project_id', projectId || newId('prj'));
    h.setMeta('created_at', nowIso());
    h.setMeta('origin', 'new');
  });
  writeLayout(root, { layout: LAYOUT, store: 'v4/store.db', installed_at: nowIso(), origin: 'new' });
  OPEN.set(file, { h, ino: fs.statSync(file).ino });
  return h;
}

/** Write the layout pointer in one step (temporary file, then rename). */
export function writeLayout(root, value) {
  const f = layoutFile(root);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, f);
}

/** True when the workspace has a current store (no error, no creation). */
export const hasStore = (root) => readLayout(root).layout === LAYOUT;

/** Close the connection of a workspace (tests, and before a store file is moved). */
export function closeStore(root) {
  for (const [file, c] of OPEN) if (file.startsWith(path.join(root, '.orgtomo') + path.sep)) { c.h.close(); OPEN.delete(file); }
}

/** Open a store file outside the cache (migration staging, checks). The caller closes it. */
export const openStoreFile = (file, opts) => connect(file, opts);

/** An opaque id: prefix, then random characters. Never derived from a name or a path. */
export const newId = (prefix, bytes = 8) => `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;

/** Read the layout pointer as written (for reports). */
export const layoutInfo = (root) => readJson(layoutFile(root), null);
