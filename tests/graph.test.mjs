// The org graph: typed links with proof, the save-order steps, the questions
// agents ask, the self-checks, the second witness, the pictures and the CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, copyDir, fakeState, HERE } from './helpers.mjs';
import * as B from '../engine/lib/brain.js';
import * as G from '../engine/lib/graph/query.js';
import { verifyGraph } from '../engine/lib/graph/verify.js';
import { collectWitness } from '../engine/lib/graph/witness.js';
import { neighborhoodSvg, lanesSvg, impactSvg } from '../engine/lib/graph/svg.js';
import { lexApex, analyzeApex } from '../engine/lib/graph/apex.js';
import { formulaPaths } from '../engine/lib/graph/resolve.js';
import { parseXml, findAll } from '../engine/lib/xml.js';

const FIXTURE = path.join(HERE, 'fixtures', 'org-graph');
const SRC = 'source/dev/force-app/main/default';

function workspace() {
  const ws = makeWorkspace();
  copyDir(FIXTURE, path.join(ws.root, SRC));
  return ws;
}
const lineOf = (root, file, text) => fs.readFileSync(path.join(root, SRC, file), 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1;
const link = (root, ref, dir, kind, other) => G.links(root, 'dev', ref, { dir, kind, limit: 200 }).items.find((i) => (dir === 'out' ? i.dst : i.src) === other);

test('readers: XML lines, formula names, Apex tokens', () => {
  const x = parseXml('<?xml version="1.0"?>\n<Flow>\n  <start>\n    <object>Case</object>\n  </start>\n</Flow>\n');
  assert.equal(findAll(x, 'object')[0].line, 4);
  assert.deepEqual(formulaPaths('AND(Amount__c < 0, NOT(ISPICKVAL(Account__r.Tier__c, "Gold__c")), $Setup.Limits__c.Max__c > 1)').map((p) => (p.global ? `${p.global}.${p.parts.join('.')}` : p.parts.join('.'))), ['Amount__c', 'Account__r.Tier__c', '$Setup.Limits__c.Max__c']);
  // a comment inside a query holds a quote and brackets; lines after it must not shift
  const toks = lexApex("class A {\n  void f() {\n    List<Case> c = [SELECT Id, // don't [x]\n      Subject FROM Case];\n    update c;\n  }\n}");
  assert.equal(toks.find((t) => t.t === 'soql').line, 3);
  assert.equal(toks.find((t) => t.v === 'update').line, 5);
  const ctx = { self: 'A', object: (n) => (/^case$/i.test(n) ? 'Case' : null), field: (o, n) => (/__c$/i.test(n) ? null : { name: n, known: false }), target: () => null, cls: () => null, fieldOwners: () => [] };
  const r = analyzeApex("public class A {\n  void f(Case c) {\n    // c.Priority = 'x';\n    String s = 'c.Status = 1';\n    if (c.Priority == 'High') { c.Status = 'Escalated'; }\n    Object o = c.get(fieldName);\n  }\n}", ctx);
  assert.deepEqual(r.edges.filter((e) => e.kind !== 'refers').map((e) => `${e.line} ${e.kind} ${e.dst}`), ['5 reads CustomField:Case.Priority', '5 writes CustomField:Case.Status']);
  assert.deepEqual(r.unknowns.map((u) => u.kind), ['dynamic_field']);
});

test('build: typed links with file and line, confidence, unknowns, coverage', () => {
  const ws = workspace();
  const { root, cfg } = ws;
  try {
    const r = B.buildBrain(root, cfg, 'dev');
    assert.ok(r.graph.nodes > 40 && r.graph.edges > 80, JSON.stringify(r.graph));
    assert.equal(r.graph.by_confidence.confirmed, 0, 'nothing is confirmed without a second witness');
    assert.ok(fs.existsSync(path.join(root, '.orgtomo/graph/dev.db')));
    assert.ok(G.graphExists(root, 'dev') && !G.graphExists(root, 'uat'));

    // Apex: write, read through a relationship, query, save, queue, call
    const w = link(root, 'ApexClass:InvoiceService', 'out', 'writes', 'CustomField:Invoice__c.Amount__c');
    assert.equal(w.confidence, 'proven');
    assert.equal(w.proofs[0].line, lineOf(root, 'classes/InvoiceService.cls', 'inv.Amount__c = inv.Amount__c'));
    assert.match(w.proofs[0].file, /classes\/InvoiceService\.cls$/);
    assert.ok(link(root, 'ApexClass:InvoiceService', 'out', 'reads', 'CustomField:Account.Tier__c'), 'follows Account__r to the Account field');
    assert.ok(link(root, 'ApexClass:InvoiceService', 'out', 'reads', 'CustomField:Invoice__c.Account__c'), 'the lookup it walked through');
    assert.ok(link(root, 'ApexClass:InvoiceService', 'out', 'queries', 'CustomObject:Invoice__c'));
    const dml = link(root, 'ApexClass:InvoiceService', 'out', 'dml', 'CustomObject:Invoice__c');
    assert.equal(dml.proofs[0].line, lineOf(root, 'classes/InvoiceService.cls', 'update invoices;'), 'the comment inside the query did not shift later lines');
    assert.ok(link(root, 'ApexClass:InvoiceService', 'out', 'enqueues', 'ApexClass:InvoiceSyncJob'));
    assert.equal(link(root, 'ApexTrigger:InvoiceTrigger', 'out', 'calls', 'ApexClass:InvoiceService').detail, 'applyDiscount');
    assert.equal(link(root, 'ApexTrigger:InvoiceTrigger', 'out', 'runs_on', 'CustomObject:Invoice__c').detail, 'before insert, before update, after update');
    const std = link(root, 'ApexClass:InvoiceService', 'out', 'reads', 'CustomField:Account.Name');
    assert.ok(std, 'a standard field is linked even though Salesforce hands out no file for it');
    assert.deepEqual(G.card(root, 'dev', 'CustomField:Account.Name').flags.sort(), ['not_retrieved', 'standard']);

    // what the reader could not see is listed, not guessed
    const u = G.unknownsOf(root, 'dev', 'ApexClass:InvoiceService');
    assert.deepEqual(u.unknowns.map((x) => x.kind), ['dynamic_soql']);
    assert.equal(G.card(root, 'dev', 'ApexClass:InvoiceSyncJob').facts.hardcoded_ids, 1);

    // tests: by call (proven) and by "saves the object this runs on" (inferred)
    assert.equal(link(root, 'ApexClass:InvoiceServiceTest', 'out', 'tests', 'ApexClass:InvoiceService').confidence, 'proven');
    assert.equal(link(root, 'ApexClass:InvoiceServiceTest', 'out', 'tests', 'ApexTrigger:InvoiceTrigger').confidence, 'inferred');

    // flows
    assert.equal(link(root, 'Flow:Invoice_Before_Save_Defaults', 'out', 'writes', 'CustomField:Invoice__c.Status__c').confidence, 'proven');
    assert.equal(link(root, 'Flow:Invoice_Before_Save_Defaults', 'out', 'dml', 'CustomObject:Invoice__c'), undefined, 'a before-save assignment is not a second save');
    assert.ok(link(root, 'Flow:Invoice_After_Save_Notify', 'out', 'writes', 'CustomField:Account.Tier__c'));
    assert.ok(link(root, 'Flow:Invoice_After_Save_Notify', 'out', 'reads', 'CustomField:Invoice__c.Account__c'));
    assert.ok(link(root, 'Flow:Invoice_After_Save_Notify', 'out', 'reads', 'CustomField:Invoice__c.Status__c'), 'the entry condition is a read');
    assert.match(link(root, 'Flow:Invoice_After_Save_Notify', 'out', 'dml', 'CustomObject:Account').detail, /^update in "Update_Account"/);
    assert.ok(link(root, 'Flow:Invoice_After_Save_Notify', 'out', 'calls', 'ApexClass:InvoiceService'));
    assert.ok(link(root, 'Flow:Invoice_After_Save_Notify', 'out', 'calls', 'Flow:Invoice_Sub'));
    const flowCard = G.card(root, 'dev', 'Flow:Invoice_After_Save_Notify');
    assert.equal(flowCard.facts.requires_change, true);
    assert.match(flowCard.facts.entry, /Status__c EqualTo Closed/);

    // configuration: formula, roll-up, validation, layout, page, list view, permission set, workflow, quick action, label, component
    assert.ok(link(root, 'CustomField:Invoice__c.Net__c', 'out', 'reads', 'CustomField:Account.Tier__c'));
    assert.equal(link(root, 'CustomField:Invoice__c.Account__c', 'out', 'lookup', 'CustomObject:Account').detail, 'Invoices');
    assert.ok(link(root, 'CustomField:Account.Total_Invoiced__c', 'out', 'reads', 'CustomField:Invoice__c.Amount__c'));
    assert.ok(link(root, 'ValidationRule:Invoice__c.Amount_Positive', 'out', 'reads', 'CustomField:Invoice__c.Status__c'));
    assert.ok(link(root, 'Layout:Invoice__c-Invoice Layout', 'out', 'shows', 'CustomField:Invoice__c.Net__c'));
    assert.ok(link(root, 'FlexiPage:Invoice_Record_Page', 'out', 'shows', 'CustomField:Invoice__c.Amount__c'));
    assert.ok(link(root, 'FlexiPage:Invoice_Record_Page', 'out', 'uses', 'LightningComponentBundle:invoiceSummary'));
    assert.ok(link(root, 'ListView:Invoice__c.Open_Invoices', 'out', 'shows', 'CustomField:Invoice__c.Status__c'));
    assert.deepEqual(G.unknownsOf(root, 'dev', 'ListView:Invoice__c.Open_Invoices').unknowns.map((x) => x.kind), ['column_tokens'], 'NAME is a column token, not an API name');
    assert.equal(link(root, 'PermissionSet:Billing', 'out', 'grants', 'CustomField:Invoice__c.Amount__c').detail, 'read, edit');
    assert.equal(link(root, 'PermissionSet:Billing', 'out', 'grants', 'CustomObject:Invoice__c').detail, 'read, create, edit');
    assert.match(link(root, 'Workflow:Invoice__c', 'out', 'writes', 'CustomField:Invoice__c.Status__c').detail, /field update "Mark_Closed"/);
    assert.ok(link(root, 'QuickAction:Invoice__c.Close', 'out', 'calls', 'Flow:Invoice_Sub'));
    assert.equal(link(root, 'LightningComponentBundle:invoiceSummary', 'out', 'calls', 'ApexClass:InvoiceService').detail, 'openFor');
    assert.match(link(root, 'LightningComponentBundle:invoiceSummary', 'out', 'reads', 'CustomField:Invoice__c.Amount__c').proofs[0].file, /invoiceSummary\.js$/);
    assert.ok(link(root, 'LightningComponentBundle:invoiceSummary', 'out', 'refers', 'CustomLabel:Invoice_Title'));
    assert.equal(G.card(root, 'dev', 'CustomLabel:Invoice_Title').in_source, true, 'each label is its own entry');

    // coverage says where the map is blind instead of staying silent
    const s = G.graphSummary(root, 'dev');
    const cov = Object.fromEntries(s.coverage.map((c) => [c.type, c]));
    assert.equal(cov.ApexClass.in_source, 5);
    assert.equal(cov.ApexClass.links_supported, 'partial');
    assert.equal(cov.Report.in_source, 0);
    assert.match(cov.Report.note, /Not retrieved/);
    assert.match(cov['(outside the org metadata)'].note, /Never call a field unused/);
    assert.equal(s.by_confidence.proven + s.by_confidence.inferred, s.edges);

    // the vault gets a page for people and a note with the commands
    const xray = fs.readFileSync(path.join(root, 'vault/orgs/dev/Org-Xray.html'), 'utf8');
    assert.ok(!/<script/i.test(xray) && xray.includes('Several triggers on one event (1)') && xray.includes('InvoiceAuditTrigger'));
    assert.match(fs.readFileSync(path.join(root, 'vault/orgs/dev/Org-map.md'), 'utf8'), /orgtomo brain impact dev <Type:Name>/);
    assert.match(fs.readFileSync(path.join(root, 'vault/orgs/dev/Overview.md'), 'utf8'), /Org-map\|Org map/);

    // the build is repeatable: same source, same graph
    const before = G.graphSummary(root, 'dev');
    B.buildBrain(root, cfg, 'dev');
    const after = G.graphSummary(root, 'dev');
    assert.deepEqual([after.nodes, after.edges, after.by_kind], [before.nodes, before.edges, before.by_kind]);
  } finally { cleanup(ws); }
});

test('questions: find, card, impact, save order, and a clear answer for a wrong name', () => {
  const ws = workspace();
  const { root, cfg } = ws;
  try {
    B.buildBrain(root, cfg, 'dev');
    assert.equal(G.find(root, 'dev', 'amount')[0].ref, 'CustomField:Invoice__c.Amount__c');
    assert.equal(G.find(root, 'dev', 'invoice service')[0].ref, 'ApexClass:InvoiceService');
    assert.equal(G.card(root, 'dev', 'apexclass:invoiceservice').ref, 'ApexClass:InvoiceService', 'letter case does not matter');
    assert.equal(G.card(root, 'dev', 'InvoiceSyncJob').ref, 'ApexClass:InvoiceSyncJob', 'a unique bare name is enough');
    assert.throws(() => G.card(root, 'dev', 'CustomField:Invoice__c.Amont__c'), (e) => e.code === 'NOT_IN_GRAPH' && /Did you mean/.test(e.message));
    assert.throws(() => G.graphSummary(root, 'uat'), (e) => e.code === 'NO_GRAPH');

    const im = G.impact(root, 'dev', 'CustomField:Invoice__c.Amount__c', { depth: 3 });
    const touched = im.levels.flat().map((x) => x.ref);
    for (const ref of ['ApexClass:InvoiceService', 'CustomField:Invoice__c.Net__c', 'CustomField:Account.Total_Invoiced__c', 'ValidationRule:Invoice__c.Amount_Positive', 'Layout:Invoice__c-Invoice Layout', 'FlexiPage:Invoice_Record_Page', 'ListView:Invoice__c.Open_Invoices', 'PermissionSet:Billing', 'Workflow:Invoice__c', 'LightningComponentBundle:invoiceSummary']) assert.ok(im.levels[0].some((x) => x.ref === ref), `${ref} points at the field directly`);
    assert.ok(im.levels[1].some((x) => x.ref === 'ApexTrigger:InvoiceTrigger' && x.via.kind === 'calls'), 'what calls a direct user comes one level later');
    assert.equal(im.levels[0].find((x) => x.ref === 'ApexClass:InvoiceService').via.kind, 'writes', 'the strongest link is given as the reason');
    assert.ok(!touched.includes('CustomField:Invoice__c.Amount__c'));
    assert.equal(im.total, touched.length);
    assert.deepEqual(im.tests.map((t) => t.ref), ['ApexClass:InvoiceServiceTest']);
    assert.ok(im.unknowns.some((u) => /Integrations/.test(u)), 'every impact answer says what the map cannot see');
    assert.equal(G.impact(root, 'dev', 'CustomField:Invoice__c.Amount__c', { depth: 1, kinds: 'writes' }).levels[0].every((x) => x.via.kind === 'writes'), true);

    const up = G.runsOn(root, 'dev', 'invoice__c', 'update');
    const step = (n) => up.steps.find((s) => s.step === n);
    assert.deepEqual(up.steps.map((s) => s.step), ['3', '4', '5', '8', '11', '14', '16', '20']);
    assert.equal(step('3').items[0].name, 'Invoice_Before_Save_Defaults');
    assert.equal(step('3').ordered, true);
    assert.deepEqual(step('3').items[0].writes, ['Status__c']);
    assert.deepEqual(step('4').items.map((i) => i.name), ['InvoiceTrigger']);
    assert.ok(step('4').items[0].writes.includes('Amount__c'), 'what the trigger\'s handler class writes is shown on the trigger');
    assert.deepEqual(step('8').items.map((i) => i.name).sort(), ['InvoiceAuditTrigger', 'InvoiceTrigger']);
    assert.equal(step('8').ordered, false, 'two triggers on one event: no order is claimed');
    assert.ok(step('8').items.find((i) => i.name === 'InvoiceAuditTrigger').hops.some((h) => h.object === 'Invoice__c' && /same object/.test(h.op)), 'saving the same object again is called out');
    assert.equal(step('11').items[0].ref, 'Workflow:Invoice__c');
    assert.ok(step('14').items[0].hops.some((h) => h.object === 'Account'), 'the after-save flow saves another object');
    assert.match(step('14').items[0].entry, /Status__c EqualTo Closed/);
    assert.match(step('16').items[0].name, /^Account \(1 roll-up field\)$/);
    assert.ok(step('20').items.some((i) => i.ref === 'ApexClass:InvoiceSyncJob' && i.hops.some((h) => h.object === 'Account')), 'queued work and what it saves');
    const ins = G.runsOn(root, 'dev', 'Invoice__c', 'insert');
    assert.ok(!ins.steps.some((s) => s.step === '14'), 'the after-save flow runs on update only');
    assert.ok(ins.steps.find((s) => s.step === '4').items.length === 1 && !ins.steps.some((s) => s.step === '8'));
    assert.ok(G.runsOn(root, 'dev', 'Invoice__c', 'delete').not_covered[0].includes('delete'));
    assert.throws(() => G.runsOn(root, 'dev', 'Invoice__c', 'merge'), (e) => e.code === 'BAD_EVENT');
    assert.throws(() => G.runsOn(root, 'dev', 'Invoce__c', 'update'), (e) => e.code === 'NOT_IN_GRAPH' && /Did you mean: Invoice__c/.test(e.message), 'a mistyped object is an error, never "nothing runs here"');
    assert.equal(up.components, up.steps.reduce((n, st) => n + st.items.length, 0));

    // pictures: plain SVG, clickable by data-ref, names escaped, no script
    const nb = G.neighborhood(root, 'dev', 'CustomField:Invoice__c.Amount__c');
    for (const svg of [neighborhoodSvg(nb), lanesSvg(up), impactSvg(im)]) {
      assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>') && !/<script/i.test(svg) && svg.includes('data-ref="'));
      assert.equal((svg.match(/<g /g) || []).length, (svg.match(/<\/g>/g) || []).length);
    }
    assert.ok(neighborhoodSvg(nb).includes('data-ref="ApexClass:InvoiceService"'));
    assert.match(neighborhoodSvg({ center: { ref: 'ApexClass:<b>', type: 'ApexClass', name: '<b>"x"' }, nodes: [], edges: [] }), /&lt;b&gt;&quot;x&quot;/);
    assert.equal(lanesSvg({ steps: [] }), '');
    assert.match(impactSvg(G.impact(root, 'dev', 'ApexClass:InvoiceServiceTest')), /not proof that nothing uses it/);
  } finally { cleanup(ws); }
});

test('self-checks: every check gives numbers, and "not run" is said out loud', () => {
  const ws = workspace();
  const { root, cfg } = ws;
  try {
    B.buildBrain(root, cfg, 'dev');
    const h = verifyGraph(root, 'dev');
    const by = Object.fromEntries(h.checks.map((c) => [c.id, c]));
    assert.deepEqual(Object.keys(by), ['complete', 'names', 'two_witnesses', 'flow_version', 'sample', 'trace']);
    assert.equal(by.complete.status, 'pass');
    assert.equal(by.complete.numbers.files_not_read, 0);
    assert.equal(by.sample.status, 'pass');
    assert.equal(by.sample.numbers.not_found, 0, JSON.stringify(by.sample.examples));
    assert.ok(by.sample.numbers.sampled > 50);
    assert.equal(by.two_witnesses.status, 'not_run');
    assert.equal(by.flow_version.status, 'not_run');
    assert.equal(by.trace.status, 'not_run');
    assert.deepEqual(G.graphSummary(root, 'dev').health.summary, h.summary);

    // a file of a type the map does not know is reported, not ignored
    fs.mkdirSync(path.join(root, SRC, 'bots'), { recursive: true });
    fs.writeFileSync(path.join(root, SRC, 'bots/Helper.bot-meta.xml'), '<Bot/>');
    B.buildBrain(root, cfg, 'dev');
    const again = verifyGraph(root, 'dev').checks[0];
    assert.equal(again.status, 'warn');
    assert.equal(again.numbers.files_of_unknown_types, 1);
    assert.match(again.detail.join(' '), /bots 1/);

    // a link whose cited line no longer holds the name is caught
    const cls = path.join(root, SRC, 'classes/InvoiceService.cls');
    B.buildBrain(root, cfg, 'dev');
    fs.writeFileSync(cls, `// one\n// two\n// three\n// four\n${fs.readFileSync(cls, 'utf8').replace(/Amount__c/g, 'Total__c')}`);
    const stale = verifyGraph(root, 'dev', { sample: 5000 }).checks.find((c) => c.id === 'sample');
    assert.equal(stale.status, 'warn');
    assert.ok(stale.numbers.not_found > 0 && stale.examples.some((e) => /InvoiceService/.test(e.file)));
  } finally { cleanup(ws); }
});

test('second witness: the org\'s own data confirms links and shows the active flow version', () => {
  const ws = workspace();
  const { root, cfg } = ws;
  try {
    B.buildBrain(root, cfg, 'dev');
    const dep = (name, type, refId, refName, refType, id = '01p000000000001AAA') => ({ MetadataComponentId: id, MetadataComponentName: name, MetadataComponentType: type, RefMetadataComponentId: refId, RefMetadataComponentName: refName, RefMetadataComponentType: refType });
    fakeState(ws, { queries: {
      'FROM FlowDefinitionView': [
        { ApiName: 'Invoice_After_Save_Notify', ActiveVersionId: '301000000000001AAA', LatestVersionId: '301000000000002AAA', IsActive: true, NamespacePrefix: null },
        { ApiName: 'Invoice_Before_Save_Defaults', ActiveVersionId: '301000000000003AAA', LatestVersionId: '301000000000003AAA', IsActive: true, NamespacePrefix: null },
        { ApiName: 'Invoice_Sub', ActiveVersionId: null, LatestVersionId: '301000000000004AAA', IsActive: false, NamespacePrefix: null },
      ],
      "MetadataComponentType = 'ApexClass'": [
        dep('InvoiceService', 'ApexClass', '00N000000000001AAA', 'Amount', 'CustomField'), // a field has no object and no __c in this data
        dep('InvoiceService', 'ApexClass', '01I000000000001AAA', 'Invoice', 'CustomObject'),
        dep('InvoiceService', 'ApexClass', '000000000000000AAA', 'Account', 'StandardEntity'),
        dep('InvoiceService', 'ApexClass', '00N000000000009AAA', 'Secret', 'CustomField'), // the org lists it, the source readers do not
        dep('InvoiceService', 'ApexClass', '0PS000000000001AAA', 'Billing', 'PermissionSet'), // a kind that is not mapped
      ],
      "MetadataComponentType = 'ApexTrigger'": [dep('InvoiceTrigger', 'ApexTrigger', '01p000000000002AAA', 'InvoiceService', 'ApexClass')],
      // a flow is named by its label here; only the version Id says which flow it is
      "MetadataComponentType = 'Flow'": [dep('Invoice After Save Notify', 'Flow', '01p000000000002AAA', 'InvoiceService', 'ApexClass', '301000000000001AAA'), dep('Some Old Version', 'Flow', '01p000000000002AAA', 'InvoiceService', 'ApexClass', '301000000000099AAA')],
      'FROM CustomObject': [{ Id: '01I000000000001AAA', DeveloperName: 'Invoice', NamespacePrefix: null }],
      'FROM CustomField WHERE Id IN': [{ Id: '00N000000000001AAA', DeveloperName: 'Amount', TableEnumOrId: '01I000000000001AAA', NamespacePrefix: null }, { Id: '00N000000000009AAA', DeveloperName: 'Secret', TableEnumOrId: 'Account', NamespacePrefix: null }],
      'COUNT() FROM ApexClass': [{}, {}, {}, {}, {}, {}, {}, {}, {}],
      'COUNT() FROM ApexTrigger': [{}, {}, {}],
      'COUNT() FROM ValidationRule': [{}, {}],
      'COUNT() FROM Layout': [{}],
      'COUNT() FROM FlexiPage': [{}],
    } });
    const w = collectWitness(root, cfg, 'dev');
    assert.equal(w.flows, 3);
    assert.equal(w.flows_where_latest_is_not_active, 1);
    assert.deepEqual(w.complete_for, ['ApexClass', 'ApexTrigger', 'Flow']);
    assert.equal(w.dependencies, 6);
    assert.deepEqual(w.skipped, { 'target of type PermissionSet not mapped': 1, 'flow version that is neither active nor latest': 1 });
    assert.equal(w.counts.ApexClass, 9);
    assert.ok(fs.existsSync(path.join(root, '.orgtomo/graph/dev.witness.json')));

    const r = B.buildBrain(root, cfg, 'dev');
    assert.ok(r.graph.by_confidence.confirmed >= 5, JSON.stringify(r.graph.by_confidence));
    const confirmed = link(root, 'ApexClass:InvoiceService', 'out', 'writes', 'CustomField:Invoice__c.Amount__c');
    assert.equal(confirmed.confidence, 'confirmed');
    assert.deepEqual(confirmed.witnesses.sort(), ['dependency-api', 'source']);
    assert.equal(link(root, 'ApexTrigger:InvoiceTrigger', 'out', 'calls', 'ApexClass:InvoiceService').confidence, 'confirmed');
    assert.equal(link(root, 'Flow:Invoice_After_Save_Notify', 'out', 'calls', 'ApexClass:InvoiceService').confidence, 'confirmed', 'the flow was matched by its version Id, not by its label');
    const orgOnly = link(root, 'ApexClass:InvoiceService', 'out', 'refers', 'CustomField:Account.Secret__c');
    assert.deepEqual(orgOnly.witnesses, ['dependency-api']);
    assert.equal(link(root, 'ApexClass:InvoiceService', 'out', 'enqueues', 'ApexClass:InvoiceSyncJob').confidence, 'proven', 'a link the org does not list stays as it was');

    const by = Object.fromEntries(verifyGraph(root, 'dev').checks.map((c) => [c.id, c]));
    assert.equal(by.two_witnesses.status, 'warn');
    assert.equal(by.two_witnesses.numbers.org_only, 1);
    assert.ok(by.two_witnesses.numbers.both_agree >= 4);
    assert.equal(by.flow_version.status, 'warn');
    assert.deepEqual(by.flow_version.examples, ['Flow:Invoice_After_Save_Notify']);
    assert.equal(by.complete.status, 'warn', 'the org holds more classes than were retrieved');
    assert.match(by.complete.detail.join(' '), /ApexClass 5 of 9/);
    assert.ok(G.card(root, 'dev', 'Flow:Invoice_After_Save_Notify').flags.includes('source_is_not_the_active_version'));
    assert.equal(G.card(root, 'dev', 'CustomObject:Account').facts.records, 7, 'record totals from the org sit on the object');
    assert.match(fs.readFileSync(path.join(root, 'vault/orgs/dev/Org-Xray.html'), 'utf8'), /mapped from a version that is not the active one/);

    // an org that cuts the answer at 2,000 rows is noticed and said
    const many = Array.from({ length: 2000 }, (_, i) => dep(`C${i}`, 'ApexClass', '01p000000000002AAA', 'InvoiceService', 'ApexClass'));
    const st = JSON.parse(fs.readFileSync(ws.stateFile, 'utf8'));
    fakeState(ws, { queries: { ...st.queries, "MetadataComponentType = 'ApexClass'": many } });
    const cut = collectWitness(root, cfg, 'dev');
    assert.ok(!cut.complete_for.includes('ApexClass'));
    assert.ok(cut.cut_at_2000.length > 0 && cut.notes.some((n) => /at most 2000 rows/.test(n)));
  } finally { cleanup(ws); }
});

test('readers do not over-claim: scope, aliases, child lists, flow resources, missing fields', () => {
  const objects = { case: 'Case', account: 'Account', contact: 'Contact' };
  const classes = { helper: 'Helper' };
  const ctx = { self: 'A', object: (n) => objects[String(n).toLowerCase()] || null, field: (o, n) => (/__c$/i.test(n) ? { name: n, known: false, missing: true } : /__r$/i.test(n) ? null : { name: n, known: false }), target: () => null, cls: (n) => classes[String(n).toLowerCase()] || null, fieldOwners: () => [] };
  const links = (src) => analyzeApex(src, ctx).edges.filter((e) => e.kind !== 'refers').map((e) => `${e.line} ${e.kind} ${e.dst}${e.sure ? '' : ' (not sure)'}`);

  // a local hides a class field of the same name, and only inside its own method
  assert.deepEqual(links(`public class A {
  void one() { Account shadow = new Account(); shadow.Fax = 'l'; }
  void two() { shadow.Reason = 'q'; update shadow; }
  private Case shadow;
}`), ['2 writes CustomField:Account.Fax', '3 writes CustomField:Case.Reason', '3 dml CustomObject:Case']);

  // an alias in a query is not a field; every field carries its own line
  assert.deepEqual(links(`public class A {
  void f() {
    List<AggregateResult> r = [SELECT COUNT(Id) total, Industry
      FROM Account
      WHERE Rating = 'Hot'
      GROUP BY Industry];
  }
}`), ['4 queries CustomObject:Account', '3 reads CustomField:Account.Id', '3 reads CustomField:Account.Industry', '5 reads CustomField:Account.Rating', '6 reads CustomField:Account.Industry']);

  // a child relationship used as a list is not a field
  assert.deepEqual(links(`public class A {
  void f(Account acc) {
    for (Contact k : acc.Contacts) { k.Title = 'x'; }
    Integer n = acc.Contacts.size();
    String s = acc.Name;
  }
}`), ['3 writes CustomField:Contact.Title', '5 reads CustomField:Account.Name']);

  // a String variable named like a class is not a call on that class; outside that method the class name means the class again
  assert.deepEqual(links('public class A {\n  void f() { String helper = \'x\'; Integer n = helper.length(); }\n  void g() { Helper.run(); }\n}'), ['3 calls ApexClass:Helper']);

  // a custom field that has no file is linked, and never as sure
  assert.deepEqual(links('public class A {\n  void f(Case c) { c.Gone__c = 1; }\n}'), ['2 writes CustomField:Case.Gone__c (not sure)']);
});

test('a flow formula names flow resources, not fields; a field with no file is inferred everywhere', () => {
  const ws = workspace();
  const { root, cfg } = ws;
  try {
    const flow = path.join(root, SRC, 'flows/Invoice_Before_Save_Defaults.flow-meta.xml');
    fs.writeFileSync(flow, fs.readFileSync(flow, 'utf8').replace('<label>Invoice Before Save Defaults</label>', `<formulas>
        <name>Next_Count</name>
        <dataType>Number</dataType>
        <expression>{!varCount} + 1 + {!$Record.Amount__c} + {!loopVar.Title}</expression>
    </formulas>
    <label>Invoice Before Save Defaults</label>
    <recordUpdates>
        <name>Stamp</name>
        <inputAssignments>
            <field>Gone__c</field>
            <value><stringValue>x</stringValue></value>
        </inputAssignments>
        <inputReference>$Record</inputReference>
    </recordUpdates>`));
    const layout = path.join(root, SRC, 'layouts/Invoice__c-Invoice Layout.layout-meta.xml');
    fs.writeFileSync(layout, fs.readFileSync(layout, 'utf8').replace('<field>Net__c</field>', '<field>Layout_Gone__c</field>'));
    B.buildBrain(root, cfg, 'dev');
    const out = G.links(root, 'dev', 'Flow:Invoice_Before_Save_Defaults', { dir: 'out', limit: 200 }).items;
    assert.ok(out.some((i) => i.kind === 'reads' && i.dst === 'CustomField:Invoice__c.Amount__c'), 'the $Record path in the formula is a read');
    assert.deepEqual(out.filter((i) => /varCount|loopVar/.test(i.dst)), [], 'flow variables do not become fields');
    assert.throws(() => G.card(root, 'dev', 'CustomField:Invoice__c.varCount'), (e) => e.code === 'NOT_IN_GRAPH');
    const gone = out.find((i) => i.dst === 'CustomField:Invoice__c.Gone__c');
    assert.equal(gone.confidence, 'inferred');
    assert.deepEqual(G.card(root, 'dev', 'CustomField:Invoice__c.Gone__c').flags, ['not_retrieved']);
    assert.equal(link(root, 'Layout:Invoice__c-Invoice Layout', 'out', 'shows', 'CustomField:Invoice__c.Layout_Gone__c').confidence, 'inferred');

    // values in a picture are text, whatever a flow's entry condition holds
    const svg = lanesSvg({ object: 'Case', event: 'update', steps: [{ step: '14', title: 'After-save flows', ordered: true, items: [{ ref: 'Flow:X', type: 'Flow', name: 'X', status: 'Active', entry: 'a <> "b" && c < 5 </title><script>alert(1)</script>', writes: ['<b>'], hops: [] }] }] });
    assert.ok(!/<script/i.test(svg) && svg.includes('&lt;script&gt;') && svg.includes('&lt;&gt; &quot;b&quot; &amp;&amp;'));

    // search: wildcards are plain text, and the exact name wins over any number of other matches
    assert.equal(G.findAll(root, 'dev', '%').total, 0);
    assert.equal(G.find(root, 'dev', 'a_c').some((h) => h.name === 'Account'), false);
    assert.equal(G.find(root, 'dev', 'InvoiceService')[0].ref, 'ApexClass:InvoiceService');
  } finally { cleanup(ws); }
});

test('an org that does not answer is "not run", never "pass"', () => {
  const ws = workspace();
  const { root, cfg } = ws;
  try {
    B.buildBrain(root, cfg, 'dev');
    fakeState(ws, { unreachable: ['t-dev'] });
    assert.throws(() => collectWitness(root, cfg, 'dev'), (e) => e.code === 'ORG_UNREACHABLE');
    assert.ok(!fs.existsSync(path.join(root, '.orgtomo/graph/dev.witness.json')), 'an empty witness is not stored');
    // an older, empty witness file must not count as a second witness either
    fs.writeFileSync(path.join(root, '.orgtomo/graph/dev.witness.json'), JSON.stringify({ org: 'dev', flows: [], dependencies: [], dependency_types: [], counts: {} }));
    B.buildBrain(root, cfg, 'dev');
    const by = Object.fromEntries(verifyGraph(root, 'dev').checks.map((c) => [c.id, c.status]));
    assert.equal(by.two_witnesses, 'not_run');
    assert.equal(by.flow_version, 'not_run');
  } finally { cleanup(ws); }
});

test('CLI: counts first, evidence on request, old commands unchanged', () => {
  const ws = workspace();
  const { root, cfg } = ws;
  const cli = (...args) => { const r = spawnSync(process.execPath, [path.join(HERE, '..', 'engine', 'cli.js'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ORGTOMO_ACTOR: 'planner' } }); return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr }; };
  try {
    const built = cli('brain', 'build', 'dev');
    assert.equal(built.status, 0, built.err);
    assert.ok(built.out.graph.edges > 80 && built.out.graph.xray === 'vault/orgs/dev/Org-Xray.html');
    assert.equal(built.err, '', 'the SQLite notice of Node 22 is kept out of the output');
    const found = cli('brain', 'find', 'dev', 'amount').out;
    assert.equal(found.items[0].ref, 'CustomField:Invoice__c.Amount__c');
    assert.ok(found.total >= found.shown && found.shown === found.items.length, 'a search says how many matches there are');
    assert.equal(cli('brain', 'card', 'ApexClass:InvoiceService').out.out.writes, 2, 'the org can be left out: the build org is used');
    assert.deepEqual(cli('brain', 'links', 'dev', 'CustomField:Invoice__c.Amount__c', '--dir', 'in', '--kind', 'writes').out.items.map((i) => i.src), ['ApexClass:InvoiceService', 'ApexClass:InvoiceServiceTest']);
    const im = cli('brain', 'impact', 'dev', 'CustomField:Invoice__c.Amount__c', '--limit', '3');
    assert.ok(im.out.total > 8 && im.out.levels[0].length === 4 && im.out.levels[0][3].more > 0, 'long lists are cut with a count of what is left');
    assert.equal(cli('brain', 'runs-on', 'dev', 'Invoice__c', 'update').out.steps[0].step, '3');
    assert.equal(cli('brain', 'health', 'dev').out.checks.length, 6);
    assert.ok(cli('brain', 'unknowns', 'dev').out.by_kind.some((k) => k.kind === 'dynamic_soql'));
    assert.equal(cli('brain', 'map', 'dev').out.org, 'dev');
    const missing = cli('brain', 'card', 'dev', 'ApexClass:Nope');
    assert.equal(missing.status, 2);
    assert.equal(JSON.parse(missing.err).code, 'NOT_IN_GRAPH');
    // older commands still answer from the same build
    assert.ok(cli('brain', 'search', 'dev', 'InvoiceService').out.some((h) => h.ref === 'ApexClass:InvoiceService'));
    assert.equal(cli('brain', 'fact', 'dev', 'ApexClass:InvoiceService').out.fresh, true);
  } finally { cleanup(ws); }
});
