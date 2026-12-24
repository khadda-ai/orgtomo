// The readers of the org map and the questions built on them: what Apex, flows,
// pages, reports and permission sets say about a field, with the exact label
// of every link, and an honest label where there is none.
//
// One invented org (tests/fixtures/graph-cases/freight.mjs) is built once and
// asked many small questions. Each test holds one situation.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, HERE } from './helpers.mjs';
import { FREIGHT, writeTree, lineIn, flow, customObject } from './fixtures/graph-cases/freight.mjs';
import * as B from '../engine/lib/brain.js';
import * as G from '../engine/lib/graph/query.js';
import { explain, consumers, trace, sameName } from '../engine/lib/graph/explain.js';
import { fieldAccess, groupAccess } from '../engine/lib/graph/access.js';
import { behaviour } from '../engine/lib/graph/behaviour.js';
import { recordObservation } from '../engine/lib/snapshots.js';
import { analyzeApex } from '../engine/lib/graph/apex.js';
import { analyzeFlow, flowTreeFromMetadata } from '../engine/lib/graph/flow.js';
import { verifyGraph } from '../engine/lib/graph/verify.js';
import { S, SEMANTICS, DEFINITE_WRITES, isSemantic, firstLabel, defaultSemantic } from '../engine/lib/graph/semantics.js';

const SRC = 'source/dev/force-app/main/default';
let shared = null;
/** The invented org, built once from its local source tree. */
function org() {
  if (shared) return shared;
  const ws = makeWorkspace({ overrides: { pipeline: { brain: { exclude_folders: ['Finance_Private'] } } } });
  writeTree(path.join(ws.root, SRC), FREIGHT);
  ws.built = B.buildBrain(ws.root, ws.cfg, 'dev');
  shared = ws;
  return ws;
}
after(() => { if (shared) cleanup(shared); });

const linksOut = (ref, kind) => G.links(org().root, 'dev', ref, { dir: 'out', kind, limit: 200 }).items;
const link = (src, kind, dst) => linksOut(src, kind).find((i) => i.dst === dst);
/** The places one link was seen, each with its own label. */
const proofs = (src, kind, dst) => link(src, kind, dst)?.proofs || [];
const ask = (src, dst) => explain(org().root, 'dev', src, dst);
const cls = (name) => `classes/${name}.cls`;
/** A reader context for a single file, when no org is needed. */
const ctxOf = (objects = {}, classes = {}) => ({ self: 'A', object: (n) => objects[String(n).toLowerCase()] || null, field: (o, n) => (/__r$/i.test(n) ? null : { name: n, known: true }), target: () => null, cls: (n) => classes[String(n).toLowerCase()] || null, fieldOwners: () => [], has: () => false });

// ------------------------------------------------------------------ the vocabulary

test('vocabulary: one list of labels, each with a plain meaning, used by every link of the map', () => {
  assert.ok(Object.keys(SEMANTICS).length >= 40);
  for (const [label, v] of Object.entries(SEMANTICS)) { assert.ok(['LINK', 'LIMIT', 'VERSION', 'ACCESS', 'CHANGE', 'RUN'].includes(v.group), label); assert.ok(v.means.length > 20, label); assert.ok(isSemantic(label)); }
  assert.ok(isSemantic('ACTIVE_21') && isSemantic('REVOKE_3') && isSemantic(firstLabel('Some_Flow')) && !isSemantic('MAYBE'));
  assert.equal(defaultSemantic('writes'), S.ASSIGNS, 'a write is only an assignment until a reader has seen the save');
  const { root } = org();
  const g = G.graphSummary(root, 'dev');
  for (const label of Object.keys(g.by_semantic)) assert.ok(isSemantic(label), `${label} is not in the vocabulary`);
  assert.equal(Object.values(g.by_semantic).reduce((a, b) => a + b, 0), g.edges, 'every link has a label');
});

// ------------------------------------------------------------------ Apex

test('apex: every link says in which method it was seen, and a local name hides a field only inside its own block', () => {
  const places = proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Status__c');
  assert.deepEqual(places.map((p) => p.scope), ['ShipmentRules.close']);
  assert.equal(places[0].line, lineIn(FREIGHT, cls('ShipmentRules'), "s.Status__c = 'Closed'"));
  assert.equal(places[0].condition, 's.Weight__c > 0', 'the condition around the statement is kept as written');
  assert.deepEqual(proofs('ApexClass:RateEngine', 'dml', 'CustomObject:Shipment__c').map((p) => p.condition), ["Freight_Switch__mdt.getInstance('Rates').Enabled__c"]);
  // a name declared in an inner block is gone when the block ends; the class field of the same name is meant again
  const objects = { account: 'Account', case: 'Case' };
  const r = analyzeApex(`public class A {
  private Case rec;
  void one() {
    if (true) { Account rec = new Account(); rec.Fax = '1'; }
    rec.Reason = 'x';
    for (Account rec : accounts) { rec.Phone = '2'; }
    rec.Origin = 'y';
  }
}`, ctxOf(objects));
  assert.deepEqual(r.edges.filter((e) => e.kind === 'writes').map((e) => `${e.line} ${e.dst} ${e.scope}`), ['4 CustomField:Account.Fax A.one', '5 CustomField:Case.Reason A.one', '6 CustomField:Account.Phone A.one', '7 CustomField:Case.Origin A.one']);
});

