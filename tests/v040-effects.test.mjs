// 0.4 effects: an action on an org is written down before it is taken, and an
// action whose end is not known is never repeated without a look at the org.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { makeWorkspace, cleanup, HERE } from './helpers.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import { addEvidence } from '../engine/lib/evidence.js';
import { evidenceDir } from '../engine/lib/receipts.js';
import { closeStore } from '../engine/lib/store.js';
import { intend, settle, reconcile, markInterrupted, getEffect, listEffects, lookStanding, LOOK_KINDS } from '../engine/lib/effects.js';

const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const code = (c) => (e) => e.code === c;

test('effects: intent first; a committed action is not done again, a failed one may be', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'FX-1' });
    const a = intend(root, { key: 'deploy:FX-1:abc', kind: 'deploy', target: 'dev', ticket: 'FX-1', intent: { files: 2 } });
    assert.equal(a.proceed, true);
    assert.equal(a.effect.state, 'intended');
    assert.deepEqual(a.effect.intent, { files: 2 });
    // the same action asked for again while its end is not known: stop
    const again = intend(root, { key: 'deploy:FX-1:abc', kind: 'deploy', target: 'dev', ticket: 'FX-1' });
    assert.equal(again.proceed, false);
    assert.equal(again.effect.id, a.effect.id);
    assert.match(again.why, /nobody knows how it ended/);
    assert.equal(settle(root, a.effect.id, 'committed', { result: { status: 'Succeeded' }, evidence: 'E001' }).state, 'committed');
    const done = intend(root, { key: 'deploy:FX-1:abc', kind: 'deploy', target: 'dev', ticket: 'FX-1' });
    assert.equal(done.proceed, false);
    assert.match(done.why, /already happened/);
    assert.deepEqual(done.effect.result, { status: 'Succeeded' });
    assert.throws(() => settle(root, a.effect.id, 'failed'), code('EFFECT_CLOSED'));
    // an action that failed, and said so, may be tried again; the attempts are counted
    const b = intend(root, { key: 'deploy:FX-1:def', kind: 'deploy', target: 'dev', ticket: 'FX-1' });
    settle(root, b.effect.id, 'failed', { result: { status: 'Failed' } });
    const retry = intend(root, { key: 'deploy:FX-1:def', kind: 'deploy', target: 'dev', ticket: 'FX-1' });
    assert.equal(retry.proceed, true);
    assert.equal(retry.effect.attempts, 2);
    assert.equal(listEffects(root, { ticket: 'FX-1' }).length, 2);
  } finally { cleanup(ws); }
});

test('effects: a lost answer needs a look at the org, with fresh evidence, before anything is repeated', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'FX-2' });
    const before = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'FX-2', actor: 'tester' }).evidence;
    const a = intend(root, { key: 'save:FX-2:case-7', kind: 'ui-save', target: 'dev', ticket: 'FX-2' });
    // the process dies after the click; on restart the action is still "intended"
    assert.deepEqual(markInterrupted(root, { ticket: 'FX-2' }).uncertain, [a.effect.id]);
    assert.equal(getEffect(root, a.effect.id).state, 'uncertain');
    assert.equal(intend(root, { key: 'save:FX-2:case-7', kind: 'ui-save', target: 'dev', ticket: 'FX-2' }).proceed, false, 'no blind second save');
    assert.deepEqual(listEffects(root, { open: true }).map((e) => e.id), [a.effect.id]);
    // a reconcile is a look, not a guess
    assert.throws(() => reconcile(root, a.effect.id, { observed: 'committed' }), code('BAD_RECONCILE'));
    assert.throws(() => reconcile(root, a.effect.id, { observed: 'maybe', evidence: 'E001' }), code('BAD_RECONCILE'));
    const cli = (args, actor) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: root, env: { ...process.env, ORGTOMO_WORKSPACE: root, ...(actor ? { ORGTOMO_ACTOR: actor } : {}) } });
    const old = cli(['effects', 'reconcile', a.effect.id, '--observed', 'committed', '--evidence', before], 'lead');
    assert.match(JSON.parse(old.stderr).error, /older than the action/);
    const byBuilder = cli(['effects', 'reconcile', a.effect.id, '--observed', 'committed', '--evidence', before], 'builder');
    assert.equal(JSON.parse(byBuilder.stderr).code, 'WRONG_ACTOR');
    const look = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'FX-2', actor: 'lead' }).evidence;
    const ok = cli(['effects', 'reconcile', a.effect.id, '--observed', 'committed', '--evidence', look], 'lead');
    assert.equal(JSON.parse(ok.stdout).state, 'committed', ok.stderr);
    assert.equal(intend(root, { key: 'save:FX-2:case-7', kind: 'ui-save', target: 'dev', ticket: 'FX-2' }).proceed, false, 'it happened once; it is not done again');
    // the other answer of a look: it did not happen, so it may be tried again
    const b = intend(root, { key: 'save:FX-2:case-8', kind: 'ui-save', target: 'dev', ticket: 'FX-2' });
    settle(root, b.effect.id, 'uncertain');
    const look2 = O.query(root, cfg, { org: 'dev', soql: 'SELECT Id FROM Case LIMIT 1', key: 'FX-2', actor: 'lead' }).evidence;
    assert.equal(reconcile(root, b.effect.id, { observed: 'absent', evidence: look2 }).state, 'absent');
    assert.equal(intend(root, { key: 'save:FX-2:case-8', kind: 'ui-save', target: 'dev', ticket: 'FX-2' }).proceed, true);
    // an action that is safe to repeat (it says so when it is written down) may be retried after a lost answer
    const c = intend(root, { key: 'read:FX-2:x', kind: 'refresh', target: 'dev', ticket: 'FX-2', idempotent: true });
    settle(root, c.effect.id, 'uncertain');
    assert.equal(intend(root, { key: 'read:FX-2:x', kind: 'refresh', target: 'dev', ticket: 'FX-2', idempotent: true }).proceed, true);
  } finally { cleanup(ws); }
});

