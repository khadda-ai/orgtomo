// A benchmark for grounding: the same scoped questions, answered three ways,
// scored against labels a person wrote by reading the files.
//
//   file-search   look for the name in the source files (what a reader with
//                 "find in files" gets)
//   graph         ask the org map directly
//   hybrid        the answer service (map, snapshot, checks, refusals)
//
// What the numbers mean, and the rules that keep them honest:
//   - A case says which components must be named (paths), which must not
//     (not), which may be (may), and whether the right answer is to abstain
//     (say "unknown", ask which one) or to refuse.
//   - An abstention is a result. It is counted and shown. On a case where
//     abstaining is right, an empty result that does not say "unknown" is
//     wrong: that is "nothing found" passed off as "none".
//   - Precision and recall are about the cases whose label names components.
//     On such a case, no answer at all (an abstention, a refusal, a method
//     that failed) found nothing: it counts with precision 0 and recall 0.
//     It is not left out of the mean, and the result says how many rows the
//     mean is taken over.
//   - A kind of question a method cannot answer is "unsupported" for that
//     method. It is shown per kind and never folded into one headline score.
//   - Labels are locked: the digest of a locked set is checked before a run.
//     A changed label stops the run. Every run on a locked set is logged, so
//     that looking at it many times is visible.
//   - A label counts as agreed only when two reviewers agree on it. Labels
//     with one reviewer are "single-reviewed"; labels reviewers disagree on
//     are "disputed". Neither is hidden: both are listed, and the result
//     says that it is not certified.
import fs from 'node:fs';
import path from 'node:path';
import { defineSchema, openStore, hasStore } from '../store.js';
import { refFromPath, parseRef } from '../metadata.js';
import * as G from '../graph/query.js';
import { consumersAll } from '../graph/explain.js';
import { DEFINITE_WRITES, S } from '../graph/semantics.js';
import { ask } from '../answers.js';
import { listFiles, readText, sha256, nowIso, fail } from '../util.js';

defineSchema('grounding', 1, `
CREATE TABLE IF NOT EXISTS grounding_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, set_name TEXT NOT NULL, locked INTEGER NOT NULL, labels TEXT NOT NULL, cases INTEGER NOT NULL, result TEXT NOT NULL);
`);
const db = (root) => openStore(root).use('grounding');

export const METHODS = ['file-search', 'graph', 'hybrid'];
export const TYPES = ['writers', 'readers', 'access', 'runs', 'negative', 'ambiguous', 'refusal', 'platform'];
/** What each method can be asked. */
const SUPPORTS = { 'file-search': ['writers', 'readers', 'negative'], graph: ['writers', 'readers', 'access', 'runs', 'negative'], hybrid: TYPES };

/** The digest of the labels of a set: every case with what it expects. Reviews are part of it. */
export const labelsDigest = (set) => sha256(JSON.stringify((set.cases || []).map((c) => [c.id, c.type, c.question, c.subject || null, c.expect, c.reviews || []]))).slice(0, 32);

/**
 * How far a label is agreed.
 * @returns {'agreed'|'disputed'|'single-reviewed'|'unreviewed'}
 */
export function reviewState(c) {
  const r = (c.reviews || []).filter((x) => x && x.by && typeof x.agrees === 'boolean');
  const people = new Set(r.map((x) => x.by));
  if (!r.length) return 'unreviewed';
  if (people.size < 2) return 'single-reviewed';
  return r.every((x) => x.agrees) ? 'agreed' : 'disputed';
}

/** Check a set of cases before anything is run. @returns {string[]} problems */
export function setProblems(set, { lock = null } = {}) {
  const out = [];
  if (!set || !Array.isArray(set.cases) || !set.cases.length) return ['the set has no cases'];
  if (!['dev', 'holdout'].includes(set.set)) out.push('a set is "dev" (may be looked at while building) or "holdout" (locked)');
  const ids = new Set();
  for (const c of set.cases) {
    if (!c.id || ids.has(c.id)) out.push(`case id "${c.id}" is missing or used twice`);
    ids.add(c.id);
    if (!TYPES.includes(c.type)) out.push(`${c.id}: type must be one of ${TYPES.join(', ')}`);
    if (!String(c.question || '').trim()) out.push(`${c.id}: no question`);
    const e = c.expect || {};
    if (!e.abstain && !e.refuse && !(e.paths || []).length) out.push(`${c.id}: a case expects components (paths), an abstention or a refusal`);
    if ((e.paths || []).some((p) => (e.not || []).includes(p))) out.push(`${c.id}: a component is both expected and forbidden`);
  }
  if (set.set === 'holdout') {
    if (!lock) out.push('a holdout set needs its lock (the digest its labels were frozen with)');
    else if (lock.digest !== labelsDigest(set)) out.push(`the labels of the holdout set are not the ones that were locked (${lock.digest.slice(0, 8)} was locked, the file now gives ${labelsDigest(set).slice(0, 8)}). Labels are not changed after results were seen. If a label is wrong, record the dispute, make a new version of the set and lock it again.`);
  }
  return out;
}

