// The change inbox of an org: everything that says "what the map holds may no
// longer be true", and everything that was seen happening.
//
// A change event is written down first. In the same commit the facts it touches
// are marked dirty, so that an answer given one moment later already says
// "this may be out of date". For a component a snapshot reads, reading the org
// again (snapshots.js) is the only thing that clears a mark. For something no
// snapshot reads (a persona, a type the configuration does not ask for) a person
// closes the mark, by name (settleChange). An event never changes what the org
// said: a local save marks the local track only, and a change of records says
// nothing about metadata.
//
//   local_save        a file of the local source tree was saved
//   deploy_accepted   a deployment job was accepted; its result is not known yet
//   deploy_ended      a deployment job reached an end state
//   human_confirmed   a person says a change was made (a deploy by hand, an activation)
//   admin_hint        something suggests an admin changed the org (setup history, a message)
//   tracking          source tracking reported a remote change
//   poll              a look at the org found a difference (or failed: then nothing is marked)
//   reconcile         a full comparison found a difference
//   org_refresh       the sandbox was refreshed or replaced
//   access_changed    the grants of a persona changed (a user was revoked, a permission set was removed)
//   record_change     records changed. This is kept as a note; it says nothing about metadata.
import { parseRef } from './metadata.js';
import { org as getOrg } from './config.js';
import { currentBinding } from './binding.js';
import { newId } from './store.js';
import { verifyReceipt } from './receipts.js';
import { snapDb, headRow, snapshotGraphFile, openDirtyMarks } from './snapshot-store.js';
import { loadSqlite } from './sqlite.js';
import { graphFile } from './graph/store.js';
import { S } from './graph/semantics.js';
import { exists, nowIso, fail } from './util.js';

export const CHANGE_KINDS = ['local_save', 'deploy_accepted', 'deploy_ended', 'human_confirmed', 'admin_hint', 'tracking', 'poll', 'reconcile', 'org_refresh', 'access_changed', 'record_change'];
/** Kinds that say something about the org itself (the live track). */
const REMOTE = new Set(['deploy_accepted', 'deploy_ended', 'human_confirmed', 'admin_hint', 'tracking', 'poll', 'reconcile', 'org_refresh', 'access_changed']);
export const OBSERVATION_KINDS = ['executed', 'not_executed', 'assertion_failed', 'assertion_passed', 'access_refused', 'value_observed'];
const MAX_CLOSURE = 200;

const REASON = {
  local_save: () => 'a local file was saved after the map was built',
  deploy_accepted: (e) => `deployment ${e.payload?.job_id || ''} was accepted; its result is not known yet`.replace(/\s+/g, ' '),
  deploy_ended: (e) => `deployment ${e.payload?.job_id || ''} ended as ${e.payload?.status || 'unknown'}; the org was not read again yet`.replace(/\s+/g, ' '),
  human_confirmed: (e) => `a person confirmed a change${e.payload?.note ? `: ${String(e.payload.note).slice(0, 120)}` : ''}`,
  admin_hint: (e) => `an admin may have changed it${e.payload?.note ? `: ${String(e.payload.note).slice(0, 120)}` : ''}`,
  tracking: () => 'source tracking reports a change in the org',
  poll: () => 'a look at the org found a difference',
  reconcile: () => 'a full comparison with the org found a difference',
  org_refresh: () => 'the org was refreshed or replaced',
  access_changed: (e) => `the grants changed${e.payload?.note ? `: ${String(e.payload.note).slice(0, 120)}` : ''}`,
};

/** Components that point at one of the given components, one step away, read from the newest map there is. */
function dependentsOf(root, orgName, refs) {
  const head = snapshotGraphFile(root, orgName, 'head');
  const file = head && exists(head.file) ? head.file : exists(graphFile(root, orgName)) ? graphFile(root, orgName) : null;
  if (!file || !refs.length) return [];
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const out = new Map();
    const q = db.prepare("SELECT src, kind FROM edges WHERE dst = ? AND kind NOT IN ('part_of', 'grants', 'mutes', 'withholds', 'shows') LIMIT 400");
    for (const ref of refs) for (const r of q.all(ref)) { if (!refs.includes(r.src) && !out.has(r.src) && out.size < MAX_CLOSURE) out.set(r.src, { ref: r.src, because: ref, kind: r.kind }); }
    return [...out.values()];
  } finally { db.close(); }
}

