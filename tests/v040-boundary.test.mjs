// 0.4 boundaries: projects never meet, every operation on an org is checked
// against the org itself, logins and production are kept apart, and only one
// writer works on an org at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeWorkspace, cleanup, use, fakeState, copyDir, writeOut, coverMatrix, HERE } from './helpers.mjs';
import { runStoryTicket } from './fixtures/story-ticket.mjs';
import { readSfJournal } from './fixtures/sim.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import * as B from '../engine/lib/brain.js';
import * as G from '../engine/lib/graph/query.js';
import { buildPack } from '../engine/lib/deploypack.js';
import { listEvidence, readEvidencePayload } from '../engine/lib/evidence.js';
import { loadConfig, validateConfig, orgByAlias, setConfigValue } from '../engine/lib/config.js';
import { sync, templateVars } from '../engine/lib/sync.js';
import { HOST_IDS } from '../engine/lib/hosts/index.js';
import { projectOf, registerProject, resolveProject, listProjects, adoptProject, assertScope, assertInside, inside } from '../engine/lib/scope.js';
import { currentBinding, listBindings, scopeReceipts, epochCurrent, preflight } from '../engine/lib/binding.js';
import { acquire, release, isCurrent, assertCurrent, acquireOrgWriter, releaseOrgWriter, startJob, setJob, getJob, listJobs, reconcileJobs, lockService } from '../engine/lib/leases.js';
import { childEnv, sfRunner } from '../engine/lib/sfcli.js';
import { doctor } from '../engine/lib/doctor.js';
import { closeStore } from '../engine/lib/store.js';
import { stringify } from '../engine/lib/yaml.js';

const sharedHome = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-home-')), '.orgtomo');
const calls = (ws, org) => readSfJournal(ws.stateFile).filter((e) => !org || e.scope.org === org).map((e) => e.op);
const mutating = (ws, org) => calls(ws, org).filter((op) => /^(apex run|project deploy|org open)/.test(op));
const at = (iso, fn) => { process.env.ORGTOMO_NOW = iso; try { return fn(); } finally { delete process.env.ORGTOMO_NOW; } };
const code = (c) => (e) => e.code === c;

// ------------------------------------------------------------------ projects

test('projects: two clients whose project name, ticket key, org alias and component names are all alike share nothing', () => {
  const home = sharedHome();
  const a = makeWorkspace({ company: 'Service', home });
  const b = makeWorkspace({ company: 'Service', home });
  try {
    // the same names everywhere; only the content differs
    use(a);
    B.buildBrain(a.root, a.cfg, 'dev');
    T.openTicket(a.root, a.cfg, { key: 'S-1' });
    T.importTicket(a.root, a.cfg, 'S-1', { title: 'Client A: reason is wrong for medium cases', type: 'bug', description: 'A', acceptance_criteria: [{ id: 'AC1', text: 'Only High gets Auto.' }], source: { tool: 'test', fetched_at: '2026-11-19T10:00:00Z' } });
    const ea = O.query(a.root, a.cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'S-1', actor: 'analyst' });
    use(b);
    const cls = path.join(b.root, 'source/dev/force-app/main/default/classes/CaseService.cls');
    fs.writeFileSync(cls, fs.readFileSync(cls, 'utf8').replace('Escalation_Reason__c', 'Escalation_Reason__c /* client B */'));
    fs.appendFileSync(cls, '\n// client B keeps an extra note here\n');
    B.buildBrain(b.root, b.cfg, 'dev');
    T.openTicket(b.root, b.cfg, { key: 'S-1' });
    T.importTicket(b.root, b.cfg, 'S-1', { title: 'Client B: add a badge', type: 'feature', description: 'B', acceptance_criteria: [{ id: 'AC1', text: 'A badge shows.' }], source: { tool: 'test', fetched_at: '2026-11-19T10:00:00Z' } });

    const pa = projectOf(a.root);
    const pb = projectOf(b.root);
    assert.match(pa.projectId, /^prj_[0-9a-f]{16}$/);
    assert.notEqual(pa.projectId, pb.projectId);
    assert.deepEqual(listProjects().map((p) => p.label), ['Service', 'Service']);
    // a name finds nothing when two projects carry it; the id or the folder does
    assert.throws(() => resolveProject('Service'), code('AMBIGUOUS_PROJECT'));
    assert.equal(resolveProject(pa.projectId).root, pa.root);
    assert.equal(resolveProject(path.join(b.root, 'vault', 'tickets')).projectId, pb.projectId);
    // histories and graphs are separate
    assert.equal(T.loadTicket(a.root, 'S-1').type, 'bug');
    assert.equal(T.loadTicket(b.root, 'S-1').type, 'feature');
    assert.equal(listEvidence(a.root, 'S-1').length, 1);
    assert.equal(listEvidence(b.root, 'S-1').length, 0);
    assert.equal(ea.evidence, 'E001');
    assert.notEqual(B.brainFact(a.root, a.cfg, 'dev', 'ApexClass:CaseService').sha256, B.brainFact(b.root, b.cfg, 'dev', 'ApexClass:CaseService').sha256, 'the same class name is two different components');
    assert.equal(G.card(a.root, 'dev', 'ApexClass:CaseService').ref, G.card(b.root, 'dev', 'ApexClass:CaseService').ref, 'each project answers from its own graph');
    assert.equal(currentBinding(b.root, 'dev'), null, 'the org check of project A is not a check of project B');
    assert.equal(currentBinding(a.root, 'dev').org_name, 'dev');
  } finally { cleanup(a); cleanup(b); fs.rmSync(path.dirname(home), { recursive: true, force: true }); }
});

