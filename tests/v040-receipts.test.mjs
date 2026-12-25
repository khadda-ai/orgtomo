// 0.4 receipts and claims: evidence numbers that cannot collide, receipts
// that cannot be changed, claims the engine checks itself, and conclusions
// that are withdrawn when what they rest on changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeWorkspace, cleanup, fakeState, writeOut, HERE } from './helpers.mjs';
import { makeV3Workspace, cleanupV3 } from './fixtures/v3-workspace.mjs';
import { runStoryTicket } from './fixtures/story-ticket.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import * as M from '../engine/lib/migrate.js';
import { addEvidence, listEvidence, getEvidence, verifyReceipt } from '../engine/lib/evidence.js';
import { listReceipts, reconcileReceipts, evidenceDir } from '../engine/lib/receipts.js';
import { assertClaim, listClaims, getClaim, invalidate, acceptanceStatus, dependenciesOf, addDependency, dependentsOf, currentArtifact } from '../engine/lib/claims.js';
import { deriveMatrix } from '../engine/lib/qamatrix.js';
import { openStore, closeStore } from '../engine/lib/store.js';
import { readTicket, writeTicket, ticketEvents } from '../engine/lib/ticketstore.js';
import { loadConfig } from '../engine/lib/config.js';
import { GATES } from '../engine/lib/gates.js';
import { stringify } from '../engine/lib/yaml.js';

const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const CASE = '500000000000007AAA';
const withFault = (name, fn) => { process.env.ORGTOMO_FAULT = name; try { return fn(); } finally { delete process.env.ORGTOMO_FAULT; } };
const code = (c) => (e) => e.code === c;
/** What the org answers for the one synthetic case of these tests. */
const caseIs = (ws, fields, more = {}) => fakeState(ws, { queries: { [`FROM Case WHERE Id = '${CASE}'`]: [{ attributes: { type: 'Case' }, Id: CASE, ...fields }] }, ...more });
const read = (ws, key, fields = ['Subject', 'Reason__c'], opts = {}) => O.observeRecord(ws.root, ws.cfg, { org: 'dev', object: 'Case', id: CASE, fields, key, actor: 'tester', ...opts });
/** A ticket with acceptance criteria and a real build in dev, so that "this build" means something. */
function builtTicket(ws, key) {
  const { root, cfg } = ws;
  T.openTicket(root, cfg, { key });
  T.importTicket(root, cfg, key, { title: 'A Subject-only edit must not set the reason', type: 'bug', description: 'Editing only the Subject of a Medium case fills Reason__c with Auto.', acceptance_criteria: [{ id: 'AC1', text: 'A blank reason stays blank on a Subject-only edit.' }, { id: 'AC2', text: 'A reason typed by a person is kept.' }], source: { tool: 'test', fetched_at: '2026-11-19T10:00:00Z' } });
  T.persist(root, { ...T.loadTicket(root, key), stage: 'build' });
  const cls = 'source/dev/force-app/main/default/classes/CaseService.cls';
  O.backup(root, cfg, { key, refs: ['ApexClass:CaseService'], actor: 'baseline' });
  return { cls, deploy: () => O.deploy(root, cfg, { key, paths: [cls], actor: 'builder', ticket: T.loadTicket(root, key) }) };
}

// ------------------------------------------------------------------ receipts

test('receipts: writers in several processes never get the same number, and every receipt can be traced', async () => {
  const ws = makeWorkspace();
  try {
    T.openTicket(ws.root, ws.cfg, { key: 'RCP-1' });
    closeStore(ws.root);
    const script = `import { addEvidence } from ${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'engine', 'lib', 'evidence.js')).href)};
      const at = Number(process.argv[1]); while (Date.now() < at) {}
      const ids = []; for (let i = 0; i < 6; i++) ids.push(addEvidence(${JSON.stringify(ws.root)}, 'RCP-1', { kind: 'file', actor: 'w' + process.argv[2], summary: 'writer ' + process.argv[2] + ' item ' + i, payload: { writer: process.argv[2], i } }).id);
      console.log(ids.join(','));`;
    const start = Date.now() + 1500;
    const outs = await Promise.all([1, 2, 3, 4].map((n) => new Promise((resolve) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', script, String(start), String(n)], { env: process.env });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { out += d; });
      p.on('close', () => resolve(out.trim()));
    })));
    const ids = outs.flatMap((o) => o.split(','));
    assert.equal(ids.length, 24, outs.join(' | '));
    assert.equal(new Set(ids).size, 24, 'no number was given twice');
    const ledger = listEvidence(ws.root, 'RCP-1');
    assert.deepEqual(ledger.map((e) => e.id), Array.from({ length: 24 }, (_, i) => `E${String(i + 1).padStart(3, '0')}`));
    for (const e of ledger) {
      const v = verifyReceipt(ws.root, 'RCP-1', e.id);
      assert.equal(v.ok, true, `${e.id}: ${v.reason}`);
      assert.equal(v.payload.writer, e.actor.slice(1), 'each number leads back to the writer that made it');
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(evidenceDir(ws.root, 'RCP-1'), 'index.json'), 'utf8')).length, 24, 'the list in the vault is complete');
  } finally { cleanup(ws); }
});

