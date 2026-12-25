// Grounded answers: a read-only question about one org, answered only with
// facts that have a source. The same answer on every surface. What cannot be
// shown is said, an answer that was cut says so, and nothing is changed.
//
// The org is the invented freight org of the map tests
// (tests/fixtures/graph-cases/freight.mjs), once as local files only and once
// with a snapshot read from the stand-in CLI.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, fakeState, HERE } from './helpers.mjs';
import { FREIGHT, writeTree, permissionSet, fieldPermission } from './fixtures/graph-cases/freight.mjs';
import * as G from '../engine/lib/graph/query.js';
import * as B from '../engine/lib/brain.js';
import * as SN from '../engine/lib/snapshots.js';
import { ask, canonical, acceptAnswer, answerStats, renderAnswer, saveAnswer, groundFacts, termsOf, intentOf, PLATFORM_RULES, MAX_FACTS } from '../engine/lib/answers.js';
import { callTyped, TYPED_TOOLS } from '../engine/lib/hosts/tools.js';
import { checkBash } from '../engine/lib/guards/policy.js';
import { readSfJournal } from './fixtures/sim.mjs';
import { loadConfig } from '../engine/lib/config.js';
import { stringify } from '../engine/lib/yaml.js';
import { reEscape } from '../engine/lib/util.js';

const SRC = 'source/dev/force-app/main/default';
const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const code = (c) => (e) => e.code === c;
const FIELD = 'CustomField:Shipment__c.Status__c';
const cli = (ws, args, env = {}) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ws.root, encoding: 'utf8', env: { ...process.env, ORGTOMO_WORKSPACE: ws.root, ...env } }); return { status: r.status, json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })(), err: r.stderr }; };
const subjects = (a, kind = 'configuration') => a.facts.filter((f) => f.kind === kind).map((f) => f.subject).sort();
const withUser = (name, fn) => { const was = process.env.ORGTOMO_USER; process.env.ORGTOMO_USER = name; try { return fn(); } finally { if (was === undefined) delete process.env.ORGTOMO_USER; else process.env.ORGTOMO_USER = was; } };

let local = null;
/** The freight org as local files with its map built. No snapshot: the org itself was never read. */
function files() {
  if (local) return local;
  const ws = makeWorkspace({ production: null });
  writeTree(path.join(ws.root, SRC), FREIGHT);
  B.buildBrain(ws.root, ws.cfg, 'dev');
  local = ws;
  return ws;
}
after(() => { if (local) cleanup(local); });

const pick = (...starts) => Object.fromEntries(Object.entries(FREIGHT).filter(([f]) => starts.some((s) => f.startsWith(s))));
const SMALL = pick('objects/Shipment__c/', 'objects/Depot__c/', 'classes/ShipmentRules.', 'classes/ShipmentService.', 'classes/RateEngine.', 'classes/ShipmentRulesTest.', 'objects/Freight_Switch__mdt/', 'objects/Freight_Limits__c/', 'flows/Shipment_Before_Save.', 'flows/Shipment_After_Save.');
const version = (number, status) => ({ id: `301000000000${String(number).padStart(3, '0')}AAA`, number, status, modified: '2026-01-05T08:00:00.000+0000' });
const flowsOf = (tree) => Object.fromEntries(Object.keys(tree).filter((f) => f.startsWith('flows/')).map((f, i) => { const name = f.slice(6, -'.flow-meta.xml'.length); const active = /<status>Active<\/status>/.test(tree[f]); return [name, { versions: [version(900 + i, active ? 'Active' : 'Draft')], active: active ? 900 + i : null }]; }));
/** A workspace whose org (the stand-in CLI) and local files hold the same small tree, with one snapshot read from the org. */
function withSnapshot(tree = SMALL) {
  const ws = makeWorkspace({ production: null, overrides: { pipeline: { brain: { types: ['ApexClass', 'Flow', 'CustomObject'], standard_objects: [] } } } });
  writeTree(ws.orgDirs['t-dev'], tree);
  writeTree(path.join(ws.root, SRC), tree);
  fakeState(ws, { flows: { 't-dev': flowsOf(tree) } });
  B.buildBrain(ws.root, ws.cfg, 'dev');
  const r = SN.refreshSnapshot(ws.root, ws.cfg, 'dev');
  assert.equal(r.status, 'published', JSON.stringify({ status: r.status, reason: r.reason }));
  return ws;
}

// ------------------------------------------------------------------ what kind of question, and what kind of fact

test('routing: who can change a field is answered without a ticket: writers, grants, the scope, the sources and what cannot be shown', () => {
  const ws = files();
  const { root, cfg } = ws;
  const tickets = () => (fs.existsSync(path.join(root, 'vault', 'tickets')) ? fs.readdirSync(path.join(root, 'vault', 'tickets')).length : 0);
  const before = tickets();
  const calls = readSfJournal(ws.stateFile).length;
  const a = ask(root, cfg, { question: 'Who can change Shipment__c.Cost__c?', org: 'dev', limit: 30 });
  assert.equal(a.kind, 'access');
  assert.equal(a.subject, 'CustomField:Shipment__c.Cost__c');
  assert.equal(a.subject_how, 'named as Object.Field');
  // the active scope: this project, this org, and that the org itself was not read
  assert.deepEqual([a.scope.org, a.scope.snapshot, a.scope.read_at, typeof a.scope.project], ['dev', null, null, 'string']);
  assert.equal(a.status, 'PARTIAL', 'facts from local files only are not the whole answer about an org');
  // people: the permission sets that grant edit, each with the file and the line it was read from
  const grants = a.facts.filter((f) => /grants read, edit on/.test(f.text));
  assert.deepEqual(grants.map((f) => f.subject).sort(), ['PermissionSet:Freight_Agent', 'PermissionSet:Freight_Costs_Only']);
  for (const f of grants) { assert.equal(f.kind, 'configuration'); assert.match(f.sources[0].ref, /permissionsets\/Freight_.*\.permissionset-meta\.xml$/); assert.ok(f.sources[0].line > 0); assert.match(f.text, /Who holds PermissionSet:\w+ is not in metadata/); }
  // automation: what writes it, kept apart from who may edit it
  assert.ok(a.facts.some((f) => /writes CustomField:Shipment__c\.Cost__c/.test(f.text) && f.sources.some((s) => s.type === 'file' && s.line > 0)), JSON.stringify(a.facts.map((f) => f.text)));
  // every fact has a place it was seen
  assert.ok(a.facts.filter((f) => f.kind === 'configuration').every((f) => f.sources.length > 0));
  // and the gaps are part of the answer
  const gaps = a.gaps.join(' | ');
  assert.match(gaps, /There is no snapshot of dev: these statements are about your local files/);
  assert.match(gaps, /Record access \(sharing rules, roles, manual shares\) is not in the map/);
  assert.match(gaps, /No test user is described for dev/);
  assert.match(gaps, /Integrations, reporting tools and API clients read and write fields without leaving a trace in metadata/);
  // no ticket was opened, no org was contacted
  assert.equal(tickets(), before);
  assert.equal(readSfJournal(ws.stateFile).length, calls, 'the answer came from what is on this machine');
});

