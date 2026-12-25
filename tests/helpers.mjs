// Shared test helpers: a throwaway workspace wired to the stand-in Salesforce CLI.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup } from '../engine/lib/setup.js';
import { loadConfig } from '../engine/lib/config.js';
import { layout } from '../engine/lib/paths.js';
import { stringify } from '../engine/lib/yaml.js';
import { closeStore } from '../engine/lib/store.js';
import { assertClaim, listClaims } from '../engine/lib/claims.js';
import { observeRecord, apexTest } from '../engine/lib/org.js';
import { deriveMatrix } from '../engine/lib/qamatrix.js';

/** What a plan says about the platform when it changes automation (since 0.4), and the bulk test that goes with it. */
export const PLAN_PLATFORM = { access: 'The class is declared with sharing; its query and update respect the permissions of the user.', bulk: 'The method takes the whole list of the save and updates it once.', errors: 'A failed update throws, and the save fails with the message of the error.' };
export const BULK_TEST = { id: 'T9', covers: [], kind: 'bulk', description: '200 cases of mixed priority in one save: only the High ones get the reason' };
export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_ORG = path.join(HERE, 'fixtures', 'org');

export function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) copyDir(path.join(from, e.name), path.join(to, e.name));
    else fs.copyFileSync(path.join(from, e.name), path.join(to, e.name));
  }
}

/**
 * Create a workspace with three orgs (dev = build, uat = test, prod = production),
 * each backed by a folder that the stand-in CLI treats as the org.
 */
export function makeWorkspace({ overrides = {}, production = 'masked-read', company = 'Test Co', home = null, orgIds = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-test-'));
  const orgs = {};
  for (const name of ['dev', 'uat', 'prod']) { orgs[`t-${name}`] = path.join(root, '_orgs', name); copyDir(FIXTURE_ORG, orgs[`t-${name}`]); }
  const stateFile = path.join(root, '_orgs', 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ orgs, production: ['t-prod'], queries: {}, failing_tests: [], ...(orgIds ? { org_ids: orgIds } : {}) }));
  process.env.ORGTOMO_SF_BIN = path.join(HERE, 'fixtures', 'fake-sf.mjs');
  process.env.FAKE_SF_STATE = stateFile;
  process.env.ORGTOMO_WORKSPACE = root;
  // Tests must not read the developer's own Claude Code or Salesforce CLI state.
  process.env.ORGTOMO_CLAUDE_HOME = path.join(root, '_home', '.claude');
  process.env.ORGTOMO_SF_HOME = path.join(root, '_home', '.sf');
  // Each test workspace has its own machine-level folder, so the project registry of the developer is never touched.
  process.env.ORGTOMO_HOME = home || path.join(root, '_home', '.orgtomo');
  delete process.env.ORGTOMO_NOW;
  const cfgDir = path.join(root, 'orgtomo.config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'orgs.yaml'), stringify({
    company,
    orgs: {
      dev: { alias: 't-dev', role: 'build', host: 'testco--dev.sandbox.my.salesforce.com', data_write: true },
      uat: { alias: 't-uat', role: 'test', host: 'testco--uat.sandbox.my.salesforce.com', data_write: true },
      prod: { alias: 't-prod', role: 'production', host: 'testco.my.salesforce.com' },
    },
  }));
  // Production is not connected by default. The suites that came with 0.3 test the read service, so they open it;
  // pass production: null to get the default.
  const all = { ...overrides, ...(production ? { safety: { ...(overrides.safety || {}), production: { access: production, ...(overrides.safety?.production || {}) } } } : {}) };
  for (const [file, value] of Object.entries(all)) fs.writeFileSync(path.join(cfgDir, `${file}.yaml`), stringify(value));
  setup(root);
  for (const name of ['dev', 'uat']) copyDir(FIXTURE_ORG, path.join(root, 'source', name, 'force-app', 'main', 'default'));
  fs.writeFileSync(path.join(root, 'source', 'dev', 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }));
  return { root, cfg: loadConfig(root), L: layout(root), stateFile, orgDirs: orgs, home: process.env.ORGTOMO_HOME };
}

