// Source adapters: how outside material (tracker items, meeting notes, mail,
// chat, exported files) reaches a project, read-only.
//
// The engine has no network client and must not get one. A host's read tool,
// or a file of the owner, hands the engine a "hand-over": a JSON document in
// one fixed shape (spec/schemas/import-batch.schema.json). This module checks
// it against a binding and stores what it may keep.
//
//   binding    a person binds one source to this project by ids: which account
//              and which places in it (channels, labels, tracker projects,
//              note folders). A name is never a link.
//   hand-over  names the source, the account that read it, a cursor and the
//              items. The same hand-over twice changes nothing.
//   item       kept with its revision, where it came from, who may see it,
//              when it happened and until when it may be kept. Of an item that
//              only some people may see, nothing but that is kept: no title,
//              no text.
//   text       short-lived by default (see text.js); the owner can approve a
//              period per source
//   removal    an item deleted at its source, an item the owner removes and a
//              revoked account lose their text, their title and everything
//              that was made from them. A removed revision never comes back.
//
// Nothing here sends, comments, edits or labels. See outbound.js.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openStore, hasStore, newId } from '../store.js';
import { projectOf } from '../scope.js';
import { validateContract } from '../schema.js';
import { redactInside } from '../mask.js';
import { nowIso, now, uniq, fail } from '../util.js';
import { adapter, describeAdapters } from './adapters/index.js';
import { db, canonical, digestOf, accountKey, sourceRow, itemRow, rawSource } from './schema.js';
import { putText, getText, dropText, dropSourceText, sweepText } from './text.js';
import { registerDerived, derivedOf, markDerivedRemoved, removableFile } from './derived.js';
import { assertReadTool, POLICY } from './outbound.js';
import { scanInstructions, UNTRUSTED_NOTICE } from './untrusted.js';
import { removeMeeting } from '../meetings.js';
import { withdrawBySource } from '../intent.js';

export { registerDerived, describeAdapters };
export const VERSION = 'orgtomo.import/1';
const TICKET_KEYS = /\b[A-Z][A-Z0-9_]*-[0-9]+\b/g;
const GONE = ['deleted', 'removed', 'revoked'];
const LIVE = ['current', 'expired', 'held'];
const MAX_FIELDS = 20;
const MAX_FIELD_LENGTH = 200;

export const enabled = (cfg) => cfg.features.connectors?.enabled === true;
const requireOn = (cfg) => enabled(cfg) || fail('Source adapters are switched off (features.yaml: connectors.enabled).', 'FEATURE_OFF');
const ephemeralMinutes = (cfg) => Math.max(1, Number(cfg.features.connectors?.ephemeral_minutes ?? 60));
const maxDays = (cfg) => Math.max(1, Number(cfg.features.connectors?.max_retention_days ?? 30));
const plus = (ms) => new Date(now().getTime() + ms).toISOString();
const expiryFor = (retention) => (retention.mode === 'days' ? plus(retention.days * 86_400_000) : plus(retention.minutes * 60_000));
const myProject = (root) => projectOf(root).projectId;

// ------------------------------------------------------------------ sources

export const listSources = (root) => (hasStore(root) ? db(root).all('SELECT * FROM connector_sources ORDER BY bound_at, id').map((r) => sourceRow(r, myProject(root))) : []);
export const getSource = (root, id) => { const r = rawSource(root, id); return r ? sourceRow(r, myProject(root)) : null; };

/**
 * Bind one source to this project. A human action.
 * @param {string} root
 * @param {object} cfg
 * @param {string} kind jira | json-file | tracker | notes | gmail | slack
 * @param {object} fields what the kind needs (see `orgtomo connectors kinds`), plus an optional label for people
 * @param {{by?: string, source?: string}} who
 */
