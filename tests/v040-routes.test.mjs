// 0.4 routes and repairs: what a ticket is decides its path; a bug is shown
// before it is diagnosed; one repair count for the whole ticket; a block says
// what kind it is; an approval is an approval of one exact output.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorkspace, cleanup, fakeState, writeOut, claimReproFailure } from './helpers.mjs';
import { driver, TARGET_CASE } from './fixtures/delivery.mjs';
import { readSfJournal } from './fixtures/sim.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import { addEvidence } from '../engine/lib/evidence.js';
import { assertClaim, listClaims } from '../engine/lib/claims.js';
import { decide, repairStatus, repairCap } from '../engine/lib/repair.js';
import { intend, listEffects } from '../engine/lib/effects.js';
import { currentIntent, intentHistory, intentDiff } from '../engine/lib/acceptance.js';
import { listDecisions, approvalStanding } from '../engine/lib/decisions.js';
import { stagesForRoute, routeOf } from '../engine/lib/routes.js';
import { HUMAN_ACTIONS } from '../engine/lib/human-actions.js';
import { loadConfig, validateConfig, LOOP_HARD_CAP } from '../engine/lib/config.js';
import { doctor } from '../engine/lib/doctor.js';
import { stringify } from '../engine/lib/yaml.js';
import { nowLine } from '../engine/lib/pages/story.js';

const code = (c) => (e) => e.code === c;
const events = (t) => t.history.map((h) => h.event);
const mutating = (ws, org) => readSfJournal(ws.stateFile).filter((e) => (!org || e.scope.org === org) && /^(apex run$|project deploy)/.test(e.op)).map((e) => `${e.scope.org}:${e.op}`);
const setConfig = (ws, file, change) => { const cfg = loadConfig(ws.root); change(cfg[file]); fs.writeFileSync(path.join(ws.root, 'orgtomo.config', `${file}.yaml`), stringify(cfg[file])); ws.cfg = loadConfig(ws.root); };

// ------------------------------------------------------------------ routes

test('routes: a question is answered and closed; it never plans, builds or deploys', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    assert.deepEqual(stagesForRoute(root, 'question').map((s) => s.id), ['open', 'ask', 'done']);
    assert.deepEqual(stagesForRoute(root, 'bug').map((s) => s.id), ['open', 'understand', 'repro', 'plan', 'build', 'test', 'review', 'handoff', 'close', 'done']);
    const d = driver(ws, 'QST-1', { type: 'question' });
    const t = d.open();
    assert.equal(routeOf(t), 'question');
    assert.equal(t.stage, 'ask');
    const n = T.next(root, cfg, 'QST-1');
    assert.equal(n.do[0].who, 'analyst');
    assert.equal(n.do[0].contract, 'answer');
    const before = mutating(ws).length;
    // nothing that changes an org is available to a question
    fs.writeFileSync(path.join(ws.L.ticketDir('QST-1'), 'work', 'a.apex'), "insert new Case(Subject = 'x');\n");
    assert.throws(() => O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/QST-1/work/a.apex', key: 'QST-1', actor: 'analyst' }), code('QUESTION_READ_ONLY'));
    assert.throws(() => O.backup(root, cfg, { key: 'QST-1', refs: ['ApexClass:CaseService'], actor: 'analyst' }), code('QUESTION_READ_ONLY'));
    assert.throws(() => O.deploy(root, cfg, { key: 'QST-1', paths: ['source/dev/force-app/main/default/classes/CaseService.cls'], actor: 'builder', ticket: T.loadTicket(root, 'QST-1') }), code('QUESTION_READ_ONLY'));
    assert.throws(() => T.submit(root, cfg, 'QST-1', 'plan', { actor: 'planner' }), code('WRONG_STAGE'));
    assert.throws(() => T.requirementChanged(root, cfg, 'QST-1', { reason: 'Something else is wanted now.' }), code('QUESTION_READ_ONLY'));
    // an answer separates what is configured from what was seen running, and says what it cannot see
    const fact = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id, Subject FROM Case LIMIT 5', key: 'QST-1', actor: 'analyst' }).evidence;
    const brain = addEvidence(root, 'QST-1', { kind: 'brain', org: 'dev', actor: 'analyst', summary: 'CaseService in the org map', payload: { ref: 'ApexClass:CaseService' } }).id;
    const answer = (facts) => ({ key: 'QST-1', question: 'Who can change the escalation reason of a case?', answer_plain: 'The class CaseService sets the reason when a case is saved. No flow writes it in the retrieved source.', facts, coverage: 'Apex classes, triggers and flows of the retrieved source of dev.', blind_spots: ['Reports and managed package code were not read.'], next_safe_action: 'Open a ticket if the rule has to change.', mutations: 0, claims: [{ id: 'C1', text: 'CaseService is in the org map of dev.', proof: [brain] }] });
    writeOut(ws, 'QST-1', '01-answer', answer([{ kind: 'observed-run', text: 'The class ran and set the reason for a Medium case.', proof: [brain] }, { kind: 'configuration', text: 'CaseService assigns Escalation_Reason__c.', proof: [] }]));
    let r = T.submit(root, cfg, 'QST-1', 'ask', { actor: 'analyst' });
    assert.equal(r.passed, false);
    const why = r.failed.find((f) => f.id === 'answer-grounded').details.join(' | ');
    assert.match(why, /fact 1 \(observed-run\) is called an observed run, but none of its proof observed a run \(brain\)/);
    assert.match(why, /fact 2 \(configuration\) has no proof/);
    writeOut(ws, 'QST-1', '01-answer', answer([{ kind: 'configuration', text: 'CaseService assigns Escalation_Reason__c.', component: 'ApexClass:CaseService', proof: [brain] }, { kind: 'observed-run', text: 'Cases exist in dev with a Subject.', proof: [fact] }, { kind: 'suggestion', text: 'A validation rule could make the reason required.' }]));
    r = T.submit(root, cfg, 'QST-1', 'ask', { actor: 'analyst' });
    assert.equal(r.done, true, JSON.stringify(r.failed));
    const done = T.loadTicket(root, 'QST-1');
    assert.equal(done.status, 'done');
    assert.deepEqual(Object.keys(done.stages), ['open', 'ask']);
    assert.ok(!events(done).some((e) => ['loop', 'handoff_started', 'pack_ready'].includes(e)));
    assert.equal(mutating(ws).length, before, 'no deploy and no anonymous Apex ran');
    assert.ok(!fs.existsSync(path.join(ws.L.ticketDir('QST-1'), '03-plan.json')));
  } finally { cleanup(ws); }
});

