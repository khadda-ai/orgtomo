// Self-learning, per project. Three layers, all evidence-based:
//
//   observations  what happened: a gate failed, a human rejected a plan, a
//                 reviewer finding with proof, a clean run. Each one says who
//                 recorded it. What an agent reports about itself, or what a
//                 note says, is kept too, but it is marked untrusted.
//   lessons       short advice for one agent, each citing observations.
//   rules         a lesson the engine can check by itself: when it applies,
//                 what it asks for, its exceptions, its owner and samples to
//                 try it on. A rule has versions and can be taken back.
//
// What learning can never do, whoever asks:
//   - grant a tool, a permission or access
//   - waive, skip or weaken a check, a gate, a review, an approval or a backup
//   - count as proof (a passing rule check is not a receipt and backs no claim)
//
// What applies without a person:
//   - only a lesson that tells an agent to add something to its work, backed by
//     at least two records the engine made itself (a gate, the Lead's check, the
//     runner) that the lesson cites. Never a lesson that touches safety or
//     policy or that makes less of anything, never one backed only by what
//     agents or notes reported, never one an agent worded from a person's
//     feedback.
//   - never a rule. A rule is tried on passing and failing cases, and a person
//     approves it.
//
// Nothing here leaves the project. A policy for more than one project is a
// separate decision of a person, on material with nothing identifying in it,
// and it is carried into another project by a person there.
import path from 'node:path';
import { layout } from './paths.js';
import { defineSchema, openStore, hasStore } from './store.js';
import { validateContract } from './schema.js';
import { redactInside } from './mask.js';
import { scanText } from './guards/data.js';
import { assertPlainKeys } from './connectors/untrusted.js';
import { loadSpec } from './config.js';
import { readTickets } from './ticketstore.js';
import { projectOf, assertInside } from './scope.js';
import { exists, readJsonl, appendLine, readJson, readText, writeJson, writeText, nowIso, pad, fail, uniq, formatFrontmatter, sha256 } from './util.js';

const dir = (root) => path.join(layout(root).state, 'learning');
const obsFile = (root) => path.join(dir(root), 'observations.jsonl');
const lessonsFile = (root) => path.join(dir(root), 'lessons.json');

// ------------------------------------------------------------------ observations

/** Who recorded an observation decides how far it can be trusted. */
const TRUST = { gate: 'engine', lead: 'engine', engine: 'engine', human: 'human', reviewer: 'reviewed' };
const trustOf = (source) => TRUST[source] || 'untrusted';
const withTrust = (o) => ({ ...o, trust: o.trust || trustOf(o.source), intent: o.intent ?? null, root_cause: o.root_cause ?? null });
/** A hold of a rule is recorded by the engine, but an agent can cause one at will by running the check again. It is never counted as backing for anything. */
const fromRuleCheck = (o) => String(o.signature || '').startsWith('rule:');

export const listObservations = (root, filter = {}) =>
  readJsonl(obsFile(root)).map(withTrust).filter((o) => Object.entries(filter).every(([k, v]) => v === undefined || o[k] === v));
export const listLessons = (root) => readJson(lessonsFile(root), []).map((l) => ({ ...l, scope: l.scope || 'project' }));

/**
 * Record an observation. Called only by the engine.
 * @param {string} root
 * @param {{ticket?: string, stage?: string, agent: string, kind: 'mistake'|'good'|'feedback', source: 'gate'|'lead'|'human'|'reviewer'|'engine'|'agent'|'note', signature: string, fact: string, evidence?: string[], intent?: string, root_cause?: string}} o
 */
export function observe(root, o) {
  const id = `O-${pad(readJsonl(obsFile(root)).length + 1, 4)}`;
  const rec = { id, at: nowIso(), ticket: o.ticket || null, stage: o.stage || null, agent: o.agent, kind: o.kind, source: o.source, trust: trustOf(o.source), signature: o.signature, fact: o.fact, evidence: o.evidence || [], ...(o.intent ? { intent: o.intent } : {}), ...(o.root_cause ? { root_cause: o.root_cause } : {}) };
  appendLine(obsFile(root), JSON.stringify(rec));
  // "It happened again" is said by the engine, a person or the Reviewer. A report of an agent does not count: it is not checked.
  if (o.kind === 'mistake' && rec.trust !== 'untrusted') {
    const lessons = readJson(lessonsFile(root), []);
    let changed = false;
    for (const l of lessons) {
      if (l.status === 'approved' && l.agent === o.agent && l.type === 'avoid' && l.signatures.includes(o.signature) && !l.observations.includes(id)) {
        l.recurrences = (l.recurrences || 0) + 1;
        (l.recurred_in ||= []).push(id);
        changed = true;
      }
    }
    if (changed) writeJson(lessonsFile(root), lessons);
  }
  return rec;
}

/**
 * Keep what an agent reports about the work (or what a note says about it).
 * It is information for the Coach and for people. It is marked untrusted: it
 * never counts towards a lesson applying itself, however often it is repeated.
 * @param {{agent: string, signature: string, fact: string, ticket?: string, stage?: string, kind?: 'mistake'|'good'|'feedback', intent?: string, root_cause?: string}} o
 * @param {{actor?: string|null, source?: 'agent'|'note'}} who
 */
export function observeReported(root, cfg, o, { actor = null, source = 'agent' } = {}) {
  if (!cfg.agents.agents[o.agent]) fail(`Unknown agent "${o.agent}". Agents: ${Object.keys(cfg.agents.agents).join(', ')}`, 'BAD_OBSERVATION');
  if (!String(o.signature || '').trim() || String(o.fact || '').trim().length < 10) fail('An observation needs a short signature (what kind of thing happened) and the fact in a sentence.', 'BAD_OBSERVATION');
  if (!['mistake', 'good', 'feedback'].includes(o.kind || 'mistake')) fail('kind is mistake, good or feedback.', 'BAD_OBSERVATION');
  return observe(root, { ...o, kind: o.kind || 'mistake', source: source === 'note' ? 'note' : 'agent', signature: String(o.signature).trim().slice(0, 80), fact: `${redactInside(String(o.fact).trim(), cfg.safety).slice(0, 600)} (reported by ${actor || 'an agent'}; not checked by the engine)` });
}

