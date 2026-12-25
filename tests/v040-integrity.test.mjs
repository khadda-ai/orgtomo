// What a stage is judged against stays what was accepted: files that were checked or approved, receipts that still verify,
// a failure that is not set aside by doing a step again. Offline: stand-in CLI, invented org.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorkspace, cleanup, writeOut } from './helpers.mjs';
import { driver } from './fixtures/delivery.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import { addEvidence } from '../engine/lib/evidence.js';
import { evidenceDir } from '../engine/lib/receipts.js';
import { assertClaim } from '../engine/lib/claims.js';
import { buildPack } from '../engine/lib/deploypack.js';
import { repairStatus } from '../engine/lib/repair.js';

const PATIENT = { pipeline: { attempts: { max: 50 } } };
const code = (c) => (e) => e.code === c;
const why = (r, id) => (r.failed || []).filter((g) => g.id === id).flatMap((g) => g.details).join(' | ');
const ids = (r) => (r.failed || []).map((g) => g.id);
const SRC = 'source/dev/force-app/main/default';
const CLS = `${SRC}/classes/CaseService.cls`;
const TCLS = `${SRC}/classes/CaseServiceTest.cls`;
const TRG = `${SRC}/triggers/CaseTrigger.trigger`;

test('inputs: a plan that is changed after a person approved it is not the plan the build is measured against', () => {
  const three = [{ ref: 'ApexClass:CaseService', path: CLS, change: 'modify' }, { ref: 'ApexClass:CaseServiceTest', path: TCLS, change: 'modify' }, { ref: 'ApexTrigger:CaseTrigger', path: TRG, change: 'modify' }];
  const run = (key, change) => {
    const ws = makeWorkspace({ overrides: PATIENT });
    try {
      const d = driver(ws, key, { type: 'bug' });
      d.open(); d.understand(); d.repro(); d.plan();
      const f = path.join(ws.L.ticketDir(key), '03-plan.json');
      assert.ok(T.loadTicket(ws.root, key).stages.plan.approved.digest, 'the approval is an approval of one exact file');
      if (change) {
        const plan = JSON.parse(fs.readFileSync(f, 'utf8'));
        plan.components.push({ ref: 'ApexTrigger:CaseTrigger', change: 'modify', what: 'added after the approval', why: 'none' });
        plan.order.push('ApexTrigger:CaseTrigger');
        fs.writeFileSync(f, JSON.stringify(plan, null, 2));
      }
      const touch = (root) => { const t = path.join(root, TRG); fs.writeFileSync(t, `// ${new Date().toISOString().slice(0, 10)} | ${key} | Orgtomo | not in the approved plan\n${fs.readFileSync(t, 'utf8')}`); };
      const r = d.build({ edit: touch, paths: [TRG], refs: ['ApexTrigger:CaseTrigger'], more: { components: three }, expectPass: false });
      return { r, stage: T.loadTicket(ws.root, key).stage };
    } finally { cleanup(ws); }
  };
  // control: the plan as approved; the third component is caught as not planned
  const control = run('INP-1', false);
  assert.equal(control.r.passed, false);
  assert.ok(ids(control.r).includes('scope-check') && !ids(control.r).includes('stage-inputs'), JSON.stringify(ids(control.r)));
  // the plan was widened after the approval: the build is refused because its input is not what was approved
  const changed = run('INP-2', true);
  assert.equal(changed.r.passed, false);
  assert.match(why(changed.r, 'stage-inputs'), /03-plan\.json was changed since a person approved it \(stage "plan"\)/);
  assert.equal(changed.stage, 'build', 'the ticket did not move on');
});

