// The delivery console of one ticket: why it waits, the one thing a person
// can do now, and the evidence behind it (criteria, test matrix, the
// reproduction before and after, changes of behaviour, tests, the deploy pack,
// the decisions of people, the receipts) and a place for feedback.
//
// Every action a person can take from here carries `seen`: the revision of the
// ticket and the digest of the output this screen showed. The server refuses a
// decision whose `seen` is not the state of the ticket any more.
//
// A screen is plain data (see vnode.js). Titles, reasons, notes and summaries
// come from tickets, people and orgs: they are placed as text, never as markup,
// and nothing in them becomes a link or a button.
import { v } from './vnode.js';
import { when, pill, code, shown, table, card, fold, list, demoBanner, contextBar, englishNote, problemBox, warnBox, statusPill, outcomePill, stageName, href } from './parts.js';

const MATRIX = { covered: ['wb.matrix.covered', 'good'], 'set-aside': ['wb.matrix.set_aside', 'warn'], missing: ['wb.matrix.missing', 'bad'], failed: ['wb.matrix.failed', 'bad'] };
const REPLAY = { red_then_green: ['wb.replay.red_then_green', 'good'], still_red: ['wb.replay.still_red', 'bad'], not_checked_again: ['wb.replay.not_checked_again', 'warn'], no_checks: ['wb.replay.no_checks', 'plain'], not_reproduced: ['wb.replay.not_reproduced', 'warn'], not_applicable: ['wb.replay.not_applicable', 'plain'], no_repro: ['wb.replay.no_repro', 'plain'] };
const blockWord = (kind, W) => (kind ? W.t(`wb.block.${kind}`) : '');

/** Why the ticket waits and who has to act, in the engine's own fields. */
function holdCard(view, W) {
  const h = view.hold;
  const t = view.ticket;
  if (!h) return card(W.tx('wb.console.standing'), v('p', {}, statusPill(t.status, W), ' ', W.tx('wb.today.at_stage', { stage: stageName(t.stage, W) })), view.team_next.length ? [v('p', { class: 'muted' }, W.tx('wb.console.team_next')), list(view.team_next.map((x) => [v('strong', {}, x.who), ': ', x.action]))] : null);
  const waits = h.block_kind === 'parity_hold' ? W.t('wb.today.kind.parity_hold') : h.waits_for === 'blocked' ? W.t('status.blocked') : h.waits_for === 'escalation' ? W.t('status.escalated') : h.waits_for === 'resume' ? W.t('status.hold') : W.t(`wb.today.kind.${h.waits_for === 'deploy' ? (h.problems.length ? 'parity_failed' : 'deploy') : h.waits_for}`);
  return v('section', { class: 'card hold' }, v('h2', {}, W.tx('wb.console.why')),
    v('p', {}, statusPill(h.status, W), ' ', pill(waits, h.status === 'blocked' || h.status === 'escalated' ? 'bad' : 'warn'), h.block_kind ? [' ', pill(blockWord(h.block_kind, W), 'plain'), ' ', code(h.block_kind)] : null),
    v('dl', { class: 'facts' },
      v('dt', {}, W.tx('wb.stage')), v('dd', {}, stageName(h.stage, W)),
      h.org ? [v('dt', {}, W.tx('ui.target')), v('dd', {}, code(h.org))] : null,
      v('dt', {}, W.tx('wb.owner')), v('dd', {}, h.owner || W.t('wb.owner.unknown')),
      v('dt', {}, W.tx('wb.since.short')), v('dd', {}, h.since ? when(h.since) : W.t('state.unknown')),
      h.evidence ? [v('dt', {}, W.tx('ui.evidence')), v('dd', {}, code(h.evidence))] : null),
    h.problems.length ? [v('h3', {}, W.tx('ui.blocker')), list(h.problems)] : h.reason ? [v('h3', {}, W.tx('ui.blocker')), v('p', {}, h.reason)] : null,
    h.details.length ? list(h.details) : null,
    h.block_kind === 'parity_hold' ? v('p', { class: 'banner warn', role: 'note' }, W.tx('wb.console.parity_hold.note')) : null);
}

