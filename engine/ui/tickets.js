// Tickets: the list, and one ticket with its stage timeline, its story cards
// and the one action that waits for the human.
import { app, h, api, act, toast, when, pill, table, head, card, stat, tile, select, empty, failure } from './dom.js';

const STATUS = { running: ['working', 'acc'], awaiting_human: ['waiting for you', 'warn'], escalated: ['stopped', 'bad'], blocked: ['blocked', 'bad'], hold: ['on hold', 'plain'], done: ['done', 'good'] };
const WAIT = { approval: 'your approval', question: 'your answer', not_reproduced: 'your answer', deploy: 'your deploy' };
export const needsYou = (t) => ['awaiting_human', 'escalated', 'blocked'].includes(t.status);
const statusPill = (t) => { const [word, kind] = STATUS[t.status] || [t.status, '']; return pill(t.status === 'awaiting_human' && WAIT[t.waiting_for] ? `waiting for ${WAIT[t.waiting_for]}` : word, kind); };
const STAGE_NAME = { open: 'Ticket', understand: 'Understanding', repro: 'Reproduction', plan: 'Plan', build: 'Build', test: 'Test', review: 'Review', handoff: 'Handoff', close: 'Messages', done: 'Done' };
const stageName = (id) => STAGE_NAME[id] || id;
const ticketLink = (key) => `#/ticket/${encodeURIComponent(key)}`;
/**
 * What this screen showed of a ticket: its revision, the digest of the output that waits and the digest of the deploy pack.
 * It is sent with every decision, so that the engine can refuse a decision made on an older state.
 */
const seenOf = (t) => t.seen || { rev: t.rev, digest: t.await?.digest || null, pack: t.handoff?.targets?.[t.handoff?.index]?.pack?.digest || null };

/** A box to type a reason or an answer into, with the button that sends it. Nothing is sent while the box is empty. */
function noteForm({ label, placeholder, button, kind = 'primary', send }) {
  const box = h('textarea', { placeholder, 'aria-label': label, rows: '3' });
  const go = () => { if (!box.value.trim()) { toast(`${label} is empty. Write it first.`, true); box.focus(); return; } send(box.value.trim()); };
  return h('div', { class: 'note-form' }, h('label', {}, label, box), h('div', { class: 'row' }, h('button', { class: kind, onclick: go }, button)));
}

/** The one thing the human can do now on a ticket, as a primary button (plus "reject" where it applies). */
function actionFor(t, { compact = false } = {}) {
  const key = t.key;
  const seen = seenOf(t);
  const a = t.await || { kind: t.waiting_for, stage: t.waiting_detail, org: t.waiting_detail };
  if (t.status === 'awaiting_human' && a.kind === 'approval') {
    const rejectBox = h('div', { hidden: true }, noteForm({ label: 'Why you reject it', placeholder: 'The agent gets exactly this text, so say what must change.', button: 'Send rejection', kind: 'danger', send: (note) => act({ verb: 'reject', key, note, seen }, 'Rejected. The team fixes exactly this.') }));
    return [h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => act({ verb: 'approve', key, seen }, `Approved ${stageName(a.stage)}`) }, `Approve ${stageName(a.stage)}`),
      h('button', { class: 'quiet danger', 'aria-expanded': 'false', onclick: (e) => { rejectBox.hidden = !rejectBox.hidden; e.target.setAttribute('aria-expanded', String(!rejectBox.hidden)); if (!rejectBox.hidden) rejectBox.querySelector('textarea').focus(); } }, 'Reject…'),
      compact ? h('a', { href: ticketLink(key) }, 'Read the result first') : null), rejectBox];
  }
  if (t.status === 'awaiting_human' && a.kind === 'deploy') return [h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => act({ verb: 'deployed', key, org: a.org, seen }, 'Recorded. The team now checks that the org matches the build.') }, `I deployed to ${a.org}`), compact ? h('a', { href: ticketLink(key) }, 'Open ticket') : null)];
  if (compact) return [h('div', { class: 'row' }, h('a', { class: 'button primary', href: ticketLink(key) }, t.status === 'awaiting_human' ? 'Open and answer' : 'Open and decide'))];
  if (t.status === 'awaiting_human') return [noteForm({ label: 'Your answer', placeholder: 'Answer the question, or add the detail the team asked for.', button: 'Send answer', send: (note) => act({ verb: 'answer', key, note, seen }, 'Answer recorded') })];
  if (t.status === 'escalated') return [noteForm({ label: 'Your direction', placeholder: 'What should the team do differently?', button: 'Continue with this direction', send: (note) => act({ verb: 'resume', key, note, seen }, 'The team continues from the plan') })];
  if (t.status === 'blocked') return [noteForm({ label: 'What you fixed', placeholder: 'For example: logged in to the sandbox again.', button: 'I fixed it: continue', send: (note) => act({ verb: 'resume', key, note, seen }, 'Unblocked. The team continues.') })];
  if (t.status === 'hold') return [h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => act({ verb: 'resume', key, seen }, 'Resumed') }, 'Resume'))];
  return [];
}