test('inputs: on a bug ticket a removed reproduction does not switch off the look at what showed the bug', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  try {
    const key = 'INP-3';
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan(); d.build();
    // control: the reproduction is there and the report leaves out the look at it
    const control = d.test({ recheck: false, expectPass: false });
    assert.equal(control.passed, false);
    assert.match(why(control, 'false-green'), /showed the bug .* The same check was not made again on this build/);
    // the file is removed, and the report says "not applicable"
    const repro = path.join(ws.L.ticketDir(key), '02-repro.json');
    const kept = fs.readFileSync(repro, 'utf8');
    const r = d.test({ recheck: false, expectPass: false, mutate: (report) => { fs.rmSync(repro); report.repro_rerun = { outcome: 'not_applicable', proof: [] }; } });
    assert.equal(r.passed, false);
    assert.match(why(r, 'stage-inputs'), /02-repro\.json is missing since/);
    assert.match(why(r, 'rerun'), /this is a bug ticket and 02-repro\.json is missing/);
    assert.match(why(r, 'false-green'), /this is a bug ticket and 02-repro\.json is missing/);
    // the file is put back as it was accepted, the look is made: the stage passes
    fs.writeFileSync(repro, kept);
    assert.equal(d.test().passed, true);
  } finally { cleanup(ws); }
});

test('reproduction: a failing check that belongs to no criterion of the ticket does not reproduce the bug', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  try {
    const { root, cfg } = ws;
    const key = 'INP-4';
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand();
    // two honest reads of another field, each asserted without a criterion: both say FAIL, and neither is about this ticket
    const other = [];
    for (let i = 0; i < 2; i++) {
      const seen = O.observeRecord(root, cfg, { org: 'dev', object: 'Case', id: '500000000000001AAA', fields: ['Subject'], key, actor: 'reproducer' });
      const c = assertClaim(root, key, { subject: '500000000000001AAA', field: 'Subject', operator: 'equals', expected: 'A subject nobody typed', receipt: seen.evidence, org: 'dev' }, { actor: 'reproducer' });
      assert.equal(c.outcome, 'FAIL');
      other.push(c.id);
    }
    const r = d.repro({ expectPass: false, more: { checks: other } });
    assert.equal(r.passed, false);
    assert.match(why(r, 'repro-proof'), new RegExp(`${other[0]} is not tied to an acceptance criterion of this ticket \\(AC1\\)`));
    // control: the same driver with checks of the criterion passes
    assert.equal(d.repro().passed, true);
  } finally { cleanup(ws); }
});

test('lead check: a run that failed, a result that is gone and a note are not a check', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  try {
    const { root, cfg } = ws;
    const key = 'INP-5';
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan(); d.build();
    const tr = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'tester' });
    const rr = O.query(root, cfg, { org: 'dev', soql: "SELECT Id FROM Case WHERE Subject = 'Orgtomo retest medium case' LIMIT 1", key, actor: 'tester' }).evidence;
    writeOut(ws, key, '05-qa', { key, org: 'dev', results: [{ test: 'T1', covers: ['AC1'], outcome: 'blocked', proof: [tr.evidence] }], regression: [{ name: 'CaseServiceTest.appliesEscalationInBulk', outcome: 'pass', evidence: tr.evidence }], repro_rerun: { outcome: 'still_failing', proof: [rr] }, bulk: { tested: false, records: 0 }, verdict: 'fail', failures: [{ test: 'T1', why: 'The Medium priority test case could not be created: the record type is missing in dev.', suspected_stage: 'build', kind: 'missing-data' }], claims: [{ id: 'C1', text: 'The test class ran.', proof: [tr.evidence], basis: 'measured' }] });
    const s = T.submit(root, cfg, key, 'test', { actor: 'tester' });
    assert.equal(s.passed, true, JSON.stringify(s.failed));
    const check = (evidence) => () => T.leadVerify(root, cfg, key, 'test', { claim: 'C1', evidence, result: 'match', actor: 'lead' });
    // a run that failed
    const failed = addEvidence(root, key, { kind: 'soql', org: 'dev', actor: 'lead', ok: false, command: 'SELECT Id FROM Case LIMIT 1', summary: 'Query failed on dev: the org did not answer', payload: { error: 'timeout' } });
    assert.throws(check(failed.id), (e) => e.code === 'BAD_EVIDENCE' && /is a run that failed/.test(e.message));
    // a run that worked, and its saved result is removed afterwards
    const gone = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key, actor: 'lead' }).evidence;
    fs.rmSync(path.join(evidenceDir(root, key), `${gone}.json`));
    assert.throws(check(gone), (e) => e.code === 'BAD_EVIDENCE' && /the saved result of .* is missing/.test(e.message));
    // a note
    const note = addEvidence(root, key, { kind: 'human', actor: 'lead', summary: 'I looked and it is fine', payload: { note: 'fine' } });
    assert.throws(check(note.id), (e) => e.code === 'BAD_EVIDENCE' && /is "human" evidence/.test(e.message));
    assert.equal(T.loadTicket(root, key).stages.test.status, 'awaiting_lead', 'nothing was confirmed');
    // control: a query the Lead ran itself, as it was saved
    const good = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key, actor: 'lead' }).evidence;
    assert.equal(T.leadVerify(root, cfg, key, 'test', { claim: 'C1', evidence: good, result: 'match', actor: 'lead' }).hold, 'missing_fixture');
  } finally { cleanup(ws); }
});

