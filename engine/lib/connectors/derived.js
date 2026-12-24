// What was made from an imported item. Whoever writes something that rests on
// an item (a meeting note in the vault, a file, a proposal) says so here. When
// the item is deleted at its source, or its source is revoked, everything in
// this list goes with it.
//
//   file       a file inside this workspace
//   meeting    a meeting note stored by meetings.js (the id of the meeting)
//   proposal   a proposed change of acceptance criteria (the id of the proposal)
import { db, hasConnectorStore } from './schema.js';
import fs from 'node:fs';
import path from 'node:path';
import { assertInside, inside } from '../scope.js';
import { rel } from '../paths.js';
import { nowIso, fail } from '../util.js';

export const DERIVED_KINDS = ['file', 'meeting', 'proposal'];

/**
 * A file the engine may remove together with an item: a plain file in a ticket
 * folder or in the work folder of this workspace. Never configuration, engine
 * state, source or a folder.
 */
export function removableFile(root, ref) {
  if (!inside(root, ref)) return false;
  const r = rel(root, ref);
  if (!/^(vault\/tickets\/[^/]+\/.+|work\/.+)$/.test(r) || r.split('/').includes('..')) return false;
  const abs = path.resolve(root, ref);
  try { return !fs.existsSync(abs) || fs.lstatSync(abs).isFile(); } catch { return false; }
}

/**
 * Record that something was made from an item.
 * @param {string} root
 * @param {{source: string, item: string, kind: 'file'|'meeting'|'proposal', ref: string}} d
 */
export function registerDerived(root, { source, item, kind, ref }) {
  if (!DERIVED_KINDS.includes(kind)) fail(`Unknown kind of derived record "${kind}". Kinds: ${DERIVED_KINDS.join(', ')}.`, 'BAD_DERIVED');
  const s = db(root);
  const known = s.get("SELECT 1 AS x FROM connector_items WHERE source_id = ? AND item_id = ? AND status IN ('current', 'expired', 'held') LIMIT 1", String(source), String(item));
  if (!known) fail(`Item ${item} of source ${source} is not known here (never received, deleted or revoked). Nothing can be recorded as made from it.`, 'UNKNOWN_ITEM');
  const where = kind === 'file' ? rel(root, assertInside(root, String(ref), 'derived file')) : String(ref);
  if (kind === 'file' && !removableFile(root, where)) fail(`"${where}" cannot be recorded as made from an item. Only a plain file in a ticket folder (vault/tickets/<KEY>/...) or in work/ can; configuration, engine state, source and folders cannot.`, 'BAD_DERIVED');
  s.tx(() => s.run('INSERT INTO connector_derived (source_id, item_id, kind, ref, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (source_id, item_id, kind, ref) DO UPDATE SET removed_at = NULL, note = NULL', String(source), String(item), kind, where, nowIso()));
  return { source, item, kind, ref: where };
}

/** Derived records that still stand, for one item or for a whole source. */
export const derivedOf = (root, sourceId, itemId = null) => (hasConnectorStore(root)
  ? db(root).all(`SELECT id, source_id AS source, item_id AS item, kind, ref FROM connector_derived WHERE source_id = ? ${itemId === null ? '' : 'AND item_id = ?'} AND removed_at IS NULL ORDER BY id`, ...[sourceId, itemId].filter((x) => x !== null))
  : []);

/** Where a derived record came from (for a proposal or a meeting that wants to show its source). */
export const sourceOfDerived = (root, kind, ref) => (hasConnectorStore(root) ? db(root).get('SELECT source_id AS source, item_id AS item, removed_at FROM connector_derived WHERE kind = ? AND ref = ? ORDER BY id DESC LIMIT 1', kind, String(ref)) || null : null);

export function markDerivedRemoved(root, id, note) {
  const s = db(root);
  s.tx(() => s.run('UPDATE connector_derived SET removed_at = ?, note = ? WHERE id = ?', nowIso(), String(note || '').slice(0, 300), id));
}
