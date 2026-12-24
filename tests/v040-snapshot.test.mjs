// Snapshots of an org: what the org itself said, kept as generations. A new
// generation is built next to the old one and published in one commit. A
// change that is reported marks what it touches as possibly out of date at
// once. A flow keeps the identity of its active and of its latest version.
//
// The org is the stand-in CLI (tests/fixtures/fake-sf.mjs) over a folder of
// invented metadata (tests/fixtures/graph-cases/freight.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, fakeState, HERE } from './helpers.mjs';
import { FREIGHT, writeTree, apex, field } from './fixtures/graph-cases/freight.mjs';
import * as B from '../engine/lib/brain.js';
import * as O from '../engine/lib/org.js';
import * as T from '../engine/lib/ticket.js';
import * as G from '../engine/lib/graph/query.js';
import * as SN from '../engine/lib/snapshots.js';
import { explain, consumers } from '../engine/lib/graph/explain.js';
import { fieldAccess } from '../engine/lib/graph/access.js';
import { behaviour } from '../engine/lib/graph/behaviour.js';
import { witnessSettings } from '../engine/lib/graph/witness.js';
import { assertClaim, listClaims } from '../engine/lib/claims.js';
import { acquire, release } from '../engine/lib/leases.js';
import { listFiles, sha256File } from '../engine/lib/util.js';
import { S, activeLabel, revokeLabel } from '../engine/lib/graph/semantics.js';

const SRC = 'source/dev/force-app/main/default';
const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const pickFiles = (...starts) => Object.fromEntries(Object.entries(FREIGHT).filter(([f]) => starts.some((s) => f.startsWith(s))));
/** A small part of the invented org: enough for most situations, and quick to read. */
const SMALL = pickFiles('objects/Shipment__c/', 'objects/Depot__c/', 'classes/ShipmentRules.', 'classes/RateEngine.', 'classes/ShipmentRulesTest.', 'objects/Freight_Switch__mdt/', 'objects/Freight_Limits__c/', 'flows/Shipment_Before_Save.', 'flows/Shipment_Draft_Idea.');
const TYPES = ['ApexClass', 'Flow', 'CustomObject'];
const FLOW = 'Shipment_Before_Save';
const FLOW_FILE = `flows/${FLOW}.flow-meta.xml`;
const vid = (n) => `301000000000${String(n).padStart(3, '0')}AAA`;
const version = (number, status, more = {}) => ({ id: vid(number), number, status, modified: `2026-01-${String(Math.min(28, number)).padStart(2, '0')}T08:00:00.000+0000`, ...more });
/** What the org says about its flows: one version per flow file unless a test says more. */
const flowsOf = (files, more = {}) => ({ ...Object.fromEntries(Object.keys(files).filter((f) => f.startsWith('flows/')).map((f, i) => { const name = f.slice(6, -'.flow-meta.xml'.length); const active = /<status>Active<\/status>/.test(files[f]); return [name, { versions: [version(900 + i, active ? 'Active' : 'Draft')], active: active ? 900 + i : null }]; })), ...more });

