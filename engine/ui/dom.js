// Small building blocks of the control panel. No framework: one element
// helper and a few shared parts. Text is always set as text, never as HTML.

const m = /[#&]t=([0-9a-f]+)/.exec(location.hash);
if (m) { try { sessionStorage.setItem('orgtomo-token', m[1]); } catch { /* private mode */ } window.__t = m[1]; location.hash = '#/today'; }
const token = window.__t || (() => { try { return sessionStorage.getItem('orgtomo-token'); } catch { return null; } })() || '';

/** What every view shares: the state from the engine (S), how to load it again and how to draw the page again. */
export const app = { S: undefined, reload: async () => {}, render: async () => {} };

/** Make an element. `on…` attributes are listeners; children are elements or text. */
export const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'value') el[k] = v; else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
};

export const toast = (text, err) => { const t = document.getElementById('toast'); t.textContent = text; t.className = `show${err ? ' err' : ''}`; clearTimeout(toast.t); toast.t = setTimeout(() => { t.className = ''; }, err ? 7000 : 2400); };

/** Ask the engine. A failure becomes an Error with `status`, `code` and a `hint` that says what to do. */
export const api = async (path, body) => {
  let res;
  try {
    res = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'x-orgtomo-token': token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw Object.assign(new Error('The panel cannot reach the engine.'), { status: 0, hint: 'Check that "orgtomo ui" is still running in your terminal. If it stopped, start it again and open the new link it prints.' });
  }
  const json = await res.json().catch(() => ({ error: `The engine answered with status ${res.status}.` }));
  if (!res.ok) {
    throw Object.assign(new Error(json.error || `The engine answered with status ${res.status}.`), { status: res.status, code: json.code, data: json, hint: res.status === 401 ? 'Go to the terminal where you started "orgtomo ui" and open the link it printed. The link carries the access token.' : res.status >= 500 ? 'This is a fault in the engine. Run "orgtomo doctor" in a terminal and report what it says.' : '' });
  }
  return json;
};
/** What a person decides about a ticket. These go to the strict route of the project, with what the screen showed of the ticket (body.seen). */
const DECISIONS = ['approve', 'reject', 'hold', 'resume', 'answer', 'deployed', 'feedback'];
/**
 * A human action or a change of settings: do it, say so, then load the state again.
 * A decision that is refused because the screen showed an older state of the ticket (409) loads the state again too.
 */
export const act = async (body, done = 'Saved') => {
  try { const r = await api(DECISIONS.includes(body.verb) && app.S?.project ? `/api/p/${app.S.project}/human` : '/api/action', body); toast(done); await app.reload(); return r; } catch (e) { toast(e.message, true); if (e.status === 409) await app.reload(); return null; }
};
export const setCfg = (file, path, value, done) => act({ verb: 'config', file, path, value }, done);

/** Replace what is inside an element. Lists are flattened and empty values are left out. */
export const put = (el, ...kids) => { el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false && k !== '')); return el; };