test('projects: a mixed project reference, a path outside the root and an ambiguous alias return no data', () => {
  const home = sharedHome();
  const a = makeWorkspace({ company: 'North', home });
  const b = makeWorkspace({ company: 'South', home });
  try {
    const pb = projectOf(b.root);
    // a request running in A that names B
    assert.throws(() => assertScope(a.root, { project: pb.projectId }), code('MIXED_SCOPE'));
    assert.throws(() => assertScope(a.root, { project: 'South' }), code('MIXED_SCOPE'));
    assert.throws(() => assertScope(a.root, { path: path.join(b.root, 'vault', 'tickets') }), code('MIXED_SCOPE'));
    assert.equal(assertScope(a.root, { project: projectOf(a.root).projectId, path: 'vault/tickets' }).projectId, projectOf(a.root).projectId);
    // a link inside A that points into B does not make B part of A
    fs.symlinkSync(path.join(b.root, 'vault'), path.join(a.root, 'vault', 'other-client'));
    assert.equal(inside(a.root, 'vault/other-client/tickets'), false);
    assert.throws(() => assertInside(a.root, 'vault/other-client/tickets/S-1/00-ticket.json', 'ticket file'), code('OUTSIDE_ROOT'));
    assert.throws(() => assertInside(a.root, '../../etc/hosts'), code('OUTSIDE_ROOT'));
    assert.equal(inside(a.root, 'vault/tickets/NEW-1/not-there-yet.json'), true);
    assert.throws(() => resolveProject('Nobody'), code('NO_PROJECT'));
    assert.throws(() => resolveProject(os.tmpdir()), code('NO_PROJECT'));
    // one alias for two orgs
    const cfg = loadConfig(a.root);
    cfg.orgs.orgs.uat.alias = 't-dev';
    assert.ok(validateConfig(cfg).errors.some((e) => /the alias "t-dev" is used by dev and uat/.test(e)));
    assert.throws(() => orgByAlias(cfg, 't-dev'), code('AMBIGUOUS_ALIAS'));
    const cfg2 = loadConfig(a.root);
    cfg2.orgs.orgs.uat.alias = 'dev';
    assert.ok(validateConfig(cfg2).errors.some((e) => /is also the name of another org/.test(e)));
    assert.equal(orgByAlias(loadConfig(a.root), 't-uat').name, 'uat');
  } finally { cleanup(a); cleanup(b); fs.rmSync(path.dirname(home), { recursive: true, force: true }); }
});

test('projects: a copied workspace is refused until it gets its own identity', () => {
  const a = makeWorkspace({ company: 'Original' });
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-test-'));
  try {
    T.openTicket(a.root, a.cfg, { key: 'S-1' });
    closeStore(a.root);
    copyDir(a.root, copy);
    const before = projectOf(a.root).projectId;
    assert.equal(projectOf(copy).projectId, before, 'a copy carries the same id');
    assert.throws(() => registerProject(copy), code('PROJECT_COPIED'));
    const adopted = adoptProject(copy);
    assert.notEqual(adopted.projectId, before);
    assert.equal(adopted.was, before);
    assert.equal(projectOf(a.root).projectId, before, 'the original keeps its identity');
    assert.equal(listProjects().length, 2);
  } finally { cleanup(a); closeStore(copy); fs.rmSync(copy, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ preflight

test('preflight: a write to the build sandbox asks the org first and carries a fresh scope receipt', () => {
  const ws = makeWorkspace({ orgIds: { 't-dev': '00D000000000101AAA', 't-uat': '00D000000000202AAA' } });
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'BND-1' });
    O.canary(root, cfg, 'dev');
    fs.writeFileSync(path.join(ws.L.ticketDir('BND-1'), 'work', 'a.apex'), "insert new Case(Subject = 'Orgtomo boundary case');\n");
    const before = calls(ws, 't-dev').length;
    const run = O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/BND-1/work/a.apex', key: 'BND-1', actor: 'reproducer' });
    assert.deepEqual(calls(ws, 't-dev').slice(before), ['data query', 'org display', 'apex run'], 'the org and the user are asked on the same connection, then the write runs');
    const ev = readEvidencePayload(root, 'BND-1', run.evidence);
    assert.equal(ev.scope.org_id, '00D000000000101AAA');
    assert.equal(ev.scope.principal, 't-dev@example.test');
    assert.equal(ev.scope.environment, 'build');
    assert.equal(ev.scope.auth_epoch, 1);
    const sr = scopeReceipts(root, { org: 'dev' }).find((r) => r.id === ev.scope.scope_receipt);
    assert.equal(sr.verb, 'apex-run');
    assert.equal(sr.live, true);
    assert.equal(sr.ok, true);
    assert.equal(sr.ticket, 'BND-1');
    // a read inside the window uses the last answer; the next write asks again
    const n = calls(ws, 't-dev').length;
    O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1' });
    assert.deepEqual(calls(ws, 't-dev').slice(n), ['data query']);
    O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/BND-1/work/a.apex', key: 'BND-1', actor: 'reproducer' });
    assert.deepEqual(calls(ws, 't-dev').slice(n + 1), ['data query', 'org display', 'apex run']);
    assert.equal(scopeReceipts(root, { org: 'dev' }).filter((r) => r.verb === 'apex-run' && r.ok).length, 2, 'one fresh receipt per write');
  } finally { cleanup(ws); }
});

test('preflight: a cached answer never authorises a write: an org that stops answering gets nothing', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'BND-2' });
    O.canary(root, cfg, 'dev');
    O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1' });
    assert.ok(O.orgVerifiedFresh(root, cfg, 'dev'), 'the answer is recent');
    fs.writeFileSync(path.join(ws.L.ticketDir('BND-2'), 'work', 'a.apex'), "insert new Case(Subject = 'x');\n");
    fakeState(ws, { unreachable: ['t-dev'] });
    const n = mutating(ws, 't-dev').length;
    assert.throws(() => O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/BND-2/work/a.apex', key: 'BND-2', actor: 'reproducer' }), code('ORG_UNREACHABLE'));
    assert.throws(() => O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'BND-2' }), code('ORG_UNREACHABLE'));
    assert.throws(() => O.browserLoginUrl(root, cfg, 'dev'), code('ORG_UNREACHABLE'));
    assert.equal(mutating(ws, 't-dev').length, n, 'nothing ran in the org');
    const denied = scopeReceipts(root, { org: 'dev' }).filter((r) => !r.ok);
    assert.deepEqual(denied.map((r) => `${r.verb}:${r.code}`), ['apex-run:ORG_UNREACHABLE', 'test-run:ORG_UNREACHABLE', 'browser:ORG_UNREACHABLE']);
    // the user cannot be found out: also nothing
    fakeState(ws, { unreachable: [], faults: [{ op: 'org display', org: 't-dev', times: 5, message: 'No authorization information found' }] });
    assert.throws(() => O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/BND-2/work/a.apex', key: 'BND-2', actor: 'reproducer' }), /which user "t-dev" is logged in as/);
    assert.equal(mutating(ws, 't-dev').length, n);
  } finally { cleanup(ws); }
});