test('apex: the same method name on two classes and the same field name on two objects stay apart', () => {
  // Dispatcher calls save() on a depot service and save() on a shipment service
  assert.equal(link('ApexClass:Dispatcher', 'calls', 'ApexClass:DepotService').detail, 'save');
  assert.equal(link('ApexClass:Dispatcher', 'calls', 'ApexClass:ShipmentService').detail, 'save');
  assert.ok(link('ApexClass:DepotService', 'writes', 'CustomField:Depot__c.Region__c') && !link('ApexClass:DepotService', 'writes', 'CustomField:Shipment__c.Status__c'));
  // ShipmentRules sets Status__c on a shipment in one method and on a depot in another
  assert.deepEqual(proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Status__c').map((p) => p.scope), ['ShipmentRules.close']);
  assert.deepEqual(proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Depot__c.Status__c').map((p) => p.scope), ['ShipmentRules.closeDepot']);
});

test('apex: a value that is assigned and never saved is an assignment, not a write to the database', () => {
  // sketch(): a new record gets a value and the method ends
  assert.deepEqual(proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Cost__c').map((p) => p.semantic), [S.ASSIGNS]);
  assert.equal(link('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Cost__c').semantic, S.ASSIGNS);
  // preview(): the record comes from the caller; no save is seen here, and the link says so
  const handedIn = proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Priority__c')[0];
  assert.equal(handedIn.semantic, S.ASSIGNS);
  assert.match(handedIn.detail, /handed in by the caller/);
  // close(): the same kind of statement, followed by "update rows"
  assert.equal(link('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Status__c').semantic, S.MAY_WRITE);
  // an assignment made after the last save of the record is still only in memory
  assert.deepEqual(proofs('ApexClass:RateEngine', 'writes', 'CustomField:Shipment__c.Priority__c').map((p) => p.semantic), [S.ASSIGNS]);
  assert.deepEqual(proofs('ApexClass:RateEngine', 'writes', 'CustomField:Shipment__c.Cost__c').map((p) => p.semantic), [S.MAY_WRITE]);
});

test('apex: comments, text in strings and names built at run time never become definite writes', () => {
  const { root } = org();
  // ParcelNotes only mentions fields in comments and in a text in quotes. The comments give nothing at all.
  // The text gives a place to look: an unknown with its line, and a weak link that is neither a write nor proven.
  const mentioned = linksOut('ApexClass:ParcelNotes').filter((l) => l.dst.startsWith('CustomField:') || l.dst.startsWith('CustomObject:'));
  assert.deepEqual(mentioned.map((l) => `${l.kind} ${l.dst} ${l.semantic} ${l.confidence}`), ['refers CustomField:Shipment__c.Carrier_Note__c REFERENCES inferred', 'refers CustomObject:Shipment__c REFERENCES inferred']);
  const inText = G.unknownsOf(root, 'dev', 'ApexClass:ParcelNotes').unknowns;
  assert.deepEqual(inText.map((u) => `${u.kind} ${u.line}`), [`string_mention ${lineIn(FREIGHT, cls('ParcelNotes'), 'String note =')}`]);
  assert.equal(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Carrier_Note__c').semantic, S.UNKNOWN, 'a name in a text is not a use');
  assert.deepEqual(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Carrier_Note__c').links, []);
  // DynamicOps builds its names at run time: no write link, and each place is listed with its line
  const out = linksOut('ApexClass:DynamicOps');
  assert.deepEqual(out.filter((l) => DEFINITE_WRITES.includes(l.semantic) || l.kind === 'writes'), []);
  const places = G.unknownsOf(root, 'dev', 'ApexClass:DynamicOps').unknowns;
  assert.deepEqual(places.map((u) => u.kind), ['dynamic_soql', 'dynamic_field', 'dynamic_field', 'dynamic_type', 'unresolved_receiver', 'string_mention']);
  for (const u of places) { assert.match(u.file, /classes\/DynamicOps\.cls$/); assert.ok(u.line > 0); }
  assert.equal(places[1].line, lineIn(FREIGHT, cls('DynamicOps'), "s.put(fieldName, 'x')"));
  // across the whole map: no link with a write label has a proof that came from name matching
  for (const kind of ['writes', 'dml']) for (const ref of ['ApexClass:ParcelNotes', 'ApexClass:DynamicOps']) assert.equal(linksOut(ref, kind).length, 0);
});

test('apex: a call through an interface names every class it can reach as a candidate, never as a certain call', () => {
  const direct = link('ApexClass:Dispatcher', 'calls', 'ApexClass:IRouter');
  assert.equal(direct.semantic, S.CALLS);
  for (const impl of ['ApexClass:LandRouter', 'ApexClass:SeaRouter']) {
    const c = link('ApexClass:Dispatcher', 'calls', impl);
    assert.equal(c.semantic, S.CALL_CANDIDATE);
    assert.equal(c.confidence, 'inferred');
    assert.match(c.proofs[0].detail, /route \(through IRouter/);
  }
});

test('apex: relationship paths, child queries and switches read in a condition', () => {
  // a path through a lookup inside a query: the lookup field, then the field of the parent
  const far = proofs('ApexClass:ShipmentRules', 'reads', 'CustomField:Depot__c.Region__c')[0];
  assert.equal(far.via, 'Depot__r');
  assert.ok(link('ApexClass:ShipmentRules', 'reads', 'CustomField:Shipment__c.Depot__c'));
  // a switch read in an if: the class is guarded by it
  assert.equal(link('ApexClass:RateEngine', 'guarded_by', 'CustomField:Freight_Switch__mdt.Enabled__c').semantic, S.GUARDED_BY);
  assert.equal(link('ApexClass:RateEngine', 'guarded_by', 'CustomField:Freight_Limits__c.Max_Weight__c').semantic, S.GUARDED_BY, 'a custom setting read through a variable');
  // a future method and a platform event start work that runs later
  assert.equal(link('ApexClass:Dispatcher', 'enqueues', 'ApexClass:Notifier').proofs.length, 1, 'only the call of the future method, not the call of the plain one');
  const r = analyzeApex("public class A {\n  void f() { EventBus.publish(new Parcel_Moved__e()); }\n}", ctxOf({ parcel_moved__e: 'Parcel_Moved__e' }));
  assert.deepEqual(r.edges.filter((e) => e.kind === 'enqueues').map((e) => `${e.dst} ${e.semantic} ${e.phase}`), ['CustomObject:Parcel_Moved__e SCHEDULES after_commit']);
});

// ------------------------------------------------------------------ flows

test('flow: an assignment to the record being saved is different from an assignment to a variable in memory', () => {
  const saved = proofs('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Priority__c')[0];
  assert.equal(saved.semantic, S.MAY_WRITE);
  assert.equal(saved.phase, 'before_save');
  assert.match(saved.detail, /before-save assignment to the record being saved/);
  assert.equal(link('Flow:Shipment_Before_Save', 'dml', 'CustomObject:Shipment__c'), undefined, 'a before-save assignment is not a second save');
  const inMemory = proofs('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Carrier_Note__c')[0];
  assert.equal(inMemory.semantic, S.ASSIGNS);
  assert.match(inMemory.detail, /variable in memory; no element saves it/);
});

test('flow: entry conditions, earlier values, the decisions on the way, loops, fault paths and later paths', () => {
  const { root } = org();
  const card = G.card(root, 'dev', 'Flow:Shipment_Before_Save');
  assert.match(card.facts.entry, /Status__c NotEqualTo Closed/);
  const status = proofs('Flow:Shipment_Before_Save', 'reads', 'CustomField:Shipment__c.Status__c');
  assert.ok(status.some((p) => p.detail === 'entry condition'));
  assert.ok(status.some((p) => /the value before this save/.test(p.detail || '')), 'a read of the earlier value says so');
  // the decision an element sits behind is its condition
  assert.match(proofs('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Priority__c')[0].condition, /^decision Is_Heavy, outcome Heavy: \$Record\.Weight__c GreaterThan 100/);
  assert.equal(proofs('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Carrier_Note__c')[0].condition, 'decision Is_Heavy: no outcome matched');
  // the after-save flow: an update inside a loop, a create on a fault path, an update two days later, an action after the commit
  const p = (kind, dst) => proofs('Flow:Shipment_After_Save', kind, dst);
  assert.equal(p('writes', 'CustomField:Depot__c.Capacity__c')[0].condition, 'inside the loop Each_Depot');
  assert.equal(p('writes', 'CustomField:Shipment__c.Carrier_Note__c')[0].condition, 'fault path of Get_Depots');
  assert.equal(p('writes', 'CustomField:Shipment__c.Status__c')[0].phase, 'scheduled:Two_Days_Later');
  assert.deepEqual(p('calls', 'ApexClass:ShipmentNotifier').map((x) => x.phase).sort(), ['after_save', 'async_after_commit']);
  const facts = G.card(root, 'dev', 'Flow:Shipment_After_Save').facts;
  assert.deepEqual(facts.scheduled_paths, ['Two_Days_Later: 2 Days from CreatedDate', 'Right_After: runs asynchronously after the save']);
  assert.equal(facts.saves_inside_a_loop, 1);
  assert.equal(facts.fault_paths, 1);
  // a formula in a decision that asks a custom setting is a guard
  assert.equal(link('Flow:Shipment_Limit_Check', 'guarded_by', 'CustomField:Freight_Limits__c.Max_Weight__c').semantic, S.GUARDED_BY);
});

test('flow: an element no connector leads to, a draft and an unknown body are never reported as something that ran', () => {
  const { root, cfg } = org();
  // the loose element: linked, never as proven, and marked as not connected
  const loose = link('Flow:Shipment_After_Save', 'writes', 'CustomField:Depot__c.Region__c');
  assert.equal(loose.confidence, 'inferred');
  assert.equal(loose.proofs[0].phase, 'not_connected');
  assert.deepEqual(G.card(root, 'dev', 'Flow:Shipment_After_Save').facts.not_connected, ['Loose_Update']);
  // the draft: what it would write is listed apart from what runs
  const cost = consumers(root, 'dev', 'CustomField:Shipment__c.Cost__c');
  assert.ok(!cost.items.some((i) => i.ref === 'Flow:Shipment_Draft_Idea'));
  assert.deepEqual(cost.not_running.map((i) => `${i.ref} ${i.semantic}`), ['Flow:Shipment_Draft_Idea DRAFT_ONLY']);
  // the answer about a save: three separate lists, and nothing static is in "ran"
  const b = behaviour(root, cfg, 'dev', { object: 'Shipment__c', event: 'update' });
  assert.ok(b.may_run.some((m) => m.ref === 'Flow:Shipment_Before_Save'));
  assert.ok(!b.may_run.some((m) => m.ref === 'Flow:Shipment_Draft_Idea'), 'a draft is not something that may run');
  assert.deepEqual(b.does_not_run.map((m) => `${m.ref}: ${m.why}`), ['Flow:Shipment_Draft_Idea: its status is Draft']);
  assert.deepEqual(b.ran, [], 'nothing was observed, so nothing ran as far as the engine knows');
  assert.equal(b.ran_semantic, 'NOT_OBSERVED');
});

test('flow: the body of a version handed out as data is read like a file, without line numbers', () => {
  const tree = flowTreeFromMetadata({
    processType: 'AutoLaunchedFlow', status: 'Active', label: 'From data',
    start: { object: 'Case', recordTriggerType: 'Update', triggerType: 'RecordBeforeSave', connector: { targetReference: 'Set_It' } },
    assignments: [{ name: 'Set_It', assignmentItems: [{ assignToReference: '$Record.Reason', operator: 'Assign', value: { stringValue: 'x' } }] }],
    decisions: [], recordLookups: null,
  });
  const r = analyzeFlow(tree, { ...ctxOf({ case: 'Case' }), flow: () => null });
  assert.deepEqual(r.edges.map((e) => `${e.kind} ${e.dst} ${e.semantic} ${e.phase} ${e.line ?? 'no line'}`), ['writes CustomField:Case.Reason MAY_WRITE before_save no line', 'runs_on CustomObject:Case RUNS_ON before_save no line']);
  assert.equal(r.facts.paths_read, true);
});

// ------------------------------------------------------------------ pages, reports, access

test('access: the same field is open to one persona and closed to another', () => {
  const { root, cfg } = org();
  const agent = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'agent', permission_sets: ['Freight_Agent'] } });
  assert.equal(agent.semantic, S.ALLOW);
  assert.match(agent.reasons[0], /PermissionSet:Freight_Agent/);
  const clerk = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'clerk', profile: 'Depot Clerk', assignments: 'complete' } });
  assert.equal(clerk.semantic, S.DENY);
  assert.match(clerk.reasons.join(' '), /Every source of "clerk" was read and the list of sources is complete/);
});

