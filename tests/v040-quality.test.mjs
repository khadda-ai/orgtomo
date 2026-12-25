// 0.4 testing: the engine derives which cases a change has to be tested with,
// checks that each one has its own observation, asks for the kind of probe the
// kind of change needs, does not accept a green that was never red, and holds
// the test run in a target org to the same standard as the one in the build org.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, fakeState, writeRaw, writeOut, claimReproFailure, HERE } from './helpers.mjs';
import { driver } from './fixtures/delivery.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import { deriveMatrix, matrixCoverage, requiredProbes, probeCoverage, manifestOf, manifestDelta, CASE_KINDS } from '../engine/lib/qamatrix.js';
import { assertClaim, listClaims, getClaim } from '../engine/lib/claims.js';
import { runJest, jestCommand, JEST_DEFAULT } from '../engine/lib/localtests.js';
import { HUMAN_ACTIONS } from '../engine/lib/human-actions.js';
import { listDecisions } from '../engine/lib/decisions.js';
import { loadConfig, setConfigValue } from '../engine/lib/config.js';
import { stringify } from '../engine/lib/yaml.js';
import { makeClient, JOURNEYS } from './fixtures/browser/journeys.mjs';
import { budgetStatus } from '../engine/lib/budget.js';
import { ticketUsage } from '../engine/lib/usage.js';
import { seedCase } from './fixtures/browser/world.mjs';

const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const SRC = 'source/dev/force-app/main/default';
const TCLS = `${SRC}/classes/CaseServiceTest.cls`;
const code = (c) => (e) => e.code === c;
const state = (ws) => JSON.parse(fs.readFileSync(ws.stateFile, 'utf8'));
const details = (r, gate) => (r.failed || []).find((f) => f.id === gate)?.details.join(' | ') || '';
const failedGates = (r) => (r.failed || []).map((f) => f.id);
const cli = (ws, ...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ws.root, encoding: 'utf8', env: { ...process.env } }); return { status: r.status, out: r.stdout, json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })() }; };
const say = (text) => text.split(' ');
// These tests hand in many reports that must fail. The limit of attempts per stage is raised so that the ticket does not stop for that reason.
const PATIENT = { pipeline: { attempts: { max: 50 } } };

/** Give the build org and the test org a test user "SupportRep" (a second login of the stand-in org). */
function withRep(ws) {
  const orgs = loadConfig(ws.root).orgs;
  orgs.orgs.dev.personas = { SupportRep: { alias: 't-dev-rep' } };
  orgs.orgs.uat.personas = { SupportRep: { alias: 't-uat-rep' } };
  fs.writeFileSync(path.join(ws.root, 'orgtomo.config', 'orgs.yaml'), stringify(orgs));
  ws.cfg = loadConfig(ws.root);
  const st = state(ws);
  fs.writeFileSync(ws.stateFile, JSON.stringify({ ...st, orgs: { ...st.orgs, 't-dev-rep': st.orgs['t-dev'], 't-uat-rep': st.orgs['t-uat'] }, usernames: { 't-dev-rep': 'support.rep@example.test', 't-uat-rep': 'support.rep@example.test' } }));
  return ws;
}
/** A ticket with an understanding and a plan on file (nothing submitted): enough to derive its matrix. */
function described(ws, key, { type = 'bug', reportedAs = null, risk = 'medium', acceptance, nonGoals = [], components, effects = [] }) {
  T.openTicket(ws.root, ws.cfg, { key });
  T.importTicket(ws.root, ws.cfg, key, { title: 'Escalation reason on cases', type, description: 'The reason of a case is set for the wrong cases.', acceptance_criteria: acceptance.map(({ id, text }) => ({ id, text })), source: { tool: 'tracker-read', fetched_at: '2026-11-19T10:00:00Z' }, ...(reportedAs ? { reported_as: reportedAs } : {}) }, { actor: 'lead' });
  writeRaw(ws, key, '01-understanding', { key, acceptance_criteria: acceptance.map((a) => ({ ...a, source: 'ticket' })), non_goals: nonGoals, risk, affected: components.map((c) => ({ component: c.ref, change: c.change })) });
  writeRaw(ws, key, '03-plan', { key, components, effects, tests: [] });
  return deriveMatrix(ws.root, ws.cfg, key);
}
const kindsOf = (m, ac) => m.rows.filter((r) => r.acceptance === ac).map((r) => r.kind);
/** A bug ticket built and waiting for its test report. */
function built(ws, key, opts = {}) {
  const d = driver(ws, key, { type: 'bug', ...opts });
  d.open(); d.understand(); d.repro(opts.reportedAs ? { persona: opts.reportedAs } : {}); d.plan(); d.build();
  return d;
}

// ------------------------------------------------------------------ the matrix