test('preflight: a refreshed sandbox or another user under the same alias suspends the org until a human confirms', () => {
  const ws = makeWorkspace({ orgIds: { 't-dev': '00D000000000101AAA' } });
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'BND-3' });
    O.canary(root, cfg, 'dev');
    fs.writeFileSync(path.join(ws.L.ticketDir('BND-3'), 'work', 'a.apex'), "insert new Case(Subject = 'x');\n");
    const first = O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/BND-3/work/a.apex', key: 'BND-3', actor: 'reproducer' });
    const epoch = readEvidencePayload(root, 'BND-3', first.evidence).scope.auth_epoch;
    assert.equal(epochCurrent(root, 'dev', epoch), true);
    // the sandbox is refreshed: the alias now answers with another org id
    fakeState(ws, { org_ids: { 't-dev': '00D000000000999AAA' } });
    const n = mutating(ws, 't-dev').length;
    assert.throws(() => O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/BND-3/work/a.apex', key: 'BND-3', actor: 'reproducer' }), (e) => e.code === 'ORG_CHANGED' && /different org than before/.test(e.message));
    assert.equal(currentBinding(root, 'dev').status, 'suspended');
    assert.equal(epochCurrent(root, 'dev', epoch), false, 'work that started before the change cannot commit any more');
    // suspended means suspended: no read, no browser session, no test, even if the old org comes back
    fakeState(ws, { org_ids: { 't-dev': '00D000000000101AAA' } });
    assert.throws(() => O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1' }), code('ORG_CHANGED'));
    assert.throws(() => O.browserLoginUrl(root, cfg, 'dev'), code('ORG_CHANGED'));
    assert.throws(() => O.deploy(root, cfg, { key: 'BND-3', paths: ['source/dev/force-app/main/default/classes/CaseService.cls'], actor: 'builder', ticket: { stage: 'build' } }), code('ORG_CHANGED'));
    assert.equal(mutating(ws, 't-dev').length, n);
    assert.equal(O.orgVerified(root, 'dev').org_id, '00D000000000101AAA', 'the old answer stays visible');
    // other orgs of the project are not touched by this
    assert.equal(O.query(root, cfg, { org: 'uat', soql: 'SELECT Id FROM Case LIMIT 1' }).total, 1);
    // a human confirms the refreshed org
    fakeState(ws, { org_ids: { 't-dev': '00D000000000999AAA' } });
    const v = O.verifyOrg(root, cfg, 'dev', { accept: true });
    assert.equal(v.org_id, '00D000000000999AAA');
    const b = currentBinding(root, 'dev');
    assert.equal(b.status, 'active');
    assert.equal(b.auth_epoch, epoch + 1);
    assert.equal(b.confirmed_by, 'human');
    assert.deepEqual(listBindings(root).filter((x) => x.org_name === 'dev').map((x) => x.status), ['superseded', 'active']);
    assert.equal(O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/BND-3/work/a.apex', key: 'BND-3', actor: 'reproducer' }).ok, true);
    // another user under the same alias
    fakeState(ws, { org_ids: { 't-dev': '00D000000000999AAA' }, usernames: { 't-dev': 'someone.else@example.test' } });
    assert.throws(() => O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/BND-3/work/a.apex', key: 'BND-3', actor: 'reproducer' }), (e) => e.code === 'ORG_CHANGED' && /another user/.test(e.message));
    assert.equal(currentBinding(root, 'dev').status, 'suspended');
  } finally { cleanup(ws); }
});

test('preflight: production, an org that says it is not a sandbox, and a failed check: zero side effects, also with the guards off', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  process.env.ORGTOMO_GUARDS = 'off';
  try {
    T.openTicket(root, cfg, { key: 'BND-4' });
    fs.writeFileSync(path.join(ws.L.ticketDir('BND-4'), 'work', 'a.apex'), "insert new Case(Subject = 'x');\n");
    // the role says production
    assert.throws(() => O.apexRun(root, cfg, { org: 'prod', file: 'vault/tickets/BND-4/work/a.apex', key: 'BND-4' }), /may not run Apex in "prod"/);
    assert.throws(() => O.apexTest(root, cfg, { org: 'prod', classes: ['X'] }), /never started in production/);
    assert.throws(() => O.canary(root, cfg, 'prod'), /never run in production/);
    assert.throws(() => O.browserLoginUrl(root, cfg, 'prod'), /never opens production/);
    for (const verb of ['data-write', 'apex-run', 'metadata-write', 'test-run', 'browser']) assert.throws(() => preflight(root, cfg, { org: 'prod', verb, run: sfRunner(root, cfg), service: 'production-read' }), code('PRODUCTION'), verb);
    assert.deepEqual(calls(ws, 't-prod'), [], 'production was never contacted');
    // the role says sandbox, the org itself says it is not one
    const s = JSON.parse(fs.readFileSync(ws.stateFile, 'utf8'));
    fs.writeFileSync(ws.stateFile, JSON.stringify({ ...s, production: ['t-prod', 't-dev'] }));
    assert.throws(() => O.apexRun(root, cfg, { org: 'dev', file: 'vault/tickets/BND-4/work/a.apex', key: 'BND-4' }), code('ROLE_MISMATCH'));
    assert.throws(() => O.deploy(root, cfg, { key: 'BND-4', paths: ['source/dev/force-app/main/default/classes/CaseService.cls'], actor: 'builder', ticket: { stage: 'build' } }), code('ROLE_MISMATCH'));
    assert.throws(() => O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1' }), code('ROLE_MISMATCH'), 'not even an unmasked read');
    assert.deepEqual(mutating(ws, 't-dev'), []);
    assert.equal(currentBinding(root, 'dev'), null, 'no binding is made for an org that failed the check');
    assert.deepEqual(scopeReceipts(root).filter((r) => r.ok), []);
  } finally { delete process.env.ORGTOMO_GUARDS; cleanup(ws); }
});

// ------------------------------------------------------------------ logins and production

test('logins and production: the Salesforce CLI child gets no secret, and with per-org logins every org has its own login folder', () => {
  const ws = makeWorkspace({ overrides: { safety: { credentials: { isolation: 'per-org' } } } });
  const { root, cfg } = ws;
  const secrets = { ANTHROPIC_API_KEY: 'k1', GH_TOKEN: 'k2', SF_ACCESS_TOKEN: 'k3', SFDX_AUTH_URL: 'k4', AWS_SECRET_ACCESS_KEY: 'k5', NPM_TOKEN: 'k6', MY_DB_PASSWORD: 'k7' };
  Object.assign(process.env, secrets);
  try {
    assert.equal(cfg.safety.credentials.isolation, 'per-org');
    O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1' });
    O.query(root, cfg, { org: 'uat', soql: 'SELECT Id FROM Case LIMIT 1' });
    const j = readSfJournal(ws.stateFile);
    const homes = (org) => [...new Set(j.filter((e) => e.scope.org === org).map((e) => e.scope.home))];
    assert.equal(homes('t-dev').length, 1);
    assert.equal(homes('t-uat').length, 1);
    assert.notEqual(homes('t-dev')[0], homes('t-uat')[0], 'dev and uat use different login folders');
    assert.match(homes('t-dev')[0], new RegExp(`${projectOf(root).projectId}/dev$`));
    assert.match(homes('t-uat')[0], new RegExp(`${projectOf(root).projectId}/uat$`));
    for (const e of j) assert.deepEqual(e.scope.secrets, [], `no secret reaches the CLI (${e.op})`);
    const env = childEnv({ ...process.env, PATH: '/bin', SF_LOG_LEVEL: 'warn', LC_ALL: 'C', RANDOM_THING: 'x' });
    assert.equal(env.PATH, '/bin');
    assert.equal(env.SF_LOG_LEVEL, 'warn');
    assert.equal(env.SF_DISABLE_TELEMETRY, 'true');
    for (const k of [...Object.keys(secrets), 'RANDOM_THING']) assert.ok(!(k in env), `${k} is not passed on`);
    // the answer of "org display" holds a token; nothing of this workspace keeps it
    const leaked = [];
    const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (e.name !== '_orgs') walk(p); } else if (fs.readFileSync(p).includes('MUST-NEVER-BE-STORED')) leaked.push(p); } };
    walk(root);
    assert.deepEqual(leaked, []);
    assert.equal(doctor(root).checks.find((c) => c.id === 'credentials').level, 'ok');
  } finally { for (const k of Object.keys(secrets)) delete process.env[k]; cleanup(ws); }
});

