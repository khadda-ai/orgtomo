// The workbench of the panel (0.4): the demo and the set-up wizard, the Today
// screen for several projects, the field and save explorer, the delivery
// console, three languages and use without a mouse or without sight.
//
// Nothing here opens a browser. The server is the real handler; a screen is
// the plain tree a screen module returns for what the server answered.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, use, fakeState, HERE } from './helpers.mjs';
import { driver } from './fixtures/delivery.mjs';
import { readSfJournal } from './fixtures/sim.mjs';
import { FREIGHT, writeTree } from './fixtures/graph-cases/freight.mjs';
import { theDemo, dropDemo, serve, wordsIn, HOSTILE, MARK, attrsOf, textsOf, codesOf, fakeStorage } from './fixtures/workbench/kit.mjs';
import { openPage } from './fixtures/workbench/fake-page.mjs';
import * as T from '../engine/lib/ticket.js';
import * as B from '../engine/lib/brain.js';
import { loadConfig, setConfigValue } from '../engine/lib/config.js';
import { addEvidence, listEvidence, verifyReceipt } from '../engine/lib/evidence.js';
import { listClaims } from '../engine/lib/claims.js';
import { listDecisions } from '../engine/lib/decisions.js';
import { listBindings } from '../engine/lib/binding.js';
import { openStore, readLayout } from '../engine/lib/store.js';
import { startJob, setJob } from '../engine/lib/leases.js';
import { flowVersions, currentSnapshot } from '../engine/lib/snapshots.js';
import { projectOf, adoptProject } from '../engine/lib/scope.js';
import { listFiles, readText } from '../engine/lib/util.js';
import { LANGS, missing, extra, keys, createTranslator, CATALOGUES } from '../engine/lib/i18n/index.js';
import { createDemo, isDemo, demoProblems, withTool, describeDemo, DEMO_MARKER, DEMO_TOOL, DEMO_ORG_ID, DEMO_ROOT_ENV, DEMO_TICKETS, DEMO_PEOPLE } from '../engine/lib/demo.js';
import demoCommand from '../engine/lib/commands/demo.js';
import { COMMANDS } from '../engine/lib/commands/index.js';
import { STEPS, checkAnswers, applyOnboarding, previewOnboarding, firstSync, syncReport } from '../engine/lib/onboarding.js';
import { projectList, projectSummary } from '../engine/lib/ui/projects.js';
import { todayView, notRecorded } from '../engine/lib/ui/today.js';
import { deliveryView, writeProjection } from '../engine/lib/ui/delivery.js';
import { explorerView, explorerFind, explorerDiff } from '../engine/lib/ui/explorer.js';
import { askHandler, ASK_STATUSES } from '../engine/lib/ui/ask.js';
import { panelWords } from '../engine/lib/ui/words.js';
import { HUMAN_VERBS } from '../engine/lib/ui-server.js';
import { v, find, textOf, toHtml, safeProblems, a11yProblems, actionsOf, nameOf, walk, ACTIONS } from '../engine/ui/vnode.js';
import { makeWords, ENGLISH_MARK } from '../engine/ui/words.js';
import { storageKey, projectStore, emptyPage, selectProject, accept, notify, noticesOf } from '../engine/ui/store.js';
import { loadingBox, staleBox, refusedBox, contextBar } from '../engine/ui/parts.js';
import { todayScreen, projectTable } from '../engine/ui/today.js';
import { consoleScreen } from '../engine/ui/console.js';
import { explorerScreen, pictureOf, tableOf, rowWords, rowName, countsText } from '../engine/ui/explorer.js';
import { welcomeScreen, answersFrom } from '../engine/ui/welcome.js';
import { askScreen, answerNodes, ASK_STATUS } from '../engine/ui/ask.js';
import { reEscape } from '../engine/lib/util.js';

const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const UI_DIR = path.join(HERE, '..', 'engine', 'ui');
const code = (c) => (e) => e.code === c;
const FIELD = 'CustomField:Case.Follow_Up_Reason__c';
const FLOW = 'Case_AfterSave_Notify_Owner';
const EN = wordsIn('en');
const ticketState = (root, key) => T.loadTicket(root, key);
const journalOf = (ws) => readSfJournal(ws.stateFile);
/** A ticket that is opened and imported, with no call to an org. */
function plainTicket(ws, key, { title = 'A plain ticket', criterion = 'It works as asked.', description = 'A description of the ticket.', type = 'feature' } = {}) {
  T.openTicket(ws.root, ws.cfg, { key });
  T.importTicket(ws.root, ws.cfg, key, { title, type, description, acceptance_criteria: [{ id: 'AC1', text: criterion }], source: { tool: 'test', fetched_at: '2026-11-19T10:00:00Z' } });
  return T.loadTicket(ws.root, key);
}
/** Answers of the wizard that are complete and valid. */
const goodAnswers = (more = {}) => ({
  project: { name: 'Test Co' },
  orgs: [{ name: 'dev', alias: 't-dev', role: 'build', host: 'testco--dev.sandbox.my.salesforce.com' }, { name: 'uat', alias: 't-uat', role: 'test', host: 'testco--uat.sandbox.my.salesforce.com' }, { name: 'prod', alias: 't-prod', role: 'production', host: 'testco.my.salesforce.com' }],
  pipeline: { build_org: 'dev', targets: [{ org: 'uat', tool: 'change-set', retest: true }, { org: 'prod', tool: 'change-set', retest: false }], autonomy: 'medium' },
  api_version: '62.0', hosts: ['claude-code'], conventions: { author: 'Orgtomo', change_line_required: true, class_header_required: true }, language: 'en',
  budget: { sf_calls: '', browser_seconds: '', tokens: '' }, first_sync: { orgs: [] }, ...more,
});

after(() => dropDemo());

// ------------------------------------------------------------------ the demo and the set-up wizard

test('demo: a demo project is made with no external service, and the real engine ran its tickets against the simulation', () => {
  const d = theDemo();
  const { root } = d;
  const cfg = loadConfig(root);
  // made by the command the product ships, which a person starts
  assert.equal(typeof COMMANDS.demo, 'function');
  let asked = '';
  assert.equal(demoCommand({ root: null, sub: root, pos: [], requireHuman: (what) => { asked = what; } }).already, true, 'a folder that is a demo already is left as it is');
  assert.equal(asked, 'orgtomo demo');
  assert.throws(() => demoCommand({ root: null, sub: undefined, pos: [], requireHuman: () => {} }), code('NO_FOLDER'));
  assert.deepEqual(d.made.tickets.map((t) => [t.key, t.status]), [['DEMO-1', 'done'], ['DEMO-2', 'awaiting_human'], ['DEMO-3', 'awaiting_human'], ['DEMO-4', 'blocked']]);

  // one ticket is done: every stage passed the real gates, and it was deployed, compared and retested in the test org
  const done = ticketState(root, DEMO_TICKETS.done);
  assert.deepEqual([done.status, done.stage, done.handoff.targets[0].status], ['done', 'done', 'verified']);
  for (const key of Object.values(DEMO_TICKETS)) for (const f of listFiles(path.join(root, 'vault', 'tickets', key)).filter((x) => /^verify-.*\.md$/.test(x))) assert.ok(!/### FAIL/.test(readText(path.join(root, 'vault', 'tickets', key, f))), `${key} ${f}: every gate passed`);
  // the simulation answers from what is deployed: the same record failed the check before the fix and passes after it
  const low = listClaims(root, DEMO_TICKETS.done).filter((c) => c.field === 'Follow_Up_Reason__c' && c.scope.org === 'demo-dev' && c.operator === 'equals' && c.expected === null);
  assert.deepEqual(low.map((c) => [c.outcome, c.actual ?? null]), [['FAIL', 'Auto'], ['FAIL', 'Auto'], ['PASS', null]]);
  assert.match(readText(path.join(root, '.orgtomo/demo/orgs/demo-dev/classes/CaseFollowUpService.cls')), /Priority == 'High'/, 'the fix is in the simulated build org');
  assert.match(readText(path.join(root, '.orgtomo/demo/orgs/demo-uat/classes/CaseFollowUpService.cls')), /Priority == 'High'/, 'and in the simulated test org, after the simulated person deployed it');

  // one ticket is held after a human deploy: the reason and the owner are on record
  const held = ticketState(root, DEMO_TICKETS.held);
  assert.deepEqual([held.status, held.stage, held.await.kind, held.await.block_kind, held.await.owner, held.await.org], ['awaiting_human', 'handoff', 'deploy', 'parity_hold', DEMO_PEOPLE.release, 'demo-uat']);
  assert.match(held.await.problem, /version 3 arrived in demo-uat and is Draft; version 2 is the one that is active/);
  assert.equal(held.loops, 0, 'no repair was used for the hold');
  // one waits for an approval, one is blocked because a login ran out (the engine blocked it after two failed calls)
  const waits = ticketState(root, DEMO_TICKETS.approval);
  assert.deepEqual([waits.status, waits.await.kind, waits.await.stage, typeof waits.await.digest], ['awaiting_human', 'approval', 'plan', 'string']);
  const blocked = ticketState(root, DEMO_TICKETS.login);
  assert.deepEqual([blocked.status, blocked.await.block_kind, blocked.await.by], ['blocked', 'infra', 'engine']);
  assert.match(blocked.await.reason, /failed 2 times in a row.*expired access\/refresh token/);

  // two snapshots of what each org itself said: another version of the flow is active in the test org
  assert.equal(flowVersions(root, 'demo-dev', FLOW).semantic, 'ACTIVE_3');
  const uat = flowVersions(root, 'demo-uat', FLOW);
  assert.deepEqual([uat.semantic, uat.active.number, uat.latest.number, uat.latest.status, uat.latest_is_active], ['ACTIVE_2', 2, 3, 'Draft', false]);
  assert.equal(currentSnapshot(root, 'demo-dev').status, 'published');
  assert.ok(explorerView(root, { org: 'demo-dev', ref: FIELD }).rows.length >= 5, 'the org map is there for the explorer');
  // every receipt is intact, and none of this needed a real tool: the only program that answered is the packaged simulation
  for (const key of Object.values(DEMO_TICKETS)) for (const e of listEvidence(root, key)) assert.equal(verifyReceipt(root, key, e.id).ok, true, `${key} ${e.id}`);
  assert.equal(cfg.safety.credentials.isolation, 'per-org');
  assert.ok(fs.statSync(DEMO_TOOL).mode & 0o111, 'the simulation can be started as a program');
});

test('demo: nothing in a demo can be taken for real evidence, and the simulation answers for a demo project only', async () => {
  const d = theDemo();
  const { root } = d;
  // ---- the marks
  assert.equal(readLayout(root).demo.marker, DEMO_MARKER);
  assert.equal(isDemo(root), true);
  const cfg = loadConfig(root);
  assert.match(cfg.orgs.company, /^DEMO /);
  for (const [name, o] of Object.entries(cfg.orgs.orgs)) { assert.match(name, /^demo-/); assert.match(o.host, /\.invalid$/, 'a host that can never exist'); assert.notEqual(o.role, 'production'); }
  // a simulated org id is not a Salesforce id (15 or 18 letters and digits), so it can never be the id of a real org
  const bindings = listBindings(root);
  assert.equal(bindings.length, 2);
  for (const b of bindings) { assert.match(b.org_id, DEMO_ORG_ID); assert.ok(![15, 18].includes(b.org_id.length) && /[^A-Za-z0-9]/.test(b.org_id)); assert.match(b.principal, /\.invalid$/); }
  // every receipt names a demo ticket and a demo org, and the ones that came from an org carry the simulated org id
  let fromOrg = 0;
  for (const key of Object.values(DEMO_TICKETS)) {
    assert.match(key, /^DEMO-/);
    for (const e of listEvidence(root, key)) {
      if (e.org) assert.match(e.org, /^demo-/, `${key} ${e.id}`);
      if (e.scope?.org_id) { fromOrg += 1; assert.match(e.scope.org_id, DEMO_ORG_ID, `${key} ${e.id}`); }
    }
    for (const dec of listDecisions(root, key)) assert.match(dec.actor, /\(simulated\)$/, 'the people of the demo are named as simulated');
  }
  assert.ok(fromOrg > 20);
  assert.match(listDecisions(root, DEMO_TICKETS.held, { verb: 'deployed' })[0].note, /^DEMO: simulated/);
  // every export says DEMO: the file in the folder, the pack of the engine (by its ticket key and org), the vault copy of the console
  assert.match(readText(path.join(root, 'DEMO.md')), /^# DEMO/);
  const manifest = JSON.parse(readText(path.join(root, 'vault/tickets/DEMO-2/07-deploy-pack/demo-uat/manifest.json')));
  assert.deepEqual([manifest.ticket, manifest.org, manifest.pipeline.build_org], ['DEMO-2', 'demo-uat', 'demo-dev']);
  const written = writeProjection(root, DEMO_TICKETS.held);
  assert.equal(written.demo, true);
  assert.match(readText(path.join(root, 'vault/tickets/DEMO-2/console.md')), /^---[\s\S]*demo: true[\s\S]*# DEMO · DEMO-2[\s\S]*\*\*DEMO\.\*\* This is a demo project \(ORGTOMO-DEMO\)/);
  assert.match(JSON.parse(readText(path.join(root, 'vault/tickets/DEMO-2/console.json'))).DEMO, /ORGTOMO-DEMO/);
  // every screen carries the banner, in every language, with the same word
  const ref = encodeURIComponent(FIELD);
  const s = await serve(root);
  try {
    const pid = d.project;
    assert.equal((await s.call('/api/projects')).json.projects[0].demo, true);
    for (const lang of LANGS) {
      const W = wordsIn(lang);
      const screens = [
        todayScreen((await s.call(`/api/p/${pid}/today`)).json, W, { projects: (await s.call('/api/projects')).json.projects }),
        consoleScreen((await s.call(`/api/p/${pid}/delivery/DEMO-2`)).json, W),
        explorerScreen((await s.call(`/api/p/${pid}/explorer?org=demo-dev&ref=${ref}`)).json, W),
        welcomeScreen((await s.call(`/api/p/${pid}/onboarding`)).json, W),
        askScreen({ project: { id: pid, demo: true }, orgs: [] }, W),
      ];
      for (const tree of screens) { const banner = find(tree, (n) => /banner demo/.test(n.attrs.class || '')); assert.equal(banner.length, 1, lang); assert.match(textOf(banner[0]), /^DEMO /); }
    }
    assert.equal(find(todayScreen(todayView(root), EN, {}), (n) => /banner demo/.test(n.attrs.class || '')).length, 1);
  } finally { await s.close(); }

  // ---- the simulation answers for a demo project and for nothing else
  const sim = (env, ...args) => { const r = spawnSync(DEMO_TOOL, [...args, '--json'], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } }); return { status: r.status, out: JSON.parse(r.stdout || '{}') }; };
  const q = ['data', 'query', '--target-org', 'orgtomo-demo-dev', '--query', 'SELECT Id, IsSandbox FROM Organization LIMIT 1'];
  assert.equal(sim({ [DEMO_ROOT_ENV]: root }, ...q).out.result.records[0].Id, bindings[0].org_id);
  let r = sim({}, ...q);
  assert.deepEqual([r.status, r.out.status, r.out.name], [1, 1, 'OrgtomoDemoOnly'], 'no demo folder named: nothing is answered');
  const real = makeWorkspace({ production: null });
  try {
    r = sim({ [DEMO_ROOT_ENV]: real.root }, ...q);
    assert.deepEqual([r.status, r.out.name], [1, 'OrgtomoDemoOnly'], 'a workspace that is not a demo gets no answer');
    // ... also when somebody copies the state of a simulation into it: the mark in the layout file is what counts
    fs.cpSync(path.join(root, '.orgtomo', 'demo'), path.join(real.root, '.orgtomo', 'demo'), { recursive: true });
    r = sim({ [DEMO_ROOT_ENV]: real.root }, ...q);
    assert.deepEqual([r.status, r.out.name, r.out.result], [1, 'OrgtomoDemoOnly', null]);
    assert.match(r.out.message, /The folder it was pointed at is not a demo project, so nothing is answered\./);
    assert.equal(isDemo(real.root), false);
    assert.deepEqual(demoProblems(real.root), []);
    // a project that is not a demo never runs the simulation, also when the environment names it
    const fake = process.env.ORGTOMO_SF_BIN;
    assert.equal(withTool(real.root, () => process.env.ORGTOMO_SF_BIN), fake);
    process.env.ORGTOMO_SF_BIN = DEMO_TOOL; process.env[DEMO_ROOT_ENV] = root;
    assert.deepEqual(withTool(real.root, () => [process.env.ORGTOMO_SF_BIN, process.env[DEMO_ROOT_ENV]]), [undefined, undefined]);
    assert.equal(process.env.ORGTOMO_SF_BIN, DEMO_TOOL, 'the environment is as it was afterwards');
    process.env.ORGTOMO_SF_BIN = fake; delete process.env[DEMO_ROOT_ENV];
    // ... and a demo runs the simulation and nothing else, whatever the environment says
    assert.deepEqual(withTool(root, () => [process.env.ORGTOMO_SF_BIN, process.env[DEMO_ROOT_ENV]]), [DEMO_TOOL, root]);
    assert.equal(process.env[DEMO_ROOT_ENV], undefined);
    // the wizard cannot put real orgs into a demo
    assert.throws(() => applyOnboarding(root, goodAnswers()), code('DEMO_ONLY'));
    // and a demo is never made inside the folder of a project
    assert.throws(() => createDemo(path.join(real.root, 'try-the-demo')), code('INSIDE_WORKSPACE'));
    assert.equal(fs.existsSync(path.join(real.root, 'try-the-demo')), false);
  } finally { cleanup(real); theDemo(); }
  // the simulation has no login and no browser, and it takes deploys from the engine only in the build org
  assert.equal(sim({ [DEMO_ROOT_ENV]: root }, 'org', 'login', 'web', '--alias', 'orgtomo-demo-dev').out.name, 'OrgtomoDemoOnly');
  assert.equal(sim({ [DEMO_ROOT_ENV]: root }, 'org', 'open', '--target-org', 'orgtomo-demo-dev', '--url-only').out.name, 'OrgtomoDemoOnly');
  assert.equal(sim({ [DEMO_ROOT_ENV]: root }, 'project', 'deploy', 'start', '--target-org', 'orgtomo-demo-uat', '--source-dir', root).out.name, 'OrgtomoDemoNotBuildOrg');
  assert.equal(JSON.stringify(sim({ [DEMO_ROOT_ENV]: root }, 'org', 'display', '--target-org', 'orgtomo-demo-dev').out).toLowerCase().includes('token'), false, 'the simulation has no token to hand out');

  // ---- a demo that met anything but the simulation is reported as broken and takes no action of a person
  const copy = `${d.base}/broken`;
  fs.cpSync(root, copy, { recursive: true });
  try {
    // a copied folder gets an identity of its own first, as every copied workspace must
    adoptProject(copy);
    const st = openStore(copy).use('scope');
    st.tx(() => st.run("UPDATE bindings SET org_id = '00D000000000001AAA' WHERE org_name = 'demo-dev'"));
    assert.match(demoProblems(copy)[0], /answered with the org id 00D000000000001AAA, which the simulation never gives/);
    assert.deepEqual([projectSummary(copy).state, projectSummary(copy).reason], ['inaccessible', 'demo_broken']);
    assert.deepEqual([todayView(copy).state, todayView(copy).next.kind], ['inaccessible', 'demo_broken']);
    const sb = await serve(copy);
    try {
      const t = ticketState(copy, DEMO_TICKETS.approval);
      const res = await sb.act(projectOf(copy).projectId, { verb: 'approve', key: t.key, seen: { rev: t.rev, digest: t.await.digest } });
      assert.deepEqual([res.status, res.json.code], [400, 'DEMO_BROKEN']);
      assert.equal(ticketState(copy, t.key).status, 'awaiting_human');
    } finally { await sb.close(); }
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }

  // the command: an agent cannot make a demo, and anybody can ask whether a folder is one
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: root, env: { ...process.env, ORGTOMO_WORKSPACE: root } });
  assert.match(run('demo', `${d.base}/second`).stderr, /HUMAN_ONLY/);
  assert.equal(fs.existsSync(`${d.base}/second`), false);
  const status = JSON.parse(run('demo', 'status', root).stdout);
  assert.deepEqual([status.demo, status.usable, status.marker, status.problems], [true, true, DEMO_MARKER, []]);
  assert.throws(() => createDemo(path.join(root, 'vault')), code('NOT_EMPTY'), 'a demo is never made inside a folder that holds something');
  assert.equal(describeDemo(root).orgs.every((o) => o.simulated), true);
});

