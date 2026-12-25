// The ticket story: the whole journey of one ticket on one page. The stage
// timeline comes from the ticket state, the cards from the stage contracts,
// the decisions from the approval log and the proof from the evidence ledger.
import { esc, pill, table, section, pic, examplePic, banner, when, frame } from './html.js';
import { timelineSvg } from './svg.js';
import { STAGE_LABEL, claimRow } from './stages.js';

const WORD = { done: 'done', current: 'now', waiting: 'waiting for you', stopped: 'stopped', hold: 'on hold', looped: 'to redo', todo: 'later' };
const WAIT = { approval: 'waiting for your approval', question: 'waiting for your answer', not_reproduced: 'waiting for your answer', deploy: 'waiting for your deploy' };
export const label = (id) => STAGE_LABEL[id] || id;

/**
 * Where every stage stands, in order.
 * @returns {{id: string, label: string, owner: string, state: string, note: string, attempts: number, rounds: number}[]}
 */
export function timeline(stages, t) {
  const ids = stages.map((s) => s.id);
  const cur = t ? ids.indexOf(t.stage) : -1;
  return stages.filter((s) => s.kind !== 'terminal').map((s) => {
    const i = ids.indexOf(s.id);
    const st = t?.stages?.[s.id] || {};
    const rounds = Number(st.previous_rounds) || 0;
    let state = 'todo';
    let word = '';
    if (t && (t.status === 'done' || i < cur)) { state = 'done'; word = st.skipped ? 'skipped' : ''; }
    else if (t && i === cur) {
      state = t.status === 'awaiting_human' ? 'waiting' : ['escalated', 'blocked'].includes(t.status) ? 'stopped' : t.status === 'hold' ? 'hold' : 'current';
      word = state === 'waiting' ? WAIT[t.await?.kind] || '' : t.status === 'blocked' ? 'blocked' : '';
    } else if (rounds > 0) state = 'looped';
    const note = `${word || WORD[state]}${rounds > 0 && state !== 'looped' && state !== 'todo' ? `, round ${rounds + 1}` : ''}`;
    return { id: s.id, label: label(s.id), owner: s.owner || 'human', state, note, attempts: Number(st.attempts) || 0, rounds };
  });
}

/** How one stage stands with the engine's checks. `passed` is false while the page is only a draft. */
export function standing(t, stageId, org) {
  if (!t) return null;
  if (stageId === 'handoff') {
    const target = (t.handoff?.targets || []).find((x) => x.org === org);
    if (!target) return { text: 'not checked yet', tone: 'warn', passed: false };
    return target.status === 'verified' ? { text: 'retest passed its checks', tone: 'good', passed: true } : { text: `retest not finished (${String(target.status).replace(/_/g, ' ')})`, tone: 'warn', passed: false };
  }
  const st = t.stages?.[stageId] || {};
  const rounds = Number(st.previous_rounds) || 0;
  switch (st.status) {
    case 'done': return { text: st.skipped ? 'skipped' : 'done', tone: 'good', passed: true };
    case 'awaiting_lead': return { text: 'checks passed, the Lead is re-checking one claim', tone: 'acc', passed: true };
    case 'awaiting_approval': return { text: 'checks passed, waiting for your approval', tone: 'warn', passed: true };
    case 'gates_failed': return { text: 'checks failed', tone: 'bad', passed: false };
    case 'rejected': return { text: 'rejected by you', tone: 'bad', passed: false };
    case 'awaiting_answer': return { text: 'waiting for your answer', tone: 'warn', passed: false };
    default: return rounds > 0 ? { text: `sent back, round ${rounds + 1} is not done yet`, tone: 'warn', passed: false } : { text: 'checks not passed yet', tone: 'warn', passed: false };
  }
}

/** One sentence about what happens now, and what the human types when it is their turn. */
export function nowLine(t) {
  if (!t) return { text: '', action: '', tone: '' };
  const a = t.await || {};
  const key = t.key;
  switch (t.status) {
    case 'done': return { text: 'The ticket is done.', action: '', tone: 'good' };
    case 'hold': return { text: 'The ticket is on hold. Nothing runs until you resume it.', action: `/orgtomo:resume ${key}`, tone: 'warn' };
    case 'blocked': return { text: `Blocked at ${label(t.stage)}: ${a.reason || 'no reason recorded'}`, action: `/orgtomo:resume ${key} <what you fixed>`, tone: 'bad' };
    case 'escalated': {
      // After the last repair a resume with a direction is refused by the engine, so the page does not offer it.
      const spent = Number(t.repair?.used ?? t.loops ?? 0) >= Number(t.repair?.limit ?? Infinity) && ['plan', 'build', 'test', 'review', 'handoff'].includes(t.stage);
      if (spent) return { text: `The team stopped at ${label(t.stage)}: the ticket has used its ${t.repair.limit} repair(s) and is not built again by the team. ${a.reason || ''}`.trim(), action: `Take the ticket over yourself. Only if the requirement changed: /orgtomo:do new-line ${key} <what changed>`, tone: 'bad' };
      return { text: `The team stopped at ${label(t.stage)} and needs your direction. ${a.reason || ''}`.trim(), action: `/orgtomo:resume ${key} <what to do differently>`, tone: 'bad' };
    }
    case 'awaiting_human':
      if (a.kind === 'approval') return { text: `${label(a.stage)} passed its checks and waits for your approval.`, action: `/orgtomo:approve ${key}   or   /orgtomo:reject ${key} <reason>`, tone: 'warn' };
      if (a.kind === 'deploy') return { text: a.problem ? `After your deploy, ${a.org} does not match the build: ${a.problem}. Deploy again, then confirm.` : `The deploy pack for ${a.org} is ready. You deploy, then you confirm.`, action: `/orgtomo:deployed ${a.org} ${key}`, tone: 'warn' };
      if (a.kind === 'question') return { text: 'The Analyst has a question that blocks the work.', action: `/orgtomo:answer ${key} <question id> <answer>`, tone: 'warn' };
      if (a.kind === 'not_reproduced') return { text: 'The problem could not be reproduced. The team needs more detail from you.', action: `/orgtomo:answer ${key} repro <more detail>`, tone: 'warn' };
      return { text: 'Waiting for you.', action: '', tone: 'warn' };
    default: return { text: `The team is working on ${label(t.stage)}.`, action: '', tone: '' };
  }
}

