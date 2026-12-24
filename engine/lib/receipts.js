// Receipts: what the engine itself observed, kept so that it cannot be lost,
// numbered twice or changed afterwards.
//
// A receipt has a row in the workspace store and a payload file in the ticket
// folder. Writing one takes three steps:
//   1. reserve   the number is taken inside a transaction (two writers can never get the same one)
//   2. payload   the file is written to a temporary name and renamed
//   3. commit    the row gets the digest of the payload and the status "committed"
// A receipt that stopped at step 1 or 2 stays "reserved" or becomes "void".
// Only a committed receipt whose payload still has the recorded digest can
// stand behind a claim. Receipts made by Orgtomo 0.3 keep their numbers and are
// marked "legacy".
import fs from 'node:fs';
import path from 'node:path';
import { layout, TICKET_KEY } from './paths.js';
import { ticketExists } from './ticketstore.js';
import { defineSchema, openStore, hasStore } from './store.js';
import { exists, readJson, nowIso, sha256, pad, fail } from './util.js';

defineSchema('receipts', 1, `
CREATE TABLE IF NOT EXISTS receipt_seq (ticket TEXT PRIMARY KEY, next INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS receipts (
  ticket TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, kind TEXT NOT NULL,
  org TEXT, actor TEXT NOT NULL, at TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 1,
  command TEXT, summary TEXT NOT NULL DEFAULT '', digest TEXT,
  meta TEXT NOT NULL DEFAULT '{}', scope TEXT NOT NULL DEFAULT '{}', origin TEXT NOT NULL DEFAULT 'v4', note TEXT,
  PRIMARY KEY (ticket, id)
);
CREATE INDEX IF NOT EXISTS receipts_kind ON receipts (ticket, kind);
`);

export const KINDS = ['soql', 'apex-run', 'apex-test', 'retrieve', 'backup', 'deploy', 'parity', 'brain', 'doc', 'browser', 'file', 'analyzer', 'canary', 'describe',
  // added in 0.4
  'record-read', 'ui-journey', 'deploy-job', 'flow-version', 'scope', 'human', 'snapshot', 'answer', 'jest', 'diff'];

export const evidenceDir = (root, key) => path.join(layout(root).ticketDir(key), 'evidence');
const indexFile = (root, key) => path.join(evidenceDir(root, key), 'index.json');
const payloadFile = (root, key, id) => path.join(evidenceDir(root, key), `${id}.json`);
const db = (root) => openStore(root).use('receipts');

const toItem = (r) => ({
  id: r.id, kind: r.kind, org: r.org, actor: r.actor, at: r.at, ok: r.ok === 1, command: r.command, summary: r.summary, sha256: r.digest,
  meta: JSON.parse(r.meta), status: r.status, scope: JSON.parse(r.scope), origin: r.origin,
});

function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

/** Every usable receipt of a ticket, oldest first. Reserved and void ones are not listed. */
export function listReceipts(root, key, { all = false } = {}) {
  if (!hasStore(root)) return readJson(indexFile(root, key), []).map((e) => ({ ...e, status: 'legacy', origin: 'v3', scope: {} }));
  const rows = db(root).all(`SELECT * FROM receipts WHERE ticket = ? ${all ? '' : "AND status IN ('committed', 'legacy')"} ORDER BY CAST(SUBSTR(id, 2) AS INTEGER)`, key);
  return rows.map(toItem);
}
export const getReceipt = (root, key, id) => listReceipts(root, key, { all: true }).find((e) => e.id === id);
export const readPayload = (root, key, id) => readJson(payloadFile(root, key, id));

/** Faults a test can switch on: ORGTOMO_FAULT="receipt:payload" makes the payload write fail once the number is reserved. */
const fault = (name) => (process.env.ORGTOMO_FAULT || '').split(',').includes(name);

/**
 * Record one observation.
 * @param {string} root
 * @param {string} key ticket key
 * @param {{kind: string, org?: string, command?: string, summary: string, ok?: boolean, actor?: string, meta?: object, payload?: unknown, scope?: object}} entry
 * @returns {object} the stored receipt (with id)
 */