/** Where the change went, target by target: what a person said, what Orgtomo checked itself, what a person confirmed. */
function deliveryCard(view, W) {
  if (!view.delivery.length) return null;
  return card(W.tx('wb.console.delivery'), table(W.t('wb.console.delivery'), [W.t('ui.target'), W.t('wb.status'), W.t('wb.console.handed_over'), W.t('wb.console.checked'), W.t('wb.console.confirmed')],
    view.delivery.map((d) => [code(d.org), code(d.state), d.handed_over ? [d.handed_over.by || '', ' ', when(d.handed_over.at), d.handed_over.reference ? v('div', { class: 'muted small' }, d.handed_over.reference) : null] : W.t('wb.none_yet'), d.checked_by_orgtomo, d.confirmed_by_a_person ? [d.confirmed_by_a_person.by, ' ', when(d.confirmed_by_a_person.at)] : W.t('wb.none_yet')]), ''));
}

/** The one thing a person can do now. Every button carries what this screen saw of the ticket. */
function actionCard(view, W) {
  const a = view.action;
  const key = view.ticket.key;
  const seen = view.seen;
  const human = (verb, more = {}) => ({ do: 'human', verb, key, seen, ...more });
  const noteBox = (id, label, hint) => v('label', {}, label, v('textarea', { id, rows: '3', placeholder: hint }));
  const kids = [];
  if (a.verb === 'approve') {
    kids.push(v('p', {}, W.tx('wb.action.approve.text', { stage: stageName(a.stage, W) })),
      v('p', { class: 'muted small' }, W.tx('wb.action.seen', { rev: seen.rev }), ' ', seen.digest ? code(seen.digest) : W.t('state.unknown')),
      v('div', { class: 'row' }, v('button', { class: 'primary', on: { click: human('approve') } }, W.t('wb.action.approve', { stage: stageName(a.stage, W), ticket: key }))),
      noteBox('reject-note', W.tx('wb.action.reject.label'), W.t('wb.action.reject.hint')),
      v('div', { class: 'row' }, v('button', { class: 'danger', on: { click: human('reject', { note_from: 'reject-note' }) } }, W.t('wb.action.reject', { ticket: key }))));
  } else if (a.verb === 'deployed') {
    kids.push(v('p', {}, a.again ? W.tx('wb.action.deployed.again.text', { org: a.org, owner: a.owner || W.t('wb.owner.unknown') }) : W.tx('wb.action.deployed.text', { org: a.org })),
      v('label', {}, W.tx('wb.action.deployed.reference'), v('input', { type: 'text', id: 'deploy-reference', autocomplete: 'off' })),
      v('div', { class: 'row' }, v('button', { class: 'primary', on: { click: human('deployed', { org: a.org, value_from: { reference: 'deploy-reference' } }) } }, W.t(a.again ? 'wb.action.deployed.again' : 'wb.action.deployed', { org: a.org, ticket: key }))));
  } else if (a.verb === 'resume') {
    kids.push(v('p', {}, W.tx(a.direction ? 'wb.action.direction.text' : a.needs_note ? 'wb.action.unblock.text' : 'wb.action.resume.text')),
      a.needs_note ? noteBox('resume-note', W.tx(a.direction ? 'wb.action.direction.label' : 'wb.action.unblock.label'), W.t('wb.action.unblock.hint')) : null,
      v('div', { class: 'row' }, v('button', { class: 'primary', on: { click: human('resume', a.needs_note ? { note_from: 'resume-note' } : {}) } }, W.t(a.direction ? 'wb.action.direction' : a.needs_note ? 'wb.action.unblock' : 'wb.action.resume', { ticket: key }))));
  } else if (a.verb === 'answer') {
    kids.push(noteBox('answer-note', W.tx('wb.action.answer.label'), W.t('wb.action.answer.hint')), v('div', { class: 'row' }, v('button', { class: 'primary', on: { click: human('answer', { note_from: 'answer-note' }) } }, W.t('wb.action.answer', { ticket: key }))));
  } else {
    kids.push(v('p', {}, a.why === 'not_approver' ? W.tx('wb.no_permission.approve', { stage: stageName(a.stage, W), actor: view.project.actor }) : a.why === 'done' ? W.tx('wb.action.none.done') : W.tx('wb.action.none.team')));
  }
  if (!['done', 'hold'].includes(view.ticket.status)) kids.push(v('div', { class: 'row end' }, v('button', { class: 'quiet', on: { click: human('hold') } }, W.t('wb.action.hold', { ticket: key }))));
  return v('section', { class: 'card act' }, v('h2', {}, W.tx('wb.console.action')), kids);
}