test('access: no missing grant is inferred from a profile file that does not mention the field', () => {
  const { root, cfg } = org();
  // even with a complete list of sources: the profile file says nothing about the shipment object
  const r = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'basic', profile: 'Freight Basic', assignments: 'complete' } });
  assert.equal(r.semantic, S.UNKNOWN);
  assert.match(r.reasons.join(' '), /does not mention this field\. A profile file only holds what was retrieved with it, so this is not a "no"/);
  // a permission set that was never retrieved is "not read", not "gives nothing"
  const gone = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'x', permission_sets: ['Not_Retrieved'], assignments: 'complete' } });
  assert.equal(gone.semantic, S.UNKNOWN);
  assert.match(gone.reasons[0], /Not read, so what they give is not known: PermissionSet:Not_Retrieved/);
});

test('scope: a report folder left out by the configuration is a gap, and its names do not leak', () => {
  const { root } = org();
  // the dashboard uses a report in the folder that is left out
  const cov = Object.fromEntries(G.graphSummary(root, 'dev').coverage.map((c) => [c.type, c]));
  assert.equal(cov.Report.semantic, S.PARTIAL);
  assert.match(cov.Report.note, /brain\.exclude_folders were left out/);
  assert.deepEqual(G.unknownsOf(root, 'dev', 'Dashboard:Freight/Ops_Board').unknowns.map((u) => u.kind), ['outside_scope']);
  // not found by a search, not counted, and asking for it by name is the same as asking for a name that does not exist
  const hit = G.findAll(root, 'dev', 'Margins');
  assert.deepEqual([hit.total, hit.shown], [0, 0]);
  assert.equal(G.card(root, 'dev', 'Dashboard:Freight/Ops_Board').out.uses, 1, 'only the report in scope is counted');
  const missing = (ref) => { try { G.card(root, 'dev', ref); return null; } catch (e) { return e.code; } };
  assert.equal(missing('Report:Finance_Private/Margins'), 'NOT_IN_GRAPH');
  assert.equal(missing('Report:Finance_Private/Margins'), missing('Report:No_Such_Folder/Nothing'));
  const everything = JSON.stringify([G.graphSummary(root, 'dev'), G.unknownsOf(root, 'dev'), verifyGraph(root, 'dev'), G.impact(root, 'dev', 'Report:Freight/Open_Shipments'), G.findAll(root, 'dev', 'Finance')]);
  assert.ok(!everything.includes('Margins'), 'the name of the report that is out of scope is nowhere in the answers');
  // the note that says the scope is limited is the same whatever was asked
  assert.equal(G.findAll(root, 'dev', 'Margins').scope, G.findAll(root, 'dev', 'Weight').scope);
});

