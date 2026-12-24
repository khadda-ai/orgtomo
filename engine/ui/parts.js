// Small parts the workbench screens share. Every part returns plain data
// (see vnode.js). Text is passed in as text and stays text.
import { v } from './vnode.js';

export const PROJECT_ID = /^prj_[0-9a-f]+$/;
/** A time as the panel shows it: date and minute, in UTC, as the engine recorded it. */
export const when = (iso) => (iso ? `${String(iso).slice(0, 16).replace('T', ' ')} UTC` : '');
export const pill = (text, kind = 'plain') => v('span', { class: `pill ${kind}` }, text);
export const code = (text) => v('code', {}, String(text ?? ''));
/** A value of a record as text. An empty value is said to be empty; it is never shown as nothing. */
export const shown = (value, W) => (value === null || value === undefined || value === '' ? W.t('wb.value.empty') : typeof value === 'string' ? value : JSON.stringify(value));

/** Places inside the panel. They are made from ids only. */
export const href = {
  today: (pid) => `#/today/${pid}`,
  console: (pid, key) => `#/console/${pid}/${encodeURIComponent(key)}`,
  explore: (pid, org, ref) => `#/explore/${pid}${org ? `/${encodeURIComponent(org)}${ref ? `/${encodeURIComponent(ref)}` : ''}` : ''}`,
  welcome: (pid) => `#/welcome/${pid}`,
  ask: (pid) => `#/ask/${pid}`,
};

/** A table with a caption and named columns. `rows` are lists of cells, or { attrs, cells }. Without rows the reason is said. */
export function table(caption, heads, rows, emptyText) {
  if (!rows.length) return v('p', { class: 'muted' }, emptyText);
  return v('div', { class: 'scroll', tabindex: '0', role: 'region', 'aria-label': caption },
    v('table', {}, v('caption', { class: 'sr' }, caption), v('thead', {}, v('tr', {}, heads.map((h) => v('th', { scope: 'col' }, h)))),
      v('tbody', {}, rows.map((r) => v('tr', r.attrs || {}, (r.cells || r).map((c) => v('td', {}, c)))))));
}
export const card = (title, ...kids) => v('section', { class: 'card' }, title ? v('h2', {}, title) : null, kids);
export const fold = (title, open, ...kids) => v('details', open ? { open: true } : {}, v('summary', {}, title), kids);
export const list = (items, cls) => v('ul', cls ? { class: cls } : {}, items.map((i) => v('li', {}, i)));
export const command = (text) => v('pre', { class: 'cmd' }, String(text));

/** The banner of a demo project. The word DEMO is the same in every language. */
export const demoBanner = (project, W) => (project?.demo ? v('div', { class: 'banner demo', role: 'note' }, v('strong', {}, 'DEMO'), ' ', W.tx('wb.demo.banner')) : null);

/** Which project, which org, who and how old: shown on every screen. A value that is not known is said to be not known. */
export function contextBar(W, { project, org, target, source, actor, as_of: asOf }) {
  const pair = (label, value) => [v('dt', {}, label), v('dd', {}, value)];
  return v('dl', { class: 'context' },
    pair(W.tx('ui.project'), [project?.label ? `${project.label} ` : '', code(project?.id || '')]),
    org ? pair(W.tx('wb.context.org'), code(org)) : null,
    target ? pair(W.tx('ui.target'), code(target)) : null,
    source ? pair(W.tx('wb.context.source'), source) : null,
    pair(W.tx('wb.context.you'), actor || W.tx('state.unknown')),
    pair(W.tx('ui.evidence_age'), asOf ? when(asOf) : W.tx('state.unknown')));
}

/** Said once per screen when a text had to be shown in English. */
export const englishNote = (W) => { const n = W.shownInEnglish().length; return n ? v('p', { class: 'banner warn english-note', role: 'note' }, W.tx('wb.english.note', { count: n, language: W.name }), ' ', v('span', { lang: 'en' }, `(${n} text(s) shown in English, marked [EN])`)) : null; };

/** A state of a whole screen or of a part: what it is, and what to do. */
export const stateBox = (title, text, ...more) => v('div', { class: 'state', role: 'status' }, v('h2', {}, title), text ? v('p', {}, text) : null, more);
export const problemBox = (title, items, ...more) => v('div', { class: 'banner bad', role: 'alert' }, v('strong', {}, title), items?.length ? list(items) : null, more);
export const warnBox = (title, ...more) => v('div', { class: 'banner warn', role: 'note' }, v('strong', {}, title), more);

/** While the engine is asked: said in words, and announced to a screen reader. */
export const loadingBox = (W) => v('div', { class: 'state', role: 'status', 'aria-live': 'polite' }, v('span', { class: 'spinner', 'aria-hidden': 'true' }), v('p', {}, W.tx('wb.loading')));
/**
 * The screen could not be loaded again and an earlier answer is shown instead. It is marked as old, with its time and
 * the reason. A failed load never looks like a good one.
 */
export const staleBox = (W, { at, message }) => v('div', { class: 'banner bad', role: 'alert' }, v('strong', {}, W.tx('wb.stale_view.title')), v('p', {}, W.tx('wb.stale_view.text', { at: when(at) })), message ? v('p', {}, message) : null,
  v('div', { class: 'row' }, v('button', { on: { click: { do: 'reload' } } }, W.t('state.retry'))));
/** A decision was refused because the screen showed an older state. Shown above the screen that was loaded again. */
export const refusedBox = (W, message) => v('div', { class: 'banner bad', role: 'alert' }, v('strong', {}, W.tx('wb.refused.title')), v('p', {}, message));

/** The word for a status of a ticket, with the kind of pill. The pill always carries the word; colour is extra. */
export const statusPill = (status, W) => pill(W.t(`status.${status}`), { running: 'acc', awaiting_human: 'warn', escalated: 'bad', blocked: 'bad', hold: 'plain', done: 'good' }[status] || 'plain');
export const outcomePill = (outcome, W) => pill(W.t(`outcome.${outcome}`), { PASS: 'good', FAIL: 'bad', HOLD: 'warn', NONE: 'plain' }[outcome] || 'plain');
export const stageName = (stage, W) => (stage ? W.t(`stage.${stage}`) : '');