test('receipts: a payload that could not be saved burns its number and proves nothing', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'RCP-2' });
    const a = addEvidence(root, 'RCP-2', { kind: 'file', summary: 'first', payload: { n: 1 } });
    assert.throws(() => withFault('receipt:payload', () => addEvidence(root, 'RCP-2', { kind: 'file', summary: 'lost', payload: { n: 2 } })), (e) => e.code === 'RECEIPT_NOT_SAVED' && /E002 is not used again/.test(e.message));
    const c = addEvidence(root, 'RCP-2', { kind: 'file', summary: 'third', payload: { n: 3 } });
    assert.deepEqual([a.id, c.id], ['E001', 'E003'], 'the two committed receipts have their own numbers');
    assert.deepEqual(listEvidence(root, 'RCP-2').map((e) => e.id), ['E001', 'E003']);
    assert.deepEqual(listReceipts(root, 'RCP-2', { all: true }).map((e) => `${e.id}:${e.status}`), ['E001:committed', 'E002:void', 'E003:committed']);
    assert.equal(getEvidence(root, 'RCP-2', 'E002'), undefined);
    assert.match(verifyReceipt(root, 'RCP-2', 'E002').reason, /void/);
    assert.equal(verifyReceipt(root, 'RCP-2', 'E001').ok, true);
    assert.equal(verifyReceipt(root, 'RCP-2', 'E003').payload.n, 3);
  } finally { cleanup(ws); }
});

test('receipts: a missing, half-written or changed receipt cannot stand behind anything', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    const { deploy } = builtTicket(ws, 'RCP-3');
    deploy();
    caseIs(ws, { Subject: 'Printer', Reason__c: null });
    const good = read(ws, 'RCP-3');
    const gone = read(ws, 'RCP-3');
    const changed = read(ws, 'RCP-3');
    fs.rmSync(path.join(evidenceDir(root, 'RCP-3'), `${gone.evidence}.json`));
    const file = path.join(evidenceDir(root, 'RCP-3'), `${changed.evidence}.json`);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"Reason__c": null', '"Reason__c": "Auto"'));
    // a receipt whose process died after it took its number
    const s = openStore(root).use('receipts');
    s.tx(() => s.run("INSERT INTO receipts (ticket, id, status, kind, org, actor, at, ok, summary) VALUES ('RCP-3', 'E090', 'reserved', 'record-read', 'dev', 'tester', '2026-01-01T00:00:00.000Z', 1, 'never finished')"));
    assert.equal(verifyReceipt(root, 'RCP-3', good.evidence).ok, true);
    assert.match(verifyReceipt(root, 'RCP-3', gone.evidence).reason, /saved result of E\d+ is missing/);
    assert.match(verifyReceipt(root, 'RCP-3', changed.evidence).reason, /was changed after it was recorded/);
    assert.match(verifyReceipt(root, 'RCP-3', 'E090').reason, /started but never completed/);
    assert.match(verifyReceipt(root, 'RCP-3', 'E777').reason, /not in the ledger/);
    const claim = (receipt) => assertClaim(root, 'RCP-3', { acceptance: 'AC1', subject: CASE, field: 'Reason__c', operator: 'is_null', receipt, org: 'dev' }, { actor: 'tester' });
    assert.equal(claim(good.evidence).outcome, 'PASS');
    for (const bad of [gone.evidence, changed.evidence, 'E090', 'E777']) {
      const c = claim(bad);
      assert.equal(c.outcome, 'HOLD', bad);
      assert.equal(c.actual, undefined, 'no value is taken from a receipt that does not verify');
    }
    assert.deepEqual(reconcileReceipts(root), { voided: 1 });
    assert.match(verifyReceipt(root, 'RCP-3', 'E090').reason, /void/);
    // the evidence gate refuses a contract that cites the changed or the missing receipt
    const gate = (proof) => GATES.evidence({ root, cfg, key: 'RCP-3', def: { owner: 'tester' }, evidence: listEvidence(root, 'RCP-3'), contract: { claims: [{ id: 'C1', text: 'The case keeps an empty reason after the edit.', proof }] } });
    assert.equal(gate([good.evidence]).ok, true);
    assert.ok(gate([changed.evidence]).details.some((d) => /cannot be used as proof: the saved result of E\d+ was changed/.test(d)));
    assert.ok(gate([gone.evidence]).details.some((d) => /cannot be used as proof: the saved result of E\d+ is missing/.test(d)));
    assert.ok(gate(['E090']).details.some((d) => /E090 is cited but is not in the evidence ledger/.test(d)));
  } finally { cleanup(ws); }
});

