// Decisions: what a human decided, about exactly what.
//
// An approval is not "yes to the ticket". It is yes to one stage output with
// one digest, at one revision of the requirement, by one person, at one time.
// The engine records that, and checks it again where it matters:
//   - the output that is approved must still be the one that passed its gates
//   - a browser tab or a prompt that shows an older output cannot approve a newer one
//   - an approval by a person who is no longer an approver stops the release
//   - an approval for an older requirement or an older plan does not carry over
//
// Who is "the human": the user of this machine (the operating-system account,
// or ORGTOMO_USER when a team front end sets it). That is local identity, not
// proof of who typed. pipeline.yaml may list who may approve (approvers).
import os from 'node:os';
import fs from 'node:fs';
import { defineSchema, openStore, hasStore } from './store.js';
import { nowIso, sha256, exists } from './util.js';

defineSchema('decisions', 1, `
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY, ticket TEXT NOT NULL, verb TEXT NOT NULL, stage TEXT, target TEXT, digest TEXT, intent_rev INTEGER, intent_digest TEXT,
  ticket_rev INTEGER, actor TEXT NOT NULL, source TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'valid', ended_at TEXT, ended_reason TEXT
);
CREATE INDEX IF NOT EXISTS decisions_ticket ON decisions (ticket, stage, status);
`);

const db = (root) => openStore(root).use('decisions');

/** The person at this machine, as far as the machine knows. */
export function observedActor() {
  if (process.env.ORGTOMO_USER) return String(process.env.ORGTOMO_USER);
  try { return os.userInfo().username || 'unknown'; } catch { return 'unknown'; }
}

/** The digest of a file as it is now, or null when it is not there. */
export const fileDigest = (file) => (exists(file) ? sha256(fs.readFileSync(file)).slice(0, 24) : null);

/**
 * Where a human action may come from: the human's own terminal, the local UI, or a command the human typed into the
 * host (the host reports that as a prompt event). A sentence in a chat, a message from a connector, a webhook or an
 * agent is none of these.
 */
export const trustedHumanSource = (source) => /^(terminal|ui|[a-z][a-z0-9-]*:UserPrompt(Submit|Expansion))$/.test(String(source || ''));

/** May this person approve this stage? Without a list everyone at this machine may. */
export function mayApprove(cfg, stage, actor = observedActor()) {
  const a = cfg.pipeline?.approvers;
  if (!a) return true; // no list: everyone at this machine
  if (Array.isArray(a)) return a.includes(actor);
  if (!a[stage] && !a.all) return true; // the list says nothing about this stage
  return [...(a[stage] || []), ...(a.all || [])].includes(actor);
}

/** Record a decision. Returns it with its id. */
export function recordDecision(root, d) {
  const s = db(root);
  return s.tx(() => {
    const id = `D-${String(s.nextCounter('decision')).padStart(4, '0')}`;
    s.run('INSERT INTO decisions (id, ticket, verb, stage, target, digest, intent_rev, intent_digest, ticket_rev, actor, source, note, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, d.ticket, d.verb, d.stage || null, d.target || null, d.digest || null, d.intent_rev ?? null, d.intent_digest || null, d.ticket_rev ?? null, d.actor || observedActor(), d.source || 'terminal', String(d.note || '').slice(0, 1000), nowIso());
    return s.get('SELECT * FROM decisions WHERE id = ?', id);
  });
}

export const listDecisions = (root, key, { stage, verb, valid } = {}) => (hasStore(root)
  ? db(root).all(`SELECT * FROM decisions WHERE ticket = ? ${stage ? 'AND stage = ?' : ''} ${verb ? 'AND verb = ?' : ''} ${valid ? "AND status = 'valid'" : ''} ORDER BY at, id`, ...[key, stage, verb].filter(Boolean))
  : []);

/** End the validity of earlier decisions (the requirement changed, the work went back, a newer output replaced the approved one). They stay on record. */
export function endDecisions(root, key, { stages, reason }) {
  if (!hasStore(root)) return 0;
  const s = db(root);
  return s.tx(() => {
    let n = 0;
    for (const st of stages) n += Number(s.run("UPDATE decisions SET status = 'ended', ended_at = ?, ended_reason = ? WHERE ticket = ? AND stage = ? AND status = 'valid' AND verb = 'approve'", nowIso(), String(reason).slice(0, 300), key, st).changes);
    return n;
  });
}

/**
 * Is the approval of a stage still good for this output?
 * @returns {{ok: boolean, why?: string, decision?: object}}
 */
export function approvalStanding(root, cfg, key, stage, { digest, intentDigest } = {}) {
  const d = listDecisions(root, key, { stage, verb: 'approve', valid: true }).at(-1);
  if (!d) return { ok: false, why: `no valid approval of "${stage}" is on record` };
  if (digest && d.digest && d.digest !== digest) return { ok: false, why: `"${stage}" was approved as ${d.digest.slice(0, 8)}, and its output is now ${digest.slice(0, 8)}: it changed after the approval`, decision: d };
  if (intentDigest && d.intent_digest && d.intent_digest !== intentDigest) return { ok: false, why: `"${stage}" was approved for an earlier text of the requirement`, decision: d };
  if (!mayApprove(cfg, stage, d.actor)) return { ok: false, why: `"${stage}" was approved by ${d.actor}, who is not an approver (any more)`, decision: d };
  return { ok: true, decision: d };
}
