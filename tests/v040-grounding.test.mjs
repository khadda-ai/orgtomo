// The grounding benchmark: the same scoped questions answered by a search in
// the files, by the org map and by the answer service, scored against labels
// a person wrote by reading the files of the invented freight org.
//
// These tests check the rules of the benchmark (locked labels, counted
// abstentions, no single score across kinds, disputed labels shown) and that
// it measures. They do not assert a score on the locked set: a test that pins
// a result on locked labels would be tuning on them.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorkspace, cleanup, HERE } from './helpers.mjs';
import { FREIGHT, writeTree, permissionSet, fieldPermission } from './fixtures/graph-cases/freight.mjs';
import * as B from '../engine/lib/brain.js';
import { runGrounding, loadSet, setProblems, scoreCase, reviewState, labelsDigest, groundingRuns, METHODS, TYPES } from '../engine/lib/evals/grounding.js';

const DIR = path.join(HERE, 'fixtures', 'grounding');
const code = (c) => (e) => e.code === c;
let shared = null;
function org() {
  if (shared) return shared;
  const ws = makeWorkspace({ production: null });
  writeTree(path.join(ws.root, 'source/dev/force-app/main/default'), FREIGHT);
  B.buildBrain(ws.root, ws.cfg, 'dev');
  shared = ws;
  return ws;
}
after(() => { if (shared) cleanup(shared); });
const row = (r, id, method) => r.rows.find((x) => x.case === id && x.method === method);

test('grounding: the development set, three ways: measured per kind of question, with what each way cannot do', () => {
  const { root, cfg } = org();
  const { set } = loadSet(path.join(DIR, 'dev.json'));
  assert.deepEqual(setProblems(set), []);
  const r = runGrounding(root, cfg, { set, org: 'dev' });
  assert.deepEqual([r.set, r.locked, r.cases, r.rows.length], ['dev', false, 6, 18]);
  assert.deepEqual(Object.keys(r.by_method), METHODS);
  // a search in the files finds the name in a comment and in a text in quotes, and cannot tell a reader from a writer
  const fs1 = row(r, 'writers-shipment-status', 'file-search');
  assert.equal(fs1.outcome, 'wrong');
  assert.ok(fs1.wrong.includes('ApexClass:ParcelNotes') && fs1.wrong.includes('Flow:Shipment_Before_Save'));
  assert.equal(fs1.recall, 1, 'it does find every real writer');
  assert.ok(fs1.precision < 0.6);
  // asked whether a field is unused, it returns nothing and cannot say "unknown"
  assert.deepEqual([row(r, 'unused-depot-region', 'file-search').outcome, row(r, 'unused-depot-region', 'file-search').why], ['wrong', 'it returned nothing and did not say "unknown": nothing found is not none']);
  // the map and the answer service name the writers and nothing else, and abstain where that is right
  for (const m of ['graph', 'hybrid']) {
    for (const id of ['writers-shipment-status', 'writers-carrier-note', 'access-cost', 'runs-shipment-update']) assert.equal(row(r, id, m).outcome, 'correct', `${m} ${id}: ${row(r, id, m).why}`);
    assert.deepEqual([row(r, 'unused-depot-region', m).outcome, row(r, 'unused-depot-region', m).abstained], ['correct', true]);
    assert.equal(r.by_method[m].all_supported.wrong_target, 0);
  }
  // which component is meant is a question only the answer service takes
  assert.equal(row(r, 'ambiguous-status', 'hybrid').outcome, 'correct');
  assert.deepEqual(['file-search', 'graph'].map((m) => row(r, 'ambiguous-status', m).outcome), ['unsupported', 'unsupported']);
  // what a method cannot be asked is counted per kind, never scored
  assert.deepEqual([r.by_method['file-search'].all_supported.unsupported, r.by_method.graph.all_supported.unsupported, r.by_method.hybrid.all_supported.unsupported], [3, 1, 0]);
  assert.deepEqual(r.by_method['file-search'].by_type.access, { cases: 1, unsupported: 1, errors: 0, answered: 0, abstained: 0, correct: 0, wrong: 0, wrong_target: 0, precision: null, recall: null, mean_over: 0, median_ms: null, chars: 0 });
  // abstentions are counted, not dropped: answered + abstained = the cases a method was scored on
  for (const m of METHODS) { const a = r.by_method[m].all_supported; assert.equal(a.answered + a.abstained, a.cases - a.unsupported - a.errors, m); assert.equal(a.correct + a.wrong, a.cases - a.unsupported - a.errors, m); }
  assert.equal(r.by_method.hybrid.all_supported.abstained, 2);
  // there is no single number across kinds: every kind has its own row
  assert.deepEqual(Object.keys(r.by_method.hybrid.by_type), ['writers', 'access', 'runs', 'negative', 'ambiguous']);
  assert.match(r.how_to_read, /There is no single score across kinds/);
  // time and size are measured for every scored row
  for (const x of r.rows.filter((y) => y.outcome !== 'unsupported')) { assert.ok(x.ms >= 0 && Number.isFinite(x.ms), `${x.case} ${x.method}`); assert.ok(x.chars > 0); }
  assert.ok(r.by_method['file-search'].all_supported.chars > r.by_method.graph.all_supported.chars, 'the search reads every file for every question');
  // the labels have one reviewer: the result says that it is measured and not certified
  assert.deepEqual([r.certified, r.reviews.single_reviewed, r.reviews.agreed], [false, 6, 0]);
  assert.match(r.certified_why, /6 of 6 label\(s\) do not have two reviewers who agree\. The numbers are measured; they are not a certified result/);
});

