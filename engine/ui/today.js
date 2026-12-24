// The Today screen: what can go on, what waits for a person, what is blocked,
// which facts are out of date, what the work cost so far and the next safe
// thing to do, for the selected project. Below it: one line per project of
// this machine, with numbers only.
//
// A screen is plain data (see vnode.js). Titles, reasons and names that come
// from a ticket or an org are placed as text.
import { v } from './vnode.js';
import { when, pill, code, table, card, list, command, demoBanner, contextBar, englishNote, stateBox, problemBox, warnBox, statusPill, stageName, href } from './parts.js';

const KIND = { approval: 'wb.today.kind.approval', deploy: 'wb.today.kind.deploy', parity_hold: 'wb.today.kind.parity_hold', parity_failed: 'wb.today.kind.parity_failed', question: 'wb.today.kind.question', not_reproduced: 'wb.today.kind.not_reproduced', direction: 'wb.today.kind.direction' };
const FRESH = { fresh: ['state.fresh', 'good'], stale: ['state.stale', 'warn'], unknown: ['state.unknown', 'plain'], conflict: ['state.conflict', 'bad'] };
const WHAT = { map: 'wb.today.fact.map', snapshot: 'wb.today.fact.snapshot', identity: 'wb.today.fact.identity' };
const BLOCK = (kind, W) => (kind ? W.t(`wb.block.${kind}`) : W.t('state.unknown'));

/** The next safe action as one sentence and, where there is a place to go, one link. */
function nextOf(view, W) {
  const n = view.next;
  const pid = view.project.id;
  const go = (to, label) => v('a', { class: 'button primary', href: to }, label);
  switch (n.kind) {
    case 'demo_broken': return [v('p', {}, W.tx('wb.today.next.demo_broken'))];
    case 'fix_config': return [v('p', {}, W.tx('wb.today.next.fix_config', { count: n.count })), go(href.welcome(pid), W.t('wb.nav.setup'))];
    case 'decide': return [v('p', {}, W.tx('wb.today.next.decide', { ticket: n.ticket })), go(href.console(pid, n.ticket), W.t('wb.today.open', { ticket: n.ticket }))];
    case 'unblock': return [v('p', {}, W.tx('wb.today.next.unblock', { ticket: n.ticket })), go(href.console(pid, n.ticket), W.t('wb.today.open', { ticket: n.ticket }))];
    case 'sign_in': return [v('p', {}, W.tx('wb.today.next.sign_in', { org: n.org || '' }))];
    case 'refresh': return [v('p', {}, W.tx('wb.today.next.refresh', { org: n.org })), n.command ? command(n.command) : null];
    case 'watch': return [v('p', {}, W.tx('wb.today.next.watch', { count: n.count }))];
    default: return [v('p', {}, W.tx('wb.today.next.none'))];
  }
}

function costOf(cost, W) {
  // "not recorded" is a state of its own. It is never shown as a number.
  if (cost.state === 'not_recorded') return [v('p', {}, pill(W.t('wb.cost.not_recorded'), 'plain'), ' ', W.tx('wb.cost.not_recorded.text'))];
  if (cost.state === 'inaccessible') return [v('p', {}, pill(W.t('state.inaccessible'), 'bad'), ' ', cost.reason || '')];
  return [
    cost.since ? v('p', { class: 'muted' }, W.tx('wb.cost.since', { at: when(cost.since) })) : null,
    table(W.t('wb.cost.title'), [W.t('wb.cost.metric'), W.t('wb.cost.value')], cost.metrics.map((m) => [code(m.id), m.state === 'recorded' ? `${m.value}${m.unit ? ` ${m.unit}` : ''}` : pill(W.t('wb.cost.not_recorded'), 'plain')]), W.t('wb.cost.not_recorded.text')),
    cost.budget ? v('p', {}, W.tx('ui.budget_left'), ': ', code(JSON.stringify(cost.budget))) : null,
  ];
}