test('tickets: two writers that read the same revision: the first is saved, the second gets CONFLICT and changes nothing', async () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'TWO-9' });
    const stateFile = path.join(root, '.orgtomo', 'state', 'tickets', 'TWO-9.json');
    // ---- in one process: both read, then both write
    const a = readTicket(root, 'TWO-9');
    const b = readTicket(root, 'TWO-9');
    assert.equal(a.rev, b.rev);
    const rev = a.rev;
    assert.equal(writeTicket(root, { ...a, title: 'saved by the first writer' }, { event: 'first-writer' }).rev, rev + 1);
    assert.throws(() => writeTicket(root, { ...b, title: 'saved by the second writer' }, { event: 'second-writer' }),
      (e) => e.code === 'CONFLICT' && new RegExp(`Ticket TWO-9 was changed by another command while this one was working \\(it read revision ${rev}, the store has ${rev + 1}\\)\\. Nothing was saved\\. Ask again what to do: orgtomo next TWO-9`).test(e.message));
    const kept = readTicket(root, 'TWO-9');
    assert.deepEqual([kept.title, kept.rev], ['saved by the first writer', rev + 1], 'the store holds what the first writer saved');
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).title, 'saved by the first writer', 'and so does the file other tools read');
    assert.deepEqual(ticketEvents(root, 'TWO-9').map((e) => e.event).filter((e) => /writer/.test(e)), ['first-writer'], 'the write that lost left no event');
    // a writer that reads again after the conflict is saved
    assert.equal(writeTicket(root, { ...readTicket(root, 'TWO-9'), title: 'saved after reading again' }).rev, rev + 2);
    // ---- through the engine: a command that still holds the ticket as it was before another command changed it
    const stale = T.loadTicket(root, 'TWO-9');
    T.block(root, cfg, 'TWO-9', { reason: 'The sandbox login expired and a new login is needed.', actor: 'lead' });
    assert.throws(() => T.persist(root, { ...stale, title: 'written from an old read' }), code('CONFLICT'));
    assert.deepEqual([T.loadTicket(root, 'TWO-9').status, T.loadTicket(root, 'TWO-9').title], ['blocked', 'saved after reading again']);
    // ---- two processes: both read the same revision, then both write at the same moment. Exactly one is saved.
    closeStore(root);
    const before = readTicket(root, 'TWO-9').rev;
    closeStore(root);
    const script = `import { readTicket, writeTicket } from ${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'engine', 'lib', 'ticketstore.js')).href)};
      const root = ${JSON.stringify(root)};
      const t = readTicket(root, 'TWO-9');
      const at = Number(process.argv[1]); while (Date.now() < at) {}
      try { const saved = writeTicket(root, { ...t, title: 'process ' + process.argv[2] }, { event: 'process-' + process.argv[2] }); console.log(JSON.stringify({ who: process.argv[2], read: t.rev, saved: saved.rev })); }
      catch (e) { console.log(JSON.stringify({ who: process.argv[2], read: t.rev, code: e.code })); }`;
    const start = Date.now() + 2500;
    const outs = await Promise.all(['A', 'B'].map((who) => new Promise((resolve) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', script, String(start), who], { env: process.env });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { out += d; });
      p.on('close', () => resolve(out.trim()));
    })));
    const answers = outs.map((o) => JSON.parse(o));
    assert.deepEqual(answers.map((x) => x.read), [before, before], `both read the same revision: ${outs.join(' | ')}`);
    const won = answers.filter((x) => x.saved);
    const lost = answers.filter((x) => x.code);
    assert.deepEqual([won.length, lost.length, lost[0]?.code, won[0]?.saved], [1, 1, 'CONFLICT', before + 1], outs.join(' | '));
    const end = readTicket(root, 'TWO-9');
    assert.deepEqual([end.rev, end.title], [before + 1, `process ${won[0].who}`]);
    assert.deepEqual(ticketEvents(root, 'TWO-9').map((e) => e.event).filter((e) => /^process-/.test(e)), [`process-${won[0].who}`]);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ claims

test('claims: the tool worked and the value is wrong: execution success, business failure', () => {
  const ws = makeWorkspace({ orgIds: { 't-dev': '00D000000000101AAA' } });
  const { root } = ws;
  try {
    builtTicket(ws, 'CLM-1').deploy();
    // a Subject-only edit; the org now holds a reason nobody typed
    caseIs(ws, { Subject: 'Printer', Reason__c: null });
    const before = read(ws, 'CLM-1');
    caseIs(ws, { Subject: 'Printer on floor 2', Reason__c: 'Auto' });
    const after = read(ws, 'CLM-1', ['Subject', 'Reason__c'], { before: before.evidence });
    assert.deepEqual(after.fields, { Subject: 'Printer on floor 2', Reason__c: 'Auto' });
    assert.deepEqual(after.before, { Subject: 'Printer', Reason__c: null });
    const c = assertClaim(root, 'CLM-1', { acceptance: 'AC1', subject: CASE, field: 'Reason__c', operator: 'equals', expected: null, receipt: after.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(c.tool_ok, true, 'the read itself succeeded');
    assert.equal(c.outcome, 'FAIL', 'and the expectation did not hold');
    assert.equal(c.actual, 'Auto', 'the actual value comes from the receipt');
    assert.deepEqual(c.reasons, []);
    assert.equal(c.scope.org_id, '00D000000000101AAA');
    assert.equal(c.scope.observer, 'tester');
    assert.equal(c.scope.kind, 'record-read');
    assert.equal(c.scope.artifact, currentArtifact(root, 'CLM-1').id);
    assert.deepEqual(acceptanceStatus(root, 'CLM-1').find((a) => a.id === 'AC1').outcome, 'FAIL');
    // "what changed" is read from the two observations
    assert.equal(assertClaim(root, 'CLM-1', { acceptance: 'AC1', subject: CASE, field: 'Reason__c', operator: 'unchanged', receipt: after.evidence }, { actor: 'tester' }).outcome, 'FAIL');
    assert.equal(assertClaim(root, 'CLM-1', { subject: CASE, field: 'Subject', operator: 'changed', receipt: after.evidence, critical: false }, { actor: 'tester' }).outcome, 'PASS');
    assert.equal(assertClaim(root, 'CLM-1', { subject: CASE, field: 'Reason__c', operator: 'in', expected: [null, 'Manual'], receipt: after.evidence, critical: false }, { actor: 'tester' }).outcome, 'FAIL');
    // failed claims are kept with their context
    assert.equal(getClaim(root, 'CLM-1', c.id).outcome, 'FAIL');
    assert.equal(listClaims(root, 'CLM-1').length, 4);
    // a test run that reported a failing method did observe something: that method fails
    fakeState(ws, { failing_tests: ['CaseServiceTest'] });
    const run = O.apexTest(root, ws.cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'CLM-1', actor: 'tester' });
    const t = assertClaim(root, 'CLM-1', { subject: 'CaseServiceTest.appliesEscalationInBulk', field: 'outcome', operator: 'equals', expected: 'pass', receipt: run.evidence, critical: false }, { actor: 'tester' });
    assert.equal(t.outcome, 'FAIL');
    assert.equal(t.actual, 'fail');
    assert.equal(t.tool_ok, false);
    // a failed tool run is not a failed expectation: a run that returned no result (it timed out) observed nothing
    fakeState(ws, { failing_tests: [], test_timeout: true });
    const none = O.apexTest(root, ws.cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'CLM-1', actor: 'tester' });
    const h = assertClaim(root, 'CLM-1', { subject: 'CaseServiceTest', field: 'outcome', operator: 'equals', expected: 'pass', receipt: none.evidence, critical: false }, { actor: 'tester' });
    assert.equal(h.outcome, 'HOLD');
    assert.equal(h.tool_ok, false);
    assert.match(h.reasons.join(' '), /did not succeed, so nothing was observed/);
  } finally { cleanup(ws); }
});

