// The field and save explorer: one component with who reads it, who writes
// it, who may see or edit it, where each of these is known from and what ran.
//
// The picture and the table are two views of the same rows. Each row of the
// answer becomes one box in the picture and one line in the table, both named
// by the id of the row (data-row), with the same words. A person who uses a
// screen reader or the keyboard gets every box as a control with a full name,
// in the order of the table, and the table itself.
//
// Three things are always on the screen: how many links were left out and
// why, which links do not run, and what the map cannot know.
//
// A screen is plain data (see vnode.js). Names of components are API names;
// they are shown as they are and never translated.
import { v } from './vnode.js';
import { when, pill, code, shown, table, card, fold, list, command, demoBanner, contextBar, englishNote, stateBox, warnBox, href } from './parts.js';

export const RELATIONS = ['reads', 'writes', 'access', 'runs', 'tests', 'refers'];
const CONF = { confirmed: 'good', proven: 'acc', inferred: 'warn' };
const place = (w) => (w.file ? `${w.file}${w.line ? `:${w.line}` : ''}` : w.witness || '');

/** The words of one row, used by the picture and by the table alike. */
export function rowWords(r, center, W) {
  const where = r.where.map(place).filter(Boolean);
  return {
    id: r.id,
    sentence: r.dir === 'in' ? W.t(`wb.rel.in.${r.relation}`, { other: r.other, center }) : W.t(`wb.rel.out.${r.relation}`, { other: r.other, center }),
    relation: W.t(`wb.rel.${r.relation}`),
    label: r.label,
    rights: r.rights ? r.rights.join(', ') : '',
    confidence: r.confidence ? W.t(`wb.conf.${r.confidence}`) : W.t('state.unknown'),
    runs: r.running ? W.t('wb.runs.yes') : W.t('wb.runs.no'),
    where: where.length ? where.join('; ') : W.t('wb.where.not_recorded'),
    from: W.t(`wb.known_from.${r.known_from === 'file' ? 'file' : r.known_from === 'org' ? 'org' : 'none'}`),
  };
}
/** The full name of a row, as a screen reader says it. */
export const rowName = (w) => `${w.sentence}. ${w.label}${w.rights ? ` (${w.rights})` : ''}. ${w.confidence}. ${w.runs}. ${w.from}: ${w.where}`;

/** The sentence that says how many links there are and how many are not on the screen, with the numbers. */
export function countsText(c, W) {
  const parts = [W.t('wb.counts.held', { held: c.held, read: c.read }), W.t('wb.counts.shown', { shown: c.shown, matching: c.matching })];
  if (c.filtered_out > 0) parts.push(W.t('wb.counts.filtered', { count: c.filtered_out }));
  if (c.not_shown > 0) parts.push(W.t('wb.counts.not_shown', { count: c.not_shown }));
  if (c.partial) parts.push(W.t('wb.counts.partial', { count: c.not_read }));
  if (c.not_running > 0) parts.push(W.t('wb.counts.not_running', { count: c.not_running }));
  return parts.join(' ');
}

/**
 * The picture: the component in the middle, what acts on it on the left, what it acts on on the right.
 * Every box is a control with the full name of its row; Enter opens that component.
 */
export function pictureOf(view, W) {
  const pid = view.project.id;
  const center = view.component.ref;
  const left = view.rows.filter((r) => r.dir === 'in');
  const right = view.rows.filter((r) => r.dir === 'out');
  const rowH = 46;
  const height = Math.max(120, Math.max(left.length, right.length, 1) * rowH + 40);
  const width = 980;
  const mid = { x: 370, y: height / 2 - 20, w: 240, h: 40 };
  const short = (s, n = 34) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const box = (r, i, side) => {
    const w = rowWords(r, center, W);
    const x = side === 'in' ? 10 : 720;
    const y = 20 + i * rowH;
    const edge = side === 'in' ? { x1: x + 250, y1: y + 18, x2: mid.x, y2: mid.y + mid.h / 2 } : { x1: mid.x + mid.w, y1: mid.y + mid.h / 2, x2: x, y2: y + 18 };
    return v('g', { class: `node ${r.relation}${r.running ? '' : ' idle'}`, role: 'button', tabindex: '0', focusable: 'true', 'data-row': r.id, 'aria-label': rowName(w), on: { click: { do: 'go', to: href.explore(pid, view.org, r.other) } } },
      v('line', { ...edge, class: `edge ${r.relation}${r.running ? '' : ' idle'}` }),
      v('rect', { x, y, width: 250, height: 36, rx: 6 }),
      v('text', { x: x + 8, y: y + 15, class: 'node-name' }, short(r.other)),
      // the kind of link is written on the box: the colour of the line is never the only sign
      v('text', { x: x + 8, y: y + 30, class: 'node-rel' }, short(`${w.relation} · ${r.label}${r.running ? '' : ` · ${w.runs}`}`, 40)));
  };
  return v('svg', { class: 'explorer-picture', viewBox: `0 0 ${width} ${height}`, width: String(width), height: String(height), role: 'group', 'aria-label': W.t('wb.picture.title', { ref: center, count: view.rows.length }) },
    v('title', {}, W.t('wb.picture.title', { ref: center, count: view.rows.length })),
    v('desc', {}, `${countsText(view.counts, W)} ${W.t('wb.picture.desc')}`),
    v('g', { class: 'node center' }, v('rect', { x: mid.x, y: mid.y, width: mid.w, height: mid.h, rx: 6 }), v('text', { x: mid.x + 8, y: mid.y + 25, class: 'node-name' }, short(center, 32))),
    left.map((r, i) => box(r, i, 'in')), right.map((r, i) => box(r, i, 'out')));
}

