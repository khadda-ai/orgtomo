// 0.4 claims, the strict rules: what a receipt must really hold before the
// engine answers PASS or FAIL, and what happens to a PASS when the receipt
// behind it is no longer the one that was recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, fakeState, HERE } from './helpers.mjs';
import { driver, TARGET_CASE } from './fixtures/delivery.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import * as R from '../engine/lib/retention.js';
import { addEvidence, listEvidence } from '../engine/lib/evidence.js';
import { evidenceDir } from '../engine/lib/receipts.js';
import { assertClaim, acceptanceStatus, dependenciesOf, queryShape, claimStands, getClaim, settleFlake, freshness } from '../engine/lib/claims.js';
import { closeStore } from '../engine/lib/store.js';

const CLI = path.join(HERE, '..', 'engine', 'cli.js');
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

// ------------------------------------------------------------------ a claim says what it expects

test('claims: a comparison names the value it expects; an empty text to look for is refused', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'EXP-1');
    caseIs(ws, { Subject: 'Printer', Status: null });
    const seen = read(ws, 'EXP-1');
    const refused = (c, re) => assert.throws(() => claim(ws, 'EXP-1', { subject: CASE, receipt: seen.evidence, ...c }), (e) => e.code === 'BAD_CLAIM' && re.test(e.message), JSON.stringify(c));
    // "equals" with nothing to compare with would pass on every empty field
    refused({ acceptance: 'AC1', field: 'Status', operator: 'equals' }, /"equals" compares with an expected value, and none was given.*is_null/);
    for (const operator of ['not_equals', 'contains', 'not_contains', 'in', 'gte', 'lte']) refused({ field: 'Subject', operator }, /expected value, and none was given/);
    // an empty text is part of every text
    refused({ acceptance: 'AC2', field: 'Subject', operator: 'contains', expected: '' }, /"contains" needs a text to look for/);
    refused({ field: 'Subject', operator: 'not_contains', expected: '' }, /"not_contains" needs a text to look for/);
    refused({ field: 'Subject', operator: 'contains', expected: null }, /needs a text to look for/);
    // a list for "in", a number for the comparisons of size
    refused({ field: 'Subject', operator: 'in', expected: 'Printer' }, /"in" needs a list/);
    refused({ field: 'Subject', operator: 'in', expected: [] }, /"in" needs a list/);
    refused({ field: 'Subject', operator: 'gte', expected: 'many' }, /"gte" needs a number/);
    refused({ field: 'Subject', operator: 'lte', expected: null }, /"lte" needs a number/);
    // nothing was stored for a claim that was refused
    assert.deepEqual(acceptanceStatus(ws.root, 'EXP-1', { org: 'dev' }).map((a) => `${a.id}:${a.outcome}`), ['AC1:NONE', 'AC2:NONE']);
    // the same checks, said in full
    const empty = claim(ws, 'EXP-1', { acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'equals', expected: null, receipt: seen.evidence });
    assert.deepEqual([empty.outcome, empty.expected, empty.actual], ['PASS', null, null], 'an expected value of null is a value');
    assert.equal(claim(ws, 'EXP-1', { subject: CASE, field: 'Status', operator: 'is_null', receipt: seen.evidence, critical: false }).outcome, 'PASS');
    assert.equal(claim(ws, 'EXP-1', { acceptance: 'AC2', subject: CASE, field: 'Subject', operator: 'contains', expected: 'Print', receipt: seen.evidence }).outcome, 'PASS');
    assert.equal(claim(ws, 'EXP-1', { subject: CASE, field: 'Subject', operator: 'contains', expected: 'Scanner', receipt: seen.evidence, critical: false }).outcome, 'FAIL');
    assert.equal(claim(ws, 'EXP-1', { subject: CASE, field: 'Subject', operator: 'in', expected: ['Printer', 'Scanner'], receipt: seen.evidence, critical: false }).outcome, 'PASS');
  } finally { cleanup(ws); }
});

test('claim assert on the command line: --expected is asked for, and nothing is stored without it', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'EXP-2');
    caseIs(ws, { Subject: 'Printer', Status: null });
    const seen = read(ws, 'EXP-2');
    closeStore(ws.root);
    const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ws.root, env: { ...process.env, ORGTOMO_WORKSPACE: ws.root, ORGTOMO_ACTOR: 'tester' } });
    const base = ['claim', 'assert', 'EXP-2', '--ac', 'AC1', '--subject', CASE, '--evidence', seen.evidence, '--org', 'dev'];
    const none = cli([...base, '--field', 'Status', '--op', 'equals']);
    assert.equal(none.status, 2, none.stdout);
    assert.deepEqual([JSON.parse(none.stderr).code, /--expected/.test(JSON.parse(none.stderr).error)], ['BAD_CLAIM', true]);
    const blank = cli([...base, '--field', 'Subject', '--op', 'contains', '--expected', '']);
    assert.equal(JSON.parse(blank.stderr).code, 'BAD_CLAIM', blank.stdout);
    assert.deepEqual(JSON.parse(cli(['claim', 'list', 'EXP-2']).stdout), [], 'a refused claim leaves no record');
    const ok = cli([...base, '--field', 'Status', '--op', 'equals', '--expected', 'null']);
    assert.equal(JSON.parse(ok.stdout).outcome, 'PASS', ok.stderr);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ counting rows

