// 0.4 build and review: what was built is compared with what was approved,
// the project's positive rules and the Salesforce rules are checked on the
// files, and a deploy to the build org is validated, watched and read back.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, fakeState, writeRaw, PLAN_PLATFORM, HERE } from './helpers.mjs';
import { driver } from './fixtures/delivery.mjs';
import { readSfJournal } from './fixtures/sim.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import { behaviourCheck, behaviourFacts, baseOf, sourceChanges } from '../engine/lib/behavior.js';
import { checkConventions, ruleProblems } from '../engine/lib/conventions.js';
import { platformChecks, planPlatformProblems } from '../engine/lib/sfchecks.js';
import { stripCode, methods, catchBlocks, dataOps } from '../engine/lib/apexscan.js';
import { listEffects } from '../engine/lib/effects.js';
import { listEvidence, readEvidencePayload } from '../engine/lib/evidence.js';
import { currentArtifact } from '../engine/lib/claims.js';
import { buildPack } from '../engine/lib/deploypack.js';
import { HUMAN_ACTIONS } from '../engine/lib/human-actions.js';
import { loadConfig, validateConfig } from '../engine/lib/config.js';
import { stringify } from '../engine/lib/yaml.js';

const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const SRC = 'source/dev/force-app/main/default';
const FLOW = `${SRC}/flows/Case_AfterSave_Notify_Owner.flow-meta.xml`;
const CLS = `${SRC}/classes/CaseService.cls`;
const code = (c) => (e) => e.code === c;
const abs = (ws, p) => path.join(ws.root, p);
const edit = (ws, p, fn) => fs.writeFileSync(abs(ws, p), fn(fs.readFileSync(abs(ws, p), 'utf8')));
const put = (ws, p, text) => { fs.mkdirSync(path.dirname(abs(ws, p)), { recursive: true }); fs.writeFileSync(abs(ws, p), text); };
const comp = (ref, p, change = 'modify') => ({ ref, path: p, change });
const meta = (v) => `<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata">\n    <apiVersion>${v}</apiVersion>\n    <status>Active</status>\n</ApexClass>\n`;
const calls = (ws, org = 't-dev') => readSfJournal(ws.stateFile).filter((e) => e.scope.org === org).map((e) => `${e.op}${e.scope.check_only ? ' --dry-run' : ''}${e.scope.async ? ' --async' : ''}`);
const EMAIL = (to) => `    <actionCalls>\n        <name>Send_Owner_Mail</name>\n        <actionName>emailSimple</actionName>\n        <actionType>emailSimple</actionType>\n        <faultConnector><targetReference>Update_Case_Flag</targetReference></faultConnector>\n        <inputParameters><name>emailAddresses</name><value><stringValue>${to}</stringValue></value></inputParameters>\n    </actionCalls>\n`;
/** A ticket in the build stage whose components are backed up (so the source before the ticket is on record). */
function atBuild(ws, key, refs = ['ApexClass:CaseService']) {
  T.openTicket(ws.root, ws.cfg, { key });
  T.importTicket(ws.root, ws.cfg, key, { title: 'Notify the owner when a case is escalated', type: 'feature', description: 'The owner of an escalated case gets a note.', acceptance_criteria: [{ id: 'AC1', text: 'The owner is told when a case is escalated.' }], source: { tool: 'test', fetched_at: '2026-11-19T10:00:00Z' } });
  T.persist(ws.root, { ...T.loadTicket(ws.root, key), stage: 'build' });
  return O.backup(ws.root, ws.cfg, { key, refs, actor: 'baseline' });
}
const before = (ws, key) => (c, file) => { if (c.change === 'new') return null; const b = path.join(ws.L.ticketDir(key), 'backup', 'dev', path.relative(abs(ws, SRC), file)); return fs.existsSync(b) ? fs.readFileSync(b, 'utf8') : null; };

// ------------------------------------------------------------------ what was built against what was approved

test('scope: an e-mail added inside an approved flow needs a new decision, and the decision holds for exactly those files', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    atBuild(ws, 'SCP-1', ['Flow:Case_AfterSave_Notify_Owner', 'ApexClass:CaseService']);
    assert.ok(baseOf(root, 'SCP-1').files['force-app/main/default/classes/CaseService.cls'], 'the source before the ticket is on record');
    const build = { components: [comp('Flow:Case_AfterSave_Notify_Owner', FLOW)], unit_tests_added: [] };
    const plan = { components: [{ ref: 'Flow:Case_AfterSave_Notify_Owner', change: 'modify' }], tests: [], effects: [] };
    assert.equal(behaviourCheck(root, cfg, 'SCP-1', { build, plan }).ok, true, 'nothing changed yet');
    // the plan approved the flow; the build adds an e-mail action to it
    edit(ws, FLOW, (x) => x.replace('    <start>', `${EMAIL('tester+owner@example.com')}    <start>`));
    let r = behaviourCheck(root, cfg, 'SCP-1', { build, plan });
    assert.equal(r.ok, false);
    assert.equal(r.needs_decision.length, 1);
    assert.equal(r.needs_decision[0].kind, 'email');
    assert.equal(r.needs_decision[0].id, 'Flow:Case_AfterSave_Notify_Owner#action:Send_Owner_Mail+');
    assert.match(r.needs_decision[0].detail, /to: emailAddresses=tester\+owner@example\.com/);
    assert.match(r.problems[0], /email \(to: emailAddresses=tester\+owner@example\.com\) is not an effect the approved plan lists\. The plan approved the component, not this/);
    assert.match(r.problems[0], /orgtomo human accept-change SCP-1 "Flow:Case_AfterSave_Notify_Owner#action:Send_Owner_Mail\+" <why>/);
    // way 1: the plan lists the effect (and is approved with it)
    assert.equal(behaviourCheck(root, cfg, 'SCP-1', { build, plan: { ...plan, effects: [{ kind: 'email', component: 'Flow:Case_AfterSave_Notify_Owner', why: 'AC1 asks for a note to the owner.' }] } }).ok, true);
    assert.equal(behaviourCheck(root, cfg, 'SCP-1', { build, plan: { ...plan, effects: [{ kind: 'email', component: 'Flow:Another_Flow', why: 'An e-mail of another flow.' }] } }).ok, false, 'an effect approved for another component does not cover this one');
    // way 2: a human accepts exactly this change
    writeRaw(ws, 'SCP-1', '04-build', { key: 'SCP-1', ...build, deviations: [], deploy: { org: 'dev', evidence: 'E001' }, claims: [] });
    assert.throws(() => HUMAN_ACTIONS['accept-change'](root, cfg, ['SCP-1', 'Flow:Nope#action:X+', 'because', 'the', 'owner', 'asked', 'for', 'it'], { source: 'terminal' }), /holds no change "Flow:Nope#action:X\+"/);
    assert.throws(() => HUMAN_ACTIONS['accept-change'](root, cfg, ['SCP-1', r.needs_decision[0].id, 'ok'], { source: 'terminal' }), /Say why/);
    const d = HUMAN_ACTIONS['accept-change'](root, cfg, ['SCP-1', r.needs_decision[0].id, 'The', 'owner', 'asked', 'for', 'this', 'note', 'in', 'the', 'review', 'meeting.'], { source: 'terminal' });
    assert.equal(d.kind, 'email');
    r = behaviourCheck(root, cfg, 'SCP-1', { build, plan });
    assert.equal(r.ok, true);
    assert.deepEqual(r.accepted, ['Flow:Case_AfterSave_Notify_Owner#action:Send_Owner_Mail+']);
    // the recipient changes afterwards: the files are no longer the ones that were accepted
    edit(ws, FLOW, (x) => x.replace('tester+owner@example.com', 'tester+everyone@example.com'));
    r = behaviourCheck(root, cfg, 'SCP-1', { build, plan });
    assert.equal(r.ok, false);
    assert.match(r.needs_decision[0].detail, /tester\+everyone@example\.com/);
  } finally { cleanup(ws); }
});