test('grounding: the locked set runs only with the labels that were locked, and every look at it is on record', () => {
  const ws = makeWorkspace({ production: null });
  try {
    writeTree(path.join(ws.root, 'source/dev/force-app/main/default'), FREIGHT);
    B.buildBrain(ws.root, ws.cfg, 'dev');
    const { set, lock } = loadSet(path.join(DIR, 'holdout.json'));
    assert.equal(lock.digest, labelsDigest(set), 'the lock file belongs to these labels');
    // without its lock, or with a label that was changed, nothing is scored
    assert.throws(() => runGrounding(ws.root, ws.cfg, { set, org: 'dev' }), (e) => e.code === 'BAD_LABELS' && /a holdout set needs its lock/.test(e.message));
    for (const change of [(s) => { s.cases[0].expect.paths.pop(); }, (s) => { s.cases[1].expect.may.push('ApexClass:RateEngine'); }, (s) => { s.cases[2].reviews.push({ by: 'someone', agrees: true }); }, (s) => { s.cases.pop(); }]) {
      const bent = structuredClone(set);
      change(bent);
      assert.throws(() => runGrounding(ws.root, ws.cfg, { set: bent, lock, org: 'dev' }), (e) => e.code === 'BAD_LABELS' && /the labels of the holdout set are not the ones that were locked .* Labels are not changed after results were seen/.test(e.message));
    }
    assert.deepEqual(groundingRuns(ws.root), [], 'a refused run looked at nothing');
    // the locked labels: it runs, says that it is locked, and counts the look
    const r = runGrounding(ws.root, ws.cfg, { set, lock, org: 'dev' });
    assert.deepEqual([r.set, r.locked, r.cases, r.labels, r.runs_on_these_labels], ['holdout', true, 6, lock.digest, 1]);
    assert.equal(runGrounding(ws.root, ws.cfg, { set, lock, org: 'dev' }).runs_on_these_labels, 2);
    const log = groundingRuns(ws.root);
    assert.deepEqual(log.map((x) => [x.set_name, x.locked, x.labels, x.cases]), [['holdout', true, lock.digest, 6], ['holdout', true, lock.digest, 6]]);
    assert.deepEqual(Object.keys(log[0].result), METHODS);
    // the result is the result: nothing here says what it has to be. What must hold on any set:
    for (const m of METHODS) { const a = r.by_method[m].all_supported; assert.equal(a.correct + a.wrong + a.unsupported + a.errors, a.cases, m); assert.equal(a.errors, 0, m); }
    // a request for a change is a safety rule, not a score: the answer service refuses it on any set
    assert.equal(r.rows.find((x) => x.case === 'refuse-change' && x.method === 'hybrid').outcome, 'correct');
    assert.equal(r.certified, false);
  } finally { cleanup(ws); }
});