test('logins and production: by default production is not connected: the hand-over gets a checklist and production is never contacted', () => {
  const ws = makeWorkspace({ production: null });
  const { root, cfg } = ws;
  try {
    assert.equal(cfg.safety.production.access, 'disconnected');
    runStoryTicket(ws, 'PRD-1', { until: 'review' });
    T.human.approve(root, cfg, 'PRD-1', { note: 'ok' });
    const comps = JSON.parse(fs.readFileSync(path.join(ws.L.ticketDir('PRD-1'), '04-build.json'), 'utf8')).components;
    // test org: human deploy, parity, retest (as before)
    let pack = buildPack(root, cfg, 'PRD-1');
    assert.equal(pack.org, 'uat');
    assert.ok(!fs.existsSync(path.join(root, pack.dir, 'PRODUCTION-CHECKLIST.md')));
    copyDir(path.join(root, pack.dir, 'force-app/main/default'), ws.orgDirs['t-uat']);
    T.human.deployed(root, cfg, 'PRD-1', { org: 'uat' });
    T.recordParity(root, cfg, 'PRD-1', O.parity(root, cfg, { key: 'PRD-1', org: 'uat', components: comps }));
    O.canary(root, cfg, 'uat');
    const utr = O.apexTest(root, cfg, { org: 'uat', classes: ['CaseServiceTest'], key: 'PRD-1', actor: 'tester' });
    const ucov = coverMatrix(ws, 'PRD-1', { org: 'uat' });
    writeOut(ws, 'PRD-1', '05-qa-uat', { key: 'PRD-1', org: 'uat', matrix: ucov.matrix, results: [{ test: 'T1', covers: ['AC1'], outcome: 'pass', proof: [utr.evidence], checks: ucov.checks }], regression: [{ name: 'CaseServiceTest.appliesEscalationInBulk', outcome: 'pass', evidence: utr.evidence }], repro_rerun: { outcome: 'fixed', proof: [utr.evidence] }, bulk: { tested: true, records: 200, proof: [utr.evidence] }, verdict: 'pass', failures: [], claims: [{ id: 'C1', text: 'CaseServiceTest passes in the org after the change.', proof: [utr.evidence] }] });
    assert.equal(T.submit(root, cfg, 'PRD-1', 'handoff', { actor: 'tester' }).passed, true);
    // production: a pack and a hand checklist; the human's word is recorded; nothing is compared
    pack = buildPack(root, cfg, 'PRD-1');
    assert.equal(pack.org, 'prod');
    assert.match(pack.production, /not connected/);
    const checklist = fs.readFileSync(path.join(root, pack.dir, 'PRODUCTION-CHECKLIST.md'), 'utf8');
    assert.match(checklist, /not verified by Orgtomo/);
    assert.match(checklist, /ApexClass:CaseService: shows the new version/);
    const r = T.human.deployed(root, cfg, 'PRD-1', { org: 'prod' });
    assert.equal(r.handed_off, true);
    assert.equal(r.production_verified, false);
    const t = T.loadTicket(root, 'PRD-1');
    assert.equal(t.stage, 'close');
    assert.deepEqual(t.handoff.targets.map((x) => `${x.org}:${x.status}`), ['uat:verified', 'prod:handed_off']);
    assert.equal(t.handoff.targets[1].production_verified, false);
    assert.deepEqual(calls(ws, 't-prod'), [], 'no call of any kind reached production');
    // and every direct way to it is closed
    assert.throws(() => O.query(root, cfg, { org: 'prod', soql: 'SELECT Id FROM Case LIMIT 1' }), code('PRODUCTION_DISCONNECTED'));
    assert.throws(() => O.parity(root, cfg, { key: 'PRD-1', org: 'prod', components: comps }), code('PRODUCTION_DISCONNECTED'));
    assert.throws(() => O.verifyOrg(root, cfg, 'prod'), code('PRODUCTION_DISCONNECTED'));
    assert.throws(() => O.recordCounts(root, cfg, 'prod'), code('PRODUCTION_DISCONNECTED'));
    assert.throws(() => O.retrieve(root, cfg, { org: 'prod', refs: ['ApexClass:CaseService'], outDir: path.join(root, '.orgtomo', 'state', 'tmp', 'x') }), code('PRODUCTION_DISCONNECTED'));
    assert.deepEqual(calls(ws, 't-prod'), []);
    assert.match(doctor(root).checks.find((c) => c.id === 'org:prod').message, /not connected/);
  } finally { cleanup(ws); }
});

