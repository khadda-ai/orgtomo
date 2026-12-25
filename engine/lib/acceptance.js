// The requirement of a ticket, as revisions that do not change once recorded.
//
// When the Analyst's understanding passes its gates, the engine records what
// was agreed: the acceptance criteria, the examples, what is out of scope and
// which effects are allowed. Each revision has a digest. Approvals, plans and
// checks are tied to a revision, so "approved" always means "approved this
// exact text". When the owner adopts a changed requirement, a new revision is
// recorded and what rested on the old one no longer counts.
import { defineSchema, openStore, hasStore } from './store.js';
import { nowIso, sha256 } from './util.js';

defineSchema('acceptance', 1, `
CREATE TABLE IF NOT EXISTS intents (
  ticket TEXT NOT NULL, rev INTEGER NOT NULL, digest TEXT NOT NULL, acceptance TEXT NOT NULL, examples TEXT NOT NULL DEFAULT '[]',
  non_goals TEXT NOT NULL DEFAULT '[]', allowed_effects TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL, recorded_at TEXT NOT NULL,
  PRIMARY KEY (ticket, rev)
);
`);

const db = (root) => openStore(root).use('acceptance');
const row = (r) => (r ? { ticket: r.ticket, rev: Number(r.rev), digest: r.digest, acceptance: JSON.parse(r.acceptance), examples: JSON.parse(r.examples), non_goals: JSON.parse(r.non_goals), allowed_effects: JSON.parse(r.allowed_effects), source: r.source, recorded_at: r.recorded_at } : null);

/** The digest of a requirement: the criteria, the exclusions and the allowed effects, in a fixed order. */
export function intentDigest({ acceptance = [], non_goals = [], allowed_effects = [] }) {
  const norm = (x) => String(x).trim().replace(/\s+/g, ' ');
  return sha256(JSON.stringify({ acceptance: acceptance.map((a) => [a.id, norm(a.text)]).sort(), non_goals: non_goals.map(norm).sort(), allowed_effects: allowed_effects.map(norm).sort() })).slice(0, 24);
}

/**
 * Record the requirement as understood. The same content is recorded once: a
 * second call with unchanged content returns the revision that is there.
 * @param {{acceptance_criteria: {id: string, text: string}[], examples?: object[], non_goals?: string[], allowed_effects?: string[]}} u the understanding contract
 */
export function recordIntent(root, key, u, { source = 'understanding' } = {}) {
  const s = db(root);
  const intent = { acceptance: (u.acceptance_criteria || []).map(({ id, text, source: from }) => ({ id, text, source: from })), examples: u.examples || [], non_goals: u.non_goals || [], allowed_effects: u.allowed_effects || [] };
  const digest = intentDigest(intent);
  return s.tx(() => {
    const last = row(s.get('SELECT * FROM intents WHERE ticket = ? ORDER BY rev DESC LIMIT 1', key));
    if (last && last.digest === digest) return { ...last, changed: false };
    const rev = (last?.rev || 0) + 1;
    s.run('INSERT INTO intents (ticket, rev, digest, acceptance, examples, non_goals, allowed_effects, source, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', key, rev, digest, JSON.stringify(intent.acceptance), JSON.stringify(intent.examples), JSON.stringify(intent.non_goals), JSON.stringify(intent.allowed_effects), source, nowIso());
    return { ...row(s.get('SELECT * FROM intents WHERE ticket = ? AND rev = ?', key, rev)), changed: Boolean(last), previous: last ? { rev: last.rev, digest: last.digest } : undefined };
  });
}

/** The requirement in force (the newest revision), or null before the understanding passed. */
export const currentIntent = (root, key) => (hasStore(root) ? row(db(root).get('SELECT * FROM intents WHERE ticket = ? ORDER BY rev DESC LIMIT 1', key)) : null);
export const intentHistory = (root, key) => (hasStore(root) ? db(root).all('SELECT * FROM intents WHERE ticket = ? ORDER BY rev', key).map(row) : []);

/** What changed between two revisions of a requirement: criteria added, removed and reworded. */
export function intentDiff(a, b) {
  const A = new Map((a?.acceptance || []).map((x) => [x.id, x.text]));
  const B = new Map((b?.acceptance || []).map((x) => [x.id, x.text]));
  return {
    added: [...B.keys()].filter((id) => !A.has(id)),
    removed: [...A.keys()].filter((id) => !B.has(id)),
    reworded: [...B.keys()].filter((id) => A.has(id) && A.get(id) !== B.get(id)),
    non_goals_changed: JSON.stringify([...(a?.non_goals || [])].sort()) !== JSON.stringify([...(b?.non_goals || [])].sort()),
    effects_changed: JSON.stringify([...(a?.allowed_effects || [])].sort()) !== JSON.stringify([...(b?.allowed_effects || [])].sort()),
  };
}