const WHY = {
  approval: (t) => `${stageName(t.waiting_detail)} passed its checks. Read the result, then decide.`,
  deploy: (t) => `The deploy pack for ${t.waiting_detail} is ready in vault/tickets/${t.key}/07-deploy-pack/${t.waiting_detail}/. Deploy with your tool, then confirm.`,
  question: () => 'The Analyst has a question that blocks the work.',
  not_reproduced: () => 'The problem could not be reproduced. The team needs more detail from you.',
};
const waitingCard = (t) => {
  const stopped = t.status === 'escalated' || t.status === 'blocked';
  const why = t.status === 'blocked' ? `Something outside the team's control is broken: ${t.blocked_reason || 'no reason recorded'}` : t.status === 'escalated' ? 'The team stopped after the allowed number of attempts. Read the report, then give a direction.' : (WHY[t.waiting_for] || (() => 'Waiting for you.'))(t);
  return h('section', { class: `card wait${stopped ? ' stop' : ''}` }, h('div', { class: 'row spread' }, h('h2', {}, h('a', { href: ticketLink(t.key) }, t.key), ` ${t.title || ''}`), statusPill(t)), h('p', {}, why), actionFor(t, { compact: true }));
};

/** Small dots, one per stage: done, now, later. */
const progress = (t) => {
  const ids = app.S.stages.map((s) => s.id).filter((id) => id !== 'done');
  const cur = ids.indexOf(t.stage);
  return h('span', { class: 'dots', role: 'img', 'aria-label': t.status === 'done' ? 'all stages done' : `stage ${cur + 1} of ${ids.length}: ${stageName(t.stage)}` }, ids.map((id, i) => h('i', { class: t.status === 'done' || i < cur ? 'done' : i === cur ? (needsYou(t) ? 'wait' : 'now') : '' })));
};
const ticketRow = (t) => h('a', { class: `trow${needsYou(t) ? ' you' : ''}`, href: ticketLink(t.key) },
  h('span', { class: 'trow-main' }, h('strong', {}, t.key), h('span', {}, t.title || 'No title yet')),
  h('span', { class: 'trow-stage' }, progress(t), h('span', { class: 'muted' }, t.status === 'done' ? 'Done' : stageName(t.stage))),
  h('span', { class: 'trow-end' }, statusPill(t), h('span', { class: 'muted nowrap small' }, when(t.updated_at))));