test('scope: an undeclared file, a removed element, a removed method and an unlinked test all stop the build', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    atBuild(ws, 'SCP-2', ['Flow:Case_AfterSave_Notify_Owner', 'ApexClass:CaseService']);
    const build = { components: [comp('Flow:Case_AfterSave_Notify_Owner', FLOW), comp('ApexClass:CaseService', CLS)], unit_tests_added: [] };
    const plan = { components: [], tests: [{ id: 'T1', covers: ['AC1'], kind: 'apex', description: 'the note is sent', class: 'CaseNotifyTest' }], regression_tests: ['CaseServiceTest'], effects: [] };
    // a file that belongs to no declared component
    edit(ws, `${SRC}/triggers/CaseTrigger.trigger`, (x) => x.replace('CaseService.applyEscalation(Trigger.new);', 'CaseService.applyEscalation(Trigger.new);\n    // a quiet extra change'));
    put(ws, `${SRC}/classes/SideService.cls`, 'public with sharing class SideService {}\n');
    let r = behaviourCheck(root, cfg, 'SCP-2', { build, plan });
    assert.deepEqual(r.undeclared.sort(), [`${SRC}/classes/SideService.cls`, `${SRC}/triggers/CaseTrigger.trigger`]);
    assert.ok(r.problems.some((p) => /triggers\/CaseTrigger\.trigger changed and belongs to no component of this build \(ApexTrigger:CaseTrigger\)/.test(p)));
    assert.deepEqual(sourceChanges(root, cfg, 'SCP-2').added, [`${SRC}/classes/SideService.cls`]);
    fs.rmSync(abs(ws, `${SRC}/classes/SideService.cls`));
    edit(ws, `${SRC}/triggers/CaseTrigger.trigger`, (x) => x.replace('\n    // a quiet extra change', ''));
    assert.equal(behaviourCheck(root, cfg, 'SCP-2', { build, plan }).ok, true);
    // something that was there is gone, and nobody wrote it down
    edit(ws, FLOW, (x) => x.replace(/    <actionCalls>[\s\S]*?<\/actionCalls>\n/, ''));
    edit(ws, CLS, (x) => x.replace(/\n    public static List<Case> openCases[\s\S]*?\n    }\n/, '\n'));
    r = behaviourCheck(root, cfg, 'SCP-2', { build, plan });
    assert.deepEqual(r.needs_decision.map((f) => `${f.id} ${f.kind}`).sort(), ['ApexClass:CaseService#method:openCases- removal', 'Flow:Case_AfterSave_Notify_Owner#action:Call_Service- removal']);
    assert.equal(behaviourCheck(root, cfg, 'SCP-2', { build, plan: { ...plan, effects: [{ kind: 'removal', why: 'Both are replaced by the new note; AC1.' }] } }).ok, true, 'a removal the plan documents is fine');
    // a component that is deleted
    const del = behaviourFacts(root, cfg, 'SCP-2', [comp('ApexClass:CaseService', CLS, 'delete')]);
    assert.deepEqual(del.map((f) => `${f.kind}:${f.sensitive}`), ['removal:true']);
    // a test the build adds must protect something that was agreed
    const linked = { ...plan, effects: [{ kind: 'removal', why: 'Both are replaced by the new note; AC1.' }] };
    assert.equal(behaviourCheck(root, cfg, 'SCP-2', { build: { ...build, unit_tests_added: ['CaseNotifyTest', 'CaseServiceTest'] }, plan: linked }).ok, true);
    r = behaviourCheck(root, cfg, 'SCP-2', { build: { ...build, unit_tests_added: ['SomethingElseTest'] }, plan: linked });
    assert.match(r.problems.join(' '), /the test class SomethingElseTest is linked to nothing/);
  } finally { cleanup(ws); }
});

test('scope: a grant, more access, another API version and another transaction behaviour are changes of their own', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const PS = `${SRC}/permissionsets/Support_Agent.permissionset-meta.xml`;
    atBuild(ws, 'SCP-3', ['PermissionSet:Support_Agent', 'ApexClass:CaseService']);
    edit(ws, PS, (x) => x.replace('</PermissionSet>', '    <fieldPermissions><editable>true</editable><field>Case.Priority</field><readable>true</readable></fieldPermissions>\n    <objectPermissions><allowDelete>true</allowDelete><allowRead>true</allowRead><object>Case</object></objectPermissions>\n</PermissionSet>').replace('<classAccesses><apexClass>CaseService</apexClass><enabled>true</enabled></classAccesses>', ''));
    edit(ws, CLS, (x) => x.replace('public with sharing class CaseService', 'public without sharing class CaseService').replace("c.Escalation_Reason__c = 'Auto';", "c.Escalation_Reason__c = 'Auto';\n                // without sharing is mentioned here only in a comment\n            }\n        }\n        Database.update(cases, false);\n        System.enqueueJob(new CaseSyncJob());\n        for (Case c : cases) {\n            if (false) {"));
    edit(ws, `${CLS}-meta.xml`, (x) => x.replace('62.0', '67.0'));
    const facts = behaviourFacts(root, cfg, 'SCP-3', [comp('PermissionSet:Support_Agent', PS), comp('ApexClass:CaseService', CLS)]);
    const got = Object.fromEntries(facts.map((f) => [f.id, `${f.kind}${f.sensitive ? '!' : ''} ${f.detail}`]));
    assert.match(got['PermissionSet:Support_Agent#field:Case.Priority+'], /^grant! read, edit/);
    assert.match(got['PermissionSet:Support_Agent#object:Case+'], /^grant! allowRead, allowDelete/);
    assert.match(got['PermissionSet:Support_Agent#class:CaseService-'], /^access-removal! enabled/);
    assert.match(got['ApexClass:CaseService#elevated-access+'], /^elevated-access! runs with more access than the user \(0 before, 1 now\)/, 'the mention in a comment is not counted');
    assert.match(got['ApexClass:CaseService#transaction+'], /^transaction! changes how a failure inside the transaction is handled/);
    assert.match(got['ApexClass:CaseService#async+'], /^async!/);
    assert.match(got['ApexClass:CaseService#apiVersion~'], /^api-version! API version 62\.0 to 67\.0: from 67\.0 on, database operations run in user mode by default/);
    const r = behaviourCheck(root, cfg, 'SCP-3', { build: { components: [comp('PermissionSet:Support_Agent', PS), comp('ApexClass:CaseService', CLS)], unit_tests_added: [] }, plan: { effects: [{ kind: 'grant', component: 'PermissionSet:Support_Agent', why: 'Agents edit the priority; AC1.' }] } });
    assert.equal(r.ok, false);
    assert.deepEqual(r.needs_decision.map((f) => f.kind).sort(), ['access-removal', 'api-version', 'async', 'elevated-access', 'transaction']);
  } finally { cleanup(ws); }
});

test('scope: through the gates, and no deploy pack from a build that changed after it was approved', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const d = driver(ws, 'SCP-4', { type: 'feature' });
    d.open(); d.understand(); d.repro();
    const three = { components: [{ ref: 'ApexClass:CaseService', change: 'modify', what: 'limit the rule to High priority', why: 'Needed for AC1' }, { ref: 'ApexClass:CaseServiceTest', change: 'modify', what: 'add a test', why: 'Needed for AC1' }, { ref: 'Flow:Case_AfterSave_Notify_Owner', change: 'modify', what: 'reword the description', why: 'Needed for AC1' }], order: ['ApexClass:CaseService', 'ApexClass:CaseServiceTest', 'Flow:Case_AfterSave_Notify_Owner'] };
    d.plan({ more: three });
    const comps = [comp('ApexClass:CaseService', CLS), comp('ApexClass:CaseServiceTest', `${SRC}/classes/CaseServiceTest.cls`), comp('Flow:Case_AfterSave_Notify_Owner', FLOW)];
    // the build puts an e-mail action into the approved flow
    let r = d.build({ refs: ['Flow:Case_AfterSave_Notify_Owner'], paths: [FLOW], more: { components: comps }, expectPass: false, edit: () => edit(ws, FLOW, (x) => x.replace('    <start>', `${EMAIL('tester+owner@example.com')}    <start>`)) });
    assert.equal(r.passed, false);
    const why = r.failed.find((f) => f.id === 'behavior-scope').details.join(' | ');
    assert.match(why, /Flow:Case_AfterSave_Notify_Owner: email .* is not an effect the approved plan lists/);
    assert.equal(T.loadTicket(root, 'SCP-4').stage, 'build');
    // the human accepts it; the build passes on the second attempt
    HUMAN_ACTIONS['accept-change'](root, cfg, ['SCP-4', 'Flow:Case_AfterSave_Notify_Owner#action:Send_Owner_Mail+', 'The', 'owner', 'wants', 'this', 'note;', 'agreed', 'in', 'the', 'review.'], { source: 'terminal' });
    r = T.submit(root, cfg, 'SCP-4', 'build', { actor: 'builder' });
    assert.equal(r.passed, true, JSON.stringify(r.failed?.map((f) => [f.id, f.details])));
    T.leadVerify(root, cfg, 'SCP-4', 'build', { claim: 'C1', evidence: O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'SCP-4', actor: 'lead' }).evidence, result: 'match', actor: 'lead' });
    d.test(); d.review();
    assert.equal(T.loadTicket(root, 'SCP-4').stage, 'handoff');
    // after the approval somebody changes the recipient in the source
    edit(ws, FLOW, (x) => x.replace('tester+owner@example.com', 'tester+all-staff@example.com'));
    assert.throws(() => buildPack(root, cfg, 'SCP-4'), (e) => e.code === 'SCOPE_CHANGED' && /No deploy pack is made for SCP-4: the build no longer matches what was approved/.test(e.message));
    assert.ok(!fs.existsSync(path.join(ws.L.ticketDir('SCP-4'), '07-deploy-pack')));
    edit(ws, FLOW, (x) => x.replace('tester+all-staff@example.com', 'tester+owner@example.com'));
    assert.equal(buildPack(root, cfg, 'SCP-4').org, 'uat');
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ the project's positive rules

