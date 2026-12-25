// Projects: which workspace is which, on this machine.
//
// A workspace is one project. Its identity is an opaque id kept in its own
// store, never a name: two clients can both be called "Service", use the alias
// "dev" and have a ticket S-1, and they still never meet. A label or an alias
// is for people to read. It never gives access to anything.
//
//   <ORGTOMO_HOME>/installation.json   id of this installation
//   <ORGTOMO_HOME>/projects.json       project id -> canonical workspace folder
//
// ORGTOMO_HOME is ~/.orgtomo unless the environment says otherwise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore, hasStore, newId } from './store.js';
import { exists, readJson, nowIso, fail } from './util.js';

export const orgtomoHome = () => path.resolve(process.env.ORGTOMO_HOME || path.join(os.homedir(), '.orgtomo'));
const registryFile = () => path.join(orgtomoHome(), 'projects.json');
const installFile = () => path.join(orgtomoHome(), 'installation.json');

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Run fn while holding the one lock of ORGTOMO_HOME, so two processes never lose each other's registry change. */
export function withHomeLock(fn, { waitMs = 10_000, staleMs = 30_000 } = {}) {
  const lock = path.join(orgtomoHome(), '.lock');
  fs.mkdirSync(orgtomoHome(), { recursive: true, mode: 0o700 });
  const until = Date.now() + waitMs;
  for (;;) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) { fs.rmSync(lock, { force: true }); continue; } } catch { continue; }
      if (Date.now() > until) fail(`Another Orgtomo process holds the lock in ${orgtomoHome()}. Try again in a moment.`, 'HOME_LOCKED');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

/** The id of this installation (created on first use). */
export function installation() {
  const have = readJson(installFile(), null);
  if (have?.id) return have;
  return withHomeLock(() => {
    const again = readJson(installFile(), null);
    if (again?.id) return again;
    const made = { id: newId('inst'), created_at: nowIso() };
    writeJsonAtomic(installFile(), made);
    return made;
  });
}

/** The canonical folder of a workspace: symbolic links resolved, so one folder has one name. */
export const canonical = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** Identity of the project in this workspace. */
export function projectOf(root) {
  const s = openStore(root);
  return { projectId: s.meta('project_id'), root: canonical(root), created_at: s.meta('created_at'), copied_from: s.meta('copied_from') || undefined };
}

const readRegistry = () => readJson(registryFile(), { projects: {} });

/**
 * Put this workspace in the registry of the machine. A second folder that
 * carries the same project id (a copied workspace) is refused: it needs its own
 * identity first, otherwise two folders would write one history.
 */
export function registerProject(root, { label = '' } = {}) {
  const me = projectOf(root);
  const inst = installation().id; // before the lock: installation() takes the same lock when it has to create the file
  return withHomeLock(() => {
    const reg = readRegistry();
    const have = reg.projects[me.projectId];
    if (have && have.root !== me.root && exists(have.root) && hasStore(have.root) && sameProject(have.root, me.projectId)) {
      fail(`This folder carries the identity of another workspace (${have.root}). A copied workspace must get its own identity before it is used: orgtomo project adopt`, 'PROJECT_COPIED');
    }
    reg.projects[me.projectId] = { root: me.root, label: String(label || have?.label || ''), registered_at: have?.registered_at || nowIso(), ...(have && have.root !== me.root ? { moved_from: have.root } : {}), installation: inst };
    writeJsonAtomic(registryFile(), reg);
    return { ...me, label: reg.projects[me.projectId].label };
  });
}
function sameProject(root, projectId) { try { return openStore(root).meta('project_id') === projectId; } catch { return false; } }

/** Give a copied workspace a new identity. The old id is kept as a note; no history is shared from now on. */
export function adoptProject(root) {
  const s = openStore(root);
  const old = s.meta('project_id');
  const id = newId('prj');
  s.tx(() => { s.setMeta('project_id', id); s.setMeta('copied_from', old); s.setMeta('adopted_at', nowIso()); });
  return { ...registerProject(root), was: old };
}

/** Remove a workspace from the registry (the folder is not touched). */
export function forgetProject(projectId) {
  return withHomeLock(() => {
    const reg = readRegistry();
    const had = Boolean(reg.projects[projectId]);
    delete reg.projects[projectId];
    writeJsonAtomic(registryFile(), reg);
    return { forgotten: had };
  });
}

/** Every project this machine knows, with whether its folder is still there. */
export function listProjects() {
  return Object.entries(readRegistry().projects).map(([projectId, p]) => ({ projectId, root: p.root, label: p.label, registered_at: p.registered_at, present: exists(p.root) && hasStore(p.root) && sameProject(p.root, projectId) }));
}

/**
 * Find one project from what a caller typed: a project id, a folder inside a
 * workspace, or a label. A label that two projects share finds nothing: the
 * caller must say which one, by id or by folder.
 */
export function resolveProject(ref) {
  const text = String(ref || '').trim();
  if (!text) fail('Name the project: its id (prj_...) or its folder.', 'NO_PROJECT');
  const all = listProjects();
  if (/^prj_[0-9a-f]+$/.test(text)) {
    const hit = all.find((p) => p.projectId === text);
    return hit?.present ? hit : fail(`No project ${text} on this machine.`, 'NO_PROJECT');
  }
  if (path.isAbsolute(text) || text.startsWith('.') || text.includes(path.sep)) {
    const abs = canonical(text);
    const hits = all.filter((p) => p.present && (abs === p.root || abs.startsWith(p.root + path.sep)));
    return hits.length === 1 ? hits[0] : fail(`${text} is not inside a registered Orgtomo workspace.`, 'NO_PROJECT');
  }
  const hits = all.filter((p) => p.present && p.label && p.label.toLowerCase() === text.toLowerCase());
  if (hits.length > 1) fail(`${hits.length} projects are called "${text}". A name does not pick one. Use the project id or the folder: ${hits.map((p) => p.projectId).join(', ')}`, 'AMBIGUOUS_PROJECT');
  return hits[0] || fail(`No project called "${text}" on this machine.`, 'NO_PROJECT');
}

/** True when p is this folder or sits inside it, after symbolic links are resolved. */
export function inside(root, p) {
  const base = canonical(root);
  let probe = path.resolve(root, p);
  // Resolve the deepest part that exists, so a link in the middle of the path cannot point outside.
  const tail = [];
  while (!exists(probe)) { const parent = path.dirname(probe); if (parent === probe) break; tail.unshift(path.basename(probe)); probe = parent; }
  const real = path.join(canonical(probe), ...tail);
  return real === base || real.startsWith(base + path.sep);
}
export const assertInside = (root, p, what = 'path') => (inside(root, p) ? path.resolve(root, p) : fail(`The ${what} ${p} is outside this workspace. Nothing was read.`, 'OUTSIDE_ROOT'));

/**
 * Check that every part of a request belongs to this one project. A request
 * that names this project and a folder or id of another one gets no data.
 * @param {{project?: string, path?: string, paths?: string[]}} parts
 */
export function assertScope(root, parts = {}) {
  const me = projectOf(root);
  if (parts.project) {
    const other = /^prj_/.test(parts.project) ? parts.project : resolveProject(parts.project).projectId;
    if (other !== me.projectId) fail('The request names another project than the one it runs in. Nothing was read.', 'MIXED_SCOPE');
  }
  for (const p of [parts.path, ...(parts.paths || [])].filter(Boolean)) if (!inside(root, p)) fail(`The request reaches outside its project (${p}). Nothing was read.`, 'MIXED_SCOPE');
  return me;
}