/** The table: the same rows, one line each, with the same words as the picture. */
export function tableOf(view, W) {
  const pid = view.project.id;
  const center = view.component.ref;
  return table(W.t('wb.table.title', { ref: center, count: view.rows.length }),
    [W.t('wb.table.what'), W.t('wb.component'), W.t('wb.table.relation'), W.t('wb.table.label'), W.t('wb.table.sure'), W.t('wb.table.runs'), W.t('wb.table.where')],
    view.rows.map((r) => {
      const w = rowWords(r, center, W);
      return { attrs: { 'data-row': r.id }, cells: [w.sentence, v('a', { href: href.explore(pid, view.org, r.other) }, r.other), w.relation, [code(w.label), w.rights ? ` (${w.rights})` : ''], pill(w.confidence, CONF[r.confidence] || 'plain'), r.running ? w.runs : pill(w.runs, 'warn'), [w.from, ': ', r.where.length ? list(r.where.map((x) => [code(place(x)), x.detail ? ` ${x.detail}` : ''])) : w.where]] };
    }), W.t('wb.table.none'));
}

function orgPicker(view, W) {
  const sources = (o) => [{ value: 'default', text: W.t('wb.source.default') }, ...(o.local_map ? [{ value: 'local', text: W.t('wb.source.local') }] : []), ...o.snapshots.map((s) => ({ value: s.current ? 'head' : s.id, text: W.t(s.current ? 'wb.source.head' : 'wb.source.snapshot', { seq: s.seq, at: when(s.verified_at) }) }))];
  const me = view.orgs.find((o) => o.org === view.org) || { snapshots: [] };
  return v('div', { class: 'row' },
    v('label', { class: 'inline' }, W.tx('wb.context.org'), v('select', { id: 'explore-org', on: { change: { do: 'explore', value_from: { org: 'explore-org' }, reset: ['snapshot'] } } }, view.orgs.filter((o) => !o.production).map((o) => v('option', { value: o.org, selected: o.org === view.org }, `${o.org} (${o.role})`)))),
    v('label', { class: 'inline' }, W.tx('wb.context.source'), v('select', { id: 'explore-source', on: { change: { do: 'explore', value_from: { snapshot: 'explore-source' } } } }, sources(me).map((s) => v('option', { value: s.value, selected: s.value === (view.asked?.snapshot || 'default') }, s.text)))));
}

function searchCard(view, W, ui) {
  const f = ui.found;
  return card(W.tx('wb.explore.find'),
    v('div', { class: 'row' }, v('label', { class: 'grow' }, W.tx('wb.explore.find.label'), v('input', { type: 'search', id: 'explore-q', value: ui.q || '', placeholder: 'Case, Follow_Up_Reason__c', autocomplete: 'off', on: { keydown: { do: 'find', value_from: { q: 'explore-q' }, on_key: 'Enter' } } })),
      v('button', { class: 'primary', on: { click: { do: 'find', value_from: { q: 'explore-q' } } } }, W.t('ui.search'))),
    f ? [v('p', { role: 'status' }, W.tx('wb.explore.found', { shown: f.shown, total: f.total }), f.not_shown > 0 ? [' ', W.tx('wb.explore.found.more', { count: f.not_shown })] : null),
      f.items.length ? list(f.items.map((i) => [v('a', { href: href.explore(view.project.id, view.org, i.ref) }, i.ref), i.label ? [' ', i.label] : null]), 'plain') : null] : null);
}