const MEDIUM = "FROM Case WHERE Priority = 'Medium'";
const twoMedium = [{ attributes: { type: 'Case' }, Id: '500000000000001AAA' }, { attributes: { type: 'Case' }, Id: '500000000000002AAA' }];
const ask = (ws, key, soql, more = {}) => O.query(ws.root, ws.cfg, { org: 'dev', soql, key, actor: 'tester', ...more });
const held = (x, re) => { assert.equal(x.outcome, 'HOLD', `${x.id}: ${JSON.stringify([x.actual, x.reasons])}`); assert.match(x.reasons.join(' | '), re); assert.equal(x.actual, undefined, 'a hold takes no value from the receipt'); return x; };

test('count claims: the claim says what was counted, and the receipt has to be exactly that query', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'CNT-1');
    fakeState(ws, { queries: { [MEDIUM]: twoMedium, "FROM Case c WHERE Priority = 'Medium'": twoMedium, "FROM Case USING SCOPE mine WHERE Priority = 'Medium'": twoMedium } });
    const two = ask(ws, 'CNT-1', "SELECT Id FROM Case WHERE Priority = 'Medium' LIMIT 50");
    assert.equal(two.total, 2);
    const count = (c) => claim(ws, 'CNT-1', { operator: 'count_equals', expected: 2, receipt: two.evidence, critical: false, ...c });
    // "some query returned 2 rows" is not a claim: it has to say which rows
    for (const subject of ['query', 'query:', 'Case', CASE]) assert.throws(() => count({ subject }), (e) => e.code === 'BAD_CLAIM' && /A count claim says what was counted: --subject query:<Object>/.test(e.message), subject);
    assert.throws(() => claim(ws, 'CNT-1', { subject: CASE, field: 'Status', operator: 'is_null', where: "Priority = 'Medium'", receipt: two.evidence }), (e) => e.code === 'BAD_CLAIM' && /--where belongs to a count/.test(e.message));
    // the object and the filter of the claim are the object and the filter of the query
    const ok = count({ acceptance: 'AC1', subject: 'query:Case', where: "Priority = 'Medium'", critical: true });
    assert.deepEqual([ok.outcome, ok.actual, ok.subject, ok.field], ['PASS', 2, 'query:Case', "Priority = 'Medium'"]);
    assert.deepEqual(ok.scope.query, { object: 'Case', where: "Priority = 'Medium'", limit: 50 });
    assert.equal(count({ subject: 'query:case', where: "priority  =  'Medium'" }).outcome, 'PASS', 'letter case and spacing of the query text do not matter');
    assert.deepEqual([count({ subject: 'query:Case', where: "Priority = 'Medium'", expected: 3 }).outcome, count({ subject: 'query:Case', where: "Priority = 'Medium'", operator: 'count_gte', expected: 2 }).outcome], ['FAIL', 'PASS']);
    // a sound receipt about something else
    held(count({ subject: 'query:Account', where: "Priority = 'Medium'" }), /is about query:Case, .*not about query:Account/);
    held(count({ subject: 'query:Case', where: "Priority = 'High'" }), /counts Case rows where "Priority = 'Medium'", the claim is about rows where "Priority = 'High'"/);
    held(count({ subject: 'query:Case' }), /counts Case rows where "Priority = 'Medium'", and the claim names no filter/);
    held(count({ subject: 'query:Case', where: 'Priority != null', receipt: ask(ws, 'CNT-1', 'SELECT Id FROM Case LIMIT 50').evidence, expected: 1 }), /has no filter, the claim is about Case rows where "Priority != null"/);
    // a narrower query does not count what the claim says, also when the claim's words are inside it
    const narrow = ask(ws, 'CNT-1', "SELECT Id FROM Case WHERE Priority = 'Medium' AND Status = 'Closed' LIMIT 50");
    held(count({ subject: 'query:Case', where: "Priority = 'Medium'", receipt: narrow.evidence }), /the claim is about rows where "Priority = 'Medium'"/);
    // words inside a text or inside a sub-query are not parts of the query
    const tricky = ask(ws, 'CNT-1', "SELECT Id, (SELECT Id FROM Contacts LIMIT 1) FROM Case WHERE Priority = 'Medium' AND Subject != 'from Account where x limit 1' ORDER BY Id LIMIT 50");
    assert.equal(count({ subject: 'query:Case', where: "Priority = 'Medium' AND Subject != 'from Account where x limit 1'", receipt: tricky.evidence }).outcome, 'PASS');
    // the total of a query that groups or sums is the number of result lines, not of records
    const summed = ask(ws, 'CNT-1', "SELECT COUNT(Id) FROM Case WHERE Priority = 'Medium'");
    held(count({ subject: 'query:Case', where: "Priority = 'Medium'", receipt: summed.evidence }), /groups or sums its rows/);
    const grouped = ask(ws, 'CNT-1', "SELECT Status FROM Case WHERE Priority = 'Medium' GROUP\n      BY Status LIMIT 50");
    held(count({ subject: 'query:Case', where: "Priority = 'Medium'", receipt: grouped.evidence }), /groups or sums its rows/);
    // a part of the query that changes which rows come back, and that the claim cannot name
    for (const [soql, re] of [["SELECT Id FROM Case USING SCOPE mine WHERE Priority = 'Medium' LIMIT 50", /also narrows its rows with "USING SCOPE mine"/], ["SELECT Id FROM Case WHERE Priority = 'Medium' LIMIT 50 OFFSET 10", /also narrows its rows with "OFFSET 10"/]]) held(count({ subject: 'query:Case', where: "Priority = 'Medium'", receipt: ask(ws, 'CNT-1', soql).evidence }), re);
    assert.equal(count({ subject: 'query:Case', where: "Priority = 'Medium'", receipt: ask(ws, 'CNT-1', "SELECT Id FROM Case c WHERE Priority = 'Medium' WITH SECURITY_ENFORCED LIMIT 50").evidence }).outcome, 'PASS', 'an alias and a security clause do not change what is counted');
    const counted = ask(ws, 'CNT-1', "SELECT COUNT() FROM Case WHERE Priority = 'Medium'");
    assert.equal(count({ subject: 'query:Case', where: "Priority = 'Medium'", receipt: counted.evidence }).outcome, 'PASS');
    assert.deepEqual(acceptanceStatus(ws.root, 'CNT-1', { org: 'dev' }).map((a) => `${a.id}:${a.outcome}`), ['AC1:PASS', 'AC2:NONE']);
  } finally { cleanup(ws); }
});