export const when = (iso) => (iso ? String(iso).slice(0, 16).replace('T', ' ') : '');
export const pill = (text, kind = '') => h('span', { class: `pill ${kind}` }, text);
export const table = (heads, rows, empty = 'Nothing here yet.') => (rows.length ? h('div', { class: 'scroll', tabindex: '0', role: 'region', 'aria-label': heads.filter(Boolean).join(', ') || 'Table' }, h('table', {}, h('thead', {}, h('tr', {}, heads.map((x) => h('th', { scope: 'col' }, x)))), h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c))))))) : h('p', { class: 'muted' }, empty));
export const head = (title, sub, ...right) => h('div', { class: 'head' }, h('div', {}, h('h1', {}, title), sub && h('p', {}, sub)), h('div', { class: 'row' }, right));
export const card = (title, ...kids) => h('section', { class: 'card' }, title && h('h2', {}, title), kids);
export const sw = (checked, onchange, disabled, label) => h('label', { class: 'switch', title: label }, h('input', { type: 'checkbox', checked, disabled, 'aria-label': label, onchange: (e) => onchange(e.target.checked) }), h('span'));
export const toggle = (title, desc, checked, onchange, disabled) => h('div', { class: 'card toggle' }, h('div', {}, h('h3', {}, title), h('p', {}, desc)), sw(checked, onchange, disabled, title));
export const select = (options, value, onchange, label) => h('select', { 'aria-label': label, onchange: (e) => onchange(e.target.value) }, options.map((o) => h('option', { value: o, selected: o === value }, o)));
export const selectOpts = (options, value, onchange, label) => h('select', { 'aria-label': label, onchange: (e) => onchange(e.target.value) }, options.map((o) => h('option', { value: o.value, selected: o.value === value, disabled: o.disabled }, o.label)));
export const stat = (n, text) => h('div', { class: 'card stat' }, h('b', {}, n), h('span', {}, text));
export const tile = (n, text) => h('div', { class: 'tile' }, h('b', {}, n), h('span', {}, text));

/** Nothing to show yet: say what this place is for and what to do next. */
export const empty = (title, text, ...more) => h('div', { class: 'state' }, h('h2', {}, title), text && h('p', {}, text), more);
export const loading = (text = 'Loading…') => h('div', { class: 'state', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('p', {}, text));
/** Something went wrong: say what, and what the human can do about it. */
export const failure = (e, retry) => h('div', { class: 'banner bad', role: 'alert' }, h('strong', {}, e.message || String(e)), e.hint ? h('p', {}, e.hint) : null, retry ? h('div', { class: 'row' }, h('button', { onclick: retry }, 'Try again')) : null);
/** A command to copy into a terminal or into Claude Code. */
export const command = (text) => h('pre', { class: 'cmd' }, text);

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_PARTS = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'title', 'desc', 'defs', 'marker', 'lineargradient', 'radialgradient', 'stop', 'clippath']);
/**
 * Turn a picture the engine made (SVG as text) into elements. The picture is
 * read as XML and built again piece by piece: only drawing elements are kept,
 * event handlers and links are dropped, and every name inside stays text.
 * `onRef` is called with the component when a box that carries data-ref is chosen.
 */
export function svgNode(svgText, { onRef } = {}) {
  if (!svgText) return null;
  const doc = new DOMParser().parseFromString(String(svgText), 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return null;
  const copy = (src) => {
    if (!SVG_PARTS.has(src.localName.toLowerCase())) return null;
    const el = document.createElementNS(SVG_NS, src.localName);
    for (const a of src.attributes) if (!/^on|href$|^src$/i.test(a.name) && !/javascript:|url\(\s*['"]?\s*(https?:|\/\/|data:)/i.test(a.value)) el.setAttribute(a.name, a.value);
    for (const kid of src.childNodes) {
      if (kid.nodeType === 3) el.append(document.createTextNode(kid.nodeValue));
      else if (kid.nodeType === 1) { const c = copy(kid); if (c) el.append(c); }
    }
    return el;
  };
  const svg = copy(root);
  if (!svg) return null;
  if (onRef) {
    for (const n of svg.querySelectorAll('[data-ref]')) { n.setAttribute('role', 'button'); n.setAttribute('tabindex', '0'); n.classList.add('pick'); }
    const pick = (e) => { const n = e.target.closest && e.target.closest('[data-ref]'); if (n) { e.preventDefault(); onRef(n.getAttribute('data-ref')); } };
    svg.addEventListener('click', pick);
    svg.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') pick(e); });
  }
  return svg;
}
/** A picture in a box that scrolls sideways when it is wider than the screen. */
export const picture = (svgText, opts) => { const svg = svgNode(svgText, opts); return svg ? h('div', { class: 'scroll pic', tabindex: '0', role: 'region', 'aria-label': 'Picture' }, svg) : null; };