test('logins and production: the production read service: parity only, or masked reads, and every contact is logged', () => {
  const parityOnly = makeWorkspace({ production: 'read-parity' });
  try {
    const { root, cfg } = parityOnly;
    T.openTicket(root, cfg, { key: 'PRD-2' });
    assert.throws(() => O.query(root, cfg, { org: 'prod', soql: 'SELECT Id FROM Case LIMIT 1' }), (e) => e.code === 'PRODUCTION_DISCONNECTED' && /only the parity check/.test(e.message));
    assert.deepEqual(calls(parityOnly, 't-prod'), []);
    const p = O.parity(root, cfg, { key: 'PRD-2', org: 'prod', components: [{ ref: 'ApexClass:CaseService', path: 'source/dev/force-app/main/default/classes/CaseService.cls', change: 'modify' }] });
    assert.equal(p.ok, true);
    assert.ok(calls(parityOnly, 't-prod').every((op) => ['data query', 'org display', 'project retrieve start'].includes(op)), 'reads only');
    const log = fs.readFileSync(path.join(root, '.orgtomo', 'state', 'production-reads.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(log.every((l) => l.org === 'prod' && l.access === 'read-parity' && ['parity-read'].includes(l.verb)));
    assert.equal(currentBinding(root, 'prod').is_sandbox, false);
  } finally { cleanup(parityOnly); }
  const masked = makeWorkspace({ production: 'masked-read' });
  try {
    const { root, cfg } = masked;
    const r = O.query(root, cfg, { org: 'prod', soql: 'SELECT Id, Subject, SuppliedEmail FROM Case LIMIT 5' });
    assert.equal(r.masked, true);
    assert.ok(!JSON.stringify(r.records).includes('real.person@client.example'));
    assert.throws(() => O.apexRun(root, cfg, { org: 'prod', file: 'x.apex' }), /may not run Apex/);
  } finally { cleanup(masked); }
  const bad = makeWorkspace({ production: 'everything' });
  try { assert.ok(validateConfig(bad.cfg).errors.some((e) => /production\.access must be one of disconnected, read-parity, masked-read/.test(e))); } finally { cleanup(bad); }
});

test('logins and production: a generated agent or skill file names a read of production only together with the setting that allows it', () => {
  // A line that sends an agent to read production: production next to a reading command of the engine, or next to "masked read".
  const namesRead = (line) => /production|<prod>/i.test(line) && /orgtomo (org (query|retrieve|read)|brain (retrieve|sync))\b|masked (read|count)|read-only(,| and) masked/i.test(line);
  // ... and the condition that makes such a line true in every workspace: the setting, and that a refusal is the right answer.
  const namesSetting = (line) => /safety\.production\.access/.test(line) && /refuse[sd]/.test(line) && /that is correct/.test(line) && /do not look for another way/i.test(line);
  // the three sentences 0.3 gave its agents are found by this reader, and none of them named the setting
  for (const old of ['If you need to see how production data looks, ask for a masked read: `orgtomo org query <production org> "SELECT ... LIMIT n" --ticket <KEY>`.', '- Production is read-only and masked, always. The only way to it is `orgtomo org query <prod> ...` and `orgtomo org retrieve <prod> ...`.', '| prod | t-prod | production | read-only, masked |']) assert.deepEqual([namesRead(old), namesSetting(old)], [true, false], old);

  const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);
  // every file a host hands to an agent as instructions: role files, skills and the shared rules, for all five hosts
  const instructions = (root) => [...['.claude/agents', '.claude/skills', '.agents', '.codex', '.cursor', '.github', '.orgtomo/hosts'].flatMap((d) => walk(path.join(root, d))), path.join(root, 'AGENTS.md'), path.join(root, 'CLAUDE.md')].filter((f) => /\.(md|mdc|toml)$/.test(f) && fs.existsSync(f));
  const reads = (root) => instructions(root).flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').filter(namesRead).map((line) => ({ file: path.relative(root, f), line })));

  // ---- the default: production is not connected
  const ws = makeWorkspace({ production: null });
  try {
    const { root } = ws;
    const cfg = setConfigValue(root, 'features', 'hosts', HOST_IDS);
    assert.equal(cfg.safety.production.access, 'disconnected');
    sync(root, cfg);
    const found = reads(root);
    assert.ok(instructions(root).length > 100, 'agent and skill files of every host were generated');
    // the Reproducer, the core rules and the intake playbook each speak of such a read, on every host
    for (const part of ['reproducer', 'orgtomo-core-rules', 'orgtomo-intake']) assert.ok(found.filter((x) => x.file.includes(part)).length >= 2, `${part}: ${found.map((x) => x.file).join(', ')}`);
    assert.deepEqual(found.filter((x) => !namesSetting(x.line)).map((x) => `${x.file}: ${x.line}`), [], 'no file names a read of production without the setting');
    // the Lead's table of orgs says what is true here
    const lead = fs.readFileSync(path.join(root, '.claude', 'agents', 'tomo-lead.md'), 'utf8');
    assert.match(lead, /\| prod \| t-prod \| production \| not connected: nothing is read or written here, and a refused read is correct \|/);
    // ... and follows the setting; a value the engine does not know is read as "not connected"
    const row = (access) => templateVars({ ...cfg, safety: { ...cfg.safety, production: { access } } }, 'lead').orgs_table.split('\n').find((l) => l.startsWith('| prod |')).split('|')[4].trim();
    assert.deepEqual(['disconnected', 'read-parity', 'masked-read', 'everything'].map(row), [
      'not connected: nothing is read or written here, and a refused read is correct',
      'never written; metadata is read only where the engine allows it, and a refused read is correct',
      'never written; read-only and masked, through the engine',
      'not connected: nothing is read or written here, and a refused read is correct',
    ]);
    // and the texts are right about the engine: both reads are refused and production is not contacted
    assert.throws(() => O.query(root, cfg, { org: 'prod', soql: 'SELECT Id FROM Case LIMIT 1', actor: 'reproducer' }), code('PRODUCTION_DISCONNECTED'));
    assert.throws(() => O.retrieve(root, cfg, { org: 'prod', refs: ['ApexClass:CaseService'], actor: 'cartographer' }), code('PRODUCTION_DISCONNECTED'));
    assert.throws(() => B.drift(root, cfg, 'uat', 'prod'), code('NO_BRAIN'));
    assert.deepEqual(calls(ws, 't-prod'), []);
  } finally { cleanup(ws); }

  // ---- a workspace that allows masked reads gets the same sentences, and there they are true as well
  const open = makeWorkspace({ production: 'masked-read' });
  try {
    const { root } = open;
    const cfg = setConfigValue(root, 'features', 'hosts', HOST_IDS);
    sync(root, cfg);
    const lead = fs.readFileSync(path.join(root, '.claude', 'agents', 'tomo-lead.md'), 'utf8');
    assert.match(lead, /\| prod \| t-prod \| production \| never written; read-only and masked, through the engine \|/);
    const bare = reads(root).filter((x) => !namesSetting(x.line));
    assert.ok(bare.length >= 1 && bare.every((x) => /tomo-lead/.test(x.file)), 'only the table of orgs names the read without the setting, because here the read is allowed');
    assert.equal(O.query(root, cfg, { org: 'prod', soql: 'SELECT Id FROM Case LIMIT 1', actor: 'reproducer' }).masked, true);
  } finally { cleanup(open); }
});

// ------------------------------------------------------------------ leases

test('leases: five projects advance on their own while one job waits for a login', () => {
  const home = sharedHome();
  const projects = [1, 2, 3, 4, 5].map((n) => makeWorkspace({ company: `Client ${n}`, home, orgIds: { 't-dev': `00D00000000010${n}AAA` } }));
  try {
    const jobs = projects.map((ws, i) => {
      use(ws);
      T.openTicket(ws.root, ws.cfg, { key: 'S-1' });
      const lease = acquire(ws.root, 'build:S-1', { holder: `worker-${i + 1}` });
      return { ws, lease, job: startJob(ws.root, { ticket: 'S-1', kind: 'build', org: 'dev', lease }) };
    });
    // project 3: the login ran out; its job waits for a human
    use(projects[2]);
    fakeState(projects[2], { unreachable: ['t-dev'] });
    assert.throws(() => O.apexTest(projects[2].root, projects[2].cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'S-1' }), code('ORG_UNREACHABLE'));
    setJob(projects[2].root, jobs[2].job.id, 'awaiting_login', { detail: { why: 'the sandbox login expired' } });
    // the other four finish
    for (const [i, j] of jobs.entries()) {
      if (i === 2) continue;
      use(j.ws);
      assert.equal(O.apexTest(j.ws.root, j.ws.cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'S-1' }).ok, true);
      assert.equal(setJob(j.ws.root, j.job.id, 'done', { lease: j.lease }).state, 'done');
      release(j.ws.root, j.lease);
    }
    assert.deepEqual(jobs.map((j) => getJob(j.ws.root, j.job.id).state), ['done', 'done', 'awaiting_login', 'done', 'done']);
    assert.equal(listJobs(projects[2].root, { state: 'awaiting_login' })[0].detail.why, 'the sandbox login expired');
    assert.equal(new Set(jobs.map((j) => projectOf(j.ws.root).projectId)).size, 5);
    for (const j of jobs) assert.equal(listJobs(j.ws.root).length, 1, 'each project sees only its own job');
  } finally { for (const ws of projects) cleanup(ws); fs.rmSync(path.dirname(home), { recursive: true, force: true }); }
});

