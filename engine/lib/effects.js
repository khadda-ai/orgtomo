// Effects: things done to an org (or to anything else outside the engine) that
// cannot be taken back by forgetting them.
//
// Before such an action the engine writes down what it is about to do. After
// it, it writes down how it ended. If the process dies in between, or the
// answer never arrives, the record says "intended" or "uncertain": then nobody
// knows whether the org was changed. The rule for that case is always the same:
// look at the org first (reconcile), and only repeat the action when the look
// showed that it did not happen. A lost answer is never a reason to click,
// deploy or insert a second time. A look is a receipt of a read of that org,
// made after the action: a note, a picture, a failed read or a read of another
// org is not one.
//
//   intended     written down, not yet known to have happened
//   committed    it happened (seen in the answer, or found by a later look)
//   failed       it did not happen, and the answer said so
//   uncertain    the answer was lost or unclear
//   absent       a later look showed it did not happen; it may be tried again
//
// The engine does not claim "exactly once" across a network. It claims: never
// twice without looking.
import { defineSchema, openStore, hasStore, newId } from './store.js';
import { verifyReceipt } from './receipts.js';
import { STATE_KINDS } from './claims.js';
import { nowIso, fail } from './util.js';

defineSchema('effects', 1, `
CREATE TABLE IF NOT EXISTS effects (
  id TEXT PRIMARY KEY, effect_key TEXT NOT NULL UNIQUE, ticket TEXT, kind TEXT NOT NULL, target TEXT NOT NULL,
  state TEXT NOT NULL, idempotent INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 1,
  intent TEXT NOT NULL DEFAULT '{}', result TEXT, evidence TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS effects_state ON effects (state);
`);

export const EFFECT_STATES = ['intended', 'committed', 'failed', 'uncertain', 'absent'];
const OPEN = ['intended', 'uncertain'];
const db = (root) => openStore(root).use('effects');
const row = (r) => (r ? { ...r, key: r.effect_key, idempotent: r.idempotent === 1, attempts: Number(r.attempts), intent: JSON.parse(r.intent), result: r.result === null ? null : JSON.parse(r.result) } : null);

export const getEffect = (root, id) => row(db(root).get('SELECT * FROM effects WHERE id = ? OR effect_key = ?', id, id));
export const listEffects = (root, { ticket, open = false } = {}) => (hasStore(root)
  ? db(root).all(`SELECT * FROM effects WHERE 1 = 1 ${ticket ? 'AND ticket = ?' : ''} ${open ? "AND state IN ('intended', 'uncertain')" : ''} ORDER BY created_at, id`, ...(ticket ? [ticket] : [])).map(row)
  : []);

/**
 * Write down an action before it is taken.
 * @param {{key: string, kind: string, target: string, ticket?: string, intent?: object, idempotent?: boolean}} e
 *   key: names this one action (for example "deploy:ABC-1:<digest of the files>"). The same key is the same action.
 * @returns {{effect: object, proceed: boolean, why?: string}} proceed false: do not act; see why
 */
export function intend(root, e) {
  if (!String(e.key || '').trim() || !e.kind || !e.target) fail('An effect needs a key, a kind and a target.', 'INTERNAL');
  const s = db(root);
  return s.tx(() => {
    const have = row(s.get('SELECT * FROM effects WHERE effect_key = ?', e.key));
    const at = nowIso();
    if (!have) {
      const id = newId('fx', 6);
      s.run("INSERT INTO effects (id, effect_key, ticket, kind, target, state, idempotent, intent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'intended', ?, ?, ?, ?)", id, e.key, e.ticket || null, e.kind, e.target, e.idempotent ? 1 : 0, JSON.stringify(e.intent || {}), at, at);
      return { effect: getEffect(root, id), proceed: true };
    }
    if (have.state === 'committed') return { effect: have, proceed: false, why: 'This action already happened. Use its recorded result.' };
    if (have.state === 'absent' || have.state === 'failed' || (have.state === 'uncertain' && have.idempotent)) {
      s.run("UPDATE effects SET state = 'intended', attempts = attempts + 1, updated_at = ? WHERE id = ?", at, have.id);
      return { effect: getEffect(root, have.id), proceed: true };
    }
    return { effect: have, proceed: false, why: `This action was started before and nobody knows how it ended (${have.state}). Look at the target first and record what you find: orgtomo effects reconcile ${have.id} --observed committed|absent --evidence <E###>` };
  });
}