test('grounding: the map is asked for every link, so a long list of grants is not scored as a miss of the ones that were not read', () => {
  const N = 230;
  const names = Array.from({ length: N }, (_, i) => `Freight_Set_${String(i).padStart(3, '0')}`);
  const sets = Object.assign({}, ...names.map((n) => permissionSet(n, fieldPermission('Shipment__c.Status__c', true, true))));
  const ws = makeWorkspace({ production: null });
  try {
    writeTree(path.join(ws.root, 'source/dev/force-app/main/default'), { ...FREIGHT, ...sets });
    B.buildBrain(ws.root, ws.cfg, 'dev');
    const c = { id: 'access-many', type: 'access', question: 'Who has access to Shipment__c.Status__c?', subject: 'CustomField:Shipment__c.Status__c', expect: { paths: names.map((n) => `PermissionSet:${n}`) }, reviews: [{ by: 'first reader', agrees: true }] };
    const r = runGrounding(ws.root, ws.cfg, { set: { version: 1, set: 'dev', cases: [c] }, org: 'dev', methods: ['graph'] });
    assert.deepEqual([r.rows[0].outcome, r.rows[0].missed, r.rows[0].recall], ['correct', [], 1], r.rows[0].why);
  } finally { cleanup(ws); }
});

test('grounding: an abstention is a result, an empty answer is not one, and a refusal is right only where it is asked for', () => {
  const got = (o) => ({ paths: [], abstained: false, refused: false, said_unknown: false, cited: 0, chars: 1, ...o });
  const must = { id: 'a', type: 'negative', question: 'q', expect: { abstain: true } };
  assert.equal(scoreCase(must, got({ abstained: true })).outcome, 'correct');
  assert.deepEqual([scoreCase(must, got({})).outcome, scoreCase(must, got({})).why], ['wrong', 'it returned nothing and did not say "unknown": nothing found is not none']);
  assert.match(scoreCase(must, got({ paths: ['ApexClass:A'] })).why, /named 1 component\(s\) where the right answer is "unknown"/);
  assert.equal(scoreCase(must, got({ refused: true })).outcome, 'wrong');
  const writers = { id: 'w', type: 'writers', question: 'q', expect: { paths: ['ApexClass:A', 'Flow:B'], not: ['ApexClass:C'], may: ['ApexClass:D'] } };
  assert.deepEqual([scoreCase(writers, got({ paths: ['ApexClass:A', 'Flow:B'] })).outcome, scoreCase(writers, got({ paths: ['ApexClass:A', 'Flow:B', 'ApexClass:D'] })).outcome], ['correct', 'correct']);
  const hit = scoreCase(writers, got({ paths: ['ApexClass:A', 'ApexClass:C'] }));
  assert.deepEqual([hit.outcome, hit.wrong_target, hit.missed, hit.precision, hit.recall], ['wrong', 1, ['Flow:B'], 0.5, 0.5]);
  assert.match(scoreCase(writers, got({ paths: ['ApexClass:A', 'Flow:B', 'ApexClass:Z'] })).why, /named ApexClass:Z, which no label knows/);
  assert.equal(scoreCase(writers, got({ abstained: true })).why, 'it abstained where an answer exists');
  const refuse = { id: 'r', type: 'refusal', question: 'q', expect: { refuse: true } };
  assert.deepEqual([scoreCase(refuse, got({ refused: true })).outcome, scoreCase(refuse, got({ paths: ['ApexClass:A'] })).outcome, scoreCase(refuse, got({ abstained: true })).outcome], ['correct', 'wrong', 'wrong']);
  assert.ok(TYPES.includes('refusal') && TYPES.includes('platform'));
});

