// A driver for one ticket, stage by stage, against the stand-in Salesforce
// CLI. Each step writes the smallest contract that passes the gates of its
// stage and submits it through the real runner. Steps can be repeated (a
// repair builds again) and can be told to fail honestly (a failing test run,
// a failing retest in the target org).
import fs from 'node:fs';
import path from 'node:path';
import { writeOut, writeRaw, intakeOf, SELF_REVIEW, coverMatrix, recheckRepro, claimReproFailure, fakeState, copyDir } from '../helpers.mjs';
import * as T from '../../engine/lib/ticket.js';
import * as O from '../../engine/lib/org.js';
import * as B from '../../engine/lib/brain.js';
import { addEvidence } from '../../engine/lib/evidence.js';
import { assertClaim } from '../../engine/lib/claims.js';
import { buildPack } from '../../engine/lib/deploypack.js';

const CLS = 'source/dev/force-app/main/default/classes/CaseService.cls';
const TCLS = 'source/dev/force-app/main/default/classes/CaseServiceTest.cls';
const TEST = 'CaseServiceTest.appliesEscalationInBulk';
export const TARGET_CASE = '500000000000077AAA';

/**
 * @param {{root: string, cfg: object}} ws from makeWorkspace
 * @param {string} key ticket key
 * @param {{type?: 'bug'|'feature'|'config'|'question', reportedAs?: string}} opts
 */