const LOGGING = {
  logging: { apex: { error: ['Logger.error'], info: ['Logger.info'], persist: ['Logger.saveLog'], persist_in: ['trigger', 'aura', 'invocable', 'rest', 'queueable', 'batch', 'schedulable'], correlation: ['Logger.setCorrelationId'], forbidden: ['System.debug'], sensitive: ['*email*', '*phone*', 'password', 'token', 'ssn'] }, lwc: { import: 'c/logger', forbidden: ['console.log', 'console.error'] } },
  rules: [
    { id: 'apex-catch-logs', applies_to: { types: ['ApexClass', 'ApexTrigger'] }, require: 'logged-catch', proof: 'static', owner: 'platform team' },
    { id: 'apex-log-clean', applies_to: { types: ['ApexClass'] }, require: 'sanitized-log', owner: 'platform team' },
    { id: 'apex-log-once', applies_to: { types: ['ApexClass', 'ApexTrigger'] }, require: 'single-persist', owner: 'platform team' },
    { id: 'apex-correlation', applies_to: { types: ['ApexClass'] }, require: 'correlation', owner: 'platform team' },
    { id: 'apex-errors-pass', applies_to: { types: ['ApexClass'] }, require: 'propagate', owner: 'platform team' },
    { id: 'lwc-logger', applies_to: { types: ['LightningComponentBundle'] }, require: 'client-logger', owner: 'platform team' },
  ],
};
const GOOD = `/**
 * @description Sends the escalation note. Inner service: it passes errors on.
 */
public with sharing class CaseNoteService {
    public static void send(List<Case> cases) {
        try {
            update cases;
        } catch (DmlException e) {
            Logger.error('Case note failed', e, cases[0].Id);
            throw e;
        }
    }
}
`;
const GOOD_ENTRY = `/**
 * @description Entry point for the component. Writes the log once, here.
 */
public with sharing class CaseNoteController {
    @AuraEnabled
    public static void send(List<Id> caseIds) {
        try {
            Logger.setCorrelationId(Request.getCurrent().getRequestId());
            System.enqueueJob(new CaseNoteQueueable(caseIds));
        } catch (Exception e) {
            Logger.error('Case note could not be queued', e, caseIds[0]);
            throw new AuraHandledException('The note could not be sent. Try again.');
        } finally {
            Logger.saveLog();
        }
    }
}
`;

test('conventions: the project logger in every catch, a clean log line, one write at the edge, the correlation id, errors passed on', () => {
  const ws = makeWorkspace({ overrides: { conventions: LOGGING } });
  const { root, cfg } = ws;
  try {
    assert.deepEqual(validateConfig(cfg).errors, []);
    const check = (files) => { for (const [p, text] of Object.entries(files)) put(ws, `${SRC}/${p}`, text); return checkConventions(root, cfg, { components: Object.keys(files).filter((p) => !p.endsWith('.html')).map((p) => comp(p.startsWith('lwc/') ? `LightningComponentBundle:${p.split('/')[1]}` : `ApexClass:${path.basename(p, '.cls')}`, p.startsWith('lwc/') ? `${SRC}/lwc/${p.split('/')[1]}` : `${SRC}/${p}`, 'new')), before: () => null }); };
    const texts = (r) => r.problems.map((p) => `${p.rule}@${p.line ?? '-'}: ${p.text}`);
    // code that does what the rules ask
    const good = check({ 'classes/CaseNoteService.cls': GOOD, 'classes/CaseNoteController.cls': GOOD_ENTRY, 'lwc/caseNote/caseNote.js': "import { LightningElement } from 'lwc';\nimport send from '@salesforce/apex/CaseNoteController.send';\nimport { logError } from 'c/logger';\nexport default class CaseNote extends LightningElement {\n    async handleSend() {\n        try { await send({ caseIds: this.ids }); } catch (e) { logError(e); }\n    }\n}\n" });
    assert.deepEqual(texts(good), []);
    assert.equal(good.rules, 6);
    // 1. no logging at all in the catch block. There is no System.debug either: a negative rule would pass this.
    let r = check({ 'classes/CaseNoteService.cls': GOOD.replace("            Logger.error('Case note failed', e, cases[0].Id);\n            throw e;\n", '            // nothing\n') });
    assert.ok(texts(r).some((x) => /apex-catch-logs@8: the catch block neither logs through Logger\.error nor passes the error on/.test(x)), texts(r).join('\n'));
    assert.ok(texts(r).some((x) => /apex-errors-pass@8: the catch block in send swallows the error/.test(x)));
    assert.ok(!/System\.debug/.test(fs.readFileSync(abs(ws, `${SRC}/classes/CaseNoteService.cls`), 'utf8')));
    // 2. the wrong logger
    r = check({ 'classes/CaseNoteService.cls': GOOD.replace("Logger.error('Case note failed', e, cases[0].Id);\n            throw e;", 'System.debug(e);') });
    assert.ok(texts(r).some((x) => /apex-catch-logs@8: the catch block handles the error with System\.debug only\. That is not the logger of this project: use Logger\.error/.test(x)));
    // 3. personal data and whole records in the log
    r = check({ 'classes/CaseNoteService.cls': GOOD.replace("Logger.error('Case note failed', e, cases[0].Id);", "Logger.error('Case note failed for ' + cases[0].SuppliedEmail, e, cases[0].Id);\n            Logger.error(JSON.serialize(cases), e, null);") });
    assert.ok(texts(r).some((x) => /apex-log-clean@9: the log call passes "SuppliedEmail"\. Personal or secret values do not go into a log/.test(x)), texts(r).join('\n'));
    assert.ok(texts(r).some((x) => /apex-log-clean@10: the log call passes a whole serialized record/.test(x)));
    // 4. the log written twice, in a loop, and from inner code
    r = check({ 'classes/CaseNoteController.cls': GOOD_ENTRY.replace('            Logger.saveLog();\n', '            Logger.saveLog();\n            for (Id i : caseIds) {\n                Logger.saveLog();\n            }\n') });
    assert.ok(texts(r).some((x) => /apex-log-once@16: Logger\.saveLog is called inside a loop/.test(x)), texts(r).join('\n'));
    assert.ok(texts(r).some((x) => /apex-log-once@\d+: Logger\.saveLog is called 2 times in send/.test(x)));
    r = check({ 'classes/CaseNoteService.cls': GOOD.replace('            throw e;', '            Logger.saveLog();\n            throw e;') });
    assert.ok(texts(r).some((x) => /apex-log-once@10: Logger\.saveLog is called in send, which is not an entry point/.test(x)), texts(r).join('\n'));
    r = check({ 'classes/CaseNoteController.cls': GOOD_ENTRY.replace('        } finally {\n            Logger.saveLog();\n        }', '        }') });
    assert.ok(texts(r).some((x) => /apex-log-once@6: send is an entry point that logs and never calls Logger\.saveLog: what it logs is lost/.test(x)), texts(r).join('\n'));
    // 5. work leaves the transaction without the correlation id
    r = check({ 'classes/CaseNoteController.cls': GOOD_ENTRY.replace('            Logger.setCorrelationId(Request.getCurrent().getRequestId());\n', '') });
    assert.ok(texts(r).some((x) => /apex-correlation@8: work leaves the transaction here \(System\.enqueueJob\) and the correlation id is not set or passed on/.test(x)), texts(r).join('\n'));
    // 6. the component logs to the browser console
    r = check({ 'lwc/caseNote/caseNote.js': "import { LightningElement } from 'lwc';\nimport send from '@salesforce/apex/CaseNoteController.send';\nexport default class CaseNote extends LightningElement {\n    async handleSend() {\n        try { await send({ caseIds: this.ids }); } catch (e) { console.error(e); }\n    }\n}\n" });
    assert.ok(texts(r).some((x) => /lwc-logger@5: uses console\.error\. This project logs from components through c\/logger/.test(x)), texts(r).join('\n'));
    assert.ok(texts(r).some((x) => /lwc-logger@-: handles errors and does not import the client logger \(c\/logger\)/.test(x)));
    // words in comments and strings are not code
    r = check({ 'classes/CaseNoteService.cls': GOOD.replace("            throw e;", "            // catch (Exception x) { System.debug(x); Logger.saveLog(); }\n            String s = 'catch (Exception y) { }';\n            throw e;") });
    assert.deepEqual(texts(r), []);
  } finally { cleanup(ws); }
});