function liveOrg({ files = SMALL, types = TYPES, standard = [], brain = {}, flows, local = false } = {}) {
  // production: null gives the default of the product: production is not connected
  const ws = makeWorkspace({ production: null, overrides: { pipeline: { brain: { types, standard_objects: standard, ...brain } } } });
  writeTree(ws.orgDirs['t-dev'], files);
  if (local) writeTree(path.join(ws.root, SRC), files);
  fakeState(ws, { flows: { 't-dev': flows || flowsOf(files) } });
  return ws;
}
const setFlows = (ws, model) => fakeState(ws, { flows: { 't-dev': model } });
const orgFile = (ws, rel, text) => { const f = path.join(ws.orgDirs['t-dev'], rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const refresh = (ws, opts) => { const r = SN.refreshSnapshot(ws.root, ws.cfg, 'dev', opts); assert.equal(r.status, 'published', JSON.stringify({ status: r.status, reason: r.reason })); return r; };
const calls = (ws) => (fs.existsSync(`${ws.stateFile}.log`) ? fs.readFileSync(`${ws.stateFile}.log`, 'utf8').split('\n').filter(Boolean) : []);
const head = (ws, ref) => G.card(ws.root, 'dev', ref, { snapshot: 'head' });
const rows = (ws) => Object.fromEntries(SN.inventory(ws.root, 'dev').types.map((t) => [t.type, t]));
const at = (iso, fn) => { process.env.ORGTOMO_NOW = iso; try { return fn(); } finally { delete process.env.ORGTOMO_NOW; } };
const treeDigest = (dir) => listFiles(dir).map((f) => `${f}:${sha256File(path.join(dir, f))}`).join('\n');
/** The flow of these tests in another version: it sets another value and one more field. */
const V22 = FREIGHT[FLOW_FILE].replace('<stringValue>High</stringValue>', '<stringValue>Urgent</stringValue>').replace('<assignToReference>scratch.Carrier_Note__c</assignToReference>', '<assignToReference>$Record.Cost__c</assignToReference>');
const asDraft = (xml) => xml.replace('<status>Active</status>', '<status>Draft</status>');
/** The body of the first version as the org hands it out as data. */
const V21_DATA = { label: 'Shipment Before Save', processType: 'AutoLaunchedFlow', status: 'Active', triggerOrder: 10,
  start: { object: 'Shipment__c', recordTriggerType: 'CreateAndUpdate', triggerType: 'RecordBeforeSave', connector: { targetReference: 'Set_Priority' } },
  assignments: [{ name: 'Set_Priority', assignmentItems: [{ assignToReference: '$Record.Priority__c', operator: 'Assign', value: { stringValue: 'High' } }] }] };

// ------------------------------------------------------------------ inventory by type

test('inventory: a report folder that fails leaves Apex usable and is named as a gap; every failed or unsupported type is recorded', () => {
  const files = { ...pickFiles('objects/Shipment__c/', 'classes/ShipmentRules.', 'classes/shipx__RateHelper.', 'classes/RateHelper.', 'reports/', 'layouts/', 'dashboards/'),
    'reports/Ledger.reportFolder-meta.xml': FREIGHT['reports/Freight.reportFolder-meta.xml'].replace('Freight', 'Ledger'),
    'reports/Ledger/Costs.report-meta.xml': FREIGHT['reports/Freight/Open_Shipments.report-meta.xml'],
    'reports/Finance_Private.reportFolder-meta.xml': FREIGHT['reports/Freight.reportFolder-meta.xml'].replace('Freight', 'Finance_Private'),
    'reports/Finance_Private/Margins.report-meta.xml': FREIGHT['reports/Freight/Open_Shipments.report-meta.xml'] };
  const ws = liveOrg({ files, types: ['ApexClass', 'CustomObject', 'Report', 'Layout', 'PathAssistant'], brain: { exclude_folders: ['Finance_Private'] } });
  const { root } = ws;
  try {
    fakeState(ws, {
      list_faults: [{ type: 'Report', folder: 'Ledger', name: 'INSUFFICIENT_ACCESS', message: 'INSUFFICIENT_ACCESS: insufficient access rights on cross-reference id' }],
      retrieve_faults: [{ type: 'Layout', message: 'UNKNOWN_EXCEPTION: An unexpected error occurred' }],
      unsupported_types: { 't-dev': ['PathAssistant'] },
    });
    const r = refresh(ws);
    assert.equal(r.snapshot.api_version, '62.0');
    const inv = SN.inventory(root, 'dev');
    const by = Object.fromEntries(inv.types.map((t) => [t.type, t]));
    // Apex: everything that was planned was listed, fetched and read
    assert.deepEqual([by.ApexClass.status, by.ApexClass.planned, by.ApexClass.visible, by.ApexClass.retrieved, by.ApexClass.parsed, by.ApexClass.denied, by.ApexClass.failed, by.ApexClass.unknown], ['complete', 3, 3, 3, 3, 0, 0, 0]);
    assert.deepEqual(by.ApexClass.namespaces, { '(none)': 2, shipx: 1 });
    assert.equal(by.ApexClass.api_version, '62.0');
    assert.deepEqual(by.ApexClass.pagination, { calls: 1, complete: true });
    assert.ok(head(ws, 'ApexClass:ShipmentRules').out.writes >= 3, 'the map of Apex is there and can be asked');
    // Reports: one folder read, one refused by the org, one left out by the configuration. Both gaps have a name.
    assert.equal(by.Report.status, 'partial');
    assert.equal(by.Report.semantic, S.PARTIAL);
    assert.deepEqual([by.Report.visible, by.Report.retrieved, by.Report.parsed], [1, 1, 1], 'only the folder that answered is counted as seen');
    assert.deepEqual(by.Report.gaps.map((g) => `${g.folder}: ${g.kind}`), ['Finance_Private: out_of_scope', 'Ledger: denied']);
    assert.match(by.Report.reason, /2 folder\(s\) of Report were not read: Finance_Private \(out of scope\), Ledger \(denied\)/);
    assert.equal(by.Report.pagination.calls, 4, 'the folder list, the two folders that were asked, and the reports that sit in no folder');
    assert.equal(by.Report.denied, 1);
    // a type whose retrieve failed and a type the org does not offer
    assert.equal(by.Layout.status, 'failed');
    assert.match(by.Layout.reason, /Retrieve of Layout failed: UNKNOWN_EXCEPTION/);
    assert.deepEqual([by.Layout.visible, by.Layout.retrieved, by.Layout.failed, by.Layout.unknown], [1, 0, 1, 1], 'the layout the org lists is known by name and not read');
    assert.equal(by.PathAssistant.status, 'not_supported');
    assert.equal(by.PathAssistant.visible, null, 'a count that is not known is not shown as zero');
    assert.equal(by.PathAssistant.not_supported, 1);
    assert.equal(inv.complete, false);
    assert.deepEqual(inv.gaps.map((g) => `${g.type} ${g.kind}`).sort(), ['Layout failed', 'PathAssistant not_supported', 'Report denied', 'Report out_of_scope', 'Report partial']);
    // the map says the same where it is asked about a field
    const cov = Object.fromEntries(G.graphSummary(root, 'dev', { snapshot: 'head' }).coverage.map((c) => [c.type, c]));
    assert.equal(cov.Report.semantic, S.PARTIAL);
    assert.equal(cov.Layout.semantic, S.UNKNOWN);
    assert.ok(consumers(root, 'dev', 'CustomField:Shipment__c.Weight__c', { snapshot: 'head' }).limits.some((l) => l.area === 'Report' && l.semantic === S.PARTIAL));
    assert.ok(!JSON.stringify([inv, G.findAll(root, 'dev', 'Margins', { snapshot: 'head' }), G.unknownsOf(root, 'dev', null, { snapshot: 'head' })]).includes('Margins'), 'a report in the folder that is out of scope is not named anywhere');
  } finally { cleanup(ws); }
});

test('inventory: a lost permission or an incomplete listing is never a deletion and never "nothing depends on it"', () => {
  const ws = liveOrg();
  const { root } = ws;
  try {
    refresh(ws);
    assert.ok(consumers(root, 'dev', 'CustomField:Shipment__c.Status__c', { snapshot: 'head' }).items.some((i) => i.ref === 'ApexClass:ShipmentRules'));
    // the connected user loses the right to see Apex classes
    fakeState(ws, { list_faults: [{ type: 'ApexClass', name: 'INSUFFICIENT_ACCESS', message: 'INSUFFICIENT_ACCESS: user does not have access to ApexClass' }] });
    const r = refresh(ws);
    assert.deepEqual(r.changes.deleted, [], 'nothing is counted as deleted');
    assert.deepEqual(r.changes.restricted.map((x) => `${x.ref} ${x.semantic}`).sort(), ['ApexClass:RateEngine RESTRICTED_NOT_DELETED', 'ApexClass:ShipmentRules RESTRICTED_NOT_DELETED', 'ApexClass:ShipmentRulesTest RESTRICTED_NOT_DELETED']);
    const apexRow = rows(ws).ApexClass;
    assert.deepEqual([apexRow.status, apexRow.visible, apexRow.retrieved, apexRow.denied], ['denied', null, 0, 3]);
    assert.equal(r.snapshot.counts.restricted, 3);
    // the class is still a component of the map, marked as not handed out, and nothing older stands in for its body
    const c = head(ws, 'ApexClass:ShipmentRules');
    assert.ok(c.flags.includes('restricted'));
    assert.deepEqual(c.out, {});
    assert.match(c.note, /It is not deleted/);
    assert.equal(explain(root, 'dev', 'ApexClass:ShipmentRules', 'CustomField:Shipment__c.Status__c', { snapshot: 'head' }).semantic, S.RESTRICTED, 'not "no link"');
    // "who uses this field" now says that it could not look everywhere
    const now = consumers(root, 'dev', 'CustomField:Shipment__c.Status__c', { snapshot: 'head' });
    assert.ok(!now.items.some((i) => i.ref === 'ApexClass:ShipmentRules'));
    assert.ok(now.limits.some((l) => l.semantic === S.RESTRICTED && /3 component\(s\) are listed and could not be read/.test(l.reason)));
    assert.ok(G.impact(root, 'dev', 'CustomField:Shipment__c.Status__c', { snapshot: 'head' }).limits.some((l) => l.semantic === S.RESTRICTED));
    // the generation before is still there to read, as what it was
    assert.ok(consumers(root, 'dev', 'CustomField:Shipment__c.Status__c', { snapshot: 'previous' }).items.some((i) => i.ref === 'ApexClass:ShipmentRules'));
    assert.equal(SN.freshness(root, ws.cfg, 'dev', ['ApexClass:ShipmentRules']).items[0].semantic, S.RESTRICTED_NOT_DELETED);
    // the permission comes back: the classes are read again, and they were never tombstones
    fakeState(ws, { list_faults: [] });
    const back = refresh(ws);
    assert.deepEqual(back.changes.added.sort(), ['ApexClass:RateEngine', 'ApexClass:ShipmentRules', 'ApexClass:ShipmentRulesTest']);
    assert.ok(head(ws, 'ApexClass:ShipmentRules').out.writes >= 3);
  } finally { cleanup(ws); }
});

test('mirror: what a snapshot retrieves goes to its own folder, never into the source tree a developer edits', () => {
  const ws = liveOrg({ local: true });
  const { root, cfg } = ws;
  try {
    // the developer has an unsaved idea in the local tree
    const mine = path.join(root, SRC, 'classes/ShipmentRules.cls');
    fs.writeFileSync(mine, `${fs.readFileSync(mine, 'utf8')}// my local work\n`);
    const before = treeDigest(path.join(root, 'source'));
    const r = refresh(ws);
    assert.equal(treeDigest(path.join(root, 'source')), before, 'not one file under source/ was touched, created or removed');
    assert.match(r.snapshot.mirror, /^\.orgtomo\/snapshots\/dev\/snap_[0-9a-f]+\/mirror\/force-app\/main\/default$/);
    assert.ok(fs.existsSync(path.join(root, r.snapshot.mirror, 'classes/ShipmentRules.cls')));
    assert.ok(!fs.readFileSync(path.join(root, r.snapshot.mirror, 'classes/ShipmentRules.cls'), 'utf8').includes('my local work'));
    assert.match(head(ws, 'ApexClass:ShipmentRules').path, /^\.orgtomo\/snapshots\//);
    // the local path of 0.3 still works, and its check has a name of its own
    const built = B.buildBrain(root, cfg, 'dev');
    assert.ok(built.graph.edges > 20);
    assert.match(G.card(root, 'dev', 'ApexClass:ShipmentRules').path, /^source\/dev\//, 'without --snapshot the local map answers');
    const f = SN.freshness(root, cfg, 'dev', ['ApexClass:ShipmentRules', 'ApexClass:RateEngine']);
    assert.deepEqual(f.items.map((i) => [i.ref, i.localMatch, i.parity]), [['ApexClass:ShipmentRules', true, S.PARITY_HOLD], ['ApexClass:RateEngine', true, 'MATCH']]);
    fs.writeFileSync(mine, `${fs.readFileSync(mine, 'utf8')}// more\n`);
    assert.equal(SN.freshness(root, cfg, 'dev', ['ApexClass:ShipmentRules']).items[0].localMatch, false, 'the local file changed after the local map was built');
    assert.equal(B.brainFact(root, cfg, 'dev', 'ApexClass:ShipmentRules').fresh, false, 'the same check under its 0.3 name');
    // a scan of the local tree writes the save into the inbox, once, on the local track; building the local map again answers it
    assert.deepEqual(SN.scanLocal(root, cfg, 'dev').changed, ['ApexClass:ShipmentRules']);
    assert.deepEqual(SN.scanLocal(root, cfg, 'dev').changed, ['ApexClass:ShipmentRules']);
    assert.deepEqual(SN.listChanges(root, 'dev').map((e) => [e.kind, e.source]), [['local_save', 'local scan']]);
    assert.deepEqual(SN.dirtyNow(root, 'dev').map((d) => `${d.ref} ${d.track}`), ['ApexClass:ShipmentRules local']);
    assert.equal(head(ws, 'ApexClass:ShipmentRules').freshness.stale, false, 'the card of the snapshot does not care about a local save');
    assert.equal(G.card(root, 'dev', 'ApexClass:ShipmentRules').freshness.stale, true, 'the card of the local map does');
    assert.equal(treeDigest(path.join(root, 'source')) !== before, true);
    B.buildBrain(root, cfg, 'dev');
    assert.deepEqual(SN.scanLocal(root, cfg, 'dev'), { changed: [], cleared: ['ApexClass:ShipmentRules'] });
    assert.equal(G.card(root, 'dev', 'ApexClass:ShipmentRules').freshness.stale, false);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ publishing

test('publish: a stop just before publication keeps the earlier snapshot; running again leaves exactly one published head', () => {
  const ws = liveOrg();
  const { root } = ws;
  try {
    const first = refresh(ws).snapshot;
    orgFile(ws, 'classes/ShipmentRules.cls', FREIGHT['classes/ShipmentRules.cls'].replace("s.Status__c = 'Closed'", "s.Status__c = 'Done'"));
    process.env.ORGTOMO_FAULT = 'snapshot:before-publish';
    try { assert.throws(() => SN.refreshSnapshot(root, ws.cfg, 'dev'), /simulated stop just before the snapshot is published/); } finally { delete process.env.ORGTOMO_FAULT; }
    // the head did not move, and it can be asked
    assert.equal(SN.currentSnapshot(root, 'dev').id, first.id);
    assert.deepEqual(SN.listSnapshots(root, 'dev').map((s) => s.status), ['staged', 'published']);
    assert.ok(head(ws, 'ApexClass:ShipmentRules').out.writes >= 3);
    assert.equal(SN.listSnapshots(root, 'dev')[0].verified_at, null, 'a build that was not published verified nothing');
    // run again
    const again = SN.refreshSnapshot(root, ws.cfg, 'dev');
    assert.equal(again.status, 'published');
    const all = SN.listSnapshots(root, 'dev');
    assert.deepEqual(all.map((s) => s.status), ['published', 'discarded', 'superseded']);
    assert.equal(all.filter((s) => s.status === 'published').length, 1);
    const now = SN.currentSnapshot(root, 'dev');
    assert.equal(now.id, again.snapshot.id);
    assert.equal(now.parent, first.id);
    assert.ok(now.seq > first.seq);
    // the checkpoint belongs to this head: it was written in the same commit
    assert.equal(now.checkpoint.started_at, now.started_at);
    assert.equal(now.checkpoint.ended_at, now.ended_at);
    assert.deepEqual(again.changes.changed, ['ApexClass:ShipmentRules']);
    assert.ok(!fs.existsSync(path.join(root, '.orgtomo/snapshots/dev', all[1].id)), 'the files of the build that stopped are gone');
    // the generation before stays readable
    assert.equal(G.card(root, 'dev', 'ApexClass:ShipmentRules', { snapshot: 'previous' }).ref, 'ApexClass:ShipmentRules');
    assert.equal(G.card(root, 'dev', 'ApexClass:ShipmentRules', { snapshot: first.id }).ref, 'ApexClass:ShipmentRules');
    assert.notEqual(SN.snapshotById(root, 'dev', first.id).tree_digest, now.tree_digest, 'each generation has its own digest of what it held');
  } finally { cleanup(ws); }
});

test('publish: a late build and a second writer cannot move the head backwards', () => {
  const ws = liveOrg();
  const { root, cfg } = ws;
  try {
    refresh(ws);
    // two builds start from the same head; the one that started later finishes first
    const early = SN.stageSnapshot(root, cfg, 'dev');
    const late = SN.stageSnapshot(root, cfg, 'dev');
    assert.ok(late.snapshot.seq > early.snapshot.seq);
    assert.equal(SN.publishSnapshot(root, cfg, 'dev', late).status, 'published');
    const stale = SN.publishSnapshot(root, cfg, 'dev', early);
    assert.equal(stale.status, 'discarded');
    assert.equal(stale.semantic, S.KEEP_NEWER);
    assert.match(stale.reason, /A newer snapshot \(number \d+\) is already current/);
    assert.equal(SN.currentSnapshot(root, 'dev').id, late.snapshot.id);
    assert.equal(SN.publishSnapshot(root, cfg, 'dev', late).status, 'discarded', 'publishing the same build twice changes nothing');
    assert.equal(SN.listSnapshots(root, 'dev').filter((s) => s.status === 'published').length, 1);
    // a refresh while another process holds the right to refresh this org
    const other = acquire(root, 'snapshot:dev', { holder: 'another-process', ttlMs: 60_000 });
    const busy = SN.refreshSnapshot(root, cfg, 'dev');
    assert.equal(busy.status, 'busy');
    assert.equal(SN.currentSnapshot(root, 'dev').id, late.snapshot.id);
    release(root, other);
    // a writer whose lease ran out and was taken by somebody else cannot publish what it built
    const mine = at('2026-03-01T10:00:00.000Z', () => acquire(root, 'snapshot:dev', { holder: 'slow-writer', ttlMs: 1000 }));
    const built = SN.stageSnapshot(root, cfg, 'dev');
    const theirs = acquire(root, 'snapshot:dev', { holder: 'fast-writer', ttlMs: 60_000 });
    assert.throws(() => SN.publishSnapshot(root, cfg, 'dev', built, { lease: mine }), (e) => e.code === 'STALE_LEASE');
    assert.equal(SN.currentSnapshot(root, 'dev').id, late.snapshot.id);
    release(root, theirs);
    assert.equal(SN.refreshSnapshot(root, cfg, 'dev').status, 'published', 'the next refresh clears the builds that were left behind');
    assert.ok(!SN.listSnapshots(root, 'dev').some((s) => s.status === 'staged'));
    // a build whose files are not what the store says they are is not published either
    const current = SN.currentSnapshot(root, 'dev').id;
    const broken = SN.stageSnapshot(root, cfg, 'dev');
    fs.rmSync(path.join(root, broken.snapshot.graph_file));
    fs.rmSync(path.join(root, '.orgtomo/snapshots/dev', broken.snapshot.id, 'mirror/force-app/main/default/classes/RateEngine.cls'));
    const bad = SN.publishSnapshot(root, cfg, 'dev', broken);
    assert.equal(bad.status, 'failed');
    assert.deepEqual(bad.problems, ['the files of ApexClass:RateEngine are not in the mirror', 'the graph of this generation is missing']);
    assert.equal(SN.currentSnapshot(root, 'dev').id, current);
  } finally { cleanup(ws); }
});

test('publish: an org that changes while it is read is read again a bounded number of times; after that the old snapshot stays and the answer says UNSTABLE', () => {
  const ws = liveOrg();
  const { root, cfg } = ws;
  try {
    const first = refresh(ws).snapshot;
    // the active version of a flow is another one at the start and at the end of the first read; then the org is quiet
    fakeState(ws, { flows_moving: { 't-dev': 2 } });
    const settled = SN.refreshSnapshot(root, cfg, 'dev');
    assert.equal(settled.status, 'published');
    assert.deepEqual(SN.listSnapshots(root, 'dev').map((s) => s.status), ['published', 'discarded', 'superseded'], 'the read that raced was thrown away, the next one was published');
    assert.match(SN.listSnapshots(root, 'dev')[1].reason, /the org changed while it was being read/);
    // an org that never holds still: three reads (the first and two more), then stop
    fs.rmSync(`${ws.stateFile}.flowmoves`, { force: true });
    fakeState(ws, { flows_moving: { 't-dev': 1000 } });
    const head2 = SN.currentSnapshot(root, 'dev').id;
    const before = calls(ws).filter((l) => /project retrieve start|org list metadata-types/.test(l)).filter((l) => /metadata-types/.test(l)).length;
    const r = SN.refreshSnapshot(root, cfg, 'dev');
    assert.deepEqual([r.status, r.semantic], ['unstable', 'UNSTABLE']);
    assert.match(r.reason, /3 time\(s\) in a row\. The previous snapshot stays current/);
    assert.equal(calls(ws).filter((l) => /metadata-types/.test(l)).length - before, 3, 'not a fourth time');
    assert.equal(SN.currentSnapshot(root, 'dev').id, head2);
    assert.equal(SN.listSnapshots(root, 'dev')[0].status, 'unstable');
    assert.equal(SN.listSnapshots(root, 'dev').filter((s) => s.status === 'published').length, 1);
    assert.ok(first.id !== head2);
  } finally { cleanup(ws); }
});

test('publish: older generations keep their record and lose their files, as the retention setting says', () => {
  const ws = liveOrg({ brain: { snapshots: { keep: 2 } } });
  const { root } = ws;
  try {
    const one = refresh(ws).snapshot;
    const two = refresh(ws).snapshot;
    const three = refresh(ws);
    assert.deepEqual(SN.listSnapshots(root, 'dev').map((s) => s.status), ['published', 'superseded', 'expired']);
    assert.deepEqual(three.expired, [one.id]);
    assert.ok(!fs.existsSync(path.join(root, '.orgtomo/snapshots/dev', one.id)));
    assert.ok(fs.existsSync(path.join(root, '.orgtomo/snapshots/dev', two.id, 'graph.db')));
    assert.equal(G.card(root, 'dev', 'ApexClass:RateEngine', { snapshot: 'previous' }).ref, 'ApexClass:RateEngine');
    assert.throws(() => G.card(root, 'dev', 'ApexClass:RateEngine', { snapshot: one.id }), (e) => e.code === 'NO_SNAPSHOT');
    assert.equal(SN.snapshotById(root, 'dev', one.id).started_at, one.started_at, 'what it was and when it was read stays on record');
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ changes

test('changes: an admin activates another version of a flow; its card is stale before the refresh and names the new version after it', () => {
  const ws = liveOrg({ local: true, flows: flowsOf(SMALL, { [FLOW]: { versions: [version(21, 'Active')], active: 21 } }) });
  const { root, cfg } = ws;
  try {
    B.buildBrain(root, cfg, 'dev');
    refresh(ws);
    assert.equal(head(ws, `Flow:${FLOW}`).version.semantic, activeLabel(21));
    assert.equal(head(ws, `Flow:${FLOW}`).freshness.stale, false);
    const localBefore = treeDigest(path.join(root, 'source'));
    // in the org: version 22 becomes active. Nothing changes on this machine.
    orgFile(ws, FLOW_FILE, V22);
    setFlows(ws, flowsOf(SMALL, { [FLOW]: { versions: [version(21, 'Obsolete'), version(22, 'Active')], active: 22 } }));
    // the hint arrives: the flow is marked in the same call, before anything is read again
    const ev = SN.recordChange(root, cfg, 'dev', { kind: 'admin_hint', refs: [`Flow:${FLOW}`], payload: { note: 'setup history shows an activation' } });
    assert.deepEqual(ev.dirty.filter((d) => d.ref === `Flow:${FLOW}`).map((d) => d.track), ['live']);
    assert.ok(ev.dirty.some((d) => d.ref === 'ApexClass:ShipmentRulesTest'), 'what depends on the flow is marked too: one step, from the map');
    const stale = head(ws, `Flow:${FLOW}`);
    assert.equal(stale.freshness.stale, true);
    assert.match(stale.freshness.reasons[0].reason, /an admin may have changed it: setup history shows an activation/);
    assert.equal(stale.version.semantic, activeLabel(21), 'the card still says what was read, and says that it may be out of date');
    assert.equal(G.card(root, 'dev', `Flow:${FLOW}`).freshness.stale, true, 'the card of the local map is stale as well');
    const f = SN.freshness(root, cfg, 'dev', [`Flow:${FLOW}`]).items[0];
    assert.deepEqual([f.localMatch, f.semantic, f.activeVersion, f.dirty.track], [true, S.STALE, 21, 'live']);
    assert.equal(treeDigest(path.join(root, 'source')), localBefore);
    // after the refresh
    const r = refresh(ws);
    assert.deepEqual(r.changes.flows.map((x) => [x.flow, x.from, x.to, x.semantic]), [[FLOW, 21, 22, revokeLabel(21)]]);
    const fresh = head(ws, `Flow:${FLOW}`);
    assert.equal(fresh.version.semantic, activeLabel(22));
    assert.equal(fresh.version.active_version_id, vid(22));
    assert.equal(fresh.freshness.stale, false);
    assert.ok(G.links(root, 'dev', `Flow:${FLOW}`, { dir: 'out', kind: 'writes', snapshot: 'head' }).items.some((i) => i.dst === 'CustomField:Shipment__c.Cost__c'), 'the links are those of version 22');
    const after = SN.freshness(root, cfg, 'dev', [`Flow:${FLOW}`]).items[0];
    assert.deepEqual([after.activeVersion, after.activeVersionId, after.dirty, after.parity], [22, vid(22), null, S.PARITY_HOLD], 'the local file is still the body of version 21');
    const tl = SN.timeline(root, 'dev', `Flow:${FLOW}`);
    assert.deepEqual(tl.structural.map((e) => e.kind), ['added', 'admin_hint', 'changed', 'active_version_changed']);
    assert.deepEqual(tl.observed, []);
    assert.deepEqual(SN.listChanges(root, 'dev').map((e) => [e.kind, e.status]), [['admin_hint', 'applied']]);
  } finally { cleanup(ws); }
});

test('changes: a look that fails, a signal that never comes and a difference that is found never move the verified time; a local save never changes what the org said', () => {
  const ws = liveOrg({ local: true, flows: flowsOf(SMALL, { [FLOW]: { versions: [version(21, 'Active')], active: 21 } }) });
  const { root, cfg } = ws;
  try {
    B.buildBrain(root, cfg, 'dev');
    const snap = at('2026-02-01T09:00:00.000Z', () => refresh(ws)).snapshot;
    const verified = snap.verified_at;
    const fresh = () => SN.freshness(root, cfg, 'dev', [`Flow:${FLOW}`, 'ApexClass:ShipmentRules']);
    // 1. a look at the org fails
    fakeState(ws, { query_faults: [{ match: 'FlowDefinitionView', message: 'socket hang up' }] });
    const failed = at('2026-02-01T10:00:00.000Z', () => SN.pollChanges(root, cfg, 'dev'));
    assert.deepEqual([failed.ok, failed.semantic], [false, S.STALE]);
    let f = at('2026-02-01T10:00:01.000Z', fresh);
    assert.equal(f.verifiedAt, verified);
    assert.equal(f.liveCheckedAt, verified, 'a failed look checked nothing');
    assert.deepEqual([f.lastScan.ok, f.lastScan.kind], [false, 'poll']);
    assert.deepEqual(SN.dirtyNow(root, 'dev'), [], 'and it marked nothing: a failure is not a finding');
    assert.deepEqual(SN.listChanges(root, 'dev').map((e) => [e.kind, e.status, e.ok]), [['poll', 'failed', false]]);
    // 2. no signal at all: a day passes
    fakeState(ws, { query_faults: [] });
    f = at('2026-02-02T10:00:00.000Z', fresh);
    assert.deepEqual([f.verifiedAt, f.liveCheckedAt], [verified, verified], 'silence is not a check');
    // 3. a look that works and finds nothing: the org was asked, so "checked" moves; "verified" does not
    const quiet = at('2026-02-02T11:00:00.000Z', () => SN.pollChanges(root, cfg, 'dev'));
    assert.deepEqual([quiet.ok, quiet.changed], [true, []]);
    f = at('2026-02-02T11:00:01.000Z', fresh);
    assert.equal(f.verifiedAt, verified);
    assert.equal(f.items[0].liveCheckedAt, '2026-02-02T11:00:00.000Z');
    // 4. a look that finds a difference: the flow is marked, and its "checked" time goes back to what was verified
    setFlows(ws, flowsOf(SMALL, { [FLOW]: { versions: [version(21, 'Obsolete'), version(22, 'Active')], active: 22 } }));
    const drift = at('2026-02-03T09:00:00.000Z', () => SN.pollChanges(root, cfg, 'dev'));
    assert.deepEqual(drift.changed, [`Flow:${FLOW}`]);
    f = at('2026-02-03T09:00:01.000Z', fresh);
    assert.equal(f.verifiedAt, verified);
    assert.deepEqual([f.items[0].semantic, f.items[0].liveCheckedAt, f.items[0].activeVersion], [S.STALE, verified, 21]);
    assert.equal(SN.currentSnapshot(root, 'dev').id, snap.id, 'a look publishes nothing');
    // 5. the developer saves a local file: the local track is marked, the org's side is untouched
    const before = JSON.stringify(head(ws, 'ApexClass:ShipmentRules'));
    const mine = path.join(root, SRC, 'classes/ShipmentRules.cls');
    fs.writeFileSync(mine, `${fs.readFileSync(mine, 'utf8')}// edited here\n`);
    const saved = SN.recordChange(root, cfg, 'dev', { kind: 'local_save', refs: ['ApexClass:ShipmentRules'] });
    assert.deepEqual(saved.dirty.map((d) => `${d.ref} ${d.track}`), ['ApexClass:ShipmentRules local']);
    B.buildBrain(root, cfg, 'dev');
    assert.equal(JSON.stringify(head(ws, 'ApexClass:ShipmentRules')), before, 'the snapshot card is the same to the letter: nothing local reached it');
    const cls = fresh().items[1];
    assert.deepEqual([cls.parity, cls.state, cls.verifiedAt], [S.PARITY_HOLD, 'present', verified]);
    assert.equal(SN.currentSnapshot(root, 'dev').id, snap.id);
    // 6. a change of records says nothing about metadata
    const rec = SN.recordChange(root, cfg, 'dev', { kind: 'record_change', payload: { object: 'Shipment__c', count: 12 } });
    assert.deepEqual([rec.status, rec.dirty], ['noted', []]);
    // the same event written twice is one event
    const once = SN.recordChange(root, cfg, 'dev', { id: 'evt-fixed', kind: 'tracking', refs: ['ApexClass:RateEngine'] });
    const twice = SN.recordChange(root, cfg, 'dev', { id: 'evt-fixed', kind: 'tracking', refs: ['ApexClass:RateEngine'] });
    assert.deepEqual([once.duplicate, twice.duplicate], [undefined, true]);
    assert.equal(SN.listChanges(root, 'dev').filter((e) => e.id === 'evt-fixed').length, 1);
    assert.ok(once.binding && once.clock && once.seq > 0, 'an event has an id, the binding of the org and a clock');
    assert.throws(() => SN.recordChange(root, cfg, 'dev', { kind: 'rumour' }), (e) => e.code === 'BAD_EVENT');
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ flow versions

test('flow versions: a draft uses a field that the active version does not; the answers keep the two apart', () => {
  // the org: version 21 is active, version 22 is a draft. A plain retrieve hands out the draft.
  const files = { ...SMALL, [FLOW_FILE]: asDraft(V22) };
  const ws = liveOrg({ files, flows: flowsOf(files, { [FLOW]: { versions: [version(21, 'Active', { metadata: V21_DATA }), version(22, 'Draft')], active: 21 } }) });
  const { root, cfg } = ws;
  try {
    refresh(ws);
    const v = SN.flowVersions(root, 'dev', FLOW);
    assert.equal(v.semantic, activeLabel(21));
    assert.deepEqual([v.active.id, v.active.number, v.active.status, v.active.body], [vid(21), 21, 'Active', 'from the org, as data']);
    assert.deepEqual([v.latest.id, v.latest.number, v.latest.status, v.latest.body], [vid(22), 22, 'Draft', 'retrieved']);
    assert.notEqual(v.active.modified_at, v.latest.modified_at, 'each version has its own time');
    assert.notEqual(v.active.digest, v.latest.digest, 'and its own body');
    assert.equal(v.latest_is_active, false);
    // the flow is what runs: version 21. The draft is a component of its own.
    const c = head(ws, `Flow:${FLOW}`);
    assert.deepEqual(c.version.other_versions, [`FlowVersion:${FLOW}@22`]);
    const writes = (ref) => G.links(root, 'dev', ref, { dir: 'out', kind: 'writes', snapshot: 'head' }).items.map((i) => i.dst);
    assert.deepEqual(writes(`Flow:${FLOW}`), ['CustomField:Shipment__c.Priority__c']);
    assert.deepEqual(writes(`FlowVersion:${FLOW}@22`).sort(), ['CustomField:Shipment__c.Cost__c', 'CustomField:Shipment__c.Priority__c']);
    assert.ok(head(ws, `FlowVersion:${FLOW}@22`).flags.includes('draft'));
    // asked about the field only the draft uses
    const cost = explain(root, 'dev', `Flow:${FLOW}`, 'CustomField:Shipment__c.Cost__c', { snapshot: 'head' });
    assert.equal(cost.semantic, S.DRAFT_ONLY);
    assert.deepEqual(cost.links, []);
    assert.deepEqual(cost.not_active.map((n) => `${n.version} ${n.semantic}`), [`FlowVersion:${FLOW}@22 MAY_WRITE`]);
    // asked about the field both use: the answer is the active one, and the draft is listed next to it
    const prio = explain(root, 'dev', `Flow:${FLOW}`, 'CustomField:Shipment__c.Priority__c', { snapshot: 'head' });
    assert.equal(prio.semantic, S.MAY_WRITE);
    assert.equal(prio.links[0].proofs[0].scope, 'active');
    assert.equal(prio.not_active.length, 1);
    // who uses the field: the draft is under "does not run"
    const users = consumers(root, 'dev', 'CustomField:Shipment__c.Cost__c', { snapshot: 'head' });
    assert.ok(!users.items.some((i) => /Shipment_Before_Save/.test(i.ref)));
    assert.ok(users.not_running.some((i) => i.ref === `FlowVersion:${FLOW}@22` && i.semantic === S.DRAFT_ONLY));
    // what runs on a save: the flow, never the draft
    const b = behaviour(root, cfg, 'dev', { object: 'Shipment__c', event: 'update', snapshot: 'head' });
    assert.ok(b.may_run.some((m) => m.ref === `Flow:${FLOW}`));
    assert.ok(!b.may_run.some((m) => m.type === 'FlowVersion'));
    assert.ok(b.does_not_run.some((m) => m.ref === `FlowVersion:${FLOW}@22` && /not active \(Draft\)/.test(m.why)));
  } finally { cleanup(ws); }
});

test('flow versions: when the org does not hand out the body of the active version it is unknown; the standard product sends no dependency query', () => {
  const files = { ...SMALL, [FLOW_FILE]: asDraft(V22) };
  const ws = liveOrg({ files, flows: flowsOf(files, { [FLOW]: { versions: [version(21, 'Active'), version(22, 'Draft')], active: 21 } }) });
  const { root, cfg } = ws;
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ORGTOMO_ACTOR: 'cartographer' } });
  try {
    refresh(ws);
    const v = SN.flowVersions(root, 'dev', FLOW);
    assert.deepEqual([v.semantic, v.active.body, v.active.digest, v.latest.body], [activeLabel(21), 'unknown', null, 'retrieved']);
    const c = head(ws, `Flow:${FLOW}`);
    assert.ok(c.flags.includes('active_body_unknown'));
    assert.deepEqual(c.out, {}, 'nothing is said about what the running version does');
    assert.deepEqual(c.unknowns.map((u) => u.kind), ['active_version_body']);
    assert.match(c.unknowns[0].detail, /The retrieved file is another version and is not used in its place/);
    // the draft writes Priority__c. That is not said of the flow: what the running version does is not known, either way.
    const prio = explain(root, 'dev', `Flow:${FLOW}`, 'CustomField:Shipment__c.Priority__c', { snapshot: 'head' });
    assert.equal(prio.semantic, S.UNKNOWN);
    assert.deepEqual(prio.links, []);
    assert.deepEqual(prio.not_active.map((n) => `${n.version} ${n.semantic}`), [`FlowVersion:${FLOW}@22 MAY_WRITE`], 'what the draft does is listed next to it, as the draft');
    assert.deepEqual(prio.limits.map((l) => l.semantic), [S.UNKNOWN, S.DRAFT_ONLY]);
    assert.equal(explain(root, 'dev', `Flow:${FLOW}`, 'CustomField:Depot__c.Region__c', { snapshot: 'head' }).semantic, S.UNKNOWN, 'for a field no known version touches, the honest answer is still "not known"');
    const up = G.runsOn(root, 'dev', 'Shipment__c', 'update', { snapshot: 'head' });
    assert.deepEqual(up.unknown_flows, [FLOW]);
    assert.ok(!up.steps.some((s) => s.items.some((i) => i.name === FLOW)), 'it is not placed in a step on the strength of another version');
    assert.match(up.not_covered[0], /1 active flow\(s\) run a version whose body is not known/);

    // ---- the experimental dependency witness
    const sent = () => calls(ws).filter((l) => /MetadataComponentDependency/.test(l)).length;
    assert.deepEqual(witnessSettings(cfg), { discovery: true, dependencies: false });
    assert.deepEqual(witnessSettings({ pipeline: { brain: { witness: true } } }), { discovery: true, dependencies: false }, 'the setting of 0.3 is still read, and no longer switches the dependency witness on');
    assert.deepEqual(witnessSettings({ pipeline: { brain: { witness: false, dependency_witness: true } } }), { discovery: false, dependencies: false }, '"ask the org nothing" wins');
    assert.deepEqual(witnessSettings({ pipeline: { brain: { dependency_witness: true } } }), { discovery: true, dependencies: true });
    SN.pollChanges(root, cfg, 'dev');
    const sync = cli('brain', 'sync', 'dev');
    assert.equal(sync.status, 0, sync.stderr);
    assert.equal(JSON.parse(sync.stdout).witness.dependency_witness, 'off');
    assert.equal(JSON.parse(cli('brain', 'witness', 'dev').stdout).dependency_witness, 'off');
    assert.equal(sent(), 0, 'a refresh, a look, "brain sync" and "brain witness": no dependency query was sent');
    assert.ok(calls(ws).some((l) => /FROM FlowDefinitionView/.test(l)), 'the normal question about flow versions was asked');
    // switched on by name
    const asked = JSON.parse(cli('brain', 'witness', 'dev', '--dependencies').stdout);
    assert.equal(asked.dependency_witness, 'asked');
    assert.equal(sent(), 3, 'one question per kind of source component');
    // switched on in the configuration
    const on = { ...cfg, pipeline: { ...cfg.pipeline, brain: { ...cfg.pipeline.brain, dependency_witness: true } } };
    assert.equal(SN.discover(root, on, 'dev').dependency_witness, 'asked');
    assert.equal(sent(), 6);
    refresh(ws);
    assert.equal(sent(), 6, 'a snapshot refresh never asks for it');
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ one situation per test: versions

test('version: version 21 is live and version 22 is a draft: the flow is "active 21"', () => {
  const files = { ...SMALL, [FLOW_FILE]: asDraft(V22) };
  const ws = liveOrg({ files, flows: flowsOf(files, { [FLOW]: { versions: [version(21, 'Active', { metadata: V21_DATA }), version(22, 'Draft')], active: 21 } }) });
  try {
    refresh(ws);
    assert.equal(SN.flowVersions(ws.root, 'dev', FLOW).semantic, 'ACTIVE_21');
    assert.equal(head(ws, `Flow:${FLOW}`).version.semantic, 'ACTIVE_21');
    assert.equal(head(ws, `Flow:${FLOW}`).facts.status, 'Active', 'the status is the one of the version that runs, not of the retrieved draft');
    assert.equal(SN.freshness(ws.root, ws.cfg, 'dev', [`Flow:${FLOW}`]).items[0].version, 'ACTIVE_21');
  } finally { cleanup(ws); }
});

test('version: a write that only the draft makes is "draft only"', () => {
  const files = { ...SMALL, [FLOW_FILE]: asDraft(V22) };
  const ws = liveOrg({ files, flows: flowsOf(files, { [FLOW]: { versions: [version(21, 'Active', { metadata: V21_DATA }), version(22, 'Draft')], active: 21 } }) });
  try {
    refresh(ws);
    const a = explain(ws.root, 'dev', `Flow:${FLOW}`, 'CustomField:Shipment__c.Cost__c', { snapshot: 'head' });
    assert.equal(a.semantic, S.DRAFT_ONLY);
    assert.match(a.limits[0].reason, /The version that runs does not/);
    assert.ok(!G.impact(ws.root, 'dev', 'CustomField:Shipment__c.Cost__c', { snapshot: 'head' }).levels.flat().some((x) => x.ref === `Flow:${FLOW}`));
    assert.ok(G.impact(ws.root, 'dev', 'CustomField:Shipment__c.Cost__c', { snapshot: 'head' }).levels.flat().some((x) => x.ref === `FlowVersion:${FLOW}@22` && x.not_running === true));
  } finally { cleanup(ws); }
});

test('version: a flow with no active version is inactive: nothing of it runs', () => {
  const ws = liveOrg();
  try {
    refresh(ws);
    // Shipment_Draft_Idea has one version, a draft
    const v = SN.flowVersions(ws.root, 'dev', 'Shipment_Draft_Idea');
    assert.equal(v.semantic, S.INACTIVE);
    assert.equal(v.active, null);
    const c = head(ws, 'Flow:Shipment_Draft_Idea');
    assert.equal(c.version.semantic, S.INACTIVE);
    assert.ok(c.flags.includes('inactive'));
    assert.equal(c.out.runs_on, undefined);
    assert.ok(!G.runsOn(ws.root, 'dev', 'Shipment__c', 'update', { snapshot: 'head' }).steps.some((s) => s.items.some((i) => i.name === 'Shipment_Draft_Idea')));
    assert.equal(explain(ws.root, 'dev', 'Flow:Shipment_Draft_Idea', 'CustomField:Shipment__c.Cost__c', { snapshot: 'head' }).semantic, S.DRAFT_ONLY);
  } finally { cleanup(ws); }
});

test('version: when an admin activates version 22, what was concluded from version 21 is withdrawn', () => {
  const ws = liveOrg({ flows: flowsOf(SMALL, { [FLOW]: { versions: [version(21, 'Active')], active: 21 } }) });
  const { root, cfg } = ws;
  try {
    refresh(ws);
    T.openTicket(root, cfg, { key: 'SNP-1' });
    T.importTicket(root, cfg, 'SNP-1', { title: 'Heavy shipments get a high priority', type: 'bug', description: 'A heavy shipment must get the priority High when it is saved.', acceptance_criteria: [{ id: 'AC1', text: 'A shipment above 100 kg gets the priority High.' }, { id: 'AC2', text: 'The rate is applied.' }], source: { tool: 'test', fetched_at: '2026-01-05T10:00:00Z' } });
    const run = O.apexTest(root, cfg, { org: 'dev', classes: ['ShipmentRulesTest'], key: 'SNP-1', actor: 'tester' });
    const claim = (acceptance, depends_on) => assertClaim(root, 'SNP-1', { acceptance, subject: 'ShipmentRulesTest', field: 'outcome', operator: 'equals', expected: 'pass', receipt: run.evidence, org: 'dev', depends_on }, { actor: 'tester' });
    const onFlow = claim('AC1', [`Flow:${FLOW}`]);
    const onClass = claim('AC2', ['ApexClass:RateEngine']);
    assert.deepEqual([onFlow.outcome, onClass.outcome], ['PASS', 'PASS']);
    orgFile(ws, FLOW_FILE, V22);
    setFlows(ws, flowsOf(SMALL, { [FLOW]: { versions: [version(21, 'Obsolete'), version(22, 'Active')], active: 22 } }));
    const r = refresh(ws);
    assert.deepEqual(r.changes.flows.map((f) => f.semantic), ['REVOKE_21']);
    assert.deepEqual(r.revoked, [{ ticket: 'SNP-1', claim: onFlow.id, flow: FLOW, semantic: 'REVOKE_21' }]);
    const after = Object.fromEntries(listClaims(root, 'SNP-1').map((c) => [c.id, c]));
    assert.equal(after[onFlow.id].status, 'revoked');
    assert.match(after[onFlow.id].revoked_reason, /The active version of Shipment_Before_Save changed from 21 to 22/);
    assert.equal(after[onClass.id].status, 'current', 'the body of version 22 is known, so only what rested on the flow is withdrawn');
    assert.ok(SN.timeline(root, 'dev', `Flow:${FLOW}`).structural.some((e) => e.kind === 'active_version_changed' && e.detail.semantic === 'REVOKE_21'));
  } finally { cleanup(ws); }
});

test('version: when the file of the active version is not available its body is unknown', () => {
  const files = { ...SMALL, [FLOW_FILE]: asDraft(V22) };
  const ws = liveOrg({ files, flows: flowsOf(files, { [FLOW]: { versions: [version(21, 'Active'), version(22, 'Draft')], active: 21 } }) });
  try {
    refresh(ws);
    assert.equal(SN.flowVersions(ws.root, 'dev', FLOW).active.body, 'unknown');
    const a = explain(ws.root, 'dev', `Flow:${FLOW}`, 'CustomField:Shipment__c.Status__c', { snapshot: 'head' });
    assert.equal(a.semantic, S.UNKNOWN);
    assert.match(a.limits[0].reason, /The body of the active version \(21\) was not handed out by the org/);
    // and when the active version changes while its body is unknown, the reach of the change is not known either:
    // every conclusion of the affected area is withdrawn, not only the ones that named the flow
    const { root, cfg } = ws;
    T.openTicket(root, cfg, { key: 'SNP-2' });
    T.importTicket(root, cfg, 'SNP-2', { title: 'Shipments keep their priority', type: 'bug', description: 'The priority of a shipment must not be lost on save.', acceptance_criteria: [{ id: 'AC1', text: 'The priority stays.' }], source: { tool: 'test', fetched_at: '2026-01-05T10:00:00Z' } });
    const run = O.apexTest(root, cfg, { org: 'dev', classes: ['ShipmentRulesTest'], key: 'SNP-2', actor: 'tester' });
    const untracked = assertClaim(root, 'SNP-2', { acceptance: 'AC1', subject: 'ShipmentRulesTest', field: 'outcome', operator: 'equals', expected: 'pass', receipt: run.evidence, org: 'dev' }, { actor: 'tester' });
    setFlows(ws, flowsOf(files, { [FLOW]: { versions: [version(21, 'Obsolete'), version(23, 'Active'), version(24, 'Draft')], active: 23 } }));
    orgFile(ws, FLOW_FILE, asDraft(V22).replace('Urgent', 'Later'));
    const r = refresh(ws);
    assert.deepEqual([r.changes.flows[0].from, r.changes.flows[0].to, r.changes.flows[0].body_known], [21, 23, false]);
    assert.equal(listClaims(root, 'SNP-2').find((c) => c.id === untracked.id).status, 'revoked');
  } finally { cleanup(ws); }
});

test('version: an org name that now answers as another org holds the refresh until a human confirms', () => {
  const ws = liveOrg();
  const { root, cfg } = ws;
  try {
    const first = refresh(ws).snapshot;
    // the sandbox was refreshed: the same alias, another org id
    fakeState(ws, { org_ids: { 't-dev': '00D000000000777AAA' } });
    const held = SN.refreshSnapshot(root, cfg, 'dev');
    assert.equal(held.status, 'hold');
    assert.equal(held.semantic, S.HOLD_IDENTITY);
    assert.equal(held.code, 'ORG_CHANGED');
    assert.match(held.reason, /now answers as org 00D000000000777AAA/);
    assert.match(held.next, /orgtomo human org-changed dev/);
    assert.equal(SN.currentSnapshot(root, 'dev').id, first.id, 'the snapshot of the org as it was stays, and nothing was read');
    assert.equal(SN.pollChanges(root, cfg, 'dev').semantic, S.HOLD_IDENTITY);
    assert.equal(SN.refreshSnapshot(root, cfg, 'dev').status, 'hold', 'asking again does not help');
    // a build that started before the change cannot be published after it either
    fakeState(ws, { org_ids: {} });
    O.verifyOrg(root, cfg, 'dev', { accept: true });
    const built = SN.stageSnapshot(root, cfg, 'dev');
    fakeState(ws, { org_ids: { 't-dev': '00D000000000888AAA' } });
    assert.throws(() => O.verifyOrg(root, cfg, 'dev'), (e) => e.code === 'ORG_CHANGED');
    const refused = SN.publishSnapshot(root, cfg, 'dev', built);
    assert.deepEqual([refused.status, refused.semantic], ['discarded', S.HOLD_IDENTITY]);
    // a human confirms: the next refresh reads the new org as a new binding
    O.verifyOrg(root, cfg, 'dev', { accept: true });
    fs.rmSync(path.join(ws.orgDirs['t-dev'], 'classes/RateEngine.cls'));
    fs.rmSync(path.join(ws.orgDirs['t-dev'], 'classes/RateEngine.cls-meta.xml'));
    const r = refresh(ws);
    const next = r.snapshot;
    assert.equal(next.org_id, '00D000000000888AAA');
    assert.notEqual(next.binding, first.binding);
    // the snapshot of the org as it was is history: the new org is not compared with it
    assert.equal(r.mode.mode, 'full');
    assert.match(r.mode.reason, /now means another org/);
    assert.deepEqual([r.changes.deleted, r.changes.renamed, r.changes.flows], [[], [], []], 'a class the old org had and the new org does not have was not "deleted": these are two orgs');
  } finally { cleanup(ws); }
});

test('version: news about version 21 that arrives after the snapshot saw version 22 changes nothing', () => {
  const ws = liveOrg({ flows: flowsOf(SMALL, { [FLOW]: { versions: [version(21, 'Obsolete'), version(22, 'Active')], active: 22 } }) });
  const { root, cfg } = ws;
  try {
    orgFile(ws, FLOW_FILE, V22);
    at('2026-02-10T09:00:00.000Z', () => refresh(ws));
    const late = SN.recordChange(root, cfg, 'dev', { kind: 'human_confirmed', refs: [`Flow:${FLOW}`], clock: '2026-02-09T16:00:00.000Z', payload: { note: 'I activated version 21 yesterday' } });
    assert.equal(late.semantic, S.KEEP_NEWER);
    assert.equal(late.status, 'older_than_head');
    assert.deepEqual(late.dirty, []);
    assert.equal(head(ws, `Flow:${FLOW}`).freshness.stale, false);
    assert.equal(head(ws, `Flow:${FLOW}`).version.semantic, activeLabel(22));
    // the same words with a time after the snapshot do mark the flow
    const news = SN.recordChange(root, cfg, 'dev', { kind: 'human_confirmed', refs: [`Flow:${FLOW}`], clock: '2026-02-11T08:00:00.000Z' });
    assert.equal(news.status, 'new');
    assert.equal(head(ws, `Flow:${FLOW}`).freshness.stale, true);
  } finally { cleanup(ws); }
});

test('version: a deployment that is still finalizing is pending, not done', () => {
  const ws = liveOrg();
  const { root, cfg } = ws;
  const JOB = '0Af000000000001AAA';
  try {
    refresh(ws);
    fakeState(ws, { deploy_jobs: { [JOB]: { status: 'Finalizing', deployed: 1, total: 1 } } });
    const p = SN.deployJob(root, cfg, 'dev', JOB, { refs: ['ApexClass:RateEngine'] });
    assert.deepEqual([p.status, p.state, p.semantic], ['Finalizing', 'pending', S.PENDING]);
    const f = SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']).items[0];
    assert.equal(f.semantic, S.PENDING);
    assert.match(f.dirty.reason, /was accepted; its result is not known yet/);
    assert.equal(SN.deployJob(root, cfg, 'dev', JOB, { refs: ['ApexClass:RateEngine'] }).state, 'pending', 'asking twice is one event');
    assert.equal(SN.listChanges(root, 'dev').filter((e) => e.kind === 'deploy_accepted').length, 1);
    // the job ends: no longer pending, and still not read again
    fakeState(ws, { deploy_jobs: { [JOB]: { status: 'Succeeded', deployed: 1, total: 1 } } });
    const done = SN.deployJob(root, cfg, 'dev', JOB, { refs: ['ApexClass:RateEngine'] });
    assert.equal(done.state, 'ended');
    const after = SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']).items[0];
    assert.equal(after.semantic, S.STALE);
    assert.match(after.dirty.reason, /ended as Succeeded; the org was not read again yet/);
    refresh(ws);
    assert.equal(SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']).items[0].semantic, undefined);
    // a job that ends in a state nobody expects is a hold
    fakeState(ws, { deploy_jobs: { [JOB]: { status: 'FinalizingFailed' } } });
    assert.deepEqual([SN.deployJob(root, cfg, 'dev', JOB).state, SN.deployJob(root, cfg, 'dev', JOB).semantic], ['hold', S.HOLD]);
    assert.throws(() => SN.deployJob(root, cfg, 'dev', 'not-a-job'), (e) => e.code === 'BAD_JOB');
  } finally { cleanup(ws); }
});

test('version: the same file name with another body in the org is a parity hold', () => {
  const ws = liveOrg({ local: true });
  const { root, cfg } = ws;
  try {
    orgFile(ws, 'classes/RateEngine.cls', FREIGHT['classes/RateEngine.cls'].replace('s.Cost__c = 5;', 's.Cost__c = 7;'));
    refresh(ws);
    const f = SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine', 'ApexClass:ShipmentRules', 'ApexClass:Nowhere']);
    assert.deepEqual(f.items.map((i) => [i.ref, i.parity, i.semantic]), [['ApexClass:RateEngine', S.PARITY_HOLD, S.PARITY_HOLD], ['ApexClass:ShipmentRules', 'MATCH', undefined], ['ApexClass:Nowhere', 'UNKNOWN', undefined]]);
    assert.equal(f.items[0].localMatch, null, 'the local map was never built here: that check has no answer, which is not the same as "false"');
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ one situation per test: what cannot be seen

test('limit: a report folder the connected user may not open makes the report coverage partial', () => {
  const files = { ...pickFiles('objects/Shipment__c/', 'reports/'), 'reports/Ledger.reportFolder-meta.xml': FREIGHT['reports/Freight.reportFolder-meta.xml'].replace('Freight', 'Ledger'), 'reports/Ledger/Costs.report-meta.xml': FREIGHT['reports/Freight/Open_Shipments.report-meta.xml'] };
  const ws = liveOrg({ files, types: ['CustomObject', 'Report'] });
  try {
    fakeState(ws, { list_faults: [{ type: 'Report', folder: 'Ledger', name: 'INSUFFICIENT_ACCESS', message: 'INSUFFICIENT_ACCESS: insufficient access rights' }] });
    refresh(ws);
    const row = rows(ws).Report;
    assert.equal(row.semantic, S.PARTIAL);
    assert.deepEqual(row.gaps.map((g) => [g.folder, g.kind, g.semantic]), [['Ledger', 'denied', S.RESTRICTED]]);
    const shown = G.links(ws.root, 'dev', 'CustomField:Shipment__c.Weight__c', { dir: 'in', kind: 'shows', snapshot: 'head' });
    assert.deepEqual(shown.items.map((i) => i.src), ['Report:Freight/Open_Shipments'], 'the report that could be read is there');
    assert.ok(consumers(ws.root, 'dev', 'CustomField:Shipment__c.Weight__c', { snapshot: 'head' }).limits.some((l) => l.area === 'Report' && l.semantic === S.PARTIAL && /Ledger \(denied\)/.test(l.reason)));
  } finally { cleanup(ws); }
});

test('limit: an answer the org cut short makes the coverage partial', () => {
  const ws = liveOrg();
  try {
    fakeState(ws, { flow_view_cut: 40 });
    refresh(ws);
    const row = rows(ws).Flow;
    assert.equal(row.status, 'partial');
    assert.equal(row.semantic, S.PARTIAL);
    assert.deepEqual(row.gaps.map((g) => g.kind), ['truncated']);
    assert.match(row.reason, /The answer about flow versions was cut short/);
    assert.equal(SN.inventory(ws.root, 'dev').complete, false);
    assert.equal(Object.fromEntries(G.graphSummary(ws.root, 'dev', { snapshot: 'head' }).coverage.map((c) => [c.type, c.semantic])).Flow, S.PARTIAL);
  } finally { cleanup(ws); }
});

test('limit: when the request limit of the org is used up, the facts are stale and the org is left alone for a while', () => {
  const ws = liveOrg();
  const { root, cfg } = ws;
  try {
    const snap = at('2026-02-01T09:00:00.000Z', () => refresh(ws)).snapshot;
    fakeState(ws, { query_faults: [{ match: 'FlowDefinitionView', name: 'REQUEST_LIMIT_EXCEEDED', message: 'REQUEST_LIMIT_EXCEEDED: TotalRequests Limit exceeded.' }] });
    const first = at('2026-02-01T12:00:00.000Z', () => SN.pollChanges(root, cfg, 'dev'));
    assert.deepEqual([first.ok, first.semantic], [false, S.STALE]);
    assert.equal(first.next_after, '2026-02-01T12:15:00.000Z', 'not before the wait of 15 minutes is over');
    const before = calls(ws).length;
    const second = at('2026-02-01T12:10:00.000Z', () => SN.pollChanges(root, cfg, 'dev'));
    assert.deepEqual([second.ok, second.skipped, second.semantic], [false, true, S.STALE]);
    assert.equal(calls(ws).length, before, 'the org was not asked again inside the wait');
    const f = at('2026-02-01T12:10:01.000Z', () => SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']));
    assert.equal(f.semantic, S.STALE);
    assert.equal(f.items[0].semantic, S.STALE);
    assert.deepEqual([f.verifiedAt, f.items[0].liveCheckedAt], [snap.verified_at, snap.verified_at]);
    assert.equal(f.lastScan.code, 'REQUEST_LIMIT_EXCEEDED');
    // the org still refuses after the wait: the next wait is twice as long
    const third = at('2026-02-01T12:16:00.000Z', () => SN.pollChanges(root, cfg, 'dev'));
    assert.deepEqual([third.ok, third.next_after], [false, '2026-02-01T12:46:00.000Z']);
    // when it answers again, the facts are no longer stale
    fakeState(ws, { query_faults: [] });
    assert.equal(at('2026-02-01T12:47:00.000Z', () => SN.pollChanges(root, cfg, 'dev')).ok, true);
    assert.equal(at('2026-02-01T12:47:01.000Z', () => SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine'])).items[0].semantic, undefined);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ what a list can say, and what it cannot

const PART = (type, name, inner) => `<?xml version="1.0" encoding="UTF-8"?>\n<${type} xmlns="http://soap.sforce.com/2006/04/metadata">\n    <fullName>${name}</fullName>\n${inner}\n</${type}>\n`;
const RECORD_TYPE = (label) => PART('RecordType', 'Express', `    <active>true</active>\n    <label>${label}</label>`);
const WITH_PARTS = { ...pickFiles('objects/Shipment__c/', 'objects/Account/', 'classes/RateEngine.', 'classes/ShipmentRules.'),
  'objects/Shipment__c/recordTypes/Express.recordType-meta.xml': RECORD_TYPE('Express'),
  'objects/Shipment__c/listViews/All.listView-meta.xml': PART('ListView', 'All', '    <filterScope>Everything</filterScope>\n    <label>All</label>') };
const OBJECT_FILE = 'objects/Shipment__c/Shipment__c.object-meta.xml';
const stateOf = (ws, ref) => SN.freshness(ws.root, ws.cfg, 'dev', [ref]).items[0].state;
const mirrorFile = (ws, rel) => { const f = path.join(ws.root, SN.currentSnapshot(ws.root, 'dev').mirror, rel); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; };
const touchObject = (ws, n) => orgFile(ws, OBJECT_FILE, WITH_PARTS[OBJECT_FILE].replace('<sharingModel>', `<description>edit ${n}</description>\n    <sharingModel>`));

test('inventory: a part of an object that the org lists and does not hand out is unknown; only its own list can say it is gone', () => {
  const ws = liveOrg({ files: WITH_PARTS, types: ['ApexClass', 'CustomObject'] });
  try {
    refresh(ws);
    assert.deepEqual([stateOf(ws, 'RecordType:Shipment__c.Express'), stateOf(ws, 'ListView:Shipment__c.All')], ['present', 'present']);
    assert.ok(calls(ws).some((c) => /org list metadata --metadata-type RecordType/.test(c)), 'the parts of an object have a list of their own');
    // the object is read again, and this time it comes without its record type
    touchObject(ws, 1);
    fakeState(ws, { withheld: { 't-dev': ['RecordType:Shipment__c.Express'] } });
    const one = refresh(ws);
    assert.deepEqual(one.changes.deleted, []);
    assert.deepEqual(one.changes.unknown.map((x) => [x.ref, x.semantic, x.reason]), [['RecordType:Shipment__c.Express', S.UNKNOWN, 'the org lists it and did not hand it out']]);
    assert.deepEqual([stateOf(ws, 'RecordType:Shipment__c.Express'), stateOf(ws, 'ListView:Shipment__c.All')], ['unknown', 'present']);
    assert.equal(mirrorFile(ws, 'objects/Shipment__c/recordTypes/Express.recordType-meta.xml'), null, 'the older file does not stand in');
    assert.deepEqual([rows(ws).RecordType.status, rows(ws).RecordType.unknown, SN.inventory(ws.root, 'dev').complete], ['partial', 1, false]);
    // nothing of the object is handed out: every part is unknown, like the object
    touchObject(ws, 2);
    fakeState(ws, { withheld: { 't-dev': ['CustomObject:Shipment__c', 'RecordType:Shipment__c.Express', 'ListView:Shipment__c.All', ...Object.keys(WITH_PARTS).filter((f) => f.startsWith('objects/Shipment__c/fields/')).map((f) => `CustomField:Shipment__c.${path.basename(f, '.field-meta.xml')}`), ...Object.keys(WITH_PARTS).filter((f) => f.startsWith('objects/Shipment__c/validationRules/')).map((f) => `ValidationRule:Shipment__c.${path.basename(f, '.validationRule-meta.xml')}`)] } });
    const none = refresh(ws);
    assert.deepEqual(none.changes.deleted, []);
    assert.deepEqual([stateOf(ws, 'CustomObject:Shipment__c'), stateOf(ws, 'ListView:Shipment__c.All'), stateOf(ws, 'CustomField:Shipment__c.Status__c')], ['unknown', 'unknown', 'unknown']);
    // the record type is deleted in the org: the list of record types no longer holds it, and that is a deletion
    fakeState(ws, { withheld: { 't-dev': [] } });
    fs.rmSync(path.join(ws.orgDirs['t-dev'], 'objects/Shipment__c/recordTypes/Express.recordType-meta.xml'));
    const gone = refresh(ws);
    assert.deepEqual(gone.changes.deleted, [{ ref: 'RecordType:Shipment__c.Express', semantic: S.TOMBSTONE }]);
    assert.deepEqual([stateOf(ws, 'RecordType:Shipment__c.Express'), stateOf(ws, 'ListView:Shipment__c.All'), stateOf(ws, 'CustomObject:Shipment__c')], ['deleted', 'present', 'present']);
  } finally { cleanup(ws); }
});

test('inventory: what the configuration no longer asks for is not a deletion, and its older files do not stand in', () => {
  const ws = liveOrg({ files: WITH_PARTS, types: ['ApexClass', 'CustomObject'], standard: ['Account'] });
  const { root, cfg } = ws;
  try {
    refresh(ws);
    assert.deepEqual([stateOf(ws, 'CustomField:Account.Freight_Tier__c'), stateOf(ws, 'ApexClass:RateEngine')], ['present', 'present']);
    // the workspace stops asking for Account and for Apex. Afterwards a class changes in the org.
    const narrow = { ...cfg, pipeline: { ...cfg.pipeline, brain: { ...cfg.pipeline.brain, types: ['CustomObject'], standard_objects: [] } } };
    orgFile(ws, 'classes/RateEngine.cls', `${WITH_PARTS['classes/RateEngine.cls']}\n// changed in the org`);
    const r = SN.refreshSnapshot(root, narrow, 'dev');
    assert.equal(r.status, 'published');
    assert.deepEqual([r.mode.mode, r.mode.reason], ['full', 'what the snapshot covers changed (brain.types, brain.standard_objects or brain.exclude_folders)']);
    assert.deepEqual(r.changes.deleted, []);
    assert.ok(['ApexClass:RateEngine', 'ApexClass:ShipmentRules', 'CustomField:Account.Freight_Tier__c'].every((ref) => r.changes.out_of_scope.includes(ref)));
    const now2 = SN.freshness(root, narrow, 'dev', ['ApexClass:RateEngine', 'CustomField:Account.Freight_Tier__c', 'CustomObject:Shipment__c']).items.map((i) => i.state);
    assert.deepEqual(now2, ['not in the snapshot', 'not in the snapshot', 'present']);
    assert.equal(mirrorFile(ws, 'classes/RateEngine.cls'), null, 'no file of the snapshot before is carried into a scope that does not ask for it');
    assert.equal(rows(ws).ApexClass, undefined);
    assert.deepEqual(SN.timeline(root, 'dev', 'ApexClass:RateEngine').structural.map((t) => t.kind).slice(-1), ['out_of_scope']);
  } finally { cleanup(ws); }
});

test('mirror: without the list of fields every object is read again; a named member that does not come is a gap, not an older file', () => {
  const ws = liveOrg({ files: WITH_PARTS, types: ['ApexClass', 'CustomObject', 'ApexClass:RateEngine'] });
  try {
    // the org's list of classes does not hold this class (as with some standard components); asking for it by name works
    fakeState(ws, { unlisted: { 't-dev': ['ApexClass:RateEngine'] } });
    refresh(ws);
    assert.equal(stateOf(ws, 'ApexClass:RateEngine'), 'present');
    // a field changes in the org, the object itself does not, and the org refuses the list of fields
    const f = 'objects/Shipment__c/fields/Status__c.field-meta.xml';
    orgFile(ws, f, WITH_PARTS[f].replace('</CustomField>', '    <description>changed in the org</description>\n</CustomField>'));
    fakeState(ws, { list_faults: [{ type: 'CustomField', name: 'INSUFFICIENT_ACCESS', message: 'insufficient access rights on cross-reference id' }] });
    const blind = refresh(ws);
    assert.equal(blind.mode.mode, 'incremental');
    assert.equal(rows(ws).CustomField.status, 'denied');
    assert.deepEqual(blind.changes.changed, ['CustomField:Shipment__c.Status__c'], 'nobody could say which object changed, so every object was read again');
    assert.match(mirrorFile(ws, f), /changed in the org/);
    // the list is back. The class that is asked for by name changes, and this time the org does not hand it out.
    orgFile(ws, 'classes/RateEngine.cls', `${WITH_PARTS['classes/RateEngine.cls']}\n// changed in the org`);
    fakeState(ws, { list_faults: [], retrieve_faults: [{ type: 'ApexClass:RateEngine', message: 'UNKNOWN_EXCEPTION: An unexpected error occurred' }] });
    const r = refresh(ws);
    assert.deepEqual(r.changes.unknown.map((x) => x.ref), ['ApexClass:RateEngine']);
    assert.match(r.changes.unknown[0].reason, /Retrieve of ApexClass:RateEngine failed: .*UNKNOWN_EXCEPTION/);
    assert.equal(stateOf(ws, 'ApexClass:RateEngine'), 'unknown');
    assert.equal(mirrorFile(ws, 'classes/RateEngine.cls'), null);
    const inv = rows(ws).ApexClass;
    assert.deepEqual([inv.status, inv.unknown, inv.gaps.map((g) => [g.member, g.kind])], ['partial', 1, [['ApexClass:RateEngine', 'failed']]]);
    assert.equal(SN.inventory(ws.root, 'dev').complete, false);
    assert.ok(head(ws, 'ApexClass:RateEngine').flags.includes('restricted'), 'the map says that the class was not handed out');
  } finally { cleanup(ws); }
});

test('publish: a build handed in twice leaves the current snapshot alone; a build that is not published checked nothing', () => {
  const ws = liveOrg();
  const { root, cfg } = ws;
  try {
    at('2026-02-01T10:00:00.000Z', () => refresh(ws));
    orgFile(ws, 'classes/RateEngine.cls', `${SMALL['classes/RateEngine.cls']}\n// changed in the org`);
    const staged = at('2026-02-01T11:00:00.000Z', () => SN.stageSnapshot(root, cfg, 'dev', {}));
    assert.equal(SN.publishSnapshot(root, cfg, 'dev', staged, {}).status, 'published');
    const again = SN.publishSnapshot(root, cfg, 'dev', staged, {});
    assert.deepEqual([again.status, again.reason], ['discarded', 'This build was already published.']);
    const now2 = SN.currentSnapshot(root, 'dev');
    assert.deepEqual([now2.id, now2.status], [staged.snapshot.id, 'published']);
    assert.ok(fs.existsSync(path.join(root, now2.mirror)) && fs.existsSync(path.join(root, now2.graph_file)), 'its files are still there');
    assert.match(mirrorFile(ws, 'classes/RateEngine.cls'), /changed in the org/);
    // a refresh whose build is broken publishes nothing: it does not count as a look at the org
    orgFile(ws, 'classes/RateEngine.cls', `${SMALL['classes/RateEngine.cls']}\n// changed again`);
    process.env.ORGTOMO_FAULT = 'snapshot:broken-build';
    let bad;
    try { bad = at('2026-02-01T12:00:00.000Z', () => SN.refreshSnapshot(root, cfg, 'dev')); } finally { delete process.env.ORGTOMO_FAULT; }
    assert.equal(bad.status, 'failed');
    const f = SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']);
    assert.deepEqual([f.lastScan.ok, f.lastScan.code], [false, 'NOT_PUBLISHED']);
    assert.deepEqual([f.verifiedAt, f.liveCheckedAt, f.items[0].liveCheckedAt], ['2026-02-01T11:00:00.000Z', '2026-02-01T11:00:00.000Z', '2026-02-01T11:00:00.000Z'], 'no time moved forward');
    assert.equal(SN.currentSnapshot(root, 'dev').id, staged.snapshot.id);
  } finally { cleanup(ws); }
});

test('changes: a mark is cleared only by a read that answers it', () => {
  const ws = liveOrg({ files: WITH_PARTS, types: ['ApexClass', 'CustomObject'] });
  const { root, cfg } = ws;
  const open = () => SN.dirtyNow(root, 'dev').filter((d) => d.depth === 0).map((d) => d.ref);
  try {
    refresh(ws);
    // a part of an object is reported as changed: its object is read again, and then the mark goes
    orgFile(ws, 'objects/Shipment__c/recordTypes/Express.recordType-meta.xml', RECORD_TYPE('Express freight'));
    SN.recordChange(root, cfg, 'dev', { kind: 'human_confirmed', refs: ['RecordType:Shipment__c.Express'] });
    const one = refresh(ws);
    assert.equal(one.snapshot.counts.refetched, 1);
    assert.match(mirrorFile(ws, 'objects/Shipment__c/recordTypes/Express.recordType-meta.xml'), /Express freight/);
    assert.deepEqual(open(), []);
    // a new field is reported, and the retrieve of objects fails: the field was not read, so its mark stays
    orgFile(ws, 'objects/Shipment__c/fields/Brand_New__c.field-meta.xml', Object.values(field('Shipment__c', 'Brand_New__c', '    <type>Text</type>\n    <length>10</length>'))[0]);
    SN.recordChange(root, cfg, 'dev', { kind: 'human_confirmed', refs: ['CustomField:Shipment__c.Brand_New__c'] });
    fakeState(ws, { retrieve_faults: [{ type: 'CustomObject' }] });
    refresh(ws);
    assert.deepEqual([open(), stateOf(ws, 'CustomField:Shipment__c.Brand_New__c')], [['CustomField:Shipment__c.Brand_New__c'], 'unknown']);
    assert.equal(SN.listChanges(root, 'dev', { limit: 1 })[0].status, 'new', 'the event is not answered yet');
    fakeState(ws, { retrieve_faults: [] });
    refresh(ws);
    assert.deepEqual([open(), stateOf(ws, 'CustomField:Shipment__c.Brand_New__c')], [[], 'present']);
    assert.equal(SN.listChanges(root, 'dev', { limit: 1 })[0].status, 'applied');
    // a deployment that was accepted and still runs stays pending, however often the org is read
    const JOB = '0Af000000000009AAA';
    fakeState(ws, { deploy_jobs: { [JOB]: { status: 'InProgress', deployed: 0, total: 1 } } });
    assert.equal(SN.deployJob(root, cfg, 'dev', JOB, { refs: ['ApexClass:RateEngine'] }).state, 'pending');
    refresh(ws);
    const waiting = SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']).items[0];
    assert.equal(waiting.semantic, S.PENDING);
    assert.match(waiting.dirty.reason, /was accepted; its result is not known yet/);
    fakeState(ws, { deploy_jobs: { [JOB]: { status: 'Succeeded', deployed: 1, total: 1 } } });
    assert.equal(SN.deployJob(root, cfg, 'dev', JOB, { refs: ['ApexClass:RateEngine'] }).state, 'ended');
    assert.equal(SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']).items[0].semantic, S.STALE, 'ended, and not read again yet');
    refresh(ws);
    assert.deepEqual([SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']).items[0].semantic, open()], [undefined, []]);
    // something no snapshot reads keeps its mark through a refresh; a person closes it, by name
    SN.recordChange(root, cfg, 'dev', { kind: 'access_changed', refs: ['Persona:approver'], payload: { note: 'the approving user was deactivated' } });
    SN.recordChange(root, cfg, 'dev', { kind: 'admin_hint', refs: ['ApexClass:RateEngine'] });
    refresh(ws);
    assert.deepEqual(open(), ['Persona:approver'], 'the class was read again; the persona is not something a snapshot reads');
    assert.throws(() => SN.settleChange(root, cfg, 'dev', { refs: ['Persona:approver'] }), (e) => e.code === 'NEEDS_HUMAN');
    SN.recordChange(root, cfg, 'dev', { kind: 'admin_hint', refs: ['ApexClass:RateEngine'] });
    const said = SN.settleChange(root, cfg, 'dev', { refs: ['Persona:approver', 'ApexClass:RateEngine'], by: 'a person at a terminal', note: 'the persona names another user now' });
    assert.deepEqual(said.settled, ['Persona:approver']);
    assert.match(said.kept[0].reason, /The org was not read again since this was reported\. Read it first: orgtomo snapshot refresh dev/);
    assert.deepEqual(open(), ['ApexClass:RateEngine']);
  } finally { cleanup(ws); }
});

test('changes: what no list holds is asked for by name; a mark is matched whatever its letter case; a person has a way out', () => {
  const ws = liveOrg({ files: WITH_PARTS, types: ['ApexClass', 'CustomObject', 'PathAssistant'] });
  const { root, cfg } = ws;
  const open = () => SN.dirtyNow(root, 'dev').filter((d) => d.depth === 0).map((d) => d.ref);
  const mark = (kind, refs) => SN.recordChange(root, cfg, 'dev', { kind, refs });
  const RULES = 'classes/ShipmentRules.cls';
  const ENGINE = 'classes/RateEngine.cls';
  try {
    // the org does not offer one of the types; its list of classes does not hold one class; another class has a date that never moves
    fakeState(ws, { unsupported_types: { 't-dev': ['PathAssistant'] }, unlisted: { 't-dev': ['ApexClass:ShipmentRules'] }, modified: { 't-dev': { 'ApexClass:RateEngine': '2026-01-02T00:00:00.000Z' } } });
    refresh(ws);
    assert.deepEqual([stateOf(ws, 'ApexClass:ShipmentRules'), rows(ws).PathAssistant.status], ['present', 'not_supported']);
    // "something changed" is answered by a refresh that read everything the org offers
    mark('org_refresh');
    refresh(ws);
    assert.deepEqual(open(), []);
    // the class no list holds changes in the org: it is asked for by name on every refresh, so the change is seen
    orgFile(ws, RULES, `${WITH_PARTS[RULES]}\n// changed in the org`);
    assert.deepEqual(refresh(ws).changes.changed, ['ApexClass:ShipmentRules']);
    assert.match(mirrorFile(ws, RULES), /changed in the org/);
    // it is deleted in the org: no list can say so. It is unknown, and its older file does not stand in.
    fs.rmSync(path.join(ws.orgDirs['t-dev'], RULES));
    fs.rmSync(path.join(ws.orgDirs['t-dev'], `${RULES}-meta.xml`));
    const gone = refresh(ws);
    assert.deepEqual([gone.changes.deleted, gone.changes.unknown.map((x) => x.ref)], [[], ['ApexClass:ShipmentRules']]);
    assert.match(gone.changes.unknown[0].reason, /The org's list of ApexClass never held this component/);
    assert.deepEqual([stateOf(ws, 'ApexClass:ShipmentRules'), mirrorFile(ws, RULES)], ['unknown', null]);
    // a mark written in another letter case means the same class: it is read again although its date in the list did not move
    orgFile(ws, ENGINE, `${WITH_PARTS[ENGINE]}\n// changed in the org`);
    mark('human_confirmed', ['apexclass:rateengine']);
    assert.equal(SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']).items[0].semantic, S.STALE);
    refresh(ws);
    assert.match(mirrorFile(ws, ENGINE), /changed in the org/);
    assert.deepEqual(open(), []);
    // the class is deleted (a tombstone), then reported again while the list of classes is refused: nothing says the org does not have it
    fs.rmSync(path.join(ws.orgDirs['t-dev'], ENGINE));
    fs.rmSync(path.join(ws.orgDirs['t-dev'], `${ENGINE}-meta.xml`));
    assert.deepEqual(refresh(ws).changes.deleted.map((d) => d.ref), ['ApexClass:RateEngine']);
    mark('human_confirmed', ['ApexClass:RateEngine']);
    assert.match(SN.settleChange(root, cfg, 'dev', { refs: ['ApexClass:RateEngine'], by: 'a person' }).kept[0].reason, /The org was not read again since this was reported/);
    fakeState(ws, { list_faults: [{ type: 'ApexClass', name: 'INSUFFICIENT_ACCESS', message: 'insufficient access rights on cross-reference id' }] });
    refresh(ws);
    assert.deepEqual([open(), stateOf(ws, 'ApexClass:RateEngine'), rows(ws).ApexClass.status], [['ApexClass:RateEngine'], 'deleted', 'denied']);
    // the org was asked again and did not hand it out: now a person may close the mark
    assert.deepEqual(SN.settleChange(root, cfg, 'dev', { refs: ['ApexClass:RateEngine'], by: 'a person', note: 'deleted on purpose' }), { settled: ['ApexClass:RateEngine'], kept: [] });
    // the whole org is reported as changed while one list stays refused: the mark stays, and a person can close it after the refresh
    mark('org_refresh');
    assert.match(SN.settleChange(root, cfg, 'dev', { refs: ['*'], by: 'a person' }).kept[0].reason, /not read again since/);
    refresh(ws);
    assert.deepEqual(open(), ['*']);
    assert.deepEqual(SN.settleChange(root, cfg, 'dev', { refs: ['*'], by: 'a person' }).settled, ['*']);
    assert.deepEqual(open(), []);
    assert.deepEqual(SN.timeline(root, 'dev', 'ApexClass:RateEngine').structural.map((t) => t.kind).slice(-1), ['checked_by_a_person']);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ one situation per test: access, rename, delete

test('access: when the user an approval rests on is revoked, the answer is a hold', () => {
  const files = { ...pickFiles('objects/Shipment__c/', 'permissionsets/Freight_Agent.') };
  const ws = liveOrg({ files, types: ['CustomObject', 'PermissionSet'] });
  const { root, cfg } = ws;
  try {
    refresh(ws);
    const approver = { name: 'approver', permission_sets: ['Freight_Agent'] };
    const q = { field: 'Shipment__c.Cost__c', action: 'edit', persona: approver, snapshot: 'head' };
    assert.equal(fieldAccess(root, cfg, 'dev', q).semantic, S.ALLOW);
    // the user is deactivated in the org; somebody tells the engine
    SN.recordChange(root, cfg, 'dev', { kind: 'access_changed', refs: ['Persona:approver'], payload: { note: 'the approving user was deactivated' } });
    const held = fieldAccess(root, cfg, 'dev', q);
    assert.equal(held.semantic, S.HOLD);
    assert.match(held.reasons.join(' '), /the grants changed: the approving user was deactivated/);
    assert.equal(fieldAccess(root, cfg, 'dev', { ...q, persona: { name: 'someone else', permission_sets: ['Freight_Agent'] } }).semantic, S.ALLOW, 'the hold is about one persona');
    // a change of the permission set itself holds everybody who has it
    SN.recordChange(root, cfg, 'dev', { kind: 'admin_hint', refs: ['PermissionSet:Freight_Agent'] });
    assert.equal(fieldAccess(root, cfg, 'dev', { ...q, persona: { name: 'someone else', permission_sets: ['Freight_Agent'] } }).semantic, S.HOLD);
  } finally { cleanup(ws); }
});

test('change: a field that was renamed is read again under both names', () => {
  const ws = liveOrg();
  const { root, cfg } = ws;
  try {
    fakeState(ws, { component_ids: { 't-dev': { 'CustomField:Shipment__c.Carrier_Note__c': '00N000000000055AAA', 'CustomField:Shipment__c.Carrier_Remark__c': '00N000000000055AAA' } } });
    refresh(ws);
    // the admin renames the field: the same org id, another API name
    const dir = path.join(ws.orgDirs['t-dev'], 'objects/Shipment__c/fields');
    fs.writeFileSync(path.join(dir, 'Carrier_Remark__c.field-meta.xml'), fs.readFileSync(path.join(dir, 'Carrier_Note__c.field-meta.xml'), 'utf8').replace(/Carrier_Note__c/g, 'Carrier_Remark__c'));
    fs.rmSync(path.join(dir, 'Carrier_Note__c.field-meta.xml'));
    const r = refresh(ws);
    assert.deepEqual(r.changes.renamed, [{ from: 'CustomField:Shipment__c.Carrier_Note__c', to: 'CustomField:Shipment__c.Carrier_Remark__c', semantic: S.REINDEX_BOTH }]);
    assert.deepEqual(r.changes.deleted, [], 'a rename is not a deletion');
    assert.ok(r.changes.added.includes('CustomField:Shipment__c.Carrier_Remark__c'));
    // both names are in the timeline, each pointing at the other
    assert.deepEqual(SN.timeline(root, 'dev', 'CustomField:Shipment__c.Carrier_Note__c').structural.filter((e) => e.kind === 'renamed').map((e) => e.detail.to), ['CustomField:Shipment__c.Carrier_Remark__c']);
    assert.deepEqual(SN.timeline(root, 'dev', 'CustomField:Shipment__c.Carrier_Remark__c').structural.filter((e) => e.kind === 'renamed').map((e) => e.detail.from), ['CustomField:Shipment__c.Carrier_Note__c']);
    // the new name is in the map with its links; the flow that still names the old one points at a field that is not there
    assert.equal(head(ws, 'CustomField:Shipment__c.Carrier_Remark__c').in_source, true);
    const old = head(ws, 'CustomField:Shipment__c.Carrier_Note__c');
    assert.deepEqual(old.flags, ['not_retrieved']);
    assert.equal(old.in.writes, 1, 'the flow that sets it was read again and still names the old field');
    assert.equal(SN.freshness(root, cfg, 'dev', ['CustomField:Shipment__c.Carrier_Note__c']).items[0].semantic, S.TOMBSTONE);
  } finally { cleanup(ws); }
});

test('change: a component the user can no longer see is restricted, not deleted', () => {
  const ws = liveOrg();
  try {
    refresh(ws);
    // the org still lists the class and does not hand it out any more
    fs.writeFileSync(path.join(ws.orgDirs['t-dev'], 'classes/RateEngine.cls'), `${FREIGHT['classes/RateEngine.cls']}// changed\n`);
    fakeState(ws, { retrieve_faults: [{ type: 'ApexClass', name: 'INSUFFICIENT_ACCESS', message: 'INSUFFICIENT_ACCESS: no access to this component' }] });
    const r = refresh(ws);
    assert.deepEqual(r.changes.restricted, [{ ref: 'ApexClass:RateEngine', semantic: S.RESTRICTED_NOT_DELETED, reason: 'Retrieve of ApexClass:RateEngine failed: INSUFFICIENT_ACCESS: no access to this component' }]);
    assert.deepEqual(r.changes.deleted, []);
    assert.ok(head(ws, 'ApexClass:RateEngine').flags.includes('restricted'));
    assert.equal(SN.freshness(ws.root, ws.cfg, 'dev', ['ApexClass:RateEngine']).items[0].semantic, S.RESTRICTED_NOT_DELETED);
    assert.equal(head(ws, 'ApexClass:ShipmentRules').in_source, true, 'the classes that did not change were not asked for again and are still there');
  } finally { cleanup(ws); }
});

test('change: a component that a complete listing no longer holds becomes a tombstone', () => {
  const ws = liveOrg();
  const { root, cfg } = ws;
  try {
    const first = refresh(ws).snapshot;
    fs.rmSync(path.join(ws.orgDirs['t-dev'], 'classes/RateEngine.cls'));
    fs.rmSync(path.join(ws.orgDirs['t-dev'], 'classes/RateEngine.cls-meta.xml'));
    const r = refresh(ws);
    assert.deepEqual(r.changes.deleted, [{ ref: 'ApexClass:RateEngine', semantic: S.TOMBSTONE }]);
    assert.equal(rows(ws).ApexClass.status, 'complete');
    const f = SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']).items[0];
    assert.deepEqual([f.state, f.semantic], ['deleted', S.TOMBSTONE]);
    assert.throws(() => head(ws, 'ApexClass:RateEngine'), (e) => e.code === 'NOT_IN_GRAPH', 'it is no longer part of the map of the org');
    assert.ok(!fs.existsSync(path.join(root, r.snapshot.mirror, 'classes/RateEngine.cls')));
    assert.deepEqual(SN.timeline(root, 'dev', 'ApexClass:RateEngine').structural.map((e) => e.kind), ['added', 'deleted']);
    // the tombstone says which snapshot saw it last, and it stays a tombstone
    assert.equal(G.card(root, 'dev', 'ApexClass:RateEngine', { snapshot: first.id }).in_source, true);
    assert.deepEqual(refresh(ws).changes.deleted, [], 'it is not deleted a second time');
    assert.equal(SN.freshness(root, cfg, 'dev', ['ApexClass:RateEngine']).items[0].semantic, S.TOMBSTONE);
  } finally { cleanup(ws); }
});

test('change: a new field makes a reference that pointed at nothing point at something', () => {
  const files = { ...SMALL, ...apex('TagReader', 'public class TagReader {\n    public static String tagOf(Shipment__c s) { return s.Route_Tag__c; }\n}') };
  const ws = liveOrg({ files });
  try {
    refresh(ws);
    const before = G.links(ws.root, 'dev', 'ApexClass:TagReader', { dir: 'out', kind: 'reads', snapshot: 'head' }).items[0];
    assert.deepEqual([before.dst, before.confidence], ['CustomField:Shipment__c.Route_Tag__c', 'inferred'], 'the field is named and is not in the org: the link is not proven');
    orgFile(ws, 'objects/Shipment__c/fields/Route_Tag__c.field-meta.xml', Object.values(field('Shipment__c', 'Route_Tag__c', '    <type>Text</type>\n    <length>20</length>'))[0]);
    const r = refresh(ws);
    assert.deepEqual(r.changes.relinked, [{ ref: 'CustomField:Shipment__c.Route_Tag__c', semantic: S.RELINK, by: [{ ref: 'ApexClass:TagReader', kind: 'reads', confidence: 'proven' }] }]);
    assert.ok(SN.timeline(ws.root, 'dev', 'CustomField:Shipment__c.Route_Tag__c').structural.some((e) => e.kind === 'relinked'));
    assert.equal(head(ws, 'CustomField:Shipment__c.Route_Tag__c').in_source, true);
    // the class itself did not change and was not fetched again; the map is built from the whole mirror, so its link is proven now
    assert.deepEqual(r.changes.changed, []);
    assert.equal(G.links(ws.root, 'dev', 'ApexClass:TagReader', { dir: 'out', kind: 'reads', snapshot: 'head' }).items[0].confidence, 'proven');
  } finally { cleanup(ws); }
});

test('change: when the namespace of a package is replaced, everything is listed and read again', () => {
  const files = { ...SMALL, ...apex('shipx__RateHelper', '(hidden)') };
  const ws = liveOrg({ files });
  try {
    const first = refresh(ws);
    assert.deepEqual(first.snapshot.namespaces, ['shipx']);
    assert.equal(refresh(ws).mode.mode, 'incremental', 'nothing changed: only what differs is read again');
    // the package comes back under another namespace: its class and its field
    const od = ws.orgDirs['t-dev'];
    fs.renameSync(path.join(od, 'classes/shipx__RateHelper.cls'), path.join(od, 'classes/cargo__RateHelper.cls'));
    fs.renameSync(path.join(od, 'classes/shipx__RateHelper.cls-meta.xml'), path.join(od, 'classes/cargo__RateHelper.cls-meta.xml'));
    fs.writeFileSync(path.join(od, 'objects/Shipment__c/fields/cargo__Status__c.field-meta.xml'), fs.readFileSync(path.join(od, 'objects/Shipment__c/fields/shipx__Status__c.field-meta.xml'), 'utf8').replace(/shipx__/g, 'cargo__'));
    fs.rmSync(path.join(od, 'objects/Shipment__c/fields/shipx__Status__c.field-meta.xml'));
    const r = refresh(ws);
    assert.deepEqual([r.mode.mode, r.mode.semantic], ['full', S.REINVENTORY]);
    assert.match(r.mode.reason, /the namespaces of the org changed from \[shipx\] to \[cargo\]/);
    assert.equal(r.snapshot.mode, 'full');
    assert.equal(r.snapshot.counts.refetched, 3, 'every type was asked for as a whole');
    assert.deepEqual(r.snapshot.namespaces, ['cargo']);
    assert.ok(head(ws, 'ApexClass:cargo__RateHelper').flags.includes('restricted'));
    assert.deepEqual(r.changes.deleted.map((d) => d.ref).sort(), ['ApexClass:shipx__RateHelper', 'CustomField:Shipment__c.shipx__Status__c']);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ reachable from the command line

test('CLI: snapshot status, refresh, inventory, inbox, freshness, timeline and versions', () => {
  const ws = liveOrg({ flows: flowsOf(SMALL, { [FLOW]: { versions: [version(21, 'Active')], active: 21 } }) });
  const { root } = ws;
  const cli = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ORGTOMO_ACTOR: 'cartographer' } }); return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr }; };
  try {
    assert.equal(cli('snapshot', 'status', 'dev').out.snapshot, null);
    const r = cli('snapshot', 'refresh', 'dev');
    assert.equal(r.status, 0, r.err);
    assert.equal(r.out.status, 'published');
    const st = cli('snapshot', 'status', 'dev').out;
    assert.deepEqual([st.seq, st.complete, st.dirty, st.counts.components > 10], [1, true, 0, true]);
    assert.equal(cli('snapshot', 'inventory', 'dev').out.types.find((t) => t.type === 'Flow').retrieved, 2);
    assert.equal(cli('snapshot', 'list', 'dev').out[0].status, 'published');
    assert.equal(cli('brain', 'versions', 'dev', FLOW).out.semantic, 'ACTIVE_21');
    assert.deepEqual(cli('brain', 'versions', 'dev').out.no_active_version, ['Shipment_Draft_Idea']);
    const ev = cli('snapshot', 'change', 'dev', '--kind', 'admin_hint', '--ref', `Flow:${FLOW}`, '--note', 'someone saw it in setup');
    assert.equal(ev.out.status, 'new');
    assert.equal(cli('snapshot', 'inbox', 'dev').out.dirty.filter((d) => d.depth === 0).length, 1);
    const fr = cli('brain', 'freshness', 'dev', `Flow:${FLOW}`).out;
    assert.deepEqual([fr.items[0].semantic, fr.items[0].activeVersion, fr.observedWindow.from <= fr.observedWindow.to], [S.STALE, 21, true]);
    assert.equal(cli('brain', 'card', 'dev', `Flow:${FLOW}`).out.freshness.stale, true, 'the card command of 0.3 answers from the snapshot when there is no local map, and says it is stale');
    assert.ok(cli('brain', 'timeline', 'dev', `Flow:${FLOW}`).out.structural.some((e) => e.kind === 'admin_hint'));
    assert.equal(cli('snapshot', 'poll', 'dev').out.ok, true);
    // "a person confirmed it" is not something an agent can say
    const agent = cli('snapshot', 'change', 'dev', '--kind', 'human_confirmed', '--ref', `Flow:${FLOW}`);
    assert.equal(agent.status, 2);
    assert.equal(JSON.parse(agent.err).code, 'HUMAN_ONLY');
    // production is not connected: a refresh there is a hold and contacts nothing
    const prod = cli('snapshot', 'refresh', 'prod');
    assert.deepEqual([prod.out.status, prod.out.code], ['hold', 'PRODUCTION_DISCONNECTED']);
  } finally { cleanup(ws); }
});
