// The demo: a project that needs no Salesforce org, no login and no network.
//
// "orgtomo demo <folder>" makes a workspace whose two orgs are simulated by the
// stand-in tool in engine/demo/sim-sf.mjs. Everything else is real: the stage
// machine, the gates, the receipts, the checks, the deploy pack, the parity
// check and the snapshots run exactly as they do for a real project, against
// that simulation. So what the panel shows for the demo is what the engine
// really recorded, not a picture of it.
//
// A demo is marked so that nothing in it can be taken for real work:
//   - .orgtomo/layout.json carries { demo: { marker: "ORGTOMO-DEMO" } }
//   - every ticket key starts with DEMO-, every org name with demo-, the
//     company name starts with DEMO, and the hosts end in ".invalid" (a name
//     that can never exist, RFC 2606)
//   - the simulated org ids are not Salesforce ids (see sim-sf.mjs), and every
//     receipt of the engine carries the org id it was observed in
//   - the people who "approve" and "deploy" while the demo is made are named
//     as simulated people, and their notes say so
//
// A demo never talks to a real org: the simulation is used inside a demo
// project and nowhere else (withTool), each simulated org has its own empty
// login folder, and a demo whose bindings hold anything but simulated org ids
// is reported as broken (demoProblems) and gets no human action in the panel.
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT, layout } from './paths.js';
import { setup, requireWorkspaceFolder } from './setup.js';
import { loadConfig } from './config.js';
import { readLayout, writeLayout, layoutInfo, hasStore } from './store.js';
import { canonical, projectOf } from './scope.js';
import { listBindings } from './binding.js';
import * as T from './ticket.js';
import * as O from './org.js';
import * as B from './brain.js';
import { addEvidence } from './evidence.js';
import { assertClaim } from './claims.js';
import { deriveMatrix } from './qamatrix.js';
import { buildPack } from './deploypack.js';
import { refreshSnapshot, recordObservation, observeTestRun } from './snapshots.js';
import { DEMO_MARKER, DEMO_ROOT_ENV } from '../demo/sim-sf.mjs';
import { exists, readJson, readText, writeJson, writeText, listFiles, nowIso, fail, OrgtomoError } from './util.js';

export { DEMO_MARKER, DEMO_ROOT_ENV };
/** The stand-in tool that ships with the product. */
export const DEMO_TOOL = path.join(PLUGIN_ROOT, 'engine', 'demo', 'sim-sf.mjs');
const DEMO_ORG = path.join(PLUGIN_ROOT, 'engine', 'demo', 'org');
/** The form of a simulated org id. A Salesforce id is 15 or 18 letters and digits, so this can never be one. */
export const DEMO_ORG_ID = /^ORGTOMO-DEMO-[0-9a-f]{8}-(DEV|UAT)$/;
export const DEMO_ORGS = { build: 'demo-dev', test: 'demo-uat' };
export const DEMO_TICKETS = { done: 'DEMO-1', held: 'DEMO-2', approval: 'DEMO-3', login: 'DEMO-4' };
/** The people of the demo. Nobody with these names exists; the word "simulated" is part of the name on purpose. */
export const DEMO_PEOPLE = { approver: 'asha.approver (simulated)', release: 'ravi.release (simulated)' };

const FIELD = 'Follow_Up_Reason__c';
const NOTE_FIELD = 'Owner_Note__c';
const SERVICE = 'CaseFollowUpService';
const SERVICE_TEST = 'CaseFollowUpServiceTest';
const MATRIX_TEST = 'CaseFollowUpMatrixTest';
const FLOW = 'Case_AfterSave_Notify_Owner';
const LOW_CASE = '500DM0000000001AAA';
const HIGH_CASE = '500DM0000000002AAA';

/** True for a workspace that was made as a demo. */
export const isDemo = (root) => { try { return readLayout(root).demo?.marker === DEMO_MARKER; } catch { return false; } };
/** The marker of a demo as its layout file holds it, or null. */
export const demoInfo = (root) => (isDemo(root) ? readLayout(root).demo : null);

const sameFile = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return path.resolve(String(a)) === path.resolve(String(b)); } };

/**
 * Run fn with the command-line tool this project is allowed to use. A demo
 * project gets the packaged simulation and nothing else. Any other project
 * never gets the simulation, also when the environment names it.
 * fn must not be asynchronous: the setting is taken back when fn returns.
 * @template T
 * @param {string} root workspace folder
 * @param {() => T} fn
 * @returns {T}
 */
