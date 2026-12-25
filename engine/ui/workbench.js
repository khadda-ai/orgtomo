// The workbench in the browser: it asks the engine for the view of one
// project, lets a screen module turn the answer into plain nodes, and puts
// those nodes on the page. It also carries out what a control asks for.
//
// This is the only file of the workbench that touches the page. Three rules
// are kept here, in one place:
//   - text becomes a text node. A tree that asks for anything else (an
//     element outside the list, a handler given as text, a link that leaves
//     the panel) is not shown at all (safeProblems in vnode.js).
//   - what a person decides goes to /api/p/<project>/human with what the
//     screen showed of the ticket. The server decides whether that is still
//     the state of the ticket.
//   - one project at a time. The state of the page and everything the page
//     stores are kept under the id of the selected project (store.js).
import { app, api, toast, failure } from './dom.js';
import { safeProblems, SVG_TAGS } from './vnode.js';
import { makeWords } from './words.js';
import { emptyPage, selectProject, accept, notify, projectStore } from './store.js';
import { PROJECT_ID, loadingBox, staleBox, refusedBox } from './parts.js';
import { todayScreen } from './today.js';
import { consoleScreen } from './console.js';
import { explorerScreen } from './explorer.js';
import { welcomeScreen, answersFrom } from './welcome.js';
import { askScreen } from './ask.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const NATIVE = new Set(['button', 'a', 'input', 'select', 'textarea', 'summary']);
let page = emptyPage();
/** What the person typed or asked for on a screen, per project and screen. Gone when another project is selected. */
let ui = {};
let projects = { current: null, projects: [] };
let words = null;

const storage = () => { try { return window.sessionStorage; } catch { return null; } };
const kept = (pid) => (storage() ? projectStore(storage(), pid) : { get: (n, f = null) => f, set: () => false, remove: () => {}, names: () => [] });

/** Turn plain nodes into elements. Every piece of text becomes a text node. */
export function build(tree, dispatch) {
  const bad = safeProblems(tree);
  if (bad.length) return [failure(new Error(`This screen was not shown: ${bad[0]}`))];
  const make = (n) => {
    if (typeof n === 'string') return document.createTextNode(n);
    const el = SVG_TAGS.has(n.tag) ? document.createElementNS(SVG_NS, n.tag) : document.createElement(n.tag);
    for (const [k, val] of Object.entries(n.attrs)) {
      if (k === 'on' || val === false || val === null || val === undefined) continue;
      if (['checked', 'selected', 'disabled', 'hidden', 'open', 'required'].includes(k)) { if (val) el.setAttribute(k, ''); if (k in el) el[k] = Boolean(val); } else if (k === 'value' && n.tag !== 'option') el.value = String(val); else el.setAttribute(k, String(val));
    }
    for (const [event, action] of Object.entries(n.attrs.on || {})) {
      // an action for one key of the keyboard names it as on_key ("key" is the key of a ticket)
      el.addEventListener(event, (e) => { if (action.on_key && e.key !== action.on_key) return; if (event !== 'change' && event !== 'input') e.preventDefault(); dispatch(action, el); });
      // what reacts to a click and is not a button by itself also reacts to Enter and Space
      if (event === 'click' && !NATIVE.has(n.tag)) el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); dispatch(action, el); } });
    }
    for (const kid of n.kids) el.append(make(kid));
    return el;
  };
  return [].concat(tree).flat(Infinity).filter(Boolean).map(make);
}

const valueOf = (id) => { const el = document.getElementById(id); return el ? (el.type === 'checkbox' ? el.checked : el.value) : ''; };
/** The values of every named field inside an element. */
const fieldsOf = (root) => { const out = {}; for (const el of root.querySelectorAll('[name]')) out[el.getAttribute('name')] = el.type === 'checkbox' ? el.checked : el.value; return out; };

/** The words of the selected project, in its language. Asked once per project; after a change of language they are asked again. */
export async function loadWords(pid, lang) {
  if (words && words.pid === pid && (!lang || words.W.lang === lang)) return words.W;
  const c = await api(`/api/p/${pid}/words${lang ? `?lang=${encodeURIComponent(lang)}` : ''}`);
  words = { pid, W: makeWords(c) };
  document.documentElement.lang = c.tag;
  return words.W;
}
/** Store the language of a project (a human action), and forget the words that were loaded: the next screen asks for the new ones. */
export async function setLanguage(pid, lang) { await api(`/api/p/${pid}/human`, { verb: 'language', lang }); words = null; }
export const currentWords = () => words?.W || makeWords({ lang: 'en', tag: 'en', words: {} });
export const currentProject = () => page.project;
export const projectsKnown = () => projects;

