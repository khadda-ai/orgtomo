// The Ask box: one read-only question about the selected project. It shows
// the answer of GET /api/ask: its status first, then every fact with its
// sources, what is not known, and a "more" control when there is more.
//
// The question service is plugged in on the server (engine/lib/ui/ask.js). A
// build without it answers "not available", and this screen says exactly that.
//
// A screen is plain data (see vnode.js). The text of a fact, of a source and
// of a gap is placed as text.
import { v } from './vnode.js';
import { when, pill, code, card, list, demoBanner, contextBar, englishNote, warnBox } from './parts.js';

/** The states an answer can have, each with its own wording. An answer is never shown without its state. */
export const ASK_STATUS = { ANSWERED: 'good', PARTIAL: 'warn', UNKNOWN: 'plain', CONFLICT: 'bad', NEEDS_SCOPE: 'warn', REFUSED: 'bad' };

/** The answer part of the screen, for one answer of the service (or for the error it gave). */
export function answerNodes(answer, W) {
  if (!answer) return [];
  if (answer.error) return [warnBox(answer.code === 'ASK_NOT_AVAILABLE' ? W.t('wb.ask.not_available') : W.t('wb.ask.failed'), v('p', {}, answer.error))];
  const known = Object.prototype.hasOwnProperty.call(ASK_STATUS, answer.status);
  const facts = Array.isArray(answer.facts) ? answer.facts : [];
  return [
    v('p', { role: 'status' }, pill(known ? W.t(`wb.ask.status.${answer.status}`) : W.t('ui.unknown'), known ? ASK_STATUS[answer.status] : 'plain'), ' ', code(String(answer.status || '')), ' ', v('span', { class: 'muted' }, W.tx('wb.ask.status.text'))),
    answer.question ? v('p', {}, v('strong', {}, W.tx('wb.ask.question'), ': '), answer.question) : null,
    answer.scope ? v('p', { class: 'muted small' }, W.tx('ui.project'), ': ', code(answer.scope.project || ''), answer.scope.org ? [' · ', W.tx('wb.context.org'), ': ', code(answer.scope.org)] : null) : null,
    v('h3', {}, W.tx('wb.ask.facts', { count: facts.length })),
    facts.length ? v('ol', { class: 'facts-list' }, facts.map((f) => v('li', {},
      v('p', {}, f.id ? [code(String(f.id)), ' '] : null, f.text, ' ', f.kind ? pill(String(f.kind), 'plain') : null, f.state ? [' ', pill(String(f.state), 'plain')] : null, f.confidence !== undefined && f.confidence !== null ? [' ', v('span', { class: 'muted small' }, W.tx('wb.ask.confidence'), ': ', String(f.confidence))] : null),
      (f.sources || []).length ? list(f.sources.map((s) => [v('strong', {}, String(s.type || '')), ' ', code(`${String(s.ref || '')}${s.line ? `:${s.line}` : ''}`), s.at ? ` ${when(s.at)}` : '', s.by ? ` ${s.by}` : '']), 'sources') : v('p', { class: 'banner warn', role: 'note' }, W.tx('wb.ask.no_source'))))) : v('p', { class: 'muted' }, W.tx('wb.ask.no_facts')),
    v('h3', {}, W.tx('wb.ask.gaps')),
    (answer.gaps || []).length ? list(answer.gaps) : v('p', { class: 'muted' }, W.tx('wb.ask.no_gaps')),
    (answer.candidates || []).length ? [v('h3', {}, W.tx('wb.ask.candidates')), list(answer.candidates.map((c) => [code(String(c.ref || '')), ': ', c.why || '']))] : null,
    answer.next?.cursor ? v('div', { class: 'row' }, v('button', { on: { click: { do: 'ask', cursor: String(answer.next.cursor) } } }, W.t('wb.ask.more'))) : null,
  ];
}

/**
 * @param {{project: object, orgs?: string[]}} state the selected project and its orgs
 * @param {object} W the words (see words.js)
 * @param {{q?: string, answer?: object, loading?: boolean}} ui the question that was typed and what came back
 * @returns {object[]} the screen as plain nodes
 */
export function askScreen(state, W, ui = {}) {
  const p = state.project;
  return [
    demoBanner(p, W),
    v('div', { class: 'head' }, v('div', {}, v('h1', {}, W.tx('wb.ask.title')), v('p', {}, W.tx('wb.ask.sub')))),
    contextBar(W, { project: p, actor: p.actor }),
    card(null,
      v('div', { class: 'row' }, v('label', { class: 'grow' }, W.tx('wb.ask.label'), v('input', { type: 'search', id: 'ask-q', value: ui.q || '', autocomplete: 'off', on: { keydown: { do: 'ask', on_key: 'Enter' } } })),
        (state.orgs || []).length ? v('label', { class: 'inline' }, W.tx('wb.context.org'), v('select', { id: 'ask-org' }, [v('option', { value: '' }, W.t('wb.ask.any_org')), ...state.orgs.map((o) => v('option', { value: o, selected: o === ui.org }, o))])) : null,
        v('button', { class: 'primary', on: { click: { do: 'ask' } } }, W.t('wb.ask.do'))),
      v('p', { class: 'muted small' }, W.tx('wb.ask.read_only'))),
    ui.loading ? v('p', { role: 'status' }, W.tx('wb.loading')) : null,
    ui.answer ? card(W.tx('wb.ask.answer'), answerNodes(ui.answer, W)) : null,
    englishNote(W),
  ];
}