function acceptanceCard(view, W) {
  const rows = view.acceptance.flatMap((a) => a.by_org.map((o, i) => [i === 0 ? v('strong', {}, a.id) : '', i === 0 ? a.text : '', code(o.org), outcomePill(o.outcome, W), o.checks.join(' ') || W.t('wb.none_yet'), o.earlier.length ? W.t('wb.acceptance.earlier', { checks: o.earlier.join(' ') }) : '']));
  const checks = view.acceptance.flatMap((a) => a.checks).concat(view.checks_without_criterion);
  return card(W.tx('wb.console.acceptance'), v('p', { class: 'muted' }, W.tx('wb.acceptance.text')),
    table(W.t('wb.console.acceptance'), [W.t('wb.acceptance.id'), W.t('wb.acceptance.criterion'), W.t('wb.context.org'), W.t('wb.status'), W.t('wb.acceptance.checks'), W.t('wb.acceptance.note')], rows, W.t('wb.acceptance.none')),
    fold(W.t('wb.acceptance.all_checks', { count: checks.length }), false, table(W.t('wb.acceptance.all_checks', { count: checks.length }), [W.t('wb.check.id'), W.t('wb.acceptance.id'), W.t('wb.context.org'), W.t('wb.check.subject'), W.t('wb.check.expected'), W.t('wb.check.actual'), W.t('wb.status'), W.t('ui.evidence'), W.t('wb.check.counts')],
      checks.map((c) => [code(c.id), c.acceptance || '', code(c.org || ''), [code(c.subject), c.field ? [' ', code(c.field)] : null], `${c.operator} ${shown(c.expected, W)}`, c.has_actual ? shown(c.actual, W) : W.t('wb.check.no_value'), outcomePill(c.outcome, W), code(c.receipt), c.current ? W.t('wb.check.current') : c.status === 'revoked' ? W.t('wb.check.revoked') : W.t('wb.check.earlier')]), W.t('wb.acceptance.no_checks'))));
}

function matrixCard(view, W) {
  if (!view.matrix.length) return card(W.tx('wb.console.matrix'), v('p', { class: 'muted' }, W.tx('wb.matrix.none')));
  return card(W.tx('wb.console.matrix'), v('p', { class: 'muted' }, W.tx('wb.matrix.text')), view.matrix.map((m) => [
    v('h3', {}, code(m.org), m.counts ? [' ', W.tx('wb.matrix.counts', { rows: m.counts.rows, covered: m.counts.covered, set_aside: m.counts.set_aside, missing: m.counts.missing + m.counts.failed })] : null),
    m.error ? v('p', { class: 'banner bad', role: 'alert' }, m.error) : null,
    table(`${W.t('wb.console.matrix')} ${m.org}`, [W.t('wb.matrix.case'), W.t('wb.matrix.kind'), W.t('wb.acceptance.id'), W.t('wb.matrix.why'), W.t('wb.status'), W.t('wb.matrix.check_or_reason')],
      m.rows.map((r) => { const [key, kind] = MATRIX[r.status] || ['ui.unknown', 'plain']; return [code(r.id), W.t(`wb.case.${r.kind}`), r.acceptance || '', r.why, pill(W.t(key), kind), r.status === 'covered' ? code(r.check) : r.reason || r.note || '']; }), W.t('wb.matrix.none')),
    m.problems.length ? list(m.problems) : null]),
  view.same_assurance.map((s) => v('p', {}, v('strong', {}, `${s.build_org} / ${s.org}: `), s.delta.length ? [W.tx('wb.matrix.differs'), list(s.delta)] : W.tx('wb.matrix.same'))));
}

function replayCard(view, W) {
  const r = view.replay;
  const [key, kind] = REPLAY[r.state] || ['ui.unknown', 'plain'];
  const side = (c) => [outcomePill(c.outcome, W), ' ', shown(c.actual, W), ' ', code(c.id), ' ', v('span', { class: 'muted small' }, when(c.at))];
  return card(W.tx('wb.console.replay'), v('p', {}, pill(W.t(key), kind), r.root_cause ? [' ', r.root_cause] : null, r.before_state ? [' ', r.before_state] : null, r.reason ? [' ', r.reason] : null),
    r.pairs.length ? table(W.t('wb.console.replay'), [W.t('wb.check.subject'), W.t('wb.check.expected'), W.t('ui.before'), W.t('ui.after')],
      r.pairs.map((p) => [[code(p.subject), ' ', code(p.field || ''), ' ', code(p.org || '')], `${p.operator} ${shown(p.expected, W)}`, p.before.map((b) => v('div', {}, side(b))), p.after ? side(p.after) : pill(W.t('wb.replay.not_checked_again'), 'warn')]), '') : null);
}

