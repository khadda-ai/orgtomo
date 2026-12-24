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
//              when it happened and until when it may be kept
//   text       short-lived by default (see text.js); the owner can approve a
//              period per source
//   removal    an item deleted at its source, an item the owner removes and a
//              revoked account lose their text, their title and everything
//              that was made from them
//
// Nothing here sends, comments, edits or labels. See outbound.js.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openStore, hasStore, newId } from '../store.js';
import { projectOf, inside } from '../scope.js';
import { validateContract } from '../schema.js';
import { redactInside } from '../mask.js';
import { nowIso, now, uniq, fail } from '../util.js';
import { adapter, describeAdapters } from './adapters/index.js';
import { db, canonical, digestOf, accountKey, sourceRow, itemRow, rawSource } from './schema.js';
import { putText, getText, dropText, dropSourceText, sweepText } from './text.js';
import { registerDerived, derivedOf, markDerivedRemoved } from './derived.js';
import { assertReadTool, POLICY } from './outbound.js';
import { scanInstructions, UNTRUSTED_NOTICE } from './untrusted.js';
import { removeMeeting } from '../meetings.js';
import { withdrawBySource } from '../intent.js';

export { registerDerived, describeAdapters };
export const VERSION = 'orgtomo.import/1';
const TICKET_KEYS = /\b[A-Z][A-Z0-9_]*-[0-9]+\b/g;
const GONE = ['deleted', 'removed', 'revoked'];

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

function activeSource(root, id) {
  const r = rawSource(root, id) || fail(`No source ${id} in this project. A source is named by its id (src_...); its label finds nothing. See: orgtomo connectors sources`, 'UNKNOWN_SOURCE');
  if (r.project_id !== myProject(root)) fail(`Source ${r.id} was bound in another project. It cannot be used here. Bind the source again in this project.`, 'WRONG_PROJECT');
  return r;
}

/**
 * Change how long the text of a source may be kept. A human action.
 * @param {{mode: 'ephemeral'|'days', days?: number}} wanted
 */