/** One line per project of this machine. Numbers and states only: no ticket and no text of another project is here. */
export function projectTable(projects, selected, W) {
  const state = { ready: ['wb.project.state.ready', 'good'], empty: ['state.empty', 'plain'], degraded: ['state.degraded', 'warn'], inaccessible: ['state.inaccessible', 'bad'] };
  return table(W.t('wb.projects.title'), [W.t('ui.project'), W.t('wb.projects.state'), W.t('ui.waiting_for_you'), W.t('ui.blocked'), W.t('wb.projects.working'), W.t('status.done'), W.t('wb.projects.last'), ''],
    projects.map((p) => {
      const c = p.counts;
      const n = (x) => (c ? String(x) : W.t('state.unknown'));
      const [key, kind] = state[p.state] || ['state.unknown', 'plain'];
      return [
        [p.demo ? [pill('DEMO', 'warn'), ' '] : null, p.label || W.t('wb.projects.unnamed'), ' ', code(p.id)],
        [pill(W.t(key), kind), p.reason ? ` ${W.t(`wb.project.reason.${p.reason}`)}` : ''],
        n(c?.waiting_for_you), n(c?.blocked), n(c?.working), n(c?.done), p.last_activity ? when(p.last_activity) : W.t('state.unknown'),
        p.id === selected ? pill(W.t('wb.projects.selected'), 'acc') : p.readable === false ? '' : v('button', { class: 'small', 'aria-label': W.t('wb.projects.open', { project: p.id }), on: { click: { do: 'pick-project', project: p.id } } }, W.t('wb.projects.open.short')),
      ];
    }), W.t('wb.projects.none'));
}

/**
 * @param {object} view the answer of /api/p/<project>/today
 * @param {object} W the words (see words.js)
 * @param {{projects?: object[]}} more projects: the summaries of /api/projects
 * @returns {object[]} the screen as plain nodes
 */