export function withTool(root, fn) {
  const was = { bin: process.env.ORGTOMO_SF_BIN, root: process.env[DEMO_ROOT_ENV] };
  if (isDemo(root)) { process.env.ORGTOMO_SF_BIN = DEMO_TOOL; process.env[DEMO_ROOT_ENV] = canonical(root); }
  else {
    if (was.bin && sameFile(was.bin, DEMO_TOOL)) delete process.env.ORGTOMO_SF_BIN;
    delete process.env[DEMO_ROOT_ENV];
  }
  try { return fn(); } finally {
    for (const [k, v] of [['ORGTOMO_SF_BIN', was.bin], [DEMO_ROOT_ENV, was.root]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

/**
 * What is wrong with a demo project, as sentences. An empty list means: it is a demo and it only ever met the simulation.
 * A demo that answered to anything else is not shown as usable.
 */
export function demoProblems(root) {
  if (!isDemo(root)) return [];
  const out = [];
  const cfg = loadConfig(root);
  for (const [name, o] of Object.entries(cfg.orgs.orgs || {})) {
    if (!/^demo-/.test(name)) out.push(`The org "${name}" is not a demo org. A demo project holds only orgs whose name starts with demo-.`);
    if (o.role === 'production') out.push(`The org "${name}" has the role production. A demo has no production org.`);
    if (!/\.invalid$/.test(String(o.host || ''))) out.push(`The host of "${name}" does not end in .invalid. A demo org has no real address.`);
  }
  for (const b of hasStore(root) ? listBindings(root) : []) if (!DEMO_ORG_ID.test(String(b.org_id))) out.push(`"${b.org_name}" answered with the org id ${b.org_id}, which the simulation never gives. This demo was connected to something else. Do not use it: delete the folder and make a new demo.`);
  return out;
}

/** The files of a folder, copied into another one. */
function copyTree(from, to) {
  for (const f of listFiles(from, { ignore: [] })) { fs.mkdirSync(path.dirname(path.join(to, f)), { recursive: true }); fs.copyFileSync(path.join(from, f), path.join(to, f)); }
}

const answers = () => ({
  orgs: {
    company: 'DEMO Test Co (simulated)',
    orgs: {
      [DEMO_ORGS.build]: { alias: 'orgtomo-demo-dev', role: 'build', host: 'demo-dev.orgtomo-demo.invalid', data_write: true },
      [DEMO_ORGS.test]: { alias: 'orgtomo-demo-uat', role: 'test', host: 'demo-uat.orgtomo-demo.invalid', data_write: true },
    },
  },
  pipeline: {
    build_org: DEMO_ORGS.build, brain_base: DEMO_ORGS.build, drift_check: [], api_version: '62.0',
    targets: [{ org: DEMO_ORGS.test, tool: 'change-set', retest: true }],
    brain: { types: ['ApexClass', 'ApexTrigger', 'Flow', 'CustomObject', 'PermissionSet'], standard_objects: ['Case'] },
    deploy: { poll_seconds: 0, max_polls: 5 },
  },
  // Each simulated org has its own login folder, and it is empty: there is no login to find.
  safety: { credentials: { isolation: 'per-org' }, allowed_emails: ['demo+*@example.test'], allowed_phones: [] },
});

function simState(root, projectId) {
  const tag = projectId.replace(/^prj_/, '').slice(0, 8).padEnd(8, '0');
  const org = (name, role, suffix) => ({ name, role, id: `ORGTOMO-DEMO-${tag}-${suffix}`, username: `demo.integration@${name}.orgtomo-demo.invalid`, host: `${name}.orgtomo-demo.invalid` });
  const version = (letter, number, status) => ({ id: `301DM${letter}${String(number).padStart(9, '0')}AAA`, number, status, modified: '2026-01-05T08:00:00.000+0000' });
  return {
    marker: DEMO_MARKER, note: 'State of the Orgtomo demo simulation. Nothing here comes from a real org.', api_version: '62.0',
    orgs: { 'orgtomo-demo-dev': org(DEMO_ORGS.build, 'build', 'DEV'), 'orgtomo-demo-uat': org(DEMO_ORGS.test, 'test', 'UAT') },
    flows: { 'orgtomo-demo-dev': { [FLOW]: { versions: [version('D', 2, 'Active')], active: 2 } }, 'orgtomo-demo-uat': { [FLOW]: { versions: [version('U', 2, 'Active')], active: 2 } } },
    records: { [LOW_CASE]: { Subject: 'Orgtomo demo low priority case', Priority: 'Low' }, [HIGH_CASE]: { Subject: 'Orgtomo demo high priority case', Priority: 'High' } },
    test_methods: { [SERVICE_TEST]: ['setsReasonInBulk'] }, failing_tests: [], expired_logins: [], jobs: {},
  };
}
const simFile = (root) => path.join(root, '.orgtomo', 'demo', 'sim.json');
const sim = (root, change) => { const s = readJson(simFile(root)); change(s); writeJson(simFile(root), s); return s; };

/** Run fn as one of the simulated people of the demo. */
function asPerson(name, fn) {
  const was = process.env.ORGTOMO_USER;
  process.env.ORGTOMO_USER = name;
  try { return fn(); } finally { if (was === undefined) delete process.env.ORGTOMO_USER; else process.env.ORGTOMO_USER = was; }
}

/**
 * One ticket of the demo, moved stage by stage through the real runner. Every
 * step writes the contract of its stage and hands it in; the gates decide.
 */
function ticketRun(root, key, spec) {
  const cfg = () => loadConfig(root);
  const build = DEMO_ORGS.build;
  const src = `source/${build}/force-app/main/default`;
  const dir = layout(root).ticketDir(key);
  const write = (name, contract, md) => { writeJson(path.join(dir, `${name}.json`), contract); writeText(path.join(dir, `${name}.md`), md || `# ${key}: ${name}\n\nDEMO. This file was written by the Orgtomo demo for a simulated ticket. It explains the result of the stage in plain words.\n`); };
  const read = (name) => readJson(path.join(dir, `${name}.json`), null);
  const q = (actor, soql = 'SELECT Id, Subject FROM Case LIMIT 5', org = build) => O.query(root, cfg(), { org, soql, key, actor }).evidence;
  const must = (stage, actor) => { const r = T.submit(root, cfg(), key, stage, { actor }); if (!r.passed) fail(`The demo could not be made: stage "${stage}" of ${key} did not pass its checks (${(r.failed || []).map((f) => `${f.id}: ${f.details.slice(0, 2).join('; ')}`).join(' | ')}).`, 'DEMO_FAILED'); return r; };
  const lead = (stage) => { const t = T.loadTicket(root, key); if (t.stage === stage && t.stages[stage]?.status === 'awaiting_lead') T.leadVerify(root, cfg(), key, stage, { claim: 'C1', evidence: q('lead'), result: 'match', actor: 'lead' }); };
  const approve = (stage) => { const t = T.loadTicket(root, key); if (t.status === 'awaiting_human' && t.await?.kind === 'approval' && t.await.stage === stage) asPerson(DEMO_PEOPLE.approver, () => T.human.approve(root, cfg(), key, { note: `DEMO: approved by the demo itself, as ${DEMO_PEOPLE.approver}. No person looked at this.`, source: 'demo' })); };
  const observe = (id, field, actor, org = build) => O.observeRecord(root, cfg(), { org, object: 'Case', id, fields: [field], key, actor });
  const claim = (c, actor) => assertClaim(root, key, c, { actor });
  /** Put what a receipt holds on the "observed" track of the org, so that the explorer can show what was seen. The receipt is checked by the engine. */
  const saw = (org, seen, field, run) => recordObservation(root, cfg(), org, { kind: 'value_observed', ref: `CustomField:Case.${field}`, run: `${key}:${run}`, ticket: key, receipt: seen.evidence, detail: { subject: seen.subject, value: seen.fields[field] ?? null } });
  const expect = (c, outcome) => { if (c.outcome !== outcome) fail(`The demo could not be made: check ${c.id} of ${key} is ${c.outcome}, not ${outcome} (${c.reasons.join('; ')}).`, 'DEMO_FAILED'); return c; };

  /** Cover every row of the engine's test matrix with one check of its own, the way a Tester has to. */
  const cover = (org) => {
    const m = deriveMatrix(root, cfg(), key);
    const method = (r) => `${r.kind}${r.acceptance ? `_${r.acceptance}` : ''}_${r.id}`;
    sim(root, (s) => { s.test_methods[MATRIX_TEST] = m.rows.map(method); });
    const run = O.apexTest(root, cfg(), { org, classes: [MATRIX_TEST], key, actor: 'tester' });
    const checks = [];
    const matrix = [];
    for (const r of m.rows) {
      let c;
      // a case that does not apply is set aside with its reason, in words; the gate keeps it for the Reviewer
      if (spec.set_aside?.[r.kind]) { matrix.push({ row: r.id, status: 'not-applicable', reason: spec.set_aside[r.kind] }); continue; }
      if (r.kind === 'repeat') {
        // saved a second time: the record is read back from the org, which is also the look at a real save that automation needs
        const seen = observe(HIGH_CASE, spec.field, 'tester', org);
        c = claim({ acceptance: r.acceptance, subject: HIGH_CASE, field: spec.field, operator: 'equals', expected: 'Auto', receipt: seen.evidence, org }, 'tester');
      } else c = claim({ ...(r.acceptance ? { acceptance: r.acceptance } : {}), subject: `${MATRIX_TEST}.${method(r)}`, field: 'outcome', operator: 'equals', expected: 'pass', receipt: run.evidence, org, critical: Boolean(r.acceptance) }, 'tester');
      expect(c, 'PASS');
      checks.push(c.id); matrix.push({ row: r.id, check: c.id });
    }
    return { checks, matrix, run: run.evidence };
  };

  const d = {
    open() {
      T.openTicket(root, cfg(), { key });
      T.importTicket(root, cfg(), key, { title: spec.title, type: spec.type, description: spec.description, acceptance_criteria: [{ id: 'AC1', text: spec.criterion }], source: { tool: 'orgtomo-demo', fetched_at: nowIso() } }, { actor: 'lead' });
    },
    understand() {
      const e = q('analyst');
      write('01-understanding', {
        key, one_line: spec.one_line, summary_plain: spec.plain, summary_technical: spec.technical,
        acceptance_criteria: [{ id: 'AC1', text: spec.criterion, source: 'ticket' }],
        examples: [{ title: spec.example.title, given: spec.example.given, when: 'it is saved', then: spec.example.then }],
        affected: [{ component: spec.component, why: spec.why, proof: [e] }], open_questions: [], risk: 'medium', lite_candidate: false,
        intake: {
          restated: { observed: spec.observed, expected: spec.expected, change_target: spec.component },
          identifiers: [{ name: spec.component.split(':')[1], kind: spec.component.split(':')[0], orgs: { [build]: 'exists' }, proof: [e] }],
          key_assumption: { text: spec.assumption, held: true, proof: [e] },
        },
        claims: [{ id: 'C1', text: `The Case object in ${build} has cases with a Subject.`, proof: [e], basis: 'measured' }],
      });
      must('understand', 'analyst'); lead('understand'); approve('understand');
    },
    /** For a bug: the failure, shown twice by the engine's own check. For a feature: how the org behaves today. */
    repro() {
      const e = q('reproducer', `SELECT Id, ${spec.field} FROM Case LIMIT 5`);
      let body;
      if (spec.type === 'bug') {
        const checks = [];
        for (let i = 0; i < 2; i++) { const seen = observe(LOW_CASE, FIELD, 'reproducer'); if (i === 0) saw(build, seen, FIELD, 'repro'); checks.push(expect(claim({ acceptance: 'AC1', subject: LOW_CASE, field: FIELD, operator: 'equals', expected: null, receipt: seen.evidence, org: build }, 'reproducer'), 'FAIL').id); }
        body = { mode: 'bug', reproduced: true, checks, root_cause: { text: `${SERVICE}.applyFollowUp sets the reason for every case. It does not look at the priority.`, proof: [e] },
          steps: [{ n: 1, action: 'Read a Low priority case that was saved', expected: 'The follow-up reason is empty', actual: 'The follow-up reason is Auto', proof: [e] }], data_used: [{ object: 'Case', created_by_ticket: true }] };
      } else body = { mode: 'feature', reproduced: 'not_applicable', steps: [{ n: 1, action: 'Read the cases as they are today', expected: 'n/a', actual: 'n/a', proof: [e] }], data_used: [] };
      write('02-repro', { key, org: build, ...body, before_state: { text: spec.before, proof: [e] }, claims: [{ id: 'C1', text: spec.before, proof: [e] }] });
      must('repro', 'reproducer'); lead('repro'); approve('repro');
    },
    plan({ approveIt = true } = {}) {
      const fact = addEvidence(root, key, { kind: 'brain', org: build, actor: 'planner', summary: `${spec.component} in the org map`, payload: B.brainFact(root, cfg(), build, spec.component) });
      write('03-plan', {
        key, approach: spec.approach,
        components: spec.components.map((c, i) => ({ ref: c.ref, change: 'modify', what: c.what, why: 'Needed for AC1', ...(i === 0 ? { proof: [fact.id] } : {}) })),
        order: spec.components.map((c) => c.ref),
        tests: [{ id: 'T1', covers: ['AC1'], kind: 'apex', description: spec.test }, { id: 'T9', covers: [], kind: 'bulk', description: '200 cases of mixed priority in one save' }],
        platform: { access: 'The class is declared with sharing; the flow runs in the context of the user who saves.', bulk: 'The whole list of the save is handled once, with no query and no save inside a loop.', errors: 'A failed update fails the save, and the user sees the message of the error.' },
        manual_steps: [], risks: [{ text: 'Other automation on Case that reads the same field', mitigation: 'The org map shows the trigger, one flow and one validation rule' }],
        rollback: 'Deploy the backed up versions of the changed components again.', regression_tests: [SERVICE_TEST],
        self_review: { elsewhere: `Searched the org map for other writers of ${spec.field}: none besides the planned components.`, intent: 'No setting and no comment says the present behaviour is wanted.', withdrawn: [] },
        claims: [{ id: 'C1', text: `${spec.component} exists in ${build}.`, proof: [fact.id] }],
      });
      must('plan', 'planner'); lead('plan');
      if (approveIt) approve('plan');
    },
    build() {
      const refs = spec.components.map((c) => c.ref);
      const bk = O.backup(root, cfg(), { key, refs, actor: 'baseline' });
      const base = O.apexTest(root, cfg(), { org: build, classes: [SERVICE_TEST], key, actor: 'baseline' });
      write('00-baseline', { key, backups: bk.backed_up.map((ref) => ({ ref, status: 'backed_up', evidence: bk.evidence })), tests: base.methods.map((m) => ({ name: m.name, outcome: m.outcome, evidence: base.evidence })) });
      for (const c of spec.components) c.edit(path.join(root, src, c.file), key);
      const dep = O.deploy(root, cfg(), { key, paths: spec.components.map((c) => `${src}/${c.file}`), actor: 'builder', ticket: T.loadTicket(root, key) });
      if (!dep.ok) fail(`The demo could not be made: the simulated deploy of ${key} failed (${dep.message || ''}).`, 'DEMO_FAILED');
      write('04-build', { key, components: spec.components.map((c) => ({ ref: c.ref, path: `${src}/${c.file}`, change: 'modify' })), deviations: [], deploy: { org: build, evidence: dep.evidence }, unit_tests_added: spec.components.some((c) => c.ref === `ApexClass:${SERVICE_TEST}`) ? [SERVICE_TEST] : [], claims: [{ id: 'C1', text: `The planned components were deployed to ${build} without failures.`, proof: [dep.evidence] }] });
      must('build', 'builder'); lead('build'); approve('build');
    },
    test() {
      const run = O.apexTest(root, cfg(), { org: build, classes: [SERVICE_TEST], key, actor: 'tester' });
      const rr = q('tester', `SELECT Id, ${spec.field} FROM Case LIMIT 5`);
      const cov = cover(build);
      const again = [];
      observeTestRun(root, cfg(), build, { ticket: key, receipt: run.evidence, run: `${key}:test` });
      if (spec.type === 'bug') { const seen = observe(LOW_CASE, FIELD, 'tester'); saw(build, seen, FIELD, 'test'); again.push(expect(claim({ acceptance: 'AC1', subject: LOW_CASE, field: FIELD, operator: 'equals', expected: null, receipt: seen.evidence, org: build }, 'tester'), 'PASS').id); }
      const proof = [run.evidence];
      write('05-qa', { key, org: build, matrix: cov.matrix,
        results: [{ test: 'T1', covers: ['AC1'], outcome: 'pass', proof, checks: [...cov.checks, ...again] }, { test: 'T9', covers: [], outcome: 'pass', proof }],
        regression: run.methods.map((m) => ({ name: m.name, outcome: m.outcome, evidence: run.evidence })),
        repro_rerun: { outcome: spec.type === 'bug' ? 'fixed' : 'not_applicable', proof: spec.type === 'bug' ? [rr] : [] }, bulk: { tested: true, records: 200, proof }, verdict: 'pass', failures: [],
        claims: [{ id: 'C1', text: `${SERVICE_TEST} passes in ${build} after the change.`, proof }] });
      must('test', 'tester'); lead('test');
    },
    review() {
      const e = q('reviewer');
      write('06-review', { key, verdict: 'approve', rubric: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12'].map((id) => ({ id, result: 'pass', proof: [e] })), findings: [], claims: [{ id: 'C1', text: 'The change is limited to the planned components.', proof: [e] }] });
      must('review', 'reviewer'); approve('review');
    },
    pack: () => buildPack(root, cfg(), key),
    /**
     * The simulated release owner moves the pack into the test org and says so. activate false: a flow that arrives
     * is left as a draft and the version before it stays active, which is what a change set often does.
     */
    deployed({ activate = true } = {}) {
      const target = DEMO_ORGS.test;
      copyTree(path.join(dir, '07-deploy-pack', target, 'force-app', 'main', 'default'), path.join(root, '.orgtomo', 'demo', 'orgs', target));
      if (spec.components.some((c) => c.ref === `Flow:${FLOW}`)) {
        sim(root, (s) => {
          const f = s.flows['orgtomo-demo-uat'][FLOW];
          const n = Math.max(...f.versions.map((v) => v.number)) + 1;
          for (const v of f.versions) if (activate && v.status === 'Active') v.status = 'Obsolete';
          f.versions.push({ id: `301DMU${String(n).padStart(9, '0')}AAA`, number: n, status: activate ? 'Active' : 'Draft', modified: nowIso().replace('Z', '+0000') });
          if (activate) f.active = n;
        });
      }
      return asPerson(DEMO_PEOPLE.release, () => T.human.deployed(root, cfg(), key, { org: target, source: 'terminal', reference: `DEMO: simulated change set for ${key}. The demo moved the files itself; no person deployed anything.` }));
    },
    parity() {
      const p = O.parity(root, cfg(), { key, org: DEMO_ORGS.test, components: read('04-build').components, prerequisites: [], actor: 'lead' });
      return { ...p, ...T.recordParity(root, cfg(), key, p) };
    },
    retest() {
      const org = DEMO_ORGS.test;
      O.canary(root, cfg(), org);
      const run = O.apexTest(root, cfg(), { org, classes: [SERVICE_TEST], key, actor: 'tester' });
      const cov = cover(org);
      const proof = [run.evidence];
      write(`05-qa-${org}`, { key, org, matrix: cov.matrix, results: [{ test: 'T1', covers: ['AC1'], outcome: 'pass', proof, checks: cov.checks }, { test: 'T9', covers: [], outcome: 'pass', proof }],
        regression: run.methods.map((m) => ({ name: m.name, outcome: m.outcome, evidence: run.evidence })), repro_rerun: { outcome: 'fixed', proof }, bulk: { tested: true, records: 200, proof }, verdict: 'pass', failures: [],
        claims: [{ id: 'C1', text: `${SERVICE_TEST} passes in ${org} after the deploy.`, proof }] });
      const r = T.submit(root, cfg(), key, 'handoff', { actor: 'tester' });
      if (!r.passed) fail(`The demo could not be made: the retest of ${key} in ${org} did not pass (${(r.failed || []).map((f) => `${f.id}: ${f.details.slice(0, 2).join('; ')}`).join(' | ')}).`, 'DEMO_FAILED');
    },
    close() {
      write('08-comms', { key, never_posted: true, drafts: [{ channel: 'tracker', audience: ['Reporter'], level: 'non_technical', text: `DEMO draft, not sent: ${spec.one_line} Checked in ${DEMO_ORGS.test}.` }] });
      const r = T.submit(root, cfg(), key, 'close', { actor: 'scribe' });
      if (!r.done) fail(`The demo could not be made: ${key} did not close.`, 'DEMO_FAILED');
    },
  };
  return d;
}

const today = () => nowIso().slice(0, 10);
/** The fix of the first demo ticket, made in the source file: only High priority cases get the reason. */
function fixService(file, key) {
  writeText(file, readText(file)
    .replace('    public static void applyFollowUp', `    // ${today()} | ${key} | Orgtomo | only High priority cases get the reason\n    public static void applyFollowUp`)
    .replace('if (c.Follow_Up_Reason__c == null) {', "if (c.Priority == 'High' && c.Follow_Up_Reason__c == null) {"));
}
function extendServiceTest(file, key) {
  writeText(file, readText(file)
    .replace('@IsTest\nprivate class', `// ${today()} | ${key} | Orgtomo | a Low priority case keeps an empty reason\n@IsTest\nprivate class`)
    .replace(/\n}\s*$/, `\n\n    @IsTest\n    static void leavesLowPriorityAlone() {\n        List<Case> cases = new List<Case>{ new Case(Subject = 'Orgtomo demo low case', Priority = 'Low') };\n        Test.startTest();\n        CaseFollowUpService.applyFollowUp(cases);\n        Test.stopTest();\n        Assert.isNull(cases[0].Follow_Up_Reason__c, 'A Low priority case keeps an empty reason');\n    }\n}\n`));
}
function rewordFlow(file) {
  writeText(file, readText(file).replace('<description>Marks a case for its owner when a follow-up reason is set.', '<description>Writes the follow-up reason of a case into its owner note when the reason is set.'));
}

const SPECS = {
  [DEMO_TICKETS.done]: {
    type: 'bug', title: 'DEMO: Low priority cases get the follow-up reason Auto', field: FIELD,
    description: 'DEMO ticket. Cases with a low priority are saved with the follow-up reason Auto. Only High priority cases should get it.',
    criterion: 'Only High priority cases get the follow-up reason Auto.',
    one_line: 'Cases that are not urgent were marked for follow-up. Now only High priority cases are.',
    plain: 'Cases that are not urgent are being marked for an automatic follow-up. Only urgent cases should be marked.',
    technical: `${SERVICE}.applyFollowUp sets ${FIELD} to Auto for every case. The condition must be limited to Priority High.`,
    example: { title: 'Low priority case', given: 'a Low priority case', then: 'the follow-up reason stays empty' },
    component: `ApexClass:${SERVICE}`, why: 'holds the follow-up rule', observed: 'Low priority cases get the reason Auto.', expected: 'Only High priority cases get it.',
    assumption: `The reason is set by ${SERVICE} and by nothing else.`, before: `Today a Low priority case in ${DEMO_ORGS.build} is saved with the follow-up reason Auto.`,
    approach: `Limit the condition inside ${SERVICE}.applyFollowUp to High priority and extend the existing test class.`,
    test: 'A Low priority case keeps an empty reason; a High priority case gets Auto',
    components: [
      { ref: `ApexClass:${SERVICE}`, file: `classes/${SERVICE}.cls`, what: 'limit the rule to High priority', edit: fixService },
      { ref: `ApexClass:${SERVICE_TEST}`, file: `classes/${SERVICE_TEST}.cls`, what: 'add a Low priority test', edit: extendServiceTest },
    ],
  },
  [DEMO_TICKETS.held]: {
    type: 'feature', title: 'DEMO: The owner note of a case shows its follow-up reason', field: NOTE_FIELD,
    description: 'DEMO ticket. When a case gets a follow-up reason, the owner of the case should see that reason in the owner note.',
    criterion: 'The owner note of a case holds its follow-up reason after a save.',
    one_line: 'The owner of a case now sees the follow-up reason in the owner note.',
    plain: 'When a case is marked for follow-up, its owner should see the reason in the owner note without opening another field.',
    technical: `The record-triggered flow ${FLOW} copies ${FIELD} into ${NOTE_FIELD} after a save. Its description and its update element are brought in line with that.`,
    example: { title: 'High priority case', given: 'a High priority case with the reason Auto', then: 'the owner note says Auto' },
    component: `Flow:${FLOW}`, why: 'writes the owner note after a save', observed: 'The owner note does not say why a case needs a follow-up.', expected: 'The owner note holds the follow-up reason.',
    assumption: `The owner note is written by the flow ${FLOW} and by nothing else.`, before: `Today the flow ${FLOW} is active in ${DEMO_ORGS.build} as version 2.`,
    approach: `Change the flow ${FLOW} so that its update of the owner note is described and named for what it does.`,
    test: 'A saved High priority case has the reason in its owner note',
    components: [{ ref: `Flow:${FLOW}`, file: `flows/${FLOW}.flow-meta.xml`, what: 'describe the update of the owner note', edit: rewordFlow }],
    set_aside: { boundary: 'The flow copies the reason as it is. There is no limit, date or empty value whose edge this change could move.' },
  },
  [DEMO_TICKETS.approval]: {
    type: 'feature', title: 'DEMO: Cases with the reason Customer Request also tell the owner', field: NOTE_FIELD,
    description: 'DEMO ticket. The owner note should also be written when the follow-up reason is Customer Request.',
    criterion: 'A case with the follow-up reason Customer Request has that reason in its owner note after a save.',
    one_line: 'The owner note is also written for the reason Customer Request.',
    plain: 'A case that a customer asked to follow up should show that reason to its owner, in the same place as the automatic reason.',
    technical: `The decision Is_Follow_Up_Set of the flow ${FLOW} lets every reason through; the plan confirms that Customer Request takes the same path.`,
    example: { title: 'Customer request', given: 'a case with the reason Customer Request', then: 'the owner note says Customer Request' },
    component: `Flow:${FLOW}`, why: 'writes the owner note after a save', observed: 'It is not written down that Customer Request reaches the owner note.', expected: 'Customer Request reaches the owner note like Auto does.',
    assumption: `Every follow-up reason takes the same path through ${FLOW}.`, before: `Today the flow ${FLOW} writes the owner note for a case whose reason is set.`,
    approach: `Keep the decision of ${FLOW} as it is and name the Customer Request path in its description, with a test for that value.`,
    test: 'A saved case with the reason Customer Request has it in its owner note',
    components: [{ ref: `Flow:${FLOW}`, file: `flows/${FLOW}.flow-meta.xml`, what: 'name the Customer Request path', edit: rewordFlow }],
  },
  [DEMO_TICKETS.login]: {
    type: 'bug', title: 'DEMO: A closed case keeps its follow-up reason', field: FIELD,
    description: 'DEMO ticket. A case that is closed still shows a follow-up reason. The reason should be cleared when the case is closed.',
    criterion: 'A closed case has an empty follow-up reason.',
    one_line: 'A closed case still asks for a follow-up.',
    plain: 'A case that is finished still shows a follow-up reason, so it turns up in lists of work that is still open.',
    technical: `Nothing clears ${FIELD} when IsClosed becomes true. ${SERVICE} is the place where the reason is managed.`,
    example: { title: 'Closed case', given: 'a closed case with the reason Auto', then: 'the follow-up reason is empty' },
    component: `ApexClass:${SERVICE}`, why: 'holds the follow-up rule', observed: 'A closed case keeps its follow-up reason.', expected: 'A closed case has an empty reason.',
    assumption: `The reason is managed by ${SERVICE} and by nothing else.`, before: `Today a closed case in ${DEMO_ORGS.build} keeps its follow-up reason.`,
    approach: '', test: '', components: [],
  },
};

/**
 * Make the demo project in a folder that does not exist yet or is empty.
 * @param {string} folder where the demo goes
 * @returns {{workspace: string, project: string, demo: true, tickets: object[], orgs: object[], open: string, note: string}}
 */
export function createDemo(folder) {
  if (!String(folder || '').trim()) fail('Name the folder for the demo: orgtomo demo <folder>', 'NO_FOLDER');
  const root = path.resolve(String(folder));
  requireWorkspaceFolder(root);
  if (exists(root) && isDemo(root)) return { ...describeDemo(root), already: true, note: 'This folder is a demo already. Nothing was changed.' };
  if (exists(root) && fs.readdirSync(root).length) fail(`${root} is not empty. The demo is made in a folder of its own, so that it can never be mixed with real work. Name a new folder.`, 'NOT_EMPTY');
  // ... and never inside the folder of another project
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    if (exists(path.join(dir, 'orgtomo.config'))) fail(`${root} is inside the Orgtomo workspace ${dir}. Make the demo in a folder outside of every project, for example next to it. Give the whole path of the new folder.`, 'INSIDE_WORKSPACE');
    if (path.dirname(dir) === dir) break;
  }
  fs.mkdirSync(root, { recursive: true });
  const made = setup(root, { answers: answers() });
  if (made.errors.length) fail(`The demo could not be made: ${made.errors.join('; ')}`, 'DEMO_FAILED');
  // The marker comes first: the simulation answers nothing for a folder that does not carry it.
  writeLayout(root, { ...layoutInfo(root), demo: { marker: DEMO_MARKER, created_at: nowIso(), simulator: 'engine/demo/sim-sf.mjs', note: 'This workspace is a demo. Its orgs are simulated. Nothing in it is evidence about a real org.' } });
  writeText(path.join(root, 'DEMO.md'), '# DEMO\n\nThis folder is an Orgtomo demo project. Its two orgs are simulated by a small program that ships with Orgtomo.\nNo Salesforce org, no login and no network is used. Nothing in this folder is evidence about a real org.\n\nOpen it: run `orgtomo ui` in this folder.\n');
  writeJson(simFile(root), simState(root, projectOf(root).projectId));
  for (const name of Object.values(DEMO_ORGS)) copyTree(DEMO_ORG, path.join(root, '.orgtomo', 'demo', 'orgs', name));
  copyTree(DEMO_ORG, path.join(root, 'source', DEMO_ORGS.build, 'force-app', 'main', 'default'));

  withTool(root, () => {
    const cfg = loadConfig(root);
    B.buildBrain(root, cfg, DEMO_ORGS.build);
    // 1. a bug that went the whole way: reproduced, fixed, tested, deployed by a (simulated) person, checked, closed
    const a = ticketRun(root, DEMO_TICKETS.done, SPECS[DEMO_TICKETS.done]);
    a.open(); a.understand(); a.repro(); a.plan(); a.build(); a.test(); a.review(); a.pack(); a.deployed(); a.parity(); a.retest(); a.close();
    // 2. a change to a flow: the pack arrived in the test org and the new version was not activated, so the release waits
    const b = ticketRun(root, DEMO_TICKETS.held, SPECS[DEMO_TICKETS.held]);
    b.open(); b.understand(); b.repro(); b.plan(); b.build(); b.test(); b.review(); b.pack(); b.deployed({ activate: false }); b.parity();
    // 3. a plan that waits for a person
    const c = ticketRun(root, DEMO_TICKETS.approval, SPECS[DEMO_TICKETS.approval]);
    c.open(); c.understand(); c.repro(); c.plan({ approveIt: false });
    // 4. a ticket that stopped because the login of the build org ran out: two calls fail, and the engine blocks the ticket itself
    const e = ticketRun(root, DEMO_TICKETS.login, SPECS[DEMO_TICKETS.login]);
    e.open(); e.understand();
    sim(root, (s) => { s.expired_logins = ['orgtomo-demo-dev']; });
    for (let i = 0; i < 2; i++) {
      try { O.query(root, loadConfig(root), { org: DEMO_ORGS.build, soql: `SELECT Id, ${FIELD} FROM Case LIMIT 5`, key: DEMO_TICKETS.login, actor: 'reproducer' }); } catch (err) {
        if (!(err instanceof OrgtomoError)) throw err;
        T.noteToolFailure(root, loadConfig(root), DEMO_TICKETS.login, 'org query', err);
      }
    }
    sim(root, (s) => { s.expired_logins = []; });
    // what each org itself says, kept as a snapshot: the build org runs version 3 of the flow, the test org still version 2
    for (const name of Object.values(DEMO_ORGS)) refreshSnapshot(root, loadConfig(root), name);
    B.buildBrain(root, loadConfig(root), DEMO_ORGS.build);
  });
  const bad = demoProblems(root);
  if (bad.length) fail(`The demo could not be made: ${bad.join(' ')}`, 'DEMO_FAILED');
  return { ...describeDemo(root), note: 'The demo is ready. Its orgs are simulated; nothing in it is evidence about a real org.' };
}

/** What a demo project holds, for the command and for the panel. */
export function describeDemo(root) {
  const cfg = loadConfig(root);
  return {
    workspace: root, project: projectOf(root).projectId, demo: true, marker: DEMO_MARKER,
    tickets: T.listTickets(root).map(T.summary).map(({ key, title, status, stage, waiting_for, block_kind }) => ({ key, title, status, stage, waiting_for, block_kind })),
    orgs: Object.entries(cfg.orgs.orgs || {}).map(([name, o]) => ({ org: name, role: o.role, host: o.host, simulated: true })),
    open: `cd "${root}" && orgtomo ui`,
  };
}