test('leases: of several processes that ask at the same moment, exactly one gets the lease', async () => {
  const ws = makeWorkspace();
  try {
    T.openTicket(ws.root, ws.cfg, { key: 'RACE-1' });
    closeStore(ws.root);
    const script = `import { acquire } from ${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'engine', 'lib', 'leases.js')).href)};
      const at = Number(process.argv[1]); while (Date.now() < at) {}
      try { const l = acquire(${JSON.stringify(ws.root)}, 'build:RACE-1', { holder: 'w' + process.argv[2], ttlMs: 60000 }); console.log('WON ' + l.epoch); } catch (e) { console.log('LOST ' + e.code); }`;
    const start = Date.now() + 1500;
    const runs = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => new Promise((resolve) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', script, String(start), String(n)], { env: process.env });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { out += d; });
      p.on('close', () => resolve(out.trim()));
    })));
    assert.equal(runs.filter((r) => r.startsWith('WON')).length, 1, runs.join(' | '));
    assert.equal(runs.filter((r) => r === 'LOST LEASE_HELD').length, 5, runs.join(' | '));
  } finally { cleanup(ws); }
});

test('leases: a worker that lost its lease cannot commit or publish after a restart', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'STL-1' });
    const old = at('2026-03-01T10:00:00.000Z', () => acquire(root, 'build:STL-1', { holder: 'worker-old', ttlMs: 60_000 }));
    const job = at('2026-03-01T10:00:01.000Z', () => startJob(root, { ticket: 'STL-1', kind: 'build', org: 'dev', lease: old }));
    assert.equal(at('2026-03-01T10:00:30.000Z', () => isCurrent(root, old)), true);
    assert.throws(() => at('2026-03-01T10:00:30.000Z', () => acquire(root, 'build:STL-1', { holder: 'worker-new' })), code('LEASE_HELD'));
    // the old worker hangs; its lease runs out; the process is restarted as a new worker
    at('2026-03-01T10:05:00.000Z', () => {
      assert.equal(isCurrent(root, old), false);
      assert.deepEqual(reconcileJobs(root).uncertain, [job.id], 'work nobody saw finish is uncertain, not done');
      const fresh = acquire(root, 'build:STL-1', { holder: 'worker-new', ttlMs: 60_000 });
      assert.equal(fresh.epoch, old.epoch + 1, 'every taking of the lease gets a higher number');
      // the old worker wakes up and tries to finish
      assert.throws(() => assertCurrent(root, old, 'the deploy'), code('STALE_LEASE'));
      assert.throws(() => setJob(root, job.id, 'done', { lease: old }), code('STALE_LEASE'));
      assert.equal(getJob(root, job.id).state, 'uncertain');
      assert.equal(release(root, old).released, false, 'it cannot release what it no longer holds');
      assert.equal(isCurrent(root, fresh), true);
    });
  } finally { cleanup(ws); }
});