export function todayScreen(view, W, { projects = [] } = {}) {
  const p = view.project;
  const pid = p.id;
  const open = (key) => v('a', { href: href.console(pid, key), 'aria-label': W.t('wb.today.open', { ticket: key }) }, key);
  const head = [
    demoBanner(p, W),
    v('div', { class: 'head' }, v('div', {}, v('h1', {}, W.tx('ui.today')), v('p', {}, W.tx('wb.today.sub')))),
    contextBar(W, { project: p, org: p.build_org, target: p.targets.join(', ') || null, actor: p.actor, as_of: view.loaded_at }),
  ];
  if (view.state === 'inaccessible') return [...head, problemBox(W.t('wb.today.demo_broken'), view.problems.demo), englishNote(W)];
  const body = [];
  if (view.state === 'degraded') body.push(problemBox(W.t('wb.today.config_broken'), view.problems.config, v('p', {}, v('a', { href: href.welcome(pid) }, W.tx('wb.nav.setup')))));
  for (const w of view.problems.warnings) body.push(warnBox(w));
  if (view.state === 'empty') body.push(card(null, stateBox(W.t('wb.today.empty.title'), W.t('wb.today.empty.text'), command('/orgtomo:ticket ABC-123'), v('p', {}, v('a', { href: href.welcome(pid) }, W.tx('wb.nav.setup'))))));

  body.push(v('section', { class: 'card next' }, v('h2', {}, W.tx('ui.next_safe_action')), nextOf(view, W)));

  body.push(card(W.tx('ui.waiting_for_you'), view.decisions.length ? view.decisions.map((d) => v('article', { class: 'item wait' },
    v('h3', {}, open(d.key), ' ', d.title),
    v('p', {}, pill(W.t(KIND[d.kind] || 'ui.waiting_for_you'), 'warn'), ' ', d.stage ? [W.tx('wb.today.at_stage', { stage: stageName(d.stage, W) }), ' '] : null, d.org ? [code(d.org), ' '] : null, d.since ? v('span', { class: 'muted' }, W.tx('wb.since', { at: when(d.since) })) : null),
    d.owner ? v('p', {}, v('strong', {}, W.tx('wb.owner'), ': '), d.owner) : null,
    d.problem ? v('p', {}, d.problem) : null,
    d.reason ? v('p', {}, d.reason) : null,
    (d.details || []).length ? list(d.details) : null,
    d.can_act ? null : v('p', { class: 'banner warn', role: 'note' }, W.tx('wb.no_permission.approve', { stage: stageName(d.stage, W), actor: p.actor })))) : v('p', { class: 'muted' }, W.tx('wb.today.decisions.none'))));

  body.push(card(W.tx('ui.blocked'), view.blocked.length ? view.blocked.map((b) => v('article', { class: 'item stop' },
    v('h3', {}, open(b.key), ' ', b.title),
    v('p', {}, pill(BLOCK(b.block_kind, W), 'bad'), ' ', W.tx('wb.today.at_stage', { stage: stageName(b.stage, W) }), ' ', b.since ? v('span', { class: 'muted' }, W.tx('wb.since', { at: when(b.since) })) : null),
    v('p', {}, v('strong', {}, W.tx('ui.blocker'), ': '), b.reason || W.t('state.none_recorded')))) : v('p', { class: 'muted' }, W.tx('wb.today.blocked.none'))));

  // A job that waits for a sign-in is shown with the work that goes on, never instead of it.
  const j = view.jobs;
  const jobRows = (items) => items.map((x) => [code(x.job), x.kind || x.journey || '', x.org ? code(x.org) : '', x.ticket ? open(x.ticket) : '', x.state ? W.t(`wb.job.${x.state}`) : x.needs || '', when(x.since || x.paused_at)]);
  const jobHeads = [W.t('wb.job.id'), W.t('wb.job.kind'), W.t('wb.context.org'), W.t('wb.ticket'), W.t('wb.job.state'), W.t('wb.since.short')];
  body.push(card(W.tx('wb.today.jobs.title'),
    j.paused.length ? [v('h3', {}, W.tx('wb.today.jobs.paused', { count: j.paused.length })), table(W.t('wb.today.jobs.paused', { count: j.paused.length }), jobHeads, jobRows(j.paused), ''), v('p', { class: 'banner warn', role: 'note' }, W.tx('wb.today.jobs.meanwhile', { tickets: view.going_on.tickets, jobs: view.going_on.jobs }))] : null,
    j.waiting.length ? [v('h3', {}, W.tx('wb.today.jobs.waiting')), table(W.t('wb.today.jobs.waiting'), jobHeads, jobRows(j.waiting), '')] : null,
    v('h3', {}, W.tx('wb.today.jobs.going')),
    table(W.t('wb.today.jobs.going'), jobHeads, jobRows(j.going_on), W.t('wb.today.jobs.none'))));

  body.push(card(W.tx('wb.today.resume.title'), view.resume.length ? table(W.t('wb.today.resume.title'), [W.t('wb.ticket'), W.t('wb.title'), W.t('wb.stage'), W.t('wb.status'), W.t('wb.today.resume.by'), W.t('wb.since.short')],
    view.resume.map((r) => [open(r.key), r.title, stageName(r.stage, W), statusPill(r.status, W), W.t(r.by === 'human' ? 'wb.today.resume.you' : 'wb.today.resume.team'), when(r.since)]), '') : v('p', { class: 'muted' }, W.tx('wb.today.resume.none'))));

  body.push(card(W.tx('wb.today.facts.title'),
    v('p', { class: 'muted' }, W.tx('wb.today.facts.text')),
    table(W.t('wb.today.facts.title'), [W.t('wb.context.org'), W.t('wb.today.facts.what'), W.t('wb.status'), W.t('wb.today.facts.as_of'), W.t('wb.today.facts.count'), W.t('wb.today.facts.fix')],
      view.stale.map((s) => { const [key, kind] = FRESH[s.state] || FRESH.unknown; return [code(s.org), W.t(WHAT[s.what] || 'ui.unknown'), pill(W.t(key), kind), s.as_of ? when(s.as_of) : W.t('wb.today.facts.never'), s.count === null || s.count === undefined ? W.t('state.unknown') : String(s.count), s.fix ? code(s.fix) : '']; }), W.t('wb.today.facts.none')),
    view.production.map((x) => v('p', { class: 'muted' }, code(x.org), ': ', W.tx('ui.production_not_connected')))));

  body.push(card(W.tx('wb.cost.title'), costOf(view.cost, W)));
  body.push(card(W.tx('wb.projects.title'), v('p', { class: 'muted' }, W.tx('wb.projects.text')), projectTable(projects, pid, W)));
  return [...head, ...body, englishNote(W)];
}
