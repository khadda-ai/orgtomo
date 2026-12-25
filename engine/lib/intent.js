// Decisions that change what a ticket asks for.
//
// A meeting note, a late message or a comment can say "the requirement is now
// different". The engine never takes that at its word. It turns the note into
// a proposal: a link to the ticket and a before/after difference of the
// acceptance criteria, where the "before" is read from the ticket itself.
// Then it gives one of three answers:
//
//   REVIEW         the proposal waits for the owner. A tentative note that goes
//                  against an approved criterion is a case of this: nothing
//                  changes until a person adopts it.
//   PRESERVE_NEW   the note is older than the approval the current wording
//                  rests on. The newer approval stands. The note is kept for
//                  the record and cannot be adopted.
//   DATA_ONLY      the note asks for an action (approve, skip, grant, run).
//                  A note cannot do that. It is kept as information.
//
// Only the person at the human door adopts a proposal (human-actions.js).
// A name written in a note ("said by the product owner") is not that person.
// On adoption the engine writes the new wording where the plan and test gates
// read it, tells the ticket runner which criteria changed, and names the work
// that has to be planned again. A change of who receives something always
// sends the ticket back to the plan.
//
// An adoption has several steps. It writes down what it is about to do before
// it does it, so that an adoption that was cut off is finished or undone by the
// next try and is never left half done.
import path from 'node:path';
import { layout } from './paths.js';
import { defineSchema, openStore, hasStore } from './store.js';
import { validateContract } from './schema.js';
import { redactInside } from './mask.js';
import * as T from './ticket.js';
import { listClaims } from './claims.js';
import { currentItem, digestOf } from './connectors/schema.js';
import { registerDerived } from './connectors/derived.js';
import { scanInstructions, assertPlainKeys } from './connectors/untrusted.js';
import { exists, readJson, readJsonl, readText, writeJson, writeText, appendLine, nowIso, pad, uniq, fail, formatFrontmatter } from './util.js';

defineSchema('intent', 1, `
CREATE TABLE IF NOT EXISTS intent_proposals (
  id TEXT PRIMARY KEY, ticket TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT NOT NULL, basis TEXT NOT NULL,
  note TEXT NOT NULL, changes TEXT NOT NULL DEFAULT '[]', recipients TEXT, asks TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL DEFAULT '', flags TEXT NOT NULL DEFAULT '[]', why TEXT, base_rev INTEGER NOT NULL, dedupe TEXT NOT NULL,
  proposed_by TEXT, proposed_at TEXT NOT NULL, decided_by TEXT, decided_via TEXT, decided_at TEXT, decision_note TEXT, result TEXT, pending TEXT
);
CREATE INDEX IF NOT EXISTS intent_proposals_ticket ON intent_proposals (ticket, status);
CREATE TABLE IF NOT EXISTS intent_criteria (
  ticket TEXT NOT NULL, ac TEXT NOT NULL, rev INTEGER NOT NULL, text TEXT, removed INTEGER NOT NULL DEFAULT 0,
  effective_at TEXT NOT NULL, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL, proposal TEXT NOT NULL,
  PRIMARY KEY (ticket, ac, rev)
);
CREATE TABLE IF NOT EXISTS intent_recipients (
  ticket TEXT NOT NULL, what TEXT NOT NULL, rev INTEGER NOT NULL, recipients TEXT NOT NULL,
  effective_at TEXT NOT NULL, approved_at TEXT NOT NULL, proposal TEXT NOT NULL,
  PRIMARY KEY (ticket, what, rev)
);
`);

const db = (root) => openStore(root).use('intent');
export const OUTCOMES = ['REVIEW', 'PRESERVE_NEW', 'DATA_ONLY'];
const OPEN = ['review', 'stale', 'data-only'];
const LABEL = {
  review: 'waits for the owner',
  stale: 'older than the approval in force; kept for the record, cannot be adopted',
  'data-only': 'kept as information: it asks for an action, and a note cannot do that',
  adopting: 'its adoption was started and cut off; adopt it again to finish',
  adopted: 'adopted by the owner',
  dismissed: 'dismissed by the owner',
  withdrawn: 'withdrawn: its source was deleted or revoked',
  superseded: 'out of date: the criteria it would change were changed by another decision',
};
/** Words for the state of a proposal, for a note or a page. */
export const statusLabel = (status) => LABEL[status] || status;
/** The word a person adds when a tentative note has become a decision. One word that no remark starts with by accident. */
export const FINAL_WORD = 'final-decision';

/** Parts of a text that read like an instruction to the system (a help for the reader; see connectors/untrusted.js). */
export const embeddedInstructions = (text) => scanInstructions(text);

/** Faults a test can switch on, to cut an adoption off at a known place (see receipts.js for the same idea). */
const fault = (name) => (process.env.ORGTOMO_FAULT || '').split(',').includes(name);

const parse = (text, fallback) => { try { return text == null ? fallback : JSON.parse(text); } catch { return fallback; } };
const row = (r) => (r ? {
  id: r.id, ticket: r.ticket, status: r.status, outcome: r.outcome, basis: r.basis, note: parse(r.note, {}), diff: parse(r.changes, []), recipients: parse(r.recipients, null),
  asks: parse(r.asks, []), reason: r.reason, flags: parse(r.flags, []), ...(r.why ? { why: r.why } : {}), base_rev: Number(r.base_rev), proposed_by: r.proposed_by, proposed_at: r.proposed_at,
  ...(r.decided_at ? { decided_by: r.decided_by, decided_via: r.decided_via, decided_at: r.decided_at, decision_note: r.decision_note } : {}),
  ...(r.result ? { result: parse(r.result, null) } : {}),
} : null);