test('target: a retest that failed is not set aside by making the pack again, and what failed there is looked at again', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  try {
    const { root, cfg } = ws;
    const key = 'INP-6';
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.round();
    d.pack(); d.deployed('uat'); d.parity('uat');
    assert.equal(d.retest('uat', { fail: true }).target_failed, 'uat');
    const target = () => T.loadTicket(root, key).handoff.targets[0];
    assert.equal(target().status, 'failed');
    // the pack is not made again over the failure, by the command or by the step behind it
    assert.throws(() => buildPack(root, cfg, key), (e) => e.code === 'WRONG_STAGE' && /The retest in uat failed .* A new pack does not undo that/.test(e.message));
    assert.throws(() => T.markPackReady(root, cfg, key, { digest: 'x' }), code('WRONG_STAGE'));
    assert.deepEqual([target().status, T.loadTicket(root, key).status], ['failed', 'running']);
    // the build org behaves correctly: the difference is in the target; a person removes it
    assert.equal(d.reproduceInBuild({ shows: false }).outcome, 'PASS');
    T.targetOnlyFailure(root, cfg, key, { reason: 'In uat the validation rule Reason_Needs_Priority is switched off; in dev it is on.', kind: 'parity_drift', actor: 'reproducer' });
    T.human.resume(root, cfg, key, { note: 'Switched on in uat by the admin of that org.', source: 'terminal' });
    assert.equal(target().status, 'parity_ok');
    // a passing report that does not look at what failed is refused
    const lazy = d.retest('uat', { again: false });
    assert.equal(lazy.passed, false);
    assert.match(why(lazy, 'false-green'), /failed in uat earlier \(AC1: Escalation_Reason__c was "Auto", expected null\)\. The same expectation was not checked again in uat since/);
    // the same expectation, read and asserted again: accepted
    assert.equal(d.retest('uat').passed, true);
    assert.equal(repairStatus(root, cfg, T.loadTicket(root, key)).used, 0, 'no repair was used for a difference of the target');
  } finally { cleanup(ws); }
});

test('target: a retest report that keeps failing its checks stops for a person, like every other stage', () => {
  const ws = makeWorkspace();
  try {
    const { root } = ws;
    const key = 'INP-7';
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.round();
    d.pack(); d.deployed('uat'); d.parity('uat');
    const noChecks = (report) => { report.results[0].checks = []; report.matrix = []; };
    const first = d.retest('uat', { mutate: noChecks });
    assert.deepEqual([first.passed, first.escalated || false, first.attempts], [false, false, 1]);
    assert.match(first.next, /attempt 2 of 2/);
    const second = d.retest('uat', { mutate: noChecks });
    assert.deepEqual([second.passed, second.escalated, second.attempts], [false, true, 2]);
    const t = T.loadTicket(root, key);
    assert.equal(t.status, 'escalated');
    assert.match(fs.readFileSync(path.join(ws.L.ticketDir(key), 'escalation.md'), 'utf8'), /The retest report for uat failed its gates 2 time\(s\)/);
    assert.throws(() => d.retest('uat'), /escalated/);
  } finally { cleanup(ws); }
});