test('claims: a real receipt for another subject, another org, an earlier build or another user does not pass', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    const orgs = loadConfig(root).orgs;
    orgs.orgs.dev.personas = { SupportRep: { alias: 't-dev-rep' } };
    fs.writeFileSync(path.join(root, 'orgtomo.config', 'orgs.yaml'), stringify(orgs));
    ws.cfg = loadConfig(root);
    const st = JSON.parse(fs.readFileSync(ws.stateFile, 'utf8'));
    fs.writeFileSync(ws.stateFile, JSON.stringify({ ...st, orgs: { ...st.orgs, 't-dev-rep': st.orgs['t-dev'] }, usernames: { 't-dev-rep': 'support.rep@example.test' } }));
    const b = builtTicket(ws, 'CLM-2');
    caseIs(ws, { Subject: 'Printer', Reason__c: null });
    const early = read(ws, 'CLM-2');
    b.deploy();
    const admin = read(ws, 'CLM-2');
    const rep = read(ws, 'CLM-2', ['Subject', 'Reason__c'], { persona: 'SupportRep' });
    const uat = O.observeRecord(root, ws.cfg, { org: 'uat', object: 'Case', id: CASE, fields: ['Reason__c'], key: 'CLM-2', actor: 'tester' });
    const base = { acceptance: 'AC1', subject: CASE, field: 'Reason__c', operator: 'is_null', org: 'dev', persona: 'SupportRep' };
    const hold = (patch, re) => { const c = assertClaim(root, 'CLM-2', { ...base, ...patch }, { actor: 'tester' }); assert.equal(c.outcome, 'HOLD', JSON.stringify(patch)); assert.match(c.reasons.join(' | '), re); return c; };
    // the right one
    const ok = assertClaim(root, 'CLM-2', { ...base, receipt: rep.evidence }, { actor: 'tester' });
    assert.equal(ok.outcome, 'PASS', ok.reasons.join('; '));
    assert.equal(ok.scope.persona, 'SupportRep');
    assert.equal(ok.scope.principal, 't-dev@example.test');
    assert.equal(rep.persona, 'SupportRep');
    // each of these cites evidence that exists and is sound, and is about something else
    hold({ receipt: rep.evidence, subject: '500000000000008AAA' }, /is about 500000000000007AAA, not about 500000000000008AAA/);
    hold({ receipt: uat.evidence }, /is from "uat", the claim is about "dev"/);
    hold({ receipt: early.evidence }, /older than the current build/);
    hold({ receipt: admin.evidence }, /observed as the administrator login, the claim is about "SupportRep"/);
    hold({ receipt: rep.evidence, acceptance: 'AC9' }, /AC9 is not an acceptance criterion/);
    hold({ receipt: rep.evidence, field: 'Priority' }, /holds no value for Priority/);
    // a second build makes the first observation old
    fs.appendFileSync(path.join(root, b.cls), '\n// second build\n');
    b.deploy();
    hold({ receipt: rep.evidence }, /older than the current build/);
    // a user who may not see the field: the receipt says so, and it is not a value
    fakeState(ws, { personas: { 't-dev-rep': { hidden: ['Reason__c'] } } });
    const blind = read(ws, 'CLM-2', ['Reason__c'], { persona: 'SupportRep' });
    assert.equal(blind.readable, false);
    assert.match(blind.not_readable, /No such column 'Reason__c'/);
    hold({ receipt: blind.evidence }, /holds no value for Reason__c: the record or the field could not be read by this user/);
    // an unknown test user, or a login that answers from another org
    assert.throws(() => read(ws, 'CLM-2', ['Reason__c'], { persona: 'Manager' }), code('NO_PERSONA'));
    fakeState(ws, { personas: {}, org_ids: { 't-dev-rep': '00D000000000888AAA' } });
    assert.throws(() => read(ws, 'CLM-2', ['Reason__c'], { persona: 'SupportRep' }), code('PERSONA_ORG_MISMATCH'));
  } finally { cleanup(ws); }
});