export function bindSource(root, cfg, kind, fields = {}, { by = 'human', source = 'terminal' } = {}) {
  requireOn(cfg);
  const a = adapter(kind);
  const { label = '', ...rest } = fields;
  const binding = a.binding(rest, { root, cfg });
  const account = a.account(binding);
  const key = accountKey(`${kind}|${account}`);
  openStore(root, { create: true });
  const s = db(root);
  const project = myProject(root);
  const kept = maskAddresses(binding, cfg);
  const retention = { mode: 'ephemeral', minutes: ephemeralMinutes(cfg) };
  const id = s.tx(() => {
    const have = s.get("SELECT id FROM connector_sources WHERE kind = ? AND account_key = ? AND project_id = ? AND status = 'active'", kind, key, project);
    if (have) fail(`This ${kind} account is already bound to this project as ${have.id}. Revoke that source first if it should be bound in another way: orgtomo human source-revoke ${have.id} <reason>`, 'ALREADY_BOUND');
    const sid = newId('src');
    s.run("INSERT INTO connector_sources (id, kind, project_id, account_key, account_label, binding, binding_key, retention, status, label, bound_by, bound_via, bound_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)",
      sid, kind, project, key, shown(String(account), cfg), JSON.stringify(kept), digestOf(binding), JSON.stringify(retention), String(label).trim().slice(0, 120), by, source, nowIso());
    return sid;
  });
  return getSource(root, id);
}
/** An address is kept masked: the account is matched by its key, never by this text. Ids are kept as they are. */
const shown = (text, cfg) => (text.includes('@') ? redactInside(text, cfg.safety) : text);
const maskAddresses = (binding, cfg) => Object.fromEntries(Object.entries(binding).map(([k, v]) => [k, typeof v === 'string' ? shown(v, cfg) : v]));

/** A source this workspace holds, whoever bound it. Removing what it holds is always allowed. */
const knownSource = (root, id) => rawSource(root, id) || fail(`No source ${id} in this project. A source is named by its id (src_...); its label finds nothing. See: orgtomo connectors sources`, 'UNKNOWN_SOURCE');
/** A source of this project: only such a source takes a hand-over or a new retention period. */
function ownSource(root, id) {
  const r = knownSource(root, id);
  if (r.project_id !== myProject(root)) fail(`Source ${r.id} was bound in another project. It cannot be used here. Bind the source again in this project.`, 'WRONG_PROJECT');
  return r;
}

/**
 * Change how long the text of a source may be kept. A human action.
 * @param {{mode: 'ephemeral'|'days', days?: number}} wanted
 */
export function setRetention(root, cfg, id, wanted = {}, { by = 'human' } = {}) {
  requireOn(cfg);
  const r = ownSource(root, id);
  if (r.status !== 'active') fail(`Source ${id} is revoked.`, 'SOURCE_REVOKED');
  let retention;
  if (wanted.mode === 'ephemeral') retention = { mode: 'ephemeral', minutes: ephemeralMinutes(cfg) };
  else if (wanted.mode === 'days') {
    const days = Number(wanted.days);
    if (!Number.isInteger(days) || days < 1) fail('Give the period in whole days: days=14.', 'BAD_RETENTION');
    if (days > maxDays(cfg)) fail(`${days} days is longer than this workspace allows (features.yaml: connectors.max_retention_days = ${maxDays(cfg)}).`, 'RETENTION_TOO_LONG');
    retention = { mode: 'days', days, approved_by: by, approved_at: nowIso() };
  } else fail('Retention is "ephemeral" (the default: text is kept for a short time only) or days=<number>.', 'BAD_RETENTION');
  const s = db(root);
  const limit = expiryFor(retention);
  s.tx(() => {
    s.run('UPDATE connector_sources SET retention = ? WHERE id = ?', JSON.stringify(retention), id);
    // A shorter period also applies to what is already here. A longer one applies to what comes in from now on.
    for (const row of s.all("SELECT item_id, revision, expires_at FROM connector_items WHERE source_id = ? AND status IN ('current', 'held') AND expires_at > ?", id, limit)) {
      s.run('UPDATE connector_items SET expires_at = ? WHERE source_id = ? AND item_id = ? AND revision = ?', limit, id, row.item_id, row.revision);
      const text = getText(root, id, row.item_id, row.revision);
      if (text !== null) putText(root, id, row.item_id, row.revision, text, limit);
    }
  });
  purgeExpired(root);
  return getSource(root, id);
}

/**
 * Revoke a source: the account was disconnected, or should no longer feed this
 * project. Nothing more is accepted from it, and what came from it is removed.
 * A human action. It also works on a source that a copied workspace brought
 * along from another project.
 */