test('pack: a new component that travels without a permission set or a profile is said in the manifest', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  try {
    const { root } = ws;
    const key = 'INP-8';
    const NEW = `${SRC}/classes/CaseEscalationUtil.cls`;
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand(); d.repro();
    const two = [{ ref: 'ApexClass:CaseService', change: 'modify', what: 'limit the rule to High priority', why: 'Needed for AC1' }, { ref: 'ApexClass:CaseServiceTest', change: 'modify', what: 'add a Medium priority test', why: 'Needed for AC1' }];
    d.plan({ more: { components: [...two, { ref: 'ApexClass:CaseEscalationUtil', change: 'new', what: 'holds the priority check', why: 'Needed for AC1' }], order: ['ApexClass:CaseEscalationUtil', 'ApexClass:CaseService', 'ApexClass:CaseServiceTest'] } });
    d.build({ refs: ['ApexClass:CaseEscalationUtil'], paths: [NEW],
      edit: () => {
        fs.writeFileSync(path.join(root, NEW), `/**\n * @description Says whether a case priority is the one that is escalated.\n */\n// ${new Date().toISOString().slice(0, 10)} | ${key} | Orgtomo | new\npublic with sharing class CaseEscalationUtil {\n    public static Boolean isHigh(String priority) {\n        return priority == 'High';\n    }\n}\n`);
        fs.writeFileSync(path.join(root, `${NEW}-meta.xml`), '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata">\n    <apiVersion>62.0</apiVersion>\n    <status>Active</status>\n</ApexClass>\n');
      },
      more: { components: [{ ref: 'ApexClass:CaseService', path: CLS, change: 'modify' }, { ref: 'ApexClass:CaseServiceTest', path: TCLS, change: 'modify' }, { ref: 'ApexClass:CaseEscalationUtil', path: NEW, change: 'new' }] } });
    d.test(); d.review();
    const p = d.pack();
    const m = JSON.parse(fs.readFileSync(path.join(root, p.dir, 'manifest.json'), 'utf8'));
    assert.deepEqual([m.access.in_pack, m.access.new_without_access], [[], ['ApexClass:CaseEscalationUtil']]);
    assert.match(m.access.review, /New components are in this pack and no permission set or profile is\. Decide who gets access in the target, and how\./);
    assert.match(fs.readFileSync(path.join(root, p.dir, 'MANIFEST.md'), 'utf8'), /New components are in this pack and no permission set or profile is/);
  } finally { cleanup(ws); }
});

test('human actions: a word of a note is the org only when the configuration has an org of that name', async () => {
  const { HUMAN_ACTIONS } = await import('../engine/lib/human-actions.js');
  const ws = makeWorkspace();
  try {
    const { root, cfg } = ws;
    // "constructor" is a word of the note, not an org; the org is "dev"
    const r = HUMAN_ACTIONS.changed(root, cfg, ['the', 'constructor', 'of', 'ApexClass:CaseService', 'changed', 'in', 'dev'], { source: 'terminal' });
    assert.equal(r.org || r.recorded?.org || 'dev', 'dev');
    assert.ok(!/constructor/.test(JSON.stringify(r.org ?? '')));
    // no configured org in the words: refused with the way to say it, not with "unknown org constructor"
    assert.throws(() => HUMAN_ACTIONS.changed(root, cfg, ['the', 'constructor', 'of', 'ApexClass:CaseService', 'changed'], { source: 'terminal' }), (e) => e.code === 'BAD_EVENT' && /Name the org/.test(e.message));
  } finally { cleanup(ws); }
});