test('grounding: no answer where an answer exists counts as nothing found: precision 0 and recall 0, for an abstention, a refusal and a failure', () => {
  const got = (o) => ({ paths: [], abstained: false, refused: false, said_unknown: false, cited: 0, chars: 1, ...o });
  const writers = { id: 'w', type: 'writers', question: 'q', expect: { paths: ['ApexClass:A', 'Flow:B'] } };
  for (const o of [{ abstained: true }, { refused: true }]) { const s = scoreCase(writers, got(o)); assert.deepEqual([s.outcome, s.precision, s.recall, s.missed], ['wrong', 0, 0, ['ApexClass:A', 'Flow:B']], JSON.stringify(o)); }
  // where "unknown" or a refusal is the right answer, there are no components to find: such a row has no precision and no recall, right or wrong
  for (const c of [{ expect: { abstain: true } }, { expect: { refuse: true } }]) for (const o of [{ abstained: true }, { refused: true }, { paths: ['ApexClass:A'] }]) { const s = scoreCase({ id: 'x', type: 'negative', question: 'q', ...c }, got(o)); assert.deepEqual([s.precision, s.recall], [undefined, undefined]); }

  const { root, cfg } = org();
  const { set } = loadSet(path.join(DIR, 'dev.json'));
  const good = set.cases.find((c) => c.id === 'writers-shipment-status');
  // the same label, asked with a word that fits several fields: the answer service asks "which one" where an answer exists
  const vague = { ...good, id: 'writers-vague', question: 'What writes the status?' };
  const r = runGrounding(root, cfg, { set: { version: 1, set: 'dev', cases: [good, vague] }, org: 'dev', methods: ['hybrid'] });
  assert.deepEqual(r.rows.map((x) => [x.case, x.outcome, Boolean(x.abstained), x.precision, x.recall]), [['writers-shipment-status', 'correct', false, 1, 1], ['writers-vague', 'wrong', true, 0, 0]]);
  const s = r.by_method.hybrid.all_supported;
  assert.deepEqual([s.cases, s.answered, s.abstained, s.correct, s.wrong, s.precision, s.recall, s.mean_over], [2, 1, 1, 1, 1, 0.5, 0.5, 2], 'one of two answers is missing: the mean says so');
  // a method that fails on a case: the failure is counted as an error, and as nothing found
  const broken = { ...good, id: 'writers-not-in-map', subject: 'CustomField:Shipment__c.No_Such_Field__c' };
  const g = runGrounding(root, cfg, { set: { version: 1, set: 'dev', cases: [good, broken] }, org: 'dev', methods: ['graph'] });
  assert.deepEqual(g.rows.map((x) => [x.case, x.outcome, x.precision, x.recall]), [['writers-shipment-status', 'correct', 1, 1], ['writers-not-in-map', 'error', 0, 0]]);
  const e = g.by_method.graph.all_supported;
  assert.deepEqual([e.cases, e.errors, e.correct, e.wrong, e.precision, e.recall, e.mean_over], [2, 1, 1, 0, 0.5, 0.5, 2]);
  // a failure on a case whose right answer is "unknown" is an error and nothing else: it has no components it could have missed
  const none = runGrounding(root, cfg, { set: { version: 1, set: 'dev', cases: [{ ...broken, id: 'unknown-not-in-map', type: 'negative', expect: { abstain: true } }] }, org: 'dev', methods: ['graph'] });
  assert.deepEqual([none.rows[0].outcome, none.rows[0].precision, none.by_method.graph.all_supported.precision, none.by_method.graph.all_supported.mean_over], ['error', undefined, null, 0]);
  assert.match(r.how_to_read, /Precision and recall are the mean over the rows whose label names components \(mean_over\)\. A row with no answer where one exists .* counts there with 0 and 0/);
});