function versionsCard(view, W) {
  if (!view.versions.length) return null;
  return card(W.tx('wb.versions.title'), v('p', { class: 'muted' }, W.tx('wb.versions.text', { org: view.org })),
    table(W.t('wb.versions.title'), [W.t('wb.versions.flow'), W.t('wb.versions.active'), W.t('wb.versions.latest'), W.t('wb.table.label'), W.t('wb.versions.checked')],
      view.versions.map((x) => (x.known
        ? [code(x.flow), x.active ? `${x.active.number} (${x.active.status})` : pill(W.t('wb.versions.none_active'), 'warn'), x.latest ? `${x.latest.number} (${x.latest.status})` : W.t('state.unknown'), [code(x.label), x.latest_is_active ? '' : [' ', pill(W.t('wb.versions.latest_not_active'), 'warn')]], when(x.checked_at)]
        : [code(x.flow), W.t('wb.versions.unknown'), W.t('wb.versions.unknown'), code('UNKNOWN'), W.t('wb.today.facts.never')])), ''));
}

function compareCard(view, W, ui) {
  const sides = view.orgs.filter((o) => !o.production).flatMap((o) => [...(o.local_map ? [{ value: `${o.org}@local`, text: `${o.org}: ${W.t('wb.source.local')}` }] : []), ...o.snapshots.map((s) => ({ value: `${o.org}@${s.current ? 'head' : s.id}`, text: `${o.org}: ${W.t(s.current ? 'wb.source.head' : 'wb.source.snapshot', { seq: s.seq, at: when(s.verified_at) })}` }))]);
  const d = ui.diff;
  const side = (x) => `${x.org}${x.snapshot ? ` @ ${x.snapshot}` : ''}`;
  const rowsOf = (rows) => rows.map((r) => [code(r.other), W.t(`wb.rel.${r.relation}`), code(r.label), r.running ? W.t('wb.runs.yes') : W.t('wb.runs.no')]);
  const heads = [W.t('wb.component'), W.t('wb.table.relation'), W.t('wb.table.label'), W.t('wb.table.runs')];
  return card(W.tx('wb.compare.title'), v('p', { class: 'muted' }, W.tx('wb.compare.text')),
    v('div', { class: 'row' },
      v('label', { class: 'inline' }, W.tx('wb.compare.a'), v('select', { id: 'compare-a' }, sides.map((s) => v('option', { value: s.value, selected: s.value === (ui.a || sides[0]?.value) }, s.text)))),
      v('label', { class: 'inline' }, W.tx('wb.compare.b'), v('select', { id: 'compare-b' }, sides.map((s) => v('option', { value: s.value, selected: s.value === (ui.b || sides[1]?.value || sides[0]?.value) }, s.text)))),
      v('button', { on: { click: { do: 'compare', value_from: { a: 'compare-a', b: 'compare-b' } } } }, W.t('wb.compare.do'))),
    d ? [
      !d.comparable ? warnBox(W.t('wb.compare.not_comparable'), list([d.a, d.b].filter((x) => x.state !== 'present').map((x) => `${side(x)}: ${W.t(`wb.compare.state.${x.state}`)}`))) : null,
      v('p', { role: 'status' }, W.tx('wb.compare.summary', { same: d.same, only_a: d.only_a.length, only_b: d.only_b.length, changed: d.changed.length, a: side(d.a), b: side(d.b) })),
      d.flows.length ? table(W.t('wb.compare.flows'), [W.t('wb.versions.flow'), side(d.a), side(d.b), W.t('wb.compare.differs')],
        d.flows.map((f) => { const say = (x) => (x.known ? W.t('wb.compare.version', { active: x.active ?? W.t('wb.versions.none_active'), latest: x.latest ?? W.t('state.unknown'), status: x.latest_status || '' }) : W.t('wb.versions.unknown')); return [code(f.flow), [say(f.a), ' ', f.a.known ? code(f.a.label) : ''], [say(f.b), ' ', f.b.known ? code(f.b.label) : ''], f.differs === null ? pill(W.t('state.unknown'), 'plain') : f.differs ? pill(W.t('wb.yes'), 'warn') : W.t('wb.no')]; }), '') : null,
      d.only_a.length ? [v('h3', {}, W.tx('wb.compare.only', { side: side(d.a) })), table(W.t('wb.compare.only', { side: side(d.a) }), heads, rowsOf(d.only_a), '')] : null,
      d.only_b.length ? [v('h3', {}, W.tx('wb.compare.only', { side: side(d.b) })), table(W.t('wb.compare.only', { side: side(d.b) }), heads, rowsOf(d.only_b), '')] : null,
      d.changed.length ? [v('h3', {}, W.tx('wb.compare.changed')), table(W.t('wb.compare.changed'), [W.t('wb.component'), side(d.a), side(d.b)], d.changed.map((c) => [code(c.other), `${c.a.label} · ${c.a.running ? W.t('wb.runs.yes') : W.t('wb.runs.no')}`, `${c.b.label} · ${c.b.running ? W.t('wb.runs.yes') : W.t('wb.runs.no')}`]), '')] : null,
    ] : null);
}

