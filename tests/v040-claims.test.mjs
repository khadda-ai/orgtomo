// 0.4 claims, the strict rules: what a receipt must really hold before the
// engine answers PASS or FAIL, and what happens to a PASS when the receipt
// behind it is no longer the one that was recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeWorkspace, cleanup, fakeState } from './helpers.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import { addEvidence } from '../engine/lib/evidence.js';
import { assertClaim, acceptanceStatus } from '../engine/lib/claims.js';

const CASE = '500000000000007AAA';
const stateOf = (ws) => JSON.parse(fs.readFileSync(ws.stateFile, 'utf8'));
/** What the org answers for the one synthetic case of these tests. */
const caseIs = (ws, fields) => fakeState(ws, { queries: { ...stateOf(ws).queries, [`FROM Case WHERE Id = '${CASE}'`]: [{ attributes: { type: 'Case' }, Id: CASE, ...fields }] } });
const read = (ws, key, fields = ['Subject', 'Status'], opts = {}) => O.observeRecord(ws.root, ws.cfg, { org: 'dev', object: 'Case', id: CASE, fields, key, actor: 'tester', ...opts });
/** A ticket with two acceptance criteria and a real build in dev, so that "this build" means something. */
function builtTicket(ws, key) {
  const { root, cfg } = ws;
  T.openTicket(root, cfg, { key });
  T.importTicket(root, cfg, key, { title: 'A Subject-only edit must not change the status', type: 'bug', description: 'Editing only the Subject of a case closes it.', acceptance_criteria: [{ id: 'AC1', text: 'The status stays as it was on a Subject-only edit.' }, { id: 'AC2', text: 'The new subject is saved.' }], source: { tool: 'test', fetched_at: '2026-11-19T10:00:00Z' } });
  T.persist(root, { ...T.loadTicket(root, key), stage: 'build' });
  const cls = 'source/dev/force-app/main/default/classes/CaseService.cls';
  O.backup(root, cfg, { key, refs: ['ApexClass:CaseService'], actor: 'baseline' });
  O.deploy(root, cfg, { key, paths: [cls], actor: 'builder', ticket: T.loadTicket(root, key) });
}
const claim = (ws, key, c) => assertClaim(ws.root, key, { org: 'dev', ...c }, { actor: 'tester' });

// ------------------------------------------------------------------ two readings

test('claims: "changed" and "unchanged" compare two readings; a receipt that holds one reading is a hold', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'TWO-1');
    caseIs(ws, { Subject: 'Printer', Status: 'Closed' });
    const hold = (c, re) => { const x = claim(ws, 'TWO-1', c); assert.equal(x.outcome, 'HOLD', `${c.operator} on ${c.receipt}: ${JSON.stringify(x.actual)}`); assert.match(x.reasons.join(' | '), re); assert.equal(x.actual, undefined, 'no value is taken from one reading'); };
    // a row of a query: one reading
    const q = O.query(ws.root, ws.cfg, { org: 'dev', soql: `SELECT Id, Status FROM Case WHERE Id = '${CASE}' LIMIT 1`, key: 'TWO-1', actor: 'tester' });
    hold({ acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'unchanged', receipt: q.evidence }, /a query result holds one reading, and "unchanged" compares two/);
    hold({ subject: CASE, field: 'Status', operator: 'changed', receipt: q.evidence, critical: false }, /one reading, and "changed" compares two/);
    assert.equal(acceptanceStatus(ws.root, 'TWO-1', { org: 'dev' }).find((a) => a.id === 'AC1').outcome, 'HOLD', 'the criterion is not passed by it');
    // a record read made without an earlier read
    const once = read(ws, 'TWO-1');
    hold({ acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'unchanged', receipt: once.evidence }, /no earlier value of Status: it holds one reading/);
    hold({ subject: CASE, field: 'Status', operator: 'changed', receipt: once.evidence, critical: false }, /one reading/);
    // a test run and a stored result of another kind have no earlier value either
    const run = O.apexTest(ws.root, ws.cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'TWO-1', actor: 'tester' });
    hold({ subject: 'CaseServiceTest.appliesEscalationInBulk', field: 'outcome', operator: 'unchanged', receipt: run.evidence, critical: false }, /one reading/);
    const flow = addEvidence(ws.root, 'TWO-1', { kind: 'flow-version', org: 'dev', actor: 'tester', summary: 'Case_Before_Save is at version 3', payload: { subject: 'Flow:Case_Before_Save', VersionNumber: 3 } });
    hold({ subject: 'Flow:Case_Before_Save', field: 'VersionNumber', operator: 'unchanged', receipt: flow.id, critical: false }, /one reading/);
    // an empty value read once is not "changed" and not "unchanged" either
    caseIs(ws, { Subject: 'Printer', Status: null });
    hold({ acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'unchanged', receipt: read(ws, 'TWO-1').evidence }, /one reading/);
    // the right way: read, act, read again with the earlier read named
    caseIs(ws, { Subject: 'Printer', Status: 'New' });
    const before = read(ws, 'TWO-1');
    caseIs(ws, { Subject: 'Printer on floor 2', Status: 'New' });
    const after = read(ws, 'TWO-1', ['Subject', 'Status'], { before: before.evidence });
    const same = claim(ws, 'TWO-1', { acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'unchanged', receipt: after.evidence });
    assert.deepEqual([same.outcome, same.actual], ['PASS', { before: 'New', after: 'New' }]);
    assert.equal(claim(ws, 'TWO-1', { acceptance: 'AC2', subject: CASE, field: 'Subject', operator: 'changed', receipt: after.evidence }).outcome, 'PASS');
    assert.equal(claim(ws, 'TWO-1', { subject: CASE, field: 'Subject', operator: 'unchanged', receipt: after.evidence, critical: false }).outcome, 'FAIL', 'two readings that differ are a real failure of "unchanged"');
    assert.deepEqual(acceptanceStatus(ws.root, 'TWO-1', { org: 'dev' }).map((a) => `${a.id}:${a.outcome}`), ['AC1:PASS', 'AC2:PASS'], 'the hold is replaced by the check made the right way');
  } finally { cleanup(ws); }
});