test('routes: a feature records the behaviour of today; a failure is not made up, and a bug cannot skip its reproduction', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const f = driver(ws, 'FTR-1', { type: 'feature' });
    f.open(); f.understand();
    assert.equal(T.loadTicket(root, 'FTR-1').stage, 'repro');
    // a feature that is written up as a bug
    let r = f.repro({ mode: 'bug', expectPass: false });
    assert.equal(r.passed, false);
    assert.match(r.failed.find((x) => x.id === 'repro-proof').details[0], /This is a feature ticket: record how the org behaves today \(mode "feature"\)\. No failure is to be shown here, and none may be made up/);
    r = f.repro();
    assert.equal(r.passed, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws.L.ticketDir('FTR-1'), '02-repro.json'), 'utf8')).mode, 'feature');
    assert.equal(T.loadTicket(root, 'FTR-1').stage, 'plan');
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws.L.ticketDir('FTR-1'), '02-repro.json'), 'utf8')).checks, undefined, 'no failing check is asked of a feature');
    f.plan(); f.build(); f.test(); f.review();
    assert.equal(f.pack().org, 'uat');
    assert.deepEqual(events(T.loadTicket(root, 'FTR-1')).filter((e) => ['imported', 'path', 'loop', 'handoff_started', 'pack_ready'].includes(e)), ['imported', 'path', 'handoff_started', 'pack_ready']);
    // a bug that is written up as "today's behaviour" to avoid showing the failure
    const b = driver(ws, 'BUG-1', { type: 'bug' });
    b.open(); b.understand();
    r = b.repro({ mode: 'feature', expectPass: false });
    assert.equal(r.passed, false);
    assert.match(r.failed.find((x) => x.id === 'repro-proof').details[0], /This is a bug ticket: the failure has to be reproduced \(mode "bug"\)/);
    assert.equal(T.loadTicket(root, 'BUG-1').stage, 'repro');
  } finally { cleanup(ws); }
});

test('routes: the lite path is for a narrow low-risk change; access, automation and removals take the full path', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    const path4 = (key, affected, opts = {}) => { const d = driver(ws, key, { type: 'config' }); d.open(); d.understand({ affected, lite: true, risk: 'low', ...opts }); const t = T.loadTicket(root, key); return { path: t.path, why: t.history.find((h) => h.event === 'path').why }; };
    // a help text on one field
    const help = path4('CFG-1', [{ component: 'CustomField:Case.Escalation_Reason__c', why: 'the help text is unclear', change: 'help-text' }]);
    assert.equal(help.path, 'lite', help.why);
    // the same field, and nobody said what kind of change
    const vague = path4('CFG-2', [{ component: 'CustomField:Case.Escalation_Reason__c', why: 'something on the field' }]);
    assert.equal(vague.path, 'full');
    assert.match(vague.why, /a change whose kind is not stated is not one of picklist-value, help-text, label/);
    // removing a permission is never lite, whatever the risk estimate says
    const perm = path4('CFG-3', [{ component: 'PermissionSet:Support_Agent', why: 'drop the edit right', change: 'remove' }]);
    assert.equal(perm.path, 'full');
    assert.match(perm.why, /a change to PermissionSet decides access, automation or integration/);
    const flow = path4('CFG-4', [{ component: 'Flow:Case_AfterSave_Notify_Owner', why: 'reword one message', change: 'label' }]);
    assert.equal(flow.path, 'full');
    const gone = path4('CFG-5', [{ component: 'CustomField:Case.Escalation_Reason__c', why: 'not used any more', change: 'remove' }]);
    assert.match(gone.why, /something is removed/);
    const risky = path4('CFG-6', [{ component: 'CustomLabels:CustomLabels', why: 'one label' }], { risk: 'medium' });
    assert.match(risky.why, /the risk is medium/);
    // lite keeps the stages that protect: the build with its gates, the test and the review are all there
    const lite = T.loadTicket(root, 'CFG-1');
    assert.equal(lite.stage, 'repro');
    assert.equal(T.next(root, ws.cfg, 'CFG-1').mode, 'light');
    assert.deepEqual(stagesForRoute(root, 'config').map((s) => s.id).filter((s) => ['build', 'test', 'review', 'handoff'].includes(s)), ['build', 'test', 'review', 'handoff']);
    // a bug is never lite
    const b = driver(ws, 'CFG-7', { type: 'bug' }); b.open(); b.understand({ affected: [{ component: 'CustomLabels:CustomLabels', why: 'a wrong label' }], lite: true, risk: 'low' });
    assert.equal(T.loadTicket(root, 'CFG-7').path, 'full');
  } finally { cleanup(ws); }
});