test('conventions: a rule has an owner, an exception has a reason and an end date, and it ends on that date', () => {
  const rules = (list) => ({ ...LOGGING, rules: list });
  assert.deepEqual(ruleProblems(LOGGING), []);
  const bad = ruleProblems(rules([{ id: 'Bad Id', require: 'logged-catch', owner: 'x' }, { id: 'a', require: 'made-up', owner: 'x' }, { id: 'a', require: 'propagate' }, { id: 'b', require: 'propagate', owner: 'x', exceptions: [{ component: 'ApexClass:X' }] }, { id: 'c', require: { pattern: '(' }, owner: 'x', proof: 'vibes' }]));
  for (const re of [/rules\[0\].*needs an id/, /rules\[1\] \(a\): require must be one of logged-catch, sanitized-log, single-persist, correlation, propagate, client-logger, or \{ pattern/, /rules\[2\] \(a\): the id is used twice/, /rules\[2\] \(a\): needs an owner/, /rules\[3\] \(b\): an exception needs a component and a reason/, /the exception for ApexClass:X needs an end date/, /rules\[4\] \(c\): require\.pattern is not a valid pattern/, /rules\[4\] \(c\): proof must be static, or \{ test/]) assert.ok(bad.some((b) => re.test(b)), `${re}\n${bad.join('\n')}`);
  const withEx = (expires) => rules([{ id: 'apex-catch-logs', applies_to: { types: ['ApexClass'] }, require: 'logged-catch', owner: 'platform team', exceptions: [{ component: 'ApexClass:CaseNoteService', reason: 'Rewritten with the new logger next quarter.', expires }] }, { id: 'needs-a-test', applies_to: { types: ['ApexClass'], names: ['CaseNote*'] }, require: { pattern: 'Logger\\.error' }, prohibit: ['System\\.debug\\('], proof: { test: 'CaseNoteServiceTest.*' }, owner: 'platform team' }]);
  const ws = makeWorkspace({ overrides: { conventions: withEx('2099-01-01') } });
  try {
    const silent = GOOD.replace("            Logger.error('Case note failed', e, cases[0].Id);\n            throw e;\n", "            System.debug('x');\n");
    put(ws, `${SRC}/classes/CaseNoteService.cls`, silent);
    const run = (cfg, tests) => checkConventions(ws.root, cfg, { components: [comp('ApexClass:CaseNoteService', `${SRC}/classes/CaseNoteService.cls`, 'new')], before: () => null, testResults: tests });
    // excused while the exception runs; the other rule still applies
    let r = run(ws.cfg, []);
    assert.deepEqual(r.excused.map((e) => `${e.rule}:${e.ref}:${e.expires}`), ['apex-catch-logs:ApexClass:CaseNoteService:2099-01-01']);
    assert.ok(!r.problems.some((p) => p.rule === 'apex-catch-logs'));
    assert.ok(r.problems.some((p) => p.rule === 'needs-a-test' && /uses System\.debug\(, which this rule does not accept/.test(p.text)));
    assert.ok(r.problems.some((p) => p.rule === 'needs-a-test' && /does not contain what the rule asks for/.test(p.text)));
    assert.ok(r.problems.some((p) => p.rule === 'needs-a-test' && /proven by a test \(CaseNoteServiceTest\.\*\) and no such test is in the recorded test runs/.test(p.text)));
    assert.ok(run(ws.cfg, [{ name: 'CaseNoteServiceTest.logsOnFailure', outcome: 'fail' }]).problems.some((p) => /the test that proves the rule .* did not pass/.test(p.text)));
    assert.ok(!run(ws.cfg, [{ name: 'CaseNoteServiceTest.logsOnFailure', outcome: 'pass' }]).problems.some((p) => /proven by a test|proves the rule/.test(p.text)));
    // the exception ran out yesterday
    fs.writeFileSync(path.join(ws.root, 'orgtomo.config', 'conventions.yaml'), stringify(withEx('2020-01-01')));
    r = run(loadConfig(ws.root), []);
    assert.deepEqual(r.excused, []);
    assert.deepEqual(r.expired.map((e) => e.expired), ['2020-01-01']);
    assert.ok(r.problems.some((p) => p.rule === 'apex-catch-logs' && /\(the exception for this component ended on 2020-01-01\)/.test(p.text)));
  } finally { cleanup(ws); }
});

test('conventions: through the build gate, missing logging fails although no System.debug was written', () => {
  const ws = makeWorkspace({ overrides: { conventions: LOGGING } });
  const { root } = ws;
  try {
    const d = driver(ws, 'CNV-1', { type: 'feature' });
    d.open(); d.understand(); d.repro(); d.plan();
    const r = d.build({ expectPass: false, edit: () => edit(ws, CLS, (x) => x.replace("                c.Escalation_Reason__c = 'Auto';", "                try {\n                    c.Escalation_Reason__c = 'Auto';\n                } catch (Exception e) {\n                    c.Subject = c.Subject;\n                }")) });
    assert.equal(r.passed, false);
    const failed = Object.fromEntries(r.failed.map((f) => [f.id, f.details.join(' | ')]));
    assert.match(failed['conventions-check'], /ApexClass:CaseService line \d+: apex-catch-logs\. the catch block neither logs through Logger\.error nor passes the error on/);
    assert.equal(failed['forbidden-lint'], undefined, 'the negative rule has nothing to say');
    assert.equal(T.loadTicket(root, 'CNV-1').stage, 'build');
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ Salesforce rules, by API version

const DATA_CLASS = (name, body) => `/**\n * @description Reads and updates cases.\n */\npublic with sharing class ${name} {\n    public static void run(Set<Id> ids) {\n${body}\n    }\n}\n`;
const PLAIN = "        List<Case> cases = [SELECT Id, Subject FROM Case WHERE Id IN :ids];\n        update cases;";

test('platform: the same code is judged by the API version of its own class', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    const mk = (name, version, body) => { put(ws, `${SRC}/classes/${name}.cls`, DATA_CLASS(name, body)); put(ws, `${SRC}/classes/${name}.cls-meta.xml`, meta(version)); return comp(`ApexClass:${name}`, `${SRC}/classes/${name}.cls`, 'new'); };
    const run = (c, effects = [], before = () => null) => platformChecks(root, { components: [c], before, effects });
    const rules = (r) => r.findings.map((f) => `${f.rule}:${f.severity}@${f.line ?? '-'}`);
    // API 66: system mode is the default, so each operation needs its own access check
    const v66 = run(mk('OldSelector', '66.0', PLAIN));
    assert.deepEqual(rules(v66), ['no-access-check:block@6', 'no-access-check:block@7']);
    assert.equal(v66.versions['ApexClass:OldSelector'], 66);
    assert.match(v66.findings[0].text, /runs in system mode \(the class is API 66; before 67\.0 that is the default\) and nothing checks the user's object and field permissions/);
    // API 67: user mode is the default; the very same lines are fine
    const v67 = run(mk('NewSelector', '67.0', PLAIN));
    assert.deepEqual(rules(v67), []);
    assert.equal(v67.versions['ApexClass:NewSelector'], 67);
    // API 66 with explicit checks
    assert.deepEqual(rules(run(mk('CheckedSelector', '66.0', '        List<Case> cases = [SELECT Id, Subject FROM Case WHERE Id IN :ids WITH USER_MODE];\n        update as user cases;'))), []);
    assert.deepEqual(rules(run(mk('StrippedSelector', '66.0', '        SObjectAccessDecision d = Security.stripInaccessible(AccessType.READABLE, [SELECT Id, Subject FROM Case WHERE Id IN :ids]);\n        update d.getRecords();'))), []);
    // API 67 with an explicit system mode: an elevation that has to be meant
    const sys = mk('ElevatedSelector', '67.0', '        List<Case> cases = [SELECT Id, Subject FROM Case WHERE Id IN :ids WITH SYSTEM_MODE];\n        update as system cases;');
    assert.deepEqual(rules(run(sys)), ['system-mode:block@6', 'system-mode:block@7']);
    assert.deepEqual(rules(run(sys, [{ kind: 'elevated-access', component: 'ApexClass:ElevatedSelector' }])), [], 'listed in the approved plan');
    // the older clause in a 67 class is for the Reviewer, because it was not verified
    assert.deepEqual(rules(run(mk('LegacyClause', '67.0', '        List<Case> cases = [SELECT Id FROM Case WHERE Id IN :ids WITH SECURITY_ENFORCED];'))), ['security-enforced:review@6']);
    // a class with no meta file: its default mode is not known, and that is said
    put(ws, `${SRC}/classes/NoMeta.cls`, DATA_CLASS('NoMeta', PLAIN));
    assert.deepEqual(rules(run(comp('ApexClass:NoMeta', `${SRC}/classes/NoMeta.cls`, 'new'))), ['api-version-unknown:review@-']);
    // record access is its own subject
    put(ws, `${SRC}/classes/NewSelector.cls`, DATA_CLASS('NewSelector', PLAIN).replace('with sharing', 'without sharing'));
    const sharing = run(comp('ApexClass:NewSelector', `${SRC}/classes/NewSelector.cls`, 'modify'), [], (c, file) => (file.endsWith('.xml') ? meta('67.0') : DATA_CLASS('NewSelector', PLAIN)));
    assert.deepEqual(rules(sharing), ['without-sharing:block@4']);
    assert.match(sharing.findings[0].text, /That is record access, separate from object and field permissions/);
    // a version that changes on the way
    put(ws, `${SRC}/classes/OldSelector.cls-meta.xml`, meta('67.0'));
    const bumped = comp('ApexClass:OldSelector', `${SRC}/classes/OldSelector.cls`, 'modify');
    const old = (c, file) => (file.endsWith('.xml') ? meta('66.0') : DATA_CLASS('OldSelector', PLAIN));
    const bump = run(bumped, [], old);
    assert.deepEqual(rules(bump), ['api-version:block@-'], 'the no-access-check findings are gone: that is exactly why a silent bump is not allowed');
    assert.match(bump.findings[0].text, /the API version went from 66 to 67 and the plan does not say so\. From 67\.0 on, database operations run in user mode by default/);
    assert.deepEqual(rules(run(bumped, [{ kind: 'api-version', component: 'ApexClass:OldSelector' }], old)), []);
    // a test class is not production code
    put(ws, `${SRC}/classes/OldSelectorTest.cls`, `@IsTest\nprivate class OldSelectorTest {\n    @IsTest static void t() { insert new Case(Subject = 'Orgtomo test case one'); }\n}\n`);
    put(ws, `${SRC}/classes/OldSelectorTest.cls-meta.xml`, meta('66.0'));
    assert.deepEqual(rules(run(comp('ApexClass:OldSelectorTest', `${SRC}/classes/OldSelectorTest.cls`, 'new'))), []);
  } finally { cleanup(ws); }
});

test('platform: loops, partial results, fault paths in flows and errors in components', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    const mk = (name, body, version = '67.0') => { put(ws, `${SRC}/classes/${name}.cls`, DATA_CLASS(name, body)); put(ws, `${SRC}/classes/${name}.cls-meta.xml`, meta(version)); return comp(`ApexClass:${name}`, `${SRC}/classes/${name}.cls`, 'new'); };
    const rules = (c, before = () => null) => platformChecks(root, { components: [c], before }).findings.map((f) => `${f.rule}:${f.severity}@${f.line ?? '-'}`);
    // 200 records in one save
    assert.deepEqual(rules(mk('LoopService', '        for (Id i : ids) {\n            Case c = [SELECT Id FROM Case WHERE Id = :i];\n            update c;\n        }')), ['soql-in-loop:block@7', 'dml-in-loop:block@8']);
    assert.deepEqual(rules(mk('BulkService', '        List<Case> cases = [SELECT Id FROM Case WHERE Id IN :ids];\n        for (Case c : cases) {\n            c.Subject = c.Subject;\n        }\n        update cases;')), []);
    // some records saved, some not, and nobody looks
    assert.deepEqual(rules(mk('PartialService', '        List<Case> cases = [SELECT Id FROM Case WHERE Id IN :ids];\n        Database.update(cases, false);')), ['partial-result-unchecked:block@7']);
    assert.deepEqual(rules(mk('PartialCheckedService', '        List<Case> cases = [SELECT Id FROM Case WHERE Id IN :ids];\n        for (Database.SaveResult r : Database.update(cases, false)) {\n            if (!r.isSuccess()) { throw new DmlException(r.getErrors()[0].getMessage()); }\n        }')), []);
    // only the lines this build wrote are judged
    const body = "        for (Id i : ids) {\n            Case c = [SELECT Id FROM Case WHERE Id = :i];\n        }\n        Integer n = 1;";
    const c = mk('TouchedService', body);
    assert.deepEqual(rules({ ...c, change: 'modify' }, (x, file) => (file.endsWith('.xml') ? meta('67.0') : DATA_CLASS('TouchedService', body.replace('\n        Integer n = 1;', '')))), [], 'the loop was there before this build');
    // a trigger that updates its own object
    put(ws, `${SRC}/triggers/CaseTouchTrigger.trigger`, 'trigger CaseTouchTrigger on Case (after update) {\n    List<Case> again = Trigger.new.deepClone(true);\n    update again;\n}\n');
    put(ws, `${SRC}/triggers/CaseTouchTrigger.trigger-meta.xml`, meta('67.0').replace(/ApexClass/g, 'ApexTrigger'));
    assert.deepEqual(rules(comp('ApexTrigger:CaseTouchTrigger', `${SRC}/triggers/CaseTouchTrigger.trigger`, 'new')), ['recursion-risk:review@1']);
    // a flow element that writes without a fault path
    const flow = fs.readFileSync(abs(ws, FLOW), 'utf8');
    const flowComp = comp('Flow:Case_AfterSave_Notify_Owner', FLOW);
    put(ws, FLOW, flow.replace('    <start>', '    <recordCreates>\n        <name>Create_Task</name>\n        <object>Task</object>\n    </recordCreates>\n    <recordLookups>\n        <name>Get_Owner</name>\n        <object>User</object>\n    </recordLookups>\n    <start>'));
    assert.deepEqual(rules(flowComp, () => flow), ['flow-no-fault-path:block@-', 'flow-no-fault-path:review@-'], 'the elements that were there before are not judged');
    put(ws, FLOW, flow.replace('    <start>', '    <recordCreates>\n        <name>Create_Task</name>\n        <object>Task</object>\n        <faultConnector><targetReference>Update_Case_Flag</targetReference></faultConnector>\n    </recordCreates>\n    <start>'));
    assert.deepEqual(rules(flowComp, () => flow), []);
    // a component that calls Apex and ignores failure
    const lwc = (js) => { put(ws, `${SRC}/lwc/caseBadge/caseBadge.js`, js); return comp('LightningComponentBundle:caseBadge', `${SRC}/lwc/caseBadge`, 'new'); };
    const head = "import { LightningElement, wire } from 'lwc';\nimport openCases from '@salesforce/apex/CaseService.openCases';\nexport default class CaseBadge extends LightningElement {\n";
    assert.deepEqual(rules(lwc(`${head}    load() {\n        openCases({ accountIds: this.ids }).then((r) => { this.rows = r; });\n    }\n}\n`)), ['lwc-unhandled-error:block@5']);
    assert.deepEqual(rules(lwc(`${head}    load() {\n        openCases({ accountIds: this.ids }).then((r) => { this.rows = r; }).catch((e) => { this.error = e; });\n    }\n}\n`)), []);
    assert.deepEqual(rules(lwc(`${head}    async load() {\n        try {\n            this.rows = await openCases({ accountIds: this.ids });\n        } catch (e) { this.error = e; }\n    }\n}\n`)), []);
    assert.deepEqual(rules(lwc(`${head}    @wire(openCases, { accountIds: '$ids' }) cases;\n}\n`)), ['lwc-wire-no-error:review@4']);
    assert.deepEqual(rules(lwc(`${head}    @wire(openCases, { accountIds: '$ids' }) wired({ data, error }) { this.rows = data; this.error = error; }\n}\n`)), []);
  } finally { cleanup(ws); }
});

test('platform: the plan says how the rules are met, and the Reviewer answers what the engine left open', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    // the plan
    const auto = { components: [{ ref: 'ApexClass:CaseService', change: 'modify' }], tests: [{ id: 'T1', covers: ['AC1'], kind: 'apex', description: 'the rule holds for one case' }] };
    assert.match(planPlatformProblems(auto)[0], /the plan changes ApexClass:CaseService and says nothing about access, bulk and errors/);
    assert.deepEqual(planPlatformProblems({ ...auto, platform: { access: 'ok', bulk: PLAN_PLATFORM.bulk, errors: PLAN_PLATFORM.errors } }).map((p) => p.split(':')[0]), ['platform.access', 'the plan changes automation and has no bulk test']);
    assert.deepEqual(planPlatformProblems({ ...auto, platform: PLAN_PLATFORM, tests: [...auto.tests, { id: 'T2', covers: ['AC1'], kind: 'bulk', description: '200 cases of mixed priority' }] }), []);
    assert.deepEqual(planPlatformProblems({ components: [{ ref: 'CustomLabels:CustomLabels', change: 'modify' }, { ref: 'ApexClass:CaseServiceTest', change: 'modify' }], tests: [] }), [], 'a label and a test class are not automation');
    const d = driver(ws, 'PLT-1', { type: 'bug' });
    d.open(); d.understand();
    d.repro({ rootCause: { text: 'Which automation writes the reason is not known yet.', proof: [O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'PLT-1', actor: 'reproducer' }).evidence], confirmed: false, confirm_by: 'A debug log of the save.' } });
    // a plan without the platform part, and built on a cause that is not confirmed
    const fact = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'PLT-1', actor: 'planner' }).evidence;
    const body = { key: 'PLT-1', approach: 'Tighten the priority condition inside CaseService.applyEscalation.', components: [{ ref: 'ApexClass:CaseService', change: 'modify', what: 'limit the rule', why: 'Needed for AC1', proof: [fact] }], order: ['ApexClass:CaseService'], tests: [{ id: 'T1', covers: ['AC1'], kind: 'apex', description: 'Medium case keeps an empty reason' }], manual_steps: [], risks: [], rollback: 'Redeploy the backed up class.', regression_tests: ['CaseServiceTest'], self_review: { elsewhere: 'Searched the Brain for other writers of the field: none.', intent: 'No setting says Medium cases are meant to be escalated.', withdrawn: [] }, claims: [{ id: 'C1', text: 'CaseService exists in dev and is used by CaseTrigger.', proof: [fact] }] };
    writeRaw(ws, 'PLT-1', '03-plan', body);
    let r = T.submit(root, cfg, 'PLT-1', 'plan', { actor: 'planner' });
    const why = r.failed.find((f) => f.id === 'plan-platform').details.join(' | ');
    assert.match(why, /says nothing about access, bulk and errors/);
    assert.match(why, /the cause of the bug is not confirmed yet: say in confirms_cause which step of this plan confirms it/);
    writeRaw(ws, 'PLT-1', '03-plan', { ...body, platform: PLAN_PLATFORM, confirms_cause: 'Step 1 reads the debug log of one save as the reporting user.', tests: [...body.tests, { id: 'T2', covers: ['AC1'], kind: 'bulk', description: '200 cases of mixed priority in one save' }] });
    r = T.submit(root, cfg, 'PLT-1', 'plan', { actor: 'planner' });
    assert.equal(r.passed, true, JSON.stringify(r.failed?.map((f) => [f.id, f.details])));
  } finally { cleanup(ws); }
  // the review
  const ws2 = makeWorkspace({ overrides: { pipeline: { attempts: { max: 10 } } } });
  try {
    const { root, cfg } = ws2;
    const d = driver(ws2, 'PLT-2', { type: 'feature' });
    d.open(); d.understand(); d.repro(); d.plan();
    // the class comes without the file that holds its API version: the engine cannot know its access mode and leaves that to the Reviewer
    d.build({ edit: (r) => fs.rmSync(path.join(r, 'source/dev/force-app/main/default/classes/CaseService.cls-meta.xml')) });
    d.test();
    const file = path.join(ws2.L.ticketDir('PLT-2'), 'platform-findings.json');
    const left = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(left.versions, { 'ApexClass:CaseService': null, 'ApexClass:CaseServiceTest': 62 }, 'the API version of each class is read from its own file');
    const open = left.findings.filter((x) => x.severity === 'review');
    assert.deepEqual(open.map((x) => [x.ref, x.rule]), [['ApexClass:CaseService', 'api-version-unknown']]);
    const point = open[0].id;
    const e = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'PLT-2', actor: 'reviewer' }).evidence;
    const review = (extra) => ({ key: 'PLT-2', verdict: 'approve', rubric: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12'].map((id) => ({ id, result: 'pass', proof: [e] })), findings: [], claims: [{ id: 'C1', text: 'The change is limited to the two planned classes.', proof: [e] }], ...extra });
    const unanswered = () => { const r = T.submit(root, cfg, 'PLT-2', 'review', { actor: 'reviewer' }); return [r.passed, (r.failed.find((x) => x.id === 'review-findings')?.details || []).join(' ')]; };
    writeRaw(ws2, 'PLT-2', '06-review', review({}));
    let got = unanswered();
    assert.equal(got[0], false);
    assert.ok(got[1].includes(`${point}: the engine found this and the review does not answer it`), got[1]);
    // the points are worked out from the build again: the file next to it is only a copy for the Reviewer.
    // An emptied copy and a removed copy change nothing.
    fs.writeFileSync(file, JSON.stringify({ versions: {}, findings: [] }));
    got = unanswered();
    assert.ok(!got[0] && got[1].includes(point), 'an emptied copy does not make the point go away');
    fs.rmSync(file);
    got = unanswered();
    assert.ok(!got[0] && got[1].includes(point), 'a removed copy does not make the point go away');
    let r;
    writeRaw(ws2, 'PLT-2', '06-review', review({ engine_findings: [{ id: point, disposition: 'accepted', note: 'The class is deployed with the API version of the package; the missing file is restored in the next change.' }] }));
    r = T.submit(root, cfg, 'PLT-2', 'review', { actor: 'reviewer' });
    assert.equal(r.passed, true, JSON.stringify(r.failed?.map((f) => [f.id, f.details])));
  } finally { cleanup(ws2); }
});