/** Which project the address means: the one it names, else the one the panel was started in. */
export async function selectFor(pid) {
  if (!projects.projects.length) projects = await api('/api/projects');
  const want = PROJECT_ID.test(String(pid || '')) ? pid : page.project || projects.current || projects.projects[0]?.id || null;
  if (want !== page.project) { page = selectProject(page, want); ui = {}; words = null; }
  return want;
}

/** Ask for a view. When it cannot be loaded and an earlier answer is there, that one is shown and said to be old. */
async function view(pid, name, path) {
  try {
    const data = await api(path);
    if (!accept(page, pid, name, { data, at: new Date().toISOString() })) return null;
    return { data };
  } catch (e) {
    const old = page.project === pid ? page.views[name] : null;
    if (old) return { data: old.data, stale: { at: old.at, error: e } };
    throw e;
  }
}
const staleBanner = (W, s) => build(staleBox(W, { at: s.at, message: s.error.message || '' }), dispatch);

const SCREENS = {
  async today(pid) {
    const W = await loadWords(pid);
    const [got, list] = await Promise.all([view(pid, 'today', `/api/p/${pid}/today`), api('/api/projects')]);
    if (!got) return [];
    projects = list;
    return [got.stale ? staleBanner(W, got.stale) : null, ...build(todayScreen(got.data, W, { projects: list.projects }), dispatch)].flat();
  },
  async console(pid, key) {
    const W = await loadWords(pid);
    const got = await view(pid, `console:${key}`, `/api/p/${pid}/delivery/${encodeURIComponent(key)}`);
    if (!got) return [];
    const mine = (ui.console ||= {})[key] || {};
    return [got.stale ? staleBanner(W, got.stale) : null, mine.refused ? build(refusedBox(W, mine.refused), dispatch) : null, ...build(consoleScreen(got.data, W, mine), dispatch)].flat();
  },
  async explore(pid, org, ref) {
    const W = await loadWords(pid);
    const e = (ui.explore ||= kept(pid).get('explore', {}) || {});
    if (org && org !== e.org) { e.org = org; delete e.snapshot; }
    const q = new URLSearchParams({ ...(e.org ? { org: e.org } : {}), ...(ref ? { ref } : {}), ...(e.snapshot ? { snapshot: e.snapshot } : {}), relation: e.relation || 'all', running: e.running || 'all', limit: String(e.limit || 40) });
    const got = await view(pid, 'explore', `/api/p/${pid}/explorer?${q}`);
    if (!got) return [];
    e.org = got.data.org; e.ref = ref || null;
    kept(pid).set('explore', { org: e.org, snapshot: e.snapshot || null, relation: e.relation || 'all', running: e.running || 'all' });
    return [got.stale ? staleBanner(W, got.stale) : null, ...build(explorerScreen(got.data, W, e), dispatch)].flat();
  },
  async welcome(pid) {
    const W = await loadWords(pid);
    const got = await view(pid, 'welcome', `/api/p/${pid}/onboarding`);
    if (!got) return [];
    return [got.stale ? staleBanner(W, got.stale) : null, ...build(welcomeScreen(got.data, W, (ui.welcome ||= {})), dispatch)].flat();
  },
  async ask(pid) {
    const W = await loadWords(pid);
    const got = await view(pid, 'ask', `/api/p/${pid}/explorer/orgs`);
    if (!got) return [];
    const me = projects.projects.find((p) => p.id === pid) || { id: pid };
    return build(askScreen({ project: { id: pid, label: me.label, demo: got.data.demo }, orgs: got.data.orgs.filter((o) => !o.production).map((o) => o.org) }, W, (ui.ask ||= {})), dispatch);
  },
};

/**
 * The screens by name, as a map. A name that comes from the address of the page is looked up here and nowhere else:
 * a map holds only what was put into it, so a word such as "constructor" finds nothing.
 */
const SCREEN_BY_NAME = new Map(Object.entries(SCREENS));

/** The nodes of one workbench screen for the place app.js gives them. */
export async function screen(name, pidArg, ...rest) {
  const pid = await selectFor(pidArg);
  if (!pid) return [failure(new Error('This machine has no Orgtomo project the panel can read.'))];
  const draw = SCREEN_BY_NAME.get(String(name));
  if (typeof draw !== 'function') return [failure(new Error('The panel has no such screen.'))];
  return (await draw(pid, ...rest)).filter(Boolean);
}
export const isWorkbench = (name) => SCREEN_BY_NAME.has(String(name));
export const loadingNode = () => build(loadingBox(currentWords()), dispatch)[0];