test('effects: only a look at the org of the action, made after it, says how an action of unknown end ended', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    T.openTicket(root, cfg, { key: 'FX-3' });
    const key = 'insert:FX-3:fixture-1';
    const a = intend(root, { key, kind: 'data-insert', target: 'dev', ticket: 'FX-3', intent: { object: 'Case' } });
    settle(root, a.effect.id, 'uncertain', { result: { lost: 'timeout' } });
    const again = () => intend(root, { key, kind: 'data-insert', target: 'dev', ticket: 'FX-3' });
    assert.equal(again().proceed, false);
    const cli = (args, actor = 'lead') => { closeStore(root); return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: root, env: { ...process.env, ORGTOMO_WORKSPACE: root, ORGTOMO_ACTOR: actor } }); };
    const SOQL = "SELECT Id FROM Case WHERE Subject = 'Orgtomo fixture case' LIMIT 5";
    // receipts that exist and are sound, and are not a look at dev after the action
    const note = addEvidence(root, 'FX-3', { kind: 'file', actor: 'lead', summary: 'a note about the insert', payload: { file: 'notes.txt' } }).id;
    const picture = addEvidence(root, 'FX-3', { kind: 'browser', org: 'dev', actor: 'lead', summary: 'a picture of the list view', payload: { file: 'work/list.png' } }).id;
    const failedRead = addEvidence(root, 'FX-3', { kind: 'soql', org: 'dev', actor: 'lead', ok: false, command: SOQL, summary: 'the query did not run', payload: { org: 'dev', total: 0, records: [], problem: 'INVALID_SESSION_ID' } }).id;
    const otherOrg = O.query(root, cfg, { org: 'uat', soql: SOQL, key: 'FX-3', actor: 'lead' }).evidence;
    const testRun = O.apexTest(root, cfg, { org: 'dev', classes: ['CaseServiceTest'], key: 'FX-3', actor: 'tester' }).evidence;
    const byBuilder = O.query(root, cfg, { org: 'dev', soql: SOQL, key: 'FX-3', actor: 'builder' }).evidence;
    const edited = O.query(root, cfg, { org: 'dev', soql: SOQL, key: 'FX-3', actor: 'lead' }).evidence;
    const file = path.join(evidenceDir(root, 'FX-3'), `${edited}.json`);
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    body.payload.total = 0; body.payload.records = [];
    fs.writeFileSync(file, JSON.stringify(body, null, 2));
    for (const [receipt, re] of [
      [note, /is "file" evidence\. That is not a look at "dev"/],
      [picture, /is "browser" evidence\. That is not a look at "dev"/],
      [testRun, /is "apex-test" evidence\. That is not a look at "dev"/],
      [failedRead, /records a read that did not succeed, so it saw nothing/],
      [otherOrg, /is from "uat", the action was on "dev"/],
      [byBuilder, /was produced by the builder/],
      [edited, /was changed after it was recorded/],
      ['E777', /E777 is not in the ledger/],
    ]) {
      for (const observed of ['absent', 'committed']) {
        const r = cli(['effects', 'reconcile', a.effect.id, '--observed', observed, '--evidence', receipt]);
        assert.equal(r.status, 2, `${receipt} ${observed}: ${r.stdout}`);
        const err = JSON.parse(r.stderr);
        assert.equal(err.code, 'BAD_RECONCILE', receipt);
        assert.match(err.error, re);
      }
      assert.equal(lookStanding(root, getEffect(root, a.effect.id), receipt).ok, false, receipt);
    }
    assert.deepEqual([getEffect(root, a.effect.id).state, getEffect(root, a.effect.id).evidence, again().proceed], ['uncertain', null, false], 'nothing was settled and nothing may be repeated');
    // the engine's own door holds the floor too: a receipt that is no observation, is from another org or does not verify settles nothing
    for (const receipt of [note, otherOrg, edited, 'E777']) assert.throws(() => reconcile(root, a.effect.id, { observed: 'absent', evidence: receipt }), code('BAD_RECONCILE'), receipt);
    assert.equal(getEffect(root, a.effect.id).state, 'uncertain');
    assert.ok(!LOOK_KINDS.includes('file') && !LOOK_KINDS.includes('apex-test') && !LOOK_KINDS.includes('deploy') && LOOK_KINDS.includes('soql') && LOOK_KINDS.includes('record-read'));
    // a real look: the Lead reads dev, after the action
    const look = O.query(root, cfg, { org: 'dev', soql: SOQL, key: 'FX-3', actor: 'lead' }).evidence;
    assert.deepEqual(lookStanding(root, getEffect(root, a.effect.id), look), { ok: true });
    const ok = cli(['effects', 'reconcile', a.effect.id, '--observed', 'absent', '--evidence', look]);
    assert.equal(JSON.parse(ok.stdout).state, 'absent', ok.stderr);
    // it did not happen, so it is tried again; the answer is lost again. The look from before this attempt says nothing about it.
    const second = again();
    assert.deepEqual([second.proceed, second.effect.attempts], [true, 2]);
    settle(root, a.effect.id, 'uncertain', { result: { lost: 'timeout' } });
    const stale = cli(['effects', 'reconcile', a.effect.id, '--observed', 'absent', '--evidence', look]);
    assert.deepEqual([stale.status, JSON.parse(stale.stderr).code, /is older than the action/.test(JSON.parse(stale.stderr).error)], [2, 'BAD_RECONCILE', true], stale.stdout);
    assert.equal(again().proceed, false);
    const fresh = O.query(root, cfg, { org: 'dev', soql: SOQL, key: 'FX-3', actor: 'tester' }).evidence;
    assert.equal(JSON.parse(cli(['effects', 'reconcile', a.effect.id, '--observed', 'committed', '--evidence', fresh], 'tester').stdout).state, 'committed');
    assert.equal(again().proceed, false, 'it happened; it is not done again');
    // an action that belongs to no ticket has no ledger a receipt number could be looked up in
    const loose = intend(root, { key: 'insert:no-ticket:1', kind: 'data-insert', target: 'dev' });
    settle(root, loose.effect.id, 'uncertain');
    const bare = cli(['effects', 'reconcile', loose.effect.id, '--observed', 'absent', '--evidence', look]);
    assert.deepEqual([bare.status, JSON.parse(bare.stderr).code, /belongs to no ticket/.test(JSON.parse(bare.stderr).error)], [2, 'BAD_RECONCILE', true], bare.stdout);
    assert.throws(() => reconcile(root, loose.effect.id, { observed: 'absent', evidence: look }), (e) => e.code === 'BAD_RECONCILE' && /belongs to no ticket/.test(e.message));
    assert.equal(intend(root, { key: 'insert:no-ticket:1', kind: 'data-insert', target: 'dev' }).proceed, false);
  } finally { cleanup(ws); }
});