/** Point the process at one of several test workspaces (each has its own stand-in orgs). */
export const use = (ws) => { process.env.FAKE_SF_STATE = ws.stateFile; process.env.ORGTOMO_WORKSPACE = ws.root; process.env.ORGTOMO_HOME = ws.home; return ws; };
export const fakeState = (ws, patch) => fs.writeFileSync(ws.stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(ws.stateFile, 'utf8')), ...patch }));
/** Write a stage output exactly as given. */
export const writeRaw = (ws, key, name, contract, md) => writeOut(ws, key, name, contract, md, { raw: true });
export const writeOut = (ws, key, name, contract, md, { raw = false } = {}) => {
  // Since 0.4 a plan that changes automation says how the platform rules are met and plans a bulk test. The fixtures of
  // the older suites get that default here; a test about that gate itself writes its plan with writeRaw.
  if (!raw && name === '03-plan' && Array.isArray(contract.components) && Array.isArray(contract.tests)) contract = { ...contract, platform: contract.platform || PLAN_PLATFORM, tests: contract.tests.some((t) => t.kind === 'bulk') ? contract.tests : [...contract.tests, BULK_TEST] };
  const dir = ws.L.ticketDir(key);
  // ... and a passing QA report names every test of the plan. The older fixtures report one result; the planned
  // tests they do not name are reported here with the same proof (a test about that rule uses writeRaw).
  if (!raw && /^05-qa/.test(name) && contract.verdict === 'pass' && Array.isArray(contract.results) && contract.results.length) {
    const plan = fs.existsSync(path.join(dir, '03-plan.json')) ? JSON.parse(fs.readFileSync(path.join(dir, '03-plan.json'), 'utf8')) : null;
    const have = new Set(contract.results.map((r) => r.test));
    contract = { ...contract, results: [...contract.results, ...(plan?.tests || []).filter((t) => !have.has(t.id)).map((t) => ({ test: t.id, covers: [], outcome: 'pass', proof: contract.results[0].proof }))] };
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(contract, null, 2));
  fs.writeFileSync(path.join(dir, `${name}.md`), md || `# ${name}\n\nThis file explains the result of the stage for a human reader in enough words to be useful.\n`);
};
/** A valid intake block: the ticket checked against the system, proven by one evidence item. */
export const intakeOf = (ev, extra = {}) => ({
  restated: { observed: 'Medium priority cases get the reason Auto.', expected: 'Only High priority cases get it.', change_target: 'ApexClass:CaseService' },
  identifiers: [{ name: 'CaseService', kind: 'ApexClass', orgs: { dev: 'exists' }, proof: [ev] }],
  key_assumption: { text: 'The reason is set by CaseService and by nothing else.', held: true, proof: [ev] },
  ...extra,
});
/**
 * The engine's own check that a test run passed, for one acceptance criterion (since 0.4 a passing QA verdict needs one per criterion).
 * @returns {string} the claim id, to be named under "checks" of the QA result
 */
export function claimTestPassed(ws, key, ac, evidenceId, { org = 'dev', subject = 'CaseServiceTest.appliesEscalationInBulk', actor = 'tester' } = {}) {
  const c = assertClaim(ws.root, key, { acceptance: ac, subject, field: 'outcome', operator: 'equals', expected: 'pass', receipt: evidenceId, org }, { actor });
  if (c.outcome !== 'PASS') throw new Error(`claim ${c.id} is ${c.outcome}: ${c.reasons.join('; ')}`);
  return c.id;
}
/**
 * Cover every row of the engine's test matrix of a ticket with its own check, the way a Tester has to since 0.4:
 * one test method per case, run in the org, and one claim per row. A row about a refused user is observed as that user.
 * @returns {{checks: string[], matrix: {row: string, check: string}[], run: string}} for "checks" of a result and "matrix" of the QA contract
 */
export function coverMatrix(ws, key, { org = 'dev', actor = 'tester', setAside = {} } = {}) {
  const m = deriveMatrix(ws.root, ws.cfg, key);
  const method = (r) => `${r.kind}${r.acceptance ? `_${r.acceptance}` : ''}_${r.id}`;
  const state = JSON.parse(fs.readFileSync(ws.stateFile, 'utf8'));
  fakeState(ws, { test_methods: { ...(state.test_methods || {}), CaseMatrixTest: m.rows.map(method) } });
  const run = apexTest(ws.root, ws.cfg, { org, classes: ['CaseMatrixTest'], key, actor });
  const checks = [];
  const matrix = [];
  for (const r of m.rows) {
    if (setAside[r.kind]) { matrix.push({ row: r.id, status: 'not-applicable', reason: setAside[r.kind] }); continue; }
    let c;
    if (r.kind === 'denied') {
      // refused for the user it is about: the record cannot be read as that user
      const id = '500000000000099AAA';
      const seen = observeRecord(ws.root, ws.cfg, { org, object: 'Case', id, fields: ['Subject'], key, actor, persona: r.persona });
      c = assertClaim(ws.root, key, { acceptance: r.acceptance, subject: id, field: '@readable', operator: 'equals', expected: seen.readable, receipt: seen.evidence, org, persona: r.persona }, { actor });
    } else if (r.kind === 'repeat') {
      // saved a second time: the saved record is read back from the org, which is also the look at a real save that a trigger or a flow needs
      const id = '500000000000077AAA';
      fakeState(ws, { queries: { ...JSON.parse(fs.readFileSync(ws.stateFile, 'utf8')).queries, [`FROM Case WHERE Id = '${id}'`]: [{ attributes: { type: 'Case' }, Id: id, Escalation_Reason__c: 'Auto' }] } });
      const seen = observeRecord(ws.root, ws.cfg, { org, object: 'Case', id, fields: ['Escalation_Reason__c'], key, actor });
      c = assertClaim(ws.root, key, { acceptance: r.acceptance, subject: id, field: 'Escalation_Reason__c', operator: 'equals', expected: 'Auto', receipt: seen.evidence, org }, { actor });
    } else c = assertClaim(ws.root, key, { ...(r.acceptance ? { acceptance: r.acceptance } : {}), subject: `CaseMatrixTest.${method(r)}`, field: 'outcome', operator: 'equals', expected: 'pass', receipt: run.evidence, org, critical: Boolean(r.acceptance) }, { actor });
    if (c.outcome !== 'PASS') throw new Error(`matrix row ${r.id} (${r.kind}): claim ${c.id} is ${c.outcome}: ${c.reasons.join('; ')}`);
    checks.push(c.id); matrix.push({ row: r.id, check: c.id });
  }
  return { checks, matrix, run: run.evidence };
}