test('count claims: the object, the filter and the LIMIT are read from the query text the engine sent', () => {
  const shape = (q) => { const x = queryShape(q); return x && [x.object, x.where, x.limit, x.counts_rows, x.other]; };
  assert.deepEqual(shape("SELECT Id FROM Case WHERE Priority = 'Medium' LIMIT 5"), ['Case', "Priority = 'Medium'", 5, true, null]);
  assert.deepEqual(shape('select id from case limit 1'), ['case', null, 1, true, null]);
  assert.deepEqual(shape('SELECT COUNT() FROM Case'), ['Case', null, null, true, null]);
  assert.deepEqual(shape("SELECT Id FROM Order WHERE Status = 'Draft' ORDER BY CreatedDate DESC LIMIT 20"), ['Order', "Status = 'Draft'", 20, true, null], 'an object called Order is not the start of ORDER BY');
  assert.deepEqual(shape("SELECT Id FROM Group WHERE Type = 'Queue' LIMIT 3"), ['Group', "Type = 'Queue'", 3, true, null]);
  assert.deepEqual(shape("SELECT Id, Limit__c, (SELECT Id FROM Cases WHERE IsClosed = false LIMIT 2) FROM Account WHERE Id IN (SELECT AccountId FROM Case WHERE Origin = 'Web' LIMIT 9) AND Name != 'It''s from here where limit 1' LIMIT 7"), ['Account', "Id IN (SELECT AccountId FROM Case WHERE Origin = 'Web' LIMIT 9) AND Name != 'It''s from here where limit 1'", 7, true, null]);
  assert.deepEqual(shape("SELECT Id FROM Case WHERE Subject = 'a \\' limit 1 from x' LIMIT 4"), ['Case', "Subject = 'a \\' limit 1 from x'", 4, true, null], 'a quote with a backslash before it does not end the text');
  assert.deepEqual(shape('SELECT Status, COUNT(Id) n FROM Case GROUP BY Status LIMIT 5'), ['Case', null, 5, false, null]);
  assert.deepEqual(shape('SELECT MAX(CreatedDate) FROM Case'), ['Case', null, null, false, null]);
  for (const q of ['', 'UPDATE Case SET x = 1', 'SELECT Id', 'SELECT Id FROM (', "FIND {x} IN ALL FIELDS"]) assert.equal(queryShape(q), null, q);
});

test('count claims: a result that reached its LIMIT may be cut; it shows "at least", never "exactly"', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'CNT-2');
    fakeState(ws, { queries: { [MEDIUM]: twoMedium } });
    const about = { subject: 'query:Case', where: "Priority = 'Medium'" };
    const cut = ask(ws, 'CNT-2', "SELECT Id FROM Case WHERE Priority = 'Medium' LIMIT 2");
    assert.equal(cut.total, 2);
    held(claim(ws, 'CNT-2', { acceptance: 'AC1', ...about, operator: 'count_equals', expected: 2, receipt: cut.evidence }), /stopped at its LIMIT of 2, so the result may be cut.*SELECT COUNT\(\) FROM Case WHERE Priority = 'Medium'/);
    assert.equal(acceptanceStatus(ws.root, 'CNT-2', { org: 'dev' }).find((a) => a.id === 'AC1').outcome, 'HOLD');
    // "at least 2" is shown by two rows, cut or not; "at least 3" is not shown and not refuted
    assert.equal(claim(ws, 'CNT-2', { ...about, operator: 'count_gte', expected: 2, receipt: cut.evidence, critical: false }).outcome, 'PASS');
    held(claim(ws, 'CNT-2', { ...about, operator: 'count_gte', expected: 3, receipt: cut.evidence, critical: false }), /stopped at its LIMIT of 2/);
    // the same rows under a LIMIT they do not reach are an exact count
    const whole = ask(ws, 'CNT-2', "SELECT Id FROM Case WHERE Priority = 'Medium' LIMIT 3");
    const exact = claim(ws, 'CNT-2', { acceptance: 'AC1', ...about, operator: 'count_equals', expected: 2, receipt: whole.evidence });
    assert.deepEqual([exact.outcome, exact.actual], ['PASS', 2]);
    assert.equal(acceptanceStatus(ws.root, 'CNT-2', { org: 'dev' }).find((a) => a.id === 'AC1').outcome, 'PASS');
  } finally { cleanup(ws); }
});