test('onboarding: the first reading reports what is visible, what was skipped and what the org restricted', async () => {
  const pick = (...starts) => Object.fromEntries(Object.entries(FREIGHT).filter(([f]) => starts.some((x) => f.startsWith(x))));
  const files = { ...pick('objects/Shipment__c/', 'classes/ShipmentRules.', 'reports/', 'layouts/'),
    'reports/Ledger.reportFolder-meta.xml': FREIGHT['reports/Freight.reportFolder-meta.xml'].replace('Freight', 'Ledger'), 'reports/Ledger/Costs.report-meta.xml': FREIGHT['reports/Freight/Open_Shipments.report-meta.xml'],
    'reports/Finance_Private.reportFolder-meta.xml': FREIGHT['reports/Freight.reportFolder-meta.xml'].replace('Freight', 'Finance_Private'), 'reports/Finance_Private/Margins.report-meta.xml': FREIGHT['reports/Freight/Open_Shipments.report-meta.xml'] };
  const ws = makeWorkspace({ production: null, overrides: { pipeline: { brain: { types: ['ApexClass', 'CustomObject', 'Report', 'Layout', 'PathAssistant'], standard_objects: [], exclude_folders: ['Finance_Private'] } } } });
  const { root } = ws;
  try {
    writeTree(ws.orgDirs['t-dev'], files);
    fakeState(ws, { list_faults: [{ type: 'Report', folder: 'Ledger', name: 'INSUFFICIENT_ACCESS', message: 'INSUFFICIENT_ACCESS: insufficient access rights on cross-reference id' }], retrieve_faults: [{ type: 'Layout', message: 'UNKNOWN_EXCEPTION: An unexpected error occurred' }], unsupported_types: { 't-dev': ['PathAssistant'] } });
    assert.equal(syncReport(root).orgs.find((o) => o.org === 'dev').state, 'never_read', 'before anything was read the report says so');
    assert.throws(() => firstSync(root, ['prod']), code('PRODUCTION_DISCONNECTED'));
    const r = firstSync(root, ['dev']);
    assert.deepEqual([r.read.map((x) => [x.org, x.status]), r.stopped, r.not_contacted], [[['dev', 'published']], null, []]);
    const by = Object.fromEntries(r.report.orgs.map((o) => [o.org, o]));
    // visible: what was listed and read, with the numbers
    assert.equal(by.dev.state, 'read_with_gaps');
    const apex = by.dev.visible.find((x) => x.type === 'ApexClass');
    assert.ok(apex.listed >= 1 && apex.read === apex.listed && apex.complete === true);
    assert.deepEqual(by.dev.visible.find((x) => x.type === 'Report'), { type: 'Report', listed: 1, read: 1, complete: false }, 'a kind that was read in part says so');
    // skipped: left out on purpose (a folder outside the scope, a kind this org does not offer, kinds the configuration does not ask for)
    const skipped = by.dev.skipped.map((x) => x.area);
    assert.ok(skipped.includes('Report: Finance_Private') && skipped.includes('PathAssistant') && skipped.includes('Flow'), JSON.stringify(skipped));
    // restricted: what the org refused to the connected user
    assert.deepEqual(by.dev.restricted.map((x) => x.area), ['Report: Ledger']);
    assert.match(by.dev.restricted[0].why, /INSUFFICIENT_ACCESS/);
    // could not be read: not known what is there, and not shown as empty
    assert.deepEqual(by.dev.failed.map((x) => x.area), ['Layout']);
    // an org that was not read says so; production is not contacted at all
    assert.equal(by.uat.state, 'never_read');
    assert.deepEqual([by.prod.state, by.prod.skipped[0].area], ['not_connected', 'the whole org']);
    assert.ok(!journalOf(ws).some((e) => e.scope.org === 't-prod' || e.scope.org === 't-uat'), 'only the chosen org was contacted');
    assert.ok(!JSON.stringify(r.report).includes('Margins'), 'what is out of scope is not named');

    // the same through the panel, and on the screen
    const s = await serve(root);
    try {
      const pid = projectOf(root).projectId;
      const state = (await s.call(`/api/p/${pid}/onboarding`)).json;
      assert.deepEqual(state.report.orgs.find((o) => o.org === 'dev').restricted.map((x) => x.area), ['Report: Ledger']);
      const text = textOf(welcomeScreen(state, EN));
      for (const word of ['Visible', 'Skipped', 'Restricted by the org', 'Could not be read', 'Report: Ledger', 'Report: Finance_Private', 'not connected', 'never read']) assert.ok(text.includes(word), word);
      const again = await s.act(pid, { verb: 'first-sync', orgs: ['uat'] });
      assert.deepEqual([again.status, again.json.result.read[0].org], [200, 'uat']);
    } finally { await s.close(); }
  } finally { cleanup(ws); }
});

test('onboarding: a missing answer or an unclear org identity is named with its fix, and no other org is contacted', async () => {
  // ---- the check itself
  assert.deepEqual(checkAnswers(goodAnswers()), { ok: true, problems: [] });
  const fixes = (a) => checkAnswers(a).problems;
  const one = (a, field) => fixes(a).filter((p) => p.field === field);
  assert.deepEqual(one(goodAnswers({ project: { name: ' ' } }), 'project.name').map((p) => [p.step, p.code]), [['project', 'missing']]);
  let p = fixes(goodAnswers({ orgs: [{ name: 'dev', alias: '', role: 'build' }, { name: 'uat', alias: 't-uat', role: '' }] }));
  assert.ok(p.some((x) => x.field === 'orgs[0].alias' && x.code === 'missing' && /Give the alias the Salesforce CLI knows "dev" by \(see: sf org list\)/.test(x.fix)));
  assert.ok(p.some((x) => x.field === 'orgs[1].role' && x.code === 'missing'));
  // an identity that is not clear: one alias for two orgs, an alias that is another org's name, one address twice, two build orgs
  const same = goodAnswers(); same.orgs[1].alias = 't-dev';
  assert.match(fixes(same).find((x) => x.code === 'ambiguous_identity').fix, /The alias "t-dev" is given to dev and uat\. One alias is one org/);
  const crossed = goodAnswers(); crossed.orgs[1].alias = 'dev';
  assert.match(fixes(crossed).find((x) => x.code === 'ambiguous_identity').fix, /The alias of "uat" is "dev", which is also the name of another org/);
  const twin = goodAnswers(); twin.orgs[1].host = twin.orgs[0].host;
  assert.match(fixes(twin).find((x) => x.code === 'ambiguous_identity').fix, /The address ".*" is given to dev and uat/);
  const twoBuilds = goodAnswers(); twoBuilds.orgs[1].role = 'build'; twoBuilds.pipeline.targets = [];
  assert.match(fixes(twoBuilds).find((x) => x.code === 'ambiguous_identity').fix, /dev and uat both have the role build/);
  assert.match(fixes(goodAnswers({ language: 'fr' })).find((x) => x.field === 'language').fix, /Use one of: en, hi, hinglish/);
  assert.equal(fixes(goodAnswers({ budget: { sf_calls: 'many' } }))[0].field, 'budget.sf_calls');
  assert.equal(checkAnswers(goodAnswers({ budget: { sf_calls: '500', browser_seconds: '', tokens: '0' } })).ok, true, 'a whole number or empty; empty is no limit');
  assert.match(fixes(goodAnswers({ first_sync: { orgs: ['prod'] } }))[0].fix, /"prod" is production\. Production is not connected/);
  // the wizard never takes a credential, and has no field for one
  const leak = goodAnswers(); leak.orgs[0].password = 'x'; leak.sfdx_auth_url = 'force://x';
  assert.deepEqual(fixes(leak).filter((x) => x.code === 'credential').map((x) => x.field).sort(), ['orgs[0].password', 'sfdx_auth_url']);
  assert.match(fixes(leak)[0].fix, /Orgtomo never takes a password or a token and never logs in for you/);
  assert.deepEqual(STEPS.flatMap((st) => st.fields.map((f) => f.id)).filter((id) => /pass|token|secret|login|auth_?url|credential/i.test(id)), ['budget.tokens'], 'the only "token" of the wizard is a number of tokens in the budget');

  const ws = makeWorkspace({ production: null });
  const { root } = ws;
  const s = await serve(root);
  try {
    const pid = projectOf(root).projectId;
    const before = Object.fromEntries(listFiles(path.join(root, 'orgtomo.config')).map((f) => [f, readText(path.join(root, 'orgtomo.config', f))]));
    const calls = journalOf(ws).length;
    // with a problem nothing is written and no org is asked, through the function and through the panel
    assert.throws(() => applyOnboarding(root, same), (e) => e.code === 'ONBOARDING_INCOMPLETE' && /The alias "t-dev" is given to dev and uat/.test(e.message));
    const fresh = path.join(root, '_new-project');
    assert.throws(() => applyOnboarding(fresh, goodAnswers({ project: { name: '' } })), code('ONBOARDING_INCOMPLETE'));
    assert.equal(fs.existsSync(fresh), false);
    const checked = await s.call(`/api/p/${pid}/onboarding/check`, { body: { answers: same } });
    assert.deepEqual([checked.status, checked.json.ok, checked.json.problems[0].code], [200, false, 'ambiguous_identity']);
    assert.equal((await s.call(`/api/p/${pid}/onboarding/preview`, { body: { answers: same } })).json.ok, false);
    const refused = await s.act(pid, { verb: 'onboarding-apply', answers: same });
    assert.deepEqual([refused.status, refused.json.code], [400, 'ONBOARDING_INCOMPLETE']);
    assert.deepEqual(Object.fromEntries(listFiles(path.join(root, 'orgtomo.config')).map((f) => [f, readText(path.join(root, 'orgtomo.config', f))])), before, 'no configuration file changed');
    assert.equal(journalOf(ws).length, calls, 'no org was contacted');
    // the screen puts each problem next to its field and all of them at the top, and has no control for a secret or a login
    const state = (await s.call(`/api/p/${pid}/onboarding`)).json;
    const tree = welcomeScreen(state, EN, { answers: same, check: checkAnswers(same) });
    assert.match(textOf(find(tree, (n) => n.attrs.role === 'alert')[0]), /1 thing\(s\) to fix\. Nothing was saved and no org was contacted\..*The alias "t-dev" is given to dev and uat/);
    assert.ok(find(tree, (n) => /field-problem/.test(n.attrs.class || '')).length >= 1);
    assert.ok(!attrsOf(tree).some((a) => ['name', 'id', 'type'].includes(a.attr) && /pass|token|secret/i.test(a.value) && a.value !== 'budget.tokens'), 'no field for a password or a token');
    assert.ok(!actionsOf(tree).some((a) => /login/i.test(JSON.stringify(a.action))), 'no control starts a login');
    assert.match(textOf(tree), /Orgtomo never asks for a password or a token and never logs in for you/);
    // the values of the form become the answers the engine checks
    const flat = { 'project.name': 'Test Co', 'org.0.name': 'dev', 'org.0.alias': 't-dev', 'org.0.role': 'build', 'org.0.host': '', 'org.1.name': '', 'org.1.alias': '', 'org.1.role': '', 'org.1.host': '', 'pipeline.build_org': 'dev', 'pipeline.autonomy': 'high', api_version: '62.0', 'host.claude-code': true, 'host.codex': false, 'conventions.author': 'Team', 'conventions.change_line_required': true, 'conventions.class_header_required': false, language: 'hinglish', 'budget.sf_calls': '300', 'budget.browser_seconds': '', 'budget.tokens': '', 'sync.dev': true };
    const made = answersFrom(flat);
    assert.deepEqual([made.orgs.length, made.hosts, made.language, made.budget.sf_calls, made.first_sync.orgs, made.conventions.class_header_required], [1, ['claude-code'], 'hinglish', '300', ['dev'], false]);
    assert.equal(checkAnswers(made).ok, true);

    // ---- an identity that turns out unclear when the org answers: the reading stops there, and the next org is not contacted
    fakeState(ws, { production: ['t-prod', 't-dev'] });
    const r = firstSync(root, ['dev', 'uat']);
    assert.deepEqual([r.read, r.stopped.org, r.stopped.code, r.not_contacted], [[], 'dev', 'ROLE_MISMATCH', ['uat']]);
    assert.match(r.stopped.fix, /"dev" says it is not a sandbox\. If it is production, give it the role production/);
    assert.ok(!journalOf(ws).some((e) => e.scope.org === 't-uat'), 'the org after the unclear one was not contacted');
    const shown = textOf(welcomeScreen(state, EN, { sync: r }));
    assert.match(shown, /The reading stopped at "dev"\..*Not contacted after that: uat\./);
    fakeState(ws, { production: ['t-prod'] });

    // ---- complete answers: a preview lists the reads and the writes, a new folder is set up, an existing one is changed value by value
    const preview = previewOnboarding(root, goodAnswers({ first_sync: { orgs: ['dev'] } }));
    assert.deepEqual([preview.ok, preview.reads.map((x) => x.org), preview.skipped.map((x) => `${x.org}: ${x.why}`)], [true, ['dev'], ['uat: not chosen for the first reading', 'prod: production is not connected']]);
    assert.ok(preview.never.includes('passwords, tokens or login links') && preview.writes.includes('orgtomo.config/orgs.yaml'));
    const created = applyOnboarding(fresh, goodAnswers({ project: { name: 'Second Co' }, language: 'hi', budget: { sf_calls: '250', browser_seconds: '', tokens: '' } }));
    assert.equal(created.created, true);
    const cfg2 = loadConfig(fresh);
    assert.deepEqual([cfg2.orgs.company, cfg2.features.language.default, cfg2.pipeline.budget.per_ticket.sf_calls, cfg2.pipeline.build_org, cfg2.pipeline.targets.map((x) => x.org)], ['Second Co', 'hi', 250, 'dev', ['uat', 'prod']]);
    const changed = await s.act(pid, { verb: 'onboarding-apply', answers: goodAnswers({ language: 'hinglish', pipeline: { build_org: 'dev', targets: [{ org: 'uat', tool: 'git-cli', retest: true }], autonomy: 'high' } }) });
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    const cfg1 = loadConfig(root);
    assert.deepEqual([cfg1.features.language.default, cfg1.pipeline.autonomy, cfg1.pipeline.targets], ['hinglish', 'high', [{ org: 'uat', tool: 'git-cli', retest: true }]]);
  } finally { await s.close(); cleanup(ws); }
});

// ------------------------------------------------------------------ today, and several projects on one machine