test('routes: the requirement is recorded as revisions; only a human moves a ticket to another route', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const d = driver(ws, 'INT-1', { type: 'feature' });
    d.open();
    d.understand({ more: { non_goals: ['No new e-mail is sent.', 'Old cases are not changed.'], allowed_effects: ['field-update:Case.Escalation_Reason__c'] } });
    const one = currentIntent(root, 'INT-1');
    assert.equal(one.rev, 1);
    assert.deepEqual(one.acceptance.map((a) => a.id), ['AC1']);
    assert.deepEqual(one.non_goals, ['No new e-mail is sent.', 'Old cases are not changed.']);
    assert.equal(T.loadTicket(root, 'INT-1').intent.digest, one.digest);
    T.requirementChanged(root, cfg, 'INT-1', { changes: { set: [{ id: 'AC1', text: 'High and Urgent priority cases get reason Auto.' }, { id: 'AC2', text: 'Closed cases are left alone.' }] }, reason: 'The owner added Urgent and closed cases.' });
    const hist = intentHistory(root, 'INT-1');
    assert.deepEqual(hist.map((h) => h.rev), [1, 2]);
    assert.notEqual(hist[1].digest, hist[0].digest);
    assert.deepEqual(intentDiff(hist[0], hist[1]), { added: ['AC2'], removed: [], reworded: ['AC1'], non_goals_changed: false, effects_changed: false });
    assert.deepEqual(hist[0].acceptance.map((a) => a.text), ['Only High priority cases get reason Auto.'], 'the first revision is still what it was');
    // an agent has no way to change the route; the human action does, and says so in the record
    assert.equal(typeof HUMAN_ACTIONS.reroute, 'function');
    assert.throws(() => HUMAN_ACTIONS.reroute(root, cfg, ['INT-1', 'bug'], { source: 'terminal' }), /Say why/);
    const r = HUMAN_ACTIONS.reroute(root, cfg, ['INT-1', 'bug', 'It', 'turned', 'out', 'to', 'be', 'a', 'defect', 'of', 'the', 'existing', 'rule.'], { source: 'terminal' });
    assert.equal(r.route, 'bug');
    assert.equal(r.was, 'feature');
    const t = T.loadTicket(root, 'INT-1');
    assert.equal(t.stage, 'understand');
    assert.equal(routeOf(t), 'bug');
    assert.ok(listDecisions(root, 'INT-1', { verb: 'reroute' }).length === 1);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ a bug is shown before it is diagnosed

test('reproduction: a bug counts when the engine\'s check of the expected behaviour says FAIL, twice, as the user the ticket is about', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    setConfig(ws, 'orgs', (o) => { o.orgs.dev.personas = { SupportRep: { alias: 't-dev-rep' } }; });
    const st = JSON.parse(fs.readFileSync(ws.stateFile, 'utf8'));
    fs.writeFileSync(ws.stateFile, JSON.stringify({ ...st, orgs: { ...st.orgs, 't-dev-rep': st.orgs['t-dev'] }, usernames: { 't-dev-rep': 'support.rep@example.test' } }));
    const d = driver(ws, 'RPR-1', { type: 'bug', reportedAs: 'SupportRep' });
    d.open(); d.understand();
    // each refused attempt below is looked at on its own; the limit on attempts is not what this test is about
    const again = () => { const t = T.loadTicket(root, 'RPR-1'); T.persist(root, { ...t, status: 'running', await: null, stages: { ...t.stages, repro: { status: 'pending', attempts: 0 } } }); };
    const why = (r) => { again(); return r.failed.find((f) => f.id === 'repro-proof').details.join(' | '); };
    // 1. no failing check at all
    let r = d.repro({ checks: [], expectPass: false });
    assert.match(why(r), /no failing check: observe the symptom, assert the EXPECTED behaviour/);
    // 2. seen with the administrator login only
    const asAdmin = claimReproFailure(ws, 'RPR-1');
    r = d.repro({ checks: asAdmin.checks, expectPass: false });
    assert.match(why(r), /was observed with the administrator login\. The ticket is about "SupportRep"/);
    // 3. a real query about something else
    const other = O.query(root, ws.cfg, { org: 'dev', soql: 'SELECT Id, Subject FROM Case LIMIT 5', key: 'RPR-1', actor: 'reproducer' }).evidence;
    const unrelated = assertClaim(root, 'RPR-1', { acceptance: 'AC1', subject: '500000000000042AAA', field: 'Escalation_Reason__c', operator: 'equals', expected: null, receipt: other, org: 'dev', persona: 'SupportRep' }, { actor: 'reproducer' });
    assert.equal(unrelated.outcome, 'HOLD');
    r = d.repro({ checks: [unrelated.id], expectPass: false });
    assert.match(why(r), new RegExp(`${unrelated.id} could not be checked`));
    // 4. seen as the right user, once
    const once = claimReproFailure(ws, 'RPR-1', { persona: 'SupportRep' });
    r = d.repro({ checks: [once.checks[0]], expectPass: false });
    assert.match(why(r), /the failure was observed once/);
    // 5. the expected behaviour holds: nothing is reproduced
    fakeState(ws, { queries: { [`FROM Case WHERE Id = '${TARGET_CASE}'`]: [{ attributes: { type: 'Case' }, Id: TARGET_CASE, Escalation_Reason__c: null }] } });
    const fine = O.observeRecord(root, ws.cfg, { org: 'dev', object: 'Case', id: TARGET_CASE, fields: ['Escalation_Reason__c'], key: 'RPR-1', actor: 'reproducer', persona: 'SupportRep' });
    const passes = assertClaim(root, 'RPR-1', { acceptance: 'AC1', subject: TARGET_CASE, field: 'Escalation_Reason__c', operator: 'equals', expected: null, receipt: fine.evidence, org: 'dev', persona: 'SupportRep' }, { actor: 'reproducer' });
    r = d.repro({ checks: [passes.id, ...once.checks], expectPass: false });
    assert.match(why(r), new RegExp(`${passes.id} says PASS: the expected behaviour holds there`));
    // 6. the cause rests on reading source only
    const brain = addEvidence(root, 'RPR-1', { kind: 'brain', org: 'dev', actor: 'reproducer', summary: 'read the class', payload: {} }).id;
    r = d.repro({ checks: once.checks, rootCause: { text: 'The class has the wrong condition in applyEscalation.', proof: [brain] }, expectPass: false });
    assert.match(why(r), /root_cause rests on reading source or documentation only/);
    // 7. through the user interface as SupportRep, and it is still there after a second read: reproduced
    const journey = addEvidence(root, 'RPR-1', { kind: 'ui-journey', org: 'dev', actor: 'reproducer', summary: 'SupportRep edits the Subject of a Medium case', payload: { journey: 'case-subject-edit', readback: { subject: '500000000000042AAA', fields: { Escalation_Reason__c: 'Auto' }, before: { Escalation_Reason__c: null } } }, scope: { persona: { name: 'SupportRep', principal: 'support.rep@example.test' } } });
    const ui = assertClaim(root, 'RPR-1', { acceptance: 'AC1', subject: '500000000000042AAA', field: 'Escalation_Reason__c', operator: 'equals', expected: null, receipt: journey.id, org: 'dev', persona: 'SupportRep' }, { actor: 'reproducer' });
    assert.equal(ui.outcome, 'FAIL');
    assert.equal(ui.actual, 'Auto');
    r = d.repro({ checks: [ui.id, once.checks[1]], more: { actor: 'SupportRep', inputs: 'A Medium priority case with an empty reason; only the Subject is edited.' }, rootCause: { text: 'Which automation writes the reason is not known yet; two flows and one class can.', proof: [journey.id], confirmed: false, confirm_by: 'A debug log of the save as SupportRep.' } });
    assert.equal(r.passed, true);
    assert.equal(T.loadTicket(root, 'RPR-1').stage, 'plan');
  } finally { cleanup(ws); }
});