/** Add facts to the record of an action while it runs (for example the id of the job the org gave back). */
export function noteEffect(root, id, patch) {
  const s = db(root);
  return s.tx(() => {
    const e = getEffect(root, id) || fail(`No effect ${id}.`, 'NO_EFFECT');
    s.run('UPDATE effects SET intent = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...e.intent, ...patch }), nowIso(), e.id);
    return getEffect(root, e.id);
  });
}

/** Write down how an action ended. */
export function settle(root, id, state, { result = null, evidence = null } = {}) {
  if (!['committed', 'failed', 'uncertain'].includes(state)) fail('An action ends as committed, failed or uncertain.', 'INTERNAL');
  const s = db(root);
  return s.tx(() => {
    const e = getEffect(root, id) || fail(`No effect ${id}.`, 'NO_EFFECT');
    if (e.state !== 'intended') fail(`Effect ${e.id} is ${e.state}; only an intended action can be settled.`, 'EFFECT_CLOSED');
    s.run('UPDATE effects SET state = ?, result = ?, evidence = ?, updated_at = ? WHERE id = ?', state, result === null ? null : JSON.stringify(result), evidence, nowIso(), e.id);
    return getEffect(root, e.id);
  });
}

/**
 * Receipt kinds that read the target and so can show whether an action happened: a record read, a query, a journey
 * with its read-back, the version of a flow, the status of a deploy job, a retrieve, a describe, a comparison with
 * the build. A test run and a run on this machine do not look at what is saved, and a deploy is an action itself.
 */
export const LOOK_KINDS = STATE_KINDS.filter((k) => !['apex-test', 'jest', 'deploy'].includes(k));
const notALook = (e, id, kind) => `${id} is "${kind}" evidence. That is not a look at "${e.target}". Read the record, run a query or ask for the status of the job there, and name that receipt`;

/**
 * What every reconcile needs, whoever asks for it (the engine after its own look, or a person or an agent who names a
 * receipt): the receipt is in the ledger of the action's ticket and is still the one recorded, it observes state, it
 * comes from the org the action was sent to, and it is not older than the action.
 * @returns {{why: string} | {receipt: object}}
 */
function lookFloor(root, e, id) {
  if (!e.ticket) return { why: `Effect ${e.id} belongs to no ticket, so there is no ledger in which ${id} could be looked up. An action is not settled on the word of a number. A person looks at "${e.target}" and decides what happens with this action` };
  const v = verifyReceipt(root, e.ticket, id);
  if (!v.ok) return { why: `${id} cannot show what happened: ${v.reason}` };
  const r = v.receipt;
  if (!STATE_KINDS.includes(r.kind)) return { why: notALook(e, id, r.kind) };
  if (r.org !== e.target) return { why: `${id} is from "${r.org || 'no org'}", the action was on "${e.target}". Look at "${e.target}"` };
  if (r.at < e.created_at) return { why: `${id} is older than the action. Look at the target again, now` };
  return { receipt: r };
}

/**
 * Can this receipt say how an action of unknown end ended? This is the rule for a receipt that somebody names
 * (orgtomo effects reconcile). On top of the floor above: it is a read of the target, the read succeeded, it was not
 * made by the builder, and it was made after the action was last started or marked as unknown. A look from before a
 * second attempt says nothing about that attempt.
 * @param {string} root
 * @param {object} effect as getEffect() returns it
 * @param {string} id receipt id (E###)
 * @returns {{ok: true} | {ok: false, why: string}}
 */
export function lookStanding(root, effect, id) {
  const floor = lookFloor(root, effect, id);
  if (floor.why) return { ok: false, why: floor.why };
  const r = floor.receipt;
  if (!LOOK_KINDS.includes(r.kind)) return { ok: false, why: notALook(effect, id, r.kind) };
  if (!r.ok) return { ok: false, why: `${id} records a read that did not succeed, so it saw nothing. Look at "${effect.target}" again` };
  if (r.actor === 'builder') return { ok: false, why: `${id} was produced by the builder. Whoever started the action does not decide how it ended: the Lead, the Tester or a human looks at the target` };
  if (r.at <= effect.updated_at) return { ok: false, why: `${id} is older than the action (it was last started or marked on ${effect.updated_at}). Look at the target again, now` };
  return { ok: true };
}

/**
 * Record what a look at the target showed for an action whose end was not known.
 * observed "committed": it did happen. "absent": it did not; it may be tried again.
 * A look needs evidence: the receipt of the read that showed it. The receipt is checked here (see lookFloor); a
 * receipt that somebody names from outside is checked with lookStanding() first.
 */
export function reconcile(root, id, { observed, evidence, result = null }) {
  if (!['committed', 'absent'].includes(observed)) fail('--observed must be committed or absent.', 'BAD_RECONCILE');
  if (!/^E[0-9]{3,}$/.test(String(evidence || ''))) fail('Say which receipt shows it (--evidence E###). A reconcile without a look is a guess.', 'BAD_RECONCILE');
  const s = db(root);
  return s.tx(() => {
    const e = getEffect(root, id) || fail(`No effect ${id}.`, 'NO_EFFECT');
    if (!OPEN.includes(e.state)) fail(`Effect ${e.id} is ${e.state}; there is nothing to reconcile.`, 'EFFECT_CLOSED');
    const floor = lookFloor(root, e, evidence);
    if (floor.why) fail(`${floor.why}.`, 'BAD_RECONCILE');
    s.run('UPDATE effects SET state = ?, result = COALESCE(?, result), evidence = ?, updated_at = ? WHERE id = ?', observed, result === null ? null : JSON.stringify(result), evidence, nowIso(), e.id);
    return getEffect(root, e.id);
  });
}

/** After a restart: an action that is still "intended" was cut off. Nobody saw it end, so it is uncertain. */
export function markInterrupted(root, { ticket } = {}) {
  if (!hasStore(root)) return { uncertain: [] };
  const s = db(root);
  return s.tx(() => {
    const cut = listEffects(root, { ticket }).filter((e) => e.state === 'intended');
    for (const e of cut) s.run("UPDATE effects SET state = 'uncertain', updated_at = ? WHERE id = ?", nowIso(), e.id);
    return { uncertain: cut.map((e) => e.id) };
  });
}