test('count claims: zero rows need a control: a query on the same object in the same org that does find rows', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'CNT-3');
    fakeState(ws, { queries: { "FROM Case WHERE Priority = 'Urgent'": [], 'FROM Account WHERE Name': [], 'FROM Case WHERE IsClosed': [] } });
    const about = { acceptance: 'AC1', subject: 'query:Case', where: "Priority = 'Urgent'", operator: 'count_equals', expected: 0 };
    const zero = ask(ws, 'CNT-3', "SELECT Id FROM Case WHERE Priority = 'Urgent' LIMIT 5");
    assert.equal(zero.total, 0);
    // a query about something else that matches nothing is not "there are no such cases"
    const other = ask(ws, 'CNT-3', "SELECT Id FROM Account WHERE Name = 'no such account' LIMIT 5");
    held(claim(ws, 'CNT-3', { ...about, receipt: other.evidence }), /is about query:Account, not about query:Case/);
    held(claim(ws, 'CNT-3', { ...about, subject: 'query:Account', where: "Name = 'no such account'", receipt: other.evidence, acceptance: undefined, critical: false }), /found no Account rows, and the claim names no control/);
    // the right query, and still: zero by itself shows nothing
    held(claim(ws, 'CNT-3', { ...about, receipt: zero.evidence }), /found no Case rows, and the claim names no control.*--control <E###>/);
    assert.equal(acceptanceStatus(ws.root, 'CNT-3', { org: 'dev' }).find((a) => a.id === 'AC1').outcome, 'HOLD');
    // a zero is not a failure either: "at least one" is not refuted by a query nobody showed to work
    held(claim(ws, 'CNT-3', { ...about, operator: 'count_gte', expected: 1, receipt: zero.evidence, acceptance: undefined, critical: false }), /names no control/);
    // controls that show nothing
    const withControl = (control, more = {}) => claim(ws, 'CNT-3', { ...about, receipt: zero.evidence, control, ...more });
    const accounts = ask(ws, 'CNT-3', 'SELECT Id FROM Account LIMIT 1');
    const empty = ask(ws, 'CNT-3', 'SELECT Id FROM Case WHERE IsClosed = true LIMIT 5');
    const summed = ask(ws, 'CNT-3', 'SELECT COUNT(Id) FROM Case');
    const inUat = O.query(ws.root, ws.cfg, { org: 'uat', soql: 'SELECT Id FROM Case LIMIT 1', key: 'CNT-3', actor: 'tester' });
    const byBuilder = ask(ws, 'CNT-3', 'SELECT Id FROM Case LIMIT 1', { actor: 'builder' });
    caseIs(ws, { Subject: 'Printer', Status: 'New' });
    const aRead = read(ws, 'CNT-3');
    held(withControl(accounts.evidence), /the control E\d+ reads Account, the count is about Case/);
    held(withControl(empty.evidence), /the control E\d+ found no rows either/);
    held(withControl(zero.evidence), /the control E\d+ found no rows either/);
    held(withControl(summed.evidence), /the control E\d+ groups or sums its rows/);
    held(withControl(inUat.evidence), /the control E\d+ is from "uat", the count is from "dev"/);
    held(withControl(byBuilder.evidence), /the control E\d+ was produced by the builder/);
    held(withControl(aRead.evidence), /the control E\d+ is "record-read" evidence, not a query/);
    held(withControl('E777'), /the control E777 cannot be used: E777 is not in the ledger/);
    assert.throws(() => withControl('the query above'), (e) => e.code === 'BAD_CLAIM' && /--control E###/.test(e.message));
    assert.throws(() => claim(ws, 'CNT-3', { subject: CASE, field: 'Status', operator: 'not_null', receipt: aRead.evidence, control: accounts.evidence }), (e) => e.code === 'BAD_CLAIM' && /--control belongs to a count/.test(e.message));
    // the control that does: Case rows exist and can be read in dev
    const cases = ask(ws, 'CNT-3', 'SELECT Id FROM Case LIMIT 1');
    assert.equal(cases.total, 1);
    const pass = withControl(cases.evidence);
    assert.deepEqual([pass.outcome, pass.actual, pass.scope.control], ['PASS', 0, cases.evidence]);
    assert.deepEqual(dependenciesOf(ws.root, 'CNT-3', { kind: 'claim', id: pass.id }).filter((d) => d.kind === 'receipt').map((d) => d.id).sort(), [zero.evidence, cases.evidence].sort(), 'the claim rests on both receipts');
    assert.equal(acceptanceStatus(ws.root, 'CNT-3', { org: 'dev' }).find((a) => a.id === 'AC1').outcome, 'PASS');
    // with a control the zero is an observation, so an expectation of more is a real failure
    assert.equal(claim(ws, 'CNT-3', { ...about, operator: 'count_gte', expected: 1, receipt: zero.evidence, control: cases.evidence, acceptance: undefined, critical: false }).outcome, 'FAIL');
    // a control from before the current build says nothing about the org as it is now
    fs.appendFileSync(path.join(ws.root, 'source/dev/force-app/main/default/classes/CaseService.cls'), '\n// second build\n');
    O.deploy(ws.root, ws.cfg, { key: 'CNT-3', paths: ['source/dev/force-app/main/default/classes/CaseService.cls'], actor: 'builder', ticket: T.loadTicket(ws.root, 'CNT-3') });
    const zeroAgain = ask(ws, 'CNT-3', "SELECT Id FROM Case WHERE Priority = 'Urgent' LIMIT 5");
    held(claim(ws, 'CNT-3', { ...about, receipt: zeroAgain.evidence, control: cases.evidence }), /the control E\d+ is older than the current build/);
  } finally { cleanup(ws); }
});