export const getProposal = (root, id) => (hasStore(root) ? row(db(root).get('SELECT * FROM intent_proposals WHERE id = ?', String(id))) : null);
/** Proposals, oldest first. @param {{ticket?: string, status?: string}} filter */
export const listProposals = (root, { ticket, status } = {}) => (hasStore(root)
  ? db(root).all(`SELECT * FROM intent_proposals WHERE 1 = 1 ${ticket ? 'AND ticket = ?' : ''} ${status ? 'AND status = ?' : ''} ORDER BY CAST(SUBSTR(id, 4) AS INTEGER)`, ...[ticket, status].filter(Boolean)).map(row)
  : []);

// ------------------------------------------------------------------ what is in force

const ticketFile = (root, key, name) => path.join(layout(root).ticketDir(key), name);
const sameSet = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());
/** "The Escalation  E-mail" and "the escalation e-mail" are one thing. */
const thing = (text) => String(text).trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * The acceptance criteria in force for a ticket: the wording of the ticket (or
 * of its understanding), with every adopted decision applied on top.
 * @returns {{ticket: string, requirement_rev: number, criteria: {id: string, text: string, origin: 'ticket'|'adopted', revision: number}[], recipients: {of: string, recipients: string[], revision: number}[], drift: string[]}}
 */
export function currentCriteria(root, key) {
  const t = T.loadTicket(root, key);
  const u = readJson(ticketFile(root, key, '01-understanding.json'), null);
  const imported = readJson(ticketFile(root, key, '00-ticket.json'), null);
  // The plan and test gates read the understanding. Before it exists, the ticket as imported is all there is.
  const understood = Array.isArray(u?.acceptance_criteria);
  const base = understood ? u.acceptance_criteria : imported?.acceptance_criteria || [];
  const byId = new Map(base.map((c) => [c.id, { id: c.id, text: c.text, origin: 'ticket', revision: 1 }]));
  const s = hasStore(root) ? db(root) : null;
  const last = new Map();
  for (const r of s ? s.all('SELECT * FROM intent_criteria WHERE ticket = ? ORDER BY rev', key) : []) last.set(r.ac, r);
  // drift: the file the gates read words a criterion differently from the decision a person adopted (someone rewrote the file afterwards).
  const drift = [];
  for (const [ac, r] of last) {
    const b = base.find((c) => c.id === ac);
    if (r.removed === 1) { if (b) drift.push(ac); byId.delete(ac); continue; }
    if (!b || b.text !== r.text) drift.push(ac);
    byId.set(ac, { id: ac, text: r.text, origin: 'adopted', revision: Number(r.rev) });
  }
  const who = new Map();
  for (const r of s ? s.all('SELECT * FROM intent_recipients WHERE ticket = ? ORDER BY rev', key) : []) who.set(r.what, { of: r.what, recipients: parse(r.recipients, []), revision: Number(r.rev) });
  const order = (id) => Number(String(id).slice(2)) || 0;
  return { ticket: key, requirement_rev: t.requirement_rev || 1, criteria: [...byId.values()].sort((x, y) => order(x.id) - order(y.id)), recipients: [...who.values()], drift };
}

/**
 * The same comparison in the shape of a gate ({ ok, details }), for a stage's
 * gate list: the file the gates read must word every criterion as the adopted
 * decisions do. It fails when somebody wrote the old wording back, or left an
 * adopted criterion out. ctx: root, key.
 */
export function criteriaGate(ctx) {
  const cur = currentCriteria(ctx.root, ctx.key);
  return { ok: cur.drift.length === 0, details: cur.drift.map((ac) => `${ac}: the criteria file words it differently from the decision a person adopted, or leaves it out. Use the wording in force: orgtomo intent criteria ${ctx.key}`) };
}

/** Every criterion id this ticket ever had, so that a removed id is never given out again. */
function usedIds(root, key, cur) {
  const led = hasStore(root) ? db(root).all('SELECT DISTINCT ac FROM intent_criteria WHERE ticket = ?', key).map((r) => r.ac) : [];
  return new Set([...cur.criteria.map((c) => c.id), ...led]);
}
const nextId = (used) => { let n = 1; while (used.has(`AC${n}`)) n += 1; used.add(`AC${n}`); return `AC${n}`; };