export function revokeSource(root, cfg, id, { reason, by = 'human' } = {}) {
  const r = knownSource(root, id);
  const why = String(reason || '').trim() || fail('Say why the source is revoked.', 'NO_REASON');
  if (r.status === 'revoked') return { ...getSource(root, id), removed: { items: 0, derived: [] } };
  const s = db(root);
  const items = s.all(`SELECT DISTINCT item_id FROM connector_items WHERE source_id = ? AND status IN (${LIVE.map((x) => `'${x}'`).join(', ')})`, id).map((x) => x.item_id);
  // First what the store itself holds, so that a problem with one derived file can never leave the source in use.
  s.tx(() => {
    wipe(s, 'revoked', why, 'source_id = ?', [id]);
    s.run("UPDATE connector_sources SET status = 'revoked', revoked_at = ?, revoked_reason = ? WHERE id = ?", nowIso(), redactInside(why, cfg.safety).slice(0, 300), id);
  });
  dropSourceText(root, id);
  const derived = removeDerived(root, cfg, id, null, `the source ${id} was revoked`);
  return { ...getSource(root, id), revoked_by: by, removed: { items: items.length, derived } };
}

/** Clear what an item held and mark why it is gone. The row stays as a marker, so that an old hand-over cannot bring the item back. */
function wipe(s, status, reason, where, args) {
  s.run(`UPDATE connector_items SET status = ?, title = NULL, author = NULL, url = NULL, fields = '{}', flags = '[]', removed_at = ?, removed_reason = ? WHERE ${where} AND status NOT IN ('deleted', 'removed', 'revoked')`, status, nowIso(), String(reason).slice(0, 300), ...args);
}

// ------------------------------------------------------------------ hand-over

/**
 * Is the hand-over signed by the system the source is bound to? The check uses
 * the public key the owner gave to the binding, so nobody who relays a file can
 * make a signature that passes: not with a key of their own, and not by
 * changing their environment.
 */