// ------------------------------------------------------------------ what may run, what ran, what failed

test('behaviour: what may run, what ran and which assertion failed are three separate answers', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    writeTree(path.join(root, SRC), FREIGHT);
    B.buildBrain(root, cfg, 'dev');
    // a run was observed: the trigger ran, a queued job ran later under its own id, and one assertion failed
    recordObservation(root, cfg, 'dev', { run: 'run-7', kind: 'executed', ref: 'ApexTrigger:ShipmentTrigger', at: '2026-01-05T10:00:00.000Z', detail: { event: 'before update' } });
    recordObservation(root, cfg, 'dev', { run: 'job-7001', parent_run: 'run-7', kind: 'executed', ref: 'ApexClass:DepotSyncJob', at: '2026-01-05T10:00:04.000Z', detail: { started_by: 'System.enqueueJob' } });
    recordObservation(root, cfg, 'dev', { run: 'run-7', kind: 'assertion_failed', ref: 'ApexClass:ShipmentRulesTest', at: '2026-01-05T10:00:05.000Z', detail: { method: 'closesOpenShipments', message: 'Expected: Closed, Actual: Open' } });
    const steps = [{ id: 'AC1', text: 'A closed shipment frees capacity at its depot.', refs: ['ApexClass:DepotSyncJob', 'Flow:Shipment_After_Save'] }];
    const b = behaviour(root, cfg, 'dev', { object: 'Shipment__c', event: 'update', run: 'run-7', steps });
    // may run: read from metadata, labelled as a candidate
    const may = Object.fromEntries(b.may_run.map((m) => [m.ref, m]));
    assert.equal(may['Flow:Shipment_After_Save'].semantic, 'CANDIDATE');
    assert.equal(may['ApexClass:DepotSyncJob'].asynchronous, true, 'work that starts after the commit is part of what may run');
    // ran: only what was observed, each with the run it belongs to; the queued job is tied to the run that started it
    assert.deepEqual(b.ran.map((r) => `${r.ref} ${r.run} ${r.semantic}`), ['ApexTrigger:ShipmentTrigger run-7 OBSERVED', 'ApexClass:DepotSyncJob job-7001 OBSERVED']);
    assert.equal(b.ran[1].started_by_run, 'run-7');
    assert.ok(!b.ran.some((r) => r.ref === 'Flow:Shipment_After_Save'), 'a flow that may run and was not observed is not in "ran"');
    // which assertion failed
    assert.deepEqual(b.failed_assertions.map((f) => `${f.ref}.${f.method}: ${f.message}`), ['ApexClass:ShipmentRulesTest.closesOpenShipments: Expected: Closed, Actual: Open']);
    // the business step: joined to metadata, to what was observed and to the tests that name it
    const step = b.steps[0];
    assert.deepEqual(step.candidates.map((c) => c.ref).sort(), ['ApexClass:DepotSyncJob', 'Flow:Shipment_After_Save']);
    assert.deepEqual(step.observed.map((o) => o.ref), ['ApexClass:DepotSyncJob']);
    assert.equal(step.supported.length, 1, 'a candidate that was also observed in this run is a supported cause, not a proven one');
    assert.equal(step.supported[0].semantic, 'SUPPORTED_CAUSE');
    assert.equal(step.not_observed[0].ref, 'Flow:Shipment_After_Save');
  } finally { cleanup(ws); }
});

test('behaviour: a test that only names a class or saves an object is a link to look at, never coverage', () => {
  const { root, cfg } = org();
  const named = link('ApexClass:ShipmentRulesTest', 'tests', 'ApexClass:ShipmentRules');
  assert.equal(named.semantic, S.TEST_REFERENCE);
  const saves = link('ApexClass:ShipmentRulesTest', 'tests', 'ApexTrigger:ShipmentTrigger');
  assert.equal(saves.semantic, S.TEST_CANDIDATE);
  assert.equal(saves.confidence, 'inferred');
  const b = behaviour(root, cfg, 'dev', { object: 'Shipment__c', event: 'update' });
  assert.ok(b.tests.length >= 1);
  for (const t of b.tests) { assert.ok([S.TEST_REFERENCE, S.TEST_CANDIDATE].includes(t.link)); assert.equal(t.coverage, 'NOT_MEASURED'); }
  const im = G.impact(root, 'dev', 'ApexClass:ShipmentRules');
  assert.deepEqual(im.tests.map((t) => `${t.ref} ${t.link} ${t.coverage}`), ['ApexClass:ShipmentRulesTest TEST_REFERENCE not measured']);
  assert.match(G.testsOf(root, 'dev', ['ApexClass:ShipmentRules']).note, /it is not coverage/);
  assert.ok(!JSON.stringify(b).toLowerCase().includes('"covered"') && !JSON.stringify(b).includes('COVERS'));
});

// ------------------------------------------------------------------ one situation per test: direct links