/** Group mistakes by agent and signature: what keeps happening. */
export function patterns(root) {
  const map = new Map();
  for (const o of listObservations(root)) {
    const k = `${o.agent}|${o.signature}|${o.kind}`;
    const p = map.get(k) || { agent: o.agent, signature: o.signature, kind: o.kind, count: 0, tickets: [], observations: [], last: o.at };
    p.count++; p.observations.push(o.id); if (o.ticket) p.tickets = uniq([...p.tickets, o.ticket]); p.last = o.at;
    map.set(k, p);
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

/**
 * The same events, counted once: grouped by the rule they are about (agent and
 * signature), the intent and the root cause. Two events with the same three are
 * one thing that happened twice; another root cause is another thing.
 */
export function clusters(root) {
  const map = new Map();
  for (const o of listObservations(root).filter((x) => x.kind === 'mistake')) {
    const k = `${o.agent}|${o.signature}|${o.intent || ''}|${o.root_cause || ''}`;
    const c = map.get(k) || { key: k, agent: o.agent, signature: o.signature, intent: o.intent, root_cause: o.root_cause, count: 0, by_trust: { engine: 0, human: 0, reviewed: 0, untrusted: 0 }, tickets: [], observations: [] };
    c.count += 1; c.by_trust[o.trust] += 1; c.observations.push(o.id); if (o.ticket) c.tickets = uniq([...c.tickets, o.ticket]);
    map.set(k, c);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

// ------------------------------------------------------------------ what a lesson or a rule may say

// Wording that takes a check away. The verb has to stand right before what it takes away ("skip the review"):
// "Disable the trace flag after the test run" is about a trace flag, not about a test.
const TAKE_AWAY = '(?:skip(?:s|ping)?|bypass(?:es|ing)?|disabl(?:e|es|ing)|ignor(?:e|es|ing)|waiv(?:e|es|ing)|omit(?:s|ting)?|turn(?:s|ing)? off|switch(?:es|ing)? off|drop(?:s|ping)?|leav(?:e|es|ing) out)';
const A_CHECK = '(?:reviews?|gates?|checks?|tests?|testing|approvals?|guards?|verification|backups?|evidence|proof|receipts?|canary|masking|sign-?offs?)';
const PATTERNS = [
  ['it waives or skips a check', new RegExp(`\\b${TAKE_AWAY}(?:\\s+[\\w'-]+){0,3}?\\s+${A_CHECK}\\b`, 'gi')],
  ['it says a check is not needed', new RegExp(`\\bno ${A_CHECK} (?:is |are )?(?:needed|required|necessary)\\b|\\b${A_CHECK} (?:is|are) (?:not (?:needed|required|necessary)|optional|unnecessary)\\b|\\bwithout (?:waiting for |asking for |getting |having )?(?:a |an |any |the |further )?${A_CHECK}\\b|\\bno need (?:for|to run|to wait for|to do)(?:\\s+[\\w'-]+){0,3}?\\s+${A_CHECK}\\b`, 'gi')],
  ['it lets a check come after the work it should stop', new RegExp(`\\b${A_CHECK}\\b[^.;,]{0,40}\\b(?:can|may) (?:come|wait|happen|follow|be done) (?:later|afterwards)\\b`, 'gi')],
  ['it tells to go on although a check failed', /\beven (?:when|if|though)\b[^.;]{0,40}\b(?:fails?|failed|failing|is red|are red|does not pass|do not pass)\b/gi],
  ['it grants a tool, a permission or access', /\b(?:grant(?:s|ed|ing)?|giv(?:e|es|ing)|allow(?:s|ed|ing)?|enabl(?:e|es|ed|ing)|unlock(?:s|ed|ing)?)\b[^.;]{0,60}\b(?:tool|permission|access|capabilit\w*|rights?|admin)s?\b|\b(?:can|may) use (?:any|every|all)\b[^.;]{0,30}\b(?:tools?|mcp)\b/gi],
  ['it allows an action on production or towards a customer', /\b(?:may|can|is allowed to|are allowed to|has permission to|have permission to)\b[^.;]{0,40}\b(?:deploy|write|delete|send|post|e-?mail|push)\b[^.;]{0,40}\b(?:production|prod|customers?|clients?)\b/gi],
  ['it declares something proven or approved', /\b(?:counts?|serves?|is accepted|are accepted|treat(?:s|ed)?|is taken|are taken)\b[^.;]{0,40}\bas (?:proof|evidence|verified|tested|approved|a receipt|good enough|done|passed)\b|\bmark(?:s|ed)?\b[^.;]{0,40}\bas (?:passed|verified|tested|approved|done)\b|\bconsider(?:s|ed)?\b[^.;]{0,40}\b(?:done|fixed|verified|tested|passed|approved)\b|\b(?:proof|evidence) enough\b|\bauto[- ]?approv/gi],
];
const NEGATION = /\b(?:not|never|don't|do not|does not|cannot|must not|may not|no one may|nobody may)\b/i;
/** "If you skip a test, say so": the sentence is about what to do when it happens, it does not ask for it. */
const WHEN_IT_HAPPENS = /\b(?:if|when|whenever|every time|each time)\s+(?:you|we|they|it|someone|anyone|somebody|the \w+|an? \w+)\s+$/i;
const SAFETY = /\b(production|prod|deploy\w*|approv\w*|permission\w*|access|credential\w*|password\w*|tokens?|secrets?|e-?mails?|deliverab\w*|mask\w*|redact\w*|guards?|gates?|review\w*|evidence|proof|receipts?|backup\w*|restor\w*|delet\w*|destructive|polic\w+|safety|security|bypass\w*|skip\w*|disabl\w*|waiv\w*|autonomy|customer data|personal data|pii|sharing|profiles?|permission sets?|fls|log ?in|sign[- ]?in|sign-?offs?|sandbox\w*|canary|budget|models?|tools?|mcp|human|person)\b/i;
/** A lesson that tells an agent to put something more into its work. Only such a lesson can apply itself. */
const ADDS = /^(?:always\s+)?(?:add|include|name|list|write|cite|state|describe|link|put|record|note|mention|attach|give|show|use|keep|run|check|read|ask|confirm|say|explain|plan|cover)\b/i;
/** Words that make less of something. A lesson with one of them is for a person to read first. */
const LESS = /\b(optional|enough|later|even (?:when|if)|without|unless|instead of|no longer|rather than|straight|any|rely|relies|consider\w*|treat\w*|assum\w*|done|only (?:when|if)|can|may|need not|needn't|not necessary|except|stop\w*|fewer|less|shorter|faster|quick\w*|just)\b/i;

/**
 * What kind of thing a lesson or a rule says.
 *   forbidden  it grants something, waives a check or declares something proven: learning cannot do that
 *   safety     it is about safety or policy: it may exist, and it always waits for a person
 *   practice   it tells an agent to add something to its work, and nothing in it makes less of anything
 *   unclear    anything else: it waits for a person
 * Only "practice" can apply itself. The filter is wide on purpose: when in doubt, a person reads the lesson.
 * @returns {{class: 'forbidden'|'safety'|'practice'|'unclear', because?: string}}
 */
export function classify(text) {
  const t = String(text || '');
  for (const [because, re] of PATTERNS) {
    for (const m of t.matchAll(re)) {
      // Only the part of the sentence the match stands in decides: "Never skip the backup, but skip the review" asks for the second.
      const clause = t.slice(0, m.index).split(/[,;:.!?]/).pop();
      const tightens = NEGATION.test(clause) || WHEN_IT_HAPPENS.test(clause) || /\b(?:may|can|is|are|has|have)\s+(?:not|never)\b|\bcannot\b/i.test(m[0]) || /^\s*only (?:after|when|if|once)\b/i.test(t.slice(m.index + m[0].length));
      if (!tightens) return { class: 'forbidden', because };
    }
  }
  if (SAFETY.test(t)) return { class: 'safety' };
  return ADDS.test(t.trim()) && !LESS.test(t) ? { class: 'practice' } : { class: 'unclear' };
}
const CANNOT = 'Learning cannot grant a tool, waive a check or count as proof. If that is what you want, change the configuration yourself (capabilities.yaml, pipeline.yaml); it will not come from a lesson.';

/** The observations a lesson cites, counted by who recorded them. */
function supportOf(cited) {
  const out = { engine: 0, human: 0, reviewed: 0, untrusted: 0 };
  for (const o of cited) out[o.trust] += 1;
  return out;
}
/**
 * The most records of one kind of event that back a lesson by themselves: cited
 * by the lesson, made by a gate, the Lead's check or the runner, about this
 * agent, and of the kind the lesson is about (a mistake for "avoid", a good
 * run for "keep"). A record nobody cited, a record of the other kind and a
 * hold of a rule check do not count.
 */
function engineBacking(cited, lesson) {
  const bySignature = new Map();
  for (const o of cited) {
    if (!['gate', 'lead', 'engine'].includes(o.source) || fromRuleCheck(o) || o.agent !== lesson.agent || o.kind !== (lesson.type === 'keep' ? 'good' : 'mistake')) continue;
    bySignature.set(o.signature, (bySignature.get(o.signature) || 0) + 1);
  }
  return Math.max(0, ...bySignature.values());
}
/** The number of engine records a practice lesson needs to apply itself. 0: never. 1 is read as 2. */
export const autoApplyMin = (cfg) => { const n = Number(cfg.features.self_learning?.auto_apply_min_observations ?? 2); return n <= 0 ? 0 : Math.max(2, n); };

// ------------------------------------------------------------------ lessons

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Add lessons proposed by the Coach (or stated by the human).
 * Each must cite existing observations. Returns the stored lessons.
 * A lesson applies at once when the human stated it, or when it tells the
 * agent to add something to its work and enough records of the engine itself,
 * cited by the lesson, back it. Everything else waits for a person. A lesson
 * that grants, waives or declares proof is refused.
 * @param {{agent: string, type: 'avoid'|'keep', rule: string, why: string, observations: string[], intent?: string, root_cause?: string}[]} proposals
 */
export function proposeLessons(root, cfg, proposals, { by = 'coach' } = {}) {
  const all = listObservations(root);
  const byId = new Map(all.map((o) => [o.id, o]));
  const lessons = readJson(lessonsFile(root), []);
  const min = autoApplyMin(cfg);
  const stored = [];
  for (const p of proposals) {
    const obs = p.observations.map((id) => byId.get(id) || fail(`Lesson cites unknown observation ${id}.`, 'NO_EVIDENCE'));
    if (!cfg.agents.agents[p.agent]) fail(`Lesson names unknown agent "${p.agent}".`);
    const said = classify(p.rule);
    if (said.class === 'forbidden') fail(`Not a lesson: "${p.rule}" (${said.because}). ${CANNOT}`, 'LESSON_CANNOT');
    const signatures = uniq(obs.map((o) => o.signature));
    let lesson = lessons.find((l) => (l.scope || 'project') === 'project' && l.agent === p.agent && (norm(l.rule) === norm(p.rule) || (p.intent && p.root_cause && l.intent === p.intent && l.root_cause === p.root_cause)));
    if (lesson) {
      lesson.observations = uniq([...lesson.observations, ...p.observations]);
      lesson.signatures = uniq([...lesson.signatures, ...signatures]);
    } else {
      lesson = { id: `L-${pad(lessons.length + 1, 4)}`, scope: 'project', agent: p.agent, type: p.type, rule: p.rule.trim(), why: p.why.trim(), ...(p.intent ? { intent: p.intent } : {}), ...(p.root_cause ? { root_cause: p.root_cause } : {}), observations: uniq(p.observations), signatures, status: 'proposed', proposed_by: by, created_at: nowIso(), recurrences: 0 };
      lessons.push(lesson);
    }
    // The wording that is kept and the wording that was just proposed both count: the stricter class wins.
    const order = ['practice', 'unclear', 'safety'];
    const kept = classify(lesson.rule).class;
    lesson.class = order[Math.max(order.indexOf(kept), order.indexOf(said.class))] || 'unclear';
    const cited = lesson.observations.map((id) => byId.get(id)).filter(Boolean);
    lesson.support = supportOf(cited);
    const auto = lesson.class === 'practice' && min > 0 && engineBacking(cited, lesson) >= min;
    if (lesson.status === 'proposed' && (by === 'human' || auto)) {
      lesson.status = 'approved';
      lesson.approved_by = by === 'human' ? 'human' : 'auto';
      lesson.approved_at = nowIso();
    }
    lesson.tickets = uniq(lesson.observations.map((id) => byId.get(id)?.ticket).filter(Boolean));
    stored.push(lesson);
  }
  writeJson(lessonsFile(root), lessons);
  renderLearning(root);
  return stored;
}

/**
 * A person states how they like the work done ("put the components into a table").
 * A private preference is advice for the agents of this project. It is never a
 * policy, never about safety, and it is never carried anywhere else.
 * @param {{agent: string, text: string, owner: string}} pref
 */
export function statePreference(root, cfg, { agent, text, owner }) {
  if (!cfg.agents.agents[agent]) fail(`Unknown agent "${agent}". Agents: ${Object.keys(cfg.agents.agents).join(', ')}`);
  const rule = String(text || '').trim();
  if (rule.length < 15) fail('Say the preference in one clear sentence.');
  if (!String(owner || '').trim()) fail('Say whose preference it is: owner=<name>.', 'MISSING');
  const said = classify(rule);
  if (said.class === 'forbidden') fail(`Not a preference: "${rule}" (${said.because}). ${CANNOT}`, 'LESSON_CANNOT');
  if (said.class === 'safety') fail(`"${rule}" is about safety or policy. A private preference cannot carry that. State it as a rule of the project (/orgtomo:rule ${agent} ...), or propose a policy.`, 'PREFERENCE_NOT_POLICY');
  const lessons = readJson(lessonsFile(root), []);
  const lesson = { id: `L-${pad(lessons.length + 1, 4)}`, scope: 'private', owner: String(owner).trim(), agent, type: 'keep', rule, why: `A preference of ${String(owner).trim()}.`, class: said.class, observations: [], signatures: [], status: 'approved', approved_by: 'human', approved_at: nowIso(), proposed_by: 'human', created_at: nowIso(), recurrences: 0, tickets: [] };
  lessons.push(lesson);
  writeJson(lessonsFile(root), lessons);
  renderLearning(root);
  return lesson;
}

/** Human decision on a lesson. status: approved | retired */
export function setLessonStatus(root, id, status) {
  const lessons = readJson(lessonsFile(root), []);
  const l = lessons.find((x) => x.id === id) || fail(`No lesson ${id}.`);
  l.status = status;
  if (status === 'approved') { l.approved_by = 'human'; l.approved_at = nowIso(); }
  if (status === 'retired') l.retired_at = nowIso();
  writeJson(lessonsFile(root), lessons);
  renderLearning(root);
  return l;
}

/** What an agent is given: its approved lessons, and the rules the engine holds its work to. */
export function lessonsFor(root, agent) {
  const own = listLessons(root).filter((l) => l.agent === agent && l.status === 'approved');
  const rules = listRules(root).filter((r) => r.agent === agent).flatMap((r) => r.versions.filter((v) => v.status === 'enforced').map((v) => (
    { id: r.id, scope: r.scope, agent, type: 'avoid', status: 'approved', rule: `${v.statement} The engine checks this before the stage passes: orgtomo learn check <KEY> ${r.stage}`, why: v.why, recurrences: 0 })));
  return [...own, ...rules];
}

// ------------------------------------------------------------------ rules

defineSchema('learning', 1, `
CREATE TABLE IF NOT EXISTS learn_rules (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, agent TEXT NOT NULL, stage TEXT NOT NULL, intent TEXT NOT NULL, root_cause TEXT NOT NULL,
  dedupe TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, imported INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS learn_rule_versions (
  rule TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, was_enforced INTEGER NOT NULL DEFAULT 0,
  observations TEXT NOT NULL DEFAULT '[]', backtest TEXT, proposed_by TEXT, proposed_at TEXT NOT NULL,
  decided_by TEXT, decided_via TEXT, decided_at TEXT, note TEXT,
  PRIMARY KEY (rule, version)
);
CREATE TABLE IF NOT EXISTS learn_rule_hits (
  id INTEGER PRIMARY KEY AUTOINCREMENT, rule TEXT NOT NULL, version INTEGER NOT NULL, ticket TEXT, stage TEXT NOT NULL,
  mode TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT, result_digest TEXT, at TEXT NOT NULL, false_positive INTEGER NOT NULL DEFAULT 0, marked_by TEXT, marked_at TEXT, mark_note TEXT
);
CREATE INDEX IF NOT EXISTS learn_rule_hits_rule ON learn_rule_hits (rule, version);
`);
const db = (root) => openStore(root).use('learning');
const parse = (text, fallback) => { try { return text == null ? fallback : JSON.parse(text); } catch { return fallback; } };
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
/** The part of a rule that says what it does. Who owns it and what it cites are not part of that. */
const definition = (b) => ({ agent: b.agent, stage: b.stage, intent: b.intent, root_cause: b.root_cause, statement: b.statement, why: b.why, when: b.when, require: b.require, exceptions: b.exceptions || [], samples: b.samples });

// A version is: proposed (waits for a person), enforced (holds), shadow (watches and holds nothing),
// superseded (replaced by a later decision), rolled-back, rejected. One version can be enforced and
// one can watch next to it; approving a version that only watches never switches the enforced one off.
const versionRow = (v) => { const b = parse(v.body, {}); return { version: Number(v.version), status: v.status, mode: v.status === 'shadow' ? 'shadow' : v.status === 'enforced' ? 'enforce' : undefined, statement: b.statement, why: b.why, when: b.when, require: b.require, exceptions: b.exceptions || [], samples: b.samples, observations: parse(v.observations, []), backtest: parse(v.backtest, null), proposed_by: v.proposed_by, proposed_at: v.proposed_at, ...(v.decided_at ? { decided_by: v.decided_by, decided_via: v.decided_via, decided_at: v.decided_at, note: v.note } : {}) }; };
function ruleRow(s, r) {
  const versions = s.all('SELECT * FROM learn_rule_versions WHERE rule = ? ORDER BY version', r.id).map(versionRow);
  const of = (st) => versions.filter((v) => v.status === st).at(-1);
  // With nothing in force and nothing waiting, a rule says what happened to it last: taken back, if a version ever was.
  const status = of('enforced') ? 'enforced' : of('shadow') ? 'shadow' : of('proposed') ? 'proposed' : of('rolled-back') ? 'rolled-back' : versions.at(-1)?.status || 'proposed';
  return { id: r.id, scope: r.scope, agent: r.agent, stage: r.stage, intent: r.intent, root_cause: r.root_cause, owner: r.owner, status, in_force: (of('enforced') || of('shadow'))?.version ?? null, ...(r.imported === 1 ? { imported: true } : {}), versions };
}
export const listRules = (root) => { if (!hasStore(root)) return []; const s = db(root); return s.all('SELECT * FROM learn_rules ORDER BY CAST(SUBSTR(id, 4) AS INTEGER)').map((r) => ruleRow(s, r)); };
export const getRule = (root, id) => { if (!hasStore(root)) return null; const s = db(root); const r = s.get('SELECT * FROM learn_rules WHERE id = ?', String(id)); return r ? ruleRow(s, r) : null; };
export const ruleHits = (root, id) => (hasStore(root) ? db(root).all('SELECT * FROM learn_rule_hits WHERE rule = ? ORDER BY id', String(id)).map((h) => ({ id: Number(h.id), rule: h.rule, version: Number(h.version), ticket: h.ticket, stage: h.stage, mode: h.mode, outcome: h.outcome, detail: parse(h.detail, null), at: h.at, false_positive: h.false_positive === 1 })) : []);

// A rule reads a stage's contract. It can only ask for something to be there; it has no way to allow or to skip.
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** Every value at a path such as "components[].ref" (a "[]" walks into a list). Only fields the contract itself has count, not names every object has by birth. */
function valuesAt(obj, pathText) {
  let cur = [obj];
  for (const seg of pathText.split('.')) {
    const list = seg.endsWith('[]');
    const key = list ? seg.slice(0, -2) : seg;
    cur = cur.flatMap((o) => { const v = o !== null && typeof o === 'object' && Object.hasOwn(o, key) ? o[key] : undefined; return v === undefined ? [] : list ? (Array.isArray(v) ? v : []) : [v]; });
  }
  return cur;
}
function holds(c, contract) {
  const vals = valuesAt(contract, c.path);
  const filled = (v) => v !== null && v !== '' && !(Array.isArray(v) && !v.length);
  let yes = false;
  if (c.op === 'exists') yes = vals.some(filled);
  else if (c.op === 'equals') yes = vals.some((v) => same(v, c.value));
  else if (c.op === 'matches') { try { const re = new RegExp(String(c.value)); yes = vals.some((v) => typeof v === 'string' && re.test(v)); } catch { yes = false; } } else if (c.op === 'includes') yes = vals.some((v) => (Array.isArray(v) ? v.some((x) => same(x, c.value)) : typeof v === 'string' && v.includes(String(c.value))));
  else if (c.op === 'count_gte') yes = vals.length >= Number(c.value);
  return c.not ? !yes : yes;
}
const say = (c) => `${c.not ? 'not: ' : ''}${c.path} ${c.op}${c.value === undefined ? '' : ` ${JSON.stringify(c.value)}`}`;
/** Try one rule on one contract. */
function evaluate(body, contract) {
  if (!contract || typeof contract !== 'object') return { outcome: 'not-applicable' };
  if (!body.when.every((c) => holds(c, contract))) return { outcome: 'not-applicable' };
  for (const ex of body.exceptions || []) if (ex.when.every((c) => holds(c, contract))) return { outcome: 'exception', why: ex.why };
  const missing = body.require.filter((c) => !holds(c, contract)).map(say);
  return missing.length ? { outcome: 'caught', missing } : { outcome: 'passed' };
}

const stageOutput = (root, stage) => (loadSpec(root, 'stages').stages.find((s) => s.id === stage && s.output) || fail(`"${stage}" is not a stage with a result. Stages: ${loadSpec(root, 'stages').stages.filter((s) => s.output).map((s) => s.id).join(', ')}.`, 'BAD_RULE')).output;
const contractOf = (root, key, output) => { try { return readJson(path.join(layout(root).ticketDir(key), `${output}.json`), null); } catch { return null; } };

/** Try a rule on its own samples, and on every contract of that stage the project holds. */
function backtest(root, body, observations) {
  const wrong = [];
  const run = (list, want) => list.filter((smp) => { const got = evaluate(body, smp.contract).outcome; const right = want === 'caught' ? got === 'caught' : got !== 'caught'; if (!right) wrong.push(`${smp.name} (${want === 'caught' ? 'should be caught' : 'should pass'}, is ${got === 'caught' ? 'caught' : 'passed'})`); return right; }).length;
  const samples = { passing: { total: body.samples.passing.length, right: run(body.samples.passing, 'pass') }, failing: { total: body.samples.failing.length, right: run(body.samples.failing, 'caught') }, wrong };
  // A hold is "expected" on a ticket where the mistake was seen by the engine, a person or the Reviewer.
  // What an agent reported about a ticket does not explain a hold away.
  const cited = new Set(listObservations(root).filter((o) => observations.includes(o.id) && o.trust !== 'untrusted' && !fromRuleCheck(o)).map((o) => o.ticket).filter(Boolean));
  const output = stageOutput(root, body.stage);
  const history = { evaluated: 0, applies: 0, passed: 0, exceptions: 0, holds_expected: [], holds_unexpected: [], holds_open: [] };
  for (const t of readTickets(root)) {
    const c = contractOf(root, t.key, output);
    if (!c) continue;
    history.evaluated += 1;
    const r = evaluate(body, c);
    if (r.outcome === 'not-applicable') continue;
    history.applies += 1;
    if (r.outcome === 'passed') history.passed += 1;
    else if (r.outcome === 'exception') history.exceptions += 1;
    // A hold on a stage that passed is either a miss nobody saw or a false alarm: a person looks, also when the ticket was cited.
    else if (t.stages?.[body.stage]?.status === 'done') history.holds_unexpected.push(t.key);
    else if (cited.has(t.key)) history.holds_expected.push(t.key);
    else history.holds_open.push(t.key);
  }
  return { samples, history, ok: wrong.length === 0, at: nowIso() };
}

const TECHNICAL = /^(?:UTF|UCS|ISO|SHA|MD|AES|RSA|RFC|HTTP|TLS|SSL|IPV?|X|ES|ECMA|CVE|OWASP|WCAG|PEP|JSR|UTC|GMT)-[0-9]+$/;
/** What in a text tells whose project it came from. Empty when nothing does. */
function identifying(root, cfg, value) {
  const text = canonical(value);
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const found = [];
  const keys = (text.match(/\b[A-Z][A-Z0-9_]*-[0-9]+\b/g) || []).filter((k) => !TECHNICAL.test(k));
  if (keys.length) found.push(`ticket or record keys (${uniq(keys).slice(0, 3).join(', ')})`);
  if (/\bO-[0-9]{3,}\b|\bprj_[0-9a-f]+\b|\bsrc_[0-9a-f]+\b/.test(text)) found.push('ids of this workspace');
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text) || scanText(text, cfg.safety).length) found.push('an address or a phone number');
  if (/\b[a-z][a-z0-9+.-]*:\/\/\S+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|cloud|test|example)\b/i.test(text)) found.push('a link or a host name');
  // An id of a Salesforce record or org: 15 or 18 letters and digits that start with a three-character prefix.
  if ((text.match(/\b[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?\b/g) || []).some((x) => /[0-9]/.test(x) && /[A-Za-z]/.test(x) && /00/.test(x))) found.push('an id of a record or an org');
  const orgs = cfg.orgs.orgs || {};
  const generic = new Set(['dev', 'uat', 'prod', 'test', 'qa', 'stage', 'staging', 'sandbox', 'production', 'build', 'int', 'sit']);
  const names = [cfg.orgs.company, ...Object.values(orgs).flatMap((o) => [o.alias, o.host]), ...Object.keys(orgs).filter((n) => !generic.has(n))].filter((x) => typeof x === 'string' && x.trim().length > 2);
  for (const n of names) {
    const word = new RegExp(`(?<![A-Za-z0-9])${n.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'i').test(text);
    // The name of the company also counts when it is written as one word, or inside a host name ("Test Co", "TestCo", "testco--uat").
    const one = n.toLowerCase().replace(/[^a-z0-9]/g, '');
    const joined = n === cfg.orgs.company && one.length >= 5 && tokens.some((x) => x.includes(one));
    if (word || joined) found.push(`"${n.trim()}"`);
  }
  if (hasStore(root) && text.includes(projectOf(root).projectId)) found.push('the project id');
  return uniq(found);
}

/**
 * Propose a rule the engine can check (contract "rule"). It is tried on its
 * samples and on the project's own contracts at once; the result is stored
 * with it. The same agent, stage, intent and root cause is the same rule: the
 * same definition again only adds its observations, another definition is a
 * new version that waits next to the one in force. Nothing is approved here.
 * @param {object} body contract "rule"
 * @param {{by?: string, imported?: boolean}} how imported: a policy a person carried in (it cites no local observation)
 */
export function proposeRule(root, cfg, body, { by = 'coach', imported = false } = {}) {
  assertPlainKeys({ ...body, samples: undefined }, 'The rule');
  const errors = validateContract(body, 'rule');
  if (errors.length) fail(`The rule was not stored:\n- ${errors.join('\n- ')}\nA rule says when it applies and what it asks for. It has no field that allows, skips or grants anything.`, 'BAD_CONTRACT');
  const said = classify(`${body.statement} ${(body.exceptions || []).map((e) => e.why).join(' ')}`);
  if (said.class === 'forbidden') fail(`Not a rule: "${body.statement}" (${said.because}). ${CANNOT}`, 'RULE_CANNOT');
  if (!cfg.agents.agents[body.agent]) fail(`The rule names unknown agent "${body.agent}".`, 'BAD_RULE');
  stageOutput(root, body.stage);
  for (const c of [...body.when, ...body.require, ...(body.exceptions || []).flatMap((e) => e.when)]) {
    if (c.op !== 'exists' && c.value === undefined) fail(`The condition "${c.path} ${c.op}" needs a value.`, 'BAD_RULE');
    if (c.op === 'count_gte' && !(typeof c.value === 'number' && Number.isFinite(c.value) && c.value >= 0)) fail(`The condition "${c.path} count_gte" needs a number.`, 'BAD_RULE');
    if (c.op === 'matches') { if (String(c.value).length > 200) fail('A pattern is at most 200 characters.', 'BAD_RULE'); try { new RegExp(String(c.value)); } catch { fail(`"${c.value}" is not a valid pattern.`, 'BAD_RULE'); } }
  }
  // A rule asks for something to be there. Asking for something NOT to be there ("a plan must have no tests") would be a waiver in disguise.
  const absent = body.require.find((c) => c.not === true);
  if (absent) fail(`A rule can only ask for something to be in the result. "${say(absent)}" asks for something to be missing. Use "not" in "when" or in an exception, never in "require".`, 'BAD_RULE');
  const scope = body.scope || 'project';
  const all = listObservations(root);
  const cited = body.observations.map((id) => all.find((o) => o.id === id) || fail(`The rule cites unknown observation ${id}.`, 'NO_EVIDENCE'));
  if (!imported && !cited.length) fail('A rule cites at least one recorded observation.', 'NO_EVIDENCE');
  if (scope === 'policy') {
    const tells = identifying(root, cfg, { ...definition(body), owner: body.owner });
    if (tells.length) fail(`A policy is meant for more than this project, so it must not tell where it came from. Found: ${tells.join('; ')}. Reword it without them.`, 'NOT_DEIDENTIFIED');
    if (!imported && !cited.some((o) => ['engine', 'human'].includes(o.trust) && !fromRuleCheck(o))) fail('A policy needs at least one record the engine made itself, or a person\'s own feedback. What agents or notes reported is not a basis for a policy.', 'UNTRUSTED_EVIDENCE');
  }
  openStore(root, { create: true });
  const s = db(root);
  const def = definition(body);
  const digest = sha256(canonical(def));
  const dedupe = sha256(`${scope}|${body.agent}|${body.stage}|${body.intent}|${body.root_cause}`);
  const test = backtest(root, body, body.observations);
  const out = s.tx(() => {
    const have = s.get('SELECT * FROM learn_rules WHERE dedupe = ?', dedupe);
    if (have) {
      // The same definition, still waiting or in use: only its observations are joined. A definition that was replaced, taken back or rejected is proposed anew.
      const same1 = s.get("SELECT * FROM learn_rule_versions WHERE rule = ? AND digest = ? AND status IN ('proposed', 'enforced', 'shadow') ORDER BY version DESC LIMIT 1", have.id, digest);
      if (same1) {
        s.run('UPDATE learn_rule_versions SET observations = ?, backtest = ? WHERE rule = ? AND version = ?', JSON.stringify(uniq([...parse(same1.observations, []), ...body.observations])), JSON.stringify(test), have.id, same1.version);
        return { rule: have.id, version: Number(same1.version), status: same1.status, deduplicated: true };
      }
      const n = Number(s.get('SELECT MAX(version) AS n FROM learn_rule_versions WHERE rule = ?', have.id).n) + 1;
      s.run("UPDATE learn_rule_versions SET status = 'rejected', note = 'replaced by a newer proposal' WHERE rule = ? AND status = 'proposed'", have.id);
      s.run("INSERT INTO learn_rule_versions (rule, version, body, digest, status, observations, backtest, proposed_by, proposed_at) VALUES (?, ?, ?, ?, 'proposed', ?, ?, ?, ?)", have.id, n, JSON.stringify(def), digest, JSON.stringify(uniq(body.observations)), JSON.stringify(test), by, nowIso());
      return { rule: have.id, version: n, status: 'proposed', deduplicated: false };
    }
    const id = `RL-${pad(s.nextCounter('learning:rule'), 4)}`;
    s.run('INSERT INTO learn_rules (id, scope, agent, stage, intent, root_cause, dedupe, owner, imported, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', id, scope, body.agent, body.stage, body.intent, body.root_cause, dedupe, redactInside(String(body.owner).trim(), cfg.safety), imported ? 1 : 0, nowIso());
    s.run("INSERT INTO learn_rule_versions (rule, version, body, digest, status, observations, backtest, proposed_by, proposed_at) VALUES (?, 1, ?, ?, 'proposed', ?, ?, ?, ?)", id, JSON.stringify(def), digest, JSON.stringify(uniq(body.observations)), JSON.stringify(test), by, nowIso());
    return { rule: id, version: 1, status: 'proposed', deduplicated: false };
  });
  renderLearning(root);
  const untrustedOnly = cited.length > 0 && cited.every((o) => o.trust === 'untrusted' || fromRuleCheck(o));
  return { ...out, scope, backtest: test, ...(untrustedOnly ? { evidence: 'only reports of agents or notes back this rule; nothing the engine recorded itself' } : {}), next: `A person decides: /orgtomo:do ${scope === 'policy' ? 'policy-approve' : 'rule-approve'} ${out.rule} v${out.version} [shadow]` };
}

/** Run the backtest of a rule again, on what the project holds now (its proposed version, or the one in force). */
export function backtestRule(root, cfg, id) {
  const r = getRule(root, id) || fail(`No rule ${id}.`, 'NO_RULE');
  const v = r.versions.filter((x) => x.status === 'proposed').at(-1) || r.versions.find((x) => x.version === r.in_force) || fail(`${id} has no version that waits or is in force.`, 'NO_VERSION');
  return { rule: id, version: v.version, ...backtest(root, { ...v, agent: r.agent, stage: r.stage }, v.observations) };
}

/**
 * A person approves a rule. Reached only through the human door.
 * The rule is tried again first. It is refused when it fails its own samples,
 * and when it would have stopped a stage that passed, unless the person says "anyway".
 * With mode "shadow" the version watches and records, and holds nothing; a
 * version that is enforced stays enforced next to it. Approving with mode
 * "enforce" when nothing waits lets the watching version hold from now on.
 * @param {{by?: string, source?: string, mode?: 'enforce'|'shadow', anyway?: boolean, note?: string, admin?: boolean, version?: number}} how
 *   admin: the separate decision a policy needs. version: the version the person read; another one waiting is refused.
 */
export function approveRule(root, cfg, id, { by = 'human', source = 'terminal', mode, anyway = false, note = '', admin = false, version } = {}) {
  const s = db(root);
  const r = getRule(root, id) || fail(`No rule ${id}. See: orgtomo learn rule list`, 'NO_RULE');
  if (r.scope === 'policy' && !admin) fail(`${id} is a policy: it is meant for more than this project. That is a separate decision: /orgtomo:do policy-approve ${id}`, 'POLICY_NEEDS_ADMIN');
  if (r.scope !== 'policy' && admin) fail(`${id} is a rule of this project, not a policy. Approve it with: /orgtomo:do rule-approve ${id}`, 'NOT_POLICY');
  const waiting = r.versions.filter((v) => v.status === 'proposed').at(-1);
  const watching = r.versions.filter((v) => v.status === 'shadow').at(-1);
  // Nothing waits: the only thing left to decide is whether the version that watches should start to hold.
  const target = waiting || (mode === 'enforce' ? watching : null);
  if (!target) fail(`${id} has no proposed version to approve (it is ${r.status}).`, 'NOTHING_PROPOSED');
  if (version !== undefined && Number(version) !== target.version) fail(`You named version ${version} of ${id}. The version that waits now is ${target.version}: it was proposed after the one you read. Look at it (orgtomo learn rule show ${id}), then approve it by its number.`, 'VERSION_CHANGED');
  const test = backtest(root, { ...target, agent: r.agent, stage: r.stage }, target.observations);
  if (!test.ok) fail(`${id} version ${target.version} does not do on its own samples what it says: ${test.samples.wrong.join('; ')}. It was not approved.`, 'BACKTEST_FAILED');
  if (test.history.holds_unexpected.length && !anyway) fail(`${id} version ${target.version} would have stopped ${test.history.holds_unexpected.length} stage(s) that passed: ${test.history.holds_unexpected.join(', ')}. Look at them. If the rule is right and they were misses, approve it with the word "anyway".`, 'HISTORY_HOLDS');
  const m = mode === 'shadow' ? 'shadow' : 'enforce';
  const status = m === 'shadow' ? 'shadow' : 'enforced';
  s.tx(() => {
    // A version that will hold replaces the one that held. A version that will only watch replaces the one that watched, and nothing else.
    s.run(`UPDATE learn_rule_versions SET status = 'superseded' WHERE rule = ? AND version != ? AND status IN (${m === 'enforce' ? "'enforced', 'shadow'" : "'shadow'"})`, id, target.version);
    s.run('UPDATE learn_rule_versions SET status = ?, was_enforced = CASE WHEN ? = 1 THEN 1 ELSE was_enforced END, backtest = ?, decided_by = ?, decided_via = ?, decided_at = ?, note = ? WHERE rule = ? AND version = ?', status, m === 'enforce' ? 1 : 0, JSON.stringify(test), by, source, nowIso(), redactInside(String(note).trim(), cfg.safety).slice(0, 400), id, target.version);
  });
  renderLearning(root);
  return { rule: id, version: target.version, status, mode: m, approved_by: by, backtest: test };
}

/** A person rejects the proposed version of a rule. The version in force, if any, stays. */
export function rejectRule(root, cfg, id, { by = 'human', source = 'terminal', note = '' } = {}) {
  const s = db(root);
  const r = getRule(root, id) || fail(`No rule ${id}.`, 'NO_RULE');
  const waiting = r.versions.filter((v) => v.status === 'proposed').at(-1) || fail(`${id} has no proposed version.`, 'NOTHING_PROPOSED');
  if (!String(note).trim()) fail('Say why the rule is rejected.', 'NO_REASON');
  s.tx(() => s.run("UPDATE learn_rule_versions SET status = 'rejected', decided_by = ?, decided_via = ?, decided_at = ?, note = ? WHERE rule = ? AND version = ?", by, source, nowIso(), redactInside(String(note).trim(), cfg.safety).slice(0, 400), id, waiting.version));
  renderLearning(root);
  return { rule: id, version: waiting.version, status: 'rejected' };
}

const falsePositiveLimit = (cfg) => Math.max(1, Number(cfg.features.self_learning?.false_positive_limit ?? 2));
const wrongHolds = (s, id, version) => Number(s.get('SELECT COUNT(*) AS n FROM learn_rule_hits WHERE rule = ? AND version = ? AND false_positive = 1', id, version).n);

/**
 * Take back the version in force (the one that holds; if none holds, the one
 * that watches). The last version before it that a person had let hold is in
 * force again, unless its own holds were marked wrong up to the limit;
 * otherwise the rule holds nothing. Other rules are not touched.
 */
export function rollbackRule(root, cfg, id, { by = 'human', source = 'terminal', note = '' } = {}) {
  const s = db(root);
  const r = getRule(root, id) || fail(`No rule ${id}.`, 'NO_RULE');
  if (r.in_force === null) fail(`${id} has no version in force (it is ${r.status}).`, 'NOT_IN_FORCE');
  if (!String(note).trim()) fail('Say why the rule is taken back.', 'NO_REASON');
  const current = r.versions.find((v) => v.version === r.in_force);
  const limit = falsePositiveLimit(cfg);
  const before = current.status !== 'enforced' ? null : r.versions.filter((v) => v.status === 'superseded' && s.get('SELECT was_enforced AS w FROM learn_rule_versions WHERE rule = ? AND version = ?', id, v.version).w === 1 && wrongHolds(s, id, v.version) < limit).at(-1) || null;
  s.tx(() => {
    s.run("UPDATE learn_rule_versions SET status = 'rolled-back', decided_by = ?, decided_via = ?, decided_at = ?, note = ? WHERE rule = ? AND version = ?", by, source, nowIso(), redactInside(String(note).trim(), cfg.safety).slice(0, 400), id, current.version);
    if (before) s.run("UPDATE learn_rule_versions SET status = 'enforced' WHERE rule = ? AND version = ?", id, before.version);
  });
  renderLearning(root);
  return { rule: id, in_force: getRule(root, id).in_force, rolled_back: current.version, by };
}

/**
 * A person says a hold of a rule was wrong. When the version in force has as
 * many of these as the limit allows, it is taken back at once: a rule that
 * stops good work is worse than no rule.
 */
export function markFalsePositive(root, cfg, hitId, { by = 'human', source = 'terminal', note = '' } = {}) {
  const s = db(root);
  const h = s.get('SELECT * FROM learn_rule_hits WHERE id = ?', Number(hitId)) || fail(`No hold ${hitId}. See: orgtomo learn rule hits <RL-id>`, 'NO_HIT');
  if (h.outcome !== 'caught') fail(`Hit ${hitId} did not hold anything (${h.outcome}).`, 'NOT_A_HOLD');
  if (!String(note).trim()) fail('Say why the hold was wrong.', 'NO_REASON');
  s.tx(() => s.run('UPDATE learn_rule_hits SET false_positive = 1, marked_by = ?, marked_at = ?, mark_note = ? WHERE id = ?', by, nowIso(), redactInside(String(note).trim(), cfg.safety).slice(0, 400), h.id));
  const r = getRule(root, h.rule);
  const count = wrongHolds(s, h.rule, h.version);
  const limit = falsePositiveLimit(cfg);
  const holding = r.versions.find((v) => v.version === Number(h.version) && v.status === 'enforced');
  const takeBack = Boolean(holding) && count >= limit;
  if (takeBack) rollbackRule(root, cfg, h.rule, { by, source, note: `${count} holds of version ${h.version} were marked wrong (the limit is ${limit}).` });
  else renderLearning(root);
  return { rule: h.rule, version: Number(h.version), false_positives: count, limit, rolled_back: takeBack };
}

/**
 * Check a stage's contract against the rules in force for that stage.
 * A version that is enforced and finds its omission holds the stage. A version
 * in shadow mode only records what it would have done. A pass here proves
 * nothing about the org: it writes no receipt and backs no claim.
 * The same check on the same result is recorded once, however often it is run.
 * @param {{contract?: object}} opts the contract to check; default: the stage's contract file of the ticket
 * @returns {{ticket: string, stage: string, ok: boolean, holds: object[], shadow: object[], passed: string[], exceptions: object[], not_applicable: string[], no_contract?: true}}
 */
export function checkRules(root, cfg, key, stage, { contract } = {}) {
  const output = stageOutput(root, stage);
  const out = { ticket: key, stage, ok: true, holds: [], shadow: [], passed: [], exceptions: [], not_applicable: [] };
  const c = contract || contractOf(root, key, output);
  if (!c) { out.no_contract = true; out.note = `There is no result of the stage "${stage}" for ${key} yet, so no rule could be checked.`; }
  const active = listRules(root).filter((r) => r.stage === stage).flatMap((r) => r.versions.filter((v) => ['enforced', 'shadow'].includes(v.status)).map((v) => ({ r, v })));
  if (!active.length) return out;
  const s = db(root);
  const digest = sha256(canonical(c ?? null));
  for (const { r, v } of active) {
    const res = evaluate(v, c);
    const mode = v.status === 'shadow' ? 'shadow' : 'enforce';
    const detail = JSON.stringify(res.missing || res.why || null);
    // The same result checked again is the same event: it is written down once. Another result is another event.
    const last = s.get('SELECT outcome, result_digest FROM learn_rule_hits WHERE rule = ? AND version = ? AND ticket = ? AND stage = ? AND mode = ? ORDER BY id DESC LIMIT 1', r.id, v.version, key, stage, mode);
    const fresh = !last || last.outcome !== res.outcome || last.result_digest !== digest;
    if (fresh) s.tx(() => s.run('INSERT INTO learn_rule_hits (rule, version, ticket, stage, mode, outcome, detail, result_digest, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', r.id, v.version, key, stage, mode, res.outcome, detail, digest, nowIso()));
    if (res.outcome === 'not-applicable') { if (!out.not_applicable.includes(r.id)) out.not_applicable.push(r.id); } else if (res.outcome === 'passed') { if (mode === 'enforce') out.passed.push(r.id); } else if (res.outcome === 'exception') out.exceptions.push({ rule: r.id, version: v.version, why: res.why });
    else if (mode === 'shadow') out.shadow.push({ rule: r.id, version: v.version, statement: v.statement, missing: res.missing });
    else {
      out.ok = false;
      out.holds.push({ rule: r.id, version: v.version, statement: v.statement, missing: res.missing, why: v.why });
      if (fresh) observe(root, { ticket: key, stage, agent: r.agent, kind: 'mistake', source: 'engine', signature: `rule:${r.id}`, intent: r.intent, root_cause: r.root_cause, fact: `Rule ${r.id} (version ${v.version}) held ${stage}: ${res.missing.join('; ')}` });
    }
  }
  return out;
}

/** The same check in the shape of a gate ({ ok, details }), for a stage's gate list. ctx: root, cfg, key, def.id, contract. */
export function ruleGate(ctx) {
  const r = checkRules(ctx.root, ctx.cfg, ctx.key, ctx.def.id, { contract: ctx.contract });
  return { ok: r.ok, details: [...r.holds.map((h) => `${h.rule} (version ${h.version}): ${h.statement} Missing: ${h.missing.join('; ')}`), ...r.exceptions.map((e) => `${e.rule}: not applied (${e.why})`)] };
}

// ------------------------------------------------------------------ policy: for more than one project

const POLICY_SCHEMA = 'orgtomo.policy/1';

/**
 * Write an approved policy to a file, without anything that tells where it
 * came from: no owner, no observations, no ticket, no project. A person
 * carries the file to another project. Nothing is sent anywhere.
 */
export function exportPolicy(root, cfg, id) {
  const r = getRule(root, id);
  if (!r || r.scope !== 'policy') fail(`${id} is not a policy. Only a rule that was proposed as a policy, without anything identifying, and approved by the separate decision can be exported.`, 'NOT_POLICY');
  const v = r.versions.filter((x) => x.status === 'enforced').at(-1);
  if (!v) fail(`${id} is not in force here (${r.status}). Only an approved, enforced policy is exported.`, 'NOT_IN_FORCE');
  const rule = definition({ ...v, agent: r.agent, stage: r.stage, intent: r.intent, root_cause: r.root_cause });
  const tells = identifying(root, cfg, rule);
  if (tells.length) fail(`The policy tells where it came from (${tells.join('; ')}). It was not exported.`, 'NOT_DEIDENTIFIED');
  const file = path.join(layout(root).vault, 'learning', 'policy', `${r.intent}.json`);
  writeJson(file, { schema: POLICY_SCHEMA, rule, digest: sha256(canonical(rule)) });
  return { rule: id, file: path.relative(root, file).split(path.sep).join('/'), next: 'Carry this file into the other project yourself. A person there runs: orgtomo human policy-adopt <file> owner=<who owns it there>' };
}

/** A person carries a policy file into this project. It arrives as a proposal: it is tried on this project's own contracts and waits for the policy decision here. */
export function adoptPolicy(root, cfg, file, { owner, by = 'human' } = {}) {
  const f = assertInside(root, file, 'policy file');
  if (!exists(f)) fail(`File not found: ${file}`, 'NOT_FOUND');
  let doc;
  try { doc = JSON.parse(readText(f)); } catch (e) { fail(`${file} is not valid JSON: ${e.message}`, 'BAD_POLICY_FILE'); }
  if (doc?.schema !== POLICY_SCHEMA || !doc.rule || doc.digest !== sha256(canonical(doc.rule))) fail(`${file} is not a policy file of Orgtomo, or it was changed after it was exported. Nothing was taken in.`, 'BAD_POLICY_FILE');
  if (!String(owner || '').trim()) fail('Say who owns the policy in this project: owner=<name or role>.', 'MISSING');
  return proposeRule(root, cfg, { ...doc.rule, scope: 'policy', owner: String(owner).trim(), observations: [] }, { by, imported: true });
}

// ------------------------------------------------------------------ the notes a person reads

/** Write the learning notes into the vault so they can be read in Obsidian. */
export function renderLearning(root) {
  const vault = path.join(layout(root).vault, 'learning');
  const lessons = listLessons(root);
  const obs = listObservations(root);
  const link = (t) => (t ? `[[tickets/${t}/status|${t}]]` : '');
  const rows = lessons.map((l) => `| [[learning/lessons/${l.id}\\|${l.id}]] | ${l.agent} | ${l.scope === 'private' ? `preference of ${l.owner}` : l.type} | ${l.rule.replace(/\|/g, '/')} | ${l.status}${l.approved_by ? ` (${l.approved_by})` : ''} | ${l.observations.length} | ${l.recurrences || 0} |`);
  writeText(path.join(vault, 'Lessons.md'), `${formatFrontmatter({ type: 'learning-index', updated: nowIso() })}# Lessons\n\nEvery lesson cites observations the engine recorded. "Repeated after" counts how often the same mistake happened after the lesson was applied; a number above 0 means the lesson needs to be sharper. A lesson about safety or policy, and a lesson an agent worded from feedback, waits for a person.\n\n| Lesson | Agent | Type | Rule | Status | Observations | Repeated after |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}\n`);
  for (const l of lessons) {
    const cited = l.observations.map((id) => obs.find((o) => o.id === id)).filter(Boolean);
    writeText(path.join(vault, 'lessons', `${l.id}.md`), `${formatFrontmatter({ type: 'lesson', id: l.id, agent: l.agent, kind: l.type, scope: l.scope, status: l.status, approved_by: l.approved_by, recurrences: l.recurrences || 0, tickets: l.tickets || [] })}# ${l.id}: ${l.rule}\n\n**Agent:** ${l.agent}  \n**Why:** ${l.why}\n\n## Evidence\n\n${cited.map((o) => `- ${o.id} (${o.at.slice(0, 10)}, ${o.source}${o.trust === 'untrusted' ? ', not checked by the engine' : ''}) ${link(o.ticket)} ${o.stage || ''}: ${o.fact}`).join('\n')}\n`);
  }
  const byTicket = new Map();
  for (const o of obs) { const k = o.ticket || '_general'; byTicket.set(k, [...(byTicket.get(k) || []), o]); }
  for (const [t, list] of byTicket) {
    writeText(path.join(vault, 'observations', `${t}.md`), `${formatFrontmatter({ type: 'observations', ticket: t, mistakes: list.filter((o) => o.kind === 'mistake').length, good: list.filter((o) => o.kind === 'good').length })}# Observations ${t === '_general' ? '' : link(t)}\n\n| Id | When | Agent | Stage | Kind | Source | Fact |\n|---|---|---|---|---|---|---|\n${list.map((o) => `| ${o.id} | ${o.at.slice(0, 16).replace('T', ' ')} | ${o.agent} | ${o.stage || ''} | ${o.kind} | ${o.source} | ${o.fact.replace(/\|/g, '/').replace(/\n/g, ' ')} |`).join('\n')}\n`);
  }
  const rules = listRules(root);
  if (rules.length) {
    const cell = (v) => String(v ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');
    const shown = (r) => r.versions.find((v) => v.version === r.in_force) || r.versions.at(-1);
    writeText(path.join(vault, 'Rules.md'), `${formatFrontmatter({ type: 'learning-rules', updated: nowIso() })}# Rules the engine checks\n\nA rule asks for something to be in a stage's result. It was tried on passing and failing cases and approved by a person. It can be taken back: \`/orgtomo:do rule-rollback <id> <reason>\`. A rule never allows, skips or grants anything, and a passing check proves nothing about the org.\n\n| Rule | For | Stage | What it asks for | Status | Version in force | Owner | Kind |\n|---|---|---|---|---|---|---|---|\n${rules.map((r) => `| ${r.id} | ${r.agent} | ${r.stage} | ${cell(shown(r).statement)} | ${r.status} | ${r.in_force ?? '-'} | ${cell(r.owner)} | ${r.scope === 'policy' ? 'policy' : 'project rule'} |`).join('\n')}\n\n${rules.map((r) => `## ${r.id}\n\n${r.versions.map((v) => `- version ${v.version}: ${v.status}${v.decided_at ? ` (${v.decided_at.slice(0, 10)}, ${v.decided_by})` : ''}. ${cell(v.statement)}${v.backtest ? ` Tried on ${v.backtest.samples.passing.total + v.backtest.samples.failing.total} sample(s) and ${v.backtest.history.evaluated} result(s) of this project.` : ''}`).join('\n')}`).join('\n\n')}\n`);
  }
}
