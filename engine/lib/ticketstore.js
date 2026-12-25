// Ticket state. The workspace store is the authority: a ticket changes only
// inside a transaction that checks its revision, so two commands that started
// from the same state can never both win. The JSON file under .orgtomo/state/
// is written after every change for the panel, the pages and anyone who reads
// state with a text tool. It is never read back as input.
//
// A workspace made by Orgtomo 0.3 that is not migrated yet can be read (from
// its JSON files) and cannot be changed.
import fs from 'node:fs';
import path from 'node:path';
import { layout } from './paths.js';
import { defineSchema, openStore, hasStore } from './store.js';
import { exists, readJson, fail } from './util.js';

defineSchema('tickets', 1, `
CREATE TABLE IF NOT EXISTS tickets (
  key TEXT PRIMARY KEY, rev INTEGER NOT NULL, state TEXT NOT NULL, status TEXT NOT NULL, stage TEXT NOT NULL,
  updated_at TEXT NOT NULL, origin TEXT NOT NULL DEFAULT 'v4'
);
CREATE TABLE IF NOT EXISTS ticket_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, rev INTEGER NOT NULL, at TEXT NOT NULL, event TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS ticket_events_key ON ticket_events (key, seq);
`);

const db = (root) => openStore(root).use('tickets');
const fromRow = (r) => ({ ...JSON.parse(r.state), rev: Number(r.rev) });

/** @returns {object|null} the ticket with its revision, or null */
export function readTicket(root, key) {
  if (!hasStore(root)) { const f = layout(root).ticketState(key); return exists(f) ? { ...readJson(f), legacy: true } : null; }
  const r = db(root).get('SELECT state, rev FROM tickets WHERE key = ?', key);
  return r ? fromRow(r) : null;
}
export function readTickets(root) {
  if (!hasStore(root)) {
    const dir = layout(root).ticketsState;
    return exists(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => ({ ...readJson(path.join(dir, f)), legacy: true })) : [];
  }
  return db(root).all('SELECT state, rev FROM tickets ORDER BY key').map(fromRow);
}
export const ticketExists = (root, key) => readTicket(root, key) !== null;

/**
 * Save a ticket. `t.rev` is the revision the caller read; if the store holds
 * another one, somebody else changed the ticket in between and nothing is saved.
 * @param {object} [event] also written to the ordered event log of the ticket
 */
export function writeTicket(root, t, event) {
  const s = db(root);
  const { rev: expected = 0, legacy, ...state } = t;
  const next = s.tx(() => {
    const row = s.get('SELECT rev FROM tickets WHERE key = ?', t.key);
    const have = row ? Number(row.rev) : 0;
    if (have !== Number(expected)) fail(`Ticket ${t.key} was changed by another command while this one was working (it read revision ${expected}, the store has ${have}). Nothing was saved. Ask again what to do: orgtomo next ${t.key}`, 'CONFLICT');
    const rev = have + 1;
    const body = JSON.stringify(state);
    if (row) s.run('UPDATE tickets SET rev = ?, state = ?, status = ?, stage = ?, updated_at = ? WHERE key = ?', rev, body, String(t.status), String(t.stage), String(t.updated_at || ''), t.key);
    else s.run('INSERT INTO tickets (key, rev, state, status, stage, updated_at) VALUES (?, ?, ?, ?, ?, ?)', t.key, rev, body, String(t.status), String(t.stage), String(t.updated_at || ''));
    if (event) s.run('INSERT INTO ticket_events (key, rev, at, event, data) VALUES (?, ?, ?, ?, ?)', t.key, rev, String(event.at || t.updated_at || ''), String(event.event || 'saved'), JSON.stringify(event));
    return rev;
  });
  t.rev = next;
  project(root, { ...state, rev: next });
  return t;
}

/** Write the read model of one ticket. */
function project(root, state) {
  const f = layout(root).ticketState(state.key);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, f);
}

/** The ordered events of a ticket as the store recorded them. */
export const ticketEvents = (root, key) => (hasStore(root) ? db(root).all('SELECT seq, rev, at, event, data FROM ticket_events WHERE key = ? ORDER BY seq', key).map((r) => ({ seq: Number(r.seq), rev: Number(r.rev), at: r.at, event: r.event, ...JSON.parse(r.data) })) : []);

/** Put tickets of Orgtomo 0.3 into a store as they are. Used by the migration only. */
export function importLegacyTicket(store, state) {
  store.use('tickets');
  store.run("INSERT INTO tickets (key, rev, state, status, stage, updated_at, origin) VALUES (?, 1, ?, ?, ?, ?, 'v3')", state.key, JSON.stringify(state), String(state.status), String(state.stage), String(state.updated_at || ''));
  for (const h of state.history || []) store.run('INSERT INTO ticket_events (key, rev, at, event, data) VALUES (?, 1, ?, ?, ?)', state.key, String(h.at || ''), String(h.event || 'event'), JSON.stringify({ ...h, legacy: true }));
}