test('platform: the reader does not take comments and strings for code', () => {
  const src = "public class X {\n    // update cases; in a comment\n    String s = '[SELECT Id FROM Case]';\n    /* catch (Exception e) { } */\n    @AuraEnabled\n    public static void go(List<Case> cases) {\n        try { update cases; } catch (DmlException e) { throw e; }\n    }\n    private void inner() { }\n}\n";
  const stripped = stripCode(src);
  assert.equal(stripped.length, src.length);
  assert.equal(stripped.split('\n').length, src.split('\n').length);
  assert.deepEqual(dataOps(stripped).map((o) => `${o.kind}@${o.line}`), ['dml@7']);
  assert.deepEqual(catchBlocks(stripped).map((b) => b.line), [7]);
  assert.deepEqual(methods(src).map((m) => `${m.name}:${m.entry}`), ['go:aura', 'inner:null']);
});

// ------------------------------------------------------------------ the deploy to the build org

test('deploy: validated, sent as a job, watched through "finalizing", read back, and written down before and after', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    atBuild(ws, 'DPL-1');
    edit(ws, CLS, (x) => x.replace('public static void applyEscalation', '// change\n    public static void applyEscalation'));
    fakeState(ws, { deploy_job_statuses: ['Pending', 'InProgress', 'Finalizing', 'Succeeded'] });
    const n = calls(ws).length;
    const r = O.deploy(root, cfg, { key: 'DPL-1', paths: [CLS], actor: 'builder', ticket: T.loadTicket(root, 'DPL-1') });
    assert.equal(r.ok, true);
    assert.match(r.job, /^0Af/);
    assert.deepEqual(r.statuses, ['Pending', 'InProgress', 'Finalizing', 'Succeeded']);
    assert.deepEqual(r.readback, { same: 2 });
    // the org is asked who it is, then: validate, send, ask until it ended, read back
    assert.deepEqual(calls(ws).slice(n), ['data query', 'org display', 'project deploy start --dry-run', 'project deploy start --async', 'project deploy report', 'project deploy report', 'project deploy report', 'project deploy report', 'project retrieve start']);
    const ev = listEvidence(root, 'DPL-1').find((e) => e.id === r.evidence);
    assert.equal(ev.ok, true);
    assert.equal(ev.meta.validated, true);
    assert.equal(ev.meta.job, r.job);
    assert.deepEqual(ev.meta.readback, { same: 2, different: [], missing: [] });
    assert.match(ev.meta.files[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(currentArtifact(root, 'DPL-1').id, r.evidence, 'tests are checked against this revision');
    assert.equal(readEvidencePayload(root, 'DPL-1', r.evidence).payload.readback.same.length, 2);
    // the action was written down before it was sent, and how it ended
    const fx = listEffects(root, { ticket: 'DPL-1' });
    assert.equal(fx.length, 1);
    assert.equal(fx[0].state, 'committed');
    assert.equal(fx[0].intent.job, r.job);
    assert.equal(fx[0].evidence, r.evidence);
    // what was known about the org is older than the org now
    const changes = fs.readFileSync(path.join(root, '.orgtomo', 'state', 'org-changes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(changes.map((c) => `${c.kind}:${c.org}:${c.refs.join(',')}`), ['deploy-ended:dev:ApexClass:CaseService']);
    // the very same files again: nothing is sent
    const m = calls(ws).length;
    const again = O.deploy(root, cfg, { key: 'DPL-1', paths: [CLS], actor: 'builder', ticket: T.loadTicket(root, 'DPL-1') });
    assert.equal(again.already_deployed, true);
    assert.equal(again.evidence, r.evidence);
    assert.deepEqual(calls(ws).slice(m), ['data query', 'org display'], 'only the check who the org is');
    // the Metadata API spells the finalizing status "FinalizingDeploy"
    assert.deepEqual(['Pending', 'InProgress', 'Finalizing', 'FinalizingDeploy', 'Canceling', 'Queued'].map(O.deployJobKind), Array(6).fill('pending'));
    assert.deepEqual(['Succeeded', 'SucceededPartial', 'Failed', 'Canceled', 'FinalizingFailed', 'FinalizingDeployFailed', 'SomethingNew', ''].map(O.deployJobKind), ['succeeded', 'partial', 'failed', 'failed', 'unknown', 'unknown', 'unknown', 'unknown']);
  } finally { cleanup(ws); }
});

test('deploy: a change that does not validate is not sent; a changed backup stops everything', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    atBuild(ws, 'DPL-2');
    edit(ws, CLS, (x) => x.replace('public static void applyEscalation', '// change\n    public static void applyEscalation'));
    fakeState(ws, { deploy_fails: true });
    let n = calls(ws).length;
    const r = O.deploy(root, cfg, { key: 'DPL-2', paths: [CLS], actor: 'builder', ticket: T.loadTicket(root, 'DPL-2') });
    assert.equal(r.ok, false);
    assert.equal(r.validated, false);
    assert.equal(r.failures[0].problem, 'Variable does not exist: foo');
    assert.ok(!calls(ws).slice(n).some((c) => /--async|report/.test(c)), 'nothing was sent');
    assert.equal(listEffects(root, { ticket: 'DPL-2' })[0].state, 'failed');
    assert.equal(listEvidence(root, 'DPL-2').at(-1).ok, false);
    // the backup is the way back and the base of every comparison: if it changed, nothing is deployed
    fakeState(ws, { deploy_fails: false });
    fs.appendFileSync(path.join(ws.L.ticketDir('DPL-2'), 'backup', 'dev', 'classes', 'CaseService.cls'), '\n// edited after the backup\n');
    n = calls(ws).length;
    assert.throws(() => O.deploy(root, cfg, { key: 'DPL-2', paths: [CLS], actor: 'builder', ticket: T.loadTicket(root, 'DPL-2') }), (e) => e.code === 'BACKUP_MISMATCH' && /classes\/CaseService\.cls was changed after it was backed up/.test(e.message));
    assert.ok(!calls(ws).slice(n).some((c) => /deploy/.test(c)));
    assert.deepEqual(O.backupProblems(root, 'DPL-2').length, 1);
  } finally { cleanup(ws); }
});

