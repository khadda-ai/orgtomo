// What the page remembers, kept apart by project.
//
// The panel can show several projects of one machine. Nothing of one project
// may show up while another one is selected:
//   - every key in the storage of the browser starts with the project id
//     (orgtomo:<project id>:<name>), and a project reads and writes only its own
//   - the state of the page holds the data of the selected project only;
//     selecting another project starts from an empty state
//   - an answer or a notice that arrives for a project that is no longer
//     selected is dropped
// The access token of the panel is the one value that is not project data; it
// is kept by dom.js under its own name.
//
// No import and nothing of the browser: a storage is handed in.

const PROJECT = /^prj_[0-9a-f]+$/;
const NAME = /^[a-z][a-z0-9-]*$/;
export const PREFIX = 'orgtomo';

/** The storage key of one value of one project. A value without a project has no key. */
export function storageKey(projectId, name) {
  if (!PROJECT.test(String(projectId || ''))) throw new Error('A stored value belongs to a project (prj_...).');
  if (!NAME.test(String(name || ''))) throw new Error('The name of a stored value is lowercase letters, digits and "-".');
  return `${PREFIX}:${projectId}:${name}`;
}

/**
 * The stored values of one project.
 * @param {{getItem: Function, setItem: Function, removeItem: Function, key: Function, length: number}} storage sessionStorage, or a stand-in
 */
export function projectStore(storage, projectId) {
  const mine = `${PREFIX}:${projectId}:`;
  storageKey(projectId, 'x');
  return {
    get(name, fallback = null) { try { const raw = storage.getItem(storageKey(projectId, name)); return raw === null || raw === undefined ? fallback : JSON.parse(raw); } catch { return fallback; } },
    set(name, value) { try { storage.setItem(storageKey(projectId, name), JSON.stringify(value)); return true; } catch { return false; } },
    remove(name) { try { storage.removeItem(storageKey(projectId, name)); } catch { /* nothing stored */ } },
    /** The names this project has stored. Keys of other projects are not seen. */
    names() { const out = []; for (let i = 0; i < storage.length; i++) { const k = storage.key(i); if (k && k.startsWith(mine)) out.push(k.slice(mine.length)); } return out.sort(); },
  };
}

/** The state of the page: which project is selected, what was loaded for it, and what the person was told. */
export const emptyPage = () => ({ project: null, views: {}, notices: [], seq: 0 });

/** Select a project. Everything that was loaded or said for the project before is gone from the page. */
export const selectProject = (page, projectId) => (page.project === projectId ? page : { project: projectId, views: {}, notices: [], seq: page.seq + 1 });

/** Keep an answer of the engine. An answer for a project that is not selected (any more) is dropped; false says so. */
export function accept(page, projectId, name, data) {
  if (!projectId || projectId !== page.project) return false;
  page.views[name] = data;
  return true;
}

/** Tell the person something about the selected project. A notice about another project is dropped. */
export function notify(page, projectId, text, kind = 'info') {
  if (!projectId || projectId !== page.project) return false;
  page.notices.push({ project: projectId, text: String(text), kind, n: page.notices.length + 1 });
  return true;
}
export const noticesOf = (page) => page.notices.filter((n) => n.project === page.project);