test('link: a field on the right side of an Apex assignment is read', () => {
  const p = proofs('ApexClass:ShipmentRules', 'reads', 'CustomField:Shipment__c.Weight__c').find((x) => x.scope === 'ShipmentRules.chargeFor');
  assert.equal(p.semantic, S.READS);
  assert.equal(p.line, lineIn(FREIGHT, cls('ShipmentRules'), 'Decimal weight = s.Weight__c;'));
});

test('link: the same statement inside a comment gives no link', () => {
  const a = ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Weight__c');
  assert.equal(a.semantic, S.NO_STATIC_EDGE);
  assert.deepEqual(a.links, []);
  assert.equal(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Status__c').semantic, S.NO_STATIC_EDGE);
});

test('link: a field selected in a query is queried', () => {
  const p = proofs('ApexClass:ShipmentRules', 'reads', 'CustomField:Shipment__c.Weight__c').find((x) => x.scope === 'ShipmentRules.open');
  assert.equal(p.semantic, S.QUERIES);
  assert.equal(link('ApexClass:ShipmentRules', 'queries', 'CustomObject:Depot__c').semantic, S.QUERIES);
});

test('link: a before-save assignment may write the field', () => {
  // in a flow
  assert.equal(link('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Priority__c').semantic, S.MAY_WRITE);
  // in a before trigger, on the records being saved
  const t = link('ApexTrigger:ShipmentTrigger', 'writes', 'CustomField:Shipment__c.Carrier_Note__c');
  assert.equal(t.semantic, S.MAY_WRITE);
  assert.match(t.proofs[0].detail, /the record a before trigger is saving/);
  // in the class the before trigger hands those records to
  assert.equal(link('ApexClass:ShipmentHandler', 'writes', 'CustomField:Shipment__c.Priority__c').semantic, S.MAY_WRITE);
});

test('link: an ordinary local variable gives no link to a field with a similar name', () => {
  // "Integer status = weight * 2": the locals "status" and "weight" are not the fields Status__c and Weight__c
  const r = analyzeApex('public class A {\n  Integer twice(Integer weight) {\n    Integer status = weight * 2;\n    return status;\n  }\n}', { ...ctxOf({ shipment__c: 'Shipment__c' }), fieldOwners: () => ['Shipment__c'] });
  assert.deepEqual(r.edges, []);
  assert.deepEqual(r.unknowns, [], 'and the file holds no place the reader could not follow');
  // in the invented org: a class with such locals, asked about the fields of the same words
  assert.equal(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Status__c').semantic, S.NO_STATIC_EDGE);
  assert.equal(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Weight__c').semantic, S.NO_STATIC_EDGE);
  assert.deepEqual(linksOut('ApexClass:ParcelNotes').filter((l) => /Status__c|Weight__c/.test(l.dst)), []);
});

test('link: a field imported by a Lightning web component is referenced', () => {
  const l = link('LightningComponentBundle:shipmentCard', 'reads', 'CustomField:Shipment__c.Status__c');
  assert.equal(l.semantic, S.REFERENCES);
  assert.match(l.proofs[0].file, /shipmentCard\.js$/);
});

test('link: a validation formula reads the fields it names', () => {
  const l = link('ValidationRule:Shipment__c.Weight_Positive', 'reads', 'CustomField:Shipment__c.Weight__c');
  assert.equal(l.semantic, S.READS);
  assert.equal(l.confidence, 'proven');
});

test('link: a report column displays the field', () => {
  const l = link('Report:Freight/Open_Shipments', 'shows', 'CustomField:Shipment__c.Weight__c');
  assert.equal(l.semantic, S.DISPLAYS);
  assert.equal(l.detail, 'report column');
  assert.equal(link('Report:Freight/Open_Shipments', 'reads', 'CustomField:Shipment__c.Status__c').detail, 'report filter');
  assert.deepEqual(G.unknownsOf(org().root, 'dev', 'Report:Freight/Open_Shipments').unknowns.map((u) => u.kind), ['column_tokens'], 'a standard column token is counted, not guessed');
});

test('link: a dashboard reaches a field only through its report', () => {
  const a = ask('Dashboard:Freight/Ops_Board', 'CustomField:Shipment__c.Weight__c');
  assert.equal(a.semantic, S.INDIRECT);
  assert.deepEqual(a.indirect.map((i) => i.via), ['Report:Freight/Open_Shipments']);
  assert.equal(a.indirect[0].then[0].semantic, S.DISPLAYS);
});

test('link: a merge field in an e-mail template reads the field', () => {
  const body = link('EmailTemplate:Freight/Shipment_Delayed', 'reads', 'CustomField:Shipment__c.Carrier_Note__c');
  assert.equal(body.semantic, S.READS);
  assert.match(body.proofs[0].file, /Shipment_Delayed\.email$/);
  assert.match(link('EmailTemplate:Freight/Shipment_Delayed', 'reads', 'CustomField:Shipment__c.Weight__c').proofs[0].file, /-meta\.xml$/, 'the subject line is read too');
});

test('link: a layout displays the field', () => {
  const l = link('Layout:Shipment__c-Shipment Layout', 'shows', 'CustomField:Shipment__c.Weight__c');
  assert.equal(l.semantic, S.DISPLAYS);
  assert.equal(l.detail, 'Edit');
});

test('link: a field permission in a permission set is a grant candidate', () => {
  const l = link('PermissionSet:Freight_Agent', 'grants', 'CustomField:Shipment__c.Cost__c');
  assert.equal(l.semantic, S.GRANT_CANDIDATE);
  assert.equal(l.detail, 'read, edit');
  assert.match(SEMANTICS.GRANT_CANDIDATE.means, /Who has it depends on assignments/);
});

test('link: a trigger calls its handler class', () => {
  const l = link('ApexTrigger:ShipmentTrigger', 'calls', 'ApexClass:ShipmentHandler');
  assert.equal(l.semantic, S.CALLS);
  assert.equal(l.detail, 'stamp');
  assert.equal(l.proofs[0].condition, 'Trigger.isBefore');
});

test('link: a value set on a record that is never saved is only assigned', () => {
  const a = ask('ApexClass:ShipmentRules', 'CustomField:Shipment__c.Cost__c');
  assert.equal(a.semantic, S.ASSIGNS);
  assert.deepEqual(a.semantics, [S.ASSIGNS]);
  assert.equal(a.links[0].proofs[0].scope, 'ShipmentRules.sketch');
});

test('link: an update statement may persist records of the object', () => {
  const l = link('ApexClass:ShipmentRules', 'dml', 'CustomObject:Shipment__c');
  assert.equal(l.semantic, S.MAY_PERSIST);
  assert.equal(l.proofs[0].line, lineIn(FREIGHT, cls('ShipmentRules'), 'update rows;'));
  assert.equal(link('Flow:Shipment_After_Save', 'dml', 'CustomObject:Depot__c').semantic, S.MAY_PERSIST);
});

// ------------------------------------------------------------------ one situation per test: across objects

test('link: a formula on a case that reads a field of its account reads the parent', () => {
  const l = link('CustomField:Case.Freight_Tier_Of_Account__c', 'reads', 'CustomField:Account.Freight_Tier__c');
  assert.equal(l.semantic, S.READS_PARENT);
  assert.equal(l.proofs[0].via, 'Account');
  assert.equal(link('CustomField:Shipment__c.Depot_Region__c', 'reads', 'CustomField:Depot__c.Region__c').semantic, S.READS_PARENT);
});

test('link: a query through a child relationship queries the child object', () => {
  const p = proofs('ApexClass:ShipmentRules', 'queries', 'CustomObject:Shipment__c').find((x) => x.scope === 'ShipmentRules.withShipments');
  assert.equal(p.semantic, S.QUERIES_CHILD);
  assert.equal(p.via, 'Shipments__r');
  assert.equal(proofs('ApexClass:ShipmentRules', 'reads', 'CustomField:Shipment__c.Status__c')[0].semantic, S.QUERIES_CHILD);
  // a child relationship whose lookup is not in the source is an unknown, not a guess
  const r = analyzeApex('public class A {\n  void f() { List<Account> a = [SELECT Id, (SELECT Id FROM Contacts) FROM Account]; }\n}', { ...ctxOf({ account: 'Account' }), child: () => null });
  assert.deepEqual(r.unknowns.map((u) => u.kind), ['child_query']);
  assert.deepEqual(r.edges.filter((e) => e.kind === 'queries').map((e) => e.dst), ['CustomObject:Account']);
});

test('link: a flow calls its subflow', () => {
  const l = link('Flow:Shipment_After_Save', 'calls', 'Flow:Shipment_Sub_A');
  assert.equal(l.semantic, S.CALLS);
  assert.equal(l.detail, 'subflow');
});

test('link: a flow calls invocable Apex', () => {
  const l = link('Flow:Shipment_After_Save', 'calls', 'ApexClass:ShipmentNotifier');
  assert.equal(l.semantic, S.CALLS);
  assert.equal(l.detail, 'Apex action');
  assert.ok(G.card(org().root, 'dev', 'ApexClass:ShipmentNotifier').facts.annotations.includes('@InvocableMethod'));
});

test('link: code behind a custom metadata switch is guarded by it', () => {
  const l = link('ApexClass:RateEngine', 'guarded_by', 'CustomField:Freight_Switch__mdt.Enabled__c');
  assert.equal(l.semantic, S.GUARDED_BY);
  assert.match(l.detail, /^condition: Freight_Switch__mdt\.getInstance\('Rates'\)\.Enabled__c$/);
  assert.equal(link('ValidationRule:Shipment__c.Weight_Positive', 'guarded_by', 'CustomField:Freight_Limits__c.Max_Weight__c').semantic, S.GUARDED_BY);
});

test('link: a class of a package and a class of the org with the same name are two components', () => {
  const same = sameName(org().root, 'dev', 'RateHelper', { type: 'ApexClass' });
  assert.equal(same.semantic, S.SEPARATE_NODES);
  assert.deepEqual(same.nodes.map((n) => `${n.ref} ${n.namespace}`), ['ApexClass:RateHelper null', 'ApexClass:shipx__RateHelper shipx']);
  // Dispatcher calls both, each on its own line
  assert.equal(link('ApexClass:Dispatcher', 'calls', 'ApexClass:shipx__RateHelper').proofs[0].line, lineIn(FREIGHT, cls('Dispatcher'), 'shipx.RateHelper.rate();'));
  assert.equal(link('ApexClass:Dispatcher', 'calls', 'ApexClass:RateHelper').proofs[0].line, lineIn(FREIGHT, cls('Dispatcher'), '        RateHelper.rate();'));
  // a variable of the package type is not the class of the org either
  const r = analyzeApex('public class A {\n  void f() { shipx.RateHelper h = new shipx.RateHelper(); h.rate(); }\n}', { ...ctxOf({}, { ratehelper: 'RateHelper' }), isNamespace: (n) => n === 'shipx' });
  assert.deepEqual([...new Set(r.edges.filter((e) => e.kind === 'calls').map((e) => e.dst))], ['ApexClass:shipx__RateHelper']);
  // the same for fields: Status__c and shipx__Status__c on one object
  assert.ok(sameName(org().root, 'dev', 'Status__c', { type: 'CustomField' }).nodes.some((n) => n.ref === 'CustomField:Shipment__c.shipx__Status__c' && n.namespace === 'shipx'));
});

test('link: the same field name on two objects is two components', () => {
  const same = sameName(org().root, 'dev', 'Status__c', { type: 'CustomField' });
  assert.equal(same.semantic, S.SEPARATE_NODES);
  assert.ok(same.nodes.some((n) => n.ref === 'CustomField:Depot__c.Status__c') && same.nodes.some((n) => n.ref === 'CustomField:Shipment__c.Status__c'));
  // who writes which: the shipment field has writers the depot field does not have
  const writers = (ref) => G.links(org().root, 'dev', ref, { dir: 'in', kind: 'writes', limit: 100 }).items.map((i) => i.src);
  assert.ok(writers('CustomField:Shipment__c.Status__c').includes('ApexClass:ShipmentService'));
  assert.deepEqual(writers('CustomField:Depot__c.Status__c'), ['ApexClass:ShipmentRules']);
});

test('link: a Lightning web component calls the Apex method it imports', () => {
  const l = link('LightningComponentBundle:shipmentCard', 'calls', 'ApexClass:ShipmentRules');
  assert.equal(l.semantic, S.CALLS);
  assert.equal(l.detail, 'open');
});

test('link: a queueable started after the save is scheduled work', () => {
  const l = link('ApexTrigger:ShipmentTrigger', 'enqueues', 'ApexClass:DepotSyncJob');
  assert.equal(l.semantic, S.SCHEDULES);
  assert.equal(l.detail, 'queueable');
  assert.equal(l.proofs[0].phase, 'after_commit');
  assert.equal(l.proofs[0].condition, 'Trigger.isAfter');
  const last = G.runsOn(org().root, 'dev', 'Shipment__c', 'update').steps.at(-1);
  assert.equal(last.step, '20');
  assert.ok(last.items.some((i) => i.ref === 'ApexClass:DepotSyncJob'));
});

test('link: two components that call each other end the walk with a clear mark', () => {
  const { root } = org();
  const t = trace(root, 'dev', 'ApexClass:Ping');
  assert.equal(t.semantic, S.CYCLE_TRUNCATED);
  assert.deepEqual(t.cycles, [{ at: 'ApexClass:Ping', path: ['ApexClass:Ping', 'ApexClass:Pong', 'ApexClass:Ping'], semantic: S.CYCLE_TRUNCATED }]);
  assert.equal(t.steps.length, 2, 'each call is walked once');
  // two subflows that call each other: the same
  const f = trace(root, 'dev', 'Flow:Shipment_Sub_A');
  assert.equal(f.cycles.length, 1);
  assert.equal(f.visited, 2);
  // and the impact question ends too
  assert.ok(G.impact(root, 'dev', 'ApexClass:Ping', { depth: 4 }).total >= 1);
});

// ------------------------------------------------------------------ one situation per test: what cannot be seen

test('limit: a query put together from pieces of text is unknown', () => {
  const a = ask('ApexClass:DynamicOps', 'CustomField:Shipment__c.Weight__c');
  assert.equal(a.semantic, S.UNKNOWN);
  assert.ok(a.limits[0].places.some((p) => p.kind === 'dynamic_soql' && p.line === lineIn(FREIGHT, cls('DynamicOps'), 'Database.query(')));
});

test('limit: a field set by a name that is only known at run time is unknown', () => {
  const a = ask('ApexClass:DynamicOps', 'CustomField:Shipment__c.Status__c');
  assert.equal(a.semantic, S.UNKNOWN);
  assert.deepEqual(a.limits[0].places.filter((p) => p.kind === 'dynamic_field').map((p) => p.line), [lineIn(FREIGHT, cls('DynamicOps'), "s.put(fieldName, 'x')"), lineIn(FREIGHT, cls('DynamicOps'), "s.put('Status' + '__c', 'y')")]);
  assert.deepEqual(a.links, [], 'the piece of text that looks like a field name made no link');
});

test('limit: the body of a managed class is restricted', () => {
  const { root } = org();
  const a = ask('ApexClass:shipx__RateHelper', 'CustomField:Shipment__c.Status__c');
  assert.equal(a.semantic, S.RESTRICTED);
  const c = G.card(root, 'dev', 'ApexClass:shipx__RateHelper');
  assert.ok(c.flags.includes('restricted') && c.flags.includes('managed'));
  assert.deepEqual(c.unknowns.map((u) => u.kind), ['restricted_body']);
  assert.deepEqual(c.out, {}, 'nothing is claimed about what it does');
});

test('limit: a metadata type that is switched off was not scanned', () => {
  // the invented org has reports; the fixture of the older tests has none and the default configuration does not ask for them
  const ws = makeWorkspace();
  try {
    B.buildBrain(ws.root, ws.cfg, 'dev');
    const cov = Object.fromEntries(G.graphSummary(ws.root, 'dev').coverage.map((c) => [c.type, c]));
    assert.equal(cov.Report.semantic, S.NOT_SCANNED);
    assert.equal(cov.Report.status, 'not_scanned');
    assert.equal(cov.Dashboard.semantic, S.NOT_SCANNED);
    // a type that is asked for and has nothing in the source is a different answer: not known, not "switched off"
    assert.equal(cov.Layout.semantic, S.UNKNOWN);
    const limits = consumers(ws.root, 'dev', 'CustomField:Case.Escalation_Reason__c').limits;
    assert.ok(limits.some((l) => l.area === 'Report' && l.semantic === S.NOT_SCANNED), 'the answer to "who uses this field" says that reports were not looked at');
  } finally { cleanup(ws); }
});

test('limit: a consumer outside the org is unknown, never "none"', () => {
  const { root } = org();
  const c = consumers(root, 'dev', 'CustomField:Shipment__c.Weight__c');
  const outside = c.limits.find((l) => l.area === 'outside the org metadata');
  assert.equal(outside.semantic, S.UNKNOWN);
  assert.match(outside.reason, /reporting tools and API clients/);
  const im = G.impact(root, 'dev', 'CustomField:Shipment__c.Weight__c');
  assert.ok(im.limits.some((l) => l.area === 'outside the org metadata' && l.semantic === S.UNKNOWN));
  assert.ok(im.unknowns.some((u) => /Integrations/.test(u)));
});

test('limit: a call on a class that is not in the source is unknown', () => {
  const a = ask('ApexClass:DynamicOps', 'ApexClass:ShipmentService');
  assert.equal(a.semantic, S.UNKNOWN);
  const place = a.limits[0].places.find((p) => p.kind === 'unresolved_receiver');
  assert.equal(place.line, lineIn(FREIGHT, cls('DynamicOps'), 'MissingPlanner.plan(s);'));
  assert.match(place.detail, /MissingPlanner, which is not a class in the retrieved source/);
  // a variable whose type is not in the source: the same
  const r = analyzeApex('public class A {\n  void f(GonePlanner p) { p.plan(); }\n}', ctxOf());
  assert.deepEqual(r.unknowns.map((u) => `${u.kind} ${u.line}`), ['unresolved_receiver 2']);
});

test('limit: a component loaded by a name built at run time is unknown', () => {
  const { root } = org();
  const u = G.unknownsOf(root, 'dev', 'LightningComponentBundle:shipmentCard').unknowns;
  assert.deepEqual(u.map((x) => `${x.kind} ${x.line}`), [`dynamic_component ${lineIn(FREIGHT, 'lwc/shipmentCard/shipmentCard.js', "import('c/' + name)")}`]);
  assert.equal(ask('LightningComponentBundle:shipmentCard', 'LightningComponentBundle:anyOther').semantic, S.UNKNOWN);
  assert.equal(ask('ApexClass:DynamicOps', 'ApexClass:RateHelper').limits[0].places[0].kind, 'dynamic_type');
});

// ------------------------------------------------------------------ one situation per test: order and access

test('order: two flows with the same trigger order value run in the order of their API names', () => {
  // two flows called B and A on one object, both with trigger order 5; the file of B is written first
  const ws = makeWorkspace();
  try {
    const one = (name) => Object.values(flow(name, '    <processType>AutoLaunchedFlow</processType>\n    <start>\n        <object>Parcel__c</object>\n        <recordTriggerType>Create</recordTriggerType>\n        <triggerType>RecordBeforeSave</triggerType>\n    </start>\n    <status>Active</status>\n    <triggerOrder>5</triggerOrder>'))[0];
    writeTree(path.join(ws.root, SRC), { ...customObject('Parcel__c'), 'flows/B.flow-meta.xml': one('B'), 'flows/A.flow-meta.xml': one('A') });
    B.buildBrain(ws.root, ws.cfg, 'dev');
    const first = G.runsOn(ws.root, 'dev', 'Parcel__c', 'insert').steps.find((s) => s.step === '3');
    assert.deepEqual(first.items.map((i) => i.name), ['A', 'B']);
    assert.equal(first.ties[0].label, 'A_FIRST');
    assert.deepEqual([first.ties[0].semantic, first.ties[0].first, first.ordered], [S.NAME_ORDER, 'A', true]);
  } finally { cleanup(ws); }
  // the same in the invented org, between other flows
  const step = G.runsOn(org().root, 'dev', 'Shipment__c', 'insert').steps.find((s) => s.step === '3');
  const names = step.items.map((i) => i.name);
  assert.ok(names.indexOf('A_Shipment_Order') < names.indexOf('B_Shipment_Order'), 'A before B, although the file of B is read first');
  assert.deepEqual(step.ties, [{ order: 50, flows: ['A_Shipment_Order', 'B_Shipment_Order'], first: 'A_Shipment_Order', rule: 'the same trigger order value: by API name', semantic: S.NAME_ORDER, label: firstLabel('A_Shipment_Order') }]);
  assert.equal(step.ordered, true);
});

test('access: a profile that was not retrieved completely gives an unknown answer', () => {
  const { root, cfg } = org();
  const r = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Weight__c', persona: { name: 'basic', profile: 'Freight Basic' } });
  assert.equal(r.semantic, S.UNKNOWN);
  assert.equal(r.basis, 'not enough was read');
});

test('access: a field muted in one group still needs a look at the other grants', () => {
  const { root, cfg } = org();
  const g = groupAccess(root, 'dev', { group: 'Freight_Team', field: 'Shipment__c.Cost__c' });
  assert.equal(g.semantic, S.CHECK_OTHER_GRANTS);
  assert.equal(g.sources[0].muted_here, true);
  // the muting works inside the group only: the same user with the permission set outside the group has the field
  const both = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'both', permission_sets: ['Freight_Agent'], permission_set_groups: ['Freight_Team'] } });
  assert.equal(both.semantic, S.ALLOW);
  // a field the group does not mute is given by the group
  assert.equal(groupAccess(root, 'dev', { group: 'Freight_Team', field: 'Shipment__c.Weight__c' }).semantic, S.ALLOW);
  assert.equal(link('MutingPermissionSet:Freight_Team_Muting', 'mutes', 'CustomField:Shipment__c.Cost__c').semantic, S.CHECK_OTHER_GRANTS);
});

