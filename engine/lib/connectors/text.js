// The body text of imported items. It is kept apart from the store on
// purpose: one small file per item revision, with an end date, under
// .orgtomo/v4/ephemeral/. The file is removed when the date has passed, when
// the item is deleted at its source, or when the source is revoked. It is never
// copied into the vault.
import fs from 'node:fs';
import path from 'node:path';
import { v4Dir } from '../store.js';
import { exists, sha256, nowIso } from '../util.js';

const dir = (root, sourceId) => path.join(v4Dir(root), 'ephemeral', sourceId);
/** A text file that cannot be read counts as gone: it is removed, never trusted. */
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const file = (root, sourceId, itemId, revision) => path.join(dir(root, sourceId), `${sha256(JSON.stringify([String(itemId), String(revision)])).slice(0, 40)}.json`);

/** Keep the text of one item revision until `expiresAt`. */
export function putText(root, sourceId, itemId, revision, text, expiresAt) {
  const f = file(root, sourceId, itemId, revision);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ source: sourceId, item: String(itemId), revision: String(revision), expires_at: expiresAt, text }), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

/** The text, or null when it was never kept, has expired or was removed. An expired file is deleted on the way. */
export function getText(root, sourceId, itemId, revision) {
  const f = file(root, sourceId, itemId, revision);
  if (!exists(f)) return null;
  const rec = read(f);
  if (!rec || rec.item !== String(itemId) || rec.revision !== String(revision) || !rec.expires_at || rec.expires_at <= nowIso()) { dropText(root, sourceId, itemId, revision); return null; }
  return rec.text;
}

export const hasText = (root, sourceId, itemId, revision) => getText(root, sourceId, itemId, revision) !== null;

export function dropText(root, sourceId, itemId, revision) {
  fs.rmSync(file(root, sourceId, itemId, revision), { force: true });
}

/** Remove every text file of a source (a revoked account). */
export function dropSourceText(root, sourceId) {
  fs.rmSync(dir(root, sourceId), { recursive: true, force: true });
}

/** Remove text files whose end date has passed. @returns {number} how many were removed */
export function sweepText(root) {
  const base = path.join(v4Dir(root), 'ephemeral');
  if (!exists(base)) return 0;
  const at = nowIso();
  let n = 0;
  for (const e of fs.readdirSync(base, { withFileTypes: true })) {
    if (!e.isDirectory()) continue; // something else put a file here; it is not ours to read or to remove
    for (const f of fs.readdirSync(path.join(base, e.name), { withFileTypes: true })) {
      if (!f.isFile()) continue;
      const p = path.join(base, e.name, f.name);
      const rec = f.name.endsWith('.json') ? read(p) : null;
      if (!rec || !rec.expires_at || rec.expires_at <= at) { fs.rmSync(p, { force: true }); n += 1; }
    }
  }
  return n;
}