/**
 * Write one change event into the inbox and mark what it touches as dirty, in one commit.
 * The same event id written twice is one event.
 * @param {string} root
 * @param {object} cfg
 * @param {string} orgName
 * @param {{id?: string, kind: string, refs?: string[], source?: string, clock?: string, payload?: object, ok?: boolean}} event
 *   refs: components as Type:Name. With none, a remote event marks the whole org ("*").
 *   clock: when it happened (ISO time). Default: now.
 * @returns {{id: string, kind: string, status: string, semantic?: string, dirty: {ref: string, track: string, reason: string}[], duplicate?: boolean}}
 */
export function recordChange(root, cfg, orgName, event) {
  getOrg(cfg, orgName);
  if (!event || !CHANGE_KINDS.includes(event.kind)) fail(`A change event has a kind: ${CHANGE_KINDS.join(', ')}.`, 'BAD_EVENT');
  const refs = [...new Set((event.refs || []).map(String).filter((r) => /^[A-Za-z]+:.+/.test(r)))];
  if ((event.refs || []).length !== refs.length) fail('Name the changed components as Type:Name.', 'BAD_EVENT');
  const s = snapDb(root);
  const id = event.id ? String(event.id) : newId('evt', 6);
  const clock = event.clock || nowIso();
  if (Number.isNaN(new Date(clock).getTime())) fail('The clock of an event is a time (ISO format).', 'BAD_EVENT');
  const ok = event.ok !== false;
  const binding = currentBinding(root, orgName);
  const head = headRow(root, orgName);
  // one step of what depends on the changed components. Read before the commit; written inside it.
  const remote = REMOTE.has(event.kind);
  const closure = remote && ok ? dependentsOf(root, orgName, refs) : [];
  return s.tx(() => {
    const have = s.get('SELECT * FROM change_events WHERE id = ?', id);
    if (have) return { id, kind: have.kind, status: have.status, dirty: [], duplicate: true };
    const seq = s.nextCounter(`change_seq:${orgName}`);
    let status = 'new';
    let note = null;
    let semantic;
    const marks = [];
    const reason = (REASON[event.kind] || (() => event.kind))(event);
    if (event.kind === 'record_change') { status = 'noted'; note = 'A change of records says nothing about metadata. Nothing was marked.'; }
    else if (!ok) { status = 'failed'; note = 'The look at the org did not succeed, so it showed nothing. Nothing was marked and nothing counts as checked.'; }
    else if (remote && head && clock < head.started_at && event.kind !== 'access_changed') {
      // it tells of a time before the current snapshot started reading: the snapshot already holds what came later
      status = 'older_than_head'; semantic = S.KEEP_NEWER;
      note = `This event is from ${clock}. The current snapshot was read from ${head.started_at} on, so it already holds the later state. Nothing was marked.`;
    } else if (event.kind === 'local_save') for (const ref of refs) marks.push({ ref, track: 'local', reason, depth: 0 });
    else {
      for (const ref of refs.length ? refs : ['*']) marks.push({ ref, track: 'live', reason, depth: 0 });
      for (const d of closure) marks.push({ ref: d.ref, track: 'live', reason: `it ${d.kind} ${d.because}, and ${reason}`, depth: 1 });
      if (event.kind === 'deploy_accepted') semantic = S.PENDING;
    }
    s.run('INSERT INTO change_events (id, org_name, binding_id, org_id, kind, source, clock, seq, refs, payload, ok, status, note, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, orgName, binding?.id || null, binding?.org_id || null, event.kind, event.source || null, clock, seq, JSON.stringify(refs), JSON.stringify(event.payload || {}), ok ? 1 : 0, status, note, nowIso());
    for (const m of marks) s.run('INSERT OR IGNORE INTO dirty_marks (org_name, ref, track, reason, event_id, since, depth) VALUES (?, ?, ?, ?, ?, ?, ?)', orgName, m.ref, m.track, m.reason.slice(0, 300), id, clock, m.depth);
    // a deployment that ended closes the "pending" mark of the same job: the new mark says what is known now
    if (event.kind === 'deploy_ended' && event.payload?.job_id) {
      const accepted = s.all("SELECT id FROM change_events WHERE org_name = ? AND kind = 'deploy_accepted' AND payload LIKE ?", orgName, `%"job_id":"${String(event.payload.job_id).replace(/[^A-Za-z0-9]/g, '')}"%`).map((r) => r.id);
      for (const a of accepted) s.run('UPDATE dirty_marks SET cleared_at = ?, cleared_by = ? WHERE org_name = ? AND event_id = ? AND cleared_at IS NULL', nowIso(), `event:${id}`, orgName, a);
    }
    for (const ref of refs.length ? refs : [null]) s.run("INSERT INTO timeline (org_name, track, at, ref, kind, event_id, detail) VALUES (?, 'structural', ?, ?, ?, ?, ?)", orgName, clock, ref, event.kind, id, JSON.stringify({ status, source: event.source || null, ...(event.payload || {}) }));
    return { id, kind: event.kind, status, semantic, note: note || undefined, dirty: marks.map(({ ref, track, reason: r }) => ({ ref, track, reason: r })), binding: binding?.id || null, clock, seq };
  });
}

/**
 * A person says: this was looked at, and it is in order now. That closes an open mark in the cases where reading the
 * org cannot:
 *   - something no snapshot reads: a persona, or a component of a type the snapshot does not cover;
 *   - a component the org was asked for again after the mark, and did not hand out (it is "unknown", "restricted" or
 *     "deleted" in the current snapshot);
 *   - the whole org ("*"), when a snapshot was taken after the mark. What that snapshot could not read is named in
 *     its inventory; the person accepts it.
 * A component that the current snapshot holds as present keeps its mark, whoever asks: for it only reading the org
 * again counts.
 * @param {{refs: string[], by: string, note?: string}} what by: who says so (a person; the engine never calls this on its own)
 * @returns {{settled: string[], kept: {ref: string, reason: string}[]}}
 */
export function settleChange(root, cfg, orgName, { refs = [], by, note } = {}) {
  getOrg(cfg, orgName);
  if (!by || !String(by).trim()) fail('Only a person closes a mark by hand. Say who.', 'NEEDS_HUMAN');
  const names = [...new Set(refs.map(String).filter((r) => r === '*' || /^[A-Za-z]+:.+/.test(r)))];
  if (!names.length || names.length !== refs.length) fail('Name what was checked as Type:Name, or * for the whole org.', 'BAD_EVENT');
  const s = snapDb(root);
  const head = headRow(root, orgName);
  const covered = new Set(Object.keys(head?.coverage || {}));
  return s.tx(() => {
    const settled = [];
    const kept = [];
    const at = nowIso();
    const who = `person:${String(by).slice(0, 80)}`;
    for (const ref of names) {
      const open = s.all("SELECT ref, event_id, since FROM dirty_marks WHERE org_name = ? AND lower(ref) = lower(?) AND track = 'live' AND cleared_at IS NULL", orgName, ref);
      if (!open.length) { kept.push({ ref, reason: 'Nothing is marked on it.' }); continue; }
      const type = ref === '*' ? null : parseRef(ref).type;
      if (ref === '*' || covered.has(type)) {
        // the org has to have been asked again after the mark
        const readSince = head && open.every((m) => m.since <= head.started_at);
        if (!readSince) { kept.push({ ref, reason: `The org was not read again since this was reported. Read it first: orgtomo snapshot refresh ${orgName}` }); continue; }
        const state = ref === '*' ? null : s.get('SELECT state FROM snapshot_components WHERE snapshot_id = ? AND lower(ref) = lower(?)', head.id, ref)?.state;
        if (state === 'present') { kept.push({ ref, reason: `The snapshot holds ${ref} and did not read it again. Only reading the org again clears this mark: orgtomo snapshot refresh ${orgName}` }); continue; }
      }
      s.run("UPDATE dirty_marks SET cleared_at = ?, cleared_by = ? WHERE org_name = ? AND lower(ref) = lower(?) AND track = 'live' AND cleared_at IS NULL", at, who, orgName, ref);
      // what was marked only because it depends on this goes with it, when nothing else of the same event is open
      for (const { event_id: ev } of open) if (!s.get('SELECT 1 AS x FROM dirty_marks WHERE org_name = ? AND event_id = ? AND depth = 0 AND cleared_at IS NULL', orgName, ev)) s.run('UPDATE dirty_marks SET cleared_at = ?, cleared_by = ? WHERE org_name = ? AND event_id = ? AND cleared_at IS NULL', at, who, orgName, ev);
      s.run("INSERT INTO timeline (org_name, track, at, ref, kind, detail) VALUES (?, 'structural', ?, ?, 'checked_by_a_person', ?)", orgName, at, ref === '*' ? null : ref, JSON.stringify({ by: String(by).slice(0, 80), whole_org: ref === '*' || undefined, note: note ? String(note).slice(0, 300) : undefined }));
      settled.push(ref);
    }
    return { settled, kept };
  });
}

/** The inbox, newest first. */
export function listChanges(root, orgName, { limit = 50, status } = {}) {
  const s = snapDb(root);
  return s.all(`SELECT * FROM change_events WHERE org_name = ? ${status ? 'AND status = ?' : ''} ORDER BY seq DESC LIMIT ?`, ...[orgName, status, Math.min(Number(limit) || 50, 500)].filter((x) => x !== undefined))
    .map((r) => ({ id: r.id, kind: r.kind, status: r.status, ok: r.ok === 1, clock: r.clock, seq: Number(r.seq), refs: JSON.parse(r.refs), payload: JSON.parse(r.payload), source: r.source || undefined, binding: r.binding_id || undefined, note: r.note || undefined, applied_by: r.applied_by || undefined }));
}

/** What is marked as possibly out of date right now. */
export const dirtyNow = (root, orgName, refs = null) => openDirtyMarks(root, orgName, refs).map((m) => ({ ref: m.ref, track: m.track, reason: m.reason, since: m.since, event: m.event_id, depth: Number(m.depth) }));

/**
 * Write down something that was seen happening in the org: a component ran, an assertion failed, an access was refused.
 * This is the "observed" track. It is kept apart from what metadata says may happen.
 * @param {{kind: string, ref: string, run?: string, parent_run?: string, at?: string, ticket?: string, receipt?: string, detail?: object}} obs
 *   run: the id that ties the observations of one transaction together; parent_run: the run that started this one (asynchronous work)
 *   receipt (with ticket): the receipt that holds what was seen. It is checked; a receipt that cannot stand is refused.
 * @returns {{id: number, backed: boolean}}
 */
export function recordObservation(root, cfg, orgName, obs) {
  getOrg(cfg, orgName);
  if (!obs || !OBSERVATION_KINDS.includes(obs.kind)) fail(`An observation has a kind: ${OBSERVATION_KINDS.join(', ')}.`, 'BAD_OBSERVATION');
  if (!/^[A-Za-z]+:.+/.test(String(obs.ref || ''))) fail('An observation names the component it is about (Type:Name).', 'BAD_OBSERVATION');
  let backed = false;
  if (obs.receipt) {
    if (!obs.ticket) fail('A receipt belongs to a ticket: name both.', 'BAD_OBSERVATION');
    const v = verifyReceipt(root, obs.ticket, obs.receipt);
    if (!v.ok) fail(`${obs.receipt} cannot stand behind an observation: ${v.reason}.`, 'BAD_RECEIPT');
    if (v.receipt.org && v.receipt.org !== orgName) fail(`${obs.receipt} is from "${v.receipt.org}", not from "${orgName}".`, 'BAD_RECEIPT');
    backed = true;
  }
  const s = snapDb(root);
  const at = obs.at || nowIso();
  const detail = { ...(obs.detail || {}), ...(obs.parent_run ? { parent_run: String(obs.parent_run) } : {}), backed };
  const r = s.tx(() => s.run("INSERT INTO timeline (org_name, track, at, ref, run, kind, ticket, receipt, detail) VALUES (?, 'observed', ?, ?, ?, ?, ?, ?, ?)", orgName, at, String(obs.ref), obs.run ? String(obs.run) : null, obs.kind, obs.ticket || null, obs.receipt || null, JSON.stringify(detail)));
  return { id: Number(r.lastInsertRowid), backed, at };
}

/**
 * Turn a stored test run into observations: one per test method, passed or failed with its message.
 * @param {{ticket: string, receipt: string, run?: string}} from  the receipt of an Apex test run (kind apex-test)
 */
export function observeTestRun(root, cfg, orgName, { ticket, receipt, run }) {
  const v = verifyReceipt(root, ticket, receipt);
  if (!v.ok) fail(`${receipt} cannot stand behind an observation: ${v.reason}.`, 'BAD_RECEIPT');
  if (v.receipt.kind !== 'apex-test') fail(`${receipt} is "${v.receipt.kind}" evidence, not a test run.`, 'BAD_RECEIPT');
  const runId = run || `${ticket}:${receipt}`;
  const out = [];
  for (const m of v.payload?.methods || []) {
    const [cls, method] = String(m.name).split('.');
    out.push(recordObservation(root, cfg, orgName, { kind: m.outcome === 'pass' ? 'assertion_passed' : 'assertion_failed', ref: `ApexClass:${cls}`, run: runId, at: v.receipt.at, ticket, receipt, detail: { method, message: m.message || undefined } }));
  }
  return { run: runId, observations: out.length };
}

const openRow = (r) => ({ at: r.at, kind: r.kind, ref: r.ref || undefined, run: r.run || undefined, snapshot: r.snapshot_id || undefined, event: r.event_id || undefined, ticket: r.ticket || undefined, receipt: r.receipt || undefined, detail: JSON.parse(r.detail || '{}') });

/**
 * What happened to a component, or in a run.
 * Structural events (the org or the files changed: a snapshot, an activation, a deployment, a deletion) and observed
 * events (something was seen running or failing) are two lists. They are never mixed: one says what the org is, the
 * other what it did.
 * @param {string} refOrRun  a component (Type:Name) or a run id
 * @returns {{subject: string, structural: object[], observed: object[]}}
 */
export function timeline(root, orgName, refOrRun, { limit = 200 } = {}) {
  const subject = String(refOrRun || '').trim();
  if (!subject) fail('Name a component (Type:Name) or a run id.', 'NO_REF');
  const s = snapDb(root);
  const isRef = /^[A-Za-z]+:.+/.test(subject) && Boolean(parseRef(subject).type);
  const rows = isRef
    ? s.all('SELECT * FROM timeline WHERE org_name = ? AND ref = ? ORDER BY at, id LIMIT ?', orgName, subject, limit)
    : s.all("SELECT * FROM timeline WHERE org_name = ? AND (run = ? OR detail LIKE ?) ORDER BY at, id LIMIT ?", orgName, subject, `%"parent_run":"${subject.replace(/["%_\\]/g, '')}"%`, limit);
  return {
    subject, kind: isRef ? 'component' : 'run',
    structural: rows.filter((r) => r.track === 'structural').map(openRow),
    observed: rows.filter((r) => r.track === 'observed').map(openRow),
    how_to_read: 'structural: the org or the files changed. observed: something was seen running. An entry in one list is never proof for the other.',
  };
}

/** Observations of one run, and of the asynchronous work it started. */
export function observationsOf(root, orgName, run) {
  const s = snapDb(root);
  const safe = String(run).replace(/["%_\\]/g, '');
  return s.all("SELECT * FROM timeline WHERE org_name = ? AND track = 'observed' AND (run = ? OR detail LIKE ?) ORDER BY at, id LIMIT 2000", orgName, String(run), `%"parent_run":"${safe}"%`).map(openRow);
}