function behaviourCard(view, W) {
  const b = view.behaviour;
  if (b.state === 'no_build') return card(W.tx('wb.console.behaviour'), v('p', { class: 'muted' }, W.tx('wb.behaviour.no_build')));
  if (b.state === 'inaccessible') return card(W.tx('wb.console.behaviour'), v('p', { class: 'banner bad', role: 'alert' }, b.reason));
  return card(W.tx('wb.console.behaviour'), v('p', { class: 'muted' }, W.tx('wb.behaviour.text')),
    b.changed_since_build.length ? warnBox(W.t('wb.behaviour.changed_since'), list(b.changed_since_build.map((f) => code(f)))) : null,
    table(W.t('wb.console.behaviour'), [W.t('wb.component'), W.t('wb.behaviour.part'), W.t('wb.behaviour.change'), W.t('wb.behaviour.kind'), W.t('ui.detail'), W.t('wb.behaviour.sensitive')],
      b.facts.map((f) => [code(f.ref), f.part, f.change, f.kind, f.detail || '', f.sensitive ? pill(W.t('wb.yes'), 'warn') : W.t('wb.no')]), W.t('wb.behaviour.none')),
    v('h3', {}, W.tx('wb.behaviour.lines')),
    (b.lines || []).length ? b.lines.map((l) => [v('h4', {}, code(l.ref), ' ', v('span', { class: 'muted small' }, l.file)),
      l.base === 'none' ? v('p', { class: 'muted' }, W.tx('wb.behaviour.lines.no_base')) : !l.added.length && !l.removed.length ? v('p', { class: 'muted' }, W.tx('wb.behaviour.lines.same')) : table(`${W.t('wb.behaviour.lines')} ${l.ref}`, [W.t('wb.behaviour.change'), W.t('wb.behaviour.line'), W.t('wb.behaviour.text_of_line')],
        [...l.removed.map((x) => [pill(W.t('wb.behaviour.lines.gone'), 'bad'), String(x.n), code(x.text.trim())]), ...l.added.map((x) => [pill(W.t('wb.behaviour.lines.new'), 'good'), String(x.n), code(x.text.trim())])], ''),
      l.more_added + l.more_removed > 0 ? v('p', { class: 'counts', role: 'status' }, W.tx('wb.behaviour.lines.more', { count: l.more_added + l.more_removed })) : null]) : v('p', { class: 'muted' }, W.tx('wb.behaviour.lines.no_base')),
    fold(W.t('wb.behaviour.files', { count: b.files.length }), false, table(W.t('wb.behaviour.files', { count: b.files.length }), [W.t('wb.file'), 'SHA-256'], b.files.map((f) => [code(f.file), code(String(f.sha256).slice(0, 16))]), W.t('wb.none_yet'))));
}

function testsCard(view, W) {
  const t = view.tests;
  return card(W.tx('wb.console.tests'),
    t.runs.map((r) => [v('h3', {}, code(r.org), ' ', pill(r.verdict, r.verdict === 'pass' ? 'good' : 'bad')),
      table(`${W.t('wb.console.tests')} ${r.org}`, [W.t('wb.test.id'), W.t('wb.test.what'), W.t('wb.status'), W.t('ui.evidence'), W.t('wb.acceptance.checks')], r.results.map((x) => [code(x.test), x.description, pill(x.outcome, x.outcome === 'pass' ? 'good' : x.outcome === 'fail' ? 'bad' : 'warn'), x.proof.join(' '), x.checks.join(' ')]), W.t('wb.none_yet')),
      r.regression.length ? table(`${W.t('wb.test.regression')} ${r.org}`, [W.t('wb.test.method'), W.t('wb.status'), W.t('ui.evidence')], r.regression.map((x) => [code(x.name), pill(x.outcome, x.outcome === 'pass' ? 'good' : 'bad'), code(x.receipt || '')]), '') : null,
      r.failures.length ? list(r.failures.map((f) => [code(f.test), ': ', f.why])) : null]),
    !t.runs.length ? v('p', { class: 'muted' }, W.tx('wb.test.none')) : null,
    t.baseline.length ? fold(W.t('wb.test.baseline', { count: t.baseline.length }), false, table(W.t('wb.test.baseline', { count: t.baseline.length }), [W.t('wb.test.method'), W.t('wb.status'), W.t('ui.evidence')], t.baseline.map((x) => [code(x.name), pill(x.outcome, x.outcome === 'pass' ? 'good' : 'bad'), code(x.receipt || '')]), '')) : null);
}