test('reproduction: a defect that cannot be shown stops for evidence; nothing is planned or changed', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const d = driver(ws, 'NSE-1', { type: 'bug' });
    d.open(); d.understand();
    const before = mutating(ws).length;
    const r = d.repro({ reproduced: false, expectPass: false });
    assert.equal(r.awaiting, 'not_reproduced');
    const t = T.loadTicket(root, 'NSE-1');
    assert.equal(t.status, 'awaiting_human');
    assert.equal(t.stage, 'repro');
    assert.match(T.next(root, cfg, 'NSE-1').say, /Do not plan a fix for something that was not reproduced/);
    assert.throws(() => T.submit(root, cfg, 'NSE-1', 'plan', { actor: 'planner' }), code('NOT_RUNNING'));
    assert.throws(() => O.deploy(root, cfg, { key: 'NSE-1', paths: ['source/dev/force-app/main/default/classes/CaseService.cls'], actor: 'builder', ticket: t }), code('WRONG_STAGE'));
    assert.equal(mutating(ws).length, before);
    assert.equal(repairStatus(root, cfg, t).used, 0);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ the repair meter

test('repair meter: failed test, then two failures after a human deploy: repair 1, repair 2, stop. No fourth build, no deploy to the target by the team', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    assert.equal(repairCap(cfg), 2);
    const d = driver(ws, 'RPM-1', { type: 'bug' });
    d.open(); d.understand(); d.repro();
    // build 1 fails its test in the build org
    let r = d.round({ failTest: true });
    assert.equal(r.loop, 1);
    assert.equal(r.repairs_used, 1);
    assert.equal(T.loadTicket(root, 'RPM-1').stage, 'plan');
    // build 2 passes, goes to the target, and fails there
    d.round();
    d.pack(); d.deployed('uat'); assert.equal(d.parity('uat').ok, true);
    r = d.retest('uat', { fail: true });
    assert.equal(r.target_failed, 'uat');
    assert.equal(r.repairs_used, 1, 'a failure in the target is not charged before the build org shows it too');
    assert.equal(T.next(root, cfg, 'RPM-1').do[0].who, 'reproducer');
    assert.throws(() => T.confirmTargetFailure(root, cfg, 'RPM-1', { actor: 'reproducer' }), code('NOT_CONFIRMED'));
    assert.equal(d.reproduceInBuild({ shows: true }).outcome, 'FAIL');
    r = T.confirmTargetFailure(root, cfg, 'RPM-1', { actor: 'reproducer' });
    assert.equal(r.loop, 2);
    let t = T.loadTicket(root, 'RPM-1');
    assert.equal(t.stage, 'plan');
    assert.equal(t.handoff, null, 'the hand-over starts again later, with a new pack and a new human deploy');
    assert.equal(t.previous_handoffs.length, 1);
    assert.throws(() => T.confirmTargetFailure(root, cfg, 'RPM-1', { actor: 'reproducer' }), code('WRONG_STAGE'), 'the same notification again changes nothing');
    assert.equal(repairStatus(root, cfg, t).used, 2);
    // build 3 passes, goes to the target, and fails there again
    d.round();
    assert.equal(d.pack().org, 'uat');
    d.deployed('uat'); d.parity('uat');
    d.retest('uat', { fail: true });
    d.reproduceInBuild({ shows: true });
    r = T.confirmTargetFailure(root, cfg, 'RPM-1', { actor: 'reproducer' });
    assert.equal(r.escalated, true);
    t = T.loadTicket(root, 'RPM-1');
    assert.equal(t.status, 'escalated');
    assert.equal(t.loops, 2, 'the count is kept');
    const meter = repairStatus(root, cfg, t);
    assert.deepEqual(meter.repairs.map((x) => `${x.n}:${x.stage}:${x.kind}`), ['1:test:failed-assertion', '2:handoff:target-regression']);
    assert.deepEqual(meter.decisions.map((x) => x.decision), ['repair', 'repair', 'escalate']);
    assert.equal(meter.left, 0);
    assert.match(fs.readFileSync(path.join(ws.L.ticketDir('RPM-1'), 'escalation.md'), 'utf8'), /Repairs used: 2 of 2[\s\S]*the team does not build again by itself/);
    // exactly three builds, all in the build org; the target was never deployed to by the team
    // each build is validated (a check-only run) and then sent once as a job
    assert.equal(readSfJournal(ws.stateFile).filter((e) => e.scope.org === 't-dev' && e.op === 'project deploy start' && e.scope.async).length, 3);
    assert.deepEqual(mutating(ws, 't-uat').filter((x) => /deploy/.test(x)), []);
    // nothing brings back a build: not a resume, not a new line without a changed requirement
    // ... and the engine and the ticket page name only what the engine accepts now
    const after = T.next(root, cfg, 'RPM-1');
    assert.ok(!/orgtomo:resume/.test(JSON.stringify(after.do)), 'a resume is refused here, so it is not offered');
    assert.match(after.do[0].action, /Take the ticket over yourself\. Only if the requirement changed: \/orgtomo:do new-line RPM-1/);
    assert.match(nowLine(t).action, /Take the ticket over yourself/);
    assert.ok(!/orgtomo:resume/.test(nowLine(t).action));
    assert.throws(() => T.human.resume(root, cfg, 'RPM-1', { note: 'Try once more with another approach.' }), code('REPAIR_LIMIT'));
    assert.throws(() => HUMAN_ACTIONS['new-line'](root, cfg, ['RPM-1', 'Please', 'try', 'again', 'with', 'a', 'different', 'approach', 'this', 'time.'], { source: 'terminal' }), code('SAME_REQUIREMENT'));
    assert.throws(() => O.deploy(root, cfg, { key: 'RPM-1', paths: ['source/dev/force-app/main/default/classes/CaseService.cls'], actor: 'builder', ticket: T.loadTicket(root, 'RPM-1') }), code('WRONG_STAGE'));
    assert.equal(T.loadTicket(root, 'RPM-1').loops, 2);
    // a changed requirement, adopted by its owner, is the one way to a new line of work, and it is on record
    T.requirementChanged(root, cfg, 'RPM-1', { changes: { set: [{ id: 'AC1', text: 'High and Urgent priority cases get reason Auto.' }] }, reason: 'The owner widened the rule to Urgent.' });
    const line = HUMAN_ACTIONS['new-line'](root, cfg, ['RPM-1', 'The', 'owner', 'widened', 'the', 'rule', 'to', 'Urgent', 'cases.'], { source: 'terminal' });
    assert.equal(line.lineage, 'RPM-1~2');
    assert.equal(line.previous, 'RPM-1');
    t = T.loadTicket(root, 'RPM-1');
    assert.equal(t.loops, 0);
    assert.equal(repairStatus(root, cfg, t).used, 0);
    assert.deepEqual(repairStatus(root, cfg, t).lineages.map((l) => l.lineage), ['RPM-1', 'RPM-1~2']);
    assert.equal(repairStatus(root, cfg, { ...t, lineage: 'RPM-1' }).used, 2, 'the old line keeps its repairs');
  } finally { cleanup(ws); }
});