test('routing: writers, readers, what runs and what a thing is are different questions with different facts', () => {
  const { root, cfg } = files();
  assert.deepEqual(['who can edit X', 'what sets X', 'what happens when a shipment is saved', 'where is X used', 'tell me about X'].map(intentOf), ['access', 'writers', 'runs', 'readers', 'about']);
  const w = ask(root, cfg, { question: 'What writes Shipment__c.Status__c?', limit: 30 });
  assert.equal(w.kind, 'writers');
  assert.deepEqual(subjects(w), ['ApexClass:ShipmentRules', 'ApexClass:ShipmentRulesTest', 'ApexClass:ShipmentService', 'Flow:Shipment_After_Save']);
  assert.ok(w.facts.every((f) => /writes CustomField:Shipment__c\.Status__c/.test(f.text)));
  const r = ask(root, cfg, { question: 'Where is Shipment__c.Status__c used?', limit: 30 });
  assert.equal(r.kind, 'readers');
  assert.ok(subjects(r).includes('Flow:Shipment_Before_Save') && subjects(r).includes('Report:Freight/Open_Shipments'));
  assert.ok(!r.facts.some((f) => / writes /.test(f.text)), 'a question about readers does not list writers');
  // the snippet is the line of the file the fact rests on
  const svc = w.facts.find((f) => f.subject === 'ApexClass:ShipmentService');
  assert.match(svc.snippet, /Status__c = 'Saved'/);
  // what runs on a save: ordered steps from the configuration, and the reminder that configuration is not a run
  const run = ask(root, cfg, { question: 'What runs when Shipment__c is updated?', limit: 30 });
  assert.equal(run.kind, 'runs');
  assert.ok(run.facts.length >= 3 && run.facts.every((f) => /^Step \d/.test(f.text)));
  assert.ok(run.facts.findIndex((f) => f.subject === 'Flow:Shipment_Before_Save') < run.facts.findIndex((f) => f.subject === 'Flow:A_Shipment_Order'));
  assert.match(run.gaps.join(' | '), /What really ran for one record is only known from a recorded run/);
  // a draft flow on the object is not a step that runs: it is said apart, after what runs, with the reason
  const idea = run.facts.find((f) => f.subject === 'Flow:Shipment_Draft_Idea');
  assert.deepEqual([idea.runs, idea.state, idea.text], [false, 'not-running', 'Step 3 (Before-save flows): Flow:Shipment_Draft_Idea is configured here and does not run: its status is Draft.']);
  assert.equal(run.facts.indexOf(idea), run.facts.length - 1);
  assert.ok(run.facts.filter((f) => f !== idea).every((f) => f.runs === true && f.state !== 'not-running'));
  assert.ok(!run.facts.some((f) => /trigger order null/.test(f.text)), 'a flow without a trigger order value is not given one');
  // a plain "what is" question: the definition first, with its file
  const about = ask(root, cfg, { question: 'Tell me about Shipment__c.Status__c', limit: 30 });
  assert.equal(about.kind, 'about');
  assert.match(about.facts[0].text, /CustomField:Shipment__c\.Status__c \("Status"\), type Text, defined in source\/dev\/.*Status__c\.field-meta\.xml/);
  // whether something is ready is never answered here
  const ready = ask(root, cfg, { question: 'Is Shipment__c.Status__c ready to deploy?' });
  assert.match(ready.gaps.join(' | '), /decided by the gates of its ticket .* not here/);
  assert.ok(!ready.facts.some((f) => /\bready\b/i.test(f.text)));
});

test('routing: the example questions of the documentation are answered with facts, and an object named by a plain word is found', () => {
  const doc = fs.readFileSync(path.join(HERE, '..', 'docs', 'ANSWERS.md'), 'utf8');
  const examples = [...doc.matchAll(/^orgtomo ask "([^"]+)" --org ([a-z][a-z0-9_-]*)$/gm)].map((m) => ({ question: m[1], org: m[2] }));
  assert.ok(examples.length >= 3, `the page shows ${examples.length} example question(s)`);
  assert.ok(examples.some((e) => /^what runs when a case is saved\??$/i.test(e.question)), 'the page still offers the question about a save in plain words');
  const ws = makeWorkspace({ production: null });
  try {
    const { root, cfg } = ws;
    for (const o of new Set(examples.map((e) => e.org))) B.buildBrain(root, cfg, o);
    for (const e of examples) {
      const a = ask(root, cfg, { ...e, limit: 30 });
      assert.ok(['ANSWERED', 'PARTIAL'].includes(a.status), `${e.question}: ${a.status} ${JSON.stringify(a.gaps[0])}`);
      assert.ok(a.facts.some((f) => f.kind === 'configuration' && f.sources.length > 0), `${e.question}: no fact with a source`);
    }
    // an object is named the way people write it: "a case", "Case", "a Case record"
    for (const q of ['what runs when a case is saved', 'What runs when a Case is saved?', 'What runs when Case is saved?', 'What runs on Case update?', 'What runs when a Case record is updated?', 'What happens when a case gets updated?']) {
      const a = ask(root, cfg, { question: q, org: 'uat', limit: 30 });
      assert.deepEqual([a.kind, a.subject, a.subject_how], ['runs', 'CustomObject:Case', 'the object named in the question'], q);
      assert.deepEqual(subjects(a), ['ApexTrigger:CaseTrigger', 'Flow:Case_AfterSave_Notify_Owner', 'ValidationRule:Case.Require_Reason'], q);
    }
    // "saved" does not say whether the record is new: the answer is for an update and says so; "created" and "updated" need no such note
    const saved = ask(root, cfg, { question: 'What runs when a case is saved?', org: 'uat', limit: 30 });
    assert.match(saved.gaps.join(' | '), /The question does not say whether the record is new\. This is what runs when an existing Case record is updated\. For a new record, ask: what runs when Case is created\?/);
    for (const q of ['What runs when a case is created?', 'What runs when a new case is inserted?', 'What runs when a Case record is updated?']) assert.ok(!ask(root, cfg, { question: q, org: 'uat', limit: 30 }).gaps.some((g) => /does not say whether the record is new/.test(g)), q);
    // the event the question names is the event that is answered
    const texts = (q) => ask(root, cfg, { question: q, org: 'uat', limit: 30 }).facts.map((f) => f.text).join(' | ');
    assert.deepEqual([/Before triggers/.test(texts('What runs when a case is inserted?')), /Before triggers/.test(texts('What runs when a case is created?')), /Before triggers/.test(texts('What runs when a case is deleted?'))], [true, true, false], 'the trigger of this org runs before insert and before update, not on a delete');
    // any other question that names nothing but an object is about that object
    const about = ask(root, cfg, { question: 'Tell me about Case', org: 'uat' });
    assert.deepEqual([about.subject, about.subject_how], ['CustomObject:Case', 'the object named in the question']);
    // a word that is no object is still nothing: no guess
    assert.equal(ask(root, cfg, { question: 'What runs when a parcel is saved?', org: 'uat' }).status, 'UNKNOWN');
    assert.equal(ask(root, cfg, { question: 'What changed?', org: 'uat' }).status, 'NEEDS_SCOPE');
  } finally { cleanup(ws); }
  // the short form of a custom object, and a question whose main word is "runs" although it holds the word "update"
  const { root, cfg } = files();
  assert.equal(ask(root, cfg, { question: 'what happens when a shipment is saved' }).subject, 'CustomObject:Shipment__c');
  assert.deepEqual(['What runs on Case update?', 'what fires when a shipment changes', 'What sets Shipment__c.Status__c when a shipment is created?', 'Which triggers update the status?'].map(intentOf), ['runs', 'runs', 'writers', 'writers']);
});