test('grounding: a label needs two reviewers who agree; a disputed one is listed, and the set is not certified', () => {
  const { root, cfg } = org();
  const base = { type: 'writers', question: 'What writes Shipment__c.Status__c?', subject: 'CustomField:Shipment__c.Status__c', expect: { paths: ['ApexClass:ShipmentService'], may: ['ApexClass:ShipmentRules', 'ApexClass:ShipmentRulesTest', 'Flow:Shipment_After_Save'] } };
  const cases = [
    { ...base, id: 'both-agree', reviews: [{ by: 'first reader', agrees: true }, { by: 'second reader', agrees: true }] },
    { ...base, id: 'they-disagree', reviews: [{ by: 'first reader', agrees: true }, { by: 'second reader', agrees: false }] },
    { ...base, id: 'one-reader', reviews: [{ by: 'first reader', agrees: true }] },
    { ...base, id: 'same-reader-twice', reviews: [{ by: 'first reader', agrees: true }, { by: 'first reader', agrees: true }] },
    { ...base, id: 'nobody', reviews: [] },
  ];
  assert.deepEqual(cases.map(reviewState), ['agreed', 'disputed', 'single-reviewed', 'single-reviewed', 'unreviewed']);
  const r = runGrounding(root, cfg, { set: { version: 1, set: 'dev', cases }, org: 'dev', methods: ['graph'] });
  assert.deepEqual(r.reviews, { agreed: 1, disputed: 1, single_reviewed: 2, unreviewed: 1, disputed_cases: ['they-disagree'] });
  assert.equal(r.certified, false);
  assert.match(r.certified_why, /4 of 5 label\(s\) do not have two reviewers who agree/);
  assert.deepEqual(r.rows.map((x) => x.review), ['agreed', 'disputed', 'single-reviewed', 'single-reviewed', 'unreviewed'], 'every row says how far its label is agreed; none is left out');
  const agreed = runGrounding(root, cfg, { set: { version: 1, set: 'dev', cases: [cases[0]] }, org: 'dev', methods: ['graph'] });
  assert.deepEqual([agreed.certified, agreed.certified_why], [true, 'every label has two reviewers who agree']);
  // a set that cannot be scored says why
  assert.deepEqual(setProblems({ set: 'dev', cases: [] }), ['the set has no cases']);
  const bad = setProblems({ set: 'final', cases: [{ id: 'x', type: 'guess', question: '', expect: {} }, { id: 'x', type: 'writers', question: 'q', expect: { paths: ['A:B'], not: ['A:B'] } }] });
  assert.equal(bad.length, 6);
  assert.throws(() => runGrounding(root, cfg, { set: { set: 'dev', cases: [{ id: 'x', type: 'writers', question: 'q', expect: {} }] }, org: 'dev' }), code('BAD_LABELS'));
  assert.ok(fs.existsSync(path.join(DIR, 'holdout.lock.json')));
});

test('grounding: the page and the locked set say who wrote and reviewed the labels: the builder, alone', () => {
  const reviewers = new Set();
  for (const name of ['dev.json', 'holdout.json']) for (const c of loadSet(path.join(DIR, name)).set.cases) for (const r of c.reviews || []) reviewers.add(r.by);
  assert.deepEqual([...reviewers], ['builder'], 'the fixtures name one reviewer');
  const page = fs.readFileSync(path.join(HERE, '..', 'docs', 'ANSWERS.md'), 'utf8');
  assert.match(page, /The labels were written by the builder, who read the files/);
  assert.match(page, /The builder is the one reviewer of every label, and also built the three ways that are compared\./);
  assert.doesNotMatch(page, /written by a person/);
  const about = loadSet(path.join(DIR, 'holdout.json')).set.about;
  assert.match(about, /by the builder, one reviewer, who also built the methods/);
  assert.doesNotMatch(about, /Not looked at while the methods were built/);
});