test('claims: the builder proposes, the tester observes, the reviewer reads evidence that cannot be changed', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    builtTicket(ws, 'IND-1').deploy();
    caseIs(ws, { Subject: 'Printer on floor 2', Reason__c: null });
    const base = { acceptance: 'AC1', subject: CASE, field: 'Reason__c', operator: 'is_null', org: 'dev' };
    // what the builder has to offer is a statement, a file and a picture
    fs.writeFileSync(path.join(ws.L.ticketDir('IND-1'), 'work', 'it-works.md'), 'I checked: the reason stays empty.\n');
    const note = addEvidence(root, 'IND-1', { kind: 'file', org: 'dev', actor: 'builder', summary: 'builder note', payload: { subject: CASE, fields: { Reason__c: null } } });
    const shot = addEvidence(root, 'IND-1', { kind: 'browser', org: 'dev', actor: 'tester', summary: 'screenshot of the saved case', payload: { file: 'work/shot.png', subject: CASE, fields: { Reason__c: null } } });
    const own = O.observeRecord(root, cfg, { org: 'dev', object: 'Case', id: CASE, fields: ['Reason__c'], key: 'IND-1', actor: 'builder' });
    for (const [receipt, re] of [[note.id, /"file" evidence\. That does not show what is saved in the org/], [shot.id, /"browser" evidence/], [own.evidence, /produced by the builder/]]) {
      const c = assertClaim(root, 'IND-1', { ...base, receipt }, { actor: 'tester' });
      assert.equal(c.outcome, 'HOLD', receipt);
      assert.match(c.reasons.join(' | '), re);
    }
    assert.throws(() => assertClaim(root, 'IND-1', { ...base, receipt: own.evidence }, { actor: 'builder' }), code('WRONG_ACTOR'));
    assert.deepEqual(acceptanceStatus(root, 'IND-1').find((a) => a.id === 'AC1').outcome, 'HOLD', 'three holds are not a pass');
    // the tester observes for itself
    const seen = read(ws, 'IND-1');
    const c = assertClaim(root, 'IND-1', { ...base, receipt: seen.evidence }, { actor: 'tester' });
    assert.equal(c.outcome, 'PASS');
    assert.equal(acceptanceStatus(root, 'IND-1').find((a) => a.id === 'AC1').outcome, 'PASS', 'a later sound check replaces the holds');
    assert.deepEqual(listClaims(root, 'IND-1').map((x) => x.status), ['superseded', 'superseded', 'superseded', 'current']);
    // the reviewer reads the claim and its receipt; neither can be edited into something else
    const shown = getClaim(root, 'IND-1', c.id);
    assert.equal(shown.actual, null);
    assert.equal(shown.asserted_by, 'tester');
    assert.equal(verifyReceipt(root, 'IND-1', shown.receipt).payload.fields.Reason__c, null);
    assert.deepEqual(dependenciesOf(root, 'IND-1', { kind: 'claim', id: c.id }).map((d) => d.kind).sort(), ['artifact', 'intent', 'receipt']);
    // through the command line the same rules hold
    const cli = (args, actor) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: root, env: { ...process.env, ORGTOMO_WORKSPACE: root, ...(actor ? { ORGTOMO_ACTOR: actor } : {}) } });
    const denied = cli(['claim', 'assert', 'IND-1', '--ac', 'AC1', '--subject', CASE, '--field', 'Reason__c', '--op', 'is_null', '--evidence', seen.evidence], 'builder');
    assert.equal(JSON.parse(denied.stderr).code, 'WRONG_ACTOR');
    const got = cli(['org', 'read', 'dev', 'Case', CASE, '--field', 'Subject,Reason__c', '--ticket', 'IND-1'], 'tester');
    assert.equal(got.status, 0, got.stderr);
    const made = cli(['claim', 'assert', 'IND-1', '--ac', 'AC2', '--subject', CASE, '--field', 'Subject', '--op', 'equals', '--expected', '"Printer on floor 2"', '--evidence', JSON.parse(got.stdout).evidence, '--org', 'dev'], 'tester');
    assert.equal(JSON.parse(made.stdout).outcome, 'PASS', made.stderr);
    assert.equal(JSON.parse(cli(['claim', 'status', 'IND-1']).stdout).find((a) => a.id === 'AC2').outcome, 'PASS');
  } finally { cleanup(ws); }
});

test('claims: a result that flips on the same build stays visible; a new build starts clean', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    const b = builtTicket(ws, 'FLP-1');
    b.deploy();
    const base = { acceptance: 'AC1', subject: CASE, field: 'Reason__c', operator: 'is_null', org: 'dev' };
    caseIs(ws, { Subject: 'x', Reason__c: 'Auto' });
    const bad = assertClaim(root, 'FLP-1', { ...base, receipt: read(ws, 'FLP-1').evidence }, { actor: 'tester' });
    caseIs(ws, { Subject: 'x', Reason__c: null });
    const good = assertClaim(root, 'FLP-1', { ...base, receipt: read(ws, 'FLP-1').evidence }, { actor: 'tester' });
    assert.deepEqual([bad.outcome, good.outcome], ['FAIL', 'PASS']);
    const st = acceptanceStatus(root, 'FLP-1').find((a) => a.id === 'AC1');
    assert.equal(st.outcome, 'FAIL', 'nothing changed between the two checks, so the failure still counts');
    assert.deepEqual(st.claims, [bad.id, good.id]);
    fs.appendFileSync(path.join(root, b.cls), '\n// the fix\n');
    b.deploy();
    const fixed = assertClaim(root, 'FLP-1', { ...base, receipt: read(ws, 'FLP-1').evidence }, { actor: 'tester' });
    assert.equal(fixed.outcome, 'PASS');
    assert.equal(acceptanceStatus(root, 'FLP-1').find((a) => a.id === 'AC1').outcome, 'PASS');
    assert.equal(getClaim(root, 'FLP-1', bad.id).outcome, 'FAIL', 'the old failure is still on record');
    assert.equal(getClaim(root, 'FLP-1', bad.id).status, 'superseded');
  } finally { cleanup(ws); }
});

