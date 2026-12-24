// A small stand-in for the page of a browser, so that the files of the panel
// that touch the page (dom.js, workbench.js, app.js) can be run in a test.
//
// It is not a browser. It keeps a tree of elements and text nodes, attributes,
// listeners and a few properties, and it can find elements by id, class, tag
// or attribute. It draws nothing, has no layout and no focus order of its own,
// and it does not parse markup: there is no innerHTML here at all, so a script
// that tried to use it would fail.
//
// What it adds to a request, as a browser does: the address of the page, and
// for a POST the Origin header.

class FakeNode {
  constructor() { this.childNodes = []; this.parentNode = null; }
  append(...kids) { for (const k of kids) { const n = typeof k === 'string' ? new FakeText(k) : k; if (n.parentNode) n.parentNode.childNodes = n.parentNode.childNodes.filter((x) => x !== n); n.parentNode = this; this.childNodes.push(n); } }
  replaceChildren(...kids) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; this.append(...kids); }
  remove() { if (this.parentNode) { this.parentNode.childNodes = this.parentNode.childNodes.filter((x) => x !== this); this.parentNode = null; } }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(value) { this.replaceChildren(new FakeText(String(value))); }
}
class FakeText extends FakeNode {
  constructor(text) { super(); this.nodeType = 3; this.nodeValue = String(text); }
  get textContent() { return this.nodeValue; }
  set textContent(value) { this.nodeValue = String(value); }
}
const BOOLEANS = ['checked', 'selected', 'disabled', 'hidden', 'open', 'required'];
class FakeElement extends FakeNode {
  constructor(tag, ns = null) {
    super();
    this.nodeType = 1; this.localName = String(tag); this.tagName = String(tag).toUpperCase(); this.namespaceURI = ns;
    this.attrs = new Map(); this.listeners = new Map(); this.value = ''; this.type = '';
    for (const b of BOOLEANS) this[b] = false;
    this.onchange = null; this.focused = 0;
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'type') this.type = String(v); if (k === 'value' && this.localName === 'option') this.value = String(v); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  get id() { return this.getAttribute('id') || ''; }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get classList() { const el = this; return { add: (c) => el.setAttribute('class', `${el.className} ${c}`.trim()), contains: (c) => el.className.split(/\s+/).includes(c) }; }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]); }
  /** Send an event to this element, as a click or a key press of a person would. */
  async fire(type, extra = {}) { const event = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra }; for (const fn of this.listeners.get(type) || []) await fn(event); if (type === 'change' && this.onchange) await this.onchange(event); return event; }
  focus() { this.focused += 1; }
  /** Every element below this one, in document order. */
  all() { const out = []; const walk = (n) => { for (const c of n.childNodes) if (c.nodeType === 1) { out.push(c); walk(c); } }; walk(this); return out; }
  matches(sel) {
    const m = /^([a-z0-9]*)(?:#([\w-]+))?((?:\.[\w-]+)*)(?:\[([\w-]+)(?:="?([^"\]]*)"?)?\])?$/i.exec(sel.trim());
    if (!m) throw new Error(`The stand-in page does not know the selector "${sel}".`);
    const [, tag, id, classes, attr, value] = m;
    if (tag && this.localName !== tag.toLowerCase()) return false;
    if (id && this.id !== id) return false;
    for (const c of (classes || '').split('.').filter(Boolean)) if (!this.className.split(/\s+/).includes(c)) return false;
    if (attr && (!this.attrs.has(attr) || (value !== undefined && this.attrs.get(attr) !== value))) return false;
    return true;
  }
  /** True when this element fits a selector of simple parts, the last part for the element itself and the ones before it for its ancestors ("#nav a"). */
  fits(sel) {
    const parts = sel.trim().split(/\s+/);
    if (!this.matches(parts.at(-1))) return false;
    let up = this.parentNode;
    for (const part of parts.slice(0, -1).reverse()) { while (up && !(up.nodeType === 1 && up.matches(part))) up = up.parentNode; if (!up) return false; up = up.parentNode; }
    return true;
  }
  querySelectorAll(sel) { return this.all().filter((e) => sel.split(',').some((s) => e.fits(s))); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

/**
 * Put a page in place of the globals a browser gives: document, window, location, sessionStorage and fetch.
 * @param {{origin: string, hash?: string}} opts origin: where the panel is served; hash: the address the page is opened with
 * @returns {{document: object, main: object, text: () => string, find: (sel: string) => object[], named: (name: string) => object|null, go: (hash: string) => Promise<void>, until: (test: () => boolean, what: string) => Promise<void>, requests: object[], restore: () => void}}
 */
export function openPage({ origin, hash = '' }) {
  const doc = new FakeElement('#document');
  const html = new FakeElement('html'); html.lang = 'en';
  const body = new FakeElement('body');
  doc.append(html); html.append(body);
  const make = (tag, attrs = {}, text = '') => { const el = new FakeElement(tag); for (const [k, val] of Object.entries(attrs)) el.setAttribute(k, val); if (text) el.append(text); return el; };
  // the elements index.html holds before any script runs
  const side = make('aside', { class: 'side' });
  body.append(make('a', { class: 'skip', href: '#main' }, 'Skip to the content'), side, make('main', { id: 'main', tabindex: '-1' }), make('div', { id: 'toast', role: 'status' }));
  side.append(make('small', { id: 'company' }), make('label', { id: 'project-label' }), make('select', { id: 'project-pick' }), make('label', { id: 'language-label' }), make('select', { id: 'language-pick' }), make('nav', { id: 'nav' }), make('div', { id: 'foot' }));
  const document = {
    documentElement: html, body, title: '',
    createElement: (tag) => new FakeElement(tag), createElementNS: (ns, tag) => new FakeElement(tag, ns), createTextNode: (text) => new FakeText(text),
    getElementById: (id) => doc.all().find((e) => e.id === id) || null, querySelector: (sel) => doc.querySelector(sel), querySelectorAll: (sel) => doc.querySelectorAll(sel),
  };
  const listeners = new Map();
  let current = hash;
  const location = { get hash() { return current; }, set hash(value) { const next = String(value); if (next === current) return; current = next; for (const fn of listeners.get('hashchange') || []) Promise.resolve().then(fn); } };
  const store = new Map();
  const sessionStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, val) => { store.set(k, String(val)); }, removeItem: (k) => { store.delete(k); }, key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; } };
  const window = { location, sessionStorage, scrollTo() {}, addEventListener: (type, fn) => { listeners.set(type, [...(listeners.get(type) || []), fn]); }, confirm: () => true };
  const requests = [];
  const realFetch = globalThis.fetch;
  const fetch = (path, init = {}) => { const method = init.method || 'GET'; requests.push({ method, path: String(path), body: init.body || null }); return realFetch(`${origin}${path}`, { ...init, headers: { ...(init.headers || {}), ...(method === 'POST' ? { origin } : {}) } }); };
  const before = Object.fromEntries(['document', 'window', 'location', 'sessionStorage', 'fetch'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.assign(globalThis, { document, window, location, sessionStorage, fetch });
  const main = document.getElementById('main');
  const nameOf = (el) => el.getAttribute('aria-label') || el.textContent.replace(/\s+/g, ' ').trim();
  const until = async (test, what) => { for (let i = 0; i < 400; i++) { if (test()) return; await new Promise((r) => setTimeout(r, 15)); } throw new Error(`The stand-in page waited in vain for: ${what}. Its last notice: "${document.getElementById('toast').textContent}". It shows: ${main.textContent.replace(/\s+/g, ' ').slice(0, 300)}`); };
  return {
    document, main, requests, storage: store, until,
    text: () => main.textContent.replace(/\s+/g, ' ').trim(),
    find: (sel) => doc.querySelectorAll(sel),
    /** The button, link or other control with this name. */
    named: (name) => doc.all().find((e) => ['button', 'a', 'g'].includes(e.localName) && nameOf(e) === name) || null,
    go: async (to) => { location.hash = to; await new Promise((r) => setTimeout(r, 0)); },
    restore: () => { for (const [k, d] of Object.entries(before)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } },
  };
}