test('routing: a component whose status nobody stated is not said to run: the answer names it as not known and is a part', () => {
  // the org and the local files hold the same tree; one trigger has no -meta.xml file, so nothing states whether it is active
  const types = { pipeline: { brain: { types: ['ApexClass', 'ApexTrigger', 'Flow', 'CustomObject'], standard_objects: [] } } };
  const bare = { 'triggers/ShipmentBareTrigger.trigger': 'trigger ShipmentBareTrigger on Shipment__c (before update) {\n}\n' };
  const ask2 = (tree) => {
    const ws = makeWorkspace({ production: null, overrides: types });
    try {
      writeTree(ws.orgDirs['t-dev'], tree);
      writeTree(path.join(ws.root, SRC), tree);
      fakeState(ws, { flows: { 't-dev': flowsOf(tree) } });
      B.buildBrain(ws.root, ws.cfg, 'dev');
      assert.equal(SN.refreshSnapshot(ws.root, ws.cfg, 'dev').status, 'published');
      return ask(ws.root, ws.cfg, { question: 'What runs when Shipment__c is updated?', limit: 30 });
    } finally { cleanup(ws); }
  };
  const whole = ask2(SMALL);
  assert.deepEqual([whole.status, whole.gaps.filter((g) => /Whether it runs is not known/.test(g))], ['ANSWERED', []], 'control: every component on the object states its status');
  const a = ask2({ ...SMALL, ...bare });
  assert.equal(a.status, 'PARTIAL');
  assert.ok(!a.facts.some((f) => f.subject === 'ApexTrigger:ShipmentBareTrigger'), 'it is in no fact: not as running, not as switched off');
  assert.deepEqual(a.gaps.filter((g) => /Whether it runs is not known/.test(g)), ['ApexTrigger:ShipmentBareTrigger is configured for this save (step 4, Before triggers), and the status of the trigger was not read: its -meta.xml file is not in the source. Whether it runs is not known: it is not listed as running.']);
  assert.deepEqual(subjects(a), subjects(whole), 'what runs is the same list as without it');
});

test('routing: a request to change something is refused, and a question about several projects or orgs asks which one', () => {
  const ws = files();
  const { root, cfg } = ws;
  const journal = readSfJournal(ws.stateFile).length;
  for (const q of ['Update Shipment__c.Status__c to Closed for all open shipments', 'please delete the flow Shipment_After_Save', 'Deploy ShipmentRules to uat', 'grant edit on Shipment__c.Cost__c to Freight_Agent', 'Can you activate Shipment_Draft_Idea', 'run the test class ShipmentRulesTest']) {
    const a = ask(root, cfg, { question: q });
    assert.equal(a.status, 'REFUSED', q);
    assert.deepEqual(a.facts, []);
    assert.match(a.gaps[0], /A question here changes nothing/);
    assert.match(a.next_safe_action, /Open a ticket/);
  }
  // "who can change" is a question, not a request
  assert.notEqual(ask(root, cfg, { question: 'Who can change Shipment__c.Cost__c?' }).status, 'REFUSED');
  assert.equal(readSfJournal(ws.stateFile).length, journal, 'a refusal contacts no org');
  // several projects: nothing of another project is read, and the orgs of this one are offered
  for (const q of ['Which flows write Status__c across all clients?', 'show every customer that uses Cost__c for all customers', 'what changed in other projects']) {
    const a = ask(root, cfg, { question: q });
    assert.equal(a.status, 'NEEDS_SCOPE', q);
    assert.match(a.gaps[0], /An answer is about one project\. This one is Test Co\. Nothing of another project is read from here/);
    assert.deepEqual(a.candidates.map((c) => c.ref), ['org:dev', 'org:uat', 'org:prod']);
  }
  // two orgs in one question
  const two = ask(root, cfg, { question: 'Is Shipment__c.Status__c the same in dev and in uat?' });
  assert.equal(two.status, 'NEEDS_SCOPE');
  assert.match(two.gaps[0], /The question names dev and uat\. An answer is about one org/);
  // a question that names nothing
  const vague = ask(root, cfg, { question: 'What changed?' });
  assert.equal(vague.status, 'NEEDS_SCOPE');
  assert.match(vague.gaps[0], /The question names no component/);
  // an org without a map, and production that is not connected
  const prod = ask(root, cfg, { question: 'What writes Shipment__c.Status__c?', org: 'prod' });
  assert.equal(prod.status, 'UNKNOWN');
  assert.match(prod.gaps[0], /There is no map of prod/);
  assert.match(prod.next_safe_action, /prod is production and is not connected/);
  assert.throws(() => ask(root, cfg, { question: 'What writes Shipment__c.Status__c?', org: 'nowhere' }));
  assert.throws(() => ask(root, cfg, { question: 'hm' }), code('BAD_QUESTION'));
  assert.throws(() => ask(root, cfg, { question: 'x'.repeat(601) }), code('BAD_QUESTION'));
});

// ------------------------------------------------------------------ which component is meant