test('access: a field that may be edited is still denied when the record cannot be reached', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    writeTree(path.join(root, SRC), FREIGHT);
    B.buildBrain(root, cfg, 'dev');
    const persona = { name: 'agent', permission_sets: ['Freight_Agent'] };
    assert.equal(fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'edit', persona }).semantic, S.ALLOW, 'the grants alone say yes');
    // the org refused the record when it was read as this persona
    recordObservation(root, cfg, 'dev', { kind: 'access_refused', ref: 'CustomObject:Shipment__c', at: '2026-01-05T10:00:00.000Z', detail: { persona: 'agent', what: 'the record was not readable as this user' } });
    const r = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'edit', persona });
    assert.equal(r.semantic, S.DENY);
    assert.equal(r.basis, 'observed');
    assert.match(r.reasons.join(' '), /Field permissions do not help when the user cannot reach the record/);
    assert.equal(fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'edit', persona: { name: 'other', permission_sets: ['Freight_Agent'] } }).semantic, S.ALLOW, 'the observation is about one persona');
  } finally { cleanup(ws); }
});

test('access: a field permission without read on the object is denied', () => {
  const { root, cfg } = org();
  const r = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'read', persona: { name: 'costs', profile: 'Depot Clerk', permission_sets: ['Freight_Costs_Only'], assignments: 'complete' } });
  assert.equal(r.semantic, S.DENY);
  assert.match(r.reasons.join(' '), /None gives read on Shipment__c\. The field permission alone does nothing/);
  assert.equal(link('Profile:Depot Clerk', 'withholds', 'CustomObject:Shipment__c').detail, 'read, edit', 'the profile says no in so many words; that is why this is known');
});