test('test runs: a class that returned nothing and a test that was skipped are not a pass, and neither is a failure of the code', async () => {
  const { fakeState } = await import('./helpers.mjs');
  const ws = makeWorkspace();
  try {
    const { root, cfg } = ws;
    const key = 'INP-9';
    T.openTicket(root, cfg, { key });
    T.importTicket(root, cfg, key, { title: 'Medium priority cases get the reason Auto', type: 'bug', description: 'Only High priority cases should get it.', acceptance_criteria: [{ id: 'AC1', text: 'Only High priority cases get reason Auto.' }], source: { tool: 'tracker-read', fetched_at: '2026-11-19T10:00:00Z' } }, { actor: 'lead' });
    // two classes are asked for; one of them returns no method at all
    fakeState(ws, { test_methods: { EmptyTest: [] } });
    const part = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest', 'EmptyTest'], key, actor: 'tester' });
    assert.deepEqual([part.ok, part.complete, part.missing, part.summary.passed, part.summary.ran], [false, false, ['EmptyTest'], 1, 1]);
    assert.deepEqual(part.requested, { classes: ['CaseServiceTest', 'EmptyTest'], tests: [] });
    assert.match(part.problem, /no result came back for: EmptyTest/);
    assert.equal(listEvidenceOk(root, key, part.evidence), false, 'the receipt of the run is not ok');
    // a named method that is not in the result
    const lost = O.apexTest(root, cfg, { org: 'dev', tests: ['CaseServiceTest.thereIsNoSuchMethod'], key, actor: 'tester' });
    assert.deepEqual([lost.ok, lost.missing], [false, ['CaseServiceTest.thereIsNoSuchMethod']]);
    // a skipped method: stored as skipped, the run is not ok, and a check on it is a hold, not a failure
    fakeState(ws, { skipped_tests: ['CaseServiceTest'] });
    const skip = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'tester' });
    assert.deepEqual([skip.ok, skip.complete, skip.methods.map((m) => m.outcome), skip.summary.failed, skip.summary.skipped], [false, true, ['skipped'], 0, 1]);
    const c = assertClaim(root, key, { acceptance: 'AC1', subject: 'CaseServiceTest.appliesEscalationInBulk', field: 'outcome', operator: 'equals', expected: 'pass', receipt: skip.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(c.outcome, 'HOLD');
    assert.match(c.reasons.join(' '), /skipped/);
    // control: a method that fails is a complete run and a failure
    fakeState(ws, { skipped_tests: [], failing_tests: ['CaseServiceTest'] });
    const red = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'tester' });
    assert.deepEqual([red.ok, red.complete, red.missing, red.summary.failed], [false, true, [], 1]);
    const f = assertClaim(root, key, { acceptance: 'AC1', subject: 'CaseServiceTest.appliesEscalationInBulk', field: 'outcome', operator: 'equals', expected: 'pass', receipt: red.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(f.outcome, 'FAIL');
  } finally { cleanup(ws); }
});
const listEvidenceOk = (root, key, id) => { const hit = JSON.parse(fs.readFileSync(path.join(evidenceDir(root, key), `${id}.json`), 'utf8')); return hit.ok !== false && hit.payload?.ok !== false; };