test('deploy: a partial success, an unknown end and an org that differs from what was sent all hold', () => {
  for (const [name, state, want, text] of [
    ['partial', { deploy_job_statuses: ['InProgress', 'SucceededPartial'] }, 'DEPLOY_PARTIAL', /succeeded only in part \(1 component\(s\) failed\)\. The org is in a state nobody planned/],
    ['a status nobody knows', { deploy_job_statuses: ['InProgress', 'Reticulating'] }, 'DEPLOY_UNCERTAIN', /has no known end yet \(the org reported the status "Reticulating"\)\. Nothing is sent again/],
    ['finalizing failed', { deploy_job_statuses: ['InProgress', 'FinalizingDeployFailed'] }, 'DEPLOY_UNCERTAIN', /the org reported the status "FinalizingDeployFailed"/],
    ['never ends', { deploy_job_statuses: ['InProgress'] }, 'DEPLOY_UNCERTAIN', /the job was still "InProgress" after 3 status requests/],
    ['the org holds something else', { deploy_job_statuses: ['Succeeded'], readback_differs: true }, 'READBACK_MISMATCH', /ended as Succeeded, but "dev" does not hold what was sent: .*CaseService\.cls differs\. Tests against this org would test something else than the build/],
  ]) {
    const ws = makeWorkspace({ overrides: { pipeline: { deploy: { poll_seconds: 0, max_polls: 3 } } } });
    const { root, cfg } = ws;
    try {
      atBuild(ws, 'DPL-3');
      edit(ws, CLS, (x) => x.replace('public static void applyEscalation', '// change\n    public static void applyEscalation'));
      fakeState(ws, state);
      assert.throws(() => O.deploy(root, cfg, { key: 'DPL-3', paths: [CLS], actor: 'builder', ticket: T.loadTicket(root, 'DPL-3') }), (e) => e.code === want && text.test(e.message), name);
      const ev = listEvidence(root, 'DPL-3').at(-1);
      assert.equal(ev.kind, 'deploy');
      assert.equal(ev.ok, false, `${name}: the receipt does not say the deploy is good`);
      const fx = listEffects(root, { ticket: 'DPL-3' })[0];
      assert.equal(fx.state, want === 'READBACK_MISMATCH' ? 'committed' : 'uncertain', name);
      assert.equal(currentArtifact(root, 'DPL-3'), null, `${name}: no build stands that tests could be checked against`);
    } finally { cleanup(ws); }
  }
});