function accessCard(view, W) {
  const a = view.access;
  if (!a) return null;
  return card(W.tx('wb.access.title'), v('p', { class: 'muted' }, W.tx('wb.access.text')),
    table(W.t('wb.access.title'), [W.t('wb.access.by'), W.t('wb.access.see'), W.t('wb.access.edit'), W.t('wb.table.where')],
      a.grants.map((g) => [code(g.by), g.takes_away ? W.t('wb.access.takes_away') : g.rights.includes('read') ? W.t('wb.yes') : W.t('wb.no'), g.takes_away ? W.t('wb.access.takes_away') : g.rights.includes('edit') ? W.t('wb.yes') : W.t('wb.no'), g.where.map(place).join('; ') || W.t('wb.where.not_recorded')]), W.t('wb.access.none')),
    a.personas.length ? table(W.t('wb.access.people'), [W.t('wb.access.person'), W.t('wb.access.see'), W.t('wb.access.edit')], a.personas.map((p) => [p.persona, [code(p.read.label), ' ', p.read.reasons[0] || ''], [code(p.edit.label), ' ', p.edit.reasons[0] || '']]), '') : v('p', { class: 'muted' }, W.tx('wb.access.no_persona')));
}

function saveCard(view, W) {
  const s = view.save;
  return card(W.tx('wb.save.title'),
    !s ? v('p', { class: 'muted' }, W.tx('wb.save.none')) : s.error ? v('p', { class: 'banner warn', role: 'note' }, s.error) : [
      v('p', {}, pill('CANDIDATE', 'plain'), ' ', W.tx('wb.save.may_run', { object: s.object })),
      table(W.t('wb.save.title'), [W.t('wb.save.step'), W.t('wb.component'), W.t('wb.status'), W.t('wb.save.reads'), W.t('wb.save.writes'), W.t('wb.save.order')],
        s.steps.flatMap((st) => st.items.map((i) => [`${st.step}. ${st.title}`, v('a', { href: href.explore(view.project.id, view.org, i.ref) }, i.ref), i.status || W.t('state.unknown'), i.reads ? W.t('wb.yes') : W.t('wb.no'), i.writes ? W.t('wb.yes') : W.t('wb.no'), st.ordered ? W.t('wb.save.order.known') : W.t('wb.save.order.not_fixed')])), W.t('wb.save.nothing')),
      s.not_covered.length ? fold(W.t('wb.save.not_covered', { count: s.not_covered.length }), false, list(s.not_covered.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))))) : null],
    v('h3', {}, W.tx('wb.ran.title')),
    view.ran.events.length ? table(W.t('wb.ran.title'), [W.t('wb.decision.when'), W.t('wb.ran.what'), W.t('ui.detail'), W.t('wb.ran.run'), W.t('ui.evidence'), W.t('wb.ticket')], view.ran.events.map((e) => [when(e.at), W.t(`wb.ran.kind.${e.kind}`), [e.detail.subject ? [code(e.detail.subject), ' '] : null, e.detail.method ? [code(e.detail.method), ' '] : null, e.detail.has_value ? shown(e.detail.value, W) : ''], e.run ? code(e.run) : '', e.receipt ? code(e.receipt) : W.t('wb.none_yet'), e.ticket ? v('a', { href: href.console(view.project.id, e.ticket) }, e.ticket) : '']), '')
      : v('p', {}, pill('NOT_OBSERVED', 'plain'), ' ', W.tx('wb.ran.none')));
}

/**
 * @param {object} view the answer of /api/p/<project>/explorer
 * @param {object} W the words (see words.js)
 * @param {{q?: string, found?: object, diff?: object, a?: string, b?: string}} ui what the person typed and asked for on this screen
 * @returns {object[]} the screen as plain nodes
 */