test('claim assert on the command line: a count names its object, its filter and, for zero, its control', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'CNT-4');
    fakeState(ws, { queries: { "FROM Case WHERE Priority = 'Urgent'": [] } });
    const zero = ask(ws, 'CNT-4', "SELECT Id FROM Case WHERE Priority = 'Urgent' LIMIT 5");
    const cases = ask(ws, 'CNT-4', 'SELECT Id FROM Case LIMIT 1');
    closeStore(ws.root);
    const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ws.root, env: { ...process.env, ORGTOMO_WORKSPACE: ws.root, ORGTOMO_ACTOR: 'tester' } });
    const base = ['claim', 'assert', 'CNT-4', '--ac', 'AC1', '--op', 'count_equals', '--expected', '0', '--evidence', zero.evidence, '--org', 'dev'];
    const bare = cli([...base, '--subject', 'query']);
    assert.deepEqual([bare.status, JSON.parse(bare.stderr).code], [2, 'BAD_CLAIM'], bare.stdout);
    const noControl = JSON.parse(cli([...base, '--subject', 'query:Case', '--where', "Priority = 'Urgent'"]).stdout);
    assert.equal(noControl.outcome, 'HOLD');
    assert.match(noControl.reasons.join(' '), /names no control/);
    const done = cli([...base, '--subject', 'query:Case', '--where', "Priority = 'Urgent'", '--control', cases.evidence]);
    assert.equal(JSON.parse(done.stdout).outcome, 'PASS', done.stderr);
    const listed = JSON.parse(cli(['claim', 'list', 'CNT-4', '--current']).stdout);
    assert.deepEqual(listed.map((c) => [c.subject, c.field, c.operator, c.expected, c.actual, c.outcome, c.control]), [['query:Case', "Priority = 'Urgent'", 'count_equals', 0, 0, 'PASS', cases.evidence]]);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ a test run that did not complete

test('claims: a test run that did not complete does not show how a whole class ended', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'RUN-1');
    const two = [{ name: 'CaseServiceTest.keepsReason', outcome: 'pass' }, { name: 'CaseServiceTest.setsReason', outcome: 'pass' }];
    const run = (payload, ok) => addEvidence(ws.root, 'RUN-1', { kind: 'apex-test', org: 'dev', actor: 'tester', ok, command: 'apex test CaseServiceTest', summary: `${payload.methods.filter((m) => m.outcome === 'pass').length}/${payload.methods.length} test method(s) passed on dev`, payload: { ok, org: 'dev', ...payload } }).id;
    const whole = (receipt, more = {}) => claim(ws, 'RUN-1', { subject: 'CaseServiceTest', field: 'outcome', operator: 'equals', expected: 'pass', receipt, critical: false, ...more });
    const one = (receipt, name = 'CaseServiceTest.keepsReason') => claim(ws, 'RUN-1', { subject: name, field: 'outcome', operator: 'equals', expected: 'pass', receipt, critical: false });
    // a run that was cut off: it failed, it says why, and it lists the two methods that had finished
    const timedOut = run({ methods: two, problem: 'The test run timed out after 30 minutes' }, false);
    held(whole(timedOut, { acceptance: 'AC1', critical: true }), /the test run did not complete \(The test run timed out after 30 minutes\), so it does not show how the whole class CaseServiceTest ended/);
    held(whole(timedOut, { expected: 'fail' }), /did not complete/);
    assert.equal(acceptanceStatus(ws.root, 'RUN-1', { org: 'dev' }).find((a) => a.id === 'AC1').outcome, 'HOLD');
    assert.equal(one(timedOut).outcome, 'PASS', 'a method that reported its own result did run');
    // the same, said by the engine itself in the receipt: what was asked for, what did not come back
    const partial = run({ methods: two, requested: { classes: ['CaseServiceTest'], tests: [] }, missing: [], complete: false }, false);
    held(whole(partial), /the test run did not complete, so it does not show how the whole class CaseServiceTest ended/);
    const lost = run({ methods: two, requested: { classes: [], tests: ['CaseServiceTest.keepsReason', 'CaseServiceTest.setsReason', 'CaseServiceTest.bulk'] }, missing: ['CaseServiceTest.bulk'], complete: true }, true);
    held(whole(lost), /the test run did not return CaseServiceTest\.bulk/);
    held(one(lost, 'CaseServiceTest.bulk'), /is about .*not about CaseServiceTest\.bulk/);
    // a run that was asked for single methods says nothing about the methods it was not asked for
    const some = run({ methods: [two[0]], requested: { classes: [], tests: ['CaseServiceTest.keepsReason'] }, missing: [], complete: true }, true);
    held(whole(some), /was asked for 1 method\(s\) of CaseServiceTest, not for the whole class/);
    assert.equal(one(some).outcome, 'PASS');
    // a run that completed is an observation of the class: all passed, or one failed
    const done = run({ methods: two, requested: { classes: ['CaseServiceTest'], tests: [] }, missing: [], complete: true }, true);
    assert.equal(whole(done, { acceptance: 'AC1', critical: true }).outcome, 'PASS');
    const red = run({ methods: [two[0], { name: 'CaseServiceTest.setsReason', outcome: 'fail', message: 'Assertion Failed' }], requested: { classes: ['CaseServiceTest'], tests: [] }, missing: [], complete: true }, false);
    const failed = whole(red);
    assert.deepEqual([failed.outcome, failed.actual, failed.tool_ok], ['FAIL', 'fail', false], 'a method that failed in a complete run is a real failure of the class');
    // the engine's own runs through the stand-in CLI: a full run passes, a failing method fails, a run with no result holds
    const real = O.apexTest(ws.root, ws.cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'RUN-1', actor: 'tester' });
    assert.equal(whole(real.evidence).outcome, 'PASS');
    fakeState(ws, { failing_tests: ['CaseServiceTest'] });
    assert.equal(whole(O.apexTest(ws.root, ws.cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'RUN-1', actor: 'tester' }).evidence).outcome, 'FAIL');
    fakeState(ws, { failing_tests: [], test_timeout: true });
    held(whole(O.apexTest(ws.root, ws.cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'RUN-1', actor: 'tester' }).evidence), /did not succeed, so nothing was observed/);
  } finally { cleanup(ws); }
});