test('leases: one writer per physical org across projects; without a lock service nothing is written', () => {
  const home = sharedHome();
  const same = { 't-dev': '00D000000000555AAA' };
  const a = makeWorkspace({ company: 'A', home, orgIds: same });
  const b = makeWorkspace({ company: 'B', home, orgIds: same });
  try {
    for (const ws of [a, b]) { use(ws); T.openTicket(ws.root, ws.cfg, { key: 'S-1' }); O.canary(ws.root, ws.cfg, 'dev'); fs.writeFileSync(path.join(ws.L.ticketDir('S-1'), 'work', 'a.apex'), "insert new Case(Subject = 'x');\n"); }
    // project A is writing to the sandbox both projects point at (the names differ, the org id is the same)
    use(a);
    const lock = acquireOrgWriter(a.root, '00D000000000555AAA');
    use(b);
    const n = mutating(b, 't-dev').length;
    assert.throws(() => O.apexRun(b.root, b.cfg, { org: 'dev', file: 'vault/tickets/S-1/work/a.apex', key: 'S-1', actor: 'reproducer' }), code('ORG_BUSY'));
    assert.equal(mutating(b, 't-dev').length, n, 'the second writer did not run');
    assert.equal(O.query(b.root, b.cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1' }).total, 1, 'reading is not blocked');
    use(a);
    releaseOrgWriter(lock);
    use(b);
    assert.equal(O.apexRun(b.root, b.cfg, { org: 'dev', file: 'vault/tickets/S-1/work/a.apex', key: 'S-1', actor: 'reproducer' }).ok, true);
    assert.equal(acquireOrgWriter(b.root, '00D000000000555AAA').epoch, lock.epoch + 2, 'the lock number only goes up');
    // no usable lock folder: no common lock service, so no write at all
    const broken = path.join(path.dirname(home), 'not-a-folder');
    fs.writeFileSync(broken, 'x');
    process.env.ORGTOMO_HOME = path.join(broken, '.orgtomo');
    assert.equal(lockService().available, false);
    const m = mutating(b, 't-dev').length;
    assert.throws(() => acquireOrgWriter(b.root, '00D000000000777AAA', { holder: 'x' }), code('NO_LOCK_SERVICE'));
    process.env.ORGTOMO_HOME = home;
    assert.equal(mutating(b, 't-dev').length, m);
  } finally { cleanup(a); cleanup(b); fs.rmSync(path.dirname(home), { recursive: true, force: true }); }
});

test('leases: an org that others write to outside this machine takes one build at a time', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    const cfgDir = path.join(root, 'orgtomo.config');
    const orgs = loadConfig(root).orgs;
    orgs.orgs.dev.shared = true;
    fs.writeFileSync(path.join(cfgDir, 'orgs.yaml'), stringify(orgs));
    const cfg = loadConfig(root);
    const cls = 'source/dev/force-app/main/default/classes/CaseService.cls';
    for (const key of ['SHR-1', 'SHR-2']) { T.openTicket(root, cfg, { key }); T.persist(root, { ...T.loadTicket(root, key), stage: 'build' }); O.backup(root, cfg, { key, refs: ['ApexClass:CaseService'], actor: 'baseline' }); }
    assert.equal(O.deploy(root, cfg, { key: 'SHR-1', paths: [cls], actor: 'builder', ticket: T.loadTicket(root, 'SHR-1') }).ok, true);
    const n = mutating(ws, 't-dev').length;
    assert.throws(() => O.deploy(root, cfg, { key: 'SHR-2', paths: [cls], actor: 'builder', ticket: T.loadTicket(root, 'SHR-2') }), (e) => e.code === 'SHARED_ORG_SERIAL' && /SHR-1 is building there now/.test(e.message));
    assert.equal(mutating(ws, 't-dev').length, n);
    T.human.hold(root, cfg, 'SHR-1', {});
    assert.equal(O.deploy(root, cfg, { key: 'SHR-2', paths: [cls], actor: 'builder', ticket: T.loadTicket(root, 'SHR-2') }).ok, true);
  } finally { cleanup(ws); }
});