test('today: five projects keep five separate summaries, and a ticket key that they share opens only in the selected one', async () => {
  const first = makeWorkspace({ company: 'Client 1', production: null });
  const all = [first];
  for (let i = 2; i <= 5; i++) all.push(makeWorkspace({ company: `Client ${i}`, production: null, home: first.home }));
  const pid = [];
  try {
    all.forEach((ws, i) => {
      use(ws);
      const n = i + 1;
      pid.push(projectOf(ws.root).projectId);
      // the same key in every project, with a title of its own; project n holds n tickets
      plainTicket(ws, 'S-1', { title: `QQ-${n}-title of the first ticket`, criterion: `QQ-${n}-criterion` });
      for (let k = 2; k <= n; k++) plainTicket(ws, `S-${k}`, { title: `QQ-${n}-ticket ${k}` });
      if (n === 3) T.block(ws.root, ws.cfg, 'S-2', { reason: 'QQ-3-reason: the owner of the requirement has to decide which of two readings is meant.', kind: 'customer_decision' });
    });
    use(first);
    assert.equal(new Set(pid).size, 5);
    const s = await serve(first.root);
    try {
      const list = (await s.call('/api/projects')).json;
      assert.equal(list.current, pid[0]);
      assert.equal(list.projects.length, 5);
      const by = Object.fromEntries(list.projects.map((p) => [p.id, p]));
      pid.forEach((id, i) => { assert.deepEqual([by[id].label, by[id].state, by[id].counts.tickets, by[id].counts.blocked, by[id].counts.working], [`Client ${i + 1}`, 'ready', i + 1, i === 2 ? 1 : 0, i === 2 ? 2 : i + 1]); });
      // the list holds numbers and states only: no ticket key, no title and no reason of any project
      assert.ok(!/QQ-|S-[0-9]/.test(JSON.stringify(list)), 'no ticket and no text of a project is in the list');
      assert.deepEqual(projectList(first.root).projects.map((p) => p.id).sort(), [...pid].sort());

      for (const [i, id] of pid.entries()) {
        const n = i + 1;
        // the same key opens the ticket of the selected project, and only that one
        const one = (await s.call(`/api/p/${id}/delivery/S-1`)).json;
        assert.deepEqual([one.project.id, one.ticket.title, one.acceptance[0].text], [id, `QQ-${n}-title of the first ticket`, `QQ-${n}-criterion`]);
        const today = (await s.call(`/api/p/${id}/today`)).json;
        const tickets = (await s.call(`/api/p/${id}/tickets`)).json;
        assert.equal(tickets.length, n);
        const text = JSON.stringify([one, today, tickets]);
        for (const [j, other] of pid.entries()) if (j !== i) assert.ok(!text.includes(`QQ-${j + 1}-`) && !text.includes(other) && !text.includes(`Client ${j + 1}`), `nothing of project ${j + 1} is in an answer about project ${n}`);
        assert.equal(today.project.id, id);
      }
      // a ticket that only another project has is not found here
      const none = await s.call(`/api/p/${pid[0]}/delivery/S-5`);
      assert.deepEqual([none.status, none.json.code], [400, 'NO_TICKET']);
      // a project is named by its id: a label, a made-up id and a folder give nothing
      for (const bad of ['Client%202', 'prj_0000000000000000', encodeURIComponent(all[1].root)]) { const r = await s.call(`/api/p/${bad}/today`); assert.deepEqual([r.status, r.json.code], [400, 'NO_PROJECT'], bad); }

      // what a person does in one project changes that project only
      const t2 = ticketState(all[1].root, 'S-1');
      const held = await s.act(pid[1], { verb: 'hold', key: 'S-1', seen: { rev: t2.rev } });
      assert.equal(held.status, 200, JSON.stringify(held.json));
      assert.deepEqual(all.map((ws) => ticketState(ws.root, 'S-1').status), ['running', 'hold', 'running', 'running', 'running']);

      // a project that cannot be read says so, and the other four are as they were
      const layout = path.join(all[4].root, '.orgtomo', 'layout.json');
      const was = fs.readFileSync(layout, 'utf8');
      fs.writeFileSync(layout, JSON.stringify({ layout: 99 }));
      const again = (await s.call('/api/projects')).json;
      const by2 = Object.fromEntries(again.projects.map((p) => [p.id, p]));
      assert.deepEqual([by2[pid[4]].state, by2[pid[4]].reason, by2[pid[4]].counts, by2[pid[4]].readable], ['inaccessible', 'unknown_layout', undefined, false], 'unreadable is not "empty" and has no numbers');
      for (const id of pid.slice(0, 4)) assert.deepEqual(by2[id].counts.tickets, by[id].counts.tickets);
      const closed = await s.call(`/api/p/${pid[4]}/today`);
      assert.deepEqual([closed.status, closed.json.code], [400, 'PROJECT_UNREADABLE']);
      fs.writeFileSync(layout, was);
      // the table of projects on the screen: one line each, the selected one marked, a control with a name for the ones that can be read
      const table = projectTable(again.projects, pid[0], EN);
      assert.equal(find(table, (n) => n.tag === 'tr').length, 6);
      assert.deepEqual(actionsOf(table).map((a) => a.action.project).sort(), pid.slice(1, 4).sort());
      assert.match(textOf(find(table, (n) => n.tag === 'tr').find((row) => textOf(row).includes(pid[4]))), /Cannot be reached its layout is not known to this version unknown unknown unknown unknown unknown$/);
      assert.ok(actionsOf(table).every((a) => a.name.startsWith('Select project prj_')));
    } finally { await s.close(); }
  } finally { for (const ws of all.slice(1)) cleanup(ws); cleanup(first); }
});