// ------------------------------------------------------------------ a pass rests on a receipt that is still the one recorded

const payloadOf = (ws, key, id) => path.join(evidenceDir(ws.root, key), `${id}.json`);
const at = (iso, fn) => { process.env.ORGTOMO_NOW = iso; try { return fn(); } finally { delete process.env.ORGTOMO_NOW; } };

test('claims: a pass whose saved result was changed or is gone no longer counts for its criterion', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'STD-1');
    caseIs(ws, { Subject: 'Printer', Status: 'New' });
    const ac = (id) => acceptanceStatus(ws.root, 'STD-1', { org: 'dev' }).find((a) => a.id === id);
    const first = read(ws, 'STD-1');
    const second = read(ws, 'STD-1');
    const c1 = claim(ws, 'STD-1', { acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'equals', expected: 'New', receipt: first.evidence });
    const c2 = claim(ws, 'STD-1', { acceptance: 'AC2', subject: CASE, field: 'Subject', operator: 'not_null', receipt: second.evidence });
    assert.deepEqual([c1.outcome, c2.outcome], ['PASS', 'PASS']);
    assert.deepEqual(claimStands(ws.root, 'STD-1', c1), { ok: true });
    assert.deepEqual(ac('AC1'), { id: 'AC1', outcome: 'PASS', claims: [c1.id], revoked: [], earlier: [] }, 'a criterion whose checks all stand reads as before');
    // somebody edits the saved result after the check
    const file = payloadOf(ws, 'STD-1', first.evidence);
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original.replace('"Status": "New"', '"Status": "Closed"'));
    const edited = claimStands(ws.root, 'STD-1', c1);
    assert.deepEqual([edited.ok, edited.retained], [false, false]);
    assert.match(edited.why, new RegExp(`the saved result of ${first.evidence} was changed after it was recorded`));
    assert.deepEqual([ac('AC1').outcome, ac('AC1').not_standing.map((x) => x.id)], ['HOLD', [c1.id]]);
    assert.match(ac('AC1').not_standing[0].why, /was changed after it was recorded/);
    assert.equal(ac('AC2').outcome, 'PASS', 'a check that rests on another receipt is not touched');
    // or removes it
    fs.rmSync(file);
    assert.match(claimStands(ws.root, 'STD-1', c1).why, new RegExp(`the saved result of ${first.evidence} is missing`));
    assert.equal(ac('AC1').outcome, 'HOLD');
    // what was concluded then stays on record as it was; it just does not count
    assert.deepEqual([getClaim(ws.root, 'STD-1', c1.id).outcome, getClaim(ws.root, 'STD-1', c1.id).status], ['PASS', 'current']);
    // putting the very same result back makes the receipt whole again
    fs.writeFileSync(file, original);
    assert.equal(ac('AC1').outcome, 'PASS');
    fs.rmSync(file);
    // the way on: observe again and assert again. The new check takes the place of the one that lost its receipt.
    const again = claim(ws, 'STD-1', { acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'equals', expected: 'New', receipt: read(ws, 'STD-1').evidence });
    assert.equal(again.outcome, 'PASS');
    assert.deepEqual([ac('AC1').outcome, ac('AC1').claims, getClaim(ws.root, 'STD-1', c1.id).status], ['PASS', [again.id], 'superseded']);
    // a failing check is not made to go away by removing its receipt
    caseIs(ws, { Subject: 'Printer', Status: 'Closed' });
    const bad = read(ws, 'STD-1');
    const red = claim(ws, 'STD-1', { acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'equals', expected: 'New', receipt: bad.evidence });
    assert.equal(red.outcome, 'FAIL');
    fs.rmSync(payloadOf(ws, 'STD-1', bad.evidence));
    assert.equal(ac('AC1').outcome, 'FAIL');
    // a count of zero rests on its control as well
    fakeState(ws, { queries: { ...stateOf(ws).queries, "FROM Case WHERE Priority = 'Urgent'": [] } });
    const zero = ask(ws, 'STD-1', "SELECT Id FROM Case WHERE Priority = 'Urgent' LIMIT 5");
    const control = ask(ws, 'STD-1', 'SELECT Id FROM Case LIMIT 1');
    const none = claim(ws, 'STD-1', { subject: 'query:Case', where: "Priority = 'Urgent'", operator: 'count_equals', expected: 0, receipt: zero.evidence, control: control.evidence, critical: false });
    assert.equal(none.outcome, 'PASS');
    fs.rmSync(payloadOf(ws, 'STD-1', control.evidence));
    assert.match(claimStands(ws.root, 'STD-1', none).why, new RegExp(`the saved result of ${control.evidence} is missing`));
  } finally { cleanup(ws); }
});

