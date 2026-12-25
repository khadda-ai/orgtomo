// The SQLite that ships inside Node (node:sqlite). Loaded in one place so that
// the one "experimental" warning Node 22 prints for it stays out of the output.
import { createRequire } from 'node:module';
import { fail } from './util.js';

const require = createRequire(import.meta.url);
let sqlite = null;

/** Load node:sqlite once. */
export function loadSqlite() {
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
    fail(`Orgtomo needs the SQLite that is built into Node 22.16 or newer. This is Node ${process.versions.node}. Update Node and run the command again.`, 'NODE_TOO_OLD');
  }
  return sqlite;
}

/** Can this Node open a database at all? */
export function sqliteAvailable() {
  try { loadSqlite(); return true; } catch { return false; }
}