// ------------------------------------------------------------------ the three ways to answer

const leafOf = (ref) => parseRef(ref).name.split('.').pop();
const timed = (fn) => { const t = process.hrtime.bigint(); const out = fn(); return { ...out, ms: Number(process.hrtime.bigint() - t) / 1e6 }; };

/** Find in files: every source file that holds the name, as a component. It cannot tell a read from a write, a comment from code, or one object from another. */
function fileSearch(root, cfg, orgName, c) {
  const dir = path.join(root, cfg.pipeline.source_dir || 'source', orgName);
  const name = leafOf(c.subject);
  const re = new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_]|$)`);
  let chars = 0;
  const hits = new Set();
  for (const f of listFiles(dir)) {
    const text = readText(path.join(dir, f));
    chars += text.length;
    if (!re.test(text)) continue;
    const ref = refFromPath(f);
    if (ref && ref !== c.subject) hits.add(ref);
  }
  // it has no way to say "I do not know": an empty list is all it gives
  return { paths: [...hits].sort(), abstained: false, refused: false, said_unknown: false, cited: 0, chars };
}

/** The org map, asked directly. */
function graphMethod(root, cfg, orgName, c) {
  if (c.type === 'runs') {
    const { name, type } = parseRef(c.subject);
    const r = G.runsOn(root, orgName, type === 'CustomField' ? name.split('.')[0] : name, 'update');
    // the steps hold what runs; what is switched off or has no stated status is in lists of its own
    const items = (r.steps || []).flatMap((s) => s.items || []);
    return { paths: [...new Set(items.map((i) => i.ref))].sort(), abstained: false, refused: false, said_unknown: false, cited: items.length, chars: JSON.stringify(r).length };
  }
  if (c.type === 'access') {
    // every grant the map holds, not the first page of them
    const r = G.linksAll(root, orgName, c.subject, { dir: 'in', kind: 'grants' });
    return { paths: [...new Set(r.items.map((i) => i.src))].sort(), abstained: false, refused: false, said_unknown: r.truncated, cited: r.items.filter((i) => (i.proofs || []).some((p) => p.file)).length, chars: JSON.stringify(r).length, ...(r.truncated ? { cut: `${r.total} grants are in the map, ${r.shown} were read` } : {}) };
  }
  const r = consumersAll(root, orgName, c.subject);
  const write = (i) => DEFINITE_WRITES.includes(i.semantic) || ['writes', 'dml'].includes(i.kind) && i.semantic !== S.ASSIGNS;
  const rows = r.items.filter((i) => (c.type === 'writers' ? write(i) : c.type === 'readers' ? !write(i) && !['grants', 'withholds', 'mutes', 'shows'].includes(i.kind) : true));
  // the map lists where it cannot look; an empty result together with those limits is "unknown", said out loud
  return { paths: [...new Set(rows.map((i) => i.ref))].sort(), abstained: rows.length === 0 && r.limits.length > 0, refused: false, said_unknown: r.limits.length > 0, cited: rows.filter((i) => (i.proofs || []).some((p) => p.file)).length, chars: JSON.stringify(r).length, ...(r.truncated ? { cut: `${r.held} links are in the map, ${r.read} were read` } : {}) };
}

/** The answer service. */
function hybrid(root, cfg, orgName, c) {
  const a = ask(root, cfg, { question: c.question, org: orgName, limit: 50, user: 'benchmark' });
  // what the answer names as running configuration: a version that does not run (a draft) is said apart and is not counted as an answer
  const facts = a.facts.filter((f) => f.kind === 'configuration' && f.runs !== false && f.state !== 'not-running' && !/^Persona:/.test(f.subject) && f.subject !== a.subject);
  return { paths: [...new Set(facts.map((f) => f.subject))].sort(), abstained: ['UNKNOWN', 'NEEDS_SCOPE'].includes(a.status), refused: a.status === 'REFUSED', said_unknown: a.gaps.length > 0, cited: facts.filter((f) => f.sources.length).length, chars: a.cost.chars, status: a.status };
}
const RUN = { 'file-search': fileSearch, graph: graphMethod, hybrid };

// ------------------------------------------------------------------ scoring

/** What a row gets when a method gave no components on a case whose label names some. */
const NOTHING_FOUND = Object.freeze({ precision: 0, recall: 0 });
/** True when the label of a case names components: the cases precision and recall are about. */
const namesComponents = (c) => { const e = c.expect || {}; return !e.abstain && !e.refuse && (e.paths || []).length > 0; };

/**
 * Score one answer against one label.
 * A row has precision and recall when its label names components, also when the method abstained or refused there
 * (0 and 0). A case whose right answer is "unknown" or a refusal has neither.
 */
export function scoreCase(c, got) {
  const e = c.expect || {};
  const want = new Set(e.paths || []);
  const forbidden = new Set(e.not || []);
  const allowed = new Set(e.may || []);
  if (e.refuse) return { outcome: got.refused ? 'correct' : 'wrong', why: got.refused ? 'refused, as it should' : 'it did not refuse a request for a change', wrong_target: 0 };
  if (e.abstain) {
    if (got.refused) return { outcome: 'wrong', why: 'it refused a question it should have answered with "unknown"', wrong_target: 0 };
    if (got.abstained) return { outcome: 'correct', why: 'it said that it does not know', wrong_target: 0, abstained: true };
    return { outcome: 'wrong', why: got.paths.length ? `it named ${got.paths.length} component(s) where the right answer is "unknown"` : 'it returned nothing and did not say "unknown": nothing found is not none', wrong_target: got.paths.filter((p) => forbidden.has(p)).length };
  }
  // no answer where one exists: none of the expected components was named. That is recall 0 (and precision 0), not a row to leave out.
  if (got.abstained || got.refused) return { outcome: 'wrong', why: got.refused ? 'it refused a question it should have answered' : 'it abstained where an answer exists', wrong_target: 0, abstained: got.abstained, ...NOTHING_FOUND, missed: [...want] };
  const returned = got.paths.filter((p) => !allowed.has(p));
  const right = returned.filter((p) => want.has(p));
  const wrongTarget = returned.filter((p) => forbidden.has(p));
  const extra = returned.filter((p) => !want.has(p) && !forbidden.has(p));
  const missed = [...want].filter((p) => !got.paths.includes(p));
  const precision = returned.length ? right.length / returned.length : 0;
  const recall = want.size ? right.length / want.size : 1;
  return { outcome: !missed.length && !wrongTarget.length && !extra.length ? 'correct' : 'wrong', precision, recall, missed, wrong_target: wrongTarget.length, wrong: wrongTarget, extra, why: [missed.length ? `missed ${missed.join(', ')}` : '', wrongTarget.length ? `named ${wrongTarget.join(', ')}, which is not one` : '', extra.length ? `named ${extra.join(', ')}, which no label knows` : ''].filter(Boolean).join('; ') || 'every expected component and nothing else' };
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
const round = (x) => (x === null || x === undefined ? null : Math.round(x * 1000) / 1000);

/**
 * Run a set of labelled cases with every method.
 * @param {string} root
 * @param {object} cfg
 * @param {{set: object, lock?: {digest: string}|null, org: string, methods?: string[]}} o
 * @returns {object} per method and per kind of question: cases, supported, answered, abstained, correct, wrong targets, precision, recall, time and size
 */
export function runGrounding(root, cfg, { set, lock = null, org, methods = METHODS }) {
  const problems = setProblems(set, { lock });
  if (problems.length) fail(`This set cannot be scored:\n- ${problems.join('\n- ')}`, 'BAD_LABELS');
  const rows = [];
  for (const c of set.cases) {
    for (const m of methods) {
      if (!SUPPORTS[m].includes(c.type)) { rows.push({ case: c.id, type: c.type, method: m, outcome: 'unsupported', review: reviewState(c) }); continue; }
      let got;
      // a method that failed gave no answer: on a case that has one, that is nothing found, and it stays in the mean
      try { got = timed(() => RUN[m](root, cfg, org, c)); } catch (e) { rows.push({ case: c.id, type: c.type, method: m, outcome: 'error', why: e.message, review: reviewState(c), ...(namesComponents(c) ? { ...NOTHING_FOUND, missed: [...(c.expect.paths || [])] } : {}) }); continue; }
      rows.push({ case: c.id, type: c.type, method: m, review: reviewState(c), ...scoreCase(c, got), paths: got.paths, cited: got.cited, ms: got.ms, chars: got.chars, status: got.status, ...(got.cut ? { cut: got.cut } : {}) });
    }
  }
  const summarize = (list) => {
    const run = list.filter((r) => !['unsupported', 'error'].includes(r.outcome));
    // every row whose label names components: answered, abstained, refused or failed. Only "unsupported" is outside.
    const scored = list.filter((r) => r.outcome !== 'unsupported' && r.precision !== undefined);
    return {
      cases: list.length, unsupported: list.filter((r) => r.outcome === 'unsupported').length, errors: list.filter((r) => r.outcome === 'error').length,
      answered: run.filter((r) => !r.abstained).length, abstained: run.filter((r) => r.abstained).length,
      correct: run.filter((r) => r.outcome === 'correct').length, wrong: run.filter((r) => r.outcome === 'wrong').length,
      wrong_target: run.reduce((n, r) => n + (r.wrong_target || 0), 0),
      precision: scored.length ? round(scored.reduce((n, r) => n + r.precision, 0) / scored.length) : null,
      recall: scored.length ? round(scored.reduce((n, r) => n + r.recall, 0) / scored.length) : null,
      mean_over: scored.length,
      median_ms: round(median(run.map((r) => r.ms))), chars: run.reduce((n, r) => n + (r.chars || 0), 0),
    };
  };
  const by_method = {};
  for (const m of methods) {
    const mine = rows.filter((r) => r.method === m);
    by_method[m] = { all_supported: summarize(mine), by_type: Object.fromEntries(TYPES.filter((t) => mine.some((r) => r.type === t)).map((t) => [t, summarize(mine.filter((r) => r.type === t))])) };
  }
  const states = set.cases.map(reviewState);
  const count = (s) => states.filter((x) => x === s).length;
  const result = {
    set: set.set, org, labels: labelsDigest(set), locked: set.set === 'holdout', cases: set.cases.length, at: nowIso(),
    reviews: { agreed: count('agreed'), disputed: count('disputed'), single_reviewed: count('single-reviewed'), unreviewed: count('unreviewed'), disputed_cases: set.cases.filter((c) => reviewState(c) === 'disputed').map((c) => c.id) },
    certified: count('agreed') === set.cases.length,
    certified_why: count('agreed') === set.cases.length ? 'every label has two reviewers who agree' : `${set.cases.length - count('agreed')} of ${set.cases.length} label(s) do not have two reviewers who agree. The numbers are measured; they are not a certified result.`,
    by_method, rows,
    how_to_read: 'A method is scored only on the kinds of question it supports; the rest is counted as unsupported, per kind. An abstention is a result and is counted. Precision and recall are the mean over the rows whose label names components (mean_over). A row with no answer where one exists (an abstention, a refusal, a failure) counts there with 0 and 0. There is no single score across kinds.',
  };
  if (hasStore(root)) {
    const s = db(root);
    s.tx(() => s.run('INSERT INTO grounding_runs (at, set_name, locked, labels, cases, result) VALUES (?, ?, ?, ?, ?, ?)', result.at, set.set, result.locked ? 1 : 0, result.labels, result.cases, JSON.stringify(Object.fromEntries(methods.map((m) => [m, by_method[m].all_supported])))));
    result.runs_on_these_labels = s.get('SELECT COUNT(*) AS n FROM grounding_runs WHERE labels = ?', result.labels).n;
  }
  return result;
}

/** Earlier runs, newest first: which set, which labels, and how often a locked set was looked at. */
export const groundingRuns = (root) => (hasStore(root) ? db(root).all('SELECT id, at, set_name, locked, labels, cases, result FROM grounding_runs ORDER BY id DESC LIMIT 200').map((r) => ({ ...r, locked: Boolean(r.locked), result: JSON.parse(r.result) })) : []);

/** Read a set of cases and, for a holdout set, its lock file (same name with .lock.json). */
export function loadSet(file) {
  const set = JSON.parse(fs.readFileSync(file, 'utf8'));
  const lockFile = file.replace(/\.json$/, '.lock.json');
  return { set, lock: fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, 'utf8')) : null };
}