test('repair meter: the same failure reported twice is charged once; a review that asks for changes uses the same count', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const d = driver(ws, 'RPM-2', { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan(); d.build(); d.test();
    // the reviewer asks for changes: repair 1
    const r = d.review({ verdict: 'changes' });
    assert.equal(r.loop, 1);
    const t = T.loadTicket(root, 'RPM-2');
    assert.equal(t.stage, 'plan');
    assert.equal(repairStatus(root, cfg, t).repairs[0].kind, 'review-changes');
    // the engine is told about the very same failure again (a retried submit, a duplicate notification)
    const f = { ticket: t, stage: 'review', target: 'dev', kind: 'review-changes', artifact: 'E-same', result: 'same report', reason: 'x' };
    const first = decide(root, cfg, f);
    const again = decide(root, cfg, f);
    const third = decide(root, cfg, { ...f, ticket: { ...t, rev: 999 } });
    assert.equal(first.replayed, false);
    assert.equal(first.decision, 'repair');
    assert.equal(again.replayed, true);
    assert.equal(again.decision, 'repair');
    assert.equal(again.repair_n, first.repair_n);
    assert.equal(third.replayed, true);
    assert.equal(repairStatus(root, cfg, t).used, 2, 'two different failures, two repairs; the duplicates added nothing');
    // a third, different failure: no repair is left
    assert.equal(decide(root, cfg, { ...f, result: 'another report' }).decision, 'escalate');
    assert.equal(repairStatus(root, cfg, t).used, 2);
    // a project may be stricter, never looser
    setConfig(ws, 'pipeline', (p) => { p.loop = { max: 1 }; });
    assert.equal(repairCap(ws.cfg), 1);
    setConfig(ws, 'pipeline', (p) => { p.loop = { max: 0 }; });
    assert.equal(repairCap(ws.cfg), 0);
    setConfig(ws, 'pipeline', (p) => { p.loop = { max: 9 }; });
    assert.equal(repairCap(ws.cfg), 2);
    assert.ok(validateConfig(ws.cfg).warnings.some((w) => /above the hard cap; 2 is used/.test(w)));
    const bad = loadConfig(root); bad.pipeline.repair = { max: 3 };
    assert.ok(validateConfig(bad).errors.some((e) => /repair\.max must be 0, 1 or 2/.test(e)));
  } finally { cleanup(ws); }
});

