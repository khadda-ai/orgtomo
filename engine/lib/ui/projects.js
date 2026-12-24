// The projects of this machine, for the panel.
//
// One panel can show several projects, and they never meet:
//   - a project is named by its id (prj_...), never by a label or a ticket key
//   - the list holds one summary per project, made from that project's own
//     store: counts, times and states. No ticket key, no title and no free
//     text of a project is part of the list
//   - everything else is asked for one project at a time (routes that start
//     with /api/p/<project id>/), and a project that is not in the registry
//     of this machine gets no answer
//   - a project that cannot be read says why. It never makes the others fail,
//     and it never shows up as "nothing to do"
import { listProjects, projectOf, canonical } from '../scope.js';
import { hasStore, readLayout } from '../store.js';
import { loadConfig, validateConfig } from '../config.js';
import { LANGS, FALLBACK } from '../i18n/index.js';
import * as T from '../ticket.js';
import { isDemo, demoProblems } from '../demo.js';
import { fail, exists, OrgtomoError } from '../util.js';

const PROJECT_ID = /^prj_[0-9a-f]+$/;

/** The language a project shows its panel in (features.yaml: language.default). */
export const langOf = (cfg) => (LANGS.includes(cfg?.features?.language?.default) ? cfg.features.language.default : FALLBACK);

/** The registered projects, plus the one the panel was started in. A project whose folder cannot be read stays in the list and says so. */
function known(homeRoot) {
  const all = listProjects();
  if (homeRoot && hasStore(homeRoot)) {
    const me = projectOf(homeRoot);
    if (!all.some((p) => p.projectId === me.projectId)) all.push({ projectId: me.projectId, root: me.root, label: '', present: true });
  }
  return all;
}

/**
 * The folder of one project, by its id. An id this machine does not know is an error, never a guess.
 * @param {string} homeRoot the workspace the panel was started in
 * @param {string} projectId prj_...
 * @returns {string} workspace folder
 */
export function projectRoot(homeRoot, projectId) {
  if (!PROJECT_ID.test(String(projectId || ''))) fail('Name the project by its id (prj_...).', 'NO_PROJECT');
  const hit = known(homeRoot).find((p) => p.projectId === projectId);
  if (!hit) fail('This machine has no project with that id. Nothing was read.', 'NO_PROJECT');
  if (!hit.present) fail('The folder of this project cannot be read on this machine. Nothing was read.', 'PROJECT_UNREADABLE');
  return hit.root;
}

/** The id of the project in a folder, or null when the folder has no store this engine can read. */
export const projectIdOf = (root) => { try { return hasStore(root) ? projectOf(root).projectId : null; } catch { return null; } };

/**
 * One project in a few numbers, read from its own store.
 * @returns {{id: string, label: string, demo: boolean, readable: boolean, state: 'ready'|'empty'|'degraded'|'inaccessible', reason?: string, lang?: string, counts?: object, last_activity?: string|null}}
 */
export function projectSummary(root, { projectId, label = '' } = {}) {
  // readable: the store of the project can be opened, so the project can be selected. Without it only the reason is known.
  const base = { id: projectId || projectIdOf(root), label: String(label || ''), demo: false, readable: false };
  try {
    if (!exists(root)) return { ...base, state: 'inaccessible', reason: 'missing' };
    const lay = readLayout(root);
    if (lay.layout === 0) return { ...base, state: 'inaccessible', reason: 'missing' };
    if (lay.layout !== 4) return { ...base, state: 'inaccessible', reason: lay.layout === 3 ? 'needs_migration' : 'unknown_layout' };
    const cfg = loadConfig(root);
    const { errors } = validateConfig(cfg);
    const tickets = T.listTickets(root);
    const count = (fn) => tickets.filter(fn).length;
    const demo = isDemo(root);
    const broken = demo ? demoProblems(root) : [];
    return {
      ...base, readable: true, label: base.label || String(cfg.orgs.company || ''), demo, lang: langOf(cfg),
      state: broken.length ? 'inaccessible' : errors.length ? 'degraded' : tickets.length ? 'ready' : 'empty',
      ...(broken.length ? { reason: 'demo_broken' } : errors.length ? { reason: 'config' } : {}),
      counts: {
        tickets: tickets.length,
        working: count((t) => t.status === 'running'),
        waiting_for_you: count((t) => t.status === 'awaiting_human' || t.status === 'escalated'),
        blocked: count((t) => t.status === 'blocked'),
        on_hold: count((t) => t.status === 'hold'),
        done: count((t) => t.status === 'done'),
      },
      last_activity: tickets.map((t) => t.updated_at).filter(Boolean).sort().at(-1) || null,
    };
  } catch (e) {
    // A project that cannot be read is said to be unreadable. It is not "empty", and the other projects are not touched.
    return { ...base, state: 'inaccessible', reason: e instanceof OrgtomoError && e.code === 'MIGRATION_NEEDED' ? 'needs_migration' : e instanceof OrgtomoError && e.code === 'UNKNOWN_LAYOUT' ? 'unknown_layout' : 'error' };
  }
}

/**
 * Every project of this machine with its own summary.
 * @param {string} homeRoot the workspace the panel was started in
 * @returns {{current: string|null, projects: object[]}}
 */
export function projectList(homeRoot) {
  const home = homeRoot ? canonical(homeRoot) : null;
  const projects = known(homeRoot).map((p) => ({ ...projectSummary(p.root, { projectId: p.projectId, label: p.label }), current: p.root === home }));
  projects.sort((a, b) => Number(b.current) - Number(a.current) || String(a.label).localeCompare(String(b.label)) || String(a.id).localeCompare(String(b.id)));
  return { current: projects.find((p) => p.current)?.id || null, projects };
}