// ------------------------------------------------------------------ reachable from the command line

test('CLI: the exact answer, the consumers, the walk and the access question', () => {
  const { root } = org();
  const cli = (...args) => { const r = spawnSync(process.execPath, [path.join(HERE, '..', 'engine', 'cli.js'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ORGTOMO_ACTOR: 'planner' } }); return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr }; };
  const e = cli('brain', 'explain', 'dev', 'ApexClass:ShipmentRules', 'CustomField:Shipment__c.Cost__c');
  assert.equal(e.status, 0, e.err);
  assert.equal(e.out.semantic, S.ASSIGNS);
  assert.equal(cli('brain', 'explain', 'ApexClass:DynamicOps', 'CustomField:Shipment__c.Status__c').out.semantic, S.UNKNOWN, 'the org can be left out');
  assert.equal(cli('brain', 'consumers', 'dev', 'CustomField:Shipment__c.Cost__c').out.not_running[0].semantic, S.DRAFT_ONLY);
  assert.equal(cli('brain', 'trace', 'dev', 'ApexClass:Ping').out.semantic, S.CYCLE_TRUNCATED);
  assert.equal(cli('brain', 'access', 'dev', 'Shipment__c.Cost__c', '--permission-set', 'Freight_Agent').out.semantic, S.ALLOW);
  assert.equal(cli('brain', 'access', 'dev', 'Shipment__c.Cost__c', '--group', 'Freight_Team').out.semantic, S.CHECK_OTHER_GRANTS);
  assert.equal(cli('brain', 'behaviour', 'dev', 'Shipment__c', 'update').out.ran_semantic, 'NOT_OBSERVED');
  assert.ok(cli('brain', 'semantics').out.some((r) => r.label === 'MAY_WRITE'));
  // an older command still answers, now with the label of each link
  assert.equal(cli('brain', 'links', 'dev', 'ApexClass:ShipmentRules', '--kind', 'dml').out.items[0].semantic, S.MAY_PERSIST);
});