test('claim-proof gate: a passing verdict needs the engine\'s own check for every acceptance criterion', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    runStoryTicket(ws, 'GTE-1', { until: 'build' });
    assert.equal(T.loadTicket(root, 'GTE-1').stage, 'test');
    const tr = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'GTE-1', actor: 'tester' });
    const rr = O.query(root, cfg, { org: 'dev', soql: "SELECT Id, Escalation_Reason__c FROM Case WHERE Subject = 'Orgtomo retest medium case' LIMIT 1", key: 'GTE-1', actor: 'tester' });
    const qa = (checks) => ({ key: 'GTE-1', org: 'dev', results: [{ test: 'T1', covers: ['AC1'], outcome: 'pass', proof: [tr.evidence], ...(checks ? { checks } : {}) }], regression: [{ name: 'CaseServiceTest.appliesEscalationInBulk', outcome: 'pass', evidence: tr.evidence }], repro_rerun: { outcome: 'fixed', proof: [rr.evidence] }, bulk: { tested: true, records: 200, proof: [tr.evidence] }, verdict: 'pass', failures: [], claims: [{ id: 'C1', text: 'CaseServiceTest passes in the org after the change.', proof: [tr.evidence] }] });
    const why = (r) => (r.failed || []).find((f) => f.id === 'claim-proof')?.details.join(' | ') || '';
    // 1. "pass" with no check by the engine
    writeOut(ws, 'GTE-1', '05-qa', qa());
    let r = T.submit(root, cfg, 'GTE-1', 'test', { actor: 'tester' });
    assert.equal(r.passed, false);
    assert.match(why(r), /AC1 has no check by the engine in dev/);
    // 2. the check exists and says FAIL: the verdict cannot be pass
    caseIs(ws, { Subject: 'x', Escalation_Reason__c: 'Auto' });
    const seen = O.observeRecord(root, cfg, { org: 'dev', object: 'Case', id: CASE, fields: ['Escalation_Reason__c'], key: 'GTE-1', actor: 'tester' });
    const bad = assertClaim(root, 'GTE-1', { acceptance: 'AC1', subject: CASE, field: 'Escalation_Reason__c', operator: 'is_null', receipt: seen.evidence, org: 'dev' }, { actor: 'tester' });
    assert.equal(bad.outcome, 'FAIL');
    writeOut(ws, 'GTE-1', '05-qa', qa([bad.id]));
    T.persist(root, { ...T.loadTicket(root, 'GTE-1'), stages: { ...T.loadTicket(root, 'GTE-1').stages, test: { status: 'pending', attempts: 0 } } });
    r = T.submit(root, cfg, 'GTE-1', 'test', { actor: 'tester' });
    assert.equal(r.passed, false);
    assert.match(why(r), new RegExp(`T1 is marked pass, but the engine's check ${bad.id} says FAIL \\(expected null, the org holds "Auto"\\)`));
    assert.match(why(r), new RegExp(`AC1: the engine's check failed \\(${bad.id}\\), so the verdict cannot be pass`));
    // the two failing checks of the reproduction were made before the build; they do not count against it
    assert.equal(acceptanceStatus(root, 'GTE-1').find((a) => a.id === 'AC1').earlier.length, 2);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ withdrawing conclusions

test('withdrawal: when a flow gets another active version, only the claims that rest on it are withdrawn', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    builtTicket(ws, 'WDR-1').deploy();
    caseIs(ws, { Subject: 'x', Reason__c: null, Priority: 'High' });
    const seen = read(ws, 'WDR-1', ['Subject', 'Reason__c', 'Priority']);
    const mk = (patch) => assertClaim(root, 'WDR-1', { subject: CASE, operator: 'is_null', field: 'Reason__c', receipt: seen.evidence, org: 'dev', ...patch }, { actor: 'tester' });
    const onFlow = mk({ acceptance: 'AC1', depends_on: ['Flow:Case_Before_Save', 'CustomField:Case.Reason__c'] });
    const onClass = mk({ acceptance: 'AC2', field: 'Priority', operator: 'equals', expected: 'High', depends_on: ['ApexClass:CaseService'] });
    assert.deepEqual([onFlow.outcome, onClass.outcome], ['PASS', 'PASS']);
    // a release pack rests on both claims
    addDependency(root, 'WDR-1', { kind: 'pack', id: 'uat' }, { kind: 'claim', id: onFlow.id });
    addDependency(root, 'WDR-1', { kind: 'pack', id: 'uat' }, { kind: 'claim', id: onClass.id });
    const r = invalidate(root, { kind: 'component', id: 'Flow:Case_Before_Save', reason: 'An admin activated version 22 of the flow.', complete: true });
    assert.deepEqual(r.revoked.map((c) => c.id), [onFlow.id]);
    assert.equal(r.kept, 1);
    const old = getClaim(root, 'WDR-1', onFlow.id);
    assert.equal(old.status, 'revoked');
    assert.equal(old.outcome, 'PASS', 'what was concluded then stays readable');
    assert.equal(old.revoked_reason, 'An admin activated version 22 of the flow.');
    assert.ok(old.revoked_at);
    assert.equal(getClaim(root, 'WDR-1', onClass.id).status, 'current');
    const st = acceptanceStatus(root, 'WDR-1');
    assert.deepEqual(st.map((a) => `${a.id}:${a.outcome}`), ['AC1:NONE', 'AC2:PASS']);
    assert.deepEqual(st[0].revoked, [onFlow.id]);
    assert.deepEqual(dependentsOf(root, { kind: 'claim', id: onFlow.id }).map((d) => `${d.kind}:${d.id}`), ['pack:uat'], 'what rested on the withdrawn claim can be found');
    // the same change again withdraws nothing new
    assert.deepEqual(invalidate(root, { kind: 'component', id: 'Flow:Case_Before_Save', reason: 'again', complete: true }).revoked, []);
    assert.throws(() => invalidate(root, { kind: 'component', id: 'Flow:X', reason: ' ' }), code('BAD_CLAIM'));
  } finally { cleanup(ws); }
});