test('apex run: the run is on record before it is sent; when its end is not known the same code is not sent again until someone looked', async () => {
  const { fakeState } = await import('./helpers.mjs');
  const { listEffects, reconcile } = await import('../engine/lib/effects.js');
  const { readSfJournal } = await import('./fixtures/sim.mjs');
  const ws = makeWorkspace();
  try {
    const { root, cfg } = ws;
    const key = 'INP-10';
    T.openTicket(root, cfg, { key });
    O.canary(root, cfg, 'dev');
    const file = `vault/tickets/${key}/work/a.apex`;
    const other = `vault/tickets/${key}/work/b.apex`;
    fs.writeFileSync(path.join(root, file), "insert new Case(Subject = 'Orgtomo test case one');\n");
    fs.writeFileSync(path.join(root, other), "insert new Case(Subject = 'Orgtomo test case two');\n");
    const before = readSfJournal(ws.stateFile).filter((e) => e.scope.org === 't-dev' && e.op === 'apex run').length; // the e-mail check of the sandbox may have run code itself
    const runs = () => readSfJournal(ws.stateFile).filter((e) => e.scope.org === 't-dev' && e.op === 'apex run').length - before;
    const fx = () => listEffects(root, { ticket: key }).filter((e) => e.kind === 'apex-run').map((e) => e.state);
    // a planned failure of the stand-in CLI; its counters start again with every plan
    const plan = (faults) => { fs.rmSync(`${ws.stateFile}.faults.json`, { force: true }); fakeState(ws, { faults }); };
    // a run that works: one action, committed, with the receipt of the run
    const one = O.apexRun(root, cfg, { org: 'dev', file, key, actor: 'reproducer' });
    assert.deepEqual([one.ok, fx(), runs()], [true, ['committed'], 1]);
    assert.equal(listEffects(root, { ticket: key })[0].evidence, one.evidence);
    // the request is sent and no answer comes back
    plan([{ op: 'apex run', org: 't-dev', times: 1, message: 'ETIMEDOUT: the request was sent and no answer came back', name: 'RequestTimeout' }]);
    const lost = O.apexRun(root, cfg, { org: 'dev', file, key, actor: 'reproducer' });
    assert.deepEqual([lost.ok, lost.uncertain, fx()], [false, true, ['committed', 'uncertain']]);
    assert.match(lost.next, /Do not send it again\. Look at the org and record what you find: orgtomo effects reconcile fx_/);
    plan([]);
    // the same code again: refused, and nothing is sent
    const sentBefore = runs();
    assert.throws(() => O.apexRun(root, cfg, { org: 'dev', file, key, actor: 'reproducer' }), (e) => e.code === 'RUN_UNCERTAIN' && /nobody knows how that run ended/.test(e.message));
    assert.equal(runs(), sentBefore);
    // other code is another action
    assert.equal(O.apexRun(root, cfg, { org: 'dev', file: other, key, actor: 'reproducer' }).ok, true);
    // someone looks at the org and records that the case is not there: now the code may be sent again
    const look = O.query(root, cfg, { org: 'dev', soql: "SELECT Id FROM Case WHERE Subject = 'Orgtomo test case one' LIMIT 5", key, actor: 'tester' });
    reconcile(root, lost.action, { observed: 'absent', evidence: look.evidence });
    const again = O.apexRun(root, cfg, { org: 'dev', file, key, actor: 'reproducer' });
    assert.equal(again.ok, true);
    assert.deepEqual(listEffects(root, { ticket: key, open: true }), []);
    // a login that is missing: the CLI never sent anything, so the end is known (nothing ran) and a new try is allowed
    plan([{ op: 'apex run', org: 't-dev', times: 1, message: 'No authorization information found for t-dev.', name: 'NamedOrgNotFoundError' }]);
    const noLogin = O.apexRun(root, cfg, { org: 'dev', file: other, key, actor: 'reproducer' });
    assert.deepEqual([noLogin.ok, noLogin.uncertain || false], [false, false]);
    plan([]);
    assert.equal(O.apexRun(root, cfg, { org: 'dev', file: other, key, actor: 'reproducer' }).ok, true);
    // without a ticket nothing is sent: there would be no record to find it by
    assert.throws(() => O.apexRun(root, cfg, { org: 'dev', file, actor: 'reproducer' }), (e) => e.code === 'NO_TICKET');
  } finally { cleanup(ws); }
});