export function setRetention(root, cfg, id, wanted = {}, { by = 'human' } = {}) {
  requireOn(cfg);
  const r = activeSource(root, id);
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
    for (const row of s.all("SELECT item_id, revision, expires_at FROM connector_items WHERE source_id = ? AND status = 'current' AND expires_at > ?", id, limit)) {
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
 * A human action.
 */
export function revokeSource(root, cfg, id, { reason, by = 'human' } = {}) {
  const r = activeSource(root, id);
  const why = String(reason || '').trim() || fail('Say why the source is revoked.', 'NO_REASON');
  if (r.status === 'revoked') return { ...getSource(root, id), removed: { items: 0, derived: [] } };
  const s = db(root);
  const items = s.all("SELECT DISTINCT item_id FROM connector_items WHERE source_id = ? AND status IN ('current', 'expired', 'held')", id).map((x) => x.item_id);
  const derived = removeDerived(root, cfg, id, null, `the source ${id} was revoked`);
  s.tx(() => {
    wipe(s, 'revoked', why, 'source_id = ?', [id]);
    s.run("UPDATE connector_sources SET status = 'revoked', revoked_at = ?, revoked_reason = ? WHERE id = ?", nowIso(), redactInside(why, cfg.safety).slice(0, 300), id);
  });
  dropSourceText(root, id);
  return { ...getSource(root, id), revoked_by: by, removed: { items: items.length, derived } };
}

/** Clear what an item held and mark why it is gone. The row stays as a marker, so that an old hand-over cannot bring the item back. */
function wipe(s, status, reason, where, args) {
  s.run(`UPDATE connector_items SET status = ?, title = NULL, author = NULL, url = NULL, fields = '{}', flags = '[]', removed_at = ?, removed_reason = ? WHERE ${where} AND status NOT IN ('deleted', 'removed', 'revoked')`, status, nowIso(), String(reason).slice(0, 300), ...args);
}

// ------------------------------------------------------------------ hand-over

function verifySignature(batch, binding, { ownerImported, needed }) {
  if (!batch.signature) {
    if (needed && !ownerImported) fail('This kind of source takes a hand-over only when it is signed with the key of the source, or when the owner brings the file in: orgtomo human import-file <source id> <file>', 'NOT_OWNER_IMPORTED');
    return false;
  }
  if (!binding.key_env) {
    if (needed && !ownerImported) fail('The hand-over is signed, but this source was bound without a key (key_env), so the signature cannot be checked. Bind the source with key_env=<NAME>, or let the owner bring the file in.', 'NO_SIGNING_KEY');
    return false;
  }
  const key = process.env[binding.key_env];
  if (!key) fail(`The hand-over is signed, but the key is not available here: the environment variable ${binding.key_env} is empty. A signature that cannot be checked is not accepted.`, 'NO_SIGNING_KEY');
  const { signature, ...rest } = batch;
  if (signature.alg !== 'hmac-sha256') fail('The signature must be hmac-sha256.', 'BAD_SIGNATURE');
  const want = crypto.createHmac('sha256', key).update(canonical(rest)).digest();
  let got;
  try { got = Buffer.from(String(signature.value), 'hex'); } catch { got = Buffer.alloc(0); }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) fail('The signature does not fit the hand-over: it was made with another key, or the content was changed after signing. Nothing was stored.', 'BAD_SIGNATURE');
  return true;
}

const isoTime = (v, what, id) => { const t = Date.parse(String(v)); if (Number.isNaN(t)) fail(`Item ${id}: ${what} is not a time (use ISO 8601, for example 2026-03-02T09:00:00Z).`, 'BAD_CONTRACT'); return new Date(t).toISOString(); };

/** Reduce one handed-over item to what is stored: free text masked, times normalised, links to tickets found. */
function prepareItem(a, binding, raw, cfg) {
  const refusal = a.checkItem(raw, binding);
  if (refusal) fail(`${refusal.why} Nothing of this hand-over was stored.`, refusal.refuse);
  if (raw.acl.visibility === 'restricted' && !(raw.acl.principals || []).length) fail(`Item ${raw.id}: a restricted item must list who may see it (acl.principals).`, 'BAD_CONTRACT');
  const prepared = a.prepare ? a.prepare(raw, binding) : { item: raw, body_dropped: false };
  const it = prepared.item;
  const clean = (v) => (typeof v === 'string' ? redactInside(v, cfg.safety) : v);
  const fields = {};
  for (const [k, v] of Object.entries(it.fields || {})) {
    if (!['string', 'number', 'boolean'].includes(typeof v)) fail(`Item ${raw.id}: the field "${k}" must be a text, a number or true/false.`, 'BAD_CONTRACT');
    fields[k] = clean(v);
  }
  const title = it.title === undefined || it.title === null ? null : clean(String(it.title)).slice(0, 300);
  const text = typeof it.text === 'string' && it.text.length ? clean(it.text) : null;
  const author = it.author ? { ...(it.author.id ? { id: String(it.author.id) } : {}), ...(it.author.name ? { name: clean(String(it.author.name)) } : {}) } : null;
  const event_time = isoTime(it.event_time, 'event_time', raw.id);
  const updated_at = isoTime(it.updated_at, 'updated_at', raw.id);
  const acl = { visibility: raw.acl.visibility, ...(raw.acl.principals ? { principals: raw.acl.principals.map(String) } : {}), ...(raw.acl.member === undefined ? {} : { member: raw.acl.member }) };
  const said = (it.tickets || []).filter((k) => /^[A-Z][A-Z0-9_]*-[0-9]+$/.test(String(k)));
  const tickets = uniq([...said, ...(a.tickets ? a.tickets(it) : []), ...(`${title || ''}\n${text || ''}`.match(TICKET_KEYS) || [])]).sort();
  const flags = scanInstructions(`${title || ''}\n${text || ''}`).length ? ['reads-like-an-instruction'] : [];
  const deleted = it.deleted === true;
  return {
    id: String(it.id), revision: String(it.revision), container: String(it.container), url: it.url ? String(it.url).slice(0, 500) : null, title, text, author, fields, acl, event_time, updated_at, tickets, flags, deleted,
    digest: digestOf({ id: String(it.id), revision: String(it.revision), container: String(it.container), title, text, fields, acl, event_time, updated_at }),
    body_dropped: prepared.body_dropped === true,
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
  const errors = validateContract(batch, 'import-batch');
  if (errors.length) fail(`The hand-over was not accepted:\n- ${errors.slice(0, 12).join('\n- ')}`, 'BAD_CONTRACT');
  if (batch.project !== undefined && batch.project !== myProject(root)) fail('The hand-over names another project than the one it was given to. Nothing was stored.', 'WRONG_PROJECT');
  const r = activeSource(root, batch.source);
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
    if (seen.has(`${raw.id}\n${raw.revision}`)) fail(`Item ${raw.id} revision ${raw.revision} is in the hand-over twice.`, 'BAD_CONTRACT');
    seen.add(`${raw.id}\n${raw.revision}`);
    return prepareItem(a, binding, raw, cfg);
  });

  const s = db(root);
  const retention = JSON.parse(r.retention);
  const at = nowIso();
  const expires = expiryFor(retention);
  const batchKey = digestOf({ source: r.id, after: batch.cursor.after, items: items.map((i) => [i.id, i.revision, i.deleted, i.digest]) });
  const earlier = s.get('SELECT id, result FROM connector_batches WHERE source_id = ? AND batch_key = ?', r.id, batchKey);
  if (earlier) return { ...JSON.parse(earlier.result), replayed: true };

  const count = { added: 0, revised: 0, unchanged: 0, refreshed: 0, stale: 0, tombstoned: 0, deleted: 0, held: 0, body_dropped: items.filter((i) => i.body_dropped).length };
  const toRemove = [];
  const texts = [];
  const batchId = newId('bat');
  const outOfSequence = r.cursor !== null && (batch.cursor.before ?? null) !== r.cursor;
  const provenance = { batch: batchId, retention: retention.mode, tool: batch.via.tool, relayed_by: ownerImported ? 'owner' : actor || 'unknown', owner_imported: ownerImported, signed, fetched_at: isoTime(batch.fetched_at, 'fetched_at', 'hand-over'), cursor: { before: batch.cursor.before ?? null, after: batch.cursor.after }, ...(fileDigest ? { file_digest: fileDigest } : {}) };
  s.tx(() => {
    for (const p of items) {
      const rows = s.all('SELECT * FROM connector_items WHERE source_id = ? AND item_id = ?', r.id, p.id);
      const gone = rows.filter((x) => GONE.includes(x.status)).sort((x, y) => String(y.removed_at).localeCompare(String(x.removed_at)))[0];
      const live = rows.find((x) => ['current', 'expired', 'held'].includes(x.status));
      if (p.deleted) {
        if (live) { toRemove.push(p.id); count.deleted += 1; } else if (!gone) {
          // Never seen here: keep a marker anyway, so that an older hand-over cannot bring it in later.
          s.run("INSERT INTO connector_items (source_id, item_id, revision, container, event_time, updated_at, imported_at, acl, provenance, digest, status, removed_at, removed_reason) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 'deleted', ?, 'deleted at the source')",
            r.id, p.id, p.revision, p.container, p.event_time, p.updated_at, at, JSON.stringify(provenance), p.digest, at);
          count.deleted += 1;
        } else count.unchanged += 1;
        continue;
      }
      // Something that was deleted or removed comes back only when the source changed it after that. A replay never brings it back.
      if (gone && !live && p.updated_at <= gone.removed_at) { count.tombstoned += 1; continue; }
      const same = rows.find((x) => x.revision === p.revision);
      const values = [p.container, p.url, p.title, p.event_time, p.updated_at, at, p.author ? JSON.stringify(p.author) : null, JSON.stringify(p.acl), JSON.stringify(provenance), JSON.stringify(p.fields), p.digest, expires, JSON.stringify(p.tickets), JSON.stringify(p.flags)];
      const revive = () => s.run("UPDATE connector_items SET container = ?, url = ?, title = ?, event_time = ?, updated_at = ?, imported_at = ?, author = ?, acl = ?, provenance = ?, fields = ?, digest = ?, status = 'current', expires_at = ?, tickets = ?, flags = ?, removed_at = NULL, removed_reason = NULL WHERE source_id = ? AND item_id = ? AND revision = ?", ...values, r.id, p.id, p.revision);
      if (same) {
        if (GONE.includes(same.status)) { revive(); texts.push(p); count.added += 1; continue; }
        if (same.digest !== p.digest) {
          // One revision, two contents: nobody can say which is right. The item is held back until a newer revision arrives.
          if (live) s.run("UPDATE connector_items SET status = 'held' WHERE source_id = ? AND item_id = ? AND revision = ?", r.id, p.id, live.revision);
          count.held += 1;
          continue;
        }
        if (same.status === 'expired') { revive(); texts.push(p); count.refreshed += 1; continue; }
        if (same.status === 'current') { if (p.text !== null && getText(root, r.id, p.id, p.revision) === null) texts.push(p); count.unchanged += 1; continue; }
        count.stale += 1; // a revision that was already replaced
        continue;
      }
      if (live && p.updated_at < live.updated_at) { count.stale += 1; continue; }
      if (live && p.updated_at === live.updated_at) {
        s.run("UPDATE connector_items SET status = 'held' WHERE source_id = ? AND item_id = ? AND revision = ?", r.id, p.id, live.revision);
        count.held += 1;
        continue;
      }
      s.run("INSERT INTO connector_items (source_id, item_id, revision, container, url, title, event_time, updated_at, imported_at, author, acl, provenance, fields, digest, status, expires_at, tickets, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?, ?)",
        r.id, p.id, p.revision, ...values);
      if (live) {
        s.run("UPDATE connector_items SET status = 'superseded', title = NULL, author = NULL, fields = '{}' WHERE source_id = ? AND item_id = ? AND revision = ?", r.id, p.id, live.revision);
        dropText(root, r.id, p.id, live.revision);
        count.revised += 1;
      } else count.added += 1;
      texts.push(p);
    }
    if (!outOfSequence) s.run('UPDATE connector_sources SET cursor = ? WHERE id = ?', batch.cursor.after, r.id);
  });
  for (const p of texts) if (p.text !== null) putText(root, r.id, p.id, p.revision, p.text, expires);
  const removedDerived = [];
  for (const id of toRemove) removedDerived.push(...dropItem(root, cfg, r.id, id, 'deleted', 'deleted at the source'));
  const result = {
    batch: batchId, source: r.id, kind: r.kind, replayed: false, ...count, out_of_sequence: outOfSequence, cursor: outOfSequence ? r.cursor : batch.cursor.after,
    text: retention.mode === 'days' ? `kept for ${retention.days} day(s), until ${expires}` : `short-lived: kept until ${expires}`,
    ...(toRemove.length ? { removed: { items: toRemove.length, derived: removedDerived } } : {}),
    ...(count.held ? { note: `${count.held} item(s) arrived twice with the same revision and different content. They are held back until a newer revision arrives.` } : {}),
  };
  s.tx(() => s.run('INSERT INTO connector_batches (id, source_id, batch_key, cursor_before, cursor_after, fetched_at, imported_at, via, actor, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    batchId, r.id, batchKey, batch.cursor.before ?? null, batch.cursor.after, provenance.fetched_at, at, batch.via.tool, provenance.relayed_by, JSON.stringify(result)));
  purgeExpired(root);
  return result;
}

// ------------------------------------------------------------------ removal

/** Remove everything that was made from an item (or from every item of a source). @returns {string[]} what was removed, as "kind ref" */
function removeDerived(root, cfg, sourceId, itemId, why) {
  const out = [];
  for (const d of derivedOf(root, sourceId, itemId)) {
    let note = 'removed';
    if (d.kind === 'file') {
      // Only a file inside this workspace is ever touched, also when the stored path was tampered with.
      if (inside(root, d.ref)) fs.rmSync(path.resolve(root, d.ref), { force: true });
      else note = 'not removed: the path is outside this workspace';
    } else if (d.kind === 'meeting') {
      try { removeMeeting(root, cfg, d.ref, { reason: why }); } catch (e) { note = `not removed: ${e.message}`.slice(0, 200); }
    } else if (d.kind === 'proposal') {
      try { withdrawBySource(root, d.ref, { reason: why }); } catch (e) { note = `not removed: ${e.message}`.slice(0, 200); }
    } else note = 'not removed: unknown kind';
    markDerivedRemoved(root, d.id, `${note} (${why})`);
    out.push(note === 'removed' ? `${d.kind} ${d.ref}` : `${d.kind} ${d.ref} (${note})`);
  }
  return out;
}

function dropItem(root, cfg, sourceId, itemId, status, why) {
  const s = db(root);
  const derived = removeDerived(root, cfg, sourceId, itemId, status === 'deleted' ? 'its source was deleted' : 'the owner removed its source item');
  const revisions = s.all('SELECT revision FROM connector_items WHERE source_id = ? AND item_id = ?', sourceId, itemId).map((x) => x.revision);
  s.tx(() => wipe(s, status, why, 'source_id = ? AND item_id = ?', [sourceId, itemId]));
  for (const rev of revisions) dropText(root, sourceId, itemId, rev);
  return derived;
}

/**
 * Remove one item by hand (the owner was asked to, or it should never have come in). A human action.
 * What was made from the item goes with it, and a replay does not bring it back.
 */
export function removeItem(root, cfg, sourceId, itemId, { reason, by = 'human' } = {}) {
  const r = activeSource(root, sourceId);
  const why = String(reason || '').trim() || fail('Say why the item is removed.', 'NO_REASON');
  const live = db(root).get("SELECT 1 AS x FROM connector_items WHERE source_id = ? AND item_id = ? AND status IN ('current', 'expired', 'held')", r.id, String(itemId));
  if (!live) fail(`Source ${r.id} holds no item ${itemId}.`, 'UNKNOWN_ITEM');
  const derived = dropItem(root, cfg, r.id, String(itemId), 'removed', redactInside(why, cfg.safety));
  return { source: r.id, item: String(itemId), removed_by: by, removed: { items: 1, derived } };
}

/** Text whose end date has passed is removed, and its item says "expired" instead of looking empty. */
export function purgeExpired(root) {
  if (!hasStore(root)) return { expired: 0, files: 0 };
  const s = db(root);
  const n = s.tx(() => Number(s.run("UPDATE connector_items SET status = 'expired', title = NULL, author = NULL, fields = '{}', flags = '[]' WHERE status = 'current' AND expires_at <= ?", nowIso()).changes));
  return { expired: n, files: sweepText(root) };
}

// ------------------------------------------------------------------ reading

/**
 * Stored items. Without `all`, only the revision in force of each item.
 * @param {{source?: string, ticket?: string, all?: boolean}} filter
 */
export function listItems(root, { source, ticket, all = false } = {}) {
  if (!hasStore(root)) return [];
  purgeExpired(root);
  const rows = db(root).all(`SELECT * FROM connector_items WHERE 1 = 1 ${source ? 'AND source_id = ?' : ''} ${all ? '' : "AND status = 'current'"} ORDER BY event_time, item_id, imported_at`, ...(source ? [source] : []));
  return rows.map((r) => itemRow(r)).filter((i) => !ticket || i.tickets.includes(ticket));
}

/** The short-lived text of an item, or null when it was not kept, has expired or was removed. */
export function readText(root, sourceId, itemId) {
  if (!hasStore(root)) return null;
  purgeExpired(root);
  const cur = db(root).get("SELECT revision FROM connector_items WHERE source_id = ? AND item_id = ? AND status = 'current'", sourceId, String(itemId));
  return cur ? getText(root, sourceId, String(itemId), cur.revision) : null;
}

/**
 * What outside sources hold about a ticket, as information for an agent. Each
 * item is marked as untrusted. Items that cannot be shown are counted with the
 * reason, so that an empty answer is never mistaken for "there is nothing".
 * @param {{ticket: string, viewer?: string|null}} q viewer: the id a restricted item must list
 */
export function contextFor(root, cfg, { ticket, viewer = null } = {}) {
  if (!ticket) fail('Name the ticket.', 'NO_TICKET');
  if (!enabled(cfg) || !hasStore(root)) return { ticket, enabled: enabled(cfg), items: [], withheld: {}, notice: UNTRUSTED_NOTICE };
  purgeExpired(root);
  const mine = myProject(root);
  const sources = new Map(db(root).all('SELECT * FROM connector_sources').map((r) => [r.id, r]));
  const withheld = {};
  const hold = (why) => { withheld[why] = (withheld[why] || 0) + 1; };
  const items = [];
  for (const r of db(root).all("SELECT * FROM connector_items WHERE status != 'superseded' AND tickets LIKE ? ORDER BY event_time, item_id", `%"${String(ticket).replace(/[%_"]/g, '')}"%`)) {
    const it = itemRow(r);
    if (!it.tickets.includes(ticket)) continue;
    const src = sources.get(r.source_id);
    if (!src || src.project_id !== mine || src.status !== 'active' || r.status === 'revoked') { hold('revoked'); continue; }
    if (r.status === 'deleted' || r.status === 'removed') { hold('deleted'); continue; }
    if (r.status === 'expired') { hold('expired'); continue; }
    if (r.status === 'held') { hold('held'); continue; }
    if (it.acl.visibility === 'private') { hold('private'); continue; }
    if (it.acl.visibility === 'restricted' && !(viewer && (it.acl.principals || []).includes(viewer))) { hold('restricted'); continue; }
    items.push({ trust: 'untrusted', source: it.source, kind: src.kind, item: it.id, revision: it.revision, url: it.url, title: it.title, event_time: it.event_time, updated_at: it.updated_at, author: it.author, fields: it.fields, flags: it.flags, text: getText(root, it.source, it.id, it.revision), kept_until: it.retention.expires_at });
  }
  return { ticket, enabled: true, items, withheld, notice: UNTRUSTED_NOTICE };
}

/** The one-way rule, for help and for the panel. */
export const policy = () => ({ ...POLICY });