test('withdrawal: when the reach of a change is not known, the whole affected area is withdrawn', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    builtTicket(ws, 'WDR-2').deploy();
    caseIs(ws, { Subject: 'x', Reason__c: null });
    const seen = read(ws, 'WDR-2');
    const tr = O.apexTest(root, ws.cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'WDR-2', actor: 'tester' });
    const tracked = assertClaim(root, 'WDR-2', { acceptance: 'AC1', subject: CASE, field: 'Reason__c', operator: 'is_null', receipt: seen.evidence, depends_on: ['CustomField:Account.Tier__c'] }, { actor: 'tester' });
    const untracked = assertClaim(root, 'WDR-2', { acceptance: 'AC2', subject: CASE, field: 'Subject', operator: 'not_null', receipt: seen.evidence }, { actor: 'tester' });
    const touching = assertClaim(root, 'WDR-2', { subject: 'CaseServiceTest', field: 'outcome', operator: 'equals', expected: 'pass', receipt: tr.evidence, depends_on: ['ApexClass:CaseService', 'ApexClass:InvoiceService'], critical: false }, { actor: 'tester' });
    const elsewhere = assertClaim(root, 'WDR-2', { subject: 'CaseServiceTest.appliesEscalationInBulk', field: 'outcome', operator: 'equals', expected: 'pass', receipt: tr.evidence, depends_on: ['ApexClass:InvoiceService'], critical: false }, { actor: 'tester' });
    // a managed package changed something around CaseService; nobody can say what depends on it
    const r = invalidate(root, { kind: 'component', id: 'ApexClass:CaseService', reason: 'A package upgrade replaced code around CaseService; what depends on it is not known.', complete: false, ticket: 'WDR-2' });
    const gone = r.revoked.map((c) => c.id).sort();
    assert.ok(gone.includes(touching.id), 'a claim that names the component');
    assert.ok(gone.includes(untracked.id), 'a claim that never said what it depends on');
    assert.ok(gone.includes(elsewhere.id), 'a claim whose subject is in the same area');
    assert.ok(!gone.includes(tracked.id), 'a claim that declared its dependencies, and they are elsewhere, is kept');
    assert.equal(getClaim(root, 'WDR-2', tracked.id).status, 'current');
  } finally { cleanup(ws); }
});

test('withdrawal: an adopted change of the requirement withdraws the checks of the changed criteria and sends the work back to the plan', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    runStoryTicket(ws, 'REQ-1', { until: 'test' });
    assert.equal(T.loadTicket(root, 'REQ-1').stage, 'review');
    // the test stage left one passing check for every case of the matrix, and one more for the failure of the
    // reproduction, looked at again on the new build: that one takes the place of the two failing checks from before
    const rows = deriveMatrix(root, cfg, 'REQ-1').rows;
    const before = listClaims(root, 'REQ-1', { current: true }).filter((c) => c.outcome === 'PASS');
    assert.equal(before.length, rows.length + 1);
    assert.equal(listClaims(root, 'REQ-1', { current: true }).length, rows.length + 1);
    assert.equal(listClaims(root, 'REQ-1').filter((c) => c.outcome === 'FAIL' && c.status === 'superseded').length, 2, 'the red checks stay in the record');
    assert.deepEqual(dependenciesOf(root, 'REQ-1', { kind: 'claim', id: before[0].id }).map((d) => d.kind).sort(), ['artifact', 'intent', 'receipt']);
    assert.throws(() => T.requirementChanged(root, cfg, 'REQ-1', { acceptance: ['AC1'], reason: ' ' }), /Say what changed/);
    const r = T.requirementChanged(root, cfg, 'REQ-1', { changes: { set: [{ id: 'AC1', text: 'High and Urgent priority cases get reason Auto.' }] }, reason: 'High and Urgent cases both get the reason now.', by: 'product owner' });
    assert.equal(r.intent.rev, 2, 'the new text is a new revision of the requirement');
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws.L.ticketDir('REQ-1'), '01-understanding.json'), 'utf8')).acceptance_criteria[0].text, 'High and Urgent priority cases get reason Auto.');
    assert.ok(r.checks_withdrawn.includes(before[0].id));
    assert.equal(r.checks_withdrawn.length, rows.filter((x) => x.acceptance === 'AC1').length + 1, 'every standing check of the changed criterion');
    assert.ok(rows.some((x) => !x.acceptance), 'a case that belongs to no single criterion (bulk) keeps its check');
    assert.equal(r.stage, 'plan');
    assert.deepEqual(r.stages_reset, ['plan', 'build', 'test'], 'every stage that had started from the plan on');
    const t = T.loadTicket(root, 'REQ-1');
    assert.equal(t.requirement_rev, 2);
    assert.equal(t.stages.plan.approved, undefined, 'the approval of the old plan does not carry over');
    assert.equal(t.stages.plan.invalidated_by, 'requirement change');
    assert.equal(getClaim(root, 'REQ-1', before[0].id).status, 'revoked');
    assert.match(getClaim(root, 'REQ-1', before[0].id).revoked_reason, /The requirement changed: High and Urgent/);
    assert.equal(acceptanceStatus(root, 'REQ-1').find((a) => a.id === 'AC1').outcome, 'NONE');
    assert.match(fs.readFileSync(path.join(ws.L.ticketDir('REQ-1'), 'updates.md'), 'utf8'), /the requirement changed \(revision 2\)[\s\S]*Earlier approvals were given for the old text and do not carry over/);
    assert.equal(T.next(root, cfg, 'REQ-1').do.at(-1).who, 'planner');
    // a change without its new wording goes back to the Analyst, who works it in
    const r2 = T.requirementChanged(root, cfg, 'REQ-1', { acceptance: ['AC1'], reason: 'The owner wants closed cases left out; wording to follow.' });
    assert.equal(r2.stage, 'understand');
    assert.equal(T.loadTicket(root, 'REQ-1').requirement_rev, 3);
  } finally { cleanup(ws); }
});