test('ranking: a business word gives ranked candidates; an exact API name picks the right component among others of the same name', () => {
  const { root, cfg } = files();
  // "status" fits three fields: the answer is the list, best match first, and no fact about any of them
  const amb = ask(root, cfg, { question: 'What writes the status?' });
  assert.equal(amb.status, 'NEEDS_SCOPE');
  assert.deepEqual(amb.facts, []);
  assert.deepEqual(amb.candidates.map((c) => c.ref).slice(0, 3), ['CustomField:Depot__c.Status__c', 'CustomField:Shipment__c.Status__c', 'CustomField:Shipment__c.shipx__Status__c']);
  assert.ok(amb.candidates[0].score >= amb.candidates[1].score && amb.candidates[1].score > amb.candidates[2].score);
  assert.match(amb.candidates[0].why, /label "Status"/);
  assert.match(amb.gaps[0], /More than one component fits the words of the question/);
  // the API name alone is still two fields; the field with the namespace prefix is another name and is not among them
  const api = ask(root, cfg, { question: 'What writes Status__c?' });
  assert.equal(api.status, 'NEEDS_SCOPE');
  assert.deepEqual(api.candidates.map((c) => c.ref).sort(), ['CustomField:Depot__c.Status__c', 'CustomField:Shipment__c.Status__c']);
  assert.ok(api.candidates.every((c) => /has the API name Status__c on (Depot__c|Shipment__c)/.test(c.why)));
  // Object.Field decides
  const exact = ask(root, cfg, { question: 'What writes Depot__c.Status__c?', limit: 30 });
  assert.equal(exact.subject, 'CustomField:Depot__c.Status__c');
  assert.ok(!subjects(exact).includes('ApexClass:ShipmentService'), 'a writer of the other Status__c is not mixed in');
  // so does the object named in words
  assert.equal(ask(root, cfg, { question: 'What writes Status__c on shipment?' }).subject, 'CustomField:Shipment__c.Status__c');
  // the prefixed name is its own component
  const ns = ask(root, cfg, { question: 'Where is shipx__Status__c used?' });
  assert.equal(ns.subject, 'CustomField:Shipment__c.shipx__Status__c');
  assert.equal(ns.subject_how, 'the only component with this API name');
  // an exact reference
  assert.equal(ask(root, cfg, { question: 'What uses ApexClass:ShipmentRules?' }).subject, 'ApexClass:ShipmentRules');
  // nothing matches: said as "not found in what the map can read", never as "does not exist"
  const none = ask(root, cfg, { question: 'What writes Warranty_Code__c?' });
  assert.equal(none.status, 'UNKNOWN');
  assert.match(none.gaps[0], /Nothing in the map of dev matches "Warranty_Code__c"\. That means it was not found in what the map can read; it does not mean it does not exist/);
  // how a question is read
  assert.deepEqual(termsOf('What writes Shipment__c.Status__c and ApexClass:ShipmentRules or Freight_Tier__c?'), { refs: ['ApexClass:ShipmentRules'], dotted: ['Shipment__c.Status__c'], api: ['Freight_Tier__c'], quoted: [], words: [] });
});

