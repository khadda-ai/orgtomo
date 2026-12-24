// A screen as plain data. The workbench screens (today.js, explorer.js,
// console.js, welcome.js, ask.js) do not touch the page: each one returns a
// tree of { tag, attrs, kids }, and workbench.js turns a tree into elements.
//
// That gives two things:
//   - a screen can be checked without a browser: which controls it has, what
//     each one is called, what each one would do
//   - there is exactly one place where text becomes part of the page, and that
//     place only ever makes text nodes. Text from a ticket, a note, an e-mail
//     or an org cannot become markup, a link or a button, because no screen
//     can express that: a link is made from an id by the screen itself, and an
//     action is a small object from a fixed list, never a piece of text.
//
// This file has no import and uses nothing of the browser.

/** A node of a screen. Children are nodes or text; empty values are left out. */
export const v = (tag, attrs, ...kids) => ({ tag, attrs: attrs || {}, kids: kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false && k !== '').map((k) => (typeof k === 'object' ? k : String(k))) });

/** Elements a screen may use. Nothing that loads, frames or runs something is in this list. */
export const TAGS = new Set(['div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'thead', 'tbody', 'tr', 'th', 'td', 'section', 'article', 'header', 'footer', 'nav', 'details', 'summary',
  'button', 'a', 'label', 'input', 'select', 'option', 'textarea', 'fieldset', 'legend', 'code', 'pre', 'strong', 'em', 'small', 'hr', 'br',
  'svg', 'g', 'rect', 'line', 'path', 'circle', 'text', 'title', 'desc']);
export const SVG_TAGS = new Set(['svg', 'g', 'rect', 'line', 'path', 'circle', 'text', 'title', 'desc']);
/** Attributes a screen may set. `on` is not text: it maps an event to an action object. */
const ATTRS = new Set(['class', 'id', 'for', 'href', 'type', 'name', 'value', 'placeholder', 'rows', 'checked', 'selected', 'disabled', 'hidden', 'open', 'role', 'tabindex', 'scope', 'colspan', 'lang', 'dir', 'title', 'autocomplete', 'inputmode', 'min', 'max', 'required',
  'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'rx', 'cx', 'cy', 'r', 'd', 'text-anchor', 'focusable', 'on']);
const ARIA = /^(aria-[a-z]+|data-[a-z-]+)$/;
const EVENTS = new Set(['click', 'change', 'submit', 'keydown', 'input']);
/** What a control may do. An action is an object { do: <one of these>, ... }; the workbench knows no other. */
export const ACTIONS = new Set(['go', 'human', 'reload', 'pick-project', 'set-language', 'explore', 'find', 'compare', 'wizard', 'wizard-check', 'wizard-apply', 'first-sync', 'demo', 'ask']);
const INPUT_TYPES = new Set(['text', 'search', 'checkbox', 'radio', 'number']);

/** Call fn for every node of a tree (not for text). */
export function walk(node, fn, parents = []) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn, parents)); return; }
  fn(node, parents);
  for (const k of node.kids || []) walk(k, fn, [...parents, node]);
}
/** The text inside a node, in reading order. */
export const textOf = (node) => (typeof node === 'string' ? node : Array.isArray(node) ? node.map(textOf).join(' ') : node && node.tag !== 'title' && node.tag !== 'desc' ? (node.kids || []).map(textOf).join(' ') : '').replace(/\s+/g, ' ').trim();
/** Every node of a tree that matches the test. */
export const find = (tree, test) => { const out = []; walk(tree, (n) => { if (test(n)) out.push(n); }); return out; };

/**
 * What is wrong with a tree as far as safety goes. An empty list means it can be put on the page.
 * The same check runs before every screen is shown; a tree with a problem is not shown.
 */