test('claims: a flaky failure cannot be settled against a pass that lost its receipt', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'STD-2');
    const base = { acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'equals', expected: 'New' };
    caseIs(ws, { Subject: 'Printer', Status: 'Closed' });
    const red = claim(ws, 'STD-2', { ...base, receipt: read(ws, 'STD-2').evidence });
    caseIs(ws, { Subject: 'Printer', Status: 'New' });
    const seen = read(ws, 'STD-2');
    const green = claim(ws, 'STD-2', { ...base, receipt: seen.evidence });
    assert.deepEqual([red.outcome, green.outcome], ['FAIL', 'PASS']);
    fs.rmSync(payloadOf(ws, 'STD-2', seen.evidence));
    assert.throws(() => settleFlake(ws.root, 'STD-2', red.id, { reason: 'Another user closed the case between the two reads.' }), (e) => e.code === 'NOT_A_FLAKE');
    assert.equal(getClaim(ws.root, 'STD-2', red.id).status, 'current');
  } finally { cleanup(ws); }
});

test('claims: a result removed by retention is history: it keeps a closed ticket as it was and passes nothing on an open one', () => {
  const ws = makeWorkspace();
  try {
    builtTicket(ws, 'STD-3');
    caseIs(ws, { Subject: 'Printer', Status: 'New' });
    const seen = read(ws, 'STD-3');
    const c = claim(ws, 'STD-3', { acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'equals', expected: 'New', receipt: seen.evidence });
    assert.equal(c.outcome, 'PASS');
    // the ticket is closed, and long after that a person lets retention remove the saved results
    const closed = T.loadTicket(ws.root, 'STD-3');
    T.persist(ws.root, { ...closed, status: 'done', stage: 'done', history: [...(closed.history || []), { at: '2026-12-01T10:00:00.000Z', event: 'done' }] });
    const cfg = { ...ws.cfg, pipeline: { ...ws.cfg.pipeline, retention: { closed_ticket_days: 30 } } };
    const plan = at('2027-06-01T00:00:00.000Z', () => R.plan(ws.root, cfg));
    assert.ok(plan.remove.some((x) => x.evidence === seen.evidence), JSON.stringify(plan.keep));
    at('2027-06-01T00:00:00.000Z', () => R.apply(ws.root, cfg, { digest: plan.digest }));
    assert.ok(!fs.existsSync(payloadOf(ws, 'STD-3', seen.evidence)));
    const st = claimStands(ws.root, 'STD-3', c);
    assert.deepEqual([st.ok, st.retained], [false, true], 'a receipt without its saved result cannot stand behind a claim');
    assert.match(st.why, /removed by retention on 2027-06-01.*stays as history/);
    const done = acceptanceStatus(ws.root, 'STD-3').find((a) => a.id === 'AC1');
    assert.deepEqual([done.outcome, done.history, done.not_standing], ['PASS', [c.id], undefined], 'the closed ticket still reads as it ended, marked as history');
    // the same ticket, open again: history proves nothing now
    T.persist(ws.root, { ...T.loadTicket(ws.root, 'STD-3'), status: 'running', stage: 'test' });
    const open = acceptanceStatus(ws.root, 'STD-3').find((a) => a.id === 'AC1');
    assert.deepEqual([open.outcome, open.not_standing.map((x) => x.id), open.history], ['HOLD', [c.id], undefined]);
    assert.match(open.not_standing[0].why, /removed by retention/);
    // a saved result that is simply gone on a closed ticket is not history: nobody recorded that it was removed
    builtTicket(ws, 'STD-4');
    const other = read(ws, 'STD-4');
    claim(ws, 'STD-4', { acceptance: 'AC1', subject: CASE, field: 'Status', operator: 'equals', expected: 'New', receipt: other.evidence });
    T.persist(ws.root, { ...T.loadTicket(ws.root, 'STD-4'), status: 'done', stage: 'done' });
    fs.rmSync(payloadOf(ws, 'STD-4', other.evidence));
    assert.equal(acceptanceStatus(ws.root, 'STD-4').find((a) => a.id === 'AC1').outcome, 'HOLD');
  } finally { cleanup(ws); }
});

test('claim-proof gate: the test stage does not pass on a check whose saved result was removed after the check', () => {
  const run = (tamper) => {
    const ws = makeWorkspace();
    try {
      const d = driver(ws, 'STG-1', { type: 'bug' });
      d.open(); d.understand(); d.repro(); d.plan(); d.build();
      let victim = null;
      const r = d.test({ expectPass: false, mutate: (report, cov, { run: testRun }) => {
        victim = report.results[0].checks.map((id) => getClaim(ws.root, 'STG-1', id)).find((c) => c.receipt !== testRun && c.acceptance === 'AC1' && c.outcome === 'PASS');
        if (tamper) fs.rmSync(payloadOf(ws, 'STG-1', victim.receipt));
      } });
      const ac1 = acceptanceStatus(ws.root, 'STG-1', { org: 'dev' }).find((a) => a.id === 'AC1');
      return { passed: r.passed, failed: (r.failed || []).map((f) => [f.id, f.details.join(' | ')]), victim, ac1, lostReceipts: (ac1.not_standing || []).map((x) => getClaim(ws.root, 'STG-1', x.id).receipt) };
    } finally { cleanup(ws); }
  };
  const control = run(false);
  assert.deepEqual([control.passed, control.ac1.outcome], [true, 'PASS'], JSON.stringify(control.failed));
  const gone = run(true);
  assert.equal(gone.passed, false, 'a receipt without its saved result cannot stand behind a passing verdict');
  assert.equal(gone.ac1.outcome, 'HOLD');
  assert.ok(gone.ac1.not_standing.some((x) => x.id === gone.victim.id) && gone.lostReceipts.every((id) => id === gone.victim.receipt), 'exactly the checks that rested on the removed result are the ones that no longer count');
  assert.ok(gone.failed.some(([id, why]) => id === 'claim-proof' && /AC1: the engine could not accept the proof/.test(why)), JSON.stringify(gone.failed));
});

