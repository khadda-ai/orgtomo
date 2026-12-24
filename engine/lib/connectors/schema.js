// Tables of the source adapters, and the small helpers every part of them uses.
//
//   connector_sources   one row per bound source: which account, which containers
//                       (channels, labels, tracker projects, note folders), for
//                       which project, with which approved retention
//   connector_batches   one row per accepted hand-over, so that the same one
//                       handed over twice is recognised
//   connector_items     one row per item and revision: where it came from, who
//                       may see it, when it happened, when it expires
//   connector_derived   what was made from an item (a meeting note, a file, a
//                       proposal), so that it can be removed with the item
//
// The body text of an item is never in these tables. It lives in a file with
// an end date (see text.js).
import { defineSchema, openStore, hasStore } from '../store.js';
import { sha256, nowIso } from '../util.js';

defineSchema('connectors', 1, `
CREATE TABLE IF NOT EXISTS connector_sources (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, project_id TEXT NOT NULL, account_key TEXT NOT NULL, account_label TEXT NOT NULL,
  binding TEXT NOT NULL, binding_key TEXT NOT NULL, retention TEXT NOT NULL, status TEXT NOT NULL, cursor TEXT,
  label TEXT NOT NULL DEFAULT '', bound_by TEXT NOT NULL, bound_via TEXT NOT NULL, bound_at TEXT NOT NULL,
  revoked_at TEXT, revoked_reason TEXT
);
CREATE INDEX IF NOT EXISTS connector_sources_kind ON connector_sources (kind, status);
CREATE TABLE IF NOT EXISTS connector_batches (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, batch_key TEXT NOT NULL, cursor_before TEXT, cursor_after TEXT NOT NULL,
  fetched_at TEXT NOT NULL, imported_at TEXT NOT NULL, via TEXT NOT NULL, actor TEXT, result TEXT NOT NULL,
  UNIQUE (source_id, batch_key)
);
CREATE TABLE IF NOT EXISTS connector_items (
  source_id TEXT NOT NULL, item_id TEXT NOT NULL, revision TEXT NOT NULL, container TEXT NOT NULL, url TEXT, title TEXT,
  event_time TEXT NOT NULL, updated_at TEXT NOT NULL, imported_at TEXT NOT NULL, author TEXT, acl TEXT NOT NULL,
  provenance TEXT NOT NULL, fields TEXT NOT NULL DEFAULT '{}', digest TEXT NOT NULL, status TEXT NOT NULL, expires_at TEXT,
  tickets TEXT NOT NULL DEFAULT '[]', flags TEXT NOT NULL DEFAULT '[]', removed_at TEXT, removed_reason TEXT,
  PRIMARY KEY (source_id, item_id, revision)
);
CREATE INDEX IF NOT EXISTS connector_items_status ON connector_items (source_id, item_id, status);
CREATE TABLE IF NOT EXISTS connector_derived (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, item_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL,
  created_at TEXT NOT NULL, removed_at TEXT, note TEXT,
  UNIQUE (source_id, item_id, kind, ref)
);
`);

export const db = (root) => openStore(root).use('connectors');
export const hasConnectorStore = (root) => hasStore(root);

/** JSON with sorted keys: one text for one value, whatever order its keys were written in. */
export const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
export const digestOf = (v) => sha256(canonical(v));

/** An account is compared by this key, never by how it is written for people. */
export const accountKey = (account) => sha256(String(account).trim().toLowerCase());

const parse = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };

/** A stored source as the rest of the engine sees it. */
export const sourceRow = (r, projectId) => (r ? {
  id: r.id, kind: r.kind, project: r.project_id, account: r.account_label, binding: parse(r.binding, {}), retention: parse(r.retention, { mode: 'ephemeral' }),
  status: r.status, cursor: r.cursor, label: r.label, bound_by: r.bound_by, bound_via: r.bound_via, bound_at: r.bound_at,
  ...(r.revoked_at ? { revoked_at: r.revoked_at, revoked_reason: r.revoked_reason } : {}),
  ...(projectId && r.project_id !== projectId ? { foreign: true } : {}),
} : null);

/** A stored item as the rest of the engine sees it. */
export const itemRow = (r, retentionMode) => (r ? {
  source: r.source_id, id: r.item_id, revision: r.revision, container: r.container, url: r.url, title: r.title,
  event_time: r.event_time, updated_at: r.updated_at, imported_at: r.imported_at, author: parse(r.author, null), acl: parse(r.acl, {}),
  provenance: parse(r.provenance, {}), fields: parse(r.fields, {}), digest: r.digest, status: r.status,
  retention: { mode: retentionMode || parse(r.provenance, {}).retention || 'ephemeral', expires_at: r.expires_at },
  tickets: parse(r.tickets, []), flags: parse(r.flags, []),
  ...(r.removed_at ? { removed_at: r.removed_at, removed_reason: r.removed_reason } : {}),
} : null);

/** The source row as stored (with the keys used for matching), or null. */
export const rawSource = (root, id) => (hasStore(root) ? db(root).get('SELECT * FROM connector_sources WHERE id = ?', String(id)) : null);

/** The current row of one item (the revision in force, not past its end date), or null. */
export const currentItem = (root, sourceId, itemId) => (hasStore(root) ? db(root).get("SELECT * FROM connector_items WHERE source_id = ? AND item_id = ? AND status = 'current' AND expires_at > ?", String(sourceId), String(itemId), nowIso()) || null : null);