test('deploy: a retry looks at the job that exists before anything is sent again', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    atBuild(ws, 'DPL-4');
    edit(ws, CLS, (x) => x.replace('public static void applyEscalation', '// change\n    public static void applyEscalation'));
    // the job is sent, and then the org stops answering the status requests
    fakeState(ws, { deploy_job_statuses: ['InProgress', 'Succeeded'], deploy_report_silent: 3 });
    const cli = (args, actor) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: root, env: { ...process.env, ORGTOMO_WORKSPACE: root, ...(actor ? { ORGTOMO_ACTOR: actor } : {}) } });
    const first = cli(['org', 'deploy', 'DPL-4', CLS], 'builder');
    assert.equal(JSON.parse(first.stderr).code, 'DEPLOY_UNCERTAIN');
    assert.match(JSON.parse(first.stderr).error, /the org did not answer 3 status requests in a row/);
    const sent = () => calls(ws).filter((c) => c === 'project deploy start --async').length;
    assert.equal(sent(), 1);
    const fx = listEffects(root, { ticket: 'DPL-4' })[0];
    assert.equal(fx.state, 'uncertain');
    assert.match(fx.intent.job, /^0Af/);
    // the ticket waits for a human at once; no agent retries this
    let t = T.loadTicket(root, 'DPL-4');
    assert.equal(t.status, 'blocked');
    assert.equal(t.await.block_kind, 'infra');
    T.human.resume(root, cfg, 'DPL-4', { note: 'The org answers again.' });
    assert.equal(T.next(root, cfg, 'DPL-4').awaiting, 'reconcile', 'the cut-off deploy is looked at before work goes on');
    // the same deploy command again: it asks about the job that exists and sends nothing new
    const n = calls(ws).length;
    const r = O.deploy(root, cfg, { key: 'DPL-4', paths: [CLS], actor: 'builder', ticket: T.loadTicket(root, 'DPL-4') });
    assert.equal(r.ok, true);
    assert.equal(r.job, fx.intent.job);
    assert.equal(sent(), 1, 'exactly one job was ever sent');
    assert.ok(!calls(ws).slice(n).some((c) => /--dry-run|--async/.test(c)));
    assert.deepEqual(calls(ws).slice(n).filter((c) => /report|retrieve/.test(c)), ['project deploy report', 'project deploy report', 'project retrieve start']);
    assert.equal(listEffects(root, { ticket: 'DPL-4' })[0].state, 'committed');
    assert.equal(listEffects(root, { ticket: 'DPL-4', open: true }).length, 0);
    t = T.loadTicket(root, 'DPL-4');
    assert.notEqual(T.next(root, cfg, 'DPL-4').awaiting, 'reconcile');
    assert.equal(currentArtifact(root, 'DPL-4').id, r.evidence);
  } finally { cleanup(ws); }
});