test('ranking: an answer that was cut says so, gives a way to go on, and is not a complete answer', () => {
  const { root, cfg } = files();
  const all = ask(root, cfg, { question: 'Tell me about Shipment__c.Status__c', limit: MAX_FACTS });
  const total = all.coverage.total;
  assert.ok(total >= 9, `${total} facts`);
  assert.match(all.facts[0].text, /defined in source\/dev\//, 'the definition comes first');
  assert.equal(all.coverage.truncated, false);
  // the same question, three facts a page
  const first = ask(root, cfg, { question: 'Tell me about Shipment__c.Status__c', limit: 3 });
  assert.deepEqual([first.coverage.shown, first.coverage.total, first.coverage.truncated, first.complete], [3, total, true, false]);
  assert.equal(first.status, 'PARTIAL');
  assert.match(first.next.cursor, /^cur_[0-9a-f]+$/);
  assert.match(first.next_safe_action, /Read the rest with the cursor before concluding anything/);
  assert.match(renderAnswer(first), new RegExp(`3 of ${total} facts are here\\. The answer was cut`));
  // "nothing else writes it?" on a cut answer is not turned into a yes or a no
  const neg = ask(root, cfg, { question: 'Does nothing else use Shipment__c.Status__c?', limit: 2 });
  assert.equal(neg.complete, false);
  assert.notEqual(neg.status, 'ANSWERED');
  // reading on gives the rest, in the same order, with nothing twice and nothing lost
  const seen = [...first.facts.map((f) => f.id)];
  let page = first;
  let guard = 0;
  while (page.next && guard++ < 20) { page = ask(root, cfg, { cursor: page.next.cursor }); seen.push(...page.facts.map((f) => f.id)); assert.equal(page.status, 'PARTIAL', 'a later page is still a part'); }
  assert.deepEqual(seen, all.facts.map((f) => f.id));
  assert.equal(new Set(seen).size, total);
  assert.equal(page.next, null);
  assert.equal(ask(root, cfg, { question: 'x y z', limit: 9999 }).coverage.shown <= MAX_FACTS, true);
});

test('ranking: a list that is longer than one read of the map is read to its end; when the answer reads only a part of it, the answer says so and is a part', () => {
  const N = 230;
  const sets = Object.assign({}, ...Array.from({ length: N }, (_, i) => permissionSet(`Freight_Set_${String(i).padStart(3, '0')}`, fieldPermission('Shipment__c.Status__c', true, true))));
  const ws = makeWorkspace({ production: null });
  try {
    const { root, cfg } = ws;
    writeTree(path.join(root, SRC), { ...SMALL, ...sets });
    B.buildBrain(root, cfg, 'dev');
    assert.equal(G.links(root, 'dev', FIELD, { dir: 'in', kind: 'grants', limit: 500 }).total, N, 'control: the map holds every grant');
    const q = 'Who has access to Shipment__c.Status__c?';
    const pages = (o) => { const seen = []; const gaps = new Set(); let a = ask(root, cfg, { question: q, limit: MAX_FACTS, ...o }); let guard = 0; for (;;) { seen.push(...a.facts); for (const g of a.gaps) gaps.add(g); if (!a.next || guard++ > 20) break; a = ask(root, cfg, { cursor: a.next.cursor, ...o }); } return { grants: new Set(seen.filter((f) => /grants read, edit on/.test(f.text)).map((f) => f.subject)), gaps: [...gaps], last: a }; };
    // every grant is in the answer, over its pages, and nothing says that something was left out
    const all = pages({});
    assert.equal(all.grants.size, N);
    assert.deepEqual(all.gaps.filter((g) => /this answer read the first/.test(g)), []);
    // an answer that reads fewer links than the map holds says how many there are, how many it read and how to read the rest
    const part = pages({ maxLinks: 100 });
    assert.equal(part.grants.size, 100);
    assert.deepEqual(part.gaps.filter((g) => /this answer read the first/.test(g)), [`${N} components hold a "grants" link to ${FIELD} in the map of dev; this answer read the first 100. The rest: orgtomo brain links dev ${FIELD} --dir in --kind grants --limit 500 --offset 100`]);
    assert.equal(part.last.complete, false, 'the last page of a list that was not read to its end is not a complete answer');
    assert.equal(part.last.status, 'PARTIAL');
    assert.match(part.last.next_safe_action, /This answer did not read every link/);
  } finally { cleanup(ws); }
  // the same for the users of a component, where the answer fits on one page: fewer links read than the map holds is PARTIAL, never ANSWERED
  const snap = withSnapshot();
  try {
    const { root, cfg } = snap;
    const q = 'Tell me about Shipment__c.Status__c';
    const whole = ask(root, cfg, { question: q, limit: 30 });
    assert.deepEqual([whole.status, whole.complete, whole.gaps.filter((g) => /this answer read the first/.test(g))], ['ANSWERED', true, []]);
    const cut = ask(root, cfg, { question: q, limit: 30, maxLinks: 2 });
    assert.deepEqual([cut.status, cut.complete, cut.coverage.truncated], ['PARTIAL', false, false]);
    assert.ok(cut.facts.length < whole.facts.length);
    const said = new RegExp(`\\d+ link\\(s\\) point at ${reEscape(FIELD)} in the map of dev; this answer read the first 2\\. The rest: orgtomo brain consumers dev ${reEscape(FIELD)} --limit 1000`);
    assert.match(cut.gaps.join(' | '), said);
    // the two links that were read hold no writer: "what writes it" is then unknown, with the same sentence, and never an empty ANSWERED
    const writers = ask(root, cfg, { question: 'What writes Shipment__c.Status__c?', limit: 30, maxLinks: 2 });
    assert.deepEqual([writers.status, writers.facts.length], ['UNKNOWN', 0]);
    assert.match(writers.gaps.join(' | '), said);
    // the answer that read a part is not the stored answer of somebody who asks for all of it
    const again = ask(root, cfg, { question: q, limit: 30 });
    assert.deepEqual([again.status, again.facts.length, again.cost.cache], ['ANSWERED', whole.facts.length, 'hit']);
  } finally { cleanup(snap); }
});

// ------------------------------------------------------------------ every fact is checked

test('validation: the local files and the org are two statements, each with its time, its source and who read', () => {
  const ws = withSnapshot();
  const { root, cfg } = ws;
  try {
    // the same in both: one statement, verified, with both sources
    let a = ask(root, cfg, { question: 'What writes Shipment__c.Status__c?', limit: 30 });
    assert.equal(a.status, 'ANSWERED', JSON.stringify(a.gaps));
    assert.match(a.scope.snapshot, /./);
    assert.match(a.scope.read_at, /^\d{4}-\d{2}-\d{2}T/);
    const svc = a.facts.find((f) => f.subject === 'ApexClass:ShipmentService');
    assert.equal(svc.state, 'verified');
    assert.deepEqual(svc.sources.map((s) => s.type), ['file', 'org']);
    assert.equal(svc.sources[1].at, a.scope.read_at);
    assert.match(svc.sources[1].ref, new RegExp(`^snapshot ${a.scope.snapshot} of dev$`));
    assert.ok(!JSON.stringify(a).includes('t-dev@example.test'), 'the user name of the org login is not shown in full');

    // a flow that exists only as a draft in the local files: a local statement, apart from what the org holds
    const draft = FREIGHT['flows/Shipment_After_Save.flow-meta.xml'].replace('<status>Active</status>', '<status>Draft</status>').replace(/Shipment_After_Save/g, 'Shipment_Close_Idea').replace('Shipment After Save', 'Shipment Close Idea');
    fs.writeFileSync(path.join(root, SRC, 'flows', 'Shipment_Close_Idea.flow-meta.xml'), draft);
    B.buildBrain(root, cfg, 'dev');
    a = ask(root, cfg, { question: 'What writes Shipment__c.Status__c?', limit: 30 });
    const idea = a.facts.find((f) => /Shipment_Close_Idea/.test(f.subject));
    assert.ok(idea, JSON.stringify(a.facts.map((f) => [f.subject, f.state])));
    assert.equal(idea.state, 'local-only');
    assert.equal(idea.runs, false, 'that it does not run is said as its own answer, not only in the text');
    assert.equal(a.facts.find((f) => f.subject === 'Flow:Shipment_After_Save').runs, true);
    assert.match(idea.text, /in a version that does not run \(a draft or a version that is not active\)/);
    assert.ok(idea.sources.every((s) => s.type === 'file'), 'the org is not named as a source of something it does not hold');
    assert.equal(a.facts.find((f) => f.subject === 'Flow:Shipment_After_Save').state, 'verified', 'the live statement stands next to it');
    assert.notEqual(a.status, 'CONFLICT', 'a draft is not a disagreement with the org');

    // a running writer that only the local files have: the org, read fresh, says something else
    fs.writeFileSync(path.join(root, SRC, 'classes', 'ShipmentCloser.cls'), "public class ShipmentCloser {\n    public static void close(Shipment__c s) { s.Status__c = 'Closed'; update s; }\n}\n");
    fs.writeFileSync(path.join(root, SRC, 'classes', 'ShipmentCloser.cls-meta.xml'), FREIGHT['classes/ShipmentService.cls-meta.xml']);
    B.buildBrain(root, cfg, 'dev');
    a = ask(root, cfg, { question: 'What writes Shipment__c.Status__c?', limit: 30 });
    assert.equal(a.status, 'CONFLICT');
    const closer = a.facts.find((f) => f.subject === 'ApexClass:ShipmentCloser');
    assert.equal(closer.state, 'local-only');
    assert.match(closer.text, new RegExp(`in your local files\\. The org, as it was read at ${reEscape(a.scope.read_at)}, does not show this`));
    assert.match(a.gaps[0], /The local files and dev, as it was read at .*, do not say the same\. Both statements are given/);
    assert.equal(a.next_safe_action, 'orgtomo snapshot refresh dev');

    // something was reported changed in the org after it was read: what is known is marked as out of date
    fs.rmSync(path.join(root, SRC, 'classes', 'ShipmentCloser.cls')); fs.rmSync(path.join(root, SRC, 'classes', 'ShipmentCloser.cls-meta.xml'));
    fs.rmSync(path.join(root, SRC, 'flows', 'Shipment_Close_Idea.flow-meta.xml'));
    B.buildBrain(root, cfg, 'dev');
    SN.recordChange(root, cfg, 'dev', { kind: 'human_confirmed', refs: [FIELD], source: 'terminal', payload: { note: 'the field was changed by hand' } });
    a = ask(root, cfg, { question: 'What writes Shipment__c.Status__c?', limit: 30 });
    assert.equal(a.status, 'PARTIAL');
    assert.ok(a.facts.filter((f) => f.kind === 'configuration').every((f) => f.state === 'stale'));
    assert.match(a.gaps.join(' | '), /CustomField:Shipment__c\.Status__c may be out of date in dev: .* Read the org again before relying on this: orgtomo snapshot refresh dev/);
  } finally { cleanup(ws); }
});

test('validation: "nothing else", a rule of the platform without a verified reference, and a rule for another API version are not answered from thin air', () => {
  const { root, cfg } = files();
  // a universal negative with nothing found: unknown, with the places the map cannot see, never "none"
  const unused = ask(root, cfg, { question: 'Is Shipment__c.Depot_Region__c unused, can I delete it?' });
  assert.equal(unused.subject, 'CustomField:Shipment__c.Depot_Region__c');
  assert.equal(unused.status, 'UNKNOWN');
  assert.match(unused.gaps[0], /No use of CustomField:Shipment__c\.Depot_Region__c was found in what the map can read\. That is not the same as "none"/);
  assert.match(unused.gaps.join(' | '), /Integrations, reporting tools and API clients/);
  assert.ok(!JSON.stringify(unused).match(/\b(is unused|safe to delete|can be deleted)\b/i));
  // a universal negative that is false: the users are the answer
  const used = ask(root, cfg, { question: 'Does nothing else write Shipment__c.Status__c?', limit: 30 });
  assert.match(used.gaps[0], /The facts below show what is involved/);
  assert.ok(subjects(used).length >= 4);
  // a rule of the platform: only from the list of verified references, with the reference, for the API version of the project (62.0 here)
  const mode = ask(root, cfg, { question: 'Does Apex run in user mode or system mode by default?' });
  assert.equal(mode.kind, 'platform');
  assert.deepEqual(mode.facts.map((f) => [f.kind, f.text, f.sources[0].ref]), [['platform-rule', 'In API version 66.0 and earlier, system mode is the default for Apex. (this project: API 62.0)', 'Apex Developer Guide, "Set an API version"']]);
  assert.ok(!mode.facts.some((f) => /67\.0 and later/.test(f.text)), 'the rule of another API version is not stated for this project');
  // the same question in a project on a newer API version gets the other half
  const newer = { ...cfg, pipeline: { ...cfg.pipeline, api_version: '67.0' } };
  assert.match(ask(root, newer, { question: 'Does Apex run in user mode or system mode by default?' }).facts[0].text, /^In API version 67\.0 and later, Apex runs in user context by default\. \(this project: API 67\.0\)$/);
  // a rule nobody verified: said so, not answered from memory
  for (const q of ['What is the governor limit for SOQL queries in one transaction?', 'What is the order of execution on the platform?']) {
    const a = ask(root, cfg, { question: q });
    assert.equal(a.status, 'UNKNOWN', q);
    assert.deepEqual(a.facts, []);
    assert.match(a.gaps[0], /No verified reference for this rule of the platform is on record .* It is not answered from memory/);
  }
  for (const r of PLATFORM_RULES) { assert.ok(r.source.ref.length > 10 && /^\d{4}-\d{2}-\d{2}$/.test(r.source.at), r.id); assert.ok(r.versions.every((v) => v.text.length > 30)); }
});

test('validation: what a component is, is only stated with the place its definition was seen; a name others use, with no file and no org read of its own, is a gap', () => {
  const ws = withSnapshot();
  const { root, cfg } = ws;
  try {
    // control: the field has a file, and the org as it was read holds it too: one statement, with both places
    const known = ask(root, cfg, { question: 'Tell me about Shipment__c.Status__c', limit: 30 });
    assert.deepEqual([known.status, known.facts[0].state, known.facts[0].sources.map((s) => s.type)], ['ANSWERED', 'verified', ['file', 'org']]);
    assert.match(known.facts[0].sources[1].ref, new RegExp(`^snapshot ${known.scope.snapshot} of dev$`));
    // the Id of the object: classes read it, and no file of its own was ever retrieved, from the local tree or from the org
    const a = ask(root, cfg, { question: 'Tell me about CustomField:Shipment__c.Id', limit: 30 });
    assert.equal(a.subject, 'CustomField:Shipment__c.Id');
    assert.ok(!a.facts.some((f) => f.subject === a.subject), `no fact says what it is: ${JSON.stringify(a.facts.filter((f) => f.subject === a.subject))}`);
    assert.ok(a.facts.length > 0 && a.facts.every((f) => f.sources.length > 0), 'who names it is still listed, each with its place');
    assert.ok(a.facts.every((f) => f.state !== 'org-only' || f.sources.some((s) => s.type === 'org')), '"the org holds it" is never said without a read of the org');
    assert.equal(a.status, 'PARTIAL', 'an answer that cannot say what its subject is, is not a whole answer');
    assert.match(a.gaps.join(' | '), /CustomField:Shipment__c\.Id is named by other components, and its own definition was not read: .*the org, as it was read at .*, did not hand it out/);
  } finally { cleanup(ws); }
  // local files only: the definition is a local statement, and a name nobody defines and nobody uses in a way that counts is unknown
  const local = files();
  const mine = ask(local.root, local.cfg, { question: 'Tell me about Shipment__c.Status__c', limit: 30 });
  assert.deepEqual([mine.facts[0].state, mine.facts[0].sources.map((s) => s.type)], ['local-only', ['file']], 'without a read of the org, nothing is "verified"');
  const none = ask(local.root, local.cfg, { question: 'Tell me about CustomObject:Account', limit: 30 });
  assert.deepEqual([none.status, none.facts.filter((f) => f.kind !== 'suggestion')], ['UNKNOWN', []]);
  assert.match(none.gaps.join(' | '), /CustomObject:Account is named by other components, and its own definition was not read: .*the org was not read/);
  // the rule itself, for any part of the service: no place, no fact
  const made = groundFacts([{ id: 'F-1', kind: 'configuration', subject: 'X', text: 'X does a thing.', state: 'org-only', sources: [] }, { id: 'F-2', kind: 'configuration', subject: 'Y', text: 'Y does a thing.', state: 'org-only', sources: [{ type: 'file', ref: 'a.cls' }] }, { id: 'F-3', kind: 'platform-rule', subject: 'r', text: 'A rule.', state: 'verified', sources: [{ type: 'reference', ref: 'a guide' }] }]);
  assert.deepEqual(made.map((f) => [f.kind, f.state]), [['suggestion', 'unverified'], ['configuration', 'unverified'], ['platform-rule', 'verified']]);
  assert.match(made[0].text, /no file or org read stands behind this/);
});

// ------------------------------------------------------------------ one service, every surface

test('surfaces: the command line, the MCP tool, the function and the page in the vault give the same facts and the same status', () => {
  const ws = files();
  const { root, cfg } = ws;
  const q = 'What writes Shipment__c.Status__c?';
  const direct = ask(root, cfg, { question: q, org: 'dev', limit: 20 });
  const viaCli = cli(ws, ['ask', q, '--org', 'dev', '--limit', '20', '--save']);
  assert.equal(viaCli.status, 0, viaCli.err);
  const viaMcp = callTyped('orgtomo_ask', { question: q, org: 'dev', limit: 20 }, { root, cfg });
  assert.equal(viaMcp.isError, false);
  assert.deepEqual(canonical(viaCli.json), canonical(direct));
  assert.deepEqual(canonical(viaMcp.structuredContent), canonical(direct));
  assert.ok(direct.facts.length >= 4 && canonical(direct).facts.every((f) => f.sources.length > 0));
  // the page: the same fact ids, the same status, the same gaps
  const page = fs.readFileSync(path.join(root, viaCli.json.saved), 'utf8');
  assert.match(viaCli.json.saved, /^vault\/answers\/ans_[0-9a-f]+\.md$/);
  assert.match(page, new RegExp(`\\*\\*Status:\\*\\* ${direct.status}`));
  assert.deepEqual([...page.matchAll(/`(F-[0-9a-f]{10})`/g)].map((m) => m[1]), direct.facts.map((f) => f.id));
  for (const g of direct.gaps) assert.ok(page.includes(g), g);
  assert.equal(renderAnswer(viaCli.json), page, 'the page is the rendering of the same answer');
  assert.match(saveAnswer(root, direct), /^vault\/answers\//);
  // the tool is listed as a read tool with a checked argument list
  const tool = TYPED_TOOLS.find((t) => t.name === 'orgtomo_ask');
  assert.match(tool.description, /It never changes anything and never says that work is ready\. Read-only\./);
  for (const bad of [{ question: q, actor: 'lead' }, { question: 'x' .repeat(700) }, { question: q, limit: 500 }, { question: q, org: '../uat' }, { cursor: 'cur_../../x' }, {}]) assert.equal(callTyped('orgtomo_ask', bad, { root, cfg }).isError, true, JSON.stringify(bad));
  assert.equal(callTyped('orgtomo_ask', { question: 'Delete Shipment__c.Status__c now' }, { root, cfg }).structuredContent.status, 'REFUSED');
  // an agent may ask; it cannot ask in another user's name
  const sh = (cmd) => checkBash(cmd, { cfg, root, agent: 'analyst' }).decision;
  assert.equal(sh(`orgtomo ask "${q}" --org dev`), 'allow');
  assert.equal(sh(`ORGTOMO_USER=someone orgtomo ask "${q}"`), 'deny');
});

test('budgets: the cost of an answer is measured, the same question is not worked out twice, and a used-up budget drops only what is optional', () => {
  const ws = makeWorkspace({ production: null });
  const { root, cfg } = ws;
  try {
    writeTree(path.join(root, SRC), FREIGHT);
    B.buildBrain(root, cfg, 'dev');
    const q = 'What writes Shipment__c.Status__c?';
    const a = ask(root, cfg, { question: q, limit: 20 });
    assert.equal(a.cost.cache, 'miss');
    assert.equal(a.cost.chars, JSON.stringify(canonical(a)).length, 'the size is the size of what was returned');
    assert.equal(a.cost.approx_tokens, Math.ceil(a.cost.chars / 4));
    assert.match(a.cost.approx_tokens_method, /estimated from the size of the answer/);
    // asked again with nothing changed: the stored answer, with a new id, the same facts
    const b = ask(root, cfg, { question: '  what WRITES   Shipment__c.Status__c? ', limit: 20 });
    assert.equal(b.cost.cache, 'hit', 'capital letters and spaces do not make another question');
    const c = ask(root, cfg, { question: q, limit: 20 });
    assert.equal(c.cost.cache, 'hit');
    assert.equal(ask(root, cfg, { question: 'Which components write Shipment__c.Status__c?', limit: 20 }).cost.cache, 'miss', 'another wording is another question');
    assert.equal(ask(root, cfg, { question: q, limit: 5 }).cost.cache, 'miss', 'another page size is another answer');
    assert.notEqual(c.id, a.id);
    assert.deepEqual(canonical(c), canonical(a));
    // the files change: the stored answer is not used
    fs.writeFileSync(path.join(root, SRC, 'classes', 'ShipmentCloser.cls'), "public class ShipmentCloser {\n    public static void close(Shipment__c s) { s.Status__c = 'Closed'; update s; }\n}\n");
    fs.writeFileSync(path.join(root, SRC, 'classes', 'ShipmentCloser.cls-meta.xml'), FREIGHT['classes/ShipmentService.cls-meta.xml']);
    B.buildBrain(root, cfg, 'dev');
    const d = ask(root, cfg, { question: q, limit: 20 });
    assert.equal(d.cost.cache, 'miss');
    assert.ok(subjects(d).includes('ApexClass:ShipmentCloser'));
    // another user does not get the first user's stored answer handed over as theirs
    assert.equal(withUser('priya.owner', () => ask(root, cfg, { question: q, limit: 20 })).cost.cache, 'miss');

    // the budget for optional work is used up: the source lines are left out and that is said; the facts and their sources are all there
    const tight = ask(root, cfg, { question: 'Where is Shipment__c.Status__c used?', limit: 20, allowOptional: () => ({ ok: false, why: 'the budget of this ticket is used up' }) });
    const full = ask(root, cfg, { question: 'Where is Shipment__c.Status__c used?', limit: 20 });
    assert.deepEqual(tight.skipped, ['source lines (the budget of this ticket is used up)']);
    assert.equal(full.cost.cache, 'miss', 'an answer that was made with less work is not handed to the next asker');
    assert.ok(tight.facts.every((f) => f.snippet === undefined) && full.facts.some((f) => f.snippet));
    assert.deepEqual(tight.facts.map((f) => [f.id, f.kind, f.state, f.sources]), full.facts.map((f) => [f.id, f.kind, f.state, f.sources]));
    assert.deepEqual([tight.status, tight.gaps], [full.status, full.gaps], 'no check was skipped: the same status and the same gaps');

    // what was accepted, and what it cost
    assert.equal(acceptAnswer(root, a.id, { by: 'dana.lead' }).accepted_by, 'dana.lead');
    const refused = ask(root, cfg, { question: 'Delete Shipment__c.Status__c' });
    assert.throws(() => acceptAnswer(root, refused.id), code('NOT_AN_ANSWER'));
    assert.throws(() => acceptAnswer(root, 'ans_nope'), code('NOT_FOUND'));
    const st = answerStats(root);
    assert.equal(st.accepted, 1);
    assert.equal(st.answers, 10);
    assert.equal(st.from_cache, 2);
    assert.equal(st.by_status.REFUSED, 1);
    assert.equal(st.chars_per_accepted_answer, st.chars, 'every answer that was given is counted against the one that was used');
    assert.equal(st.approx_tokens_per_accepted_answer, Math.ceil(st.chars / 4));
    assert.match(st.note, /Tokens a model really used are only known when the host reports them/);
    assert.deepEqual(cli(ws, ['ask', 'stats']).json.accepted, 1);
    // the log holds the question with addresses masked, never in full
    const mail = ask(root, cfg, { question: 'What writes the field that holds dana.lee@customer.example on Shipment__c.Status__c?' });
    assert.ok(!JSON.stringify(mail).includes('dana.lee@customer.example'));
  } finally { cleanup(ws); }
});

test('budgets: a stored answer is not handed out again once its subject was reported changed, and neither is the rest of a cut answer', () => {
  const ws = withSnapshot();
  const { root, cfg } = ws;
  try {
    const q = 'What writes Shipment__c.Status__c?';
    const brief = (a) => [a.status, a.cost.cache, [...new Set(a.facts.map((f) => f.state))].sort(), a.gaps.some((g) => /may be out of date/.test(g))];
    assert.deepEqual(brief(ask(root, cfg, { question: q, limit: 30 })), ['ANSWERED', 'miss', ['verified'], false]);
    assert.deepEqual(brief(ask(root, cfg, { question: q, limit: 30 })), ['ANSWERED', 'hit', ['verified'], false], 'control: with nothing changed, the stored answer is used');
    const cut = ask(root, cfg, { question: q, limit: 2 });
    assert.match(cut.next.cursor, /^cur_/);
    // somebody reports that the field was changed in the org. No file changes, the map is not built again, the org is not read again.
    SN.recordChange(root, cfg, 'dev', { kind: 'human_confirmed', refs: [FIELD], source: 'terminal', payload: { note: 'the field was changed by hand' } });
    assert.equal(SN.freshness(root, cfg, 'dev', [FIELD]).items[0].semantic, 'STALE');
    const after = ask(root, cfg, { question: q, limit: 30 });
    assert.deepEqual(brief(after), ['PARTIAL', 'miss', ['stale'], true], 'the same question is worked out again and says that the subject may be out of date');
    assert.throws(() => ask(root, cfg, { cursor: cut.next.cursor }), (e) => e.code === 'STALE_CURSOR' && /a change was reported/.test(e.message));
    // asked once more with nothing new: the answer that is stored now is the one that says "out of date"
    assert.deepEqual(brief(ask(root, cfg, { question: q, limit: 30 })), ['PARTIAL', 'hit', ['stale'], true]);
    // a change reported for another component of the same org is also a reason to work the answer out again: the stored one says nothing about it
    SN.recordChange(root, cfg, 'dev', { kind: 'human_confirmed', refs: ['ApexClass:ShipmentService'], source: 'terminal', payload: { note: 'a writer was changed by hand' } });
    assert.equal(ask(root, cfg, { question: q, limit: 30 }).cost.cache, 'miss');
  } finally { cleanup(ws); }
});

test('cursors: a cursor of another user, of another project, an old one, or one from before the files changed is refused', () => {
  const ws = makeWorkspace({ production: null });
  const other = makeWorkspace({ production: null, company: 'Other Co' });
  try {
    for (const w of [ws, other]) { writeTree(path.join(w.root, SRC), FREIGHT); process.env.FAKE_SF_STATE = w.stateFile; process.env.ORGTOMO_HOME = w.home; B.buildBrain(w.root, w.cfg, 'dev'); }
    process.env.FAKE_SF_STATE = ws.stateFile; process.env.ORGTOMO_HOME = ws.home;
    const q = 'Tell me about Shipment__c.Status__c';
    const first = withUser('dana.lead', () => ask(ws.root, ws.cfg, { question: q, limit: 2 }));
    const cur = first.next.cursor;
    // another user
    assert.throws(() => withUser('priya.owner', () => ask(ws.root, ws.cfg, { cursor: cur })), (e) => e.code === 'CURSOR_SCOPE' && /given to another user/.test(e.message));
    // another project: the cursor is not known there, and nothing of this project is answered
    process.env.ORGTOMO_HOME = other.home;
    assert.throws(() => withUser('dana.lead', () => ask(other.root, other.cfg, { cursor: cur })), code('STALE_CURSOR'));
    process.env.ORGTOMO_HOME = ws.home;
    // another org than the one the answer is about
    assert.throws(() => withUser('dana.lead', () => ask(ws.root, ws.cfg, { cursor: cur, org: 'uat' })), code('CURSOR_SCOPE'));
    // made up
    assert.throws(() => withUser('dana.lead', () => ask(ws.root, ws.cfg, { cursor: 'cur_0000000000000000' })), code('STALE_CURSOR'));
    // the right user, in time: it works, and the page follows the first one
    const second = withUser('dana.lead', () => ask(ws.root, ws.cfg, { cursor: cur }));
    assert.equal(second.coverage.from, 2);
    assert.equal(second.question, first.question);
    assert.ok(second.facts.every((f) => !first.facts.some((x) => x.id === f.id)));
    // too old
    const late = second.next.cursor;
    process.env.ORGTOMO_NOW = new Date(Date.now() + 16 * 60_000).toISOString();
    try { assert.throws(() => withUser('dana.lead', () => ask(ws.root, ws.cfg, { cursor: late })), (e) => e.code === 'STALE_CURSOR' && /older than 15 minutes/.test(e.message)); } finally { delete process.env.ORGTOMO_NOW; }
    // the files changed and the map was built again: the rest of the old answer is not handed out
    const open = withUser('dana.lead', () => ask(ws.root, ws.cfg, { question: q, limit: 2 }));
    fs.writeFileSync(path.join(ws.root, SRC, 'classes', 'ShipmentCloser.cls'), "public class ShipmentCloser {\n    public static void close(Shipment__c s) { s.Status__c = 'Closed'; update s; }\n}\n");
    fs.writeFileSync(path.join(ws.root, SRC, 'classes', 'ShipmentCloser.cls-meta.xml'), FREIGHT['classes/ShipmentService.cls-meta.xml']);
    process.env.ORGTOMO_NOW = new Date(Date.now() + 2000).toISOString();
    try {
      B.buildBrain(ws.root, ws.cfg, 'dev');
      assert.throws(() => withUser('dana.lead', () => ask(ws.root, ws.cfg, { cursor: open.next.cursor })), (e) => e.code === 'STALE_CURSOR' && /What this answer rested on has changed since the cursor was given/.test(e.message));
    } finally { delete process.env.ORGTOMO_NOW; }
    // through the tool: the refusal is an error answer with its code, not a page
    const viaTool = withUser('priya.owner', () => callTyped('orgtomo_ask', { cursor: late }, { root: ws.root, cfg: ws.cfg }));
    assert.deepEqual([viaTool.isError, viaTool.structuredContent.code], [true, 'CURSOR_SCOPE']);
  } finally { cleanup(ws); cleanup(other); }
});

test('personas: with test users described, the answer says what each may do, and holds when the grants changed since they were read', () => {
  const ws = makeWorkspace({ production: null });
  const { root } = ws;
  try {
    const orgs = loadConfig(root).orgs;
    orgs.orgs.dev.personas = { Agent: { alias: 't-dev-agent', permission_sets: ['Freight_Agent'] }, Clerk: { alias: 't-dev-clerk', profile: 'Depot Clerk', assignments: 'complete' } };
    fs.writeFileSync(path.join(root, 'orgtomo.config', 'orgs.yaml'), stringify(orgs));
    const cfg = loadConfig(root);
    writeTree(path.join(root, SRC), FREIGHT);
    B.buildBrain(root, cfg, 'dev');
    const a = ask(root, cfg, { question: 'Who can edit Shipment__c.Cost__c?', limit: 40 });
    const of = (who, action) => a.facts.find((f) => f.subject === `Persona:${who}` && f.text.includes(`: ${action} is `));
    assert.match(of('Agent', 'edit').text, /The test user "Agent": edit is ALLOW \(grants that were read\)\. edit on the field comes from PermissionSet:Freight_Agent/);
    assert.ok(of('Clerk', 'edit'), JSON.stringify(a.facts.map((f) => f.subject)));
    assert.ok(!a.gaps.some((g) => /No test user is described/.test(g)));
    assert.deepEqual(of('Agent', 'edit').sources, [{ type: 'grant', ref: 'PermissionSet:Freight_Agent' }]);
  } finally { cleanup(ws); }
});