function packCard(view, W) {
  if (!view.pack.length) return card(W.tx('wb.console.pack'), v('p', { class: 'muted' }, W.tx('wb.pack.none')));
  return card(W.tx('wb.console.pack'), view.pack_problems.length ? problemBox(W.t('wb.pack.problems'), view.pack_problems) : null, view.pack.map((p) => {
    const m = p.manifest;
    return [v('h3', {}, code(p.org), ' ', pill(p.tool, 'plain'), ' ', code(p.status)),
      !p.made ? v('p', { class: 'muted' }, W.tx('wb.pack.not_made')) : [
        v('p', {}, W.tx('wb.pack.digest'), ': ', code(p.digest), ' ', p.intact === false ? pill(W.t('wb.pack.changed'), 'bad') : p.intact === true ? pill(W.t('wb.pack.as_made'), 'good') : pill(W.t('state.unknown'), 'plain'), ' ', v('span', { class: 'muted' }, code(p.path))),
        table(`${W.t('wb.pack.components')} ${p.org}`, [W.t('wb.component'), W.t('wb.behaviour.change'), W.t('wb.file'), 'SHA-256'], m.components.flatMap((c) => (c.files.length ? c.files : [{ path: '', sha256: '' }]).map((f, i) => [i === 0 ? code(c.ref) : '', i === 0 ? c.change : '', code(f.path), code(String(f.sha256).slice(0, 16))])), W.t('wb.none_yet')),
        m.flows.length ? [v('h4', {}, W.tx('wb.pack.flows')), list(m.flows.map((f) => [code(f.name), ` (${f.status_in_source || W.t('state.unknown')}): `, f.after_deploy]))] : null,
        m.prerequisites.length ? [v('h4', {}, W.tx('wb.pack.prerequisites')), list(m.prerequisites.map((x) => [code(x.ref), ': ', x.why || '']))] : null,
        (m.manual_steps || []).length ? [v('h4', {}, W.tx('wb.pack.manual')), list(m.manual_steps.map((x) => `${x.when || ''}: ${x.text || ''}`))] : null,
        v('p', {}, v('strong', {}, W.tx('wb.pack.tests'), ': '), (m.tests?.suite || []).join(', ') || W.t('wb.none_yet')),
        m.rollback ? v('p', {}, v('strong', {}, W.tx('ui.roll_back'), ': '), m.rollback) : null],
      p.deploys.length ? table(`${W.t('wb.pack.deploys')} ${p.org}`, [W.t('wb.decision.who'), W.t('wb.decision.when'), W.t('wb.decision.where'), W.t('wb.pack.reference')], p.deploys.map((d) => [d.by || '', when(d.at), d.source || '', d.reference || '']), '') : null,
      p.parity_hold ? v('p', { class: 'banner warn', role: 'note' }, v('strong', {}, W.tx('wb.today.kind.parity_hold'), ': '), (p.parity_hold.problems || []).join(' ')) : null];
  }));
}

function decisionsCard(view, W) {
  return card(W.tx('wb.console.decisions'),
    view.approvals.map((a) => v('p', {}, v('strong', {}, stageName(a.stage, W), ': '), a.stands ? pill(W.t('wb.approval.stands'), 'good') : pill(W.t('wb.approval.not_stands'), 'bad'), ' ', a.by || '', ' ', when(a.at), a.why ? [' ', a.why] : null)),
    table(W.t('wb.console.decisions'), [W.t('wb.decision.id'), W.t('wb.decision.what'), W.t('wb.stage'), W.t('wb.decision.who'), W.t('wb.decision.where'), W.t('wb.decision.when'), W.t('wb.status'), W.t('wb.decision.note')],
      view.decisions.map((d) => [code(d.id), d.verb, d.stage ? stageName(d.stage, W) : '', d.actor, code(d.source), when(d.at), d.status === 'valid' ? W.t('wb.decision.valid') : [W.t('wb.decision.ended'), d.ended_reason ? `: ${d.ended_reason}` : ''], d.note || '']), W.t('wb.decision.none')));
}