test('repair meter: doctor, the control panel and the configuration page name the cap the engine uses', () => {
  const ws = makeWorkspace();
  try {
    const cap = LOOP_HARD_CAP;
    assert.equal(repairCap(ws.cfg), cap, 'the shipped default is the cap');
    // a workspace that asks for more: doctor says which number is used, and names no other cap
    setConfig(ws, 'pipeline', (p) => { p.loop = { max: cap + 1 }; });
    const checks = doctor(ws.root).checks;
    const rules = checks.find((c) => c.id === 'rules').message;
    assert.ok(rules.startsWith(`Loop limit ${cap} (hard cap ${cap}). `), rules);
    assert.ok(checks.some((c) => c.level === 'warn' && c.message.includes(`loop.max ${cap + 1} is above the hard cap; ${cap} is used`)));
    assert.deepEqual([...checks.map((c) => c.message).join('\n').matchAll(/hard cap (\d+)/g)].map((m) => Number(m[1])), [cap], 'one number for the cap in everything doctor prints');
    // the control panel offers 0 up to the cap, and says the same number
    const panel = fs.readFileSync(path.join(import.meta.dirname, '..', 'engine', 'ui', 'app.js'), 'utf8');
    const field = /'Loops before the team stops \(hard cap (\d+)\)', select\(\[([^\]]*)\], String\(S\.pipeline\.loop_max\)/.exec(panel);
    assert.ok(field, 'the loop limit field of the control panel');
    assert.equal(Number(field[1]), cap);
    assert.deepEqual(field[2].split(',').map((x) => Number(x.trim().replace(/'/g, ''))), Array.from({ length: cap + 1 }, (_, i) => i));
    // the configuration page and the default file
    const page = fs.readFileSync(path.join(import.meta.dirname, '..', 'docs', 'CONFIGURATION.md'), 'utf8');
    const row = page.split('\n').find((l) => l.startsWith('| `loop.max` |'));
    assert.ok(row.includes(`A value above ${cap} is treated as ${cap}`), row);
    assert.deepEqual([...row.matchAll(/above (\d+)|as (\d+)/g)].map((m) => Number(m[1] || m[2])), [cap, cap]);
  } finally { cleanup(ws); }
});

test('repair meter: a failure that is not a failed expectation is a hold; nothing is charged and nothing loops by itself', () => {
  const ws2 = makeWorkspace();
  try {
    const { root, cfg } = ws2;
    const d = driver(ws2, 'HLD-2', { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan(); d.build();
    let tr = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'HLD-2', actor: 'tester' });
    const rr = O.query(root, cfg, { org: 'dev', soql: "SELECT Id FROM Case WHERE Subject = 'Orgtomo retest medium case' LIMIT 1", key: 'HLD-2', actor: 'tester' }).evidence;
    const qa = (failures) => ({ key: 'HLD-2', org: 'dev', results: [{ test: 'T1', covers: ['AC1'], outcome: 'blocked', proof: [tr.evidence] }], regression: [{ name: 'CaseServiceTest.appliesEscalationInBulk', outcome: 'pass', evidence: tr.evidence }], repro_rerun: { outcome: 'still_failing', proof: [rr] }, bulk: { tested: false, records: 0 }, verdict: 'fail', failures, claims: [{ id: 'C1', text: 'The test class ran in dev after the change.', proof: [tr.evidence] }] });
    // the data the test needs is not there
    writeOut(ws2, 'HLD-2', '05-qa', qa([{ test: 'T1', why: 'The Medium priority test case could not be created: the record type is missing in dev.', suspected_stage: 'build', kind: 'missing-data' }]));
    let s = T.submit(root, cfg, 'HLD-2', 'test', { actor: 'tester' });
    assert.equal(s.passed, true, JSON.stringify(s.failed));
    s = T.leadVerify(root, cfg, 'HLD-2', 'test', { claim: 'C1', evidence: O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'HLD-2', actor: 'lead' }).evidence, result: 'match', actor: 'lead' });
    assert.equal(s.hold, 'missing_fixture');
    assert.equal(s.repairs_used, 0);
    let t = T.loadTicket(root, 'HLD-2');
    assert.equal(t.status, 'blocked');
    assert.equal(t.await.block_kind, 'missing_fixture');
    assert.equal(t.stage, 'test', 'the ticket did not go back to the plan');
    assert.equal(repairStatus(root, cfg, t).used, 0);
    assert.equal(T.summary(t).block_kind, 'missing_fixture');
    // a human puts the data in and resumes; the same report with only words for a failure is not verified either
    T.human.resume(root, cfg, 'HLD-2', { note: 'The record type is active in dev now.' });
    // the stage is open again by itself: the Tester can hand in a new report
    assert.equal(T.loadTicket(root, 'HLD-2').stages.test.status, 'pending');
    assert.ok(T.next(root, cfg, 'HLD-2').do.some((x) => /submit HLD-2 test/.test(JSON.stringify(x))), 'the next step is one the engine accepts');
    // a person changed the org: the test run from before says nothing about now, so the old report is refused until the tests ran again
    writeOut(ws2, 'HLD-2', '05-qa', qa([{ test: 'T1', why: 'Medium cases still get the reason, I saw it in the list view.', suspected_stage: 'build', kind: 'assertion' }]));
    s = T.submit(root, cfg, 'HLD-2', 'test', { actor: 'tester' });
    assert.equal(s.passed, false);
    assert.ok(s.failed.some((g) => g.id === 'no-regression' && /was not run again/.test(g.details.join(' '))), JSON.stringify(s.failed.map((g) => [g.id, g.details])));
    tr = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'HLD-2', actor: 'tester' });
    writeOut(ws2, 'HLD-2', '05-qa', qa([{ test: 'T1', why: 'Medium cases still get the reason, I saw it in the list view.', suspected_stage: 'build', kind: 'assertion' }]));
    s = T.submit(root, cfg, 'HLD-2', 'test', { actor: 'tester' });
    assert.equal(s.passed, true, JSON.stringify(s.failed));
    s = T.leadVerify(root, cfg, 'HLD-2', 'test', { claim: 'C1', evidence: O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'HLD-2', actor: 'lead' }).evidence, result: 'match', actor: 'lead' });
    assert.equal(s.hold, 'needs_evidence');
    t = T.loadTicket(root, 'HLD-2');
    assert.match(t.await.reason, /the engine could not verify an assertion that failed/);
    assert.equal(repairStatus(root, cfg, t).used, 0);
    // trouble with tools has its own small count and then blocks; it never turns into repairs
    const f = { ticket: t, stage: 'test', target: 'dev', kind: 'transient', artifact: 'E1', reason: 'the CLI timed out' };
    assert.deepEqual([1, 2, 3].map((n) => decide(root, cfg, { ...f, result: `try ${n}` }).decision), ['retry', 'retry', 'blocked']);
    assert.equal(repairStatus(root, cfg, t).used, 0);
  } finally { cleanup(ws2); }
});