let filter = 'all';
export function overview() {
  const S = app.S;
  const open = S.tickets.filter((t) => t.status !== 'done');
  const waiting = open.filter(needsYou);
  const base = S.brain.find((b) => b.org === S.pipeline.brain_base) || {};
  const groups = { all: S.tickets, you: waiting, work: open.filter((t) => !needsYou(t)), done: S.tickets.filter((t) => t.status === 'done') };
  if (!groups[filter]) filter = 'all';
  const listBox = h('div', { class: 'tlist' });
  const tabs = h('div', { class: 'tabs', role: 'group', 'aria-label': 'Which tickets to show' });
  const draw = () => {
    tabs.replaceChildren(...[['all', 'All'], ['you', 'Waiting for you'], ['work', 'In progress'], ['done', 'Done']].map(([id, label]) => h('button', { class: 'tab', 'aria-pressed': String(filter === id), onclick: () => { filter = id; draw(); } }, `${label} `, h('span', { class: 'n' }, groups[id].length))));
    listBox.replaceChildren(...(groups[filter].length ? groups[filter].map(ticketRow) : [h('p', { class: 'muted pad-s' }, { you: 'Nothing waits for you. The team will stop here when it needs a decision.', work: 'No ticket is being worked on right now.', done: 'No ticket is done yet.' }[filter] || 'No tickets.')]));
  };
  draw();
  return [head('Tickets', `${S.company || ''}: build in ${S.pipeline.build_org}, then ${S.pipeline.targets.map((x) => x.org).join(' → ') || 'no targets'}`),
    h('div', { class: 'grid g4' },
      stat(waiting.length, 'waiting for you'), stat(open.length - waiting.length, 'in progress'),
      stat(S.lessons.filter((l) => l.status === 'approved').length, 'lessons in use'),
      stat(base.exists ? base.components : '0', base.exists ? `components in the Org Brain${base.stale.length ? `, ${base.stale.length} out of date` : ''}` : 'Org Brain not built yet')),
    waiting.length ? h('div', { class: 'stack' }, h('h2', {}, 'Waiting for you'), waiting.map(waitingCard)) : null,
    S.tickets.length ? card('All tickets', tabs, listBox)
      : card(null, empty('No tickets yet', 'A ticket starts in Claude Code. Type this there, with your own ticket key:', h('pre', { class: 'cmd' }, '/orgtomo:ticket ABC-123'), h('p', { class: 'muted' }, 'The Lead reads the ticket from your tracker and the team starts with understanding it. You will see it here.')))];
}

// ---------------------------------------------------------------- one ticket

const STEP_WORD = { done: 'done', current: 'now', waiting: 'waiting for you', stopped: 'stopped', hold: 'on hold', looped: 'to redo', todo: 'later' };
/** The stage timeline: done, now, waiting for the human, stopped, to redo. */
const stepper = (line) => h('ol', { class: 'steps', 'aria-label': 'Stages of the ticket' }, line.map((s) => h('li', { class: `step ${s.state}`, 'aria-current': ['current', 'waiting', 'stopped', 'hold'].includes(s.state) ? 'step' : null },
  h('span', { class: 'dot', 'aria-hidden': 'true' }), h('b', {}, s.label), h('small', {}, s.note || STEP_WORD[s.state] || ''), s.attempts > 1 ? h('small', { class: 'muted' }, `${s.attempts} attempts`) : null)));

const exampleBox = (ex) => (ex ? h('div', { class: 'example' }, ex.title ? h('p', { class: 'example-title' }, ex.title) : null, h('div', { class: 'example-pair' },
  h('div', { class: 'example-side' }, h('span', { class: 'cap' }, (ex.labels || ['Before'])[0]), h('p', {}, ex.before || '')),
  h('span', { class: 'example-arrow', 'aria-hidden': 'true' }, '→'),
  h('div', { class: 'example-side after' }, h('span', { class: 'cap' }, (ex.labels || ['', 'After'])[1]), h('p', {}, ex.after || '')))) : null);