export function explorerScreen(view, W, ui = {}) {
  const p = view.project;
  const head = [demoBanner(p, W), v('div', { class: 'head' }, v('div', {}, v('h1', {}, W.tx('wb.explore.title')), v('p', {}, W.tx('wb.explore.sub'))))];
  if (!view.built) return [...head, contextBar(W, { project: p, org: view.org }), card(null, stateBox(W.t('wb.explore.no_map', { org: view.org }), W.t('wb.explore.no_map.text'), command(view.build))), englishNote(W)];
  if (!view.component) return [...head, contextBar(W, { project: p, org: view.org }), card(null, orgPicker(view, W)), searchCard(view, W, ui), card(null, stateBox(W.t('wb.explore.pick'), W.t('wb.explore.pick.text'))), englishNote(W)];
  const c = view.component;
  const source = view.from === 'snapshot' ? W.t('wb.context.source.snapshot', { id: view.snapshot?.id || '' }) : W.t('wb.context.source.local');
  const filter = v('div', { class: 'row' },
    v('label', { class: 'inline' }, W.tx('wb.filter.relation'), v('select', { id: 'explore-relation', on: { change: { do: 'explore', value_from: { relation: 'explore-relation' } } } }, ['all', ...RELATIONS].map((r) => v('option', { value: r, selected: r === view.asked.relation }, r === 'all' ? W.t('wb.filter.all') : `${W.t(`wb.rel.${r}`)} (${view.counts.by_relation[r]})`)))),
    v('label', { class: 'inline' }, W.tx('wb.filter.running'), v('select', { id: 'explore-running', on: { change: { do: 'explore', value_from: { running: 'explore-running' } } } }, [['all', 'wb.filter.all'], ['yes', 'wb.runs.yes'], ['no', 'wb.runs.no']].map(([val, key]) => v('option', { value: val, selected: val === view.asked.running }, W.t(key))))),
    view.counts.not_shown > 0 ? v('button', { on: { click: { do: 'explore', patch: { limit: view.counts.limit + 40 } } } }, W.t('wb.counts.more', { count: view.counts.not_shown })) : null);
  return [
    ...head,
    contextBar(W, { project: p, org: view.org, source, actor: null, as_of: view.snapshot?.verified_at || view.built_at }),
    card(null, orgPicker(view, W)),
    searchCard(view, W, ui),
    card([code(c.ref), ' ', pill(c.type, 'acc')], c.label ? v('p', {}, c.label) : null, c.path ? v('p', { class: 'muted small' }, W.tx('wb.file'), ': ', code(c.path)) : null,
      view.freshness.stale ? warnBox(W.t('ui.stale'), list(view.freshness.reasons.map((r) => `${r.reason} (${when(r.since)})`))) : null,
      // the numbers of what is and what is not on the screen are always here
      v('p', { class: 'counts', role: 'status' }, countsText(view.counts, W)), filter),
    card(W.tx('wb.picture.heading'), v('p', { class: 'muted' }, W.tx('wb.picture.help')), v('div', { class: 'scroll pic', tabindex: '0', role: 'region', 'aria-label': W.t('wb.picture.heading') }, pictureOf(view, W))),
    card(W.tx('wb.table.heading'), tableOf(view, W)),
    accessCard(view, W), versionsCard(view, W), saveCard(view, W), compareCard(view, W, ui),
    card(W.tx('wb.timeline.title'), table(W.t('wb.timeline.title'), [W.t('wb.decision.when'), W.t('wb.timeline.what'), W.t('wb.timeline.snapshot'), W.t('wb.ticket')], view.timeline.map((t) => [when(t.at), code(t.kind), t.snapshot ? code(t.snapshot) : '', t.ticket || '']), W.t('wb.timeline.none'))),
    // what the map cannot know is part of every answer, also when the list of links is empty
    v('section', { class: 'card blind' }, v('h2', {}, W.tx('wb.blind.title')), v('p', {}, W.tx('wb.blind.text')), table(W.t('wb.blind.title'), [W.t('wb.blind.area'), W.t('wb.table.label'), W.t('wb.blind.reason')], view.blind_spots.map((b) => [b.area, code(b.label), [b.reason, b.file ? [' ', code(`${b.file}${b.line ? `:${b.line}` : ''}`)] : null]]), W.t('wb.blind.text'))),
    englishNote(W),
  ];
}