test('today: nothing of another project is in a notice, in the page state or in what the browser stores, and an action of a person needs the token, the origin of the panel and the source ui', async () => {
  // ---- the page: state and storage are kept by project id
  const A = 'prj_aaaaaaaaaaaaaaaa';
  const Bp = 'prj_bbbbbbbbbbbbbbbb';
  assert.equal(storageKey(A, 'explore'), `orgtomo:${A}:explore`);
  assert.throws(() => storageKey('', 'explore'), /belongs to a project/);
  assert.throws(() => storageKey('Client 2', 'explore'), /belongs to a project/);
  assert.throws(() => storageKey(A, 'Not A Name'), /lowercase/);
  const storage = fakeStorage();
  const a = projectStore(storage, A);
  const b = projectStore(storage, Bp);
  a.set('explore', { org: 'dev', ref: 'CustomField:Case.Secret__c' });
  b.set('explore', { org: 'uat' });
  b.set('tab', 'pack');
  assert.ok(storage.keys().every((k) => k.startsWith(`orgtomo:${A}:`) || k.startsWith(`orgtomo:${Bp}:`)), 'every key carries a project id');
  assert.deepEqual([a.get('explore').ref, b.get('explore'), a.get('tab', 'none'), a.names(), b.names()], ['CustomField:Case.Secret__c', { org: 'uat' }, 'none', ['explore'], ['explore', 'tab']]);
  assert.throws(() => projectStore(storage, 'everything'), /belongs to a project/);
  // selecting another project starts from nothing; a late answer or notice for the project before is dropped
  let page = selectProject(emptyPage(), A);
  assert.equal(accept(page, A, 'today', { tickets: ['S-1 of A'] }), true);
  assert.equal(notify(page, A, 'S-1 of A was approved'), true);
  page = selectProject(page, Bp);
  assert.deepEqual([page.project, page.views, page.notices], [Bp, {}, []]);
  assert.equal(accept(page, A, 'today', { tickets: ['late answer of A'] }), false);
  assert.equal(notify(page, A, 'late notice of A'), false);
  assert.equal(notify(page, null, 'a notice without a project'), false);
  assert.equal(notify(page, Bp, 'S-1 of B is on hold'), true);
  assert.ok(!JSON.stringify(page).includes('of A'));
  assert.deepEqual(noticesOf(page).map((n) => n.text), ['S-1 of B is on hold']);
  // the page of the workbench stores nothing but through these keys, and the token is the one value outside them
  for (const f of fs.readdirSync(UI_DIR).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(UI_DIR, f), 'utf8');
    assert.ok(!/localStorage|indexedDB|document\.cookie|caches\./.test(src), `${f} keeps nothing in a store that outlives the tab`);
    if (f !== 'dom.js' && f !== 'store.js') assert.ok(!/sessionStorage\.(setItem|getItem)/.test(src), `${f} reads and writes the storage through store.js only`);
  }
  assert.deepEqual([...fs.readFileSync(path.join(UI_DIR, 'dom.js'), 'utf8').matchAll(/sessionStorage\.\w+\('([^']+)'/g)].map((m) => m[1]), ['orgtomo-token', 'orgtomo-token']);

  // ---- the server: who may act
  const ws = makeWorkspace({ production: null });
  const { root, cfg } = ws;
  const s = await serve(root);
  try {
    const pid = projectOf(root).projectId;
    plainTicket(ws, 'HA-1');
    T.block(root, cfg, 'HA-1', { reason: 'The login of the sandbox ran out and has to be renewed by a person.', kind: 'infra' });
    const seen = () => ({ rev: ticketState(root, 'HA-1').rev });
    const body = () => ({ verb: 'resume', key: 'HA-1', note: 'logged in again', seen: seen(), source: 'terminal' });
    const post = (headers, extra = {}) => s.call(`/api/p/${pid}/human`, { body: body(), headers, ...extra });
    assert.equal((await post({ origin: s.origin }, { token: null })).status, 401, 'no token');
    assert.equal((await post({ origin: s.origin }, { token: 'wrong-token-0123456789012' })).status, 401, 'a wrong token');
    let r = await post({});
    assert.deepEqual([r.status, r.json.code], [403, 'BAD_ORIGIN'], 'no origin: not the page of the panel');
    for (const origin of ['https://evil.example', 'http://127.0.0.1:1', `http://127.0.0.1:${s.port}.evil.example`, 'null']) { r = await post({ origin }); assert.deepEqual([r.status, r.json.code], [403, 'BAD_ORIGIN'], origin); }
    r = await s.call(`/api/p/${pid}/human`, { raw: JSON.stringify(body()), headers: { origin: s.origin, 'content-type': 'text/plain' } });
    assert.deepEqual([r.status, r.json.code], [415, 'BAD_TYPE'], 'a form of another page cannot send JSON');
    assert.equal(ticketState(root, 'HA-1').status, 'blocked', 'nothing happened so far');
    r = await s.act(pid, { verb: 'make-it-so', key: 'HA-1', seen: seen() });
    assert.deepEqual([r.status, r.json.code], [400, 'UNKNOWN_ACTION']);
    assert.ok(HUMAN_VERBS.includes('resume') && !HUMAN_VERBS.includes('config') && !HUMAN_VERBS.includes('sync'));
    // with all three the action is taken, and the engine records the source ui whatever the request said
    r = await post({ origin: s.origin });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(ticketState(root, 'HA-1').status, 'running');
    const log = fs.readFileSync(path.join(root, '.orgtomo/state/approvals.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
    assert.deepEqual([log.verb, log.source, log.key], ['unblock', 'ui', 'HA-1']);
    // reading needs the token too, on every route of the workbench
    for (const p of ['/api/projects', `/api/p/${pid}/today`, `/api/p/${pid}/delivery/HA-1`, `/api/p/${pid}/explorer`, `/api/p/${pid}/words`, `/api/p/${pid}/onboarding`, '/api/ask?q=x']) assert.equal((await s.call(p, { token: null })).status, 401, p);
    assert.equal((await s.call(`/api/p/${pid}/onboarding/check`, { body: { answers: {} }, token: null })).status, 401);
  } finally { await s.close(); cleanup(ws); }
});

test('today: resume state, decisions, blocked work, jobs, stale facts, cost and the next safe action; a paused sign-in does not hide other work; a cost nobody recorded is never a number', async () => {
  const ws = makeWorkspace({ production: null });
  const { root, cfg } = ws;
  try {
    // ---- empty: said in words, with what to do
    let view = todayView(root);
    assert.deepEqual([view.state, view.next.kind, view.resume, view.decisions, view.blocked], ['empty', 'none', [], [], []]);
    assert.match(textOf(todayScreen(view, EN)), /No ticket yet.*A ticket starts in your coding tool/);
    // facts that were never read are "unknown", never "fresh"
    assert.deepEqual(view.stale.filter((x) => x.org === 'dev').map((x) => [x.what, x.state, x.as_of]), [['map', 'unknown', null], ['snapshot', 'unknown', null], ['identity', 'unknown', null]]);
    assert.match(textOf(todayScreen(view, EN)), /never read/);
    assert.deepEqual(view.production, [{ org: 'prod', access: 'disconnected' }]);

    plainTicket(ws, 'R-1', { title: 'A ticket the team works on' });
    plainTicket(ws, 'H-1', { title: 'A ticket on hold' });
    T.human.hold(root, cfg, 'H-1', {});
    plainTicket(ws, 'B-1', { title: 'A blocked ticket' });
    T.block(root, cfg, 'B-1', { reason: 'The owner of the requirement has to decide which of the two readings is meant.', kind: 'customer_decision' });
    // a browser job that waits for a sign-in, next to a job that runs
    const paused = startJob(root, { ticket: 'R-1', kind: 'ui-journey', org: 'dev', detail: { run: 'run_1', journey: 'case-save', persona: 'agent' } });
    setJob(root, paused.id, 'awaiting_login', { detail: { reason: 'MFA_REQUIRED', needs_human: true, human_cleared: null, paused_at: '2026-12-01T10:00:00.000Z' } });
    const running = startJob(root, { ticket: 'R-1', kind: 'snapshot', org: 'dev' });
    view = todayView(root);
    assert.equal(view.state, 'ready');
    assert.deepEqual(view.resume.map((r) => [r.key, r.status, r.by]), [['H-1', 'hold', 'human'], ['R-1', 'running', 'team']]);
    assert.deepEqual(view.blocked.map((x) => [x.key, x.block_kind]), [['B-1', 'customer_decision']]);
    assert.deepEqual([view.jobs.paused.map((j) => j.job), view.jobs.going_on.map((j) => j.job), view.going_on], [[paused.id], [running.id], { tickets: 1, jobs: 1 }]);
    assert.deepEqual(view.next, { kind: 'unblock', ticket: 'B-1', block_kind: 'customer_decision' });
    let text = textOf(todayScreen(view, EN));
    assert.match(text, /1 job\(s\) wait for a sign-in/);
    assert.match(text, /A job that waits for a sign-in holds up only itself\. Going on meanwhile: 1 ticket\(s\), 1 job\(s\)\./);
    assert.ok(text.includes(running.id) && text.includes('A ticket the team works on') && text.includes('the owner of the requirement has to decide'), 'the work that goes on and the blocked ticket are on the same screen as the paused job');
    assert.match(text, /B-1 is blocked\. Read the reason, fix it, then let the team go on\./);

    // ---- cost: not recorded is a state, never zero and never a guess
    assert.deepEqual(view.cost, { state: 'not_recorded' });
    assert.deepEqual(notRecorded(), { recorded: false });
    const costCard = (vw) => textOf(find(todayScreen(vw, EN), (n) => n.tag === 'section' && textOf(n).startsWith('Cost so far'))[0]);
    assert.equal(costCard(view), 'Cost so far not recorded Nothing was counted for this project. That is not zero: the cost is not known.');
    assert.ok(!/[0-9]/.test(costCard(view)), 'no number stands in for a cost that was not recorded');
    assert.deepEqual(todayView(root, { usage: () => ({ recorded: false, metrics: [{ id: 'sf_calls', value: 5 }] }) }).cost, { state: 'not_recorded' }, 'numbers of an answer that is not a record are not shown');
    assert.deepEqual(todayView(root, { usage: () => null }).cost, { state: 'not_recorded' });
    assert.equal(todayView(root, { usage: () => { throw new Error('the usage table cannot be read'); } }).cost.state, 'inaccessible');
    const usage = () => ({ recorded: true, since: '2026-12-01T00:00:00.000Z', metrics: [{ id: 'sf_calls', value: 12, unit: 'calls' }, { id: 'tokens', value: null }, { id: 'browser_seconds', value: 'not measured' }], budget: { sf_calls: { limit: 100, left: 88 } } });
    const counted = todayView(root, { usage });
    assert.deepEqual(counted.cost.metrics, [{ id: 'sf_calls', unit: 'calls', value: 12, state: 'recorded' }, { id: 'tokens', unit: '', value: null, state: 'not_recorded' }, { id: 'browser_seconds', unit: '', value: null, state: 'not_recorded' }]);
    assert.match(costCard(counted), /sf_calls 12 calls tokens not recorded browser_seconds not recorded/);
    const s = await serve(root, { usage });
    try { assert.equal((await s.call(`/api/p/${projectOf(root).projectId}/today`)).json.cost.state, 'recorded'); } finally { await s.close(); }

    // ---- stale facts: a source file that changed after the map was built
    B.buildBrain(root, cfg, 'dev');
    assert.deepEqual(todayView(root).stale.find((x) => x.org === 'dev' && x.what === 'map').state, 'fresh');
    fs.appendFileSync(path.join(root, 'source/dev/force-app/main/default/classes/CaseService.cls'), '\n// changed after the map was built\n');
    const stale = todayView(root).stale.find((x) => x.org === 'dev' && x.what === 'map');
    assert.deepEqual([stale.state, stale.count, stale.examples, stale.fix], ['stale', 1, ['ApexClass:CaseService'], 'orgtomo brain build dev']);
    T.human.resume(root, cfg, 'B-1', { note: 'decided' });
    assert.deepEqual(todayView(root).next, { kind: 'sign_in', job: paused.id, org: 'dev' }, 'with nothing blocked the paused sign-in is next');
    setJob(root, paused.id, 'failed');
    assert.deepEqual(todayView(root).next, { kind: 'refresh', org: 'dev', command: 'orgtomo brain build dev' });

    // ---- a broken configuration: said as a problem, and it is the first thing to fix
    const pipeline = path.join(root, 'orgtomo.config', 'pipeline.yaml');
    const was = fs.readFileSync(pipeline, 'utf8');
    fs.writeFileSync(pipeline, was.replace(/^build_org: .*$/m, 'build_org: nowhere'));
    view = todayView(root);
    assert.deepEqual([view.state, view.next.kind, view.stale], ['degraded', 'fix_config', []]);
    const alert = find(todayScreen(view, EN), (n) => n.attrs.role === 'alert');
    assert.match(textOf(alert[0]), /The configuration has problems\. Nothing runs until they are fixed\..*build_org "nowhere" is not in orgs\.yaml/);
    // ... also when a file is not even valid: the screen says which problem, and shows no ticket as if all were well
    fs.writeFileSync(pipeline, `${was}\nbuild_org: twice\n`);
    view = todayView(root);
    assert.deepEqual([view.state, view.next, view.cost, view.counts.tickets], ['degraded', { kind: 'fix_config', count: 1 }, { state: 'not_recorded' }, null]);
    assert.match(view.problems.config[0], /A file under orgtomo\.config\/ cannot be read: pipeline\.yaml cannot be read as YAML \(Map keys must be unique/);
    assert.deepEqual([safeProblems(todayScreen(view, EN)), a11yProblems(todayScreen(view, EN))], [[], []]);
    fs.writeFileSync(pipeline, was);
  } finally { cleanup(ws); }

  // ---- no permission: a person who is not an approver sees the decision and gets no control for it
  const d = theDemo();
  setConfigValue(d.root, 'pipeline', 'approvers', ['somebody.else']);
  const s = await serve(d.root);
  try {
    const view = todayView(d.root);
    const dec = view.decisions.find((x) => x.key === DEMO_TICKETS.approval);
    assert.deepEqual([dec.kind, dec.can_act, dec.why_not], ['approval', false, 'not_approver']);
    assert.match(textOf(todayScreen(view, EN)), /are not on the list of people who approve "Plan"\. You can read everything; the decision is for an approver\./);
    const con = deliveryView(d.root, DEMO_TICKETS.approval);
    assert.deepEqual(con.action, { verb: null, why: 'not_approver', stage: 'plan' });
    assert.ok(!actionsOf(consoleScreen(con, EN)).some((a) => a.action.verb === 'approve' || a.action.verb === 'reject'));
    const res = await s.act(d.project, { verb: 'approve', key: DEMO_TICKETS.approval, seen: con.seen });
    assert.deepEqual([res.status, res.json.code], [400, 'NOT_APPROVER'], 'and the engine refuses it too');
    assert.equal(ticketState(d.root, DEMO_TICKETS.approval).status, 'awaiting_human');
  } finally { await s.close(); setConfigValue(d.root, 'pipeline', 'approvers', null); }
  assert.equal(todayView(d.root).decisions.find((x) => x.key === DEMO_TICKETS.approval).can_act, true);
  // the demo itself: two decisions wait, one ticket is blocked on a login, and the oldest decision is next
  const view = todayView(d.root);
  assert.deepEqual(view.decisions.map((x) => [x.key, x.kind]), [['DEMO-2', 'parity_hold'], ['DEMO-3', 'approval']]);
  assert.deepEqual([view.blocked[0].key, view.blocked[0].block_kind, view.next], ['DEMO-4', 'infra', { kind: 'decide', ticket: 'DEMO-2', decision: 'parity_hold' }]);

  // ---- loading and "could not be loaded again" are states of their own
  assert.deepEqual([loadingBox(EN).attrs.role, textOf(loadingBox(EN))], ['status', 'Loading…']);
  const old = staleBox(EN, { at: '2026-12-01T10:00:00.000Z', message: 'The panel cannot reach the engine.' });
  assert.equal(old.attrs.role, 'alert');
  assert.ok(/banner bad/.test(old.attrs.class) && !/good/.test(old.attrs.class), 'a failed load never looks like a good one');
  assert.match(textOf(old), /This is not the current state\. The panel could not load this screen again\. What you see was loaded at 2026-12-01 10:00 UTC\. The panel cannot reach the engine\./);
  assert.deepEqual(actionsOf(old).map((a) => [a.action.do, a.name]), [['reload', 'Try again']]);
});

// ------------------------------------------------------------------ the field and save explorer

test('explorer: a field shows who reads it, who writes it, who may see or edit it, from which file and line, and what was seen; the test org runs another active flow version', async () => {
  const d = theDemo();
  const s = await serve(d.root);
  try {
    const pid = d.project;
    const ref = encodeURIComponent(FIELD);
    // search by keyboard: a field with a name, Enter searches, and the answer says how many matched
    const empty = (await s.call(`/api/p/${pid}/explorer?org=demo-dev`)).json;
    assert.deepEqual([empty.built, empty.component], [true, null]);
    const found = (await s.call(`/api/p/${pid}/explorer/find?org=demo-dev&q=follow%20up`)).json;
    assert.ok(found.items.some((i) => i.ref === FIELD) && found.total >= found.shown && found.not_shown === found.total - found.shown);
    const start = explorerScreen(empty, EN, { q: 'follow up', found });
    const box = find(start, (n) => n.tag === 'input' && n.attrs.id === 'explore-q')[0];
    assert.deepEqual(box.attrs.on.keydown, { do: 'find', value_from: { q: 'explore-q' }, on_key: 'Enter' });
    assert.ok(find(start, (n) => n.tag === 'a' && n.attrs.href === `#/explore/${pid}/demo-dev/${ref}`).length === 1, 'a result is a link to the component');
    assert.match(textOf(start), new RegExp(`Showing ${found.shown} of ${found.total} match\\(es\\)\\.`));

    // ---- the field in the build org
    const dev = (await s.call(`/api/p/${pid}/explorer?org=demo-dev&ref=${ref}`)).json;
    assert.deepEqual([dev.org, dev.from, dev.component.ref, dev.component.type], ['demo-dev', 'local source tree', FIELD, 'CustomField']);
    const by = (relation) => dev.rows.filter((r) => r.relation === relation).map((r) => `${r.other} ${r.label}`).sort();
    assert.deepEqual(by('writes'), ['ApexClass:CaseFollowUpService MAY_WRITE']);
    assert.deepEqual(by('reads'), ['ApexClass:CaseFollowUpService QUERIES', 'ApexClass:CaseFollowUpServiceTest READS', `Flow:${FLOW} READS`, 'ValidationRule:Case.Require_Follow_Up_Reason READS']);
    // where it is known from: the file and the line
    const writer = dev.rows.find((r) => r.relation === 'writes');
    assert.equal(writer.known_from, 'file');
    assert.match(writer.where[0].file, /classes\/CaseFollowUpService\.cls$/);
    const line = fs.readFileSync(path.join(d.root, writer.where[0].file), 'utf8').split('\n')[writer.where[0].line - 1];
    assert.match(line, /Follow_Up_Reason__c = 'Auto'/, 'the line the answer names is the line that writes the field');
    // who may see or edit it
    assert.deepEqual(dev.access.grants.map((g) => [g.by, g.rights]), [['PermissionSet:Support_Agent', ['read', 'edit']], ['PermissionSet:Support_Viewer', ['read']]]);
    assert.equal(dev.access.note, 'no_persona');
    // what may run on a save (nobody saw it), and what was seen (with the receipt)
    assert.deepEqual(dev.save.steps.flatMap((st) => st.items.map((i) => i.ref)), ['ApexTrigger:CaseTrigger', 'ValidationRule:Case.Require_Follow_Up_Reason', `Flow:${FLOW}`]);
    assert.equal(dev.save.label, 'CANDIDATE');
    assert.deepEqual(dev.ran.events.map((e) => [e.kind, e.run, e.detail.value, e.backed, e.ticket]), [['value_observed', 'DEMO-1:repro', 'Auto', true, 'DEMO-1'], ['value_observed', 'DEMO-1:test', null, true, 'DEMO-1']]);
    for (const e of dev.ran.events) assert.equal(verifyReceipt(d.root, 'DEMO-1', e.receipt).ok, true);
    assert.ok(dev.timeline.length >= 1 && dev.timeline[0].snapshot);
    const screen = explorerScreen(dev, EN);
    const text = textOf(screen);
    for (const part of ['ApexClass:CaseFollowUpService writes CustomField:Case.Follow_Up_Reason__c', 'MAY_WRITE', 'proven: seen at a file and line', 'Who may see or edit it', 'What happens on a save', 'Nobody saw it run', 'a value was read', 'Timeline of this component', 'What the map cannot know']) assert.ok(text.includes(part), part);

    // ---- the same field in the test org, as the org itself said: another version of the flow is the active one
    assert.deepEqual(dev.versions.map((x) => [x.flow, x.label, x.active.number, x.latest_is_active]), [[FLOW, 'ACTIVE_3', 3, true]]);
    const uat = (await s.call(`/api/p/${pid}/explorer?org=demo-uat&ref=${ref}&snapshot=head`)).json;
    assert.deepEqual([uat.org, uat.from, uat.rows.find((r) => r.relation === 'writes').known_from], ['demo-uat', 'snapshot', 'org']);
    assert.deepEqual(uat.versions.map((x) => [x.flow, x.label, x.active.number, x.latest.number, x.latest.status, x.latest_is_active]), [[FLOW, 'ACTIVE_2', 2, 3, 'Draft', false]]);
    assert.match(textOf(explorerScreen(uat, EN)), /Case_AfterSave_Notify_Owner 2 \(Active\) 3 \(Draft\) ACTIVE_2 the latest version is not the active one/);
    // the switch of org is a control with a name; the choice goes to the engine as the org of the question
    const orgSwitch = find(screen, (n) => n.tag === 'select' && n.attrs.id === 'explore-org')[0];
    assert.deepEqual(find(orgSwitch, (n) => n.tag === 'option').map((o) => o.attrs.value), ['demo-dev', 'demo-uat']);
    assert.equal(orgSwitch.attrs.on.change.do, 'explore');

    // ---- the difference between the two orgs, and between two readings of one org
    const diff = (await s.call(`/api/p/${pid}/explorer/diff?ref=${ref}&a=demo-dev@head&b=demo-uat@head`)).json;
    assert.deepEqual([diff.comparable, diff.same, diff.only_a.length, diff.only_b.length, diff.flows], [true, 7, 0, 0, [{ flow: FLOW, a: { known: true, label: 'ACTIVE_3', active: 3, latest: 3, latest_status: 'Active' }, b: { known: true, label: 'ACTIVE_2', active: 2, latest: 3, latest_status: 'Draft' }, differs: true }]]);
    assert.match(textOf(explorerScreen(dev, EN, { diff })), /7 link\(s\) are the same\. Only in demo-dev @ head: 0\. Only in demo-uat @ head: 0\. Different: 0\..*active 3, latest 3 Active ACTIVE_3 active 2, latest 3 Draft ACTIVE_2 yes/);
    const flowDiff = explorerDiff(d.root, { ref: `Flow:${FLOW}`, a: 'demo-dev@local', b: 'demo-uat@head' });
    assert.deepEqual([flowDiff.a.state, flowDiff.b.state, flowDiff.flows[0].differs], ['present', 'present', true]);
    const gone = explorerDiff(d.root, { ref: 'ApexClass:NotThere', a: 'demo-dev', b: 'demo-uat' });
    assert.deepEqual([gone.comparable, gone.a.state, gone.b.state], [false, 'not_in_map', 'not_in_map'], 'a side that cannot be compared says why');
  } finally { await s.close(); }
});

test('explorer: a filtered or partial list says so with the numbers, the picture and the table hold the same evidence for keyboard and screen reader, and the blind spots are always there', () => {
  const d = theDemo();
  const { root } = d;
  // ---- numbers: what the map holds, what matches, what is on the screen
  const all = explorerView(root, { org: 'demo-dev', ref: FIELD });
  assert.deepEqual([all.counts.held, all.counts.read, all.counts.matching, all.counts.shown, all.counts.filtered_out, all.counts.not_shown, all.counts.partial], [7, 7, 7, 7, 0, 0, false]);
  const some = explorerView(root, { org: 'demo-dev', ref: FIELD, relation: 'reads', limit: 1 });
  assert.deepEqual([some.rows.length, some.counts.held, some.counts.matching, some.counts.shown, some.counts.filtered_out, some.counts.not_shown], [1, 7, 4, 1, 3, 3]);
  assert.equal(countsText(some.counts, EN), 'The map holds 7 link(s) for this component; 7 were read. 1 of 4 matching link(s) are shown. 3 link(s) are hidden by the filter. 3 more matching link(s) are not on the screen.');
  const shown = explorerScreen(some, EN);
  assert.equal(textOf(find(shown, (n) => /counts/.test(n.attrs.class || ''))[0]), countsText(some.counts, EN));
  assert.equal(actionsOf(shown).find((a) => a.action.patch?.limit).name, 'Show 3 more');
  const altOf = (tree) => find(tree, (n) => n.tag === 'desc')[0].kids.join(' ');
  assert.match(altOf(shown), /1 of 4 matching link\(s\) are shown\. 3 link\(s\) are hidden by the filter\./, 'the text alternative of the picture carries the same numbers');
  // a list the map could not hand out whole, and links that do not run, are said with their numbers too
  assert.equal(countsText({ held: 120, read: 100, matching: 100, shown: 40, filtered_out: 0, not_shown: 60, partial: true, not_read: 20, not_running: 3 }, EN),
    'The map holds 120 link(s) for this component; 100 were read. 40 of 100 matching link(s) are shown. 60 more matching link(s) are not on the screen. The list is not complete: 20 link(s) the map holds were not read. 3 link(s) belong to a version that does not run.');
  const none = explorerView(root, { org: 'demo-dev', ref: FIELD, relation: 'tests' });
  assert.deepEqual([none.rows, none.counts.filtered_out], [[], 7]);
  assert.match(textOf(explorerScreen(none, EN)), /0 of 0 matching link\(s\) are shown\. 7 link\(s\) are hidden by the filter\..*No link is on the screen\. Read the numbers above and the blind spots below before you conclude anything\./);

  // ---- the picture and the table: one row of the answer, one box, one line, the same words
  for (const view of [all, some, explorerView(root, { org: 'demo-uat', ref: FIELD, snapshot: 'head' }), explorerView(root, { org: 'demo-dev', ref: `ApexClass:CaseFollowUpService` })]) {
    const picture = pictureOf(view, EN);
    const table = tableOf(view, EN);
    const boxes = find(picture, (n) => n.attrs['data-row']);
    const lines = find(table, (n) => n.tag === 'tr' && n.attrs['data-row']);
    assert.deepEqual(boxes.map((b) => b.attrs['data-row']).sort(), view.rows.map((r) => r.id).sort());
    assert.deepEqual(lines.map((l) => l.attrs['data-row']), view.rows.map((r) => r.id), 'the table has every row, in the order of the answer');
    for (const r of view.rows) {
      const w = rowWords(r, view.component.ref, EN);
      const box = boxes.find((b) => b.attrs['data-row'] === r.id);
      const line = textOf(lines.find((l) => l.attrs['data-row'] === r.id));
      // a box is a control: it has a role, a place in the tab order, a full name, and Enter opens the component
      assert.deepEqual([box.attrs.role, box.attrs.tabindex, box.attrs['aria-label'], box.attrs.on.click.do], ['button', '0', rowName(w), 'go']);
      assert.equal(box.attrs.on.click.to, `#/explore/${view.project.id}/${encodeURIComponent(view.org)}/${encodeURIComponent(r.other)}`);
      // the name of the box and the line of the table say the same: what, the label, how sure, whether it runs, where from
      for (const part of [w.sentence, w.label, w.confidence, w.runs, w.from]) { assert.ok(box.attrs['aria-label'].includes(part), `${r.id} box: ${part}`); assert.ok(line.includes(part), `${r.id} line: ${part}`); }
      for (const place of r.where.filter((x) => x.file)) { assert.ok(box.attrs['aria-label'].includes(`${place.file}:${place.line}`)); assert.ok(line.includes(`${place.file}:${place.line}`)); }
      if (r.rights) { assert.ok(box.attrs['aria-label'].includes(r.rights.join(', '))); assert.ok(line.includes(r.rights.join(', '))); }
      // the kind of link is written on the box: it is not told by a colour alone
      assert.ok(textOf(box).includes(w.relation) && textOf(box).includes(r.label));
    }
    assert.equal(picture.attrs.role, 'group');
    assert.equal(find(picture, (n) => n.tag === 'title').length, 1);
    assert.match(altOf(picture), /The table after the picture lists the same links with the same words\./);
    assert.deepEqual([safeProblems(explorerScreen(view, EN)), a11yProblems(explorerScreen(view, EN))], [[], []]);
  }
  // a link that does not run is marked in both, in words
  const idle = { ...all, rows: [{ ...all.rows[0], id: 'in|FlowVersion:X@3|writes', other: 'FlowVersion:X@3', running: false }], counts: { ...all.counts, not_running: 1, shown: 1, matching: 1 } };
  assert.match(find(pictureOf(idle, EN), (n) => n.attrs['data-row'])[0].attrs['aria-label'], /does not run \(a draft or an old version\)/);
  assert.match(textOf(find(pictureOf(idle, EN), (n) => n.attrs['data-row'])[0]), /does not run/);
  assert.match(textOf(tableOf(idle, EN)), /does not run \(a draft or an old version\)/);
  assert.match(countsText(idle.counts, EN), /1 link\(s\) belong to a version that does not run\./);

  // ---- blind spots: part of every answer, for every component of the map, also with no link on the screen
  const everything = explorerFind(root, { org: 'demo-dev', q: 'case', limit: 100 }).items;
  assert.ok(everything.length >= 10);
  for (const item of everything) {
    const vw = explorerView(root, { org: 'demo-dev', ref: item.ref });
    assert.ok(vw.blind_spots.length >= 1 && vw.blind_spots.every((b) => b.area && b.label && b.reason), item.ref);
    const section = find(explorerScreen(vw, EN), (n) => /card blind/.test(n.attrs.class || ''));
    assert.equal(section.length, 1, item.ref);
    assert.match(textOf(section[0]), /^What the map cannot know An empty list of links is not proof that nothing uses this component\./);
  }
  assert.ok(all.blind_spots.some((b) => b.area === 'outside the org metadata' && b.label === 'UNKNOWN'));
  assert.ok(all.blind_spots.some((b) => b.label === 'NOT_SCANNED'));
  assert.equal(find(explorerScreen(none, EN), (n) => /card blind/.test(n.attrs.class || '')).length, 1);
  // an org without a map says how to get one, and an unknown component is an error, not an empty answer
  const bare = makeWorkspace({ production: null });
  try {
    const off = explorerView(bare.root, { org: 'uat' });
    assert.deepEqual([off.built, off.build], [false, 'orgtomo brain sync uat']);
    assert.match(textOf(explorerScreen(off, EN)), /The org "uat" has no map yet.*orgtomo brain sync uat/);
  } finally { cleanup(bare); theDemo(); }
  assert.throws(() => explorerView(root, { org: 'demo-dev', ref: 'CustomField:Case.Nope__c' }), code('NOT_IN_GRAPH'));
  assert.throws(() => explorerView(root, { org: 'mars', ref: FIELD }), code('UNKNOWN_ORG'));
});

// ------------------------------------------------------------------ language

test('language: the workbench speaks English, Hindi and Hinglish; ids, API names and numbers are never changed; a fall-back to English is visible; the language is kept per project', async () => {
  // ---- every word a screen asks for exists in all three languages
  assert.deepEqual([missing('hi'), missing('hinglish'), extra('hi'), extra('hinglish')], [[], [], [], []]);
  const have = new Set(keys());
  const sources = fs.readdirSync(UI_DIR).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(UI_DIR, f), 'utf8')).join('\n');
  const asked = [...new Set([...sources.matchAll(/'((?:wb|ui|state|status|stage|outcome)\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]))];
  assert.ok(asked.length > 400);
  assert.deepEqual(asked.filter((k) => !have.has(k)), [], 'a key a screen asks for is in the English catalogue');
  // keys that are put together from a value: every value the engine can give has its word
  const families = { 'wb.block.': ['infra', 'missing_fixture', 'parity_drift', 'customer_decision', 'acceptance_change', 'confirmed_defect', 'needs_evidence', 'parity_hold'], 'wb.case.': ['positive', 'negative', 'boundary', 'denied', 'repeat', 'rollback', 'bulk', 'preserved'], 'wb.rel.': ['reads', 'writes', 'access', 'runs', 'tests', 'refers'], 'wb.rel.in.': ['reads', 'writes', 'access', 'runs', 'tests', 'refers'], 'wb.rel.out.': ['reads', 'writes', 'access', 'runs', 'tests', 'refers'],
    'wb.conf.': ['confirmed', 'proven', 'inferred'], 'wb.job.': ['queued', 'running', 'awaiting_login', 'awaiting_human', 'uncertain'], 'wb.ran.kind.': ['executed', 'not_executed', 'assertion_failed', 'assertion_passed', 'access_refused', 'value_observed'], 'wb.ask.status.': ASK_STATUSES, 'wb.role.': ['build', 'test', 'reference', 'production'],
    'wb.report.state.': ['read', 'read_with_gaps', 'never_read', 'not_connected'], 'wb.project.reason.': ['needs_migration', 'unknown_layout', 'demo_broken', 'config', 'error', 'missing'], 'wb.today.kind.': ['approval', 'deploy', 'parity_hold', 'parity_failed', 'question', 'not_reproduced', 'direction'], 'wb.compare.state.': ['no_map', 'not_in_map', 'present'],
    'wb.autonomy.': ['low', 'medium', 'high'], 'wb.wizard.budget.': ['sf_calls', 'browser_seconds', 'tokens'], 'wb.known_from.': ['file', 'org', 'none'], 'status.': ['running', 'awaiting_human', 'hold', 'blocked', 'escalated', 'done'], 'outcome.': ['PASS', 'FAIL', 'HOLD', 'NONE'], 'stage.': ['open', 'ask', 'understand', 'repro', 'plan', 'build', 'test', 'review', 'handoff', 'close', 'done'] };
  for (const [prefix, values] of Object.entries(families)) for (const val of values) assert.ok(have.has(`${prefix}${val}`), `${prefix}${val}`);
  const mine = keys().filter((k) => k.startsWith('wb.'));
  // what is put into a text is the same in every language, and Hindi is really Hindi
  const holes = (text) => [...text.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]).sort().join(',');
  for (const k of mine) { assert.equal(holes(CATALOGUES.hi[k]), holes(CATALOGUES.en[k]), k); assert.equal(holes(CATALOGUES.hinglish[k]), holes(CATALOGUES.en[k]), k); assert.ok(!/[०-९]/.test(CATALOGUES.hi[k]), k); }
  const sentences = mine.filter((k) => CATALOGUES.en[k].split(' ').length >= 6);
  assert.ok(sentences.length > 100);
  assert.deepEqual(sentences.filter((k) => !/[\u0900-\u097F]/.test(CATALOGUES.hi[k])), [], 'a Hindi sentence is written in Devanagari');
  assert.deepEqual(sentences.filter((k) => /[\u0900-\u097F]/.test(CATALOGUES.hinglish[k]) || CATALOGUES.hinglish[k] === CATALOGUES.en[k]), [], 'a Hinglish sentence is in Latin letters and is not the English one');

  // ---- the same screen in three languages: the words change, the ids, API names and numbers do not
  const d = theDemo();
  const s = await serve(d.root);
  try {
    const pid = d.project;
    const views = { console: (await s.call(`/api/p/${pid}/delivery/DEMO-2`)).json, explorer: (await s.call(`/api/p/${pid}/explorer?org=demo-dev&ref=${encodeURIComponent(FIELD)}`)).json, today: (await s.call(`/api/p/${pid}/today`)).json };
    const render = (W) => ({ console: consoleScreen(views.console, W), explorer: explorerScreen(views.explorer, W), today: todayScreen(views.today, W, { projects: [] }) });
    const en = render(wordsIn('en'));
    for (const lang of ['hi', 'hinglish']) {
      const W = wordsIn(lang);
      const other = render(W);
      for (const name of Object.keys(en)) {
        assert.deepEqual(codesOf(other[name]), codesOf(en[name]), `${lang} ${name}: every id and API name is the same`);
        assert.notEqual(textOf(other[name]), textOf(en[name]), `${lang} ${name}: the words are not English`);
        assert.ok(!/\[\[/.test(textOf(other[name])), `${lang} ${name}: no key without a text`);
        assert.equal(find(other[name], (n) => /en-fallback/.test(n.attrs.class || '')).length, 0, `${lang} ${name}: nothing had to fall back`);
      }
      assert.deepEqual(W.shownInEnglish(), []);
      for (const fixed of ['DEMO-2', 'demo-uat', FLOW, 'parity_hold', DEMO_PEOPLE.release, views.console.seen.pack, 'E017']) assert.ok(textOf(other.console).includes(fixed), `${lang}: ${fixed}`);
      assert.ok(textOf(other.explorer).includes('CustomField:Case.Follow_Up_Reason__c') && textOf(other.explorer).includes('MAY_WRITE'));
      // every reference to a component (Type:Name) and every number on a screen is the same as in English
      const refs = (tree) => (textOf(tree).match(/\b[A-Z][A-Za-z]+:[A-Za-z][A-Za-z0-9_.@]*/g) || []).sort();
      const numbers = (tree) => (textOf(tree).match(/[0-9]+/g) || []).sort();
      for (const name of Object.keys(en)) { assert.deepEqual(refs(other[name]), refs(en[name]), `${lang} ${name}: the component names`); assert.deepEqual(numbers(other[name]), numbers(en[name]), `${lang} ${name}: the numbers`); }
      // the picture: a box shows the API name as it is, and the name of the box holds the whole reference
      const names = (tree) => find(tree, (n) => n.attrs.class === 'node-name').map((n) => textOf(n));
      assert.deepEqual(names(other.explorer), names(en.explorer), `${lang}: the names in the picture`);
      for (const r of views.explorer.rows) assert.ok(find(other.explorer, (n) => n.attrs['data-row'] === r.id && n.tag === 'g')[0].attrs['aria-label'].includes(r.other), `${lang}: ${r.other} is in the name of its box as it is`);
    }
    assert.match(textOf(render(wordsIn('hi')).console), /यह क्यों रुका है/);
    assert.match(textOf(render(wordsIn('hinglish')).console), /Yeh kyun ruka hai/);
    // a value put into a sentence stays exactly as it was
    assert.equal(wordsIn('hi').t('wb.console.repairs', { used: 0, limit: 2 }), 'इस्तेमाल हुए repair: 2 में से 0.');
    assert.equal(wordsIn('hi').t('wb.rel.in.writes', { other: 'ApexClass:CaseFollowUpService', center: 'CustomField:Case.Follow_Up_Reason__c' }), 'ApexClass:CaseFollowUpService CustomField:Case.Follow_Up_Reason__c में लिखता है');

    // ---- a fall-back to English is seen and heard
    const partial = createTranslator({ en: CATALOGUES.en, hi: Object.fromEntries(Object.entries(CATALOGUES.hi).filter(([k]) => !['wb.console.why', 'wb.console.action'].includes(k))) });
    const sent = panelWords('hi', { translator: partial });
    assert.deepEqual([sent.lang, sent.tag, sent.english, sent.words['wb.console.why']], ['hi', 'hi', ['wb.console.action', 'wb.console.why'], 'Why it waits']);
    const W = makeWords(sent);
    const tree = consoleScreen(views.console, W);
    const marked = find(tree, (n) => /en-fallback/.test(n.attrs.class || ''));
    assert.deepEqual(marked.map((n) => [n.attrs.lang, textOf(n)]), [['en', `Why it waits ${ENGLISH_MARK}`], ['en', `What you can do now ${ENGLISH_MARK}`]]);
    assert.deepEqual(W.shownInEnglish(), ['wb.console.action', 'wb.console.why']);
    assert.match(textOf(find(tree, (n) => /english-note/.test(n.attrs.class || ''))[0]), /इस स्क्रीन के 2 वाक्य अभी हिन्दी में नहीं लिखे गए हैं।.*2 text\(s\) shown in English, marked \[EN\]/);
    // a key nobody wrote is shown as a key, so that it is found, and a language Orgtomo does not have falls back as a whole
    assert.equal(makeWords({ lang: 'hi', words: {} }).t('wb.no.such.key'), '[[wb.no.such.key]]');
    assert.deepEqual([panelWords('fr').lang, panelWords('fr').known, panelWords('Hindi').lang], ['en', false, 'hi']);

    // ---- the language is chosen in the panel and kept per project
    assert.deepEqual([(await s.call(`/api/p/${pid}/words`)).json.lang, (await s.call(`/api/p/${pid}/words?lang=hinglish`)).json.tag], ['en', 'hi-Latn']);
    const other = makeWorkspace({ production: null, home: d.home });
    try {
      theDemo();
      const pid2 = projectOf(other.root).projectId;
      const set = await s.act(pid, { verb: 'language', lang: 'hi' });
      assert.deepEqual([set.status, set.json.result], [200, { saved: true, lang: 'hi' }]);
      assert.deepEqual([loadConfig(d.root).features.language.default, loadConfig(other.root).features.language?.default], ['hi', 'en']);
      const mineNow = (await s.call(`/api/p/${pid}/words`)).json;
      assert.deepEqual([mineNow.lang, mineNow.tag, mineNow.name, (await s.call(`/api/p/${pid2}/words`)).json.lang], ['hi', 'hi', 'हिन्दी', 'en']);
      assert.deepEqual([(await s.call(`/api/p/${pid}/today`)).json.project.lang, (await s.call(`/api/p/${pid2}/today`)).json.project.lang], ['hi', 'en']);
      const bad = await s.act(pid, { verb: 'language', lang: 'klingon' });
      assert.deepEqual([bad.status, bad.json.code], [400, 'BAD_LANGUAGE']);
      assert.equal((await s.act(pid, { verb: 'language', lang: 'en' })).status, 200);
    } finally { cleanup(other); theDemo(); }
    // the page says its language to the browser: the picker carries the tag of each language, and index.html starts in English
    assert.deepEqual(sent.languages.map((l) => [l.id, l.tag]), [['en', 'en'], ['hi', 'hi'], ['hinglish', 'hi-Latn']]);
    assert.match(fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8'), /<html lang="en">/);
    assert.match(fs.readFileSync(path.join(UI_DIR, 'workbench.js'), 'utf8'), /document\.documentElement\.lang = c\.tag/);
  } finally { await s.close(); }
});

// ------------------------------------------------------------------ use without a mouse or without sight

test('accessibility: every control has a name, what reacts to a click is reached by keyboard, tables name their columns, pictures have a text alternative, colour is never the only sign, focus is visible and motion can be switched off', async () => {
  // ---- the check itself finds what it is for
  const bad = [v('h1', {}, 'x'), v('button', {}), v('div', { on: { click: { do: 'reload' } } }, 'click'), v('table', {}, v('tr', {}, v('td', {}, 'a'))), v('svg', {}, v('rect', {})), v('input', { type: 'text' }), v('a', { href: '#/today' }), v('span', { tabindex: '3' }, 'x')];
  const found = a11yProblems(bad).join(' | ');
  for (const part of ['<button> has no name', 'reacts to a click and cannot be reached with the keyboard', 'does not say what it is (role)', 'a table has no column names', 'a table has no caption', 'a picture does not say what it is', 'a picture has no title', '<input> has no name', '<a> has no name', 'a positive tabindex']) assert.ok(found.includes(part), part);
  assert.match(a11yProblems([v('p', {}, 'no heading')]).join(' '), /one main heading; this one has 0/);
  assert.deepEqual(a11yProblems([v('h1', {}, 'x'), v('label', {}, 'Name', v('input', { type: 'text' })), v('button', { 'aria-label': 'Close' })]), []);

  // ---- every screen of the workbench, in its states and in every language
  const d = theDemo();
  const s = await serve(d.root);
  const bare = makeWorkspace({ production: null, home: d.home });
  try {
    theDemo();
    const pid = d.project;
    const get = async (p) => (await s.call(p)).json;
    const ref = encodeURIComponent(FIELD);
    const projects = (await get('/api/projects')).projects;
    const views = {
      today: await get(`/api/p/${pid}/today`), todayEmpty: await get(`/api/p/${projectOf(bare.root).projectId}/today`),
      held: await get(`/api/p/${pid}/delivery/DEMO-2`), done: await get(`/api/p/${pid}/delivery/DEMO-1`), approval: await get(`/api/p/${pid}/delivery/DEMO-3`), blocked: await get(`/api/p/${pid}/delivery/DEMO-4`),
      field: await get(`/api/p/${pid}/explorer?org=demo-dev&ref=${ref}`), start: await get(`/api/p/${pid}/explorer?org=demo-dev`), noMap: await get(`/api/p/${projectOf(bare.root).projectId}/explorer?org=uat`),
      diff: await get(`/api/p/${pid}/explorer/diff?ref=${ref}&a=demo-dev@head&b=demo-uat@head`), found: await get(`/api/p/${pid}/explorer/find?org=demo-dev&q=case`),
      setup: await get(`/api/p/${pid}/onboarding`), setupBare: await get(`/api/p/${projectOf(bare.root).projectId}/onboarding`),
    };
    const answer = { status: 'PARTIAL', question: 'Who writes the follow-up reason?', scope: { project: pid, org: 'demo-dev' }, facts: [{ text: 'CaseFollowUpService may write it.', kind: 'map', confidence: 'proven', sources: [{ type: 'file', ref: 'classes/CaseFollowUpService.cls:9', at: '2026-12-01T10:00:00Z', by: 'org map' }] }, { text: 'A fact without a source.', sources: [] }], gaps: ['Integrations leave no trace in metadata.'], candidates: [{ ref: 'CustomField:Case.Owner_Note__c', why: 'a similar name' }], next: { cursor: 'c2' }, cost: {} };
    const sameAlias = goodAnswers(); sameAlias.orgs[1].alias = 't-dev';
    for (const lang of LANGS) {
      const W = wordsIn(lang);
      const screens = {
        today: todayScreen(views.today, W, { projects }), 'today (empty)': todayScreen(views.todayEmpty, W, { projects }),
        'console (held)': consoleScreen(views.held, W, { written: ['vault/tickets/DEMO-2/console.md'] }), 'console (done)': consoleScreen(views.done, W), 'console (approval)': consoleScreen(views.approval, W), 'console (blocked)': consoleScreen(views.blocked, W),
        explorer: explorerScreen(views.field, W, { diff: views.diff, found: views.found, q: 'case' }), 'explorer (start)': explorerScreen(views.start, W, {}), 'explorer (no map)': explorerScreen(views.noMap, W, {}),
        'set up': welcomeScreen(views.setup, W, {}), 'set up (problems)': welcomeScreen(views.setupBare, W, { answers: sameAlias, check: checkAnswers(sameAlias), extra_orgs: 1, extra_targets: 1 }), 'set up (preview)': welcomeScreen(views.setupBare, W, { check: { ok: true, problems: [] }, preview: previewOnboarding(bare.root, goodAnswers({ first_sync: { orgs: ['dev'] } })), saved: { saved: ['a'] }, sync: { read: [{ org: 'dev' }], stopped: { org: 'uat', why: 'x', fix: 'y' }, not_contacted: [], report: syncReport(bare.root) } }),
        ask: askScreen({ project: { id: pid, demo: true }, orgs: ['demo-dev'] }, W, { q: 'who', answer }), 'ask (not available)': askScreen({ project: { id: pid, demo: true }, orgs: [] }, W, { answer: (await s.call(`/api/ask?project=${pid}&q=x`)).json }),
      };
      for (const [name, tree] of Object.entries(screens)) {
        assert.deepEqual(a11yProblems(tree), [], `${lang} ${name}`);
        assert.deepEqual(safeProblems(tree), [], `${lang} ${name}`);
        // every control that does something says what it does, and is not a bare icon
        for (const a of actionsOf(tree)) assert.ok(a.name.length >= 2, `${lang} ${name}: ${JSON.stringify(a.action)} has a name`);
        // a state is told in words: a coloured mark always carries text
        for (const pill of find(tree, (n) => /(^| )pill( |$)/.test(n.attrs.class || ''))) assert.ok(textOf(pill).length >= 2, `${lang} ${name}: a mark without a word`);
        for (const banner of find(tree, (n) => /banner/.test(n.attrs.class || ''))) assert.ok(['alert', 'note', 'status'].includes(banner.attrs.role) && textOf(banner).length > 3, `${lang} ${name}: a banner is announced and has words`);
        // which project, who and how old is on every screen
        assert.equal(find(tree, (n) => n.tag === 'dl' && /context/.test(n.attrs.class || '')).length, 1, `${lang} ${name}: the context line`);
      }
    }
    // the context line says "unknown" for what is not known, never nothing
    assert.match(textOf(contextBar(EN, { project: { id: pid, label: 'x' } })), /You unknown Age of the evidence unknown/);
    // the outcome of a check: the word is there, not only the colour
    const marks = find(consoleScreen(views.done, EN), (n) => /pill (good|bad|warn)/.test(n.attrs.class || '')).map((n) => textOf(n));
    assert.ok(marks.includes('Pass') && marks.includes('Fail') && marks.includes('covered'));
  } finally { await s.close(); cleanup(bare); theDemo(); }

  // ---- the frame of the page and the style sheet
  const index = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
  for (const part of ['<html lang="en">', '<a class="skip" href="#main">', '<main id="main" tabindex="-1">', '<nav id="nav" aria-label="Sections">', 'role="status" aria-live="polite"', '<label for="project-pick" id="project-label">', '<label for="language-pick" id="language-label">', '<select id="project-pick">', '<select id="language-pick">']) assert.ok(index.includes(part), part);
  const css = fs.readFileSync(path.join(UI_DIR, 'style.css'), 'utf8');
  const focus = css.split('\n').filter((l) => l.includes(':focus-visible')).join('\n');
  for (const what of ['select:focus-visible', 'input:focus-visible', 'textarea:focus-visible', 'button:focus-visible', 'a:focus-visible', 'summary:focus-visible', '[tabindex="0"]:focus-visible', '.explorer-picture [role=button]:focus-visible']) assert.ok(focus.includes(what), `a visible focus for ${what}`);
  // the only thing without a focus mark is the main region itself, which is a container and not a control
  const unmarked = [...css.matchAll(/([^{}]+)\{[^{}]*outline:\s*(?:none|0)\b[^{}]*\}/g)].map((m) => m[1].trim().split('\n').pop().trim());
  assert.deepEqual(unmarked, ['main', 'main:focus'], 'no rule takes the focus mark away from a control');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \* \{ transition: none !important; animation-duration: 0s !important; \} \}/);
  // what is not running is drawn broken and said in words; a demo is marked by its word and a dashed frame
  assert.match(css, /\.explorer-picture \.idle rect, \.explorer-picture \.edge\.idle \{ stroke-dasharray/);
  assert.match(css, /\.banner\.demo \{[^}]*border: 2px dashed/);
  // the workbench turns Enter and Space into a click for what is not a button by itself
  assert.match(fs.readFileSync(path.join(UI_DIR, 'workbench.js'), 'utf8'), /if \(event === 'click' && !NATIVE\.has\(n\.tag\)\) el\.addEventListener\('keydown', \(e\) => \{ if \(e\.key === 'Enter' \|\| e\.key === ' '\)/);
});

// ------------------------------------------------------------------ the Ask box

test('ask: the box asks the question service of the selected project and shows the state, the facts with their sources, the gaps and "more"', async () => {
  const d = theDemo();
  const s = await serve(d.root);
  try {
    const receipts = () => fs.readdirSync(path.join(d.root, 'vault', 'tickets')).map((k) => { const e = path.join(d.root, 'vault', 'tickets', k, 'evidence'); return `${k}:${fs.existsSync(e) ? fs.readdirSync(e).length : 0}`; }).join(' ');
    const before = receipts();
    // a real question about the demo org, answered by the same service as `orgtomo ask`
    const q = 'What writes Case.Follow_Up_Reason__c?';
    const r = await s.call(`/api/ask?project=${d.project}&org=demo-dev&q=${encodeURIComponent(q)}`);
    assert.deepEqual([r.status, r.json.status, r.json.scope], [200, 'ANSWERED', { project: d.project, org: 'demo-dev' }]);
    assert.ok(r.json.facts.length >= 1 && r.json.facts.every((x) => x.sources.length >= 1), 'every fact names where it was seen');
    assert.ok(r.json.facts.some((x) => /ApexClass:CaseFollowUpService writes CustomField:Case\.Follow_Up_Reason__c/.test(x.text)));
    assert.ok(r.json.gaps.length >= 1, 'the answer says what the map cannot see');
    const shown = textOf(answerNodes(r.json, EN));
    assert.match(shown, /^answered ANSWERED is the state of this answer/);
    assert.match(shown, /classes\/CaseFollowUpService\.cls:\d+/, 'the file and the line are on the screen');
    assert.deepEqual(safeProblems(answerNodes(r.json, EN)), []);
    // nothing the map holds: the state says so, with no fact
    const none = await s.call(`/api/ask?project=${d.project}&org=demo-dev&q=${encodeURIComponent('xyzzy plugh')}`);
    assert.deepEqual([none.status, none.json.status, none.json.facts], [200, 'UNKNOWN', []]);
    // no question, no login, a project this machine does not have, an org the project does not have
    assert.deepEqual([(await s.call(`/api/ask?project=${d.project}&q=`)).status, (await s.call(`/api/ask?project=${d.project}&q=`)).json.code], [400, 'NO_QUESTION']);
    assert.equal((await s.call('/api/ask?q=x', { token: null })).status, 401);
    assert.equal((await s.call('/api/ask?project=prj_0000000000000000&q=x')).status, 400, 'a question about a project this machine does not have');
    const wrong = await s.call(`/api/ask?project=${d.project}&org=no-such-org&q=${encodeURIComponent(q)}`);
    assert.equal(wrong.status, 422);
    assert.ok(wrong.json.code && wrong.json.error && !wrong.json.facts, 'a refusal carries its reason and no fact');
    assert.match(textOf(answerNodes(wrong.json, EN)), new RegExp(EN.t('wb.ask.failed').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    // the same function without a server
    const [status, body] = askHandler(d.root, new URL(`http://127.0.0.1/api/ask?org=demo-dev&q=${encodeURIComponent(q)}`));
    assert.deepEqual([status, body.status, body.scope.project], [200, 'ANSWERED', d.project]);
    // a question changes nothing in a ticket: no ticket is made and no receipt is added
    assert.equal(receipts(), before);
  } finally { await s.close(); }
  assert.deepEqual(Object.keys(ASK_STATUS), ASK_STATUSES);
  // an answer of the service, in the agreed shape
  const answer = { status: 'PARTIAL', question: 'Who writes it?', scope: { project: 'prj_aaaaaaaaaaaaaaaa', org: 'dev' },
    facts: [{ text: 'CaseService may write it.', kind: 'map', confidence: 'proven', sources: [{ type: 'file', ref: 'classes/CaseService.cls:9', at: '2026-12-01T10:00:00Z', by: 'org map' }] }, { text: 'Somebody said so.', kind: 'note', sources: [] }],
    gaps: ['Integrations leave no trace in metadata.'], candidates: [{ ref: 'CustomField:Case.Reason__c', why: 'a similar name' }], next: { cursor: 'page-2' }, cost: { calls: 0 } };
  const nodes = answerNodes(answer, EN);
  const text = textOf(nodes);
  assert.match(text, /^answered in part PARTIAL is the state of this answer Question : Who writes it\?/);
  // a fact of the service may carry an id and a state of its own: both are shown, as they are
  assert.match(textOf(answerNodes({ status: 'ANSWERED', facts: [{ id: 'F1', text: 'It runs.', kind: 'observed', state: 'OBSERVED', sources: [{ type: 'receipt', ref: 'E004' }] }], gaps: [] }, wordsIn('hi'))), /F1 It runs\. observed OBSERVED .*receipt E004/);
  for (const part of ['2 fact(s)', 'CaseService may write it. map confidence : proven', 'file classes/CaseService.cls:9 2026-12-01 10:00 UTC org map', 'Somebody said so. note This fact names no source. Do not rely on it.', 'What is not known Integrations leave no trace in metadata.', 'Did you mean CustomField:Case.Reason__c : a similar name']) assert.ok(text.includes(part), part);
  assert.deepEqual(actionsOf(nodes).map((a) => [a.name, a.action]), [['More', { do: 'ask', cursor: 'page-2' }]]);
  for (const st of ASK_STATUSES) assert.ok(textOf(answerNodes({ status: st, facts: [], gaps: [] }, EN)).includes(EN.t(`wb.ask.status.${st}`)), st);
  assert.match(textOf(answerNodes({ status: 'ANSWERED', facts: [], gaps: [] }, EN)), /The answer holds no fact\..*The answer names no gap\. That is not proof that there is none\./);
  assert.match(textOf(answerNodes({ status: 'MAYBE', facts: [] }, EN)), /^Unknown MAYBE/, 'a state the box does not know is not shown as an answer');
  assert.deepEqual(actionsOf(answerNodes({ status: 'ANSWERED', facts: [], gaps: [], next: null }, EN)), []);
  // the box: a question field with a name, Enter asks, and it says that a question only reads
  const box = askScreen({ project: { id: 'prj_aaaaaaaaaaaaaaaa' }, orgs: ['dev', 'uat'] }, EN, {});
  assert.deepEqual(actionsOf(box).map((a) => [a.event, a.action.do]), [['keydown', 'ask'], ['click', 'ask']]);
  assert.match(textOf(box), /A question only reads\. It changes nothing in an org and nothing in a ticket\./);
  // text of an answer is text: a fact cannot bring a link or markup
  const hostile = answerNodes({ status: 'ANSWERED', facts: [{ text: HOSTILE.image, sources: [{ type: HOSTILE.script, ref: HOSTILE.url, by: HOSTILE.link }] }], gaps: [HOSTILE.button], candidates: [{ ref: HOSTILE.scheme, why: HOSTILE.link }] }, EN);
  assert.deepEqual(safeProblems(hostile), []);
  assert.equal(find(hostile, (n) => ['a', 'img', 'script', 'button'].includes(n.tag)).length, 0);
  assert.ok(!attrsOf(hostile).some((a) => a.value.includes(MARK) || a.value.includes('evil.example')));
});

// ------------------------------------------------------------------ the delivery console

test('console: a support lead sees the reason a release waits and its owner, reads the evidence, and takes the right next action from that screen', async () => {
  const d = theDemo();
  const { root } = d;
  const s = await serve(root);
  try {
    const pid = d.project;
    const key = DEMO_TICKETS.held;
    const view = (await s.call(`/api/p/${pid}/delivery/${key}`)).json;
    // ---- why the release is held, in the engine's own fields
    assert.deepEqual([view.ticket.status, view.ticket.stage, view.hold.waits_for, view.hold.block_kind, view.hold.org, view.hold.owner, view.hold.uses_repair], ['awaiting_human', 'handoff', 'deploy', 'parity_hold', 'demo-uat', DEMO_PEOPLE.release, false]);
    assert.deepEqual(view.hold.problems, [`Flow ${FLOW}: version 3 arrived in demo-uat and is Draft; version 2 is the one that is active. The change does not run there until the new version is activated`]);
    assert.equal(verifyReceipt(root, key, view.hold.evidence).receipt.kind, 'parity', 'the hold names the receipt of the comparison that found it');
    assert.deepEqual(view.delivery, T.deliveryOf(loadConfig(root), ticketState(root, key)));
    assert.deepEqual(view.delivery.map((x) => [x.org, x.state, x.handed_over.by, x.checked_by_orgtomo, x.confirmed_by_a_person]), [['demo-uat', 'pack_ready', DEMO_PEOPLE.release, 'not yet', null]]);
    assert.deepEqual([view.repairs.used, view.repairs.limit], [0, 2]);
    const tree = consoleScreen(view, EN);
    const why = textOf(find(tree, (n) => /card hold/.test(n.attrs.class || ''))[0]);
    assert.match(why, /^Why it waits Waiting for you held: the target org is not ready the target org does not run the build yet parity_hold/);
    assert.match(why, new RegExp(`Target org demo-uat Owner ${reEscape(DEMO_PEOPLE.release)} Since .* UTC Evidence ${view.hold.evidence}`));
    assert.match(why, /What blocks it Flow Case_AfterSave_Notify_Owner: version 3 arrived in demo-uat and is Draft; version 2 is the one that is active\..*Nothing is wrong with the build\. No repair is used and nothing is rebuilt\. The owner corrects the target org, then the deploy is confirmed again\./);

    // ---- the evidence on the same screen
    // each criterion with the engine's own checks, per org
    assert.deepEqual(view.acceptance.map((a) => [a.id, a.by_org.map((o) => `${o.org}:${o.outcome}`)]), [['AC1', ['demo-dev:PASS', 'demo-uat:NONE']]]);
    assert.ok(view.acceptance[0].checks.every((c) => c.outcome === 'PASS' && c.receipt && c.org === 'demo-dev'));
    assert.match(textOf(tree), /AC1 The owner note of a case holds its follow-up reason after a save\. demo-dev Pass CL-1 CL-2 CL-3 demo-uat Not checked none yet/);
    // the test matrix: what is covered, and what was set aside and why
    assert.deepEqual(view.matrix[0].counts, { rows: 5, covered: 4, set_aside: 1, missing: 0, failed: 0 });
    const aside = view.matrix[0].rows.find((r) => r.status === 'set-aside');
    assert.deepEqual([aside.kind, aside.reason], ['boundary', 'The flow copies the reason as it is. There is no limit, date or empty value whose edge this change could move.']);
    assert.match(textOf(tree), /5 case\(s\): 4 covered, 1 set aside, 0 not covered\..*the edge of a limit or an empty value AC1 .* set aside The flow copies the reason as it is\./);
    // the deploy pack and its manifest: every file with its hash, and the pack is still the one that was made
    const pack = view.pack[0];
    assert.deepEqual([pack.org, pack.made, pack.intact, pack.digest, pack.manifest.components.map((c) => c.ref), pack.manifest.flows.map((f) => f.name), pack.deploys.length], ['demo-uat', true, true, view.seen.pack, [`Flow:${FLOW}`], [FLOW], 1]);
    assert.match(pack.manifest.components[0].files[0].sha256, /^[0-9a-f]{64}$/);
    assert.match(pack.parity_hold.problems[0], /version 2 is the one that is active/);
    // the decisions of people and the receipts
    assert.deepEqual(view.decisions.map((x) => [x.verb, x.stage, x.actor, x.source, x.status]), [['approve', 'plan', DEMO_PEOPLE.approver, 'demo', 'valid'], ['approve', 'review', DEMO_PEOPLE.approver, 'demo', 'valid'], ['deployed', 'handoff', DEMO_PEOPLE.release, 'terminal', 'valid']]);
    assert.deepEqual(view.approvals.map((a) => [a.stage, a.stands]), [['plan', true], ['review', true]]);
    assert.ok(view.receipts.length >= 15 && view.receipts.every((r) => r.intact));
    for (const heading of ['Acceptance criteria', 'Test matrix', 'The reproduction, before and after', 'Changes of behaviour', 'Tests', 'Deploy pack', 'Decisions of people', 'Receipts', 'Feedback', 'A copy for the vault']) assert.equal(find(tree, (n) => n.tag === 'h2' && textOf(n) === heading).length, 1, heading);

    // ---- the finished ticket: the reproduction replayed (failed before, passes after), the changed lines, the tests
    const done = (await s.call(`/api/p/${pid}/delivery/${DEMO_TICKETS.done}`)).json;
    assert.equal(done.replay.state, 'red_then_green');
    assert.deepEqual(done.replay.pairs.map((p) => [p.subject, p.field, p.expected, p.before.map((b) => `${b.outcome}:${b.actual}`), `${p.after.outcome}:${p.after.actual}`]), [['500DM0000000001AAA', 'Follow_Up_Reason__c', null, ['FAIL:Auto', 'FAIL:Auto'], 'PASS:null']]);
    assert.ok(done.replay.pairs[0].after.at > done.replay.pairs[0].before[1].at);
    const service = done.behaviour.lines.find((l) => l.ref === 'ApexClass:CaseFollowUpService');
    assert.deepEqual([service.base, service.removed.map((l) => l.text.trim()), service.added.map((l) => l.text.trim()).filter((x) => !x.startsWith('//'))], ['backup', ['if (c.Follow_Up_Reason__c == null) {'], ["if (c.Priority == 'High' && c.Follow_Up_Reason__c == null) {"]]);
    assert.deepEqual([done.behaviour.changed_since_build, done.behaviour.build.receipt.startsWith('E'), done.same_assurance[0].delta], [[], true, []]);
    assert.deepEqual(done.acceptance[0].by_org.map((o) => `${o.org}:${o.outcome}`), ['demo-dev:PASS', 'demo-uat:PASS']);
    assert.deepEqual([done.action, done.hold, done.tests.runs.map((r) => [r.org, r.verdict, r.rerun])], [{ verb: null, why: 'done' }, null, [['demo-dev', 'pass', 'fixed'], ['demo-uat', 'pass', 'fixed']]]);
    const doneText = textOf(consoleScreen(done, EN));
    assert.match(doneText, /failed before the build, passes after it .*500DM0000000001AAA Follow_Up_Reason__c demo-dev equals \(empty\) Fail Auto CL-1 .* Fail Auto CL-2 .* Pass \(empty\) CL-8/);
    assert.match(doneText, /gone 7 if \(c\.Follow_Up_Reason__c == null\) \{ .*new 8 if \(c\.Priority == 'High' && c\.Follow_Up_Reason__c == null\) \{/);
    assert.match(doneText, /This ticket is done\. There is nothing to decide\./);
    // the ticket that waits for an approval shows exactly what would be approved; the blocked one asks what was fixed
    const waits = (await s.call(`/api/p/${pid}/delivery/${DEMO_TICKETS.approval}`)).json;
    assert.deepEqual([waits.action, waits.seen.digest], [{ verb: 'approve', other: 'reject', stage: 'plan' }, ticketState(root, DEMO_TICKETS.approval).await.digest]);
    assert.deepEqual(actionsOf(consoleScreen(waits, EN)).filter((a) => a.action.do === 'human').map((a) => [a.action.verb, a.name]), [['approve', 'Approve "Plan" of DEMO-3'], ['reject', 'Reject, with this reason (DEMO-3)'], ['hold', 'Put DEMO-3 on hold'], ['feedback', 'Record as good'], ['feedback', 'Record as bad'], ['projection', 'Write the console of DEMO-3 into the vault']]);
    const stuck = (await s.call(`/api/p/${pid}/delivery/${DEMO_TICKETS.login}`)).json;
    assert.deepEqual([stuck.hold.block_kind, stuck.action], ['infra', { verb: 'resume', needs_note: true, block_kind: 'infra' }]);
    assert.match(textOf(consoleScreen(stuck, EN)), /a tool, a login or the network infra.*expired access\/refresh token.*Fix what the reason above names\. Then say what you fixed, and the team goes on\./);

    // ---- the one right action for the held release, taken from the screen
    const humans = actionsOf(tree).filter((a) => a.action.do === 'human');
    assert.ok(!humans.some((a) => ['approve', 'reject', 'answer', 'resume'].includes(a.action.verb)), 'nothing but the right action is offered for a hold');
    const next = humans.find((a) => a.action.verb === 'deployed');
    assert.equal(next.name, 'demo-uat is corrected: confirm the deploy of DEMO-2 again');
    assert.deepEqual([next.action.org, next.action.seen], ['demo-uat', view.seen]);
    assert.match(textOf(find(tree, (n) => /card act/.test(n.attrs.class || ''))[0]), new RegExp(`First ${reEscape(DEMO_PEOPLE.release)} corrects demo-uat as written above\\. Then confirm the deploy again\\.`));
    const res = await s.act(pid, { verb: next.action.verb, key: next.action.key, seen: next.action.seen, org: next.action.org, reference: 'version 3 was activated in demo-uat' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.match(res.json.result.next, /orgtomo handoff parity DEMO-2/);
    const t = ticketState(root, key);
    assert.deepEqual([t.status, t.handoff.targets[0].status, t.handoff.targets[0].deploys.length, t.handoff.targets[0].deploy.source, t.loops], ['running', 'deployed', 2, 'ui', 0]);
    assert.deepEqual(listDecisions(root, key, { verb: 'deployed' }).map((x) => x.source), ['terminal', 'ui']);
    const after = (await s.call(`/api/p/${pid}/delivery/${key}`)).json;
    assert.deepEqual([after.hold, after.action, after.team_next.map((x) => x.action)], [null, { verb: null, why: 'team_works' }, ['orgtomo handoff parity DEMO-2']]);
    assert.match(textOf(consoleScreen(after, EN)), /What the team does next \(not an action for you\): lead : orgtomo handoff parity DEMO-2/);

    // ---- feedback, and the copy for the vault
    const fb = await s.act(pid, { verb: 'feedback', key, kind: 'good', agent: 'tester', note: 'The set-aside case had a clear reason.' });
    assert.equal(fb.status, 200, JSON.stringify(fb.json));
    assert.equal((await s.act(pid, { verb: 'feedback', key, kind: 'good', agent: 'tester', note: '' })).status, 400);
    const copy = await s.act(pid, { verb: 'projection', key, seen: after.seen });
    assert.deepEqual(copy.json.result.files, ['vault/tickets/DEMO-2/console.md', 'vault/tickets/DEMO-2/console.json']);
    assert.deepEqual(find(consoleScreen(after, EN, { written: copy.json.result.files }), (n) => n.tag === 'code' && /console\.(md|json)$/.test(textOf(n))).map((n) => textOf(n)), copy.json.result.files);
  } finally { await s.close(); }

  // the copy for the vault is redacted the way the engine redacts everything else
  const ws = makeWorkspace({ production: null });
  try {
    plainTicket(ws, 'RD-1', { title: 'A ticket with a note' });
    T.block(ws.root, ws.cfg, 'RD-1', { reason: 'The owner of the requirement has to decide. Ask jane.roe@client.example or call +44 20 7946 0958.', kind: 'customer_decision' });
    T.human.resume(ws.root, ws.cfg, 'RD-1', { note: 'decided' });
    T.human.reroute(ws.root, ws.cfg, 'RD-1', { route: 'bug', note: 'jane.roe@client.example says it is a defect, call +44 20 7946 0958' });
    const raw = listDecisions(ws.root, 'RD-1').at(-1).note;
    assert.match(raw, /jane\.roe@client\.example/, 'the store holds the note as it was typed');
    const view = deliveryView(ws.root, 'RD-1');
    assert.match(view.decisions.at(-1).note, /j\*\*\*\.r\*\*\*@c\*\*\*\.example says it is a defect, call \*\*\*58/);
    // a receipt whose summary holds an address: the panel shows it to the person as it was recorded, the copy for the vault does not
    addEvidence(ws.root, 'RD-1', { kind: 'file', actor: 'analyst', summary: 'A note from kim.lee@client.example, phone +44 20 7946 0123.', payload: {} });
    assert.match(deliveryView(ws.root, 'RD-1').receipts.at(-1).summary, /kim\.lee@client\.example/);
    const out = writeProjection(ws.root, 'RD-1');
    assert.deepEqual([out.demo, out.redacted], [false, true]);
    for (const f of out.files) { const text = readText(path.join(ws.root, f)); assert.ok(!/jane\.roe@client\.example|7946 0958|kim\.lee@client\.example|7946 0123/.test(text), `${f} holds no address and no number`); assert.ok(!/DEMO/.test(text), 'a real project is never marked as a demo'); }
    assert.match(readText(path.join(ws.root, out.files[0])), /A note from k\*\*\*\.l\*\*\*@c\*\*\*\.example, phone \*\*\*23\./);
    assert.match(readText(path.join(ws.root, out.files[0])), /j\*\*\*\.r\*\*\*@c\*\*\*\.example/);
    assert.equal(JSON.parse(readText(path.join(ws.root, out.files[1]))).ticket.key, 'RD-1');
  } finally { cleanup(ws); theDemo(); }
});

test('console: a tab that shows an older state cannot decide, text from a ticket or a note never becomes markup, a link or a button, and no script is ever inline', async () => {
  const ws = makeWorkspace({ production: null });
  const { root } = ws;
  const s = await serve(root);
  try {
    const pid = projectOf(root).projectId;
    const key = 'ST-1';
    const d = driver(ws, key, { type: 'feature' });
    d.open(); d.understand(); d.repro(); d.plan({ approveIt: false });
    // ---- a tab opens the ticket and sees the plan as it is now
    const tab = (await s.call(`/api/p/${pid}/delivery/${key}`)).json;
    assert.deepEqual([tab.action.verb, tab.seen.rev, tab.seen.digest], ['approve', ticketState(root, key).rev, ticketState(root, key).await.digest]);
    const approveFromTab = actionsOf(consoleScreen(tab, EN)).find((a) => a.action.verb === 'approve').action;
    assert.deepEqual(approveFromTab.seen, tab.seen, 'the button carries what the screen showed');
    // meanwhile the plan is rejected elsewhere and written again: another text, another digest, another revision
    T.human.reject(root, ws.cfg, key, { note: 'Name the risk for closed cases.', source: 'terminal' });
    d.plan({ approveIt: false, more: { approach: 'Tighten the priority condition inside CaseService.applyEscalation, leave closed cases alone, and extend the existing test class.' } });
    const now = ticketState(root, key);
    assert.ok(now.rev > tab.seen.rev && now.await.digest !== tab.seen.digest);
    const decided = () => listDecisions(root, key, { verb: 'approve' }).length;
    // the old tab approves: refused, nothing is recorded, the ticket still waits
    let r = await s.act(pid, { verb: 'approve', key, seen: approveFromTab.seen });
    assert.deepEqual([r.status, r.json.code], [409, 'STALE_TAB']);
    assert.match(r.json.error, new RegExp(`This tab shows an older state of ST-1 \\(revision ${tab.seen.rev}; it is revision ${now.rev} now\\)\\. Nothing was done\\.`));
    // a tab that knows the revision and shows the older text of the plan: refused by the engine itself
    r = await s.act(pid, { verb: 'approve', key, seen: { rev: now.rev, digest: tab.seen.digest } });
    assert.deepEqual([r.status, r.json.code], [409, 'STALE_APPROVAL']);
    // a request that does not say what it saw: refused
    for (const seen of [undefined, {}, { rev: now.rev }, { digest: now.await.digest }, { rev: String(now.rev), digest: now.await.digest }]) { r = await s.act(pid, { verb: 'approve', key, seen }); assert.deepEqual([r.status, r.json.code], [409, 'STALE_TAB'], JSON.stringify(seen)); }
    for (const verb of ['reject', 'hold', 'answer', 'resume', 'deployed', 'projection']) { r = await s.act(pid, { verb, key, note: 'x', seen: { rev: tab.seen.rev } }); assert.deepEqual([r.status, r.json.code], [409, 'STALE_TAB'], verb); }
    assert.deepEqual([decided(), ticketState(root, key).status, ticketState(root, key).rev, ticketState(root, key).await.digest], [0, 'awaiting_human', now.rev, now.await.digest], 'nothing was decided and nothing moved');
    // the screen that was loaded again says what happened, and the fresh one can decide
    assert.match(textOf(refusedBox(EN, r.json.error)), /^Nothing was done\. Read what is there now\. This tab shows an older state of ST-1/);
    const fresh = (await s.call(`/api/p/${pid}/delivery/${key}`)).json;
    r = await s.act(pid, { verb: 'approve', key, seen: fresh.seen, note: 'ok' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const dec = listDecisions(root, key, { verb: 'approve' });
    assert.deepEqual([dec.length, dec[0].digest, dec[0].source, ticketState(root, key).stage], [1, fresh.seen.digest, 'ui', 'build']);
    // the same approval sent twice: the second one is about a state that is gone
    r = await s.act(pid, { verb: 'approve', key, seen: fresh.seen });
    assert.deepEqual([r.status, r.json.code, decided()], [409, 'STALE_TAB', 1]);

    // ---- text from a ticket, a note, a message or an org is text
    const bad = plainTicket(ws, 'XS-1', { title: `${HOSTILE.image} ${HOSTILE.link}`, criterion: `${HOSTILE.script} ${HOSTILE.url}`, description: HOSTILE.button });
    assert.ok(bad.title.includes(MARK));
    addEvidence(root, 'XS-1', { kind: 'file', actor: 'analyst', summary: `${HOSTILE.scheme} ${HOSTILE.image}`, payload: { note: HOSTILE.script } });
    T.block(root, ws.cfg, 'XS-1', { reason: `${HOSTILE.button} ${HOSTILE.link} ${HOSTILE.scheme} ${HOSTILE.url}`, kind: 'customer_decision' });
    const con = (await s.call(`/api/p/${pid}/delivery/XS-1`)).json;
    const today = (await s.call(`/api/p/${pid}/today`)).json;
    assert.ok(con.ticket.title.includes('<img') && con.hold.reason.includes('<button') && con.receipts.some((e) => e.summary.includes('javascript:')), 'the engine hands the text over as it is');
    const trees = { console: consoleScreen(con, EN), today: todayScreen(today, EN, { projects: [] }), hindi: consoleScreen(con, wordsIn('hi')) };
    for (const [name, tree] of Object.entries(trees)) {
      assert.deepEqual(safeProblems(tree), [], name);
      const texts = textsOf(tree).filter((x) => x.text.includes(MARK));
      assert.ok(texts.length >= (name === 'today' ? 2 : 3), `${name}: the text is on the screen`);
      // ... as text: it is in no attribute, it made no element, no link and no control
      assert.deepEqual(attrsOf(tree).filter((a) => a.value.includes(MARK) || /evil\.example|onerror|javascript:/i.test(a.value)), [], `${name}: nothing of it is in an attribute`);
      assert.equal(find(tree, (n) => ['img', 'script', 'iframe', 'object', 'embed', 'form', 'style', 'link'].includes(n.tag)).length, 0, name);
      for (const link of find(tree, (n) => n.tag === 'a')) { assert.match(link.attrs.href, /^#\/(today|console|explore|welcome|ask)\/prj_[0-9a-f]+/); assert.ok(!textOf(link).includes(MARK) && !/evil\.example/.test(textOf(link)), `${name}: a link is a place of the panel, named by an id`); }
      for (const a of actionsOf(tree)) { assert.ok(ACTIONS.has(a.action.do)); assert.ok(!a.name.includes(MARK) && !JSON.stringify(a.action).includes(MARK), `${name}: no control is made from it`); }
      // written out as markup, every piece of it is escaped
      const html = toHtml(tree);
      assert.ok(!/<img|<script|<button onclick|href="(https?:|javascript:)/i.test(html), name);
      assert.ok(html.includes('&lt;img src=x onerror=alert(&quot;ZZTOP&quot;)&gt;') && html.includes('&lt;button onclick=&quot;ZZTOP()&quot;&gt;') && (name === 'today' || html.includes('&lt;script&gt;')), `${name}: the text is shown as it was written`);
    }
    // the guard itself: a tree that asks for more than text is not shown
    const refuse = (tree, why) => assert.match(safeProblems(tree).join(' | '), why);
    refuse(v('img', { src: 'x' }), /"img" is not an element a screen may use/);
    refuse(v('script', {}, 'alert(1)'), /"script" is not an element/);
    refuse(v('iframe', {}), /"iframe" is not an element/);
    refuse(v('div', { onclick: 'alert(1)' }, 'x'), /sets "onclick": a handler is never given as text/);
    refuse(v('div', { style: 'background:url(x)' }), /sets "style", which a screen may not set/);
    refuse(v('a', { href: 'https://evil.example/' }, 'x'), /which is not a place inside the panel/);
    refuse(v('a', { href: 'javascript:alert(1)' }, 'x'), /which is not a place inside the panel/);
    refuse(v('a', { href: '//evil.example' }, 'x'), /which is not a place inside the panel/);
    refuse(v('a', {}, 'x'), /<a> without a place to go/);
    refuse(v('button', { on: { click: { do: 'eval', code: 'x' } } }, 'x'), /"eval" is not an action of the workbench/);
    refuse(v('button', { on: { click: 'alert(1)' } }, 'x'), /is not an action of the workbench/);
    refuse(v('button', { on: { mouseover: { do: 'reload' } } }, 'x'), /listens to "mouseover", which is not allowed/);
    refuse(v('input', { type: 'file' }), /<input type="file"> is not used by the workbench/);
    assert.deepEqual(safeProblems([v('p', {}, HOSTILE.image), v('a', { href: '#/today/prj_aaaaaaaaaaaaaaaa' }, 'Today'), v('button', { on: { click: { do: 'reload' } } }, 'Again')]), []);
    assert.deepEqual([...ACTIONS].sort(), ['ask', 'compare', 'demo', 'explore', 'find', 'first-sync', 'go', 'human', 'pick-project', 'reload', 'set-language', 'wizard', 'wizard-apply', 'wizard-check']);

    // ---- the page: the policy stays strict, no script is inline, nothing comes from another host, and no file builds markup from text
    const page = await s.call('/');
    assert.equal(page.csp, "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
    assert.equal((await s.call(`/api/p/${pid}/today`)).csp, page.csp);
    assert.ok(!/script-src|unsafe-eval|\*/.test(page.csp));
    const index = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
    assert.ok(index.includes('<script type="module" src="/app.js"></script>') && !/<script(?![^>]*\ssrc=)/.test(index) && !/\son[a-z]+=/.test(index) && !/https?:\/\//.test(index));
    const files = fs.readdirSync(UI_DIR).filter((f) => f.endsWith('.js'));
    assert.deepEqual(files.sort(), ['app.js', 'ask.js', 'console.js', 'dom.js', 'explorer.js', 'map.js', 'parts.js', 'store.js', 'tickets.js', 'today.js', 'vnode.js', 'welcome.js', 'words.js', 'workbench.js']);
    for (const f of files) {
      const src = fs.readFileSync(path.join(UI_DIR, f), 'utf8');
      assert.match((await s.call(`/${f}`)).type, /text\/javascript/, f);
      assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|srcdoc|createContextualFragment|DOMParser|setAttribute\('on/.test(src.replace(/frame\.setAttribute\('srcdoc'|new DOMParser\(\)/g, f === 'tickets.js' || f === 'dom.js' ? '' : '$&')), `${f}: text is never used as markup or as code`);
      // the one address in these files is the name of the SVG namespace, which is a name and never a request
      assert.ok(!/https?:\/\//.test(src.replace(/'http:\/\/www\.w3\.org\/2000\/svg'/g, '')), `${f}: nothing is loaded from or sent to another host`);
    }
    // the screen modules do not touch the page at all: only workbench.js, app.js and the files from 0.3 do
    for (const f of ['vnode.js', 'words.js', 'store.js', 'parts.js', 'today.js', 'console.js', 'explorer.js', 'welcome.js', 'ask.js']) assert.ok(!/\b(document|window|location|fetch|sessionStorage)\b/.test(fs.readFileSync(path.join(UI_DIR, f), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), `${f} is plain data in, plain data out`);
    assert.match(fs.readFileSync(path.join(UI_DIR, 'workbench.js'), 'utf8'), /const bad = safeProblems\(tree\);\n\s*if \(bad\.length\) return \[failure\(/, 'a tree with a problem is not put on the page');
    assert.match(fs.readFileSync(path.join(UI_DIR, 'workbench.js'), 'utf8'), /if \(typeof n === 'string'\) return document\.createTextNode\(n\);/);
  } finally { await s.close(); cleanup(ws); }
});

// ------------------------------------------------------------------ the files that touch the page, run against a stand-in for the page

test('page: the panel loads on Today, opens a ticket and sends a decision with what it showed, is told when it showed an older state, moves by keyboard in the picture, keeps projects apart, changes the language, and puts text on the page as text', async () => {
  const d = theDemo();
  const { root } = d;
  const token = 'abcdef0123456789abcdef0123456789abcd';
  const other = makeWorkspace({ production: null, company: 'Other Co', home: d.home });
  theDemo();
  plainTicket(other, 'OT-1', { title: 'A ticket of the other project' });
  const pid = d.project;
  const pid2 = projectOf(other.root).projectId;
  const s = await serve(root, { token });
  const page = openPage({ origin: s.origin, hash: `#t=${token}` });
  const posts = () => page.requests.filter((r) => r.method === 'POST').map((r) => ({ path: r.path, body: JSON.parse(r.body) }));
  try {
    // ---- the page starts: dom.js takes the token from the address, app.js loads the selected project and draws Today
    await import('../engine/ui/app.js');
    const wb = await import('../engine/ui/workbench.js');
    await page.until(() => page.text().includes('Next safe action'), 'the Today screen');
    assert.equal(globalThis.location.hash, '#/today', 'the token is taken out of the address');
    assert.deepEqual([...page.storage.keys()], ['orgtomo-token']);
    assert.equal(page.document.documentElement.lang, 'en');
    // a name from the address that is a built-in word of the language is not a screen: nothing is called, and the panel says so
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'no-such-screen']) {
      assert.equal(wb.isWorkbench(name), false, name);
      const drawn = await wb.screen(name, pid);
      assert.ok(Array.isArray(drawn) && drawn.length === 1, `${name} gives one message and no screen`);
      assert.match(drawn[0].textContent ?? textOf(drawn[0]), /The panel has no such screen\./);
    }
    assert.match(page.text(), /^DEMO This is a demo project\. Its orgs are simulated\..*Today.*Waiting for you.*DEMO-3.*Blocked.*DEMO-4/s);
    assert.deepEqual(page.find('#project-pick option').map((o) => o.value).sort(), [pid, pid2].sort());
    assert.deepEqual(page.find('#language-pick option').map((o) => [o.value, o.getAttribute('lang')]), [['en', 'en'], ['hi', 'hi'], ['hinglish', 'hi-Latn']]);
    const nav = () => page.find('#nav a').map((a) => a.textContent.replace(/[0-9]+$/, ''));
    assert.deepEqual(nav(), ['Today', 'Tickets', 'Explorer', 'Org map', 'Org Brain', 'Business', 'Agents', 'Learning', 'People', 'Meetings', 'Set up', 'Ask', 'Safety', 'Features', 'Health']);
    assert.equal(page.find('#nav a').find((a) => a.textContent === 'Today').getAttribute('aria-current'), 'page');
    assert.ok(page.requests.every((r) => r.path.startsWith('/api/')), 'the page asks the engine and nobody else');

    // ---- a ticket: the screen is drawn from the answer of the engine, and the decision carries what the screen showed
    await page.go(`#/console/${pid}/DEMO-3`);
    await page.until(() => page.text().includes('What you can do now') && page.text().includes('DEMO-3'), 'the console of DEMO-3');
    const before = ticketState(root, 'DEMO-3');
    await page.named('Approve "Plan" of DEMO-3').fire('click');
    await page.until(() => ticketState(root, 'DEMO-3').stage === 'build', 'the approval to arrive');
    assert.deepEqual(posts().at(-1), { path: `/api/p/${pid}/human`, body: { verb: 'approve', key: 'DEMO-3', seen: { rev: before.rev, digest: before.await.digest, pack: null } } });
    assert.deepEqual(listDecisions(root, 'DEMO-3', { verb: 'approve' }).map((x) => [x.stage, x.source, x.digest]).at(-1), ['plan', 'ui', before.await.digest]);
    await page.until(() => page.text().includes('Nothing to do for you now'), 'the screen after the approval');

    // ---- a screen that shows an older state: the decision is refused, the page says so and shows what is there now
    await page.go(`#/console/${pid}/DEMO-4`);
    await page.until(() => page.text().includes('I fixed it: let DEMO-4 go on') || Boolean(page.named('I fixed it: let DEMO-4 go on')), 'the console of DEMO-4');
    page.document.getElementById('resume-note').value = 'logged in again';
    T.human.hold(root, loadConfig(root), 'DEMO-4', {});
    await page.named('I fixed it: let DEMO-4 go on').fire('click');
    await page.until(() => page.text().includes('Nothing was done. Read what is there now.'), 'the refusal on the page');
    assert.match(page.text(), /^Nothing was done\. Read what is there now\.\s*This tab shows an older state of DEMO-4 \(revision [0-9]+; it is revision [0-9]+ now\)/);
    assert.equal(ticketState(root, 'DEMO-4').status, 'hold', 'nothing was resumed');
    await page.until(() => Boolean(page.named('Resume DEMO-4')), 'the screen as the ticket is now');
    await page.named('Resume DEMO-4').fire('click');
    await page.until(() => ticketState(root, 'DEMO-4').status === 'blocked', 'the resume from the fresh screen');
    // a note that is needed and empty: nothing is sent
    const sent = posts().length;
    await page.until(() => Boolean(page.named('I fixed it: let DEMO-4 go on')), 'the console of DEMO-4 again');
    await page.find('button').find((b) => b.textContent === 'Record as good').fire('click');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(posts().length, sent, 'feedback without a text is not sent');
    assert.equal(page.document.getElementById('toast').textContent, 'Write the text first. Nothing was sent.');

    // ---- the ticket screen that came with 0.3 sends what it showed too, through the same strict route
    await page.go('#/ticket/DEMO-4');
    await page.until(() => page.text().includes('Your turn') && page.find('textarea').length === 1, 'the ticket screen from 0.3');
    const shownRev = ticketState(root, 'DEMO-4').rev;
    T.human.hold(root, loadConfig(root), 'DEMO-4', {});
    page.find('textarea')[0].value = 'logged in again';
    await page.find('button').find((b) => b.textContent === 'I fixed it: continue').fire('click');
    await page.until(() => /This tab shows an older state of DEMO-4/.test(page.document.getElementById('toast').textContent), 'the refusal on the screen from 0.3');
    assert.deepEqual(posts().at(-1), { path: `/api/p/${pid}/human`, body: { verb: 'resume', key: 'DEMO-4', note: 'logged in again', seen: { rev: shownRev, digest: null, pack: null } } });
    assert.equal(ticketState(root, 'DEMO-4').status, 'hold', 'nothing was resumed from the older screen');
    await page.until(() => page.find('button').some((b) => b.textContent === 'Resume'), 'the screen from 0.3 as the ticket is now');
    await page.find('button').find((b) => b.textContent === 'Resume').fire('click');
    await page.until(() => ticketState(root, 'DEMO-4').status === 'blocked' && page.find('textarea').length === 1, 'the ticket blocked again, and its screen');
    page.find('textarea')[0].value = 'logged in again';
    await page.find('button').find((b) => b.textContent === 'I fixed it: continue').fire('click');
    await page.until(() => ticketState(root, 'DEMO-4').status === 'running', 'the unblocking from the fresh screen');
    assert.deepEqual([posts().at(-1).path, posts().at(-1).body.seen.rev > shownRev], [`/api/p/${pid}/human`, true]);

    // ---- the explorer: the picture is on the page, and Enter on a box opens that component
    const ref = FIELD;
    await page.go(`#/explore/${pid}/demo-dev/${encodeURIComponent(ref)}`);
    await page.until(() => page.find('svg').length === 1 && page.find('g[data-row]').length === 7, 'the picture with its seven boxes');
    assert.equal(page.find('svg')[0].namespaceURI, 'http://www.w3.org/2000/svg');
    const boxes = page.find('g[data-row]');
    assert.ok(boxes.every((b) => b.getAttribute('tabindex') === '0' && b.getAttribute('role') === 'button' && b.getAttribute('aria-label').length > 20));
    assert.deepEqual(page.find('tr[data-row]').map((r) => r.getAttribute('data-row')).sort(), boxes.map((b) => b.getAttribute('data-row')).sort(), 'on the page too: one line of the table for each box');
    const writer = boxes.find((b) => b.getAttribute('data-row') === 'in|ApexClass:CaseFollowUpService|writes');
    const otherKey = await writer.fire('keydown', { key: 'a' });
    assert.deepEqual([otherKey.defaultPrevented, globalThis.location.hash], [false, `#/explore/${pid}/demo-dev/${encodeURIComponent(ref)}`], 'another key does nothing');
    const key = await writer.fire('keydown', { key: 'Enter' });
    assert.equal(key.defaultPrevented, true);
    await page.until(() => globalThis.location.hash === `#/explore/${pid}/demo-dev/${encodeURIComponent('ApexClass:CaseFollowUpService')}` && page.text().includes('ApexClass:CaseFollowUpService writes CustomField:Case.Follow_Up_Reason__c'), 'the component that was opened with Enter');
    // what the page stores is stored under the id of the project
    assert.deepEqual([...page.storage.keys()].sort(), ['orgtomo-token', `orgtomo:${pid}:explore`]);
    // the filter is a control of the page, and the numbers follow it
    const relation = page.document.getElementById('explore-relation');
    relation.value = 'writes';
    await relation.fire('change');
    await page.until(() => /link\(s\) are hidden by the filter\./.test(page.text()), 'the filtered list');

    // ---- another project: nothing of the first one stays on the page
    const pick = page.document.getElementById('project-pick');
    const stateAsked = () => page.requests.filter((r) => r.path === '/api/state').length;
    const askedBefore = stateAsked();
    pick.value = pid2;
    await pick.fire('change');
    await page.until(() => page.text().includes('Other Co') && page.text().includes('OT-1'), 'Today of the other project');
    assert.ok(!/DEMO-[0-9]|DEMO This is a demo project|CaseFollowUpService/.test(page.text()), 'no ticket, no banner and no component of the demo is on the page');
    assert.deepEqual(nav(), ['Today', 'Explorer', 'Set up', 'Ask'], 'the screens that only know the first project are not offered');
    await page.go('#/overview');
    await page.until(() => page.text().includes('This screen shows only the project the panel was started in'), 'the note instead of a screen of the first project');
    assert.equal(stateAsked(), askedBefore, 'the state of the first project is not asked for while another one is selected');
    pick.value = pid;
    await pick.fire('change');
    await page.until(() => page.text().includes('DEMO This is a demo project') && page.text().includes('Next safe action'), 'Today of the demo again');

    // ---- the language: chosen on the page, stored for the project, and told to the browser
    const lang = page.document.getElementById('language-pick');
    lang.value = 'hi';
    await lang.fire('change');
    await page.until(() => page.document.documentElement.lang === 'hi' && nav()[0] === 'आज', 'the page in Hindi');
    assert.equal(loadConfig(root).features.language.default, 'hi');
    assert.match(page.text(), /अगला सुरक्षित कदम/);
    assert.ok(page.text().includes('DEMO-2') && page.text().includes(pid), 'ids are as they were');
    // a screen from 0.3 says that it is shown in English
    await page.go('#/overview');
    await page.until(() => page.text().includes('यह स्क्रीन अंग्रेज़ी में दिखाई गई है'), 'the note on a screen from 0.3');
    assert.match(page.text(), /^DEMO /, 'and it carries the demo banner too');
    lang.value = 'en';
    await lang.fire('change');
    await page.until(() => page.document.documentElement.lang === 'en', 'the page in English again');

    // ---- text is put on the page as text; a tree that asks for more is not put on the page
    const made = wb.build([v('p', {}, HOSTILE.image, ' ', HOSTILE.script)], () => {});
    assert.deepEqual([made.length, made[0].localName, made[0].childNodes.map((n) => n.nodeType), made[0].textContent], [1, 'p', [3, 3, 3], `${HOSTILE.image} ${HOSTILE.script}`]);
    const refused = wb.build([v('p', {}, 'fine'), v('img', { src: 'x' })], () => {});
    assert.deepEqual([refused.length, refused[0].className, refused[0].getAttribute('role')], [1, 'banner bad', 'alert']);
    assert.match(refused[0].textContent, /This screen was not shown: "img" is not an element a screen may use/);
    assert.equal(page.find('img').length + page.find('script').length + page.find('iframe').length, 0);
    let got = null;
    const [btn] = wb.build([v('button', { on: { click: { do: 'reload' } } }, 'Again')], (action) => { got = action; });
    await btn.fire('click');
    assert.deepEqual(got, { do: 'reload' }, 'a control hands its action object to the workbench; it runs no text');
  } finally { page.restore(); await s.close(); cleanup(other); theDemo(); }
});

// ------------------------------------------------------------------ which program answers for an org

test('demo: every engine command in a demo project is answered by the simulation, a real project never is, and a demo has no login', async () => {
  const O = await import('../engine/lib/org.js');
  const { cliFor } = await import('../engine/lib/sfcli.js');
  const { recordedCost } = await import('../engine/lib/ui/cost.js');
  const d = theDemo();
  const cfg = loadConfig(d.root);
  // the test process points the engine at the stand-in CLI of the suite. In a demo folder that is not used: the simulation answers.
  assert.ok(process.env.ORGTOMO_SF_BIN && process.env.ORGTOMO_SF_BIN !== DEMO_TOOL, 'the suite runs with its own stand-in');
  assert.deepEqual([cliFor(d.root).bin, Object.keys(cliFor(d.root).env)], [DEMO_TOOL, [DEMO_ROOT_ENV]]);
  const read = O.query(d.root, cfg, { org: 'demo-dev', soql: 'SELECT Id FROM Case LIMIT 1' });
  assert.equal(typeof read.total, 'number', 'a plain engine call in a demo folder works without any preparation');
  assert.match(listBindings(d.root).filter((b) => b.org_name === 'demo-dev').at(-1).org_id, /^ORGTOMO-DEMO-/, 'and it met the simulated org only');
  assert.deepEqual(demoProblems(d.root), []);
  // a demo has nothing to log in to
  assert.throws(() => O.login(d.root, { ...cfg, safety: { ...cfg.safety, credentials: { ...(cfg.safety.credentials || {}), isolation: 'per-org' } } }, 'demo-dev'), (e) => ['DEMO_NO_LOGIN', 'SHARED_LOGIN'].includes(e.code));
  // the cost on Today comes from what the engine counted for this project
  const cost = recordedCost(d.root);
  assert.equal(cost.recorded, true);
  assert.ok(cost.metrics.find((m) => m.id === 'sf_calls').value > 0, 'the calls of the simulation were counted');
  assert.equal(cost.metrics.find((m) => m.id === 'tokens_in').value, null, 'no host reported tokens: there is no number, not a zero');
  assert.equal(todayView(d.root, { usage: recordedCost }).cost.state, 'recorded');
  // a real project is never answered by the simulation, also when the environment names it
  const ws = makeWorkspace();
  const was = process.env.ORGTOMO_SF_BIN;
  try {
    process.env.ORGTOMO_SF_BIN = DEMO_TOOL;
    assert.throws(() => cliFor(ws.root), (e) => e.code === 'NOT_A_DEMO');
    assert.throws(() => O.query(ws.root, ws.cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1' }), (e) => e.code === 'NOT_A_DEMO');
  } finally { process.env.ORGTOMO_SF_BIN = was; cleanup(ws); }
  // the demo command answers where no workspace is
  const outside = fs.mkdtempSync(path.join(path.dirname(d.root), 'nowhere-'));
  try {
    const cli = spawnSync(process.execPath, [path.join(HERE, '..', 'engine', 'cli.js'), 'demo', 'status', d.root], { cwd: outside, encoding: 'utf8', env: { ...process.env, ORGTOMO_WORKSPACE: '' } });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual([JSON.parse(cli.stdout).demo, JSON.parse(cli.stdout).usable], [true, true]);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});