const VERB = {
  approve: (d) => `Approved ${label(d.stage)}`, reject: (d) => `Rejected ${label(d.stage)}`, answer: (d) => `Answered${d.note ? ` ${d.note}` : ' a question'} at ${label(d.stage)}`,
  deployed: (d) => `Confirmed the deploy to ${d.org}`, resume: (d) => `Gave a new direction at ${label(d.stage)}`, unblock: (d) => `Removed a blocker at ${label(d.stage)}`,
};
/** A human action from the approval log, as a short sentence plus the note the human wrote. */
export const decision = (d) => ({ at: d.at, what: (VERB[d.verb] || ((x) => String(x.verb || 'action')))(d), note: d.verb === 'answer' ? '' : d.note || '', source: d.source || '' });

const STATUS_TONE = { done: 'good', escalated: 'bad', blocked: 'bad', awaiting_human: 'warn', hold: '', running: 'acc' };

/**
 * HTML of the story page.
 * @param {object} d story data (see `storyData` in pages.js)
 */
export function storyHtml(d) {
  const now = d.now || {};
  const cards = d.cards.map((c) => `<div class="next"><div class="card-head"><h3>${esc(c.label)}</h3>${c.verdict ? pill(c.verdict.text, c.verdict.tone) : ''}${c.standing ? pill(c.standing.text, c.standing.tone) : ''}</div>
<p>${esc(c.one_line)}</p>
${examplePic(c.example)}
${c.file ? `<p><a href="${esc(c.file)}">Read the ${esc(c.label)} page</a></p>` : ''}</div>`).join('\n');
  const byId = new Map(d.evidence.map((e) => [e.id, e]));
  const proofRows = d.proof.rows.map((r) => [esc(r.label), ...claimRow(r.claim, byId, r.lead)]);
  const tot = d.proof.totals;
  const stat = (n, text) => `<div class="stat"><b>${esc(n)}</b><span>${esc(text)}</span></div>`;
  const body = [
    now.text ? (now.tone && now.tone !== 'acc' ? banner(now.text, now.tone, now.action ? `You type: ${now.action}` : '') : `<p class="lede">${esc(now.text)}</p>`) : '',
    section('Where the ticket stands', `${pic(timelineSvg(d.timeline.map((s) => ({ label: s.label, state: s.state, note: s.note })), { label: 'Stages of the ticket' }), 'The stages from left to right.')}
<p class="muted small">Path: ${esc(d.path || 'full')}. Loops back so far: ${esc(d.loops ?? 0)}.</p>`),
    section('The story so far', `${cards || '<p class="muted">No stage has finished yet. A card appears here each time a stage passes its checks.</p>'}${(d.pages || []).length ? `<p class="next small"><span class="muted">All pages of this ticket:</span> ${d.pages.map((x) => `<a href="${esc(x.file)}">${esc(x.label)}</a>`).join(' · ')}</p>` : ''}`, { sub: 'One card per stage: one line, one example and a link to the full page.' }),
    section('Your decisions', table(['When', 'What you did', 'Your note', 'Where'], d.decisions.map((x) => [`<span class="muted">${esc(when(x.at))}</span>`, esc(x.what), esc(x.note), esc(x.source)]), { empty: 'You have not been asked for a decision yet.', label: 'Your decisions' })),
    section('Proof for the whole ticket', `<div class="stats">${stat(tot.claims, 'claims made')}${stat(tot.cited, 'evidence items cited')}${stat(tot.ledger, 'items in the ledger')}${stat(tot.lead_checks, 'claims re-checked by the Lead')}${stat(tot.missing, 'cited but not in the ledger')}${stat(tot.failed, 'cited items recorded as failed')}</div>
${table(['Stage', 'Claim', 'What is claimed', 'Basis', 'Evidence that backs it'], proofRows, { empty: 'No claims yet.', label: 'All claims of the ticket and their evidence' })}`, { sub: 'Every claim of every stage next to the evidence that backs it.' }),
  ].filter(Boolean).join('\n');
  return frame({
    title: `${d.key}: story`, key: d.key, kind: 'Ticket story',
    pills: [d.type ? pill(d.type) : '', pill(String(d.status || 'unknown').replace(/_/g, ' '), STATUS_TONE[d.status] ?? '')],
    heading: d.title || d.key, lede: d.one_line || '', body, source: 'the ticket state, the stage contracts and the evidence ledger', builtAt: d.built_at,
  });
}