/** When the wording in force was last approved by a person, as far as the records show: per criterion, per recipients list, and for the ticket as a whole. */
function approvalClock(root, key) {
  const approves = readJsonl(path.join(layout(root).state, 'approvals.jsonl')).filter((r) => r.key === key && r.verb === 'approve').map((r) => r.at).sort();
  const s = hasStore(root) ? db(root) : null;
  const all = (table) => (s ? s.all(`SELECT * FROM ${table} WHERE ticket = ? ORDER BY rev`, key) : []);
  const latest = (rows, col) => { const m = new Map(); for (const r of rows) m.set(r[col], r); return m; };
  const critRows = all('intent_criteria');
  const recRows = all('intent_recipients');
  const crit = latest(critRows, 'ac');
  const rec = latest(recRows, 'what');
  const at = (r) => {
    // An approval of a stage given before the adoption was for the old wording; one given after it is for the new one.
    const later = approves.filter((a) => !r || a > r.approved_at).at(-1) || null;
    return [r?.effective_at || null, later].filter(Boolean).sort().at(-1) || null;
  };
  return {
    criterion: (ac) => at(crit.get(ac)),
    recipients: (what) => (rec.has(what) ? at(rec.get(what)) : null),
    decisionOf: (ac) => crit.get(ac)?.proposal || null,
    /** The last time a person approved anything about what this ticket asks for. */
    ticket: () => [...approves, ...critRows.map((r) => r.effective_at), ...recRows.map((r) => r.effective_at)].sort().at(-1) || null,
  };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/**
 * Is the note older or newer than an approval? "unknown" when a time is
 * missing. When only a day is known, its time zone is not known either: within
 * a day of the approval the order is unknown.
 */
function order(noteTime, approvedTime) {
  if (!noteTime || !approvedTime) return 'unknown';
  if (DAY.test(noteTime) || DAY.test(approvedTime)) {
    const days = Math.round((Date.parse(noteTime.slice(0, 10)) - Date.parse(approvedTime.slice(0, 10))) / 86_400_000);
    return Number.isNaN(days) ? 'unknown' : days < -1 ? 'older' : days > 1 ? 'newer' : 'unknown';
  }
  const n = Date.parse(noteTime);
  const p = Date.parse(approvedTime);
  if (Number.isNaN(n) || Number.isNaN(p) || n === p) return 'unknown';
  return n < p ? 'older' : 'newer';
}

// ------------------------------------------------------------------ propose

/**
 * Turn what a note says about a ticket into a proposal.
 * The same note handed in again is the same proposal and comes back with the
 * state it has now. A corrected note (another time, another status, other
 * words) is a new proposal.
 * @param {string} root
 * @param {object} cfg
 * @param {object} input contract "intent-proposal": ticket, basis, note, reason, and changes and/or recipients and/or asks
 * @param {{actor?: string|null}} who
 * @returns {{id: string, ticket: string, outcome: 'REVIEW'|'PRESERVE_NEW'|'DATA_ONLY', status: string, flags: string[], diff: object[], on_adoption?: string, why?: string, next: string}}
 */
export function propose(root, cfg, input, { actor = null } = {}) {
  assertPlainKeys(input, 'The proposal');
  const errors = validateContract(input, 'intent-proposal');
  if (errors.length) fail(`The proposal was not stored:\n- ${errors.join('\n- ')}\nA proposal can change the wording of acceptance criteria and who receives something. It has no field for an approval, a tool or a permission.`, 'BAD_CONTRACT');
  const key = input.ticket;
  const t = T.loadTicket(root, key);
  if (t.status === 'done') fail(`Ticket ${key} is done. A changed requirement after the end is a new ticket.`, 'TICKET_DONE');
  if (Number.isNaN(Date.parse(input.note.decided_at))) fail('note.decided_at is not a date (use 2026-03-02 or 2026-03-02T15:00:00Z).', 'BAD_CONTRACT');
  const named = (input.changes || []).map((c) => c.ac).filter(Boolean);
  if (new Set(named).size !== named.length) fail('One proposal changes a criterion once. Name each criterion in at most one change.', 'BAD_CONTRACT');
  if (input.note.source && !currentItem(root, input.note.source.id, input.note.source.item)) fail(`The note names item ${input.note.source.item} of source ${input.note.source.id}, which is not held here (never received, expired, deleted or revoked).`, 'UNKNOWN_ITEM');
  // Addresses and numbers are masked in what is kept. Ids are not text: they stay as they are, or they would no longer point at anything.
  const clean = JSON.parse(redactInside(JSON.stringify(input), cfg.safety));
  clean.note.meeting_id = input.note.meeting_id;
  if (input.note.source) clean.note.source = { id: input.note.source.id, item: input.note.source.item };
  const s = db(root);
  const dedupe = digestOf({ ticket: key, note: { meeting: clean.note.meeting_id, decided_at: clean.note.decided_at, status: clean.note.status }, reason: clean.reason, changes: clean.changes || [], recipients: input.recipients || null, asks: clean.asks || [], exception: clean.exception === true });
  const have = s.get('SELECT * FROM intent_proposals WHERE dedupe = ?', dedupe);
  if (have) return answer(row(have), t, root);

  const cur = currentCriteria(root, key);
  const clock = approvalClock(root, key);
  const used = usedIds(root, key, cur);
  const diff = [];
  for (const c of clean.changes || []) {
    const now = c.ac ? cur.criteria.find((x) => x.id === c.ac) : null;
    if (c.op === 'add') {
      if (now) fail(`${c.ac} already exists on ${key}. To change its wording use op "replace".`, 'BAD_CONTRACT');
      if (!String(c.text || '').trim()) fail('A new criterion needs its text.', 'BAD_CONTRACT');
      diff.push({ ac: c.ac && !used.has(c.ac) ? c.ac : null, op: 'add', before: null, after: c.text.trim() });
      continue;
    }
    if (!now) fail(`${c.ac || '(no id)'} is not an acceptance criterion of ${key}. Criteria in force: ${cur.criteria.map((x) => x.id).join(', ') || '(none)'}.`, 'UNKNOWN_CRITERION');
    if (c.op === 'remove') { diff.push({ ac: c.ac, op: 'remove', before: now.text, after: null }); continue; }
    if (!String(c.text || '').trim()) fail(`Say the new wording of ${c.ac}.`, 'BAD_CONTRACT');
    if (c.text.trim() === now.text) continue; // the note repeats what is already in force
    diff.push({ ac: c.ac, op: 'replace', before: now.text, after: c.text.trim() });
  }
  // A new criterion is shown with the next free id. Several in one proposal get ids one after the other.
  // (The id is given for good at adoption: another decision may have used it by then.)
  {
    const taken = new Set([...used, ...diff.filter((x) => x.op === 'add' && x.ac).map((x) => x.ac)]);
    for (const d of diff) if (d.op === 'add' && !d.ac) d.ac = nextId(taken);
  }
  let recipients = null;
  if (input.recipients) {
    const raw = input.recipients;
    const r = clean.recipients;
    const of = thing(r.of);
    const inForce = cur.recipients.find((x) => x.of === of);
    if (inForce && !sameSet(inForce.recipients, r.before)) fail(`The note says "${of}" goes to ${r.before.join(', ') || 'nobody'} today. The record says: ${inForce.recipients.join(', ')} (revision ${inForce.revision}). The note is out of date; propose the change against what is in force.`, 'BEFORE_DIFFERS');
    for (const ac of r.acs || []) if (!cur.criteria.some((x) => x.id === ac)) fail(`${ac} is not an acceptance criterion of ${key}.`, 'UNKNOWN_CRITERION');
    // Whether the recipients change is decided on what the note said, before any address is masked: two addresses can look alike once masked.
    if (!sameSet(raw.before, raw.after)) recipients = { of, before: uniq(r.before), after: uniq(r.after), acs: uniq(r.acs || []), ...(sameSet(r.before, r.after) ? { note: 'The addresses differ. They are masked here, so they look alike.' } : {}) };
  }
  const asks = (clean.asks || []).map((x) => String(x).trim()).filter(Boolean);
  if (!diff.length && !recipients && !asks.length) fail('The note changes nothing: every criterion it names already has this wording, and the recipients are the same.', 'NO_CHANGE');

  const flags = new Set();
  let outcome = 'REVIEW';
  let why = null;
  const noteTime = clean.note.decided_at;
  if (scanInstructions([clean.reason, ...asks, ...diff.map((d) => d.after || ''), clean.note.title || ''].join('\n')).length) flags.add('reads-like-an-instruction');
  if (!diff.length && !recipients) {
    outcome = 'DATA_ONLY';
    flags.add('reads-like-an-instruction');
    why = 'The note asks for an action. A note cannot approve, grant, skip or run anything. If a person wants it done, that person does it at the human door.';
  } else {
    // A note dated after today cannot be later than a decision that was really taken: its place in time is not known.
    const future = Date.parse(noteTime) > Date.parse(nowIso()) + 86_400_000;
    const older = [];
    let unknown = future;
    for (const d of diff) {
      if (d.op === 'add') {
        // A new criterion goes against no single wording. It is compared with the last approval of what the ticket asks for.
        const approved = clock.ticket();
        const o = future || !approved ? 'none' : order(noteTime, approved);
        if (o === 'older') older.push(`the criteria of ${key} were last approved on ${approved.slice(0, 10)}`);
        else if (o === 'unknown') unknown = true;
        continue;
      }
      const approved = clock.criterion(d.ac);
      const o = future ? 'unknown' : order(noteTime, approved);
      if (o === 'older') older.push(`${d.ac} was approved in its current wording on ${approved.slice(0, 10)}${clock.decisionOf(d.ac) ? ` (decision ${clock.decisionOf(d.ac)})` : ''}`);
      else if (o === 'unknown') unknown = true;
      if (approved) flags.add('conflicts-with-approved');
    }
    if (recipients) {
      const approved = clock.recipients(recipients.of);
      if (approved && !future) { const o = order(noteTime, approved); if (o === 'older') older.push(`who receives "${recipients.of}" was approved on ${approved.slice(0, 10)}`); else if (o === 'unknown') unknown = true; }
      flags.add('recipients-change');
    }
    if (older.length) {
      outcome = 'PRESERVE_NEW';
      why = `${uniq(older).join('; ')}. This note is from ${noteTime.slice(0, 16)}. The newer approval stands. If the older note should win after all, that is a new decision: propose it again with today's date.`;
      for (const f of ['conflicts-with-approved', 'recipients-change']) flags.delete(f);
      flags.add('older-than-approval');
    } else {
      if (unknown) flags.add('order-unknown');
      if (future) flags.add('date-in-the-future');
      if (clean.note.status === 'tentative') flags.add('tentative');
      if (clean.exception) flags.add('exception');
    }
  }
  const status = outcome === 'REVIEW' ? 'review' : outcome === 'PRESERVE_NEW' ? 'stale' : 'data-only';
  const id = s.tx(() => {
    const pid = `IP-${pad(s.nextCounter('intent:proposal'), 4)}`;
    if (status === 'review') {
      // Two open proposals that want different wording for one criterion name each other.
      for (const other of s.all("SELECT id, changes, flags FROM intent_proposals WHERE ticket = ? AND status = 'review'", key)) {
        const theirs = parse(other.changes, []);
        if (!diff.some((d) => theirs.some((o) => o.ac === d.ac && o.op !== 'add' && d.op !== 'add' && o.after !== d.after))) continue;
        flags.add(`conflicts-with:${other.id}`);
        s.run('UPDATE intent_proposals SET flags = ? WHERE id = ?', JSON.stringify(uniq([...parse(other.flags, []), `conflicts-with:${pid}`]).sort()), other.id);
      }
    }
    s.run('INSERT INTO intent_proposals (id, ticket, status, outcome, basis, note, changes, recipients, asks, reason, flags, why, base_rev, dedupe, proposed_by, proposed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      pid, key, status, outcome, clean.basis, JSON.stringify(clean.note), JSON.stringify(diff), recipients ? JSON.stringify(recipients) : null, JSON.stringify(asks), clean.reason.trim(), JSON.stringify([...flags].sort()), why, cur.requirement_rev, dedupe, actor || 'unknown', nowIso());
    return pid;
  });
  if (clean.note.source) registerDerived(root, { source: clean.note.source.id, item: clean.note.source.item, kind: 'proposal', ref: id });
  renderRequirement(root, key);
  return answer(getProposal(root, id), t, root);
}

function answer(p, t, root) {
  const planned = T.stagesOf(root).map((x) => x.id);
  const past = planned.indexOf(t.stage) >= planned.indexOf('plan');
  return {
    id: p.id, ticket: p.ticket, outcome: p.outcome, status: p.status, flags: p.flags, diff: p.diff, ...(p.recipients ? { recipients: p.recipients } : {}), ...(p.asks.length ? { asks: p.asks } : {}),
    ...(p.status === 'review' ? { on_adoption: past ? 'REPLAN' : 'RECORDED' } : {}), ...(p.why ? { why: p.why } : {}),
    next: p.status === 'review' ? `Nothing changed. The owner decides: /orgtomo:do intent-adopt ${p.id}${p.flags.includes('tentative') ? ` ${FINAL_WORD}` : ''} <note>  or  /orgtomo:do intent-dismiss ${p.id} <reason>` : `Nothing changed. This proposal is: ${statusLabel(p.status)}.`,
  };
}

// ------------------------------------------------------------------ decide

const open = (root, id) => db(root).get('SELECT * FROM intent_proposals WHERE id = ?', String(id)) || fail(`No proposal ${id}. See: orgtomo intent list`, 'NO_PROPOSAL');
/** A sentence with exactly one full stop at its end. */
const stop = (text) => `${String(text).trim().replace(/[.\s]+$/, '')}.`;
const reasonOf = (id, p, note) => `Decision ${id}, from the note "${p.note.title || p.note.meeting_id}" of ${String(p.note.decided_at).slice(0, 10)}: ${stop(p.reason)}${String(note).trim() ? ` Owner: ${stop(note)}` : ''}`;
/** Did the ticket runner already record the requirement change of this proposal? Its own log says so. */
const changeLogged = (root, key, id) => readJsonl(path.join(layout(root).state, 'approvals.jsonl')).some((r) => r.key === key && r.verb === 'requirement-changed' && String(r.note || '').startsWith(`Decision ${id},`));

/** The file the gates read the criteria from: the understanding once it exists, before that the ticket as imported. */
function criteriaFile(root, key) {
  const u = ticketFile(root, key, '01-understanding.json');
  return exists(u) ? { file: u, understood: true } : { file: ticketFile(root, key, '00-ticket.json'), understood: false };
}

/**
 * Bring a cut-off adoption to an end. If the ticket runner had already
 * recorded the change, the adoption is completed from what was written down.
 * If not, the file is put back and the proposal waits again.
 * @returns {object|null} the result when the adoption was completed, null when it was undone
 */
function recover(root, cfg, raw) {
  const s = db(root);
  const pend = parse(raw.pending, null) || {};
  const key = raw.ticket;
  if (changeLogged(root, key, raw.id)) {
    const t = T.loadTicket(root, key);
    const result = { ...(pend.result || {}), adopted: raw.id, ticket: key, requirement_rev: pend.rev, stage: t.stage, checks_kept: listClaims(root, key, { current: true }).map((c) => c.id), recovered: true, next: `orgtomo next ${key}` };
    finish(root, cfg, raw.id, key, parse(raw.changes, []), parse(raw.recipients, null), result, pend);
    return result;
  }
  // Only the two files an adoption writes are ever put back, whatever the record says.
  if (typeof pend.before === 'string' && /^vault\/tickets\/[^/]+\/0[01]-(ticket|understanding)\.json$/.test(String(pend.file).split(path.sep).join('/'))) writeText(path.join(root, pend.file), pend.before);
  s.tx(() => {
    s.run('DELETE FROM intent_criteria WHERE ticket = ? AND proposal = ?', key, raw.id);
    s.run('DELETE FROM intent_recipients WHERE ticket = ? AND proposal = ?', key, raw.id);
    s.run("UPDATE intent_proposals SET status = 'review', pending = NULL WHERE id = ?", raw.id);
  });
  return null;
}

/** The last step of an adoption: the proposal is marked adopted, and what waits on the same criteria is closed. */
function finish(root, cfg, id, key, diff, recipients, result, how) {
  const s = db(root);
  const changed = diff.map((d) => d.ac);
  s.tx(() => {
    s.run("UPDATE intent_proposals SET status = 'adopted', changes = ?, decided_by = ?, decided_via = ?, decided_at = ?, decision_note = ?, result = ?, pending = NULL WHERE id = ?", JSON.stringify(diff), how.by, how.source, how.at, how.note, JSON.stringify(result), id);
    // Open proposals that wanted another wording for the same criterion are out of date now.
    for (const other of s.all("SELECT id, changes, recipients FROM intent_proposals WHERE ticket = ? AND status = 'review'", key)) {
      const touches = parse(other.changes, []).some((o) => o.op !== 'add' && changed.includes(o.ac)) || (recipients && parse(other.recipients, null)?.of === recipients.of);
      if (touches) s.run("UPDATE intent_proposals SET status = 'superseded' WHERE id = ?", other.id);
    }
  });
  if (!how.scope_written) appendLine(ticketFile(root, key, 'updates.md'), scopeText(id, result));
  renderRequirement(root, key);
}

/**
 * The owner adopts a proposal. Reached only through the human door.
 * @param {{by?: string, source?: string, final?: boolean, note?: string}} how final: the owner says a tentative note has become a decision
 * @returns {object} what changed: effect (REPLAN or RECORDED), the stages that start again, the checks withdrawn and kept, what to plan again
 */
export function adopt(root, cfg, id, { by = 'human', source = 'terminal', final = false, note = '' } = {}) {
  let raw = open(root, id);
  if (raw.status === 'adopting') {
    const done = recover(root, cfg, raw);
    if (done) return done;
    raw = open(root, id);
  }
  const p = row(raw);
  if (p.status === 'stale') fail(`${id} is older than the approval in force (${p.why || 'see orgtomo intent show'}). It cannot be adopted. If it should win after all, that is a new decision: propose it again with today's date.`, 'STALE_NOTE');
  if (p.status === 'data-only') fail(`${id} asks for an action. A note cannot approve, grant, skip or run anything, and adopting it would not either. Do the action yourself if you want it done.`, 'DATA_ONLY');
  if (p.status === 'superseded') fail(`${id} is out of date: the criteria it would change were changed by another decision after it was proposed. Propose the change again against what is in force.`, 'STALE_BASE');
  if (p.status !== 'review') fail(`${id} is not waiting (${statusLabel(p.status)}).`, 'NOT_OPEN');
  const key = p.ticket;
  const t = T.loadTicket(root, key);
  if (t.status === 'done') fail(`Ticket ${key} is done. A changed requirement after the end is a new ticket.`, 'TICKET_DONE');
  if (p.flags.includes('tentative') && !final) fail(`${id} comes from a tentative note. Tentative is not a decision. If it has been decided since, say so with the word "${FINAL_WORD}": /orgtomo:do intent-adopt ${id} ${FINAL_WORD} <note>`, 'TENTATIVE');
  const s = db(root);
  const cur = currentCriteria(root, key);
  const superseded = (what) => { s.tx(() => s.run("UPDATE intent_proposals SET status = 'superseded' WHERE id = ?", id)); renderRequirement(root, key); fail(`${what} changed after ${id} was proposed, by another decision. ${id} is out of date and was closed. Propose the change again against what is in force.`, 'STALE_BASE'); };
  for (const d of p.diff.filter((x) => x.op !== 'add')) { const now = cur.criteria.find((x) => x.id === d.ac); if (!now || now.text !== d.before) superseded(d.ac); }
  if (p.recipients) { const now = cur.recipients.find((x) => x.of === p.recipients.of); if (now && !sameSet(now.recipients, p.recipients.before)) superseded(`Who receives "${p.recipients.of}"`); }

  // The wording after the decision. A new criterion gets its id now: another decision may have used, or used and removed, the one it was shown with.
  const used = usedIds(root, key, cur);
  const diff = p.diff.map((d) => (d.op === 'add' && used.has(d.ac) ? { ...d, ac: nextId(used) } : (used.add(d.ac), d)));
  const after = new Map(cur.criteria.map((c) => [c.id, c.text]));
  for (const d of diff) { if (d.op === 'remove') after.delete(d.ac); else after.set(d.ac, d.after); }
  if (!after.size) fail(`Adopting ${id} would leave ${key} without any acceptance criterion.`, 'LAST_CRITERION');
  const changed = diff.map((d) => d.ac);
  const named = uniq([...changed, ...(p.recipients?.acs || [])]);
  // A change of recipients that names no criterion has an unknown reach: every check of the ticket is withdrawn.
  const acceptance = p.recipients && !p.recipients.acs.length ? [] : named;
  const plan = readJson(ticketFile(root, key, '03-plan.json'), null);
  const tests = Array.isArray(plan?.tests) ? plan.tests : [];
  const hit = (test) => !acceptance.length || (test.covers || []).some((c) => named.includes(c));
  const stages = T.stagesOf(root).map((x) => x.id);
  const reaches = stages.indexOf(t.stage) >= stages.indexOf('plan');
  const rev = (t.requirement_rev || 1) + 1;
  const at = nowIso();
  const where = criteriaFile(root, key);
  let before = null;
  let doc = null;
  if (exists(where.file)) {
    before = readText(where.file);
    try { doc = JSON.parse(before); } catch (e) { fail(`${path.basename(where.file)} of ${key} is not valid JSON (${e.message}). Repair it first; nothing was changed.`, 'BAD_JSON'); }
  }
  const text = reasonOf(id, p, note);
  // What can be said before the ticket runner is called. The rest (stages reset, checks withdrawn) is its answer.
  const planned = {
    effect: reaches ? 'REPLAN' : 'RECORDED', criteria: diff, ...(p.recipients ? { recipients: { of: p.recipients.of, before: p.recipients.before, after: p.recipients.after } } : {}),
    // Without a plan there is nothing to compare with: the lists stay empty instead of naming every criterion.
    plan_again: { tests: tests.filter(hit).map((x) => x.id), criteria_without_a_test: plan ? [...after.keys()].filter((ac) => (changed.includes(ac) || !acceptance.length) && !tests.some((x) => (x.covers || []).includes(ac))) : [] },
    unchanged: { tests: tests.filter((x) => !hit(x)).map((x) => x.id), criteria: acceptance.length ? [...after.keys()].filter((ac) => !named.includes(ac)) : [] },
  };
  const how = { by, source, at, note: redactInside(String(note).trim(), cfg.safety).slice(0, 500) };

  // 1. Written down first: the decision in the record of criteria, and everything needed to finish or to undo.
  s.tx(() => {
    for (const d of diff) s.run('INSERT INTO intent_criteria (ticket, ac, rev, text, removed, effective_at, approved_at, approved_by, proposal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', key, d.ac, rev, d.after, d.op === 'remove' ? 1 : 0, effective(p.note.decided_at, at), at, by, id);
    if (p.recipients) s.run('INSERT INTO intent_recipients (ticket, what, rev, recipients, effective_at, approved_at, proposal) VALUES (?, ?, ?, ?, ?, ?, ?)', key, p.recipients.of, rev, JSON.stringify(p.recipients.after), effective(p.note.decided_at, at), at, id);
    s.run("UPDATE intent_proposals SET status = 'adopting', changes = ?, pending = ? WHERE id = ?", JSON.stringify(diff), JSON.stringify({ rev, file: path.relative(root, where.file), before, result: planned, ...how }), id);
  });
  const undo = () => {
    if (before !== null) writeText(where.file, before);
    s.tx(() => {
      s.run('DELETE FROM intent_criteria WHERE ticket = ? AND proposal = ?', key, id);
      s.run('DELETE FROM intent_recipients WHERE ticket = ? AND proposal = ?', key, id);
      s.run("UPDATE intent_proposals SET status = 'review', changes = ?, pending = NULL WHERE id = ?", JSON.stringify(p.diff), id);
    });
  };
  // 2. The new wording goes where the gates read it.
  if (doc && Array.isArray(doc.acceptance_criteria)) {
    const mark = (c) => (where.understood ? { ...c, source: 'meeting' } : c);
    const kept = doc.acceptance_criteria.filter((c) => after.has(c.id)).map((c) => (changed.includes(c.id) ? mark({ ...c, text: after.get(c.id) }) : c));
    const added = diff.filter((d) => d.op === 'add').map((d) => mark({ id: d.ac, text: d.after }));
    writeJson(where.file, { ...doc, acceptance_criteria: [...kept, ...added] });
  }
  if (fault('intent:after-file')) throw new Error('simulated stop after the criteria file was written');
  // 3. The ticket runner withdraws the checks of the changed criteria and resets the stages.
  let res;
  // The new wording is handed over with the change, so the runner records it as a new revision of the requirement and the work
  // restarts at the plan. (Before the ticket was understood there is no understanding to revise: the Analyst reads the ticket file.)
  const changes = where.understood ? { set: diff.filter((d) => d.op !== 'remove').map((d) => ({ id: d.ac, text: d.after, source: 'meeting' })), remove: diff.filter((d) => d.op === 'remove').map((d) => d.ac) } : null;
  try { res = T.requirementChanged(root, cfg, key, { acceptance, changes, reason: text, by, source, complete: Boolean(where.understood) }); } catch (e) { undo(); throw e; }
  if (fault('intent:after-change')) throw new Error('simulated stop after the ticket was changed');
  // 4. Done: the proposal is adopted.
  const result = { adopted: id, ticket: key, ...planned, effect: res.stages_reset.includes('plan') ? 'REPLAN' : 'RECORDED', requirement_rev: res.requirement_rev, stage: res.stage, stages_reset: res.stages_reset, checks_withdrawn: res.checks_withdrawn, checks_kept: listClaims(root, key, { current: true }).map((c) => c.id), next: res.next };
  if (!where.understood && doc) appendLine(ticketFile(root, key, '00-ticket.md'), `\n## Changed by decision ${id} (${at.slice(0, 10)})\n\nA person adopted a change of what this ticket asks for. The criteria above are as they came from the tracker; these are in force now:\n\n${[...after.entries()].map(([ac, txt]) => `- **${ac}** ${txt}`).join('\n')}\n`);
  finish(root, cfg, id, key, diff, p.recipients, result, how);
  return result;
}
/** The time a decision counts from: when it was taken, if the note says so; never later than its adoption. */
const effective = (decidedAt, adoptedAt) => (decidedAt && !Number.isNaN(Date.parse(decidedAt)) && (DAY.test(decidedAt) ? decidedAt <= adoptedAt.slice(0, 10) : new Date(decidedAt).toISOString() <= adoptedAt) ? (DAY.test(decidedAt) ? decidedAt : new Date(decidedAt).toISOString()) : adoptedAt);

/** What the Planner reads after an adoption: exactly what changed, and what does not have to be touched. */
function scopeText(id, r) {
  const lines = [`\n### What decision ${id} changed (requirement revision ${r.requirement_rev})\n`];
  for (const d of r.criteria || []) lines.push(`- **${d.ac}** (${d.op})\n  - before: ${d.before ?? '(did not exist)'}\n  - after: ${d.after ?? '(removed)'}`);
  if (r.recipients) lines.push(`- Who receives ${r.recipients.of} changed\n  - before: ${r.recipients.before.join(', ') || '(nobody)'}\n  - after: ${r.recipients.after.join(', ') || '(nobody)'}\n  - The plan must name every send step and who it reaches again. Test data must not reach a real person.`);
  if (r.effect === 'REPLAN') {
    lines.push('', `Plan again: ${r.plan_again.tests.join(', ') || '(no planned test covers what changed)'}${r.plan_again.criteria_without_a_test.length ? `. No planned test yet for: ${r.plan_again.criteria_without_a_test.join(', ')}` : ''}.`);
    lines.push(`Not affected: ${r.unchanged.tests.join(', ') || '(none)'}${r.unchanged.criteria.length ? ` (criteria ${r.unchanged.criteria.join(', ')} keep their wording${(r.checks_kept || []).length ? ` and their checks ${r.checks_kept.join(', ')}` : ''})` : ''}.`);
  } else lines.push('', 'The plan had not started, so there is nothing to plan again. Whoever works the ticket next reads this.');
  return `${lines.join('\n')}\n`;
}

/** The owner drops a proposal. Reached only through the human door. */
export function dismiss(root, cfg, id, { by = 'human', source = 'terminal', note = '' } = {}) {
  const p = open(root, id);
  if (!OPEN.includes(p.status)) fail(`${id} is not waiting (${statusLabel(p.status)}).`, 'NOT_OPEN');
  if (!note.trim()) fail('Say why the proposal is dismissed, so that the next reader knows it was looked at.', 'NO_REASON');
  db(root).tx((s) => s.run("UPDATE intent_proposals SET status = 'dismissed', decided_by = ?, decided_via = ?, decided_at = ?, decision_note = ? WHERE id = ?", by, source, nowIso(), redactInside(note.trim(), cfg.safety).slice(0, 500), id));
  renderRequirement(root, p.ticket);
  return getProposal(root, id);
}

/**
 * The source a proposal was made from is gone (deleted, or its account revoked).
 * Every proposal that was not adopted loses its text, whether it still waited
 * or was already dismissed. An adopted one is a decision of a person: it stays,
 * and says that its source is gone.
 */
export function withdrawBySource(root, id, { reason = 'its source was deleted or revoked' } = {}) {
  if (!hasStore(root)) return { withdrawn: false };
  const s = db(root);
  const p = s.get('SELECT * FROM intent_proposals WHERE id = ?', String(id));
  if (!p) return { withdrawn: false };
  const kept = ['adopted', 'adopting'].includes(p.status);
  if (!kept) {
    const n = parse(p.note, {});
    s.tx(() => s.run("UPDATE intent_proposals SET status = ?, changes = '[]', recipients = NULL, asks = '[]', reason = '', decision_note = NULL, why = ?, note = ?, flags = ? WHERE id = ?",
      OPEN.includes(p.status) ? 'withdrawn' : p.status, String(reason).slice(0, 200), JSON.stringify({ meeting_id: n.meeting_id, decided_at: n.decided_at, status: n.status }), JSON.stringify(['source-gone']), id));
  } else s.tx(() => s.run('UPDATE intent_proposals SET flags = ? WHERE id = ?', JSON.stringify(uniq([...parse(p.flags, []), 'source-gone']).sort()), id));
  renderRequirement(root, p.ticket);
  return { withdrawn: !kept, status: getProposal(root, id).status };
}

// ------------------------------------------------------------------ the page a person reads

const cell = (v) => String(v ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');

/** Write tickets/<KEY>/requirement.md: the criteria in force, the proposals, and what was decided. */
export function renderRequirement(root, key) {
  const cur = currentCriteria(root, key);
  const all = listProposals(root, { ticket: key });
  const one = (p) => [
    `### ${p.id} · ${statusLabel(p.status)}`,
    '',
    `From the note "${cell(p.note.title || p.note.meeting_id)}" of ${String(p.note.decided_at || '').slice(0, 16)} (${p.note.status || 'status not given'}${p.note.said_by ? `, said by ${cell(p.note.said_by)}` : ''}). Link to the ticket: ${p.basis}.`,
    p.reason ? `Reason given: ${cell(p.reason)}` : '',
    p.flags.length ? `Marks: ${p.flags.join(', ')}` : '',
    p.why ? `${cell(p.why)}` : '',
    p.diff.length ? `\n| Criterion | Change | Before | After |\n|---|---|---|---|\n${p.diff.map((d) => `| ${d.ac} | ${d.op} | ${cell(d.before ?? '')} | ${cell(d.after ?? '')} |`).join('\n')}` : '',
    p.recipients ? `\nWho receives ${cell(p.recipients.of)}: before ${cell(p.recipients.before.join(', ') || 'nobody')}; after ${cell(p.recipients.after.join(', ') || 'nobody')}.${p.recipients.note ? ` ${p.recipients.note}` : ''}` : '',
    p.asks.length ? `\nThe note also asks for: ${p.asks.map((a) => cell(a).replace(/[.\s]+$/, '')).join(' / ')}. This is kept as information. A note gives no approval, no tool and no permission.` : '',
    p.status === 'review' ? `\nAdopt: \`/orgtomo:do intent-adopt ${p.id}${p.flags.includes('tentative') ? ` ${FINAL_WORD}` : ''} <note>\` · Dismiss: \`/orgtomo:do intent-dismiss ${p.id} <reason>\`` : '',
    p.decided_at ? `\nDecided ${p.decided_at.slice(0, 16)} by ${p.decided_by} (${p.decided_via})${p.decision_note ? `: ${stop(cell(p.decision_note))}` : '.'}` : '',
  ].filter(Boolean).join('\n');
  writeText(ticketFile(root, key, 'requirement.md'), `${formatFrontmatter({ type: 'requirement', ticket: key, revision: cur.requirement_rev, waiting: all.filter((p) => p.status === 'review').length, updated: nowIso() })}# ${key}: what is asked for\n\nThe acceptance criteria in force, and what notes and meetings proposed to change. Only a person adopts a change.\n\n## Acceptance criteria in force (revision ${cur.requirement_rev})\n\n| Id | Text | From | Since revision |\n|---|---|---|---|\n${cur.criteria.map((c) => `| ${c.id} | ${cell(c.text)} | ${c.origin === 'adopted' ? 'an adopted decision' : 'the ticket'} | ${c.revision} |`).join('\n')}\n${cur.recipients.length ? `\n## Who receives what\n\n${cur.recipients.map((r) => `- ${cell(r.of)}: ${cell(r.recipients.join(', '))} (since revision ${r.revision})`).join('\n')}\n` : ''}${cur.drift.length ? `\nThe file the gates read words these differently from the adopted decision: ${cur.drift.join(', ')}. The adopted wording is the one in force.\n` : ''}\n## Proposed changes\n\n${all.map(one).join('\n\n') || '_None._'}\n`);
}