/**
 * Reproduce a failure the way the engine accepts it since 0.4: the saved record is read twice, the expected value is
 * asserted, and the engine's check says FAIL both times. Returns the claim ids for "checks" of the repro contract.
 */
export function claimReproFailure(ws, key, { ac = 'AC1', org = 'dev', field = 'Escalation_Reason__c', holds = 'Auto', expected = null, actor = 'reproducer', persona = null } = {}) {
  const id = '500000000000042AAA';
  fakeState(ws, { queries: { ...JSON.parse(fs.readFileSync(ws.stateFile, 'utf8')).queries, [`FROM Case WHERE Id = '${id}'`]: [{ attributes: { type: 'Case' }, Id: id, [field]: holds }] } });
  const ids = [];
  const proof = [];
  for (let i = 0; i < 2; i++) {
    const seen = observeRecord(ws.root, ws.cfg, { org, object: 'Case', id, fields: [field], key, actor, persona });
    const c = assertClaim(ws.root, key, { acceptance: ac, subject: id, field, operator: 'equals', expected, receipt: seen.evidence, org, ...(persona ? { persona } : {}) }, { actor });
    if (c.outcome !== 'FAIL') throw new Error(`claim ${c.id} is ${c.outcome}: ${c.reasons.join('; ')}`);
    ids.push(c.id); proof.push(seen.evidence);
  }
  return { checks: ids, proof, record: id };
}
/**
 * What the reproduction showed failing is read again on the current build and asserted the same way: now it passes.
 * @returns {string[]} the claim ids (empty when the ticket has no reproduction checks)
 */
export function recheckRepro(ws, key, { org = 'dev', actor = 'tester', holds = null } = {}) {
  const repro = JSON.parse(fs.existsSync(path.join(ws.L.ticketDir(key), '02-repro.json')) ? fs.readFileSync(path.join(ws.L.ticketDir(key), '02-repro.json'), 'utf8') : '{}');
  // only what was seen in a record is read again here; a test about another kind of observation (a query, a job) makes its own second check
  const red = listClaims(ws.root, key).filter((c) => (repro.checks || []).includes(c.id) && c.outcome === 'FAIL' && c.scope.kind === 'record-read');
  const done = new Set();
  const out = [];
  for (const r of red) {
    const k = `${r.subject} ${r.field}`;
    if (done.has(k)) continue;
    done.add(k);
    fakeState(ws, { queries: { ...JSON.parse(fs.readFileSync(ws.stateFile, 'utf8')).queries, [`FROM Case WHERE Id = '${r.subject}'`]: [{ attributes: { type: 'Case' }, Id: r.subject, [r.field]: holds }] } });
    const seen = observeRecord(ws.root, ws.cfg, { org, object: 'Case', id: r.subject, fields: [r.field], key, actor, persona: r.scope.want?.persona || null });
    const c = assertClaim(ws.root, key, { acceptance: r.acceptance, subject: r.subject, field: r.field, operator: r.operator, expected: r.expected, receipt: seen.evidence, org, ...(r.scope.want?.persona ? { persona: r.scope.want.persona } : {}) }, { actor });
    if (c.outcome !== 'PASS') throw new Error(`recheck of ${r.id}: claim ${c.id} is ${c.outcome}: ${c.reasons.join('; ')}`);
    out.push(c.id);
  }
  return out;
}
export const SELF_REVIEW = { elsewhere: 'Searched the Brain for other writers of Escalation_Reason__c: none besides CaseService.', intent: 'No setting or comment says Medium cases are meant to be escalated.', withdrawn: [] };
export const cleanup = (ws) => { closeStore(ws.root); fs.rmSync(ws.root, { recursive: true, force: true }); };