/** Show a page the engine built (a stage page or the story) in a closed frame: no script runs in it. */
async function openPage(key, pages, name) {
  const old = document.getElementById('viewer');
  if (old) old.remove();
  const frame = h('iframe', { class: 'page-frame', sandbox: '', title: 'Page built by the engine' });
  const where = h('code', {});
  const pick = h('select', { 'aria-label': 'Page', onchange: (e) => show(e.target.value) }, pages.map((p) => h('option', { value: p.name, selected: p.name === name }, p.label)));
  const dialog = h('dialog', { id: 'viewer', class: 'viewer', 'aria-label': 'Page built by the engine' },
    h('div', { class: 'viewer-head' }, h('div', { class: 'row' }, h('strong', {}, key), pick), h('div', { class: 'row' }, h('span', { class: 'muted small' }, 'File: ', where), h('button', { onclick: () => dialog.close() }, 'Close'))), frame);
  dialog.addEventListener('close', () => dialog.remove());
  async function show(n) {
    try {
      const d = await api(`/api/page/${encodeURIComponent(key)}/${encodeURIComponent(n)}`);
      where.textContent = d.path;
      // Links between pages work in the files on disk. Inside the panel the list above does that job, so they become plain text here.
      frame.setAttribute('srcdoc', d.html.replace(/<a href="(?:story|0\d-[\w-]+)\.html">/g, '<a>'));
    } catch (e) { toast(e.message, true); }
  }
  document.body.append(dialog);
  dialog.showModal();
  await show(name);
}

