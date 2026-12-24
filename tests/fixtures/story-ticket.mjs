// One realistic bug ticket taken through the real runner, stage by stage, with
// the "explain" block filled in. Used by the page tests and the panel tests.
import fs from 'node:fs';
import path from 'node:path';
import { writeOut, intakeOf, SELF_REVIEW, coverMatrix, recheckRepro, claimReproFailure } from '../helpers.mjs';
import * as T from '../../engine/lib/ticket.js';
import * as O from '../../engine/lib/org.js';
import * as B from '../../engine/lib/brain.js';
import { addEvidence } from '../../engine/lib/evidence.js';

const ORDER = ['understand', 'repro', 'plan', 'build', 'test', 'review'];

/**
 * Run a ticket up to and including the stage `until` (one of understand, repro, plan, build, test, review).
 * Human approvals on the way are given; the approval of the last stage is left open.
 * @returns {object} the contracts that were written, by file name
 */
export function runStoryTicket(ws, key, { until = 'review', title = 'Escalated cases get reason Auto even for Medium priority' } = {}) {
  const { root, cfg } = ws;
  const stop = ORDER.indexOf(until);
  const done = (stage) => ORDER.indexOf(stage) > stop;
  const out = {};
  const put = (name, contract) => { out[name] = contract; writeOut(ws, key, name, contract); };
  const pass = (stage, actor) => { const r = T.submit(root, cfg, key, stage, { actor }); if (!r.passed) throw new Error(`${stage} did not pass: ${JSON.stringify(r.failed)}`); return r; };
  const approveIfWaiting = (stage) => { const t = T.loadTicket(root, key); if (t.status === 'awaiting_human' && t.await.stage === stage && stage !== until) T.human.approve(root, cfg, key, { note: `${stage} looks right`, source: 'ui' }); };

  B.buildBrain(root, cfg, 'dev');
  T.openTicket(root, cfg, { key });
  T.importTicket(root, cfg, key, {
    title, type: 'bug', description: 'Medium priority cases are stamped with the reason Auto. Only High priority cases should get it.',
    acceptance_criteria: [{ id: 'AC1', text: 'Only High priority cases get reason Auto.' }],
    source: { tool: 'tracker-read', fetched_at: '2026-11-19T10:00:00Z' },
  }, { actor: 'lead' });

  // understand
  const e1 = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id, Subject FROM Case LIMIT 5', key, actor: 'analyst' });
  put('01-understanding', {
    key, one_line: 'Only urgent cases should be marked as escalated automatically.',
    summary_plain: 'Cases that are not urgent are being marked as automatically escalated. Only urgent cases should be.',
    summary_technical: 'CaseService.applyEscalation sets Escalation_Reason__c to Auto; the condition must be limited to Priority High.',
    today: 'A Medium priority case is saved and gets the reason Auto.', wanted: 'Only a High priority case gets the reason Auto.',
    acceptance_criteria: [{ id: 'AC1', text: 'Only High priority cases get reason Auto.', source: 'ticket' }],
    examples: [{ title: 'Medium case', given: 'a Medium priority case', when: 'it is saved', then: 'the reason stays empty', input: 'Priority = Medium', today: 'Reason is Auto', expected: 'Reason stays empty', covers: ['AC1'] }],
    affected: [{ component: 'ApexClass:CaseService', why: 'holds the escalation rule', proof: [e1.evidence] }],
    open_questions: [], risk: 'medium', lite_candidate: false, intake: intakeOf(e1.evidence),
    claims: [{ id: 'C1', text: 'The Case object in dev has cases with a Subject.', proof: [e1.evidence], basis: 'measured' }],
  });
  pass('understand', 'analyst');
  T.leadVerify(root, cfg, key, 'understand', { claim: 'C1', evidence: O.query(root, cfg, { org: 'dev', soql: 'SELECT Id, Subject FROM Case LIMIT 5', key, actor: 'lead' }).evidence, result: 'match', actor: 'lead' });
  approveIfWaiting('understand');
  if (done('repro')) return out;

  // repro
  O.canary(root, cfg, 'dev');
  fs.writeFileSync(path.join(ws.L.ticketDir(key), 'work', 'repro.apex'), "insert new Case(Subject = 'Orgtomo repro medium case', Priority = 'Medium');\n");
  const run = O.apexRun(root, cfg, { org: 'dev', file: `vault/tickets/${key}/work/repro.apex`, key, actor: 'reproducer' });
  const q2 = O.query(root, cfg, { org: 'dev', soql: "SELECT Id, Escalation_Reason__c FROM Case WHERE Subject = 'Orgtomo repro medium case' LIMIT 1", key, actor: 'reproducer' });
  put('02-repro', {
    key, mode: 'bug', reproduced: true, org: 'dev', checks: claimReproFailure(ws, key).checks,
    steps: [{ n: 1, action: 'Insert a Medium priority case', expected: 'Reason stays empty', actual: 'Reason is Auto', proof: [run.evidence, q2.evidence] }],
    data_used: [{ object: 'Case', created_by_ticket: true }],
    before_state: { text: 'Medium priority case is stamped with reason Auto on insert.', proof: [q2.evidence] },
    root_cause: { text: 'The trigger calls applyEscalation for every case and the priority check is wrong.', proof: [q2.evidence] },
    claims: [{ id: 'C1', text: 'A Medium priority case inserted in dev gets reason Auto.', proof: [q2.evidence] }],
    explain: {
      one_line: 'The bug is real: a Medium case gets the reason Auto.',
      plain: 'We created one test case with Medium priority in the build org. After saving, the case had the reason Auto. That is the wrong behaviour the ticket describes.',
      example: { title: 'One Medium priority test case', before: 'New case, Priority = Medium, reason empty', after: 'Saved case shows reason Auto' },
      next: 'The Planner designs the smallest fix. Look at the cause below before you read the plan.',
    },
  });
  pass('repro', 'reproducer');
  T.leadVerify(root, cfg, key, 'repro', { claim: 'C1', evidence: O.query(root, cfg, { org: 'dev', soql: "SELECT Id FROM Case WHERE Subject = 'Orgtomo repro medium case' LIMIT 1", key, actor: 'lead' }).evidence, result: 'match', actor: 'lead' });
  approveIfWaiting('repro');
  if (done('plan')) return out;

  // plan
  const fact = addEvidence(root, key, { kind: 'brain', org: 'dev', actor: 'planner', summary: 'CaseService in Brain', payload: B.brainFact(root, cfg, 'dev', 'ApexClass:CaseService') });
  put('03-plan', {
    key, approach: 'Tighten the priority condition inside CaseService.applyEscalation and extend the existing test class.',
    alternatives_rejected: [{ option: 'A new validation rule on Case', why_not: 'It would block the save instead of leaving the reason empty.' }],
    components: [{ ref: 'ApexClass:CaseService', change: 'modify', what: 'limit the rule to High priority', why: 'Needed for AC1', proof: [fact.id] }, { ref: 'ApexClass:CaseServiceTest', change: 'modify', what: 'add a Medium priority test', why: 'Needed for AC1' }],
    order: ['ApexClass:CaseService', 'ApexClass:CaseServiceTest'],
    tests: [{ id: 'T1', covers: ['AC1'], kind: 'apex', description: 'Medium case keeps an empty reason; High case gets Auto' }],
    manual_steps: [], risks: [{ text: 'Other callers of applyEscalation', mitigation: 'Brain shows only CaseTrigger and one flow action' }],
    rollback: 'Redeploy the backed up CaseService and CaseServiceTest.', regression_tests: ['CaseServiceTest'], self_review: SELF_REVIEW,
    claims: [{ id: 'C1', text: 'CaseService exists in dev and is used by CaseTrigger.', proof: [fact.id] }],
    explain: {
      one_line: 'Change one condition in CaseService so that only High priority cases are stamped.',
      plain: 'The rule that stamps the reason lives in one class. The plan changes one condition there and adds one test. Nothing else is touched.',
      example: { title: 'The same Medium case after the fix', before: 'Medium case is saved with reason Auto', after: 'Medium case is saved with an empty reason' },
      next: 'You approve or reject the plan. After approval the Builder makes the change in the build org.',
    },
  });
  pass('plan', 'planner');
  T.leadVerify(root, cfg, key, 'plan', { claim: 'C1', evidence: addEvidence(root, key, { kind: 'brain', org: 'dev', actor: 'lead', summary: 'recheck', payload: {} }).id, result: 'match', actor: 'lead' });
  approveIfWaiting('plan');
  if (done('build')) return out;

  // build
  const bk = O.backup(root, cfg, { key, refs: ['ApexClass:CaseService', 'ApexClass:CaseServiceTest'], actor: 'baseline' });
  const baseTest = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'baseline' });
  put('00-baseline', { key, backups: bk.backed_up.map((ref) => ({ ref, status: 'backed_up', evidence: bk.evidence })), tests: [{ name: 'CaseServiceTest.appliesEscalationInBulk', outcome: 'pass', evidence: baseTest.evidence }] });
  const day = new Date().toISOString().slice(0, 10);
  const cls = path.join(root, 'source/dev/force-app/main/default/classes/CaseService.cls');
  fs.writeFileSync(cls, fs.readFileSync(cls, 'utf8').replace("if (c.Priority == 'High' && c.Escalation_Reason__c == null) {", `// ${day} | ${key} | Orgtomo | Only High priority cases are stamped\n            if (c.Priority == 'High' && c.Escalation_Reason__c == null && !c.IsClosed) {`));
  const tcls = path.join(root, 'source/dev/force-app/main/default/classes/CaseServiceTest.cls');
  fs.writeFileSync(tcls, fs.readFileSync(tcls, 'utf8').replace('@IsTest\nprivate class', `// ${day} | ${key} | Orgtomo | Added the Medium priority case\n@IsTest\nprivate class`));
  const paths = ['source/dev/force-app/main/default/classes/CaseService.cls', 'source/dev/force-app/main/default/classes/CaseServiceTest.cls'];
  const dep = O.deploy(root, cfg, { key, paths, actor: 'builder', ticket: T.loadTicket(root, key) });
  put('04-build', {
    key, components: [{ ref: 'ApexClass:CaseService', path: paths[0], change: 'modify' }, { ref: 'ApexClass:CaseServiceTest', path: paths[1], change: 'modify' }],
    deviations: [], deploy: { org: 'dev', evidence: dep.evidence }, unit_tests_added: ['CaseServiceTest'],
    claims: [{ id: 'C1', text: 'Both classes were deployed to dev without failures.', proof: [dep.evidence] }],
    explain: {
      one_line: 'Two classes were changed and deployed to the build org.',
      plain: 'The Builder changed one condition in CaseService and added one test to CaseServiceTest. Both were backed up first and then deployed to the build org.',
      example: { title: 'The condition in CaseService', before: 'Stamps every open case that has no reason', after: 'Stamps only High priority cases that are not closed' },
      next: 'The Tester checks the change against the acceptance criterion and runs the reproduction again.',
    },
  });
  pass('build', 'builder');
  T.leadVerify(root, cfg, key, 'build', { claim: 'C1', evidence: addEvidence(root, key, { kind: 'retrieve', org: 'dev', actor: 'lead', summary: 'recheck deploy', payload: {} }).id, result: 'match', actor: 'lead' });
  approveIfWaiting('build');
  if (done('test')) return out;

  // test
  const tr = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'tester' });
  const rr = O.query(root, cfg, { org: 'dev', soql: "SELECT Id, Escalation_Reason__c FROM Case WHERE Subject = 'Orgtomo retest medium case' LIMIT 1", key, actor: 'tester' });
  // since 0.4: every case of the engine's matrix has its own check, and what the reproduction showed failing is checked again
  const cov = coverMatrix(ws, key);
  const again = recheckRepro(ws, key);
  put('05-qa', {
    key, org: 'dev', matrix: cov.matrix, results: [{ test: 'T1', covers: ['AC1'], outcome: 'pass', proof: [tr.evidence], checks: [...cov.checks, ...again] }],
    regression: [{ name: 'CaseServiceTest.appliesEscalationInBulk', outcome: 'pass', evidence: tr.evidence }],
    repro_rerun: { outcome: 'fixed', proof: [rr.evidence] }, bulk: { tested: true, records: 200, proof: [tr.evidence] }, verdict: 'pass', failures: [],
    claims: [{ id: 'C1', text: 'CaseServiceTest passes in the org after the change.', proof: [tr.evidence] }],
    explain: {
      one_line: 'The fix works: the planned test passes and the bug is gone.',
      plain: 'The Tester ran the planned test and the old test of the class. Both pass. The reproduction was run again and the Medium case now keeps an empty reason.',
      example: { title: 'The reproduction, run again', before: 'Medium case was saved with reason Auto', after: 'Medium case is saved with an empty reason' },
      next: 'An independent Reviewer checks the change against the rubric.',
    },
  });
  pass('test', 'tester');
  T.leadVerify(root, cfg, key, 'test', { claim: 'C1', evidence: O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'lead' }).evidence, result: 'match', actor: 'lead' });
  approveIfWaiting('test');
  if (done('review')) return out;

  // review
  put('06-review', {
    key, verdict: 'approve',
    rubric: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12'].map((id) => ({ id, result: 'pass', proof: [tr.evidence] })),
    findings: [{ severity: 'minor', text: 'The new comment line repeats the ticket key twice.', component: 'ApexClass:CaseService', agent: 'builder', proof: [dep.evidence] }],
    claims: [{ id: 'C1', text: 'The change is limited to the two planned classes.', proof: [dep.evidence] }],
    explain: {
      one_line: 'The Reviewer approves: every rubric check passes and one minor note is open.',
      plain: 'A second agent on another model read the changed files and ran the checks of the rubric. Nothing blocks the change. One small note about a comment is listed.',
      next: 'You approve or reject. After approval the engine builds the deploy pack for the next org.',
    },
  });
  pass('review', 'reviewer');
  return out;
}