export function addReceipt(root, key, entry) {
  if (!KINDS.includes(entry.kind)) fail(`Unknown evidence kind "${entry.kind}".`);
  // Evidence belongs to a ticket that exists. A key that is not one (a typo, another letter case, a path) gets no receipt and no folder.
  if (!TICKET_KEY.test(String(key ?? ''))) fail(`"${key}" is not a ticket key (ABC-123). No evidence was recorded.`, 'BAD_KEY');
  if (!ticketExists(root, key)) fail(`There is no ticket ${key} in this workspace. No evidence was recorded. Open it first: orgtomo ticket open ${key}`, 'NO_TICKET');
  const s = db(root);
  const at = nowIso();
  const actor = entry.actor || 'engine';
  // 1. reserve
  const id = s.tx(() => {
    const seq = s.get('SELECT next FROM receipt_seq WHERE ticket = ?', key);
    const n = seq ? Number(seq.next) : 1 + Number(s.get("SELECT COALESCE(MAX(CAST(SUBSTR(id, 2) AS INTEGER)), 0) AS n FROM receipts WHERE ticket = ?", key).n);
    s.run('INSERT INTO receipt_seq (ticket, next) VALUES (?, ?) ON CONFLICT (ticket) DO UPDATE SET next = excluded.next', key, n + 1);
    const rid = `E${pad(n)}`;
    s.run("INSERT INTO receipts (ticket, id, status, kind, org, actor, at, ok, command, summary, meta, scope) VALUES (?, ?, 'reserved', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      key, rid, entry.kind, entry.org || null, actor, at, entry.ok === false ? 0 : 1, entry.command || null, entry.summary || '', JSON.stringify(entry.meta || {}), JSON.stringify(entry.scope || {}));
    return rid;
  });
  // 2. payload
  const payload = entry.payload ?? null;
  const digest = sha256(JSON.stringify(payload));
  const item = { id, kind: entry.kind, org: entry.org || null, actor, at, ok: entry.ok !== false, command: entry.command || null, summary: entry.summary || '', sha256: digest, meta: entry.meta || {} };
  try {
    if (fault('receipt:payload')) throw new Error('simulated failure while saving the payload');
    writeFileAtomic(payloadFile(root, key, id), JSON.stringify({ ...item, scope: entry.scope || {}, payload }, null, 2) + '\n');
  } catch (e) {
    s.tx(() => s.run("UPDATE receipts SET status = 'void', note = ? WHERE ticket = ? AND id = ?", `payload not saved: ${e.message}`.slice(0, 300), key, id));
    fail(`Receipt ${id} could not be saved (${e.message}). The number ${id} is not used again and proves nothing. Run the check again.`, 'RECEIPT_NOT_SAVED');
  }
  // 3. commit, and write the list the vault shows (inside the transaction, so two writers cannot drop each other's line)
  s.tx(() => {
    s.run("UPDATE receipts SET status = 'committed', digest = ? WHERE ticket = ? AND id = ? AND status = 'reserved'", digest, key, id);
    writeIndex(root, key);
  });
  return { ...item, status: 'committed', scope: entry.scope || {}, origin: 'v4' };
}

/** The list of receipts as a file, for people and tools that read the vault. Not an input: the store is. */
function writeIndex(root, key) {
  const rows = db(root).all("SELECT * FROM receipts WHERE ticket = ? AND status IN ('committed', 'legacy') ORDER BY CAST(SUBSTR(id, 2) AS INTEGER)", key).map(toItem)
    .map(({ id, kind, org, actor, at, ok, command, summary, sha256: d, meta }) => ({ id, kind, org, actor, at, ok, command, summary, sha256: d, meta }));
  writeFileAtomic(indexFile(root, key), JSON.stringify(rows, null, 2) + '\n');
}

/**
 * Can this receipt stand behind a claim? It must be committed (or legacy), and
 * its payload file must exist and still carry the digest that was recorded.
 * @returns {{ok: boolean, reason?: string, receipt?: object}}
 */
export function verifyReceipt(root, key, id) {
  const r = getReceipt(root, key, id);
  if (!r) return { ok: false, reason: `${id} is not in the ledger` };
  if (r.status === 'reserved') return { ok: false, reason: `${id} was started but never completed`, receipt: r };
  if (r.status === 'void') return { ok: false, reason: `${id} is void: it was not saved`, receipt: r };
  const f = payloadFile(root, key, id);
  if (!exists(f)) return { ok: false, reason: r.meta?.retention ? `the saved result of ${id} was removed by retention on ${String(r.meta.retention.removed_at).slice(0, 10)}; observe again` : `the saved result of ${id} is missing`, receipt: r };
  let body;
  try { body = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return { ok: false, reason: `the saved result of ${id} cannot be read`, receipt: r }; }
  if (body.id !== id) return { ok: false, reason: `the file of ${id} holds another receipt (${body.id})`, receipt: r };
  if (sha256(JSON.stringify(body.payload ?? null)) !== r.sha256) return { ok: false, reason: `the saved result of ${id} was changed after it was recorded`, receipt: r };
  return { ok: true, receipt: r, payload: body.payload ?? null };
}

/** Reserved receipts older than `minutes` become void: the process that reserved them is gone. */
export function reconcileReceipts(root, { minutes = 10 } = {}) {
  if (!hasStore(root)) return { voided: 0 };
  const s = db(root);
  const cut = new Date(new Date(nowIso()).getTime() - minutes * 60_000).toISOString();
  const r = s.tx(() => s.run("UPDATE receipts SET status = 'void', note = 'reserved and never completed' WHERE status = 'reserved' AND at < ?", cut));
  return { voided: Number(r.changes) };
}

/** Copy the receipts of an Orgtomo 0.3 ticket into a store, with their numbers. Used by the migration only. */
export function importLegacyReceipts(store, key, index, { hasPayload }) {
  store.use('receipts');
  let max = 0;
  const seen = new Set();
  const out = { imported: 0, collisions: [], without_payload: [] };
  for (const e of index) {
    if (seen.has(e.id)) { out.collisions.push(e.id); continue; }
    seen.add(e.id);
    const n = Number(String(e.id).slice(1)) || 0;
    if (n > max) max = n;
    const ok = hasPayload(e.id);
    if (!ok) out.without_payload.push(e.id);
    store.run('INSERT INTO receipts (ticket, id, status, kind, org, actor, at, ok, command, summary, digest, meta, scope, origin, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      key, e.id, ok ? 'legacy' : 'void', e.kind, e.org || null, e.actor || 'engine', e.at, e.ok === false ? 0 : 1, e.command || null, e.summary || '', e.sha256 || null,
      JSON.stringify(e.meta || {}), JSON.stringify({ mapping: 'LEGACY' }), 'v3', ok ? null : 'legacy receipt without a payload file');
    out.imported += 1;
  }
  store.run('INSERT INTO receipt_seq (ticket, next) VALUES (?, ?) ON CONFLICT (ticket) DO UPDATE SET next = excluded.next', key, max + 1);
  return out;
}