test('matrix: the cases a change needs are derived from the ticket, and each row says why it is there', () => {
  const ws = withRep(makeWorkspace());
  const { root, cfg } = ws;
  try {
    const AC = [{ id: 'AC1', text: 'Only High priority cases get reason Auto.' }, { id: 'AC2', text: 'A case that is older than 30 days keeps its reason.' }];
    // a risky change to automation that sends mail, reported by one kind of user, with something declared out of scope
    const big = described(ws, 'QAM-1', { reportedAs: 'SupportRep', risk: 'high', acceptance: AC, nonGoals: ['Closed cases are not touched.'],
      components: [{ ref: 'ApexTrigger:CaseTrigger', change: 'modify' }, { ref: 'Flow:Case_AfterSave_Notify_Owner', change: 'modify' }, { ref: 'ApexClass:CaseServiceTest', change: 'modify' }], effects: [{ kind: 'email', to: 'the owner of the case' }] });
    for (const ac of ['AC1', 'AC2']) assert.deepEqual(kindsOf(big, ac), ['positive', 'negative', 'boundary', 'denied', 'repeat', 'rollback'], ac);
    assert.deepEqual(big.rows.filter((r) => !r.acceptance).map((r) => r.kind), ['bulk', 'preserved']);
    assert.ok(big.rows.every((r) => CASE_KINDS.includes(r.kind) && r.why.length > 15 && /^M[0-9]+$/.test(r.id)));
    assert.equal(big.rows.find((r) => r.kind === 'denied').persona, 'SupportRep', 'the refused case is about the user of the ticket');
    assert.match(big.rows.find((r) => r.kind === 'boundary' && r.acceptance === 'AC2').why, /names an edge \("older"\)/);
    assert.match(big.rows.find((r) => r.kind === 'repeat').why, /sends or starts something: saving the same record again must not do it twice/);
    assert.match(big.rows.find((r) => r.kind === 'preserved').why, /out of scope, so it must not change: Closed cases are not touched\./);
    assert.deepEqual(big.basis, { types: ['ApexTrigger', 'Flow'], effects: ['email'], personas: ['SupportRep'], automation: true, access: false });
    assert.equal(big.risk, 'high');

    // a label on a field, low risk: the asked behaviour, nothing more
    const small = described(ws, 'QAM-2', { type: 'config', risk: 'low', acceptance: [AC[0]], components: [{ ref: 'CustomField:Case.Escalation_Reason__c', change: 'modify' }] });
    assert.deepEqual(small.rows.map((r) => r.kind), ['positive']);
    // a validation rule: what it lets through, what it stops, and the edge of its condition
    const rule = described(ws, 'QAM-3', { type: 'config', acceptance: [AC[0]], components: [{ ref: 'ValidationRule:Case.Reason_Needs_Priority', change: 'create' }] });
    assert.deepEqual(rule.rows.map((r) => r.kind), ['positive', 'negative', 'boundary']);
    // a permission set: a user without the right is still refused
    const grant = described(ws, 'QAM-4', { type: 'config', acceptance: [AC[0]], components: [{ ref: 'PermissionSet:Case_Escalation', change: 'modify' }] });
    assert.deepEqual(grant.rows.map((r) => r.kind), ['positive', 'denied']);
    assert.match(grant.rows[1].why, /access changes: a user without the right must still be refused/);
    // a change that deletes records: a failure half-way leaves nothing half-done
    const del = described(ws, 'QAM-5', { acceptance: [AC[0]], components: [{ ref: 'ApexClass:CaseService', change: 'modify' }], effects: [{ kind: 'record-delete', what: 'old escalation notes' }] });
    assert.ok(kindsOf(del, 'AC1').includes('rollback'));

    // the matrix follows the ticket: another requirement, another matrix; the same ticket, the same matrix
    assert.equal(deriveMatrix(root, cfg, 'QAM-1').digest, big.digest);
    assert.notEqual(small.digest, rule.digest);
    // ... and it is kept with the ticket, for the Tester and the Reviewer
    const shown = cli(ws, 'qa', 'matrix', 'QAM-1');
    assert.equal(shown.status, 0, shown.out);
    assert.equal(shown.json.rows.length, 14);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws.L.ticketDir('QAM-1'), 'qa-matrix.json'), 'utf8')).digest, big.digest);
  } finally { cleanup(ws); }
});