export function safeProblems(tree) {
  const out = [];
  walk(tree, (n) => {
    if (typeof n.tag !== 'string' || !TAGS.has(n.tag)) { out.push(`"${n.tag}" is not an element a screen may use`); return; }
    for (const [k, val] of Object.entries(n.attrs || {})) {
      if (/^on./i.test(k)) { out.push(`<${n.tag}> sets "${k}": a handler is never given as text`); continue; }
      if (!ATTRS.has(k) && !ARIA.test(k)) { out.push(`<${n.tag}> sets "${k}", which a screen may not set`); continue; }
      if (k === 'on') {
        if (!val || typeof val !== 'object') { out.push(`<${n.tag}>: "on" must map events to actions`); continue; }
        for (const [ev, action] of Object.entries(val)) {
          if (!EVENTS.has(ev)) out.push(`<${n.tag}> listens to "${ev}", which is not allowed`);
          if (!action || typeof action !== 'object' || !ACTIONS.has(action.do)) out.push(`<${n.tag}>: "${action && action.do}" is not an action of the workbench`);
        }
        continue;
      }
      if (val !== null && typeof val === 'object') out.push(`<${n.tag}> ${k} is not plain text`);
      // a link stays inside the panel: it is a place of the panel, made from an id
      if (k === 'href' && !/^#\/[A-Za-z0-9/%._~:@!$&'()*+,;=-]*$/.test(String(val))) out.push(`<${n.tag}> links to "${String(val).slice(0, 60)}", which is not a place inside the panel`);
      if (k === 'type' && n.tag === 'input' && !INPUT_TYPES.has(String(val))) out.push(`<input type="${val}"> is not used by the workbench`);
      if (/^\s*(javascript|data|vbscript):/i.test(String(val)) && k !== 'value' && k !== 'placeholder') out.push(`<${n.tag}> ${k} carries a scheme that can run something`);
    }
    if (n.tag === 'a' && !n.attrs.href) out.push('<a> without a place to go');
  });
  return out;
}

const INTERACTIVE = new Set(['button', 'a', 'input', 'select', 'textarea', 'summary']);
const isControl = (n) => INTERACTIVE.has(n.tag) || n.attrs.tabindex === '0' || ['button', 'link', 'checkbox', 'tab'].includes(n.attrs.role);
/** The name assistive technology reads for a node: its label attribute, else its text. */
export const nameOf = (n) => String(n.attrs['aria-label'] || '').trim() || textOf(n);
const FIELDS = new Set(['input', 'select', 'textarea']);
/** The words of a label without the field that sits inside it. */
const labelText = (label) => (label.kids || []).filter((k) => typeof k === 'string' || !FIELDS.has(k.tag)).map(textOf).join(' ').replace(/\s+/g, ' ').trim();
/** The name of a control where it stands: a field takes it from its own label attribute, else from the label around it. */
export const controlName = (n, parents = []) => (FIELDS.has(n.tag) ? String(n.attrs['aria-label'] || '').trim() || labelText([...parents].reverse().find((p) => p.tag === 'label') || { kids: [] }) : nameOf(n));

/**
 * What is wrong with a tree as far as use without a mouse or without sight goes.
 *   - every control has a name; a field has a label
 *   - what reacts to a click can be reached with the keyboard
 *   - a table names its columns; a picture has a text alternative
 *   - there is one main heading
 */
export function a11yProblems(tree) {
  const out = [];
  let h1 = 0;
  walk(tree, (n, parents) => {
    if (n.tag === 'h1') h1 += 1;
    if (isControl(n) && !controlName(n, parents)) out.push(`<${n.tag}${n.attrs.class ? ` class="${n.attrs.class}"` : ''}> has no name`);
    if (n.attrs.on?.click && !INTERACTIVE.has(n.tag) && n.attrs.tabindex !== '0') out.push(`<${n.tag}> reacts to a click and cannot be reached with the keyboard`);
    if (n.attrs.on?.click && !INTERACTIVE.has(n.tag) && !n.attrs.role) out.push(`<${n.tag}> reacts to a click and does not say what it is (role)`);
    if (n.tag === 'table') {
      const heads = find(n, (x) => x.tag === 'th');
      if (!heads.length) out.push('a table has no column names');
      if (heads.some((th) => !th.attrs.scope)) out.push('a column name of a table does not say what it heads (scope)');
      if (!find(n, (x) => x.tag === 'caption').length && !n.attrs['aria-label']) out.push('a table has no caption');
    }
    if (n.tag === 'svg') {
      if (!['img', 'group'].includes(n.attrs.role)) out.push('a picture does not say what it is (role)');
      if (!find(n, (x) => x.tag === 'title').length && !n.attrs['aria-label']) out.push('a picture has no title');
      if (n.attrs.role === 'img' && !find(n, (x) => x.tag === 'desc').length) out.push('a picture has no text alternative');
    }
    if (parseInt(n.attrs.tabindex, 10) > 0) out.push('a positive tabindex changes the order of the keyboard');
  });
  if (h1 !== 1) out.push(`a screen has one main heading; this one has ${h1}`);
  return out;
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);
/** A tree as text, for reading and for tests. Every piece of text and every attribute value is escaped. Actions are left out. */
export function toHtml(node) {
  if (typeof node === 'string') return esc(node);
  if (Array.isArray(node)) return node.map(toHtml).join('');
  if (!node) return '';
  const attrs = Object.entries(node.attrs || {}).filter(([k, val]) => k !== 'on' && val !== false && val !== null && val !== undefined).map(([k, val]) => (val === true ? ` ${k}` : ` ${k}="${esc(val)}"`)).join('');
  return `<${node.tag}${attrs}>${(node.kids || []).map(toHtml).join('')}</${node.tag}>`;
}

/** Every action a tree can start, with the name of the control that starts it. */
export const actionsOf = (tree) => { const out = []; walk(tree, (n, parents) => { for (const [event, action] of Object.entries(n.attrs.on || {})) out.push({ event, action, name: controlName(n, parents), tag: n.tag, disabled: Boolean(n.attrs.disabled) }); }); return out; };