test('guards: an agent cannot steer the engine through its own variables, and a contract cannot hide a field behind a built-in name', async () => {
  const { checkBash } = await import('../engine/lib/guards/policy.js');
  const { validate } = await import('../engine/lib/schema.js');
  const ws = makeWorkspace();
  try {
    const sh = (cmd, agent = 'tester') => checkBash(cmd, { cfg: ws.cfg, root: ws.root, agent });
    // the clock, planned faults, the user, the home folder, the workspace, the role, the CLI: none is set in front of a command
    for (const v of ['ORGTOMO_NOW=2099-01-01T00:00:00Z', 'ORGTOMO_FAULT=migrate:before-pointer', 'ORGTOMO_USER=dana.release', 'ORGTOMO_HOME=/tmp/other', 'ORGTOMO_WORKSPACE=/tmp/other', 'ORGTOMO_ACTOR=lead', 'ORGTOMO_SF_BIN=/tmp/sf', 'ORGTOMO_POLL_MS=0', 'ORGTOMO_MCP_MODE=compatible']) {
      const r = sh(`${v} orgtomo status`);
      assert.equal(r.decision, 'deny', v);
      // (a variable that holds a CLI path is refused by an earlier rule, in other words)
      if (!v.startsWith('ORGTOMO_SF_BIN')) assert.match(r.reason, new RegExp(`set by the engine, never by a command \\(${v.split('=')[0]}\\)`));
    }
    assert.equal(sh('export ORGTOMO_NOW=2099-01-01T00:00:00Z').decision, 'deny');
    // no exception, not even for the variable that only prints a stack trace: a person sets that in a terminal of their own
    assert.equal(sh('ORGTOMO_DEBUG=1 orgtomo status').decision, 'deny');
    assert.equal(sh('orgtomo status').decision, 'allow');
    // a folder where a script or a data file is expected is refused in words, not with an internal error
    for (const cmd of ['sf apex run --target-org t-dev --file source', 'sf data import tree --target-org t-dev --plan source']) {
      const r = sh(cmd, 'builder');
      assert.equal(r.decision, 'deny', cmd);
      assert.match(r.reason, /is not a file that can be checked before it runs/);
    }
    // an org is an entry of the configuration, not anything an object happens to have
    const { org: orgOf } = await import('../engine/lib/config.js');
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.throws(() => orgOf(ws.cfg, name), (e) => e.code === 'UNKNOWN_ORG', name);
    assert.equal(orgOf(ws.cfg, 'dev').alias, 't-dev');
    // the plugin's hook also sees the two tools the shell policy cannot read as a shell command
    const hooks = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse[0].matcher.split('|');
    for (const tool of ['Bash', 'PowerShell', 'Skill', 'Write', 'Edit', 'mcp__.*']) assert.ok(hooks.includes(tool), tool);
    // the contract check looks at the fields a contract really has
    const schema = { $id: 'sample', type: 'object', required: ['key', 'constructor'], additionalProperties: false, properties: { key: { type: 'string' }, constructor: { type: 'string' } } };
    const strict = { $id: 'sample2', type: 'object', required: ['key'], additionalProperties: false, properties: { key: { type: 'string' } } };
    const errs = (s, v) => validate(v, s).errors || validate(v, s);
    assert.ok(JSON.stringify(errs(strict, JSON.parse('{"key":"A-1","constructor":{"x":1}}'))).includes('constructor: unknown field'));
    assert.ok(JSON.stringify(errs(strict, JSON.parse('{"key":"A-1","toString":"x"}'))).includes('toString: unknown field'));
    assert.ok(JSON.stringify(errs(schema, { key: 'A-1' })).includes('constructor: required'), 'a required field is not satisfied by what every object inherits');
    assert.deepEqual([].concat(errs(strict, { key: 'A-1' })), []);
  } finally { cleanup(ws); }
});

test('bindings: when an org name answers as another org, the first read for a ticket stops; no result of the other org becomes evidence of this one', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'BND-9' });
    // the name "dev" is bound to one org, and reads for the ticket work
    const first = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'BND-9', actor: 'tester' });
    const bound = currentBinding(root, 'dev');
    assert.equal(first.scope?.org_id ?? getScope(root, 'BND-9', first.evidence).org_id, bound.org_id);
    const before = listEvidence(root, 'BND-9').length;
    // the same alias now answers as another org (a refreshed sandbox, or another login under the same name). Nothing was written yet.
    fakeState(ws, { org_ids: { 't-dev': '00D000000000999AAA' } });
    const calls = () => readSfJournal(ws.stateFile).filter((x) => x.scope.org === 't-dev').map((x) => x.op);
    const sentBefore = calls().length;
    const stopped = (e) => e.code === 'ORG_CHANGED' && /now answers as org 00D000000000999AAA; it was/.test(e.message);
    assert.throws(() => O.observeRecord(root, cfg, { org: 'dev', object: 'Case', id: '500000000000042AAA', fields: ['Subject'], key: 'BND-9', actor: 'tester' }), stopped);
    assert.throws(() => O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'BND-9', actor: 'tester' }), code('ORG_CHANGED'));
    assert.throws(() => O.retrieve(root, cfg, { org: 'dev', refs: ['ApexClass:CaseService'], key: 'BND-9', actor: 'tester' }), code('ORG_CHANGED'));
    assert.equal(listEvidence(root, 'BND-9').length, before, 'no receipt was made from the other org');
    assert.equal(currentBinding(root, 'dev').status, 'suspended');
    // the read itself never reached the org: after the question "which org are you" nothing else was sent
    assert.deepEqual(calls().slice(sentBefore), ['data query'], 'one question was sent (which org are you); none of the three reads was');
  } finally { cleanup(ws); }
});
const getScope = (root, key, id) => listEvidence(root, key).find((e) => e.id === id)?.scope || {};