test('matrix gate: a happy-path report, an invented check, a reused check and an unexplained gap do not pass', () => {
  const ws = withRep(makeWorkspace({ overrides: PATIENT }));
  const { root, cfg } = ws;
  try {
    const d = built(ws, 'QAG-1', { reportedAs: 'SupportRep' });
    const rows = deriveMatrix(root, cfg, 'QAG-1').rows;
    assert.deepEqual(rows.map((r) => r.kind), ['positive', 'negative', 'boundary', 'denied', 'repeat', 'bulk']);
    const row = (kind) => rows.find((r) => r.kind === kind).id;
    const entry = (q, kind) => q.matrix.find((x) => x.row === row(kind));

    // 1. only the happy path: the report maps one case and says pass
    let r = d.test({ expectPass: false, mutate: (q) => { q.matrix = q.matrix.filter((x) => x.row === row('positive')); } });
    assert.equal(r.passed, false);
    let why = details(r, 'qa-matrix');
    for (const kind of ['negative', 'boundary', 'denied', 'repeat', 'bulk']) assert.match(why, new RegExp(`${row(kind)} \\((AC1, )?${kind}\\): .*Not covered: the report says nothing about this case`), kind);
    assert.doesNotMatch(why, new RegExp(`${row('positive')} \\(AC1, positive\\)`));
    assert.equal(T.loadTicket(root, 'QAG-1').stage, 'test', 'a report that does not pass its gates does not move the ticket');
    // what is covered and what is not is on file for the Reviewer, whatever the verdict
    const kept = JSON.parse(fs.readFileSync(path.join(ws.L.ticketDir('QAG-1'), 'qa-coverage-dev.json'), 'utf8'));
    assert.deepEqual(kept.rows.map((x) => x.status), ['covered', 'missing', 'missing', 'missing', 'missing', 'missing']);
    const seen = cli(ws, 'qa', 'coverage', 'QAG-1');
    assert.deepEqual(seen.json.not_covered, rows.slice(1).map((x) => x.id));

    // 2. a check that was never made, and one check that is said to show two cases
    r = d.test({ expectPass: false, mutate: (q) => { entry(q, 'negative').check = 'CL-999'; entry(q, 'boundary').check = entry(q, 'positive').check; } });
    why = details(r, 'qa-matrix');
    assert.match(why, new RegExp(`${row('negative')} \\(AC1, negative\\).*Not covered: CL-999 is not a check the engine made`));
    assert.match(why, new RegExp(`${row('boundary')} \\(AC1, boundary\\).*already stands for ${row('positive')}\\. One check shows one case`));

    // 3. the refused user, "shown" with the administrator login
    r = d.test({ expectPass: false, mutate: (q) => {
      const admin = O.observeRecord(root, ws.cfg, { org: 'dev', object: 'Case', id: '500000000000099AAA', fields: ['Subject'], key: 'QAG-1', actor: 'tester' });
      entry(q, 'denied').check = assertClaim(root, 'QAG-1', { acceptance: 'AC1', subject: '500000000000099AAA', field: '@readable', operator: 'equals', expected: true, receipt: admin.evidence, org: 'dev' }, { actor: 'tester' }).id;
    } });
    assert.match(details(r, 'qa-matrix'), new RegExp(`${row('denied')} \\(AC1, denied\\).*was observed with the administrator login\\. A case about a user who is refused has to be observed as such a user`));

    // 4. setting a case aside: not without a reason, never the asked behaviour itself
    r = d.test({ expectPass: false, cover: { setAside: { boundary: 'n/a' } } });
    assert.match(details(r, 'qa-matrix'), new RegExp(`${row('boundary')} \\(boundary\\): to set a required case aside, say why in a full sentence`));
    r = d.test({ expectPass: false, cover: { setAside: { positive: 'The positive case is covered by the unit test of the class already.' } } });
    assert.match(details(r, 'qa-matrix'), new RegExp(`${row('positive')} \\(AC1, positive\\): the asked behaviour itself cannot be set aside`));
    r = d.test({ expectPass: false, mutate: (q) => q.matrix.push({ row: 'M99', check: q.matrix[0].check }) });
    assert.match(details(r, 'qa-matrix'), /M99 is not a row of the matrix of this ticket/);

    // 5. with a reason it passes, and the reason travels with the report
    const reason = 'Priority has only three fixed values in this org, so there is no edge between them to test.';
    r = d.test({ cover: { setAside: { boundary: reason } } });
    assert.equal(r.passed, true);
    assert.equal(T.loadTicket(root, 'QAG-1').stage, 'review');
    const m = manifestOf(root, 'QAG-1', 'dev');
    assert.deepEqual(m.omissions, [{ row: row('boundary'), kind: 'boundary', reason }]);
    assert.deepEqual(m.matrix.rows.map((x) => x.status), ['covered', 'covered', 'set-aside', 'covered', 'covered', 'covered']);
    assert.deepEqual(cli(ws, 'qa', 'coverage', 'QAG-1').json.set_aside, [{ row: row('boundary'), reason }]);
    const report = fs.readFileSync(path.join(ws.L.ticketDir('QAG-1'), 'verify-test.md'), 'utf8');
    assert.match(report, new RegExp(`${row('boundary')} \\(boundary\\) was set aside: Priority has only three fixed values`));

    // 6. a failing check does not cover its case (asked of the engine directly)
    const read = O.observeRecord(root, ws.cfg, { org: 'dev', object: 'Case', id: '500000000000077AAA', fields: ['Escalation_Reason__c'], key: 'QAG-1', actor: 'tester' });
    const bad = assertClaim(root, 'QAG-1', { subject: '500000000000077AAA', field: 'Escalation_Reason__c', operator: 'is_null', receipt: read.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(bad.outcome, 'FAIL');
    const cov = matrixCoverage(root, ws.cfg, 'QAG-1', { org: 'dev', matrix: [{ row: row('bulk'), check: bad.id }] });
    assert.deepEqual([cov.rows.find((x) => x.id === row('bulk')).status, cov.rows.find((x) => x.id === row('bulk')).note], ['failed', `the engine's check ${bad.id} says FAIL`]);
    assert.ok(cov.uncovered.some((x) => x.id === row('bulk')));
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ the right probe for the kind of change

test('probes: each kind of change names the kind of look it needs', () => {
  const need = (refs, effects = []) => requiredProbes(refs.map((ref) => ({ ref, change: 'modify' })), effects.map((kind) => ({ kind }))).map((p) => p.probe);
  // a trigger and a flow: the code alone, and what a real save leaves in the record
  assert.deepEqual(need(['ApexTrigger:CaseTrigger', 'Flow:Case_AfterSave_Notify_Owner']), ['apex', 'saved-record']);
  // a class that calls another system: also the answer that does not come
  assert.deepEqual(need(['ApexClass:CaseSyncService'], ['callout']), ['apex', 'callout-failure']);
  // a class that only selects: its tests
  assert.deepEqual(need(['ApexClass:CaseSelector']), ['apex']);
  // a component: its own tests and the real page
  assert.deepEqual(need(['LightningComponentBundle:casePanel']), ['jest', 'page']);
  // a validation rule: a save that is let through and one that is refused
  assert.deepEqual(need(['ValidationRule:Case.Reason_Needs_Priority']), ['saved-record']);
  // a grant: done as a user who has the right and as one who has not
  assert.deepEqual(need(['PermissionSet:Case_Escalation']), ['as-user']);
  assert.deepEqual(need(['ApexClass:CaseQueueable'], ['async']), ['apex', 'async-done']);
  // test classes and deletions ask for nothing by themselves
  assert.deepEqual(requiredProbes([{ ref: 'ApexClass:CaseServiceTest', change: 'modify' }, { ref: 'Flow:Old_Flow', change: 'delete' }]), []);
  assert.match(requiredProbes([{ ref: 'LightningComponentBundle:casePanel', change: 'modify' }])[1].why, /Jest runs the component alone; it cannot show what a save in Lightning does/);
});

test('probes: a unit test is not a saved record, Jest is not the page, the administrator is not the user', () => {
  const ws = withRep(makeWorkspace({ overrides: { pipeline: { ...PATIENT.pipeline, local_tests: { jest: [process.execPath, path.join(HERE, 'fixtures', 'fake-jest.mjs'), '--json', '--outputFile', '{out}'] } } } }));
  const { root } = ws;
  try {
    built(ws, 'PRB-1');
    const key = 'PRB-1';
    const run = O.apexTest(root, ws.cfg, { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'tester' });
    const unit = assertClaim(root, key, { acceptance: 'AC1', subject: 'CaseServiceTest.appliesEscalationInBulk', field: 'outcome', operator: 'equals', expected: 'pass', receipt: run.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(unit.outcome, 'PASS');
    const qa = { org: 'dev', results: [{ test: 'T1', covers: ['AC1'], outcome: 'pass', proof: [run.evidence], checks: [unit.id] }] };
    const probes = (refs, plan = {}) => Object.fromEntries(probeCoverage(root, key, qa, plan, refs.map((ref) => ({ ref, change: 'modify' }))).map((p) => [p.probe, p.ok]));

    // trigger + flow, with only the unit test on file
    assert.deepEqual(probes(['ApexTrigger:CaseTrigger', 'Flow:Case_AfterSave_Notify_Owner']), { apex: true, 'saved-record': false });
    // a record is saved and read back from the org
    fakeState(ws, { queries: { ...state(ws).queries, "FROM Case WHERE Id = '500000000000077AAA'": [{ attributes: { type: 'Case' }, Id: '500000000000077AAA', Escalation_Reason__c: 'Auto' }] } });
    const read = O.observeRecord(root, ws.cfg, { org: 'dev', object: 'Case', id: '500000000000077AAA', fields: ['Escalation_Reason__c'], key, actor: 'tester' });
    const saved = assertClaim(root, key, { acceptance: 'AC1', subject: '500000000000077AAA', field: 'Escalation_Reason__c', operator: 'equals', expected: 'Auto', receipt: read.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(probes(['ApexTrigger:CaseTrigger', 'Flow:Case_AfterSave_Notify_Owner'])['saved-record'], false, 'a check that the report does not name shows nothing for it');
    qa.results[0].checks.push(saved.id);
    assert.deepEqual(probes(['ApexTrigger:CaseTrigger', 'Flow:Case_AfterSave_Notify_Owner']), { apex: true, 'saved-record': true });
    assert.deepEqual(probes(['ValidationRule:Case.Reason_Needs_Priority']), { 'saved-record': true });

    // a component: no Jest run yet
    assert.deepEqual(probes(['LightningComponentBundle:casePanel']), { jest: false, page: false });
    const jest = runJest(root, ws.cfg, { key, actor: 'tester' });
    assert.equal(jest.ok, true);
    assert.deepEqual(jest.summary, { ran: 1, passed: 1, failed: 0, skipped: 0 });
    assert.equal(jest.methods[0].file, 'force-app/main/default/lwc/casePanel/__tests__/casePanel.test.js');
    const comp = assertClaim(root, key, { acceptance: 'AC1', subject: 'c-case-panel shows the reason of the case', field: 'outcome', operator: 'equals', expected: 'pass', receipt: jest.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(comp.outcome, 'PASS');
    // the Jest tests pass, and the page is still not shown: no journey with a read-back is on file
    assert.deepEqual(probes(['LightningComponentBundle:casePanel']), { jest: true, page: false });
    // the run is about the component whose tests it holds: another changed component is not covered by it
    assert.equal(probes(['LightningComponentBundle:otherThing']).jest, false);
    assert.equal(probes(['LightningComponentBundle:casePanel', 'LightningComponentBundle:otherThing']).jest, false, 'one of two changed components has no test in any run');
    // a run in which the only test of the changed component was skipped, and the test of another component passed, is a passing run
    // of the runner and shows nothing about the changed component
    const OTHER = 'force-app/main/default/lwc/otherThing/__tests__/otherThing.test.js';
    const PANEL = 'force-app/main/default/lwc/casePanel/__tests__/casePanel.test.js';
    fakeState(ws, { jest: { tests: [{ file: OTHER, name: 'c-other-thing shows the list', status: 'pending' }, { file: PANEL, name: 'c-case-panel shows the reason of the case', status: 'passed' }] } });
    const lopsided = runJest(root, ws.cfg, { key, actor: 'tester' });
    assert.deepEqual([lopsided.ok, lopsided.summary.passed, lopsided.summary.skipped], [true, 1, 1]);
    const note = probeCoverage(root, key, qa, {}, [{ ref: 'LightningComponentBundle:otherThing', change: 'modify' }]).find((p) => p.probe === 'jest');
    assert.equal(note.ok, false);
    assert.match(note.note, /No run since the build holds a passing test of otherThing with none of its tests skipped/);
    // its own test runs and passes: covered
    fakeState(ws, { jest: { tests: [{ file: OTHER, name: 'c-other-thing shows the list', status: 'passed' }] } });
    assert.equal(runJest(root, ws.cfg, { key, actor: 'tester' }).ok, true);
    assert.equal(probes(['LightningComponentBundle:casePanel', 'LightningComponentBundle:otherThing']).jest, true);
    fakeState(ws, { jest: {} });

    // a grant, looked at only with the administrator login
    assert.deepEqual(probes(['PermissionSet:Case_Escalation']), { 'as-user': false });
    const asRep = O.observeRecord(root, ws.cfg, { org: 'dev', object: 'Case', id: '500000000000077AAA', fields: ['Escalation_Reason__c'], key, actor: 'tester', persona: 'SupportRep' });
    qa.results[0].checks.push(assertClaim(root, key, { acceptance: 'AC1', subject: '500000000000077AAA', field: 'Escalation_Reason__c', operator: 'equals', expected: 'Auto', receipt: asRep.evidence, org: 'dev', persona: 'SupportRep' }, { actor: 'tester' }).id);
    assert.deepEqual(probes(['PermissionSet:Case_Escalation']), { 'as-user': true });

    // a callout: the plan has a test of the failure case, and the report has a checked result for it, or the probe is missing
    const plan = { effects: [{ kind: 'callout', to: 'the billing system' }], tests: [{ id: 'T1', kind: 'apex' }, { id: 'T5', kind: 'callout' }] };
    assert.deepEqual(probes(['ApexClass:CaseSyncService'], plan), { apex: true, 'callout-failure': false });
    qa.results.push({ test: 'T5', covers: ['AC1'], outcome: 'pass', proof: [run.evidence], checks: [] });
    assert.equal(probes(['ApexClass:CaseSyncService'], plan)['callout-failure'], false, 'a result without a check of the engine shows nothing');
    qa.results.at(-1).checks = [unit.id];
    assert.equal(probes(['ApexClass:CaseSyncService'], plan)['callout-failure'], true);

    // a test that was skipped, and a run in which a test failed, hold their claims
    fakeState(ws, { jest: { tests: [{ file: 'force-app/main/default/lwc/casePanel/__tests__/casePanel.test.js', name: 'c-case-panel saves the reason', status: 'pending' }, { file: 'force-app/main/default/lwc/casePanel/__tests__/casePanel.test.js', name: 'c-case-panel shows the reason of the case', status: 'passed' }] } });
    const skippy = runJest(root, ws.cfg, { key, actor: 'tester' });
    assert.equal(skippy.summary.skipped, 1);
    const sk = assertClaim(root, key, { acceptance: 'AC1', subject: 'c-case-panel saves the reason', field: 'outcome', operator: 'equals', expected: 'pass', receipt: skippy.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(sk.outcome, 'HOLD');
    assert.match(sk.reasons[0], /was skipped in this run, so it shows nothing/);
    fakeState(ws, { jest: { tests: [{ file: 'force-app/main/default/lwc/casePanel/__tests__/casePanel.test.js', name: 'c-case-panel shows the reason of the case', status: 'failed' }] } });
    const red = runJest(root, ws.cfg, { key, actor: 'tester' });
    assert.equal(red.ok, false);
    assert.equal(red.problem, '1 test(s) failed');
    fakeState(ws, { jest: { no_result: true } });
    const none = runJest(root, ws.cfg, { key, actor: 'tester' });
    assert.equal(none.ok, false);
    assert.match(none.problem, /the test runner wrote no result/);
    assert.equal(assertClaim(root, key, { acceptance: 'AC1', subject: 'c-case-panel shows the reason of the case', field: 'outcome', operator: 'equals', expected: 'pass', receipt: none.evidence, org: 'dev' }, { actor: 'tester' }).outcome, 'HOLD');
    // the command is the project's own script unless the project says otherwise
    assert.deepEqual(jestCommand({ pipeline: {} }), JEST_DEFAULT);
    assert.throws(() => runJest(root, { ...ws.cfg, pipeline: { ...ws.cfg.pipeline, local_tests: { jest: ['npm', 'test'] } } }, { key }), code('BAD_CONFIG'));
  } finally { cleanup(ws); }
});

test('probes: a journey on the real page, with its read-back, is the look a component change needs', async () => {
  const c = makeClient({ seed: 21 });
  try {
    const caseId = seedCase(c.world);
    const lwc = [{ ref: 'LightningComponentBundle:casePanel', change: 'modify' }];
    const flow = [{ ref: 'Flow:Case_AfterSave_Notify_Owner', change: 'modify' }];
    const qa = { org: 'dev', results: [{ test: 'T1', covers: [], outcome: 'pass', proof: [], checks: [] }] };
    const probes = (comps) => Object.fromEntries(probeCoverage(c.root, c.key, qa, {}, comps).map((p) => [p.probe, p.ok]));
    assert.equal(probes(lwc).page, false);
    // the engine replays the journey in its own checked session: open the record, edit, save, read the saved record back
    const run = await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'Edited on the real page' });
    assert.equal(run.outcome, 'PASS');
    const claim = assertClaim(c.root, c.key, { subject: caseId, field: 'Subject', operator: 'equals', expected: 'Edited on the real page', receipt: run.evidence, org: 'dev' }, { actor: 'tester' });
    assert.deepEqual([claim.outcome, claim.scope.kind], ['PASS', 'ui-journey']);
    assert.equal(probes(lwc).page, false, 'the run exists, and the report does not name its check yet');
    qa.results[0].proof.push(run.evidence);
    qa.results[0].checks.push(claim.id);
    assert.equal(probes(lwc).page, true);
    // the same read-back is also a look at a real save, which a flow change needs
    assert.equal(probes(flow)['saved-record'], true);
    // a journey whose read-back shows another value than expected gives a failing check, and a failing check is no probe
    const wrong = assertClaim(c.root, c.key, { subject: caseId, field: 'Subject', operator: 'equals', expected: 'Something nobody typed', receipt: run.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(wrong.outcome, 'FAIL');
    assert.equal(Object.fromEntries(probeCoverage(c.root, c.key, { org: 'dev', results: [{ test: 'T1', covers: [], outcome: 'pass', proof: [run.evidence], checks: [wrong.id] }] }, {}, lwc).map((p) => [p.probe, p.ok])).page, false);
  } finally { c.close(); }
});

test('probes gate: a change to a flow is not passed on unit tests alone', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const FLOW = `${SRC}/flows/Case_AfterSave_Notify_Owner.flow-meta.xml`;
    const d = driver(ws, 'PRB-2', { type: 'feature' });
    d.open(); d.understand(); d.repro();
    d.plan({ more: { components: [{ ref: 'ApexClass:CaseService', change: 'modify', what: 'limit the rule to High priority', why: 'Needed for AC1' }, { ref: 'ApexClass:CaseServiceTest', change: 'modify', what: 'add a test', why: 'Needed for AC1' }, { ref: 'Flow:Case_AfterSave_Notify_Owner', change: 'modify', what: 'reword the description', why: 'Needed for AC1' }], order: ['ApexClass:CaseService', 'ApexClass:CaseServiceTest', 'Flow:Case_AfterSave_Notify_Owner'] } });
    d.build({ refs: ['Flow:Case_AfterSave_Notify_Owner'], paths: [FLOW], more: { components: [{ ref: 'ApexClass:CaseService', path: `${SRC}/classes/CaseService.cls`, change: 'modify' }, { ref: 'ApexClass:CaseServiceTest', path: TCLS, change: 'modify' }, { ref: 'Flow:Case_AfterSave_Notify_Owner', path: FLOW, change: 'modify' }] },
      edit: () => fs.writeFileSync(path.join(root, FLOW), fs.readFileSync(path.join(root, FLOW), 'utf8').replace('<description>', '<description>Reworded. ')) });
    // every case is "covered" by a method of a test class: no record was saved and read back
    const unitOnly = (q, cov) => {
      const row = deriveMatrix(root, cfg, 'PRB-2').rows.find((x) => x.kind === 'repeat');
      const c = assertClaim(root, 'PRB-2', { acceptance: 'AC1', subject: `CaseMatrixTest.repeat_AC1_${row.id}`, field: 'outcome', operator: 'equals', expected: 'pass', receipt: cov.run, org: 'dev' }, { actor: 'tester' });
      q.matrix.find((x) => x.row === row.id).check = c.id;
      q.results[0].checks = q.matrix.map((x) => x.check);
    };
    const r = d.test({ expectPass: false, mutate: unitOnly });
    assert.equal(r.passed, false);
    assert.deepEqual(failedGates(r), ['qa-matrix']);
    assert.match(details(r, 'qa-matrix'), /probe "saved-record": a trigger or a flow changes: what a real save leaves in the record\. A unit test of a class does not run the flow\. Missing: a check on a record read, a query or a journey with a read-back/);
    assert.equal(d.test().passed, true);
    assert.deepEqual(manifestOf(root, 'PRB-2', 'dev').probes, [{ probe: 'apex', ok: true }, { probe: 'saved-record', ok: true }]);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ a green that was never red is not a green

test('false green: what the reproduction showed failing has to be seen passing, the same way, as the same user', () => {
  const ws = withRep(makeWorkspace({ overrides: PATIENT }));
  const { root, cfg } = ws;
  try {
    const key = 'RED-1';
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand();
    // three seeded faults, each shown red by the engine before anything is built:
    // a wrong value in a field, seen as the user of the ticket ...
    const field = claimReproFailure(ws, key, { persona: 'SupportRep' });
    // ... and a job that runs later and failed
    const JOB = '707000000000001AAA';
    const jobIs = (status) => fakeState(ws, { queries: { ...state(ws).queries, [`FROM AsyncApexJob WHERE Id = '${JOB}'`]: [{ attributes: { type: 'AsyncApexJob' }, Id: JOB, Status: status }] } });
    const jobCheck = (actor) => { const q = O.query(root, ws.cfg, { org: 'dev', soql: `SELECT Id, Status FROM AsyncApexJob WHERE Id = '${JOB}' LIMIT 1`, key, actor }); return assertClaim(root, key, { acceptance: 'AC1', subject: JOB, field: 'Status', operator: 'equals', expected: 'Completed', receipt: q.evidence, org: 'dev' }, { actor }); };
    jobIs('Failed');
    const job = jobCheck('reproducer');
    assert.equal(job.outcome, 'FAIL');
    assert.equal(job.actual, 'Failed');
    d.repro({ persona: 'SupportRep', checks: [...field.checks, job.id] });
    d.plan(); d.build();

    // 1. the report is green, and nobody looked at the record or the job again
    let r = d.test({ expectPass: false, recheck: false });
    assert.equal(r.passed, false);
    assert.deepEqual(failedGates(r), ['false-green']);
    let why = details(r, 'false-green');
    assert.match(why, new RegExp(`${field.checks[0]} showed the bug \\(500000000000042AAA\\.Escalation_Reason__c was "Auto", expected null\\)\\. The same check was not made again on this build`));
    assert.match(why, new RegExp(`${job.id} showed the bug \\(${JOB}\\.Status was "Failed", expected "Completed"\\)`));

    // 2. the record is read again, with the administrator login: that is not the user who had the problem
    r = d.test({ expectPass: false, recheck: false, mutate: (q, cov) => {
      fakeState(ws, { queries: { ...state(ws).queries, "FROM Case WHERE Id = '500000000000042AAA'": [{ attributes: { type: 'Case' }, Id: '500000000000042AAA', Escalation_Reason__c: null }] } });
      const admin = O.observeRecord(root, ws.cfg, { org: 'dev', object: 'Case', id: '500000000000042AAA', fields: ['Escalation_Reason__c'], key, actor: 'tester' });
      const c = assertClaim(root, key, { acceptance: 'AC1', subject: '500000000000042AAA', field: 'Escalation_Reason__c', operator: 'equals', expected: null, receipt: admin.evidence, org: 'dev' }, { actor: 'tester' });
      assert.equal(c.outcome, 'PASS');
      q.results[0].checks = [...cov.checks, c.id];
    } });
    why = details(r, 'false-green');
    assert.match(why, new RegExp(`${field.checks[0]} showed the bug`), 'the same check as another user does not turn this red green');

    // 3. the job still fails: the engine says so, whatever the report says
    r = d.test({ expectPass: false, mutate: (q, cov, x) => { q.results[0].checks = [...cov.checks, ...x.again, jobCheck('tester').id]; } });
    assert.equal(r.passed, false);
    assert.ok(failedGates(r).includes('claim-proof'), JSON.stringify(failedGates(r)));
    assert.match(details(r, 'false-green'), new RegExp(`${job.id} showed the bug`));

    // 4. the Tester reports the failure; after the repair the record is read as the user and the job is seen to finish:
    //    red before, green now, both on record
    assert.equal(d.test({ fail: true }).verdict, 'fail');
    d.plan(); d.build();
    jobIs('Completed');
    let green;
    r = d.test({ mutate: (q, cov, x) => { green = jobCheck('tester'); q.results[0].checks = [...cov.checks, ...x.again, green.id]; } });
    assert.equal(r.passed, true);
    assert.equal(green.outcome, 'PASS');
    const all = listClaims(root, key);
    const history = (subject) => all.filter((c) => c.subject === subject).map((c) => `${c.outcome}:${c.status}`);
    assert.deepEqual(history(JOB), ['FAIL:superseded', 'FAIL:superseded', 'PASS:current'], 'the red runs stay in the record beside the green one');
    assert.ok(all.some((c) => c.subject === '500000000000042AAA' && c.outcome === 'FAIL' && c.scope.persona === 'SupportRep' && c.status === 'superseded'));
    assert.ok(all.some((c) => c.subject === '500000000000042AAA' && c.outcome === 'PASS' && c.scope.persona === 'SupportRep' && c.status === 'current'));
  } finally { cleanup(ws); }
});

test('false green: fewer tests, fewer assertions, a run that timed out, a planned test that was dropped or did not run', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  const { root, cfg } = ws;
  try {
    const key = 'WEAK-1';
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan();
    // the build makes the failing test "pass" by asserting less
    const before = fs.readFileSync(path.join(root, TCLS), 'utf8');
    assert.match(before, /Assert\.areEqual\(/);
    let r = d.build({ expectPass: false, edit: () => fs.writeFileSync(path.join(root, TCLS), fs.readFileSync(path.join(root, TCLS), 'utf8').replace(/^\s*Assert\.areEqual\([^\n]*\n/m, '')) });
    assert.equal(r.passed, false);
    assert.match(details(r, 'behavior-scope'), /ApexClass:CaseServiceTest: test-weakened \(the tests assert less than before \([0-9]+ assertions before, [0-9]+ now\)\) is not an effect the approved plan lists/);
    assert.equal(T.loadTicket(root, key).stage, 'build', 'a build that weakens its tests is not passed on to the Tester');
    // the assertion comes back; the build passes
    fs.writeFileSync(path.join(root, TCLS), before);
    assert.equal(d.build().passed, true);

    // a test run that timed out returns no method: it is no proof, and no claim can rest on it
    fakeState(ws, { test_timeout: true });
    const late = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'tester' });
    fakeState(ws, { test_timeout: false });
    assert.equal(late.ok, false);
    assert.equal(late.summary.ran, 0);
    assert.equal(assertClaim(root, key, { subject: 'CaseServiceTest.appliesEscalationInBulk', field: 'outcome', operator: 'equals', expected: 'pass', receipt: late.evidence, org: 'dev' }, { actor: 'tester' }).outcome, 'HOLD');
    r = d.test({ expectPass: false, mutate: (q) => { q.results[0].proof = [late.evidence]; } });
    assert.equal(r.passed, false);
    assert.match(details(r, 'false-green'), new RegExp(`${late.evidence} is a test run that returned no result \\(it timed out or is still queued\\)\\. It proves nothing`));

    // the plan has a bulk test (T9); the report leaves it out and says pass
    r = d.test({ expectPass: false, raw: true });
    assert.deepEqual(failedGates(r), ['false-green']);
    assert.match(details(r, 'false-green'), /the planned test T9 \(bulk\) has no result in this report\. A test that was left out is said so \(outcome "blocked", with the reason\), never dropped/);
    // ... or it says the test did not run, and still says pass
    r = d.test({ expectPass: false, raw: true, mutate: (q) => q.results.push({ test: 'T9', covers: [], outcome: 'blocked', proof: q.results[0].proof, notes: 'the org ran out of storage for 200 cases' }) });
    assert.match(details(r, 'false-green'), /T9 did not run \(the org ran out of storage for 200 cases\): a report with a test that did not run is not a pass/);
    assert.equal(T.loadTicket(root, key).stage, 'test');
    // a check that failed on this build and that the report does not mention stands all the same
    fakeState(ws, { queries: { ...state(ws).queries, "FROM Case WHERE Id = '500000000000055AAA'": [{ attributes: { type: 'Case' }, Id: '500000000000055AAA', Escalation_Reason__c: 'Auto' }] } });
    const read = O.observeRecord(root, cfg, { org: 'dev', object: 'Case', id: '500000000000055AAA', fields: ['Escalation_Reason__c'], key, actor: 'tester' });
    const quiet = assertClaim(root, key, { subject: '500000000000055AAA', field: 'Escalation_Reason__c', operator: 'is_null', receipt: read.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(quiet.outcome, 'FAIL');
    r = d.test({ expectPass: false });
    assert.deepEqual(failedGates(r), ['claim-proof']);
    assert.match(details(r, 'claim-proof'), new RegExp(`${quiet.id}: the engine's check of 500000000000055AAA\\.Escalation_Reason__c failed on this build \\(expected null, the org holds "Auto"\\), so the verdict cannot be pass\\. A failing check stands, also when the report does not name it`));
    assert.equal(T.loadTicket(root, key).stage, 'test');
  } finally { cleanup(ws); }
});

test('false green: a check that failed and then passed on the same build stays a failure until a human decides', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  const { root, cfg } = ws;
  try {
    const key = 'FLK-1';
    const d = built(ws, key);
    const m = deriveMatrix(root, cfg, key);
    const name = (r) => `${r.kind}${r.acceptance ? `_${r.acceptance}` : ''}_${r.id}`;
    const subject = `CaseMatrixTest.${name(m.rows[0])}`;
    // first run: the method fails
    fakeState(ws, { test_methods: { CaseMatrixTest: m.rows.map(name) }, failing_tests: [subject] });
    const bad = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseMatrixTest'], key, actor: 'tester' });
    const red = assertClaim(root, key, { acceptance: 'AC1', subject, field: 'outcome', operator: 'equals', expected: 'pass', receipt: bad.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(red.outcome, 'FAIL');
    // a failure nobody saw pass is a failure, not a flake
    assert.throws(() => HUMAN_ACTIONS['settle-flake'](root, cfg, [key, red.id, ...say('The org was busy at that moment, the run is fine now.')], { source: 'terminal' }), code('NOT_A_FLAKE'));
    // second run, nothing changed in between: it passes, and the report says pass
    let r = d.test({ expectPass: false });
    assert.equal(r.passed, false);
    assert.match(details(r, 'false-green'), new RegExp(`${red.id} FAIL, CL-[0-9]+ PASS: the same check failed and passed on the same build\\. That is not a pass\\. A human looks at it \\(orgtomo human settle-flake ${key} <claim id> <why>\\)`));
    assert.ok(failedGates(r).includes('claim-proof'), 'the failing check also keeps its criterion from passing');
    assert.equal(T.loadTicket(root, key).stage, 'test');
    // the Tester cannot settle it with a word; a human can, with a reason, and it stays visible
    assert.throws(() => HUMAN_ACTIONS['settle-flake'](root, cfg, [key, red.id, 'flaky'], { source: 'terminal' }), code('BAD_CLAIM'));
    const done = HUMAN_ACTIONS['settle-flake'](root, cfg, [key, red.id, ...say('The test user was locked by another run at that minute; the second run is the valid one.')], { source: 'terminal' });
    assert.equal(done.settled, red.id);
    const settled = getClaim(root, key, red.id);
    assert.equal(settled.status, 'settled');
    assert.equal(settled.outcome, 'FAIL', 'the failing result is kept as it was');
    assert.match(settled.revoked_reason, /settled as a flaky result by terminal: The test user was locked by another run/);
    assert.ok(listDecisions(root, key).some((x) => x.verb === 'settle-flake' && x.target === red.id));
    r = T.submit(root, cfg, key, 'test', { actor: 'tester' });
    assert.equal(r.passed, true, JSON.stringify(r.failed?.map((f) => [f.id, f.details])));
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ the same standard in the build org and in the target org

test('same assurance: the test run in the target org is held to what the build org run covered', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  const { root, cfg } = ws;
  try {
    const key = 'SAM-1';
    const d = built(ws, key);
    d.test(); d.review();
    const dev = manifestOf(root, key, 'dev');
    assert.equal(dev.verdict, 'pass');
    assert.equal(dev.plan.digest, dev.plan.approved, 'the run belongs to the approved plan');
    assert.equal(dev.artifact.evidence, d.ticket().stages.build.deploy_evidence || dev.artifact.evidence);
    assert.ok(dev.gates.some((g) => g.id === 'qa-matrix' && g.ok) && dev.gates.some((g) => g.id === 'false-green' && g.ok));
    assert.deepEqual(dev.omissions, []);
    assert.deepEqual(dev.evidence_from, ['dev']);
    d.pack(); d.deployed('uat'); assert.equal(d.parity('uat').ok, true);

    // 1. the target report covers only the asked behaviour
    const rows = deriveMatrix(root, cfg, key).rows;
    let r = d.retest('uat', { mutate: (q) => { q.matrix = q.matrix.slice(0, 1); } });
    assert.equal(r.passed, false);
    assert.match(details(r, 'qa-matrix'), new RegExp(`${rows[1].id} \\(AC1, ${rows[1].kind}\\).*Not covered`));
    // 2. it cites checks that were made in the build org
    const devChecks = dev.matrix.rows.map((x) => x.check);
    r = d.retest('uat', { mutate: (q) => { q.matrix = q.matrix.map((x, i) => ({ row: x.row, check: devChecks[i] })); } });
    assert.equal(r.passed, false);
    assert.match(details(r, 'qa-matrix'), /was observed in dev, not in uat/);
    // 3. it leaves out a regression test the build org ran
    r = d.retest('uat', { mutate: (q) => { q.regression = []; } });
    assert.equal(r.passed, false);
    assert.ok(failedGates(r).includes('no-regression') || failedGates(r).includes('same-assurance'), JSON.stringify(failedGates(r)));
    // 4. it sets a case aside that the build org covered: allowed only as a visible difference, never as the same assurance
    r = d.retest('uat', { cover: { setAside: { boundary: 'The test org has no case old enough to reach this edge today.' } } });
    assert.equal(r.passed, false);
    assert.deepEqual(failedGates(r), ['same-assurance']);
    const bRow = rows.find((x) => x.kind === 'boundary');
    assert.match(details(r, 'same-assurance'), new RegExp(`${bRow.id} \\(boundary\\): covered in dev, set-aside in uat`));
    assert.deepEqual(cli(ws, 'qa', 'delta', key, 'uat').json.differences, [`${bRow.id} (boundary): covered in dev, set-aside in uat`]);
    assert.equal(d.ticket().status === 'done', false);

    // 5. the same cases, observed in the target after the human deploy: the same assurance
    r = d.retest('uat');
    assert.equal(r.passed, true, JSON.stringify(r.failed?.map((f) => [f.id, f.details])));
    const uat = manifestOf(root, key, 'uat');
    assert.deepEqual(manifestDelta(dev, uat), []);
    assert.equal(uat.plan.digest, dev.plan.digest);
    assert.equal(uat.artifact.digest, dev.artifact.digest);
    assert.ok(uat.deployed_at, 'the run is tied to the human deploy it followed');
    assert.deepEqual(uat.evidence_from, ['uat']);
    assert.ok(uat.matrix.rows.every((x, i) => x.status === 'covered' && x.check !== dev.matrix.rows[i].check), 'fresh checks, not the ones from the build org');
    const delta = cli(ws, 'qa', 'delta', key, 'uat').json;
    assert.equal(delta.same_assurance, true);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ a budget never buys a weaker check

test('budget: at a limit the gates still decide; the stage result waits for a person, optional steps are left out, and nothing is passed unchecked', () => {
  // one limit: so many calls of the Salesforce CLI for a ticket (set below, from what the ticket really used)
  const ws = makeWorkspace({ overrides: { pipeline: { budget: { per_ticket: { sf_calls: 500 } } } } });
  const { root } = ws;
  let cfg = ws.cfg;
  try {
    const key = 'BUD-1';
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan();
    // the engine counted its own calls for this ticket, by role; no command text is in the count
    const used = ticketUsage(root, key);
    assert.ok(JSON.stringify(used).length > 20 && !/SELECT|FROM Case/.test(JSON.stringify(used)));
    let st = budgetStatus(root, cfg, key);
    assert.equal(st.limited, true);
    assert.deepEqual(st.reached, [], JSON.stringify(st.metrics.sf_calls));
    d.build();
    // the limit is set just above what the ticket used so far: the reads of the test stage will reach it
    const soFar = budgetStatus(root, cfg, key).metrics.sf_calls.used;
    assert.ok(soFar > 5, `${soFar} calls counted by the engine`);
    cfg = setConfigValue(root, 'pipeline', 'budget.per_ticket.sf_calls', soFar + 2);
    ws.cfg = cfg;
    assert.deepEqual(budgetStatus(root, cfg, key).reached, []);
    // the Tester hands in a report that would pass its gates: it is not looked at, and it is not passed
    const r = d.test({ expectPass: false });
    assert.deepEqual([r.passed, r.waiting_for_budget, r.reached], [false, true, ['sf_calls']]);
    assert.deepEqual(budgetStatus(root, cfg, key).reached, ['sf_calls']);
    assert.match(r.next, /The budget of BUD-1 is used up .* "gate" is required: it is not skipped, not made smaller and not replaced by something cheaper\. A person decides whether the ticket may use more: orgtomo human budget-extend BUD-1 sf_calls/);
    const t = T.loadTicket(root, key);
    assert.deepEqual([t.stage, t.status, t.await.block_kind, t.stages.test?.status || 'pending'], ['test', 'blocked', 'customer_decision', 'pending']);
    assert.ok(!fs.existsSync(path.join(ws.L.ticketDir(key), 'verify-test.md')), 'no gate report was written: the gates did not run on a guess');
    // an agent cannot give the ticket more; a person can, with a reason
    assert.throws(() => HUMAN_ACTIONS['budget-extend'](root, cfg, [key, 'sf_calls', '200'], { source: 'terminal' }), /Say why/);
    HUMAN_ACTIONS['budget-extend'](root, cfg, [key, 'sf_calls', '200', ...say('The matrix of this ticket needs more reads than usual.')], { source: 'terminal' });
    T.human.resume(root, cfg, key, { note: 'The budget of this ticket was raised.', source: 'terminal' });
    assert.deepEqual(budgetStatus(root, cfg, key).reached, []);
    // now the same report goes through every gate, as it would have without a budget
    const ok = T.submit(root, cfg, key, 'test', { actor: 'tester' });
    assert.equal(ok.passed, true, JSON.stringify(ok.failed?.map((x) => [x.id, x.details])));
    assert.ok(fs.readFileSync(path.join(ws.L.ticketDir(key), 'verify-test.md'), 'utf8').includes('qa-matrix'));
  } finally { cleanup(ws); }
});

// ---------------------------------------------------------------- the regression list is judged from the engine's own test runs
function twoBaselineTests(ws, key) {
  const { root, cfg } = ws;
  const d = driver(ws, key, { type: 'bug' });
  d.open(); d.understand(); d.repro(); d.plan();
  fakeState(ws, { test_methods: { OtherTest: ['keepsOldBehaviour'] } });
  const bk = O.backup(root, cfg, { key, refs: ['ApexClass:CaseService', 'ApexClass:CaseServiceTest'], actor: 'baseline' });
  const base = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest', 'OtherTest'], key, actor: 'baseline' });
  writeOut(ws, key, '00-baseline', { key, backups: bk.backed_up.map((ref) => ({ ref, status: 'backed_up', evidence: bk.evidence })), tests: [{ name: 'CaseServiceTest.appliesEscalationInBulk', outcome: 'pass', evidence: base.evidence }, { name: 'OtherTest.keepsOldBehaviour', outcome: 'pass', evidence: base.evidence }] });
  d.build();
  return { d, base };
}
const regressionGate = (r) => (r.failed || []).filter((g) => g.id === 'no-regression').flatMap((g) => g.details).join(' | ');

test('regression: a test that passed before the change counts only by the engine\'s own run after the build, never by what the report writes', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  const { root, cfg } = ws;
  try {
    const key = 'REG-1';
    const { d, base } = twoBaselineTests(ws, key);
    // 1. written down as pass, and never run again
    let r = d.test({ expectPass: false, mutate: (report) => { report.regression.push({ name: 'OtherTest.keepsOldBehaviour', outcome: 'pass' }); } });
    assert.equal(r.passed, false);
    assert.match(regressionGate(r), /OtherTest\.keepsOldBehaviour passed before the change\. No test run of the engine on dev since the build that is there now holds it/);
    // 2. written down as pass with the run from BEFORE the build as its evidence
    r = d.test({ expectPass: false, mutate: (report) => { report.regression.push({ name: 'OtherTest.keepsOldBehaviour', outcome: 'pass', evidence: base.evidence }); } });
    assert.equal(r.passed, false);
    assert.match(regressionGate(r), /No test run of the engine on dev since the build that is there now holds it/);
    // 3. run again, it fails, and the report says pass and names the failed run
    fakeState(ws, { failing_tests: ['OtherTest'] });
    const bad = O.apexTest(root, cfg, { org: 'dev', classes: ['OtherTest'], key, actor: 'tester' });
    fakeState(ws, { failing_tests: [] });
    assert.equal(bad.ok, false);
    r = d.test({ expectPass: false, mutate: (report) => { report.regression.push({ name: 'OtherTest.keepsOldBehaviour', outcome: 'pass', evidence: bad.evidence }); } });
    assert.equal(r.passed, false);
    assert.match(regressionGate(r), new RegExp(`OtherTest\\.keepsOldBehaviour: the report says pass, the engine's own run ${bad.evidence} says fail`));
    assert.equal(T.loadTicket(root, key).stages.test.status, 'gates_failed');
    // 4. the report names a run that does not hold this test
    const good = O.apexTest(root, cfg, { org: 'dev', classes: ['OtherTest'], key, actor: 'tester' });
    const other = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'tester' });
    r = d.test({ expectPass: false, mutate: (report) => { report.regression.push({ name: 'OtherTest.keepsOldBehaviour', outcome: 'pass', evidence: other.evidence }); } });
    assert.match(regressionGate(r), new RegExp(`the report names ${other.evidence}, and that is not a test run on dev since the current build that holds this test`));
    // control: run again after the build, it passes, the report names that run: the stage passes
    r = d.test({ mutate: (report) => { report.regression.push({ name: 'OtherTest.keepsOldBehaviour', outcome: 'pass', evidence: good.evidence }); } });
    assert.equal(r.passed, true, JSON.stringify(r.failed));
  } finally { cleanup(ws); }
});