// ------------------------------------------------------------------ what counts in a target org, and on the current build

const asUser = (name, fn) => { const was = process.env.ORGTOMO_USER; process.env.ORGTOMO_USER = name; try { return fn(); } finally { if (was === undefined) delete process.env.ORGTOMO_USER; else process.env.ORGTOMO_USER = was; } };

test('claims: in a target org a check made before the last human deploy is not fresh; the same check made after it is', () => {
  const ws = makeWorkspace();
  try {
    const { root } = ws;
    const d = driver(ws, 'TGT-1', { type: 'bug' });
    d.open(); d.understand(); d.repro(); d.plan(); d.build(); d.test(); d.review();
    d.pack();
    fakeState(ws, { queries: { ...stateOf(ws).queries, [`FROM Case WHERE Id = '${TARGET_CASE}'`]: [{ attributes: { type: 'Case' }, Id: TARGET_CASE, Escalation_Reason__c: null }] } });
    const look = () => O.observeRecord(root, ws.cfg, { org: 'uat', object: 'Case', id: TARGET_CASE, fields: ['Escalation_Reason__c'], key: 'TGT-1', actor: 'tester' });
    const check = (receipt) => assertClaim(root, 'TGT-1', { acceptance: 'AC1', subject: TARGET_CASE, field: 'Escalation_Reason__c', operator: 'is_null', receipt, org: 'uat' }, { actor: 'tester' });
    const uat = () => acceptanceStatus(root, 'TGT-1', { org: 'uat' }).find((a) => a.id === 'AC1');
    const dev = () => acceptanceStatus(root, 'TGT-1', { org: 'dev' }).find((a) => a.id === 'AC1');
    const devBefore = dev();
    assert.equal(devBefore.outcome, 'PASS');
    // somebody looks at uat before the change is there: a sound check of an org that does not hold the build yet
    const early = look();
    const c1 = check(early.evidence);
    assert.equal(c1.outcome, 'PASS');
    assert.equal(freshness(root, 'TGT-1')(c1), true, 'nothing was deployed to uat yet, so there is nothing it could be older than');
    assert.deepEqual([uat().outcome, uat().claims], ['PASS', [c1.id]]);
    // a person deploys to uat
    asUser('dana.release', () => d.deployed('uat'));
    const deployedAt = T.loadTicket(root, 'TGT-1').handoff.targets.find((x) => x.org === 'uat').deployed_at;
    assert.ok(deployedAt > c1.scope.observed_at);
    // what was seen in uat before that deploy says nothing about what is in uat now
    assert.equal(freshness(root, 'TGT-1')(getClaim(root, 'TGT-1', c1.id)), false);
    assert.deepEqual([uat().outcome, uat().claims, uat().earlier], ['NONE', [], [c1.id]]);
    assert.equal(getClaim(root, 'TGT-1', c1.id).outcome, 'PASS', 'the check itself is kept as it was');
    held(check(early.evidence), /is older than the human deploy to "uat"\. Observe again after the deploy/);
    // a deploy to uat does not make the checks of the build org old
    assert.deepEqual(dev(), devBefore);
    // the same look, made after the deploy, counts
    const c2 = check(look().evidence);
    assert.equal(c2.outcome, 'PASS');
    assert.equal(freshness(root, 'TGT-1')(c2), true);
    assert.deepEqual([uat().outcome, uat().claims, uat().earlier], ['PASS', [c2.id], [c1.id]]);
  } finally { cleanup(ws); }
});

test('rerun gate: a look at the bug that was made before the build was deployed does not show that the bug is gone', () => {
  const run = (old) => {
    const ws = makeWorkspace();
    try {
      const d = driver(ws, 'RRN-1', { type: 'bug' });
      d.open(); d.understand(); d.repro(); d.plan();
      const built = d.build();
      // a query the Reproducer ran while the bug was still in the org: older than the deploy of the build
      const before = JSON.parse(fs.readFileSync(path.join(ws.L.ticketDir('RRN-1'), '02-repro.json'), 'utf8')).steps[0].proof[0];
      const receipts = new Map(listEvidence(ws.root, 'RRN-1').map((e) => [e.id, e]));
      assert.ok(receipts.get(before).at < receipts.get(built.deploy).at, 'the fixture is what it says: a receipt from before the deploy');
      let named = null;
      const r = d.test({ expectPass: false, mutate: (report) => { if (old) report.repro_rerun.proof = [before]; named = report.repro_rerun.proof; } });
      const after = receipts.size ? new Map(listEvidence(ws.root, 'RRN-1').map((e) => [e.id, e])) : receipts;
      return { passed: r.passed, failed: (r.failed || []).map((f) => [f.id, f.details.join(' | ')]), newer: named.every((id) => after.get(id).at > after.get(built.deploy).at) };
    } finally { cleanup(ws); }
  };
  const control = run(false);
  assert.deepEqual([control.passed, control.newer], [true, true], JSON.stringify(control.failed));
  const stale = run(true);
  assert.equal(stale.passed, false);
  assert.deepEqual(stale.failed.map(([id]) => id), ['rerun'], 'this rule alone stops the stage');
  assert.match(stale.failed[0][1], /repro_rerun proof is older than the deploy; run the scenario again on the new build/);
});
