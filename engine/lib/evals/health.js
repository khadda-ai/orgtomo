// Can the store of this workspace be read at all?
//
// A store file that is damaged (cut short, overwritten, not a database) makes
// the database library fail with its own short message. For a person that is
// not something to act on. The functions here turn it into one: what is wrong,
// that nothing was changed, and what to do.
import path from 'node:path';
import { openStore, readLayout, LAYOUT } from '../store.js';
import { OrgtomoError, fail } from '../util.js';

/**
 * What is wrong with the store, or null when it can be read (or when the
 * workspace has no store of the current layout: that is not damage).
 * @returns {{file: string, why: string, do: string}|null}
 */
export function storeProblem(root) {
  const lay = readLayout(root);
  if (lay.layout !== LAYOUT) return null;
  try {
    openStore(root).get('SELECT COUNT(*) AS n FROM sqlite_master');
    return null;
  } catch (e) {
    if (e instanceof OrgtomoError && e.code !== 'STORE_DAMAGED') return null; // said in its own words already
    const file = path.relative(root, lay.store).split(path.sep).join('/');
    return {
      file, why: e.why || String(e.message || e).slice(0, 160),
      do: `Nothing was changed. Orgtomo keeps one copy of its store. Put ${file} back from your own backup of this folder, then check again: orgtomo eval release. The files of the tickets in the vault (contracts, saved results) are not affected.`,
    };
  }
}

/** Stop with a message a person can act on when the store cannot be read. */
export function assertStoreReadable(root) {
  const p = storeProblem(root);
  if (p) fail(`The store of this workspace cannot be read (${p.file}: ${p.why}). ${p.do}`, 'STORE_DAMAGED');
}