// ---------------------------------------------------------------- an existing side effect that is made wider inside approved files
test('behaviour: an e-mail that was there before and now goes to someone else, or in more cases, is not an effect the plan approved', () => {
  const SRC = 'source/dev/force-app/main/default';
  const FLOW = `${SRC}/flows/Case_AfterSave_Notify_Owner.flow-meta.xml`;
  const CLS = `${SRC}/classes/CaseService.cls`;
  const TCLS = `${SRC}/classes/CaseServiceTest.cls`;
  const MAIL = '    <actionCalls>\n        <name>Send_Owner_Mail</name>\n        <label>Send Owner Mail</label>\n        <actionName>emailSimple</actionName>\n        <actionType>emailSimple</actionType>\n        <inputParameters><name>emailAddresses</name><value><elementReference>$Record.Owner.Email</elementReference></value></inputParameters>\n        <inputParameters><name>emailSubject</name><value><stringValue>Your case was escalated</stringValue></value></inputParameters>\n    </actionCalls>\n';
  const NOTIFY = "\n    public static void notifyOwner(List<Case> cases, Messaging.SingleEmailMessage mail) {\n        for (Case c : cases) {\n            if (c.Priority == 'High') {\n                mail.setTargetObjectId(c.OwnerId);\n                Messaging.sendEmail(new List<Messaging.SingleEmailMessage>{ mail });\n            }\n        }\n    }\n";
  const GUARDED = "            if (c.Priority == 'High') {\n                mail.setTargetObjectId(c.OwnerId);\n                Messaging.sendEmail(new List<Messaging.SingleEmailMessage>{ mail });\n            }";
  const comps = [{ ref: 'ApexClass:CaseService', change: 'modify', what: 'limit the rule to High priority', why: 'Needed for AC1' }, { ref: 'ApexClass:CaseServiceTest', change: 'modify', what: 'add a test', why: 'Needed for AC1' }, { ref: 'Flow:Case_AfterSave_Notify_Owner', change: 'modify', what: 'reword the description', why: 'Needed for AC1' }];
  const built = [{ ref: 'ApexClass:CaseService', path: CLS, change: 'modify' }, { ref: 'ApexClass:CaseServiceTest', path: TCLS, change: 'modify' }, { ref: 'Flow:Case_AfterSave_Notify_Owner', path: FLOW, change: 'modify' }];
  const run = (key, { widen, effects = [] }) => {
    const ws = makeWorkspace({ overrides: { pipeline: { attempts: { max: 10 } } } });
    const { root, cfg } = ws;
    try {
      // before the ticket: a guarded e-mail to the owner in Apex, and an e-mail action in a flow that runs when a case is created
      for (const dir of [ws.orgDirs['t-dev'], ws.orgDirs['t-uat'], path.join(root, SRC)]) {
        const f = path.join(dir, 'flows', 'Case_AfterSave_Notify_Owner.flow-meta.xml');
        fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('    <start>', `${MAIL}    <start>`).replace('<recordTriggerType>CreateAndUpdate</recordTriggerType>', '<recordTriggerType>Create</recordTriggerType>'));
        const c = path.join(dir, 'classes', 'CaseService.cls');
        fs.writeFileSync(c, fs.readFileSync(c, 'utf8').replace(/\n}\s*$/, `${NOTIFY}}\n`));
      }
      const d = driver(ws, key, { type: 'bug' });
      d.open(); d.understand(); d.repro();
      d.plan({ more: { components: comps, order: comps.map((c) => c.ref), ...(effects.length ? { effects } : {}) } });
      const r = d.build({ refs: ['Flow:Case_AfterSave_Notify_Owner'], paths: [FLOW], more: { components: built }, expectPass: false, edit: () => {
        const f = path.join(root, FLOW);
        const c = path.join(root, CLS);
        if (widen) {
          // the flow now runs on every update too: the same elements, other cases
          fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('<recordTriggerType>Create</recordTriggerType>', '<recordTriggerType>CreateAndUpdate</recordTriggerType>').replace('<description>', '<description>Reworded. '));
          // the guard is gone and the mail goes to the contact of the case instead of its owner: the same number of calls
          const src = fs.readFileSync(c, 'utf8');
          assert.ok(src.includes(GUARDED), 'the fixture holds the guarded mail');
          fs.writeFileSync(c, src.replace(GUARDED, '            mail.setTargetObjectId(c.ContactId);\n            Messaging.sendEmail(new List<Messaging.SingleEmailMessage>{ mail });'));
        } else fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('<description>', '<description>Reworded. '));
      } });
      const plan = JSON.parse(fs.readFileSync(path.join(ws.L.ticketDir(key), '03-plan.json'), 'utf8'));
      const b = behaviourCheck(root, cfg, key, { build: { components: built, unit_tests_added: ['CaseServiceTest'] }, plan });
      return { r, b };
    } finally { cleanup(ws); }
  };
  // control: the description is reworded and nothing else: no sensitive fact, the build passes
  const calm = run('WID-1', { widen: false });
  assert.deepEqual(calm.b.needs_decision, []);
  assert.equal(calm.r.passed, true, JSON.stringify(calm.r.failed?.map((x) => [x.id, x.details])));
  // the same files, made wider
  const wide = run('WID-2', { widen: true });
  const kinds = wide.b.needs_decision.map((x) => `${x.ref} ${x.kind}`).sort();
  assert.deepEqual(kinds, ['ApexClass:CaseService effect-condition', 'ApexClass:CaseService recipient-change', 'Flow:Case_AfterSave_Notify_Owner effect-condition']);
  const said = wide.b.needs_decision.map((x) => x.detail).join(' || ');
  assert.match(said, /was: setTargetObjectId\(c\.OwnerId\); now: setTargetObjectId\(c\.ContactId\)/);
  const cond = /sends e-mail in other cases than before\. Was under: (.*)\. Now under: (.*?)(?: \|\| |$)/.exec(said);
  assert.ok(cond, said);
  assert.match(cond[1], /for \(Case c : cases\) > if \(c\.Priority == 'High'\)/, 'before: the call sat under the priority check, with its value as written');
  assert.ok(!/Priority/.test(cond[2]) && /for \(Case c : cases\)/.test(cond[2]), 'now: the loop only, the check is gone');
  assert.match(said, /the flow starts in other cases than before, and it holds email Send_Owner_Mail\. Was: .*on Create \|.*Now: .*on CreateAndUpdate \|/);
  assert.equal(wide.r.passed, false);
  assert.match(wide.r.failed.find((x) => x.id === 'behavior-scope').details.join(' '), /recipient-change .* is not an effect the approved plan lists/);
  // when the approved plan lists exactly these effects, the same build passes
  const told = run('WID-3', { widen: true, effects: [{ kind: 'recipient-change', component: 'ApexClass:CaseService', why: 'The customer is told too; agreed with the support lead.' }, { kind: 'effect-condition', component: 'ApexClass:CaseService', why: 'Every priority is notified now; agreed with the support lead.' }, { kind: 'effect-condition', component: 'Flow:Case_AfterSave_Notify_Owner', why: 'The owner is told on every update; agreed with the support lead.' }] });
  assert.deepEqual(told.b.needs_decision, []);
  assert.equal(told.r.passed, true, JSON.stringify(told.r.failed?.map((x) => [x.id, x.details])));
});

test('deploy: while a deploy to the org has no known end, other files are not sent on top of it, and a waiting ticket deploys nothing', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    atBuild(ws, 'DPL-9');
    edit(ws, CLS, (x) => x.replace('public static void applyEscalation', '// change one\n    public static void applyEscalation'));
    fakeState(ws, { deploy_job_statuses: ['InProgress', 'Succeeded'], deploy_report_silent: 3 });
    const cli = (args, actor) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: root, env: { ...process.env, ORGTOMO_WORKSPACE: root, ...(actor ? { ORGTOMO_ACTOR: actor } : {}) } });
    const sent = () => calls(ws).filter((c) => c === 'project deploy start --async').length;
    assert.equal(JSON.parse(cli(['org', 'deploy', 'DPL-9', CLS], 'builder').stderr).code, 'DEPLOY_UNCERTAIN');
    assert.equal(sent(), 1);
    const first = listEffects(root, { ticket: 'DPL-9' })[0];
    assert.deepEqual([first.state, T.loadTicket(root, 'DPL-9').status], ['uncertain', 'blocked']);
    // the Builder edits the file again and deploys: the ticket waits for a person, so nothing is deployed
    edit(ws, CLS, (x) => x.replace('// change one', '// change two'));
    const waiting = JSON.parse(cli(['org', 'deploy', 'DPL-9', CLS], 'builder').stderr);
    assert.equal(waiting.code, 'NOT_RUNNING');
    assert.equal(sent(), 1, 'nothing was sent while the ticket waits');
    // a person lets the ticket go on; the job that exists still has no known end, so other files are still not sent
    T.human.resume(root, cfg, 'DPL-9', { note: 'The org answers again.' });
    const n = calls(ws).length;
    assert.throws(() => O.deploy(root, cfg, { key: 'DPL-9', paths: [CLS], actor: 'builder', ticket: T.loadTicket(root, 'DPL-9') }), (e) => e.code === 'DEPLOY_UNCERTAIN' && e.message.includes(`action ${first.id}, job ${first.intent.job}`) && /Nothing new is sent until it is settled/.test(e.message));
    assert.equal(sent(), 1, 'exactly one job was ever sent');
    assert.ok(!calls(ws).slice(n).some((c) => /--dry-run|--async/.test(c)), 'not even a check-only run of the other files');
    assert.equal(listEffects(root, { ticket: 'DPL-9' }).length, 1, 'no second action is on record');
    // a check-only run changes nothing in the org and is still allowed
    assert.equal(typeof O.deploy(root, cfg, { key: 'DPL-9', paths: [CLS], checkOnly: true, actor: 'builder', ticket: T.loadTicket(root, 'DPL-9') }).ok, 'boolean');
    // the first files again: the engine looks at the job that exists; after that the other files may go
    edit(ws, CLS, (x) => x.replace('// change two', '// change one'));
    const again = O.deploy(root, cfg, { key: 'DPL-9', paths: [CLS], actor: 'builder', ticket: T.loadTicket(root, 'DPL-9') });
    assert.deepEqual([again.ok, again.job, sent()], [true, first.intent.job, 1]);
    edit(ws, CLS, (x) => x.replace('// change one', '// change two'));
    fakeState(ws, { deploy_report_silent: 0 }); // the org answers status requests again
    const next = O.deploy(root, cfg, { key: 'DPL-9', paths: [CLS], actor: 'builder', ticket: T.loadTicket(root, 'DPL-9') });
    assert.deepEqual([next.ok, sent()], [true, 2]);
  } finally { cleanup(ws); }
});