const tabState = {};
export async function ticket(key) {
  const S = app.S;
  let d;
  try { d = await api(`/api/ticket/${encodeURIComponent(key)}`); } catch (e) {
    return [head(key, null), e.code === 'NO_TICKET' ? empty(`There is no ticket ${key} in this workspace`, 'Check the key, or start the ticket in Claude Code:', h('pre', { class: 'cmd' }, `/orgtomo:ticket ${key}`), h('p', {}, h('a', { href: '#/overview' }, 'Back to all tickets'))) : failure(e, () => app.reload())];
  }
  const t = d.ticket;
  const story = d.story;
  const sum = S.tickets.find((x) => x.key === key) || { key, status: t.status, waiting_for: t.await?.kind };
  const pages = story ? [{ name: 'story', label: 'Ticket story (everything on one page)' }, ...story.pages] : [];
  const line = story ? story.timeline : S.stages.filter((s) => s.id !== 'done').map((s) => ({ id: s.id, label: stageName(s.id), state: t.stage === s.id ? 'current' : t.stages[s.id]?.status === 'done' ? 'done' : 'todo', note: '', attempts: t.stages[s.id]?.attempts || 0 }));
  const waitingStage = t.status === 'awaiting_human' && t.await?.kind === 'approval' ? story?.cards.find((c) => c.stage === t.await.stage && !c.org) : null;
  const nowText = story?.now?.text || d.next.say || '';
  const actions = actionFor({ ...t, waiting_for: t.await?.kind });
  const nowCard = h('section', { class: `card now ${needsYou(t) ? (t.status === 'awaiting_human' ? 'you' : 'stop') : ''}` },
    h('h2', {}, needsYou(t) ? 'Your turn' : t.status === 'done' ? 'Finished' : 'What happens now'),
    h('p', { class: 'lede' }, nowText),
    t.await?.details ? h('ul', {}, t.await.details.map((x) => h('li', {}, x))) : null,
    t.await?.problem ? h('p', {}, h('strong', {}, 'What differs: '), t.await.problem) : null,
    waitingStage ? h('div', { class: 'peek' }, h('p', {}, h('strong', {}, `${waitingStage.label}: `), waitingStage.one_line), exampleBox(waitingStage.example), h('div', { class: 'row' }, h('button', { onclick: () => openPage(key, pages, waitingStage.name) }, `Read the ${waitingStage.label} page`))) : null,
    t.status === 'escalated' ? h('p', {}, 'The full report is under "Reports" below: escalation.md.') : null,
    actions,
    !actions.length && t.status === 'running' ? h('p', { class: 'muted' }, 'Nothing to do for you right now. The team stops here when it needs you.') : null,
    story?.now?.action ? h('p', { class: 'muted small' }, 'The same in Claude Code: ', h('code', {}, story.now.action)) : null,
    !['done', 'hold'].includes(t.status) ? h('div', { class: 'row end' }, h('button', { class: 'quiet', onclick: () => act({ verb: 'hold', key, seen: seenOf(t) }, 'On hold') }, 'Put on hold')) : null);

  // ---- tabs under the action: story, understanding, reports, evidence, feedback
  const storyTab = () => [
    story && story.cards.length ? h('div', { class: 'stack' }, story.cards.map((c) => h('article', { class: 'story-card' },
      h('div', { class: 'row' }, h('h3', {}, c.label), c.verdict ? pill(c.verdict.text, c.verdict.tone || 'plain') : null, c.standing ? pill(c.standing.text, c.standing.tone || 'plain') : null),
      h('p', {}, c.one_line), exampleBox(c.example),
      h('div', { class: 'row' }, h('button', { class: 'small', onclick: () => openPage(key, pages, c.name) }, `Read the ${c.label} page`)))))
      : empty('No stage has finished yet', 'A card appears here each time a stage passes its checks: one line, one example and the full page.'),
    story ? h('div', { class: 'row spread top-line' },
      h('div', { class: 'row' }, h('button', { onclick: () => openPage(key, pages, 'story') }, 'Open the whole story as one page'), h('button', { class: 'quiet', onclick: () => act({ verb: 'story', key }, 'Pages built again') }, 'Build the pages again')),
      h('span', { class: 'muted small' }, 'On disk: ', h('code', {}, story.story))) : null,
    t.handoff ? h('div', {}, h('h3', {}, 'Handoff'), table(['Org', 'Tool', 'Status'], t.handoff.targets.map((x) => [x.org, x.tool, pill(String(x.status).replace(/_/g, ' '), x.status === 'verified' ? 'good' : 'plain')]))) : null,
    story ? h('div', {}, h('h3', {}, 'Your decisions'), table(['When', 'What you did', 'Your note', 'Where'], story.decisions.map((x) => [h('span', { class: 'muted nowrap' }, when(x.at)), x.what, x.note, x.source]), 'You have not been asked for a decision yet.')) : null,
    story ? h('div', {}, h('h3', {}, 'Proof so far'), h('div', { class: 'tiles' }, tile(story.proof.totals.claims, 'claims made'), tile(story.proof.totals.cited, 'evidence items cited'), tile(story.proof.totals.lead_checks, 'claims re-checked by the Lead'), tile(story.proof.totals.missing, 'cited but not in the ledger'), tile(story.proof.totals.failed, 'cited items recorded as failed')),
      h('p', { class: 'muted small' }, 'Every claim with its evidence is on the story page and on each stage page.')) : null];
  const tabs = [
    ['story', 'Story', storyTab],
    ['understanding', 'Understanding', () => (d.understanding ? understandingCard(key, d.understanding, d.understanding_page) : empty('Not written yet', 'The Analyst writes the understanding in the first stage. It appears here when it is ready.'))],
    ['reports', `Reports (${d.reports.length})`, () => (d.reports.length ? d.reports.map((r) => h('details', {}, h('summary', {}, r.name), h('pre', {}, r.text))) : empty('No reports yet', 'Gate reports appear here each time an agent submits a stage.'))],
    ['evidence', `Evidence (${d.evidence.length})`, () => table(['Id', 'Kind', 'Org', 'By', 'When', 'What'], d.evidence.map((e) => [h('code', {}, e.id), e.kind, e.org || '', e.actor, h('span', { class: 'nowrap muted' }, when(e.at)), h('span', {}, e.ok ? '' : pill('failed', 'bad'), ' ', e.summary)]), 'No evidence yet. The engine records it when an agent runs a query, a test or a deploy.')],
    ['feedback', 'Feedback', () => {
      const agent = select(Object.keys(S.agents), 'builder', () => {}, 'Agent');
      const text = h('input', { type: 'text', placeholder: 'What did the agent do well or badly?', 'aria-label': 'Feedback' });
      const send = (kind) => act({ verb: 'feedback', key, kind, agent: agent.value, note: text.value }, 'Feedback recorded');
      return [h('p', { class: 'muted' }, 'Recorded as evidence for lessons. Say what you saw, not how you feel about it.'), h('div', { class: 'row' }, h('div', { class: 'w-150' }, agent), h('div', { class: 'grow' }, text), h('button', { onclick: () => send('good') }, 'Good'), h('button', { onclick: () => send('bad') }, 'Bad'))];
    }],
  ];
  const body = h('div', { class: 'tab-body' });
  const bar = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Parts of the ticket' });
  const showTab = (id) => {
    tabState[key] = id;
    bar.replaceChildren(...tabs.map(([tid, label]) => h('button', { class: 'tab', role: 'tab', 'aria-selected': String(tid === id), onclick: () => showTab(tid) }, label)));
    body.replaceChildren(...[tabs.find((x) => x[0] === id)[2]()].flat(Infinity).filter(Boolean));
  };
  showTab(tabs.some((x) => x[0] === tabState[key]) ? tabState[key] : 'story');

  return [h('p', { class: 'crumb' }, h('a', { href: '#/overview' }, '← All tickets')),
    head(`${key}  ${t.title || ''}`, [t.type, `path ${t.path}`, `loops ${t.loops} of ${d.next.loop_max}`].filter(Boolean).join(' · '), statusPill(sum)),
    h('section', { class: 'card' }, h('div', { class: 'scroll', tabindex: '0', role: 'region', 'aria-label': 'Stages of the ticket' }, stepper(line))),
    nowCard,
    h('section', { class: 'card' }, bar, body)];
}

