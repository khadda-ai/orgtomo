// 0.4 effects: an action on an org is written down before it is taken, and an
// action whose end is not known is never repeated without a look at the org.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, HERE } from './helpers.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import { intend, settle, reconcile, markInterrupted, getEffect, listEffects } from '../engine/lib/effects.js';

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