function verifySignature(batch, binding, { ownerImported, needed }) {
  if (!batch.signature) {
    if (needed && !ownerImported) fail('This kind of source takes a hand-over only when it is signed by the system that exported it, or when the owner brings the file in: orgtomo human import-file <source id> <file>', 'NOT_OWNER_IMPORTED');
    return false;
  }
  if (!binding.public_key) {
    if (needed && !ownerImported) fail('The hand-over is signed, but this source was bound without a public key, so the signature cannot be checked. Bind the source with public_key=<the public key of the exporting system>, or let the owner bring the file in.', 'NO_SIGNING_KEY');
    return false;
  }
  const { signature, ...rest } = batch;
  let ok = false;
  if (signature.alg === 'ed25519') {
    try { ok = crypto.verify(null, Buffer.from(canonical(rest)), crypto.createPublicKey({ key: Buffer.from(binding.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(String(signature.value), 'base64')); } catch { ok = false; }
  }
  if (!ok) fail('The signature does not fit the hand-over: it was not made by the system this source is bound to, or the content was changed after signing. (A signature is ed25519, made over the hand-over with sorted keys.) Nothing was stored.', 'BAD_SIGNATURE');
  return true;
}

const isoTime = (v, what, id) => { const t = Date.parse(String(v)); if (Number.isNaN(t)) fail(`Item ${id}: ${what} is not a time (use ISO 8601, for example 2026-03-02T09:00:00Z).`, 'BAD_CONTRACT'); return new Date(t).toISOString(); };

/** The small validator does not report a field named like a built-in ("constructor"). A hand-over has no use for such a name. */
const BUILT_IN = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'toLocaleString', 'isPrototypeOf', 'propertyIsEnumerable']);
function plainKeys(v, at = 'the hand-over') {
  if (Array.isArray(v)) { v.forEach((x) => plainKeys(x, at)); return; }
  if (!v || typeof v !== 'object') return;
  for (const [k, x] of Object.entries(v)) { if (BUILT_IN.has(k)) fail(`${at} has a field named "${k}". That is not a field of a hand-over.`, 'BAD_CONTRACT'); plainKeys(x, at); }
}

/** Reduce one handed-over item to what is stored: free text masked, times normalised, links to tickets found. */
function prepareItem(a, binding, raw, cfg) {
  const refusal = a.checkItem(raw, binding);
  if (refusal) fail(`${refusal.why} Nothing of this hand-over was stored.`, refusal.refuse);
  if (raw.acl.visibility === 'restricted' && !(raw.acl.principals || []).length) fail(`Item ${raw.id}: a restricted item must list who may see it (acl.principals).`, 'BAD_CONTRACT');
  const prepared = a.prepare ? a.prepare(raw, binding) : { item: raw, body_dropped: false };
  const it = prepared.item;
  const clean = (v) => (typeof v === 'string' ? redactInside(v, cfg.safety) : v);
  const fields = {};
  if (Object.keys(it.fields || {}).length > MAX_FIELDS) fail(`Item ${raw.id}: at most ${MAX_FIELDS} fields. Fields are short facts (a status, a label), not content.`, 'BAD_CONTRACT');
  for (const [k, v] of Object.entries(it.fields || {})) {
    if (!['string', 'number', 'boolean'].includes(typeof v)) fail(`Item ${raw.id}: the field "${k}" must be a text, a number or true/false.`, 'BAD_CONTRACT');
    if (typeof v === 'string' && v.length > MAX_FIELD_LENGTH) fail(`Item ${raw.id}: the field "${k}" is longer than ${MAX_FIELD_LENGTH} characters. A field is a short fact; the content of an item goes into "text", which is short-lived.`, 'BAD_CONTRACT');
    fields[k] = clean(v);
  }
  let title = it.title === undefined || it.title === null ? null : clean(String(it.title)).slice(0, 300);
  let text = typeof it.text === 'string' && it.text.length ? clean(it.text) : null;
  let author = it.author ? { ...(it.author.id ? { id: String(it.author.id) } : {}), ...(it.author.name ? { name: clean(String(it.author.name)) } : {}) } : null;
  const event_time = isoTime(it.event_time, 'event_time', raw.id);
  const updated_at = isoTime(it.updated_at, 'updated_at', raw.id);
  const acl = { visibility: raw.acl.visibility, ...(raw.acl.principals ? { principals: raw.acl.principals.map(String) } : {}), ...(raw.acl.member === undefined ? {} : { member: raw.acl.member }) };
  const said = (it.tickets || []).filter((k) => /^[A-Z][A-Z0-9_]*-[0-9]+$/.test(String(k)));
  const tickets = uniq([...said, ...(a.tickets ? a.tickets(it) : []), ...(`${title || ''}\n${text || ''}`.match(TICKET_KEYS) || [])]).sort();
  let flags = scanInstructions(`${title || ''}\n${text || ''}`).length ? ['reads-like-an-instruction'] : [];
  const digest = digestOf({ id: String(it.id), revision: String(it.revision), container: String(it.container), title, text, fields, acl, event_time, updated_at });
  // An item only some people may see: the engine keeps that it exists and for which ticket, and nothing of what it says.
  const open = acl.visibility === 'bound';
  if (!open) { title = null; text = null; author = null; flags = []; }
  return {
    id: String(it.id), revision: String(it.revision), container: String(it.container), url: it.url ? String(it.url).slice(0, 500) : null, title, text, author, fields: open ? fields : {}, acl, event_time, updated_at, tickets, flags,
    deleted: it.deleted === true, digest, body_dropped: prepared.body_dropped === true, not_kept: !open,
  };
}

/**
 * Take one hand-over. All of it is checked before any of it is stored: a
 * hand-over with one item from outside the binding stores nothing.
 * @param {string} root
 * @param {object} cfg
 * @param {object} batch the hand-over (contract "import-batch")
 * @param {{actor?: string|null, ownerImported?: boolean, fileDigest?: string|null}} how who relays it; ownerImported only from the human door
 * @returns {object} counts of what happened, and the cursor now stored
 */
export function importBatch(root, cfg, batch, { actor = null, ownerImported = false, fileDigest = null } = {}) {
  requireOn(cfg);
  if (!batch || typeof batch !== 'object' || Array.isArray(batch)) fail('Give the hand-over as one JSON object.', 'BAD_CONTRACT');
  if (batch.schema !== VERSION) fail(`This hand-over says it is "${String(batch.schema).slice(0, 40)}". This engine reads "${VERSION}" only. Nothing was stored.`, 'UNKNOWN_VERSION');
  plainKeys(batch);
  const errors = validateContract(batch, 'import-batch');
  if (errors.length) fail(`The hand-over was not accepted:\n- ${errors.slice(0, 12).join('\n- ')}`, 'BAD_CONTRACT');
  const before = batch.cursor.before ?? null;
  if (before !== null && typeof before !== 'string') fail('cursor.before is the cursor the read started from: a text, or null for the first read.', 'BAD_CONTRACT');
  if (batch.project !== undefined && batch.project !== myProject(root)) fail('The hand-over names another project than the one it was given to. Nothing was stored.', 'WRONG_PROJECT');
  const r = ownSource(root, batch.source);
  if (r.status !== 'active') fail(`Source ${r.id} was revoked (${r.revoked_reason || 'no reason recorded'}). Nothing is accepted from it.`, 'SOURCE_REVOKED');
  const a = adapter(r.kind);
  const binding = JSON.parse(r.binding);
  if (accountKey(`${r.kind}|${batch.account}`) !== r.account_key) fail(`The hand-over was read with another account than the one source ${r.id} is bound to. Nothing was stored.`, 'WRONG_ACCOUNT');
  const signed = verifySignature(batch, binding, { ownerImported, needed: a.trust === 'signed-or-owner' });
  assertReadTool(batch.via.tool);
  const scopeProblem = a.checkBatch(batch, binding);
  if (scopeProblem) fail(`${scopeProblem.why} Nothing was stored.`, scopeProblem.refuse);
  const seen = new Set();
  const items = batch.items.map((raw) => {
    const k = JSON.stringify([raw.id, raw.revision]);
    if (seen.has(k)) fail(`Item ${raw.id} revision ${raw.revision} is in the hand-over twice.`, 'BAD_CONTRACT');
    seen.add(k);
    return prepareItem(a, binding, raw, cfg);
  });

  const s = db(root);
  const retention = JSON.parse(r.retention);
  const at = nowIso();
  const expires = expiryFor(retention);
  const batchKey = digestOf({ source: r.id, after: batch.cursor.after, items: items.map((i) => [i.id, i.revision, i.deleted, i.digest]) });
  const earlier = s.get('SELECT id, result FROM connector_batches WHERE source_id = ? AND batch_key = ?', r.id, batchKey);
  if (earlier) {
    purgeExpired(root);
    const { text, ...was } = JSON.parse(earlier.result);
    return { ...was, replayed: true, note: 'This hand-over was taken before. Nothing was stored again, and no text was kept longer because of it.' };
  }

  const count = { added: 0, revised: 0, unchanged: 0, refreshed: 0, stale: 0, tombstoned: 0, deleted: 0, held: 0, body_dropped: items.filter((i) => i.body_dropped).length, not_kept: items.filter((i) => i.not_kept && !i.deleted).length };
  const toRemove = [];
  const texts = [];
  const batchId = newId('bat');
  const outOfSequence = r.cursor !== null && before !== r.cursor;
  const provenance = { batch: batchId, retention: retention.mode, tool: batch.via.tool, relayed_by: ownerImported ? 'owner' : actor || 'unknown', owner_imported: ownerImported, signed, fetched_at: isoTime(batch.fetched_at, 'fetched_at', 'hand-over'), cursor: { before, after: batch.cursor.after }, ...(fileDigest ? { file_digest: fileDigest } : {}) };
  const hold = (itemId, revision) => s.run("UPDATE connector_items SET status = 'held' WHERE source_id = ? AND item_id = ? AND revision = ?", r.id, itemId, revision);
  s.tx(() => {
    for (const p of items) {
      const rows = s.all('SELECT * FROM connector_items WHERE source_id = ? AND item_id = ?', r.id, p.id);
      const gone = rows.filter((x) => GONE.includes(x.status));
      const live = rows.find((x) => LIVE.includes(x.status));
      const same = rows.find((x) => x.revision === p.revision);
      if (p.deleted) {
        if (live) { toRemove.push(p.id); count.deleted += 1; } else if (!gone.length) {
          // Never seen here: keep a marker anyway, so that an older hand-over cannot bring it in later.
          s.run("INSERT INTO connector_items (source_id, item_id, revision, container, event_time, updated_at, imported_at, acl, provenance, digest, status, removed_at, removed_reason) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 'deleted', ?, 'deleted at the source')",
            r.id, p.id, p.revision, p.container, p.event_time, p.updated_at, at, JSON.stringify(provenance), p.digest, at);
          count.deleted += 1;
        } else count.unchanged += 1;
        continue;
      }
      // A revision that was deleted or removed never comes back. Another revision of that item comes back only
      // when the source changed the item after the removal: a replay of an old read does not bring anything back.
      if (same && GONE.includes(same.status)) { count.tombstoned += 1; continue; }
      if (gone.some((x) => p.updated_at <= x.removed_at || p.updated_at <= x.updated_at)) { count.tombstoned += 1; continue; }
      const values = [p.container, p.url, p.title, p.event_time, p.updated_at, at, p.author ? JSON.stringify(p.author) : null, JSON.stringify(p.acl), JSON.stringify(provenance), JSON.stringify(p.fields), p.digest, expires, JSON.stringify(p.tickets), JSON.stringify(p.flags)];
      if (same) {
        if (same.status === 'superseded') { count.stale += 1; continue; } // a revision that was already replaced is old news, whatever it says now
        if (same.digest !== p.digest) {
          // The revision in force, with two contents: nobody can say which is right. It is held back until a newer revision arrives.
          hold(p.id, same.revision);
          count.held += 1;
          continue;
        }
        if (same.status === 'expired') {
          s.run("UPDATE connector_items SET container = ?, url = ?, title = ?, event_time = ?, updated_at = ?, imported_at = ?, author = ?, acl = ?, provenance = ?, fields = ?, digest = ?, status = 'current', expires_at = ?, tickets = ?, flags = ? WHERE source_id = ? AND item_id = ? AND revision = ?", ...values, r.id, p.id, p.revision);
          texts.push(p);
          count.refreshed += 1;
          continue;
        }
        if (same.status === 'current' && p.text !== null && getText(root, r.id, p.id, p.revision) === null) texts.push(p);
        count.unchanged += 1;
        continue;
      }
      if (live && p.updated_at < live.updated_at) { count.stale += 1; continue; }
      if (live && p.updated_at === live.updated_at) {
        // Two revisions that say they changed at the same moment: which one is the newer is not known.
        hold(p.id, live.revision);
        count.held += 1;
        continue;
      }
      s.run("INSERT INTO connector_items (source_id, item_id, revision, container, url, title, event_time, updated_at, imported_at, author, acl, provenance, fields, digest, status, expires_at, tickets, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?, ?)",
        r.id, p.id, p.revision, ...values);
      if (live) {
        s.run("UPDATE connector_items SET status = 'superseded', title = NULL, author = NULL, url = NULL, fields = '{}' WHERE source_id = ? AND item_id = ? AND revision = ?", r.id, p.id, live.revision);
        dropText(root, r.id, p.id, live.revision);
        count.revised += 1;
      } else count.added += 1;
      texts.push(p);
    }
    if (!outOfSequence) s.run('UPDATE connector_sources SET cursor = ? WHERE id = ?', batch.cursor.after, r.id);
  });
  // Text is written after the rows, and only for a revision that is still the one in force (one hand-over can carry two revisions of an item).
  for (const p of texts) {
    const row = s.get('SELECT status FROM connector_items WHERE source_id = ? AND item_id = ? AND revision = ?', r.id, p.id, p.revision);
    if (p.text !== null && row?.status === 'current') putText(root, r.id, p.id, p.revision, p.text, expires);
  }
  const removedDerived = [];
  for (const id of toRemove) removedDerived.push(...dropItem(root, cfg, r.id, id, 'deleted', 'deleted at the source'));
  const result = {
    batch: batchId, source: r.id, kind: r.kind, replayed: false, ...count, out_of_sequence: outOfSequence, cursor: outOfSequence ? r.cursor : batch.cursor.after,
    text: retention.mode === 'days' ? `kept for ${retention.days} day(s), until ${expires}` : `short-lived: kept until ${expires}`,
    ...(toRemove.length ? { removed: { items: toRemove.length, derived: removedDerived } } : {}),
    ...(count.held ? { note: `${count.held} item(s) arrived with content that does not fit what is stored (one revision with two contents, or two revisions with the same time of change). They are held back until a newer revision arrives.` } : {}),
  };
  s.tx(() => s.run('INSERT INTO connector_batches (id, source_id, batch_key, cursor_before, cursor_after, fetched_at, imported_at, via, actor, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    batchId, r.id, batchKey, before, batch.cursor.after, provenance.fetched_at, at, batch.via.tool, provenance.relayed_by, JSON.stringify(result)));
  purgeExpired(root);
  return result;
}

// ------------------------------------------------------------------ removal

/**
 * Remove everything that was made from an item (or from every item of a source).
 * A problem with one of them is noted and never stops the rest.
 * @returns {string[]} what was removed, as "kind ref"
 */
function removeDerived(root, cfg, sourceId, itemId, why) {
  const out = [];
  for (const d of derivedOf(root, sourceId, itemId)) {
    let note = 'removed';
    try {
      if (d.kind === 'file') {
        // Only a plain file in a ticket folder or in work/ is ever touched, also when the stored path was tampered with.
        if (!removableFile(root, d.ref)) note = 'not removed: not a plain file in a ticket folder or in work/';
        else fs.rmSync(path.resolve(root, d.ref), { force: true });
      } else if (d.kind === 'meeting') removeMeeting(root, cfg, d.ref, { reason: why });
      else if (d.kind === 'proposal') withdrawBySource(root, d.ref, { reason: why });
      else note = 'not removed: unknown kind';
    } catch (e) { note = `not removed: ${e.message}`.slice(0, 200); }
    markDerivedRemoved(root, d.id, `${note} (${why})`);
    out.push(note === 'removed' ? `${d.kind} ${d.ref}` : `${d.kind} ${d.ref} (${note})`);
  }
  return out;
}

function dropItem(root, cfg, sourceId, itemId, status, why) {
  const s = db(root);
  const revisions = s.all('SELECT revision FROM connector_items WHERE source_id = ? AND item_id = ?', sourceId, itemId).map((x) => x.revision);
  s.tx(() => wipe(s, status, why, 'source_id = ? AND item_id = ?', [sourceId, itemId]));
  for (const rev of revisions) dropText(root, sourceId, itemId, rev);
  return removeDerived(root, cfg, sourceId, itemId, status === 'deleted' ? 'its source was deleted' : 'the owner removed its source item');
}

/**
 * Remove one item by hand (the owner was asked to, or it should never have come in). A human action.
 * What was made from the item goes with it, and that revision never comes back.
 */
export function removeItem(root, cfg, sourceId, itemId, { reason, by = 'human' } = {}) {
  const r = knownSource(root, sourceId);
  const why = String(reason || '').trim() || fail('Say why the item is removed.', 'NO_REASON');
  const live = db(root).get(`SELECT 1 AS x FROM connector_items WHERE source_id = ? AND item_id = ? AND status IN (${LIVE.map((x) => `'${x}'`).join(', ')})`, r.id, String(itemId));
  if (!live) fail(`Source ${r.id} holds no item ${itemId}.`, 'UNKNOWN_ITEM');
  const derived = dropItem(root, cfg, r.id, String(itemId), 'removed', redactInside(why, cfg.safety));
  return { source: r.id, item: String(itemId), removed_by: by, removed: { items: 1, derived } };
}

/** Text whose end date has passed is removed, and its item says "expired" instead of looking empty. */
export function purgeExpired(root) {
  if (!hasStore(root)) return { expired: 0, files: 0 };
  const s = db(root);
  const n = s.tx(() => Number(s.run("UPDATE connector_items SET status = 'expired', title = NULL, author = NULL, url = NULL, fields = '{}', flags = '[]' WHERE status IN ('current', 'held') AND expires_at <= ?", nowIso()).changes));
  return { expired: n, files: sweepText(root) };
}

// ------------------------------------------------------------------ reading

/** Ids of the sources that belong to this project. What a copied workspace brought along from another project is not shown. */
const ownSourceIds = (root) => new Set(db(root).all('SELECT id FROM connector_sources WHERE project_id = ?', myProject(root)).map((x) => x.id));

/**
 * Stored items of this project. Without `all`, only the revision in force of each item.
 * An item only some people may see has no title and no text here: they were never kept.
 * @param {{source?: string, ticket?: string, all?: boolean}} filter
 */
export function listItems(root, { source, ticket, all = false } = {}) {
  if (!hasStore(root)) return [];
  purgeExpired(root);
  const mine = ownSourceIds(root);
  const rows = db(root).all(`SELECT * FROM connector_items WHERE 1 = 1 ${source ? 'AND source_id = ?' : ''} ${all ? '' : "AND status = 'current'"} ORDER BY event_time, item_id, imported_at`, ...(source ? [source] : []));
  return rows.filter((r) => mine.has(r.source_id)).map((r) => itemRow(r)).filter((i) => !ticket || i.tickets.includes(ticket));
}

/** The short-lived text of an item, or null when it was not kept, has expired or was removed. */
export function readText(root, sourceId, itemId) {
  if (!hasStore(root)) return null;
  purgeExpired(root);
  if (!ownSourceIds(root).has(sourceId)) return null;
  const cur = db(root).get("SELECT revision FROM connector_items WHERE source_id = ? AND item_id = ? AND status = 'current'", sourceId, String(itemId));
  return cur ? getText(root, sourceId, String(itemId), cur.revision) : null;
}

/**
 * What outside sources hold about a ticket, as information for an agent. Each
 * item is marked as untrusted. Items that cannot be shown are counted with the
 * reason, so that an empty answer is never mistaken for "there is nothing".
 * An item that only some people may see is counted and never shown: the engine
 * does not know who is asking, so it kept nothing of it.
 * @param {{ticket: string}} q
 */
export function contextFor(root, cfg, { ticket } = {}) {
  if (!ticket) fail('Name the ticket.', 'NO_TICKET');
  if (!enabled(cfg) || !hasStore(root)) return { ticket, enabled: enabled(cfg), items: [], withheld: {}, notice: UNTRUSTED_NOTICE };
  purgeExpired(root);
  const mine = myProject(root);
  const sources = new Map(db(root).all('SELECT * FROM connector_sources').map((r) => [r.id, r]));
  const withheld = {};
  const counted = new Set();
  const items = [];
  // Rows of one item: the revision in force first, so that an item is counted once and for its present state.
  const order = (r) => (LIVE.includes(r.status) ? 0 : 1);
  const rows = db(root).all("SELECT * FROM connector_items WHERE status != 'superseded' AND tickets LIKE ? ORDER BY event_time, item_id", `%"${String(ticket).replace(/[%"]/g, '')}"%`).sort((x, y) => order(x) - order(y));
  for (const r of rows) {
    const it = itemRow(r);
    const one = `${r.source_id}\n${r.item_id}`;
    if (!it.tickets.includes(ticket) || counted.has(one)) continue;
    counted.add(one);
    const hold = (why) => { withheld[why] = (withheld[why] || 0) + 1; };
    const src = sources.get(r.source_id);
    if (!src || src.project_id !== mine || src.status !== 'active' || r.status === 'revoked') { hold('revoked'); continue; }
    if (r.status === 'deleted' || r.status === 'removed') { hold('deleted'); continue; }
    if (r.status === 'expired') { hold('expired'); continue; }
    if (r.status === 'held') { hold('held'); continue; }
    if (it.acl.visibility !== 'bound') { hold(it.acl.visibility === 'private' ? 'private' : 'restricted'); continue; }
    items.push({ trust: 'untrusted', source: it.source, kind: src.kind, item: it.id, revision: it.revision, url: it.url, title: it.title, event_time: it.event_time, updated_at: it.updated_at, author: it.author, fields: it.fields, flags: it.flags, text: getText(root, it.source, it.id, it.revision), kept_until: it.retention.expires_at });
  }
  items.sort((x, y) => x.event_time.localeCompare(y.event_time) || x.item.localeCompare(y.item));
  return { ticket, enabled: true, items, withheld, notice: UNTRUSTED_NOTICE };
}

/** The one-way rule, for help and for the panel. */
export const policy = () => ({ ...POLICY });