test('parity: what the build deletes is looked for in the target; still there is a difference, gone is a match, not askable is a hold', async () => {
  const { fakeState } = await import('./helpers.mjs');
  const ws = makeWorkspace();
  try {
    const { root, cfg } = ws;
    const key = 'INP-11';
    T.openTicket(root, cfg, { key });
    const comps = [{ ref: 'ApexClass:CaseService', path: CLS, change: 'modify' }, { ref: 'ApexTrigger:CaseTrigger', path: TRG, change: 'delete' }];
    // the trigger is still in the target org
    assert.ok(fs.existsSync(path.join(ws.orgDirs['t-uat'], 'triggers', 'CaseTrigger.trigger')));
    let p = O.parity(root, cfg, { key, org: 'uat', components: comps, actor: 'lead' });
    assert.equal(p.ok, false);
    assert.deepEqual(p.rows.map((r) => `${r.ref} ${r.status}`), ['ApexClass:CaseService same', 'ApexTrigger:CaseTrigger still_present']);
    assert.match(p.rows[1].note, /Planned as deleted, and it is still in uat/);
    // a person deletes it in the target: now the org matches
    fs.rmSync(path.join(ws.orgDirs['t-uat'], 'triggers', 'CaseTrigger.trigger'));
    fs.rmSync(path.join(ws.orgDirs['t-uat'], 'triggers', 'CaseTrigger.trigger-meta.xml'), { force: true });
    p = O.parity(root, cfg, { key, org: 'uat', components: comps, actor: 'lead' });
    assert.deepEqual([p.ok, p.rows[1].status, p.holds], [true, 'gone', []]);
    // the org cannot be asked about the trigger: not a match, a hold for a person
    // the first retrieve of a parity check reads what the build changed; the second one asks for what it deletes
    fs.rmSync(`${ws.stateFile}.faults.json`, { force: true });
    fakeState(ws, { faults: [{ op: 'project retrieve start', org: 't-uat', skip: 1, times: 1, message: 'INSUFFICIENT_ACCESS: the user may not read ApexTrigger' }] });
    p = O.parity(root, cfg, { key, org: 'uat', components: comps, actor: 'lead' });
    assert.equal(p.rows[1].status, 'check_manually');
    assert.match(p.rows[1].note, /uat could not be asked whether it is gone/);
    assert.equal(p.holds.length, 1, 'a deletion nobody could look at keeps the target from being called ready');
    assert.match(p.holds[0].problem, /ApexTrigger:CaseTrigger is planned as deleted, and uat could not be asked whether it is gone\. Look in the org and confirm/);
  } finally { cleanup(ws); }
});