function receiptsCard(view, W) {
  const bad = view.receipts.filter((r) => !r.intact).length;
  return card(W.tx('wb.console.receipts'), bad ? problemBox(W.t('wb.receipt.damaged', { count: bad })) : null,
    table(W.t('wb.console.receipts'), [W.t('wb.receipt.id'), W.t('wb.receipt.kind'), W.t('wb.context.org'), W.t('wb.receipt.by'), W.t('wb.decision.when'), W.t('wb.receipt.result'), W.t('wb.receipt.intact')],
      view.receipts.map((e) => [code(e.id), e.kind, e.org ? code(e.org) : '', e.actor, when(e.at), [e.ok ? pill(W.t('wb.receipt.ok'), 'good') : pill(W.t('wb.receipt.failed'), 'bad'), ' ', e.summary], e.intact ? W.t('wb.yes') : [pill(W.t('wb.no'), 'bad'), ' ', e.problem || '']]), W.t('wb.receipt.none')));
}

function feedbackCard(view, W) {
  const key = view.ticket.key;
  const send = (kind) => ({ do: 'human', verb: 'feedback', key, kind, value_from: { agent: 'feedback-agent' }, note_from: 'feedback-note' });
  return card(W.tx('wb.console.feedback'), v('p', { class: 'muted' }, W.tx('wb.feedback.text')),
    v('label', {}, W.tx('wb.feedback.agent'), v('select', { id: 'feedback-agent' }, view.agents.map((a) => v('option', { value: a, selected: a === 'builder' }, a)))),
    v('label', {}, W.tx('wb.feedback.note'), v('textarea', { id: 'feedback-note', rows: '2' })),
    v('div', { class: 'row' }, v('button', { on: { click: send('good') } }, W.t('wb.feedback.good')), v('button', { on: { click: send('bad') } }, W.t('wb.feedback.bad'))));
}

/**
 * @param {object} view the answer of /api/p/<project>/delivery/<key>
 * @param {object} W the words (see words.js)
 * @param {{written?: string[]}} ui written: the files of the last "write to the vault"
 * @returns {object[]} the screen as plain nodes
 */
export function consoleScreen(view, W, ui = {}) {
  const t = view.ticket;
  const p = view.project;
  const current = view.hold?.org || view.delivery.find((d) => d.state !== 'verified' && d.state !== 'handed_off')?.org || null;
  return [
    demoBanner(p, W),
    v('p', { class: 'crumb' }, v('a', { href: href.today(p.id) }, W.tx('wb.console.back'))),
    v('div', { class: 'head' }, v('div', {}, v('h1', {}, code(t.key), ' ', t.title), v('p', {}, t.one_line)), v('div', { class: 'row' }, statusPill(t.status, W))),
    contextBar(W, { project: p, target: current, actor: p.actor, as_of: view.loaded_at }),
    v('p', { class: 'muted small' }, W.tx('wb.console.revision', { rev: t.rev }), ' ', W.tx('wb.console.repairs', { used: view.repairs.used, limit: view.repairs.limit ?? W.t('state.unknown') })),
    holdCard(view, W), deliveryCard(view, W), actionCard(view, W),
    acceptanceCard(view, W), matrixCard(view, W), replayCard(view, W), behaviourCard(view, W), testsCard(view, W), packCard(view, W), decisionsCard(view, W), receiptsCard(view, W), feedbackCard(view, W),
    card(W.tx('wb.console.projection'), v('p', { class: 'muted' }, W.tx('wb.projection.text')),
      v('div', { class: 'row' }, v('button', { on: { click: { do: 'human', verb: 'projection', key: t.key, seen: view.seen } } }, W.t('wb.projection.write', { ticket: t.key }))),
      (ui.written || []).length ? list(ui.written.map((f) => code(f))) : null),
    englishNote(W),
  ];
}