// The Analyst's contract in full: plain words, today against wanted, examples, criteria, questions.
function understandingCard(key, u, page) {
  const i = u.intake;
  const held = i ? { true: ['holds', 'good'], false: ['does not hold', 'bad'] }[String(i.key_assumption.held)] || ['not tested', 'warn'] : null;
  return [h('p', { class: 'lede' }, u.one_line || u.summary_plain),
    u.one_line ? h('p', {}, u.summary_plain) : null,
    u.today || u.wanted ? h('div', { class: 'grid g2' }, h('div', {}, h('h3', {}, 'Today'), h('p', {}, u.today || '')), h('div', {}, h('h3', {}, 'Wanted'), h('p', {}, u.wanted || ''))) : null,
    h('h3', {}, 'Examples'),
    table(['Example', 'Input or situation', 'Today', 'Expected'], (u.examples || []).map((e) => [h('strong', {}, e.title), e.input ? h('code', {}, e.input) : `${e.given}; when ${e.when}`, e.today || h('span', { class: 'muted' }, 'not stated'), e.expected || e.then])),
    h('h3', {}, 'Acceptance criteria'),
    table(['Id', 'Criterion', 'From'], (u.acceptance_criteria || []).map((a) => [h('strong', {}, a.id), a.text, pill(a.source, a.source === 'ticket' ? 'good' : 'plain')])),
    i ? [h('h3', {}, 'Checked against the system'),
      table(['Name in the ticket', 'Kind', 'Where it was checked', 'Proof'], i.identifiers.map((x) => [h('code', {}, x.name), x.kind, Object.entries(x.orgs || {}).map(([o, v]) => h('span', { class: 'gap-r' }, `${o} `, pill(String(v), v === 'exists' ? 'good' : v === 'missing' || v === 'differs' ? 'bad' : 'plain'))), (x.proof || []).join(' ')])),
      h('p', {}, h('span', { class: 'muted' }, 'It all rests on: '), i.key_assumption.text, ' ', pill(held[0], held[1])),
      i.size ? h('p', {}, h('span', { class: 'muted' }, 'Records affected: '), h('strong', {}, String(i.size.count)), ` (${i.size.population})`) : null,
      i.recommendation ? h('p', {}, h('span', { class: 'muted' }, 'Recommendation: '), i.recommendation) : null] : null,
    (u.open_questions || []).length ? [h('h3', {}, 'Questions'), h('ul', {}, u.open_questions.map((q) => h('li', {}, h('strong', {}, `${q.id} `), q.blocking ? pill('blocking', 'warn') : null, ` ${q.text}`, q.answer ? h('div', { class: 'muted' }, `Answer: ${q.answer}`) : null)))] : null,
    page ? h('p', { class: 'muted small' }, 'The same as one file you can open or send: ', h('code', {}, page)) : null];
}