test('human decisions: an approval or a rejection that does not come from a person\'s own channel records nothing', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  try {
    const { root, cfg } = ws;
    const key = 'INP-12';
    const d = driver(ws, key, { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan({ approveIt: false });
    const waiting = () => { const t = T.loadTicket(root, key); return [t.status, t.await?.kind, t.stages.plan.approved || null]; };
    assert.deepEqual(waiting(), ['awaiting_human', 'approval', null]);
    for (const source of ['agent', 'mcp', 'tracker-comment', 'claude-code:PreToolUse', 'ui ', '']) {
      assert.throws(() => T.human.approve(root, cfg, key, { note: 'looks fine', source }), code('HUMAN_ONLY'), JSON.stringify(source));
      assert.throws(() => T.human.reject(root, cfg, key, { note: 'the plan misses the bulk case', source }), code('HUMAN_ONLY'), JSON.stringify(source));
    }
    assert.deepEqual(waiting(), ['awaiting_human', 'approval', null], 'nothing was decided');
    // a person's own channels still work
    assert.equal(T.human.approve(root, cfg, key, { note: 'ok', source: 'claude-code:UserPromptSubmit' }).approved, 'plan');
  } finally { cleanup(ws); }
});

test('human decisions: the source "demo" decides only inside a demo project', () => {
  const ws = makeWorkspace({ overrides: PATIENT });
  try {
    const { root, cfg } = ws;
    const d = driver(ws, 'INP-13', { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan({ approveIt: false });
    assert.throws(() => T.human.approve(root, cfg, 'INP-13', { note: 'DEMO: approved by the demo itself', source: 'demo' }), code('HUMAN_ONLY'), 'a real project is not approved by "demo"');
    assert.equal(T.loadTicket(root, 'INP-13').stages.plan.approved || null, null);
  } finally { cleanup(ws); }
});

test('text handling: a hostile source file does not slow the readers down, and text is escaped whole', async () => {
  const { analyzeApex } = await import('../engine/lib/graph/apex.js');
  const { xmlComplete } = await import('../engine/lib/xml.js');
  const { reEscape } = await import('../engine/lib/util.js');
  const { cell } = await import('../engine/lib/ui/delivery.js');
  // a query after comments is still read as a query
  const cls = "public class Q {\n  public static void go() {\n    List<Case> a = [ /* note */ // why\n      SELECT Id, Subject FROM Case WHERE Priority = 'High'];\n    List<List<SObject>> b = [ /* note */ FIND 'x' IN ALL FIELDS RETURNING Case(Id)];\n  }\n}\n";
  // what the reader is told about the org: the objects it may name, with every field taken as known
  const org = { case: 'Case' };
  const ctx = (self) => ({ self, object: (n) => org[String(n).toLowerCase()] || null, field: (o, n) => (/__r$/i.test(n) ? null : { name: n, known: true }), target: () => null, cls: () => null, fieldOwners: () => [], has: () => false });
  const seen = analyzeApex(cls, ctx('Q'));
  const text = JSON.stringify(seen);
  assert.match(text, /Case\.Subject|"Subject"/, 'the field of the query after the comments is found');
  assert.match(text, /SOSL search is not mapped to fields/, 'the search after a comment is named as not mapped');
  // a file made of comment starts and ends: the reader comes back, with the amount of work a normal file takes.
  // Measured as the reader's own steps (the length it had to look at), not as time on a clock.
  const hostile = `public class H { void go() { Object o = [/*${'*//*'.repeat(20000)} ]; } }`;
  const t0 = process.cpuUsage();
  analyzeApex(hostile, ctx('H'));
  const spent = process.cpuUsage(t0);
  assert.ok((spent.user + spent.system) / 1000 < 5000, `the hostile file took ${(spent.user + spent.system) / 1000} ms of processor time`);
  // XML: complete, cut off, a name with a dot, a comment that is built from pieces, a comment that never ends
  assert.deepEqual(['<?xml version="1.0"?><!-- a --><Flow><x/></Flow>', '<Flow><x/>', '<!-- c --><Flow/> <!-- t -->', '<a.b>1</a.b>', '<a.b>1</axb>', '<!-<!-- x -->- <Flow></Flow>', '<Flow><!-- never closed'].map(xmlComplete), [true, false, true, true, false, true, false]);
  // a text put into a pattern matches itself and nothing else, the backslash included
  for (const raw of ['1.2.3', 'a(b)[c]{d}', 'x\\y', 'p|q^r$', 'a+b*c?']) { assert.ok(new RegExp(`^${reEscape(raw)}$`).test(raw), raw); assert.ok(!new RegExp(`^${reEscape(raw)}$`).test(`${raw}x`)); }
  assert.ok(!new RegExp(`^${reEscape('1.2')}$`).test('1x2'), 'a dot is a dot');
  // a table cell: the backslash is escaped before the bar, so a value cannot end the cell
  assert.equal(cell('a|b'), 'a\\|b');
  assert.equal(cell('a\\|b'), 'a\\\\\\|b');
  assert.equal(cell('ends with \\'), 'ends with \\\\');
});
