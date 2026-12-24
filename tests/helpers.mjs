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
import { assertClaim } from '../engine/lib/claims.js';
import { observeRecord } from '../engine/lib/org.js';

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
export const SELF_REVIEW = { elsewhere: 'Searched the Brain for other writers of Escalation_Reason__c: none besides CaseService.', intent: 'No setting or comment says Medium cases are meant to be escalated.', withdrawn: [] };
export const cleanup = (ws) => { closeStore(ws.root); fs.rmSync(ws.root, { recursive: true, force: true }); };