test('withdrawal: work from before the upgrade keeps its history and certifies nothing new', () => {
  const ws = makeV3Workspace();
  try {
    M.apply(ws.root);
    const tests = listEvidence(ws.root, 'DONE-1').filter((e) => e.kind === 'apex-test');
    assert.ok(tests.length > 0);
    assert.equal(verifyReceipt(ws.root, 'DONE-1', tests[0].id).ok, true, 'the old receipt can still be read');
    const c = assertClaim(ws.root, 'DONE-1', { acceptance: 'AC1', subject: 'CaseServiceTest.appliesEscalationInBulk', field: 'outcome', operator: 'equals', expected: 'pass', receipt: tests[0].id }, { actor: 'tester' });
    assert.equal(c.outcome, 'HOLD');
    assert.match(c.reasons.join(' '), /recorded by Orgtomo 0\.3/);
    assert.equal(c.scope.receipt_origin, 'v3');
    assert.deepEqual(listClaims(ws.root, 'WAIT-2'), [], 'no claim was made up for old tickets');
    assert.equal(T.loadTicket(ws.root, 'DONE-1').status, 'done', 'what was done stays done');
  } finally { cleanupV3(ws); }
});


test('receipts: evidence belongs to a ticket that exists; a key that is a typo, another letter case or a path gets no receipt and no folder', () => {
  const ws = makeWorkspace();
  const { root } = ws;
  try {
    T.openTicket(root, ws.cfg, { key: 'KEY-1' });
    const first = O.query(root, ws.cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'KEY-1', actor: 'tester' });
    const payload = path.join(ws.L.ticketDir('KEY-1'), 'evidence', `${first.evidence}.json`);
    const before = fs.readFileSync(payload, 'utf8');
    const outside = path.join(root, '..', `escape-${path.basename(root)}`);
    const folders = () => fs.readdirSync(path.join(root, 'vault', 'tickets')).sort();
    const seen = folders();
    for (const [key, code] of [['NOPE-9', 'NO_TICKET'], ['key-1', 'BAD_KEY'], ['Key-1', 'BAD_KEY'], ['../x', 'BAD_KEY'], [`../../../escape-${path.basename(root)}`, 'BAD_KEY'], ['KEY-1/../KEY-2', 'BAD_KEY'], ['', 'BAD_KEY']]) {
      assert.throws(() => addEvidence(root, key, { kind: 'soql', org: 'dev', actor: 'tester', summary: 'x', payload: { records: [] } }), (e) => e.code === code, `${JSON.stringify(key)} -> ${code}`);
    }
    // through the org layer the read may happen, and nothing is kept for a ticket that is not one
    for (const key of ['NOPE-9', 'key-1', '../x']) assert.throws(() => O.query(root, ws.cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key, actor: 'tester' }), (e) => ['NO_TICKET', 'BAD_KEY'].includes(e.code), key);
    assert.deepEqual(folders(), seen, 'no folder was made for a ticket that does not exist');
    assert.ok(!fs.existsSync(outside) && !fs.existsSync(path.join(root, 'vault', 'x')), 'nothing was written outside the tickets folder');
    assert.equal(fs.readFileSync(payload, 'utf8'), before, 'the saved result of the real ticket was not touched');
    assert.equal(verifyReceipt(root, 'KEY-1', first.evidence).ok, true);
    assert.deepEqual(listReceipts(root, 'NOPE-9'), []);
    // a folder is named by a ticket key only
    for (const bad of ['../x', 'key-1', 'KEY-1/..', 'KEY 1', null]) assert.throws(() => ws.L.ticketDir(bad), (e) => e.code === 'BAD_KEY', String(bad));
  } finally { cleanup(ws); }
});