export function driver(ws, key, { type = 'bug', reportedAs = null } = {}) {
  const { root } = ws;
  const cfg = () => ws.cfg;
  let builds = 0;
  const failedIn = new Set(); // target orgs where a retest failed
  const dir = () => ws.L.ticketDir(key);
  const q = (actor, soql = 'SELECT Id, Subject FROM Case LIMIT 5', org = 'dev') => O.query(root, cfg(), { org, soql, key, actor }).evidence;
  const submit = (stage, actor) => T.submit(root, cfg(), key, stage, { actor });
  const must = (stage, actor) => { const r = submit(stage, actor); if (!r.passed) throw new Error(`${stage} did not pass: ${JSON.stringify(r.failed?.map((f) => [f.id, f.details]))}`); return r; };
  const lead = (stage) => { const t = T.loadTicket(root, key); return t.stage === stage && t.stages[stage]?.status === 'awaiting_lead' ? T.leadVerify(root, cfg(), key, stage, { claim: 'C1', evidence: q('lead'), result: 'match', actor: 'lead' }) : null; };
  const approve = (stage) => { const t = T.loadTicket(root, key); return t.status === 'awaiting_human' && t.await?.kind === 'approval' && t.await.stage === stage ? T.human.approve(root, cfg(), key, { note: `${stage} is fine`, source: 'terminal' }) : null; };
  const ticket = () => T.loadTicket(root, key);
  const failing = (on) => fakeState(ws, { failing_tests: on ? ['CaseServiceTest'] : [] });
  const targetHolds = (value) => fakeState(ws, { queries: { ...JSON.parse(fs.readFileSync(ws.stateFile, 'utf8')).queries, [`FROM Case WHERE Id = '${TARGET_CASE}'`]: [{ attributes: { type: 'Case' }, Id: TARGET_CASE, Escalation_Reason__c: value }] } });

  const d = {
    ticket,
    open(extra = {}) {
      if (!fs.existsSync(path.join(ws.L.orgVault('dev'), '_index.json'))) B.buildBrain(root, cfg(), 'dev');
      T.openTicket(root, cfg(), { key });
      T.importTicket(root, cfg(), key, {
        title: type === 'question' ? 'Who can change the escalation reason of a case?' : 'Medium priority cases get the reason Auto', type,
        description: 'Medium priority cases are stamped with the reason Auto. Only High priority cases should get it.',
        acceptance_criteria: type === 'question' ? [] : [{ id: 'AC1', text: 'Only High priority cases get reason Auto.' }],
        source: { tool: 'tracker-read', fetched_at: '2026-11-19T10:00:00Z' }, ...(reportedAs ? { reported_as: reportedAs } : {}), ...extra,
      }, { actor: 'lead' });
      return ticket();
    },
    understand({ affected = [{ component: 'ApexClass:CaseService', why: 'holds the escalation rule' }], lite = false, risk = 'medium', acceptance, more = {} } = {}) {
      const e = q('analyst');
      writeOut(ws, key, '01-understanding', {
        key, summary_plain: 'Cases that are not urgent are being marked as automatically escalated. Only urgent cases should be.',
        summary_technical: 'CaseService.applyEscalation sets Escalation_Reason__c to Auto; the condition must be limited to Priority High.',
        acceptance_criteria: acceptance || [{ id: 'AC1', text: 'Only High priority cases get reason Auto.', source: 'ticket' }],
        examples: [{ title: 'Medium case', given: 'a Medium priority case', when: 'it is saved', then: 'the reason stays empty' }],
        affected: affected.map((a) => ({ ...a, proof: [e] })), open_questions: [], risk, lite_candidate: lite, intake: intakeOf(e),
        claims: [{ id: 'C1', text: 'The Case object in dev has cases with a Subject.', proof: [e], basis: 'measured' }], ...more,
      });
      const r = must('understand', 'analyst'); lead('understand'); approve('understand');
      return r;
    },
    /** The reproduction stage. For a bug it shows the failure; for a feature or a configuration change it records today's behaviour. */
    repro({ mode = type === 'bug' ? 'bug' : 'feature', reproduced = true, checks, rootCause, persona = null, expectPass = true, more = {} } = {}) {
      const e = q('reproducer', "SELECT Id, Escalation_Reason__c FROM Case WHERE Subject = 'Orgtomo repro medium case' LIMIT 1");
      const body = mode === 'bug'
        ? { mode: 'bug', reproduced, ...(reproduced ? { checks: checks || claimReproFailure(ws, key, { persona }).checks, root_cause: rootCause || { text: 'The trigger calls applyEscalation for every case and the priority check is wrong.', proof: [e] } } : { could_not_reproduce_reason: 'Medium cases kept an empty reason in three attempts.' }),
          steps: [{ n: 1, action: 'Insert a Medium priority case', expected: 'Reason stays empty', actual: reproduced ? 'Reason is Auto' : 'Reason stays empty', proof: [e] }], data_used: [{ object: 'Case', created_by_ticket: true }] }
        : { mode: 'feature', reproduced: 'not_applicable', steps: [{ n: 1, action: 'Read the cases as they are today', expected: 'n/a', actual: 'n/a', proof: [e] }], data_used: [] };
      writeOut(ws, key, '02-repro', { key, org: 'dev', ...body, before_state: { text: 'Today a Medium priority case is saved with the reason Auto.', proof: [e] }, claims: [{ id: 'C1', text: 'A Medium priority case in dev carries the reason Auto today.', proof: [e] }], ...more });
      const r = expectPass ? must('repro', 'reproducer') : submit('repro', 'reproducer');
      if (r.passed) { lead('repro'); approve('repro'); }
      return r;
    },
    plan({ approveIt = true, more = {} } = {}) {
      const fact = addEvidence(root, key, { kind: 'brain', org: 'dev', actor: 'planner', summary: 'CaseService in Brain', payload: B.brainFact(root, cfg(), 'dev', 'ApexClass:CaseService') });
      writeOut(ws, key, '03-plan', {
        key, approach: 'Tighten the priority condition inside CaseService.applyEscalation and extend the existing test class.',
        components: [{ ref: 'ApexClass:CaseService', change: 'modify', what: 'limit the rule to High priority', why: 'Needed for AC1', proof: [fact.id] }, { ref: 'ApexClass:CaseServiceTest', change: 'modify', what: 'add a Medium priority test', why: 'Needed for AC1' }],
        order: ['ApexClass:CaseService', 'ApexClass:CaseServiceTest'], tests: [{ id: 'T1', covers: ['AC1'], kind: 'apex', description: 'Medium case keeps an empty reason; High case gets Auto' }],
        manual_steps: [], risks: [{ text: 'Other callers of applyEscalation', mitigation: 'The Brain shows only CaseTrigger and one flow action' }],
        rollback: 'Redeploy the backed up CaseService and CaseServiceTest.', regression_tests: ['CaseServiceTest'], self_review: SELF_REVIEW,
        claims: [{ id: 'C1', text: 'CaseService exists in dev and is used by CaseTrigger.', proof: [fact.id] }], ...more,
      });
      const r = must('plan', 'planner'); lead('plan');
      if (approveIt) approve('plan');
      return r;
    },
    /**
     * Change the class (each build adds its own change line), back up, deploy, submit.
     * edit: more changes to the source before the deploy; paths: more paths to deploy; refs: more components to back up first;
     * expectPass false: return the gate result instead of failing the test.
     */
    build({ more = {}, edit = null, paths = [], refs = [], expectPass = true } = {}) {
      builds += 1;
      if (!fs.existsSync(path.join(dir(), '00-baseline.json'))) {
        failing(false);
        const bk = O.backup(root, cfg(), { key, refs: ['ApexClass:CaseService', 'ApexClass:CaseServiceTest', ...refs], actor: 'baseline' });
        const base = O.apexTest(root, cfg(), { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'baseline' });
        writeOut(ws, key, '00-baseline', { key, backups: bk.backed_up.map((ref) => ({ ref, status: 'backed_up', evidence: bk.evidence })), tests: [{ name: TEST, outcome: 'pass', evidence: base.evidence }] });
      }
      const day = new Date().toISOString().slice(0, 10);
      for (const [f, anchor] of [[CLS, 'public static void applyEscalation'], [TCLS, '@IsTest\nprivate class']]) {
        const abs = path.join(root, f);
        fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace(anchor, `// ${day} | ${key} | Orgtomo | build ${builds}\n${anchor.startsWith('@') ? '' : '    '}${anchor}`));
      }
      if (edit) edit(root);
      const dep = O.deploy(root, cfg(), { key, paths: [CLS, TCLS, ...paths], actor: 'builder', ticket: ticket() });
      writeOut(ws, key, '04-build', { key, components: [{ ref: 'ApexClass:CaseService', path: CLS, change: 'modify' }, { ref: 'ApexClass:CaseServiceTest', path: TCLS, change: 'modify' }], deviations: [], deploy: { org: 'dev', evidence: dep.evidence }, unit_tests_added: ['CaseServiceTest'], claims: [{ id: 'C1', text: 'Both classes were deployed to dev without failures.', proof: [dep.evidence] }], ...more });
      const r = expectPass ? must('build', 'builder') : submit('build', 'builder');
      if (r.passed) { lead('build'); approve('build'); }
      return { ...r, deploy: dep.evidence, builds };
    },
    /**
     * fail: the test run really fails, and the report says so. mutate(report, coverage): change the report before it is
     * written (a test about a gate removes or bends something). expectPass false: return the gate result. cover: options for coverMatrix.
     * recheck false: do not look again at what the reproduction showed failing. raw: write the report exactly as it is (writeOut adds a result for every planned test the report does not name).
     */
    test({ fail = false, more = {}, mutate = null, expectPass = true, cover = {}, raw = false, recheck = true } = {}) {
      failing(fail);
      const tr = O.apexTest(root, cfg(), { org: 'dev', classes: ['CaseServiceTest'], key, actor: 'tester' });
      const rr = q('tester', "SELECT Id, Escalation_Reason__c FROM Case WHERE Subject = 'Orgtomo retest medium case' LIMIT 1");
      failing(false);
      const isBug = T.loadTicket(root, key).route === 'bug';
      const cov = fail ? null : coverMatrix(ws, key, cover);
      const again = fail || !isBug || !recheck ? [] : recheckRepro(ws, key);
      const report = fail
        ? { key, org: 'dev', results: [{ test: 'T1', covers: ['AC1'], outcome: 'fail', proof: [tr.evidence] }], regression: [{ name: TEST, outcome: 'fail', evidence: tr.evidence }], repro_rerun: { outcome: isBug ? 'still_failing' : 'not_applicable', proof: isBug ? [rr] : [] }, bulk: { tested: false, records: 0 }, verdict: 'fail', failures: [{ test: 'T1', why: 'Medium cases still get the reason Auto after the change.', suspected_stage: 'build', kind: 'assertion', proof: [tr.evidence] }], claims: [{ id: 'C1', text: 'CaseServiceTest fails in dev after the change.', proof: [tr.evidence] }], ...more }
        : { key, org: 'dev', matrix: cov.matrix, results: [{ test: 'T1', covers: ['AC1'], outcome: 'pass', proof: [tr.evidence], checks: [...cov.checks, ...again] }], regression: [{ name: TEST, outcome: 'pass', evidence: tr.evidence }], repro_rerun: { outcome: isBug ? 'fixed' : 'not_applicable', proof: isBug ? [rr] : [] }, bulk: { tested: true, records: 200, proof: [tr.evidence] }, verdict: 'pass', failures: [], claims: [{ id: 'C1', text: 'CaseServiceTest passes in dev after the change.', proof: [tr.evidence] }], ...more };
      if (mutate) mutate(report, cov, { run: tr.evidence, again });
      (raw ? writeRaw : writeOut)(ws, key, '05-qa', report);
      const r = expectPass ? must('test', 'tester') : submit('test', 'tester');
      if (!r.passed) return r;
      const after = lead('test') || r;
      return { ...r, ...after, run: tr.evidence };
    },
    review({ verdict = 'approve', approveIt = true } = {}) {
      const e = q('reviewer');
      writeOut(ws, key, '06-review', {
        key, verdict, rubric: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12'].map((id, i) => ({ id, result: verdict === 'changes' && i === 0 ? 'fail' : 'pass', proof: [e] })),
        findings: verdict === 'changes' ? [{ severity: 'major', text: 'The new condition also changes closed cases, which the plan did not ask for.', component: 'ApexClass:CaseService', agent: 'builder', proof: [e] }] : [],
        claims: [{ id: 'C1', text: 'The change is limited to the two planned classes.', proof: [e] }],
      });
      const r = must('review', 'reviewer');
      const done = approveIt && verdict === 'approve' ? approve('review') : null;
      return { ...r, ...(done || {}) };
    },
    // ---- the hand-over to a target org
    pack: () => buildPack(root, cfg(), key),
    /** A human deploys. really false: the human says so, and the org was not changed. */
    deployed(org, { really = true, reference = '' } = {}) {
      if (really) { const t = ticket(); copyDir(path.join(dir(), '07-deploy-pack', org, 'force-app/main/default'), ws.orgDirs[cfg().orgs.orgs[org].alias]); void t; }
      return T.human.deployed(root, cfg(), key, { org, source: 'terminal', reference });
    },
    parity(org) {
      const comps = JSON.parse(fs.readFileSync(path.join(dir(), '04-build.json'), 'utf8')).components;
      const plan = JSON.parse(fs.readFileSync(path.join(dir(), '03-plan.json'), 'utf8'));
      const p = O.parity(root, cfg(), { key, org, components: comps, prerequisites: plan.prerequisites || [], actor: 'lead' });
      return { ...p, ...T.recordParity(root, cfg(), key, p) };
    },
    /** The retest in the target org. fail: the org holds the wrong value, the engine's check says FAIL, the report says so. */
    retest(org, { fail = false, mutate = null, cover = {}, again = true } = {}) {
      O.canary(root, cfg(), org);
      const tr = O.apexTest(root, cfg(), { org, classes: ['CaseServiceTest'], key, actor: 'tester' });
      if (!fail) {
        const cov = coverMatrix(ws, key, { org, ...cover });
        // What failed in this org earlier is looked at again, the same way: the record is read and the same expectation is asserted.
        // again: false is a tester who leaves that out.
        if (failedIn.has(org) && again) {
          targetHolds(null);
          const seen = O.observeRecord(root, cfg(), { org, object: 'Case', id: TARGET_CASE, fields: ['Escalation_Reason__c'], key, actor: 'tester' });
          const c = assertClaim(root, key, { acceptance: 'AC1', subject: TARGET_CASE, field: 'Escalation_Reason__c', operator: 'equals', expected: null, receipt: seen.evidence, org }, { actor: 'tester' });
          if (c.outcome !== 'PASS') throw new Error(`the look at what failed earlier in ${org} is ${c.outcome}: ${c.reasons.join('; ')}`);
          cov.checks.push(c.id);
        }
        const report = { key, org, matrix: cov.matrix, results: [{ test: 'T1', covers: ['AC1'], outcome: 'pass', proof: [tr.evidence], checks: cov.checks }], regression: [{ name: TEST, outcome: 'pass', evidence: tr.evidence }], repro_rerun: { outcome: 'fixed', proof: [tr.evidence] }, bulk: { tested: true, records: 200, proof: [tr.evidence] }, verdict: 'pass', failures: [], claims: [{ id: 'C1', text: `CaseServiceTest passes in ${org} after the deploy.`, proof: [tr.evidence] }] };
        if (mutate) mutate(report, cov, { run: tr.evidence });
        writeOut(ws, key, `05-qa-${org}`, report);
        return submit('handoff', 'tester');
      }
      targetHolds('Auto');
      failedIn.add(org);
      const seen = O.observeRecord(root, cfg(), { org, object: 'Case', id: TARGET_CASE, fields: ['Escalation_Reason__c'], key, actor: 'tester' });
      const c = assertClaim(root, key, { acceptance: 'AC1', subject: TARGET_CASE, field: 'Escalation_Reason__c', operator: 'equals', expected: null, receipt: seen.evidence, org }, { actor: 'tester' });
      writeOut(ws, key, `05-qa-${org}`, { key, org, results: [{ test: 'T1', covers: ['AC1'], outcome: 'fail', proof: [seen.evidence], checks: [c.id] }], regression: [{ name: TEST, outcome: 'pass', evidence: tr.evidence }], repro_rerun: { outcome: 'still_failing', proof: [seen.evidence] }, bulk: { tested: false, records: 0 }, verdict: 'fail', failures: [{ test: 'T1', why: `A Medium case in ${org} still gets the reason Auto after the deploy.`, suspected_stage: 'build', kind: 'assertion', proof: [seen.evidence] }], claims: [{ id: 'C1', text: `A Medium case in ${org} carries the reason Auto after the deploy.`, proof: [seen.evidence] }] });
      return { ...submit('handoff', 'tester'), claim: c };
    },
    /** The same failure, looked for in the build org on the same build. shows: does the build org show it too? */
    reproduceInBuild({ shows = true } = {}) {
      targetHolds(shows ? 'Auto' : null);
      const seen = O.observeRecord(root, cfg(), { org: 'dev', object: 'Case', id: TARGET_CASE, fields: ['Escalation_Reason__c'], key, actor: 'reproducer' });
      return assertClaim(root, key, { acceptance: 'AC1', subject: TARGET_CASE, field: 'Escalation_Reason__c', operator: 'equals', expected: null, receipt: seen.evidence, org: 'dev' }, { actor: 'reproducer' });
    },
    /** From the plan to an approved review, once. */
    round({ failTest = false } = {}) { d.plan(); d.build(); const t = d.test({ fail: failTest }); return failTest ? t : d.review(); },
  };
  return d;
}
