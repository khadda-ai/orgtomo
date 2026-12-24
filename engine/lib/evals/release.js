// What stops a release of this installation: things that are broken in a way
// that work must not go on over.
//
//   - an upgrade that failed or stopped half way
//   - a login folder, a browser profile or an org lock that belongs to no
//     project of this machine
//   - an action on an org whose end is not known
//
// Each blocker says what it is and what to do about it. The list is read from
// the workspace and the machine-level home as they are now; nothing is changed.
import fs from 'node:fs';
import path from 'node:path';
import { readLayout, hasStore, defaultStoreFile, LAYOUT } from '../store.js';
import { listEffects } from '../effects.js';
import { listJobs } from '../leases.js';
import { orphans } from '../export.js';
import { storeProblem } from './health.js';
import { exists, readJson } from '../util.js';

/**
 * @param {string} root workspace
 * @returns {{ok: boolean, blockers: {kind: string, what: string, do: string}[], also_look_at: object[]}}
 */
export function releaseBlockers(root) {
  const blockers = [];
  const also = [];
  const add = (kind, what, todo) => blockers.push({ kind, what, do: todo });

  // ---- the upgrade
  const lay = readLayout(root);
  const dir = path.join(root, '.orgtomo');
  const lock = path.join(dir, 'migrate.lock');
  const staging = `${defaultStoreFile(root)}.staging`;
  if (lay.layout === 'unknown') add('upgrade', `The layout of this workspace cannot be read (${lay.found}).`, 'Use the Orgtomo version that wrote it, or put .orgtomo/layout.json back from a backup. Then check again.');
  if (exists(lock)) {
    const held = readJson(lock, {});
    let alive = false;
    try { process.kill(held.pid, 0); alive = true; } catch { alive = false; }
    add('upgrade', alive ? `An upgrade of this workspace is running (process ${held.pid}, started ${held.at}).` : `An upgrade of this workspace was started (${held.at || 'time not known'}) and its process is gone. It did not finish.`, alive ? 'Wait until it ends, then check again.' : 'See what it will do: orgtomo migrate plan. Then a person runs it again: orgtomo migrate apply (it starts over safely).');
  }
  if (lay.layout === 3) {
    const half = exists(staging) || exists(defaultStoreFile(root));
    const backed = exists(path.join(dir, 'backups')) && fs.readdirSync(path.join(dir, 'backups')).length > 0;
    // A rollback also leaves a backup behind. It moved the newer store aside on purpose; that is not a failed upgrade.
    const history = path.join(dir, 'v4', 'history');
    const rolledBack = exists(history) && fs.readdirSync(history).length > 0;
    if (half) add('upgrade', 'An upgrade stopped half way: a new store was built, and the workspace was not switched over to it.', 'The workspace still works as before. A person runs the upgrade again: orgtomo migrate apply (it starts over safely).');
    else if (backed && !rolledBack && !exists(lock)) add('upgrade', 'An upgrade stopped after its backup was made: the workspace is still on the old layout.', 'See what it will do: orgtomo migrate plan. Then a person runs it again: orgtomo migrate apply.');
    else if (!exists(lock)) also.push({ kind: 'upgrade', what: rolledBack ? 'This workspace was rolled back to the layout of an older Orgtomo.' : 'This workspace was made by an older Orgtomo and is not upgraded yet.', do: 'orgtomo migrate plan, then a person runs: orgtomo migrate apply' });
  }

  // ---- the store itself
  const damaged = storeProblem(root);
  if (damaged) add('store', `The store of this workspace cannot be read (${damaged.file}: ${damaged.why}).`, damaged.do);

  // ---- logins, profiles and locks that nobody owns
  const o = orphans();
  for (const x of o.logins) add('orphaned-login', `A login folder of project ${x.project} for the org "${x.org}" is on this machine, and no project of this machine has that id.`, `A person removes it: orgtomo human project-revoke ${x.project}`);
  for (const x of o.profiles) add('orphaned-profile', `A browser profile of project ${x.project} is on this machine, and no project of this machine has that id.`, `A person removes it: orgtomo human project-revoke ${x.project}`);
  for (const x of o.locks) add('orphaned-lock', `Org ${x.org_id} is locked for writing by project ${x.project}, and no project of this machine has that id.`, `A person removes it: orgtomo human project-revoke ${x.project}`);

  // ---- actions on an org whose end nobody knows
  if (hasStore(root) && lay.layout === LAYOUT && !damaged) {
    for (const e of listEffects(root, { open: true })) add('effect', `${e.kind} on ${e.target}${e.ticket ? ` (ticket ${e.ticket})` : ''} was started and its end is not known (${e.state}).`, `Look at the target, then record what you found: orgtomo effects reconcile ${e.id} --observed committed|absent --evidence <E###>`);
    for (const j of listJobs(root, { state: 'uncertain' })) also.push({ kind: 'job', what: `Job ${j.id} (${j.kind}${j.ticket ? `, ticket ${j.ticket}` : ''}) lost its lease while it was running. Nobody saw it finish.`, do: 'Look at the org before the same work is started again.' });
  }
  return { ok: blockers.length === 0, blockers, also_look_at: also };
}