/** Carry out what a control asks for. Every action is one of the fixed list in vnode.js. */
async function dispatch(action, el) {
  const pid = page.project;
  const W = currentWords();
  const from = (map) => Object.fromEntries(Object.entries(map || {}).map(([k, id]) => [k, valueOf(id)]));
  const say = (text, err) => { if (notify(page, pid, text, err ? 'error' : 'info')) toast(text, err); };
  const post = (body) => api(`/api/p/${pid}/human`, body);
  try {
    switch (action.do) {
      case 'go': if (/^#\//.test(action.to)) window.location.hash = action.to; return;
      case 'reload': return app.render();
      case 'pick-project': window.location.hash = `#/today/${action.project}`; return;
      case 'set-language': { await setLanguage(pid, action.lang || valueOf(action.from)); return app.reload(); }
      case 'human': {
        const body = { verb: action.verb, key: action.key, seen: action.seen, org: action.org, kind: action.kind, ...from(action.value_from), ...(action.note_from ? { note: String(valueOf(action.note_from)).trim() } : {}) };
        if (action.note_from && !body.note && ['reject', 'answer', 'feedback'].includes(action.verb)) { say(W.t('wb.note_needed'), true); document.getElementById(action.note_from)?.focus(); return; }
        const slot = ((ui.console ||= {})[action.key] ||= {});
        try {
          const r = await post(body);
          slot.refused = null;
          if (action.verb === 'projection') slot.written = r.result.files;
          say(W.t('wb.done'));
        } catch (e) {
          // a decision about a state that is not there any more: say so where the person looks, and load what is there now
          if (e.status === 409) slot.refused = e.message; else throw e;
        }
        return app.reload();
      }
      case 'explore': { const e = (ui.explore ||= {}); Object.assign(e, from(action.value_from), action.patch || {}); for (const k of action.reset || []) delete e[k]; if (e.snapshot === 'default') delete e.snapshot; if (action.value_from?.org) { window.location.hash = `#/explore/${pid}/${encodeURIComponent(e.org)}${e.ref ? `/${encodeURIComponent(e.ref)}` : ''}`; return; } return app.render(); }
      case 'find': { const e = (ui.explore ||= {}); e.q = String(valueOf('explore-q')).trim(); e.found = e.q ? await api(`/api/p/${pid}/explorer/find?${new URLSearchParams({ ...(e.org ? { org: e.org } : {}), q: e.q, ...(e.snapshot ? { snapshot: e.snapshot } : {}) })}`) : null; return app.render(); }
      case 'compare': { const e = (ui.explore ||= {}); Object.assign(e, from(action.value_from)); e.diff = await api(`/api/p/${pid}/explorer/diff?${new URLSearchParams({ ref: e.ref || '', a: e.a, b: e.b })}`); return app.render(); }
      case 'wizard': { const w = (ui.welcome ||= {}); w.answers = answersFrom(fieldsOf(document.getElementById('wizard'))); if (action.add === 'org') w.extra_orgs = (w.extra_orgs || 0) + 1; if (action.add === 'target') w.extra_targets = (w.extra_targets || 0) + 1; return app.render(); }
      case 'wizard-check': { const w = (ui.welcome ||= {}); w.answers = answersFrom(fieldsOf(document.getElementById('wizard'))); w.check = await api(`/api/p/${pid}/onboarding/check`, { answers: w.answers }); w.preview = action.preview && w.check.ok ? await api(`/api/p/${pid}/onboarding/preview`, { answers: w.answers }) : null; w.extra_orgs = 0; w.extra_targets = 0; return app.render(); }
      case 'wizard-apply': { const w = (ui.welcome ||= {}); w.answers = answersFrom(fieldsOf(document.getElementById('wizard'))); w.check = await api(`/api/p/${pid}/onboarding/check`, { answers: w.answers }); if (!w.check.ok) return app.render(); try { w.saved = (await post({ verb: 'onboarding-apply', answers: w.answers })).result; words = null; } catch (e) { w.saved = { error: e.message }; } return app.reload(); }
      case 'first-sync': { const w = (ui.welcome ||= {}); w.answers = answersFrom(fieldsOf(document.getElementById('wizard'))); say(W.t('wb.wizard.sync.running')); try { w.sync = (await post({ verb: 'first-sync', orgs: w.answers.first_sync.orgs })).result; } catch (e) { w.sync = { error: e.message }; } return app.render(); }
      case 'demo': { const w = (ui.welcome ||= {}); say(W.t('wb.welcome.demo.making')); try { w.demo = (await post({ verb: 'demo', folder: String(valueOf('demo-folder')).trim() })).result; projects = { current: null, projects: [] }; } catch (e) { w.demo = { error: e.message }; } return app.render(); }
      case 'ask': {
        const a = (ui.ask ||= {});
        a.q = String(valueOf('ask-q')).trim(); a.org = valueOf('ask-org') || '';
        if (!a.q) return undefined;
        try { a.answer = await api(`/api/ask?${new URLSearchParams({ project: pid, q: a.q, ...(a.org ? { org: a.org } : {}), ...(action.cursor ? { cursor: action.cursor } : {}) })}`); } catch (e) { a.answer = { error: e.message, code: e.code }; }
        return app.render();
      }
      default: return undefined;
    }
  } catch (e) { say(e.message, true); return undefined; }
}