test('repair meter: a failure that only the target org shows is a difference between orgs; no repair, no code change', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const d = driver(ws, 'DRF-1', { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.round();
    d.pack(); d.deployed('uat'); d.parity('uat');
    assert.equal(d.retest('uat', { fail: true }).target_failed, 'uat');
    // the build org behaves correctly on the same build
    assert.equal(d.reproduceInBuild({ shows: false }).outcome, 'PASS');
    assert.throws(() => T.confirmTargetFailure(root, cfg, 'DRF-1', { actor: 'reproducer' }), code('NOT_CONFIRMED'));
    assert.throws(() => T.targetOnlyFailure(root, cfg, 'DRF-1', { reason: 'short' }), /Say what is different/);
    const builds = mutating(ws, 't-dev').length;
    const r = T.targetOnlyFailure(root, cfg, 'DRF-1', { reason: 'An older version of the flow Case_AfterSave_Notify_Owner is active in uat and writes the reason.', actor: 'reproducer' });
    assert.equal(r.hold, 'parity_drift');
    assert.equal(r.repairs_used, 0);
    const t = T.loadTicket(root, 'DRF-1');
    assert.equal(t.status, 'blocked');
    assert.equal(t.await.block_kind, 'parity_drift');
    assert.equal(t.stage, 'handoff', 'the work did not go back to the plan');
    assert.match(t.await.reason, /No code is changed for this/);
    assert.equal(mutating(ws, 't-dev').length, builds);
    // after a human removed the difference, the retest runs again
    T.human.resume(root, cfg, 'DRF-1', { note: 'The new flow version is active in uat now.' });
    assert.equal(T.next(root, cfg, 'DRF-1').do[0].who, 'tester');
    assert.equal(d.retest('uat').passed, true);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ blocks, changes and approvals

test('blocks: a block says what kind it is; after a lost login the work resumes with a look at what was cut off', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const d = driver(ws, 'BLK-1', { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan();
    assert.equal(T.loadTicket(root, 'BLK-1').stage, 'build');
    // a deploy is written down and then the login expires: nobody saw how it ended
    const fx = intend(root, { key: 'deploy:BLK-1:digest-1', kind: 'deploy', target: 'dev', ticket: 'BLK-1' });
    const b = T.block(root, cfg, 'BLK-1', { reason: 'The sandbox login expired: the CLI answered "expired access/refresh token".', actor: 'builder' });
    assert.equal(b.kind, 'infra');
    assert.equal(T.loadTicket(root, 'BLK-1').await.block_kind, 'infra');
    // other kinds, named or read from the reason
    for (const [key, reason, kind, want] of [['BLK-2', 'The owner has to decide which of the two record types is meant.', null, 'customer_decision'], ['BLK-3', 'The test data is missing: the fixture account does not exist in dev.', null, 'missing_fixture'], ['BLK-4', 'The acceptance criteria changed in the meeting; the owner has not adopted it yet.', 'acceptance_change', 'acceptance_change']]) {
      T.openTicket(root, cfg, { key });
      assert.equal(T.block(root, cfg, key, { reason, kind }).kind, want);
    }
    assert.throws(() => T.block(root, cfg, 'BLK-1', { reason: 'x'.repeat(20) }), /is blocked/);
    T.openTicket(root, cfg, { key: 'BLK-5' });
    assert.throws(() => T.block(root, cfg, 'BLK-5', { reason: 'Something is wrong with the org and it needs a look.', kind: 'whatever' }), /--kind must be one of/);
    // the human logs in again and resumes
    const r = T.human.resume(root, cfg, 'BLK-1', { note: 'Logged in again.' });
    assert.equal(r.resumed, true);
    const t = T.loadTicket(root, 'BLK-1');
    assert.equal(t.status, 'running');
    assert.deepEqual(t.history.at(-2).effects, [fx.effect.id], 'the action that was cut off is marked');
    assert.equal(listEffects(root, { ticket: 'BLK-1', open: true })[0].state, 'uncertain');
    // work does not go on before somebody looked
    const n = T.next(root, cfg, 'BLK-1');
    assert.equal(n.awaiting, 'reconcile');
    assert.match(n.say, /Do not repeat them\. Look first/);
    assert.match(n.do[0].action, new RegExp(`orgtomo effects reconcile ${fx.effect.id} --observed committed\\|absent --evidence`));
    assert.equal(repairStatus(root, cfg, t).used, 0, 'a block uses no repair');
  } finally { cleanup(ws); }
});

test('changes: a requirement that changes while the build runs ends the old approvals; the old plan cannot be released', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const d = driver(ws, 'CHG-1', { type: 'feature' });
    d.open(); d.understand(); d.repro(); d.plan();
    const t0 = T.loadTicket(root, 'CHG-1');
    assert.equal(t0.stage, 'build');
    const planFile = path.join(ws.L.ticketDir('CHG-1'), '03-plan.json');
    const approved = listDecisions(root, 'CHG-1', { stage: 'plan', verb: 'approve', valid: true });
    assert.equal(approved.length, 1);
    assert.equal(approved[0].digest, t0.stages.plan.approved.digest);
    assert.equal(approved[0].intent_digest, t0.intent.digest);
    assert.equal(approvalStanding(root, cfg, 'CHG-1', 'plan', { digest: approved[0].digest, intentDigest: t0.intent.digest }).ok, true);
    d.build();
    // the owner adopts a change in the middle of the work
    const r = T.requirementChanged(root, cfg, 'CHG-1', { changes: { set: [{ id: 'AC1', text: 'High and Urgent priority cases get reason Auto.' }] }, reason: 'The owner widened the rule to Urgent.', by: 'product owner' });
    assert.equal(r.stage, 'plan');
    assert.deepEqual(r.stages_reset, ['plan', 'build']);
    const t = T.loadTicket(root, 'CHG-1');
    assert.deepEqual(events(t).slice(-1), ['requirement_changed']);
    assert.equal(t.stages.plan.approved, undefined);
    // the old approval is on record and is no longer good for anything
    assert.equal(listDecisions(root, 'CHG-1', { stage: 'plan', verb: 'approve' }).length, 1);
    assert.equal(listDecisions(root, 'CHG-1', { stage: 'plan', verb: 'approve' })[0].ended_reason, 'the requirement changed');
    const standing = approvalStanding(root, cfg, 'CHG-1', 'plan', { digest: approved[0].digest, intentDigest: t.intent.digest });
    assert.equal(standing.ok, false);
    assert.match(standing.why, /no valid approval of "plan" is on record/);
    assert.equal(T.next(root, cfg, 'CHG-1').do.at(-1).who, 'planner');
    assert.ok(fs.existsSync(planFile), 'the old plan is kept as reference');
    assert.equal(listDecisions(root, 'CHG-1', { verb: 'requirement-changed' })[0].actor, 'product owner');
  } finally { cleanup(ws); }
});

test('approvals: an approval is for one exact output, by a person who may approve, and it stops counting when that person may not', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  process.env.ORGTOMO_USER = 'lead.one';
  try {
    setConfig(ws, 'pipeline', (p) => { p.approvers = { plan: ['lead.one'], review: ['lead.one', 'lead.two'] }; });
    const d = driver(ws, 'APR-1', { type: 'feature' });
    d.open(); d.understand(); d.repro(); d.plan({ approveIt: false });
    let t = T.loadTicket(root, 'APR-1');
    assert.equal(t.await.kind, 'approval');
    assert.match(t.await.digest, /^[0-9a-f]{24}$/);
    // a page that shows another version cannot approve this one
    assert.throws(() => T.human.approve(root, ws.cfg, 'APR-1', { digest: '0'.repeat(24) }), code('STALE_APPROVAL'));
    // somebody who is not an approver
    process.env.ORGTOMO_USER = 'someone.else';
    assert.throws(() => T.human.approve(root, ws.cfg, 'APR-1', { digest: t.await.digest }), code('NOT_APPROVER'));
    process.env.ORGTOMO_USER = 'lead.one';
    // the plan is edited after its gates passed: nothing is approved, the plan goes back to its author
    const planFile = path.join(ws.L.ticketDir('APR-1'), '03-plan.json');
    const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    fs.writeFileSync(planFile, JSON.stringify({ ...plan, approach: `${plan.approach} Also send an e-mail to the account owner.` }, null, 2));
    const refused = T.human.approve(root, ws.cfg, 'APR-1', { digest: t.await.digest });
    assert.equal(refused.approved, null);
    assert.equal(refused.refused, 'changed_after_check');
    t = T.loadTicket(root, 'APR-1');
    assert.equal(t.status, 'running');
    assert.equal(t.stages.plan.status, 'pending');
    assert.deepEqual(listDecisions(root, 'APR-1', { verb: 'approve' }), []);
    // submitted again as it is now, approved as it is now
    d.plan({ approveIt: false });
    t = T.loadTicket(root, 'APR-1');
    const ok = T.human.approve(root, ws.cfg, 'APR-1', { digest: t.await.digest, note: 'with the e-mail, on purpose' });
    assert.equal(ok.approved, 'plan');
    const dec = listDecisions(root, 'APR-1', { stage: 'plan', verb: 'approve', valid: true })[0];
    assert.equal(dec.actor, 'lead.one');
    assert.equal(dec.digest, T.loadTicket(root, 'APR-1').stages.plan.approved.digest);
    assert.equal(approvalStanding(root, ws.cfg, 'APR-1', 'plan', { digest: dec.digest }).ok, true);
    assert.match(approvalStanding(root, ws.cfg, 'APR-1', 'plan', { digest: 'f'.repeat(24) }).why, /it changed after the approval/);
    // the approver loses the right later: the approval no longer stands
    setConfig(ws, 'pipeline', (p) => { p.approvers = { plan: ['lead.two'], review: ['lead.two'] }; });
    const now = approvalStanding(root, ws.cfg, 'APR-1', 'plan', { digest: dec.digest });
    assert.equal(now.ok, false);
    assert.match(now.why, /was approved by lead\.one, who is not an approver \(any more\)/);
  } finally { delete process.env.ORGTOMO_USER; cleanup(ws); }
});
