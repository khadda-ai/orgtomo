// 0.4 foundation: the recorded baseline, the workspace upgrade from the files
// of Orgtomo 0.3, the rule that every test file is run, and the stand-in tools
// that keep the suite offline and repeatable.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, HERE } from './helpers.mjs';
import { makeV3Workspace, cleanupV3, v3StateOf, V3, V3_TICKETS } from './fixtures/v3-workspace.mjs';
import { createSim, fakeTracker, fakeBrowser, readSfJournal, normalize } from './fixtures/sim.mjs';
import * as T from '../engine/lib/ticket.js';
import * as O from '../engine/lib/org.js';
import * as M from '../engine/lib/migrate.js';
import { listEvidence, addEvidence, verifyReceipt } from '../engine/lib/evidence.js';
import * as U from '../engine/lib/usage.js';
import { readLayout, openStore, closeStore } from '../engine/lib/store.js';
import { loadConfig, loadSpec } from '../engine/lib/config.js';
import { projectOf } from '../engine/lib/scope.js';
import { COMMANDS } from '../engine/lib/commands/index.js';
import { discoverTests, strayTests, REPO } from '../scripts/tests-list.mjs';
import { orphanGates, commandProblems, testSetProblems, classifyFailures } from '../scripts/xref.mjs';
import { scanText, packProblems, extraPatterns, SECRET_PATTERNS } from '../scripts/preflight.mjs';
import { parse } from '../engine/lib/yaml.js';
import { sha256File } from '../engine/lib/util.js';
import { doctor } from '../engine/lib/doctor.js';

const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');
const withFault = (name, fn) => { process.env.ORGTOMO_FAULT = name; try { return fn(); } finally { delete process.env.ORGTOMO_FAULT; } };
const histories = (root) => Object.fromEntries(T.listTickets(root).map((t) => [t.key, { status: t.status, stage: t.stage, loops: t.loops, history: t.history }]));

// ------------------------------------------------------------------ baseline

test('baseline: the frozen 0.3 workspace reads the same twice, and reading changes nothing', () => {
  const ws = makeV3Workspace();
  try {
    assert.equal(readLayout(ws.root).layout, 3);
    const before = v3StateOf(ws.root);
    const first = histories(ws.root);
    const second = histories(ws.root);
    assert.deepEqual(first, second);
    assert.deepEqual(Object.fromEntries(Object.entries(first).map(([k, v]) => [k, `${v.status}/${v.stage}`])), V3_TICKETS);
    assert.deepEqual(Object.values(V3_TICKETS).sort(), ['awaiting_human/plan', 'blocked/repro', 'done/done', 'running/plan']);
    assert.equal(first['DONE-1'].history.length, 26);
    assert.equal(listEvidence(ws.root, 'DONE-1').length, 17);
    assert.equal(listEvidence(ws.root, 'DONE-1')[0].status, 'legacy');
    assert.deepEqual(v3StateOf(ws.root), before, 'reading wrote nothing');
    assert.ok(!fs.existsSync(path.join(ws.root, '.orgtomo', 'v4')));
    // an old workspace can be read, and cannot be changed before it is upgraded
    assert.throws(() => T.block(ws.root, loadConfig(ws.root), 'RUN-4', { reason: 'The sandbox login expired and a new login is needed.' }), (e) => e.code === 'MIGRATION_NEEDED');
    assert.throws(() => addEvidence(ws.root, 'RUN-4', { kind: 'file', summary: 'x', payload: {} }), (e) => e.code === 'MIGRATION_NEEDED');
    assert.deepEqual(v3StateOf(ws.root), before);
  } finally { cleanupV3(ws); }
});

test('baseline: a failure that was there before a change is labelled PRE_EXISTING and is still a failure', () => {
  const baseline = JSON.parse(read('tests/baseline.json'));
  assert.equal(baseline.command, 'npm test');
  assert.equal(baseline.exit, 0);
  assert.equal(baseline.tests, 82);
  assert.equal(baseline.fail, 0);
  assert.match(baseline.recorded_at_commit, /^[0-9a-f]{40}$/);
  assert.ok(baseline.scope.length > 10);
  const labelled = classifyFailures(['old failure', 'brand new failure'], { failing: [{ name: 'old failure' }] });
  assert.deepEqual(labelled, [{ name: 'old failure', label: 'PRE_EXISTING' }, { name: 'brand new failure', label: 'NEW' }]);
  assert.equal(labelled.length, 2, 'a label never removes a failure from the list');
  // the tool that prints the labels always leaves with the exit code of the suite
  const src = read('scripts/baseline.mjs');
  assert.match(src, /process\.exit\(r\.status \?\? 1\)/);
});

// ------------------------------------------------------------------ upgrade

test('upgrade: before the upgrade, a command that counts names the upgrade as the next step, and a rebuild of generated files still runs', () => {
  const ws = makeV3Workspace();
  try {
    const before = v3StateOf(ws.root);
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ws.root, env: { ...process.env, ORGTOMO_WORKSPACE: ws.root } });
    // counting needs the store: the answer sends to the upgrade, and no longer to a setup that would not help
    const upgradeFirst = (e) => e.code === 'NO_STORE' && /made by Orgtomo 0\.3 or older/.test(e.message) && /orgtomo migrate plan/.test(e.message) && !/orgtomo setup/.test(e.message);
    assert.throws(() => U.record(ws.root, { ticket: 'RUN-4', metric: 'sf_calls' }), upgradeFirst);
    assert.throws(() => U.recordTokens(ws.root, { ticket: 'RUN-4', source: 'host-report', in: 5 }), upgradeFirst);
    const counted = run('usage', 'record', '--ticket', 'RUN-4', '--source', 'host-report', '--tokens-in', '5');
    assert.equal(counted.status, 2);
    assert.deepEqual([JSON.parse(counted.stderr).code, /orgtomo migrate plan/.test(JSON.parse(counted.stderr).error), /orgtomo setup/.test(JSON.parse(counted.stderr).error)], ['NO_STORE', true, false]);
    // what changes a ticket stops with MIGRATION_NEEDED ...
    const blocked = run('block', 'RUN-4', '--reason', 'The sandbox login expired and a new login is needed.');
    assert.deepEqual([blocked.status, JSON.parse(blocked.stderr).code], [2, 'MIGRATION_NEEDED']);
    // ... so does what would write to an org or run something there
    const ran = run('org', 'apex-run', 'dev', '--file', 'x.apex', '--ticket', 'RUN-4');
    assert.deepEqual([ran.status, JSON.parse(ran.stderr).code], [2, 'MIGRATION_NEEDED']);
    // ... and a command that only writes generated files again is not one of them
    const synced = run('sync');
    assert.equal(synced.status, 0, synced.stderr);
    assert.ok(JSON.parse(synced.stdout).written.length > 10 && fs.existsSync(path.join(ws.root, '.claude', 'agents', 'tomo-lead.md')));
    // none of this touched the old state, and nothing of 0.4 was created
    assert.deepEqual(v3StateOf(ws.root), before);
    assert.ok(!fs.existsSync(path.join(ws.root, '.orgtomo', 'v4')));
    // the changelog and the upgrade page promise exactly that much
    const narrow = /Any command that would change a ticket, evidence or an org answers `MIGRATION_NEEDED` and changes none of them\./;
    assert.match(read('docs/MIGRATION.md'), narrow);
    assert.match(read('CHANGELOG.md'), narrow);
    assert.doesNotMatch(read('CHANGELOG.md'), /every command that writes stops with `MIGRATION_NEEDED`/);
  } finally { cleanupV3(ws); }
  // a folder that never held a workspace is still sent to the setup
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-empty-'));
  try { assert.throws(() => U.record(empty, { metric: 'sf_calls' }), (e) => e.code === 'NO_STORE' && /Run: orgtomo setup/.test(e.message) && !/migrate/.test(e.message)); } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});

test('upgrade: plan previews the upgrade and writes nothing', () => {
  const ws = makeV3Workspace();
  try {
    const before = v3StateOf(ws.root);
    const p = M.plan(ws.root);
    assert.equal(p.ready, true, JSON.stringify(p.blocking));
    assert.equal(p.layout, 3);
    assert.equal(p.tickets.length, 4);
    assert.equal(p.tickets.find((t) => t.key === 'DONE-1').receipts, 17);
    assert.match(p.mappings.receipts, /LEGACY/);
    assert.match(p.mappings.org_checks, /LOCAL_ONLY/);
    assert.match(p.mappings.permissions, /UNKNOWN/);
    assert.match(p.input.digest, /^[0-9a-f]{64}$/);
    assert.equal(M.plan(ws.root).input.digest, p.input.digest, 'the same input gives the same digest');
    assert.deepEqual(v3StateOf(ws.root), before);
    assert.ok(!fs.existsSync(path.join(ws.root, '.orgtomo', 'layout.json')));
    assert.ok(!fs.existsSync(path.join(ws.root, '.orgtomo', 'backups')));
  } finally { cleanupV3(ws); }
});

test('upgrade: apply installs the store beside the untouched old state; a second run is a no-op', () => {
  const ws = makeV3Workspace();
  try {
    const before = v3StateOf(ws.root);
    const old = histories(ws.root);
    const r = M.apply(ws.root);
    assert.equal(r.changed, true);
    assert.equal(r.tickets, 4);
    assert.equal(r.receipts, 17 + listEvidenceCount('WAIT-2') + listEvidenceCount('BLK-3') + listEvidenceCount('RUN-4'));
    assert.equal(readLayout(ws.root).layout, 4);
    assert.deepEqual(v3StateOf(ws.root), before, 'the old files are not rewritten by the upgrade');
    assert.deepEqual(histories(ws.root), old, 'every ticket keeps its status, stage and history');
    const ev = listEvidence(ws.root, 'DONE-1');
    assert.equal(ev.length, 17);
    assert.ok(ev.every((e) => e.status === 'legacy' && e.origin === 'v3' && e.scope.mapping === 'LEGACY'));
    assert.equal(verifyReceipt(ws.root, 'DONE-1', 'E001').ok, true, 'a legacy receipt with its payload can still be read');
    const manifest = JSON.parse(fs.readFileSync(path.join(ws.root, r.backup, 'manifest.json'), 'utf8'));
    assert.equal(manifest.digest, M.status(ws.root).from.digest);
    assert.ok(manifest.files.some((f) => f.file === '.orgtomo/state/tickets/DONE-1.json'));
    // a new receipt continues after the last legacy number, never from the length of a list
    const next = addEvidence(ws.root, 'DONE-1', { kind: 'file', summary: 'after the upgrade', payload: { n: 1 } });
    assert.equal(next.id, 'E018');
    // rerun
    const pointer = fs.readFileSync(path.join(ws.root, '.orgtomo', 'layout.json'), 'utf8');
    const project = projectOf(ws.root).projectId;
    const again = M.apply(ws.root);
    assert.equal(again.changed, false);
    assert.equal(fs.readFileSync(path.join(ws.root, '.orgtomo', 'layout.json'), 'utf8'), pointer);
    assert.equal(projectOf(ws.root).projectId, project);
    assert.equal(fs.readdirSync(path.join(ws.root, '.orgtomo', 'backups')).length, 1);
    assert.equal(listEvidence(ws.root, 'DONE-1').length, 18);
  } finally { cleanupV3(ws); }
  function listEvidenceCount(key) { return JSON.parse(V3.files[`vault/tickets/${key}/evidence/index.json`]).length; }
});

test('upgrade: a stop just before the switch leaves a 0.3 workspace; the next run finishes with one store', () => {
  const ws = makeV3Workspace();
  try {
    const before = v3StateOf(ws.root);
    const old = histories(ws.root);
    assert.throws(() => withFault('migrate:before-pointer', () => M.apply(ws.root)), (e) => e.code === 'SIMULATED_STOP');
    assert.equal(readLayout(ws.root).layout, 3, 'no pointer was written');
    assert.deepEqual(histories(ws.root), old, 'the workspace opens as 0.3 again');
    assert.deepEqual(v3StateOf(ws.root), before);
    assert.ok(!fs.existsSync(path.join(ws.root, '.orgtomo', 'migrate.lock')), 'the lock is released');
    assert.throws(() => withFault('migrate:after-backup', () => M.apply(ws.root)), (e) => e.code === 'SIMULATED_STOP');
    const r = M.apply(ws.root);
    assert.equal(r.changed, true);
    assert.deepEqual(histories(ws.root), old);
    assert.deepEqual(fs.readdirSync(path.join(ws.root, '.orgtomo', 'v4')).filter((f) => /\.db$/.test(f)), ['store.db']);
    assert.equal(fs.readdirSync(path.join(ws.root, '.orgtomo', 'backups')).length, 1, 'the same input is backed up once');
  } finally { cleanupV3(ws); }
});

test('upgrade: custom stages and configuration are kept; stale org checks and a handoff in the middle are reported', () => {
  const shipped = read('spec/stages.yaml');
  const custom = shipped.replace('# Orgtomo stage machine.', '# Our own copy.').replace('gates: [contract, comms-safe]', 'gates: [contract, comms-safe, data-safe]');
  assert.notEqual(custom, shipped);
  const ws = makeV3Workspace({ patch(files) {
    files['orgtomo.config/stages.yaml'] = custom;
    const verified = JSON.parse(files['.orgtomo/state/orgs-verified.json']);
    verified.oldbox = { alias: 'gone-alias', org_id: '00D000000000777AAA', is_sandbox: true, type: 'Enterprise Edition', checked_at: '2026-06-01T00:00:00.000Z' };
    verified.dev.alias = 'another-alias';
    files['.orgtomo/state/orgs-verified.json'] = JSON.stringify(verified);
    const t = JSON.parse(files['.orgtomo/state/tickets/RUN-4.json']);
    t.stage = 'handoff'; t.status = 'awaiting_human'; t.await = { kind: 'deploy', org: 'uat' };
    t.handoff = { index: 0, targets: [{ org: 'uat', tool: 'blue-canvas', retest: true, status: 'pack_ready' }] };
    files['.orgtomo/state/tickets/RUN-4.json'] = JSON.stringify(t);
  } });
  try {
    const p = M.plan(ws.root);
    assert.equal(p.ready, true, JSON.stringify(p.blocking));
    assert.match(p.mappings.custom_stages, /kept as it is/);
    assert.ok(p.warnings.some((w) => /oldbox \(not in orgs\.yaml any more\)/.test(w) && /dev \(was checked as alias "another-alias"/.test(w)));
    assert.ok(p.warnings.some((w) => /RUN-4: a handoff to "uat" is in the middle/.test(w)));
    M.apply(ws.root);
    assert.equal(fs.readFileSync(path.join(ws.root, 'orgtomo.config', 'stages.yaml'), 'utf8'), custom);
    assert.ok(loadSpec(ws.root, 'stages').stages.find((s) => s.id === 'close').gates.includes('data-safe'));
    const t = T.loadTicket(ws.root, 'RUN-4');
    assert.equal(t.stage, 'handoff');
    assert.equal(t.handoff.targets[0].status, 'pack_ready');
    // an old org check gives no right to write: the store holds no binding until the org answers again
    const s = openStore(ws.root);
    assert.equal(s.get("SELECT name FROM sqlite_master WHERE name = 'bindings'"), undefined);
  } finally { cleanupV3(ws); }
});

test('upgrade: an unknown state version or an override that cannot work gives a report and converts nothing', () => {
  const cases = [
    { name: 'unknown layout pointer', patch: (f) => { f['.orgtomo/layout.json'] = JSON.stringify({ layout: 9, store: 'v9/store.db' }); }, want: /not known to this version/ },
    { name: 'unknown ticket state version', patch: (f) => { const t = JSON.parse(f['.orgtomo/state/tickets/WAIT-2.json']); t.state_version = 7; f['.orgtomo/state/tickets/WAIT-2.json'] = JSON.stringify(t); }, want: /WAIT-2: unknown state version 7/ },
    { name: 'ticket state that is not JSON', patch: (f) => { f['.orgtomo/state/tickets/BLK-3.json'] = '{ not json'; }, want: /BLK-3\.json: the ticket state is not valid JSON/ },
    { name: 'stage machine with a gate that does not exist', patch: (f) => { f['orgtomo.config/stages.yaml'] = read('spec/stages.yaml').replace('gates: [contract, comms-safe]', 'gates: [contract, our-own-gate]'); }, want: /stage "close" uses the gate "our-own-gate", which is not in the gate list\. Add it to orgtomo\.config\/gates\.yaml or remove it/ },
    { name: 'stage machine of another version', patch: (f) => { f['orgtomo.config/stages.yaml'] = read('spec/stages.yaml').replace('version: 1', 'version: 2'); }, want: /stages\.yaml has version 2; this engine reads version 1/ },
    { name: 'ticket in a stage the workspace does not have', patch: (f) => { const t = JSON.parse(f['.orgtomo/state/tickets/RUN-4.json']); t.stage = 'security-review'; f['.orgtomo/state/tickets/RUN-4.json'] = JSON.stringify(t); }, want: /RUN-4: stage "security-review" is not in the stage machine/ },
    { name: 'configuration that is not valid', patch: (f) => { f['orgtomo.config/pipeline.yaml'] = f['orgtomo.config/pipeline.yaml'].replace('build_org: dev', 'build_org: nowhere'); }, want: /Configuration: pipeline\.yaml: build_org "nowhere" is not in orgs\.yaml/ },
  ];
  for (const c of cases) {
    const ws = makeV3Workspace({ patch: c.patch });
    try {
      const before = v3StateOf(ws.root);
      const p = M.plan(ws.root);
      assert.equal(p.ready, false, c.name);
      assert.ok(p.blocking.some((b) => c.want.test(b)), `${c.name}: ${JSON.stringify(p.blocking)}`);
      assert.throws(() => M.apply(ws.root), (e) => e.code === 'MIGRATION_BLOCKED' && c.want.test(e.message), c.name);
      assert.deepEqual(v3StateOf(ws.root), before, `${c.name}: nothing converted`);
      assert.ok(!fs.existsSync(path.join(ws.root, '.orgtomo', 'v4')), c.name);
      assert.ok(!fs.existsSync(path.join(ws.root, '.orgtomo', 'backups')), c.name);
    } finally { cleanupV3(ws); }
  }
});

test('upgrade: an evidence number given twice and an entry without its file do not become proof', () => {
  const ws = makeV3Workspace({ patch(files) {
    const idx = JSON.parse(files['vault/tickets/WAIT-2/evidence/index.json']);
    idx.push({ ...idx[0], summary: 'a second entry with the number of the first' });
    files['vault/tickets/WAIT-2/evidence/index.json'] = JSON.stringify(idx);
    files['vault/tickets/WAIT-2/evidence/E002.json'] = null;
  } });
  try {
    const p = M.plan(ws.root);
    assert.equal(p.ready, true);
    assert.ok(p.warnings.some((w) => /WAIT-2: 1 evidence number\(s\) were given twice \(E001\)/.test(w)));
    assert.ok(p.warnings.some((w) => /WAIT-2: 1 evidence entry has no saved result \(E002\)/.test(w)));
    const r = M.apply(ws.root);
    assert.equal(r.collisions, 1);
    assert.equal(r.void_receipts, 1);
    assert.equal(verifyReceipt(ws.root, 'WAIT-2', 'E002').ok, false);
    assert.match(verifyReceipt(ws.root, 'WAIT-2', 'E002').reason, /void/);
    assert.ok(!listEvidence(ws.root, 'WAIT-2').some((e) => e.id === 'E002'));
    assert.equal(listEvidence(ws.root, 'WAIT-2').filter((e) => e.id === 'E001').length, 1);
  } finally { cleanupV3(ws); }
});

test('upgrade: rollback puts the old state back, keeps the 0.4 history aside and lists org changes it cannot undo', () => {
  const ws = makeV3Workspace();
  try {
    const before = v3StateOf(ws.root);
    assert.throws(() => M.rollback(ws.root), (e) => e.code === 'NOT_MIGRATED');
    M.apply(ws.root);
    const cfg = loadConfig(ws.root);
    T.block(ws.root, cfg, 'RUN-4', { reason: 'The sandbox login expired and a new login is needed.', actor: 'lead' });
    addEvidence(ws.root, 'RUN-4', { kind: 'deploy', org: 'dev', summary: 'Deploy of 1 component(s) to dev succeeded', payload: { refs: ['ApexClass:CaseService'] } });
    assert.notDeepEqual(v3StateOf(ws.root), before, 'work after the upgrade changes the state files');
    const r = M.rollback(ws.root);
    assert.equal(r.rolled_back, true);
    assert.equal(readLayout(ws.root).layout, 3);
    assert.deepEqual(v3StateOf(ws.root), before, 'the state is exactly the one that was backed up');
    assert.deepEqual(r.org_changes_not_undone.map((c) => c.kind), ['deploy']);
    assert.match(r.note, /does not undo what was deployed/);
    assert.ok(fs.existsSync(path.join(ws.root, r.kept, 'store.db')), 'the 0.4 store is kept, not deleted');
    assert.ok(fs.existsSync(path.join(ws.root, r.kept, 'state', 'tickets', 'RUN-4.json')));
    assert.equal(M.status(ws.root).history_kept.length, 1);
    // and the upgrade can be done again from the restored state
    assert.equal(M.apply(ws.root).changed, true);
    assert.equal(T.loadTicket(ws.root, 'RUN-4').status, 'running');
  } finally { cleanupV3(ws); }
});

test('upgrade: a damaged backup stops the rollback before anything moves', () => {
  const ws = makeV3Workspace();
  try {
    const r = M.apply(ws.root);
    fs.appendFileSync(path.join(ws.root, r.backup, 'state', 'tickets', 'DONE-1.json'), ' ');
    assert.throws(() => M.rollback(ws.root), (e) => e.code === 'BACKUP_DAMAGED');
    assert.equal(readLayout(ws.root).layout, 4);
    assert.equal(T.loadTicket(ws.root, 'DONE-1').status, 'done');
  } finally { cleanupV3(ws); }
});

test('upgrade: an upgraded workspace that lost its pointer is not upgraded again, and its store is left as it is', () => {
  const ws = makeV3Workspace();
  try {
    const { root } = ws;
    const old = histories(root);
    assert.equal(M.apply(root).changed, true);
    // work done with 0.4: a new ticket, and new evidence on an old one
    const cfg = loadConfig(root);
    T.openTicket(root, cfg, { key: 'NEW-9' });
    const made = addEvidence(root, 'NEW-9', { kind: 'file', actor: 'lead', summary: 'made after the upgrade', payload: { n: 1 } });
    addEvidence(root, 'DONE-1', { kind: 'file', actor: 'lead', summary: 'made after the upgrade', payload: { n: 2 } });
    closeStore(root);
    const dot = path.join(root, '.orgtomo');
    const pointerFile = path.join(dot, 'layout.json');
    const pointer = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
    const store = path.join(dot, 'v4', 'store.db');
    const bytes = () => sha256File(store);
    const before = bytes();
    const backups = fs.readdirSync(path.join(dot, 'backups'));
    // the pointer is lost (a partial restore, a clean-up of dot files, a sync tool)
    fs.rmSync(pointerFile);
    const lay = readLayout(root);
    assert.deepEqual([lay.layout, lay.pointer_missing], ['unknown', true], 'a workspace with a store is not an Orgtomo 0.3 workspace again');
    const p = M.plan(root);
    assert.deepEqual([p.ready, p.blocking.length], [false, 1]);
    assert.match(p.blocking[0], /The store of this workspace is here \(\.orgtomo\/v4\/store\.db\), and \.orgtomo\/layout\.json, the file that points at it, is missing\. Nothing was changed.*put \.orgtomo\/layout\.json back from your own backup.*orgtomo migrate status/);
    assert.throws(() => M.apply(root), (e) => e.code === 'MIGRATION_BLOCKED' && /Nothing was changed/.test(e.message) && /layout\.json, the file that points at it, is missing/.test(e.message));
    assert.throws(() => M.rollback(root), (e) => e.code === 'NOT_MIGRATED');
    // every command that needs the store says the same, and creates nothing in its place
    for (const fn of [() => T.block(root, cfg, 'RUN-4', { reason: 'The sandbox login expired and a new login is needed.' }), () => addEvidence(root, 'NEW-9', { kind: 'file', summary: 'x', payload: {} })]) assert.throws(fn, (e) => e.code === 'UNKNOWN_LAYOUT' && /is missing\. Nothing was changed/.test(e.message));
    assert.equal(bytes(), before, 'the store is byte for byte what it was');
    assert.deepEqual(fs.readdirSync(path.join(dot, 'backups')), backups, 'no second backup');
    assert.deepEqual(fs.readdirSync(path.join(dot, 'v4')).filter((f) => /staging/.test(f)), []);
    assert.ok(!fs.existsSync(pointerFile), 'no pointer was made up');
    // the way back: the store knows what its pointer said
    const st = M.status(root);
    assert.deepEqual([st.layout, st.upgrade_needed], ['unknown', false]);
    assert.ok(st.way_back.length >= 2 && /your own backup of this folder/.test(st.way_back[0]));
    const { installed_at: was, ...rest } = pointer;
    const { installed_at: now, ...again } = st.pointer_to_restore;
    assert.deepEqual(again, rest, 'everything the pointer said, but the minute it was written');
    assert.ok(was && now);
    assert.equal(bytes(), before, 'looking at the status changed nothing in the store');
    // a person writes the file again: the workspace is whole, with everything that was done under 0.4
    fs.writeFileSync(pointerFile, `${JSON.stringify(st.pointer_to_restore, null, 2)}\n`);
    assert.equal(readLayout(root).layout, 4);
    assert.deepEqual(T.listTickets(root).map((t) => t.key).sort(), [...Object.keys(old), 'NEW-9'].sort());
    assert.equal(verifyReceipt(root, 'NEW-9', made.id).ok, true);
    assert.equal(listEvidence(root, 'DONE-1').length, 18);
    assert.equal(M.apply(root).changed, false);
    assert.equal(M.status(root).from.backup, pointer.from.backup, 'a rollback still finds its backup');
  } finally { cleanupV3(ws); }
});

test('upgrade: a store file that is already there is never replaced or removed by the upgrade', () => {
  // ---- the upgrade stops between its two last steps: the store has its name, the pointer is not written yet
  {
    const ws = makeV3Workspace();
    try {
      const { root } = ws;
      const old = histories(root);
      const state = v3StateOf(root);
      assert.throws(() => withFault('migrate:between-store-and-pointer', () => M.apply(root)), (e) => e.code === 'SIMULATED_STOP');
      const store = path.join(root, '.orgtomo', 'v4', 'store.db');
      const before = sha256File(store);
      assert.equal(readLayout(root).pointer_missing, true);
      assert.deepEqual(histories(root), old, 'the tickets can still be read');
      assert.throws(() => M.apply(root), (e) => e.code === 'MIGRATION_BLOCKED');
      assert.equal(sha256File(store), before, 'the second run did not remove or rebuild the store');
      assert.deepEqual(v3StateOf(root), state);
      // this store is complete (it was checked before it got its name): writing the pointer finishes the upgrade
      fs.writeFileSync(path.join(root, '.orgtomo', 'layout.json'), `${JSON.stringify(M.status(root).pointer_to_restore, null, 2)}\n`);
      assert.equal(readLayout(root).layout, 4);
      assert.deepEqual(histories(root), old);
      assert.equal(M.apply(root).changed, false);
      assert.equal(M.status(root).origin, 'migrated');
    } finally { cleanupV3(ws); }
  }
  // ---- a file somebody else put where the store goes: it is not a leftover of this upgrade
  {
    const ws = makeV3Workspace();
    try {
      const { root } = ws;
      const state = v3StateOf(root);
      const store = path.join(root, '.orgtomo', 'v4', 'store.db');
      fs.mkdirSync(path.dirname(store), { recursive: true });
      const text = 'This file was here before the upgrade ran.\n'.repeat(20);
      fs.writeFileSync(store, text);
      fs.writeFileSync(`${store}-wal`, 'and this one too');
      assert.equal(M.plan(root).ready, false);
      assert.throws(() => M.apply(root), (e) => e.code === 'MIGRATION_BLOCKED');
      assert.deepEqual([fs.readFileSync(store, 'utf8'), fs.readFileSync(`${store}-wal`, 'utf8')], [text, 'and this one too']);
      assert.deepEqual(v3StateOf(root), state);
      assert.ok(!fs.existsSync(path.join(root, '.orgtomo', 'backups')) && !fs.existsSync(path.join(root, '.orgtomo', 'layout.json')));
      const st = M.status(root);
      assert.deepEqual([st.layout, st.pointer_to_restore], ['unknown', null], 'a file that is not a store says nothing about a pointer');
      assert.ok(st.way_back.some((w) => /move \.orgtomo\/v4\/store\.db/.test(w)));
      // the person moves it away: the upgrade runs from the old files, as it would have
      fs.renameSync(store, `${store}.aside`);
      fs.renameSync(`${store}-wal`, `${store}-wal.aside`);
      assert.equal(M.apply(root).changed, true);
      assert.equal(fs.readFileSync(`${store}.aside`, 'utf8'), text);
    } finally { cleanupV3(ws); }
  }
  // ---- leftovers under the staging name are the upgrade's own, and only those are cleared
  {
    const ws = makeV3Workspace();
    try {
      const { root } = ws;
      assert.throws(() => withFault('migrate:before-pointer', () => M.apply(root)), (e) => e.code === 'SIMULATED_STOP');
      assert.deepEqual(fs.readdirSync(path.join(root, '.orgtomo', 'v4')), ['store.db.staging'], 'a stop before the switch leaves the staging file only');
      assert.equal(readLayout(root).layout, 3);
      assert.equal(M.apply(root).changed, true);
      assert.deepEqual(fs.readdirSync(path.join(root, '.orgtomo', 'v4')).filter((f) => /staging/.test(f)), []);
    } finally { cleanupV3(ws); }
  }
});

test('upgrade: a new store that does not match the old files is not switched to', () => {
  // The stand-in faults make the import lose one evidence entry, or change the stage of one ticket, the way a defect in the import would.
  for (const [fault, want] of [['migrate:lose-evidence', /tickets 4 of 4, evidence (\d+) of (\d+)/], ['migrate:bend-ticket', /Ticket BLK-3 did not arrive as it was/]]) {
    const ws = makeV3Workspace();
    try {
      const { root } = ws;
      const before = v3StateOf(root);
      const old = histories(root);
      let said = '';
      assert.throws(() => withFault(fault, () => M.apply(root)), (e) => { said = e.message; return e.code === 'MIGRATION_MISMATCH' && want.test(e.message) && /Nothing was switched/.test(e.message); }, fault);
      if (fault === 'migrate:lose-evidence') { const [, got, all] = want.exec(said); assert.equal(Number(got), Number(all) - 1, 'the message says how many arrived and how many there were'); }
      assert.equal(readLayout(root).layout, 3, `${fault}: the workspace is still the old one`);
      assert.ok(!fs.existsSync(path.join(root, '.orgtomo', 'layout.json')) && !fs.existsSync(path.join(root, '.orgtomo', 'v4', 'store.db')), `${fault}: nothing points at the store that does not match`);
      assert.ok(!fs.existsSync(path.join(root, '.orgtomo', 'migrate.lock')), 'the lock is released');
      assert.deepEqual(v3StateOf(root), before);
      assert.deepEqual(histories(root), old);
      // without the defect the next run finishes, with every entry
      const r = M.apply(root);
      assert.deepEqual([r.changed, r.tickets, r.receipts], [true, 4, Object.keys(V3_TICKETS).reduce((n, key) => n + JSON.parse(V3.files[`vault/tickets/${key}/evidence/index.json`] || '[]').length, 0)]);
      assert.deepEqual(histories(root), old);
    } finally { cleanupV3(ws); }
  }
});

/** The stage machine that shipped with Orgtomo 0.3, as a workspace that copied it into orgtomo.config/ still has it. */
const STAGES_V03 = `# Our own copy of the stage machine (taken from Orgtomo 0.3).
version: 1
stages:
  - id: open
    owner: lead
    output: 00-ticket
    contract: ticket
    gates: [contract]
    lead_verify: false

  - id: understand
    owner: analyst
    output: 01-understanding
    contract: understanding
    gates: [contract, evidence, intake-check, no-blocking-questions]
    lead_verify: true

  - id: repro
    owner: reproducer
    output: 02-repro
    contract: repro
    gates: [contract, evidence, repro-proof, data-safe]
    lead_verify: true
    lite: light

  - id: plan
    owner: planner
    output: 03-plan
    contract: plan
    gates: [contract, evidence, plan-grounding, plan-coverage, naming-plan, self-review]
    lead_verify: true

  - id: build
    owner: builder
    before: [baseline]
    output: 04-build
    contract: build
    gates: [contract, scope-check, backup-check, naming-lint, comment-lint, format-lint, forbidden-lint, data-safe, deploy-check]
    lead_verify: true

  - id: test
    owner: tester
    output: 05-qa
    contract: qa
    gates: [contract, evidence, assertion-referee, rerun, no-regression, test-quality, data-safe]
    lead_verify: true
    on_verdict:
      field: verdict
      fail_value: fail
      goto: plan

  - id: review
    owner: reviewer
    output: 06-review
    contract: review
    gates: [contract, evidence, review-rubric, reviewer-independence]
    lead_verify: false
    lite: light
    on_verdict:
      field: verdict
      fail_value: changes
      goto: plan

  - id: handoff
    kind: human
    repeat_for: pipeline.targets
    steps: [deploy-pack, wait-human-deploy, parity-check, retest]

  - id: close
    owner: scribe
    after: [coach, cartographer]
    output: 08-comms
    contract: comms
    gates: [contract, comms-safe]
    lead_verify: false

  - id: done
    kind: terminal
`;

test('upgrade: an own stage machine that leaves out gates of this version is reported stage by stage, by the plan and by doctor', () => {
  const shipped = parse(read('spec/stages.yaml')).stages;
  const own = parse(STAGES_V03).stages;
  // what the shipped stages run and the copy does not, worked out here from the two files
  const expected = Object.fromEntries(shipped.filter((s) => s.gates && own.some((o) => o.id === s.id)).map((s) => [s.id, s.gates.filter((g) => !own.find((o) => o.id === s.id).gates.includes(g))]).filter(([, missing]) => missing.length));
  for (const [stage, gates] of [['test', ['claim-proof', 'qa-matrix', 'false-green']], ['build', ['behavior-scope']]]) for (const g of gates) assert.ok(expected[stage].includes(g), `${stage}: ${g}`);
  const ws = makeV3Workspace({ patch(files) { files['orgtomo.config/stages.yaml'] = STAGES_V03; } });
  // doctor reads the tools of the machine; in a test they are the folders of this workspace
  process.env.ORGTOMO_CLAUDE_HOME = path.join(ws.root, '_home', '.claude');
  process.env.ORGTOMO_SF_HOME = path.join(ws.root, '_home', '.sf');
  try {
    const { root } = ws;
    const p = M.plan(root);
    assert.equal(p.ready, true, 'an own stage machine is a choice of the workspace: it is reported, and it does not stop the upgrade');
    assert.deepEqual(p.own_stages.missing_gates, expected);
    assert.deepEqual(p.own_stages.missing_stages, shipped.filter((s) => s.gates && !own.some((o) => o.id === s.id)).map((s) => s.id));
    assert.ok(p.own_stages.missing_stages.includes('ask'));
    assert.match(p.warnings[0], /^Your own stages\.yaml \(orgtomo\.config\/stages\.yaml\) is used in place of the shipped stage machine, and it leaves out \d+ gate\(s\) that this version runs/, 'it is the first thing the plan warns about');
    for (const [stage, missing] of Object.entries(expected)) assert.ok(p.warnings.includes(`Your stages.yaml: stage "${stage}" does not run: ${missing.join(', ')}.`), stage);
    assert.ok(p.warnings.some((w) => /Your stages\.yaml has no stage "ask"/.test(w)));
    // the upgrade says it again, and names it in what to do next
    const a = M.apply(root);
    assert.equal(a.changed, true);
    assert.deepEqual(a.own_stages, p.own_stages);
    assert.match(a.next, /^Your own stages\.yaml leaves out gates of this version/);
    assert.ok(a.warnings.some((w) => /stage "test" does not run: .*claim-proof/.test(w)));
    // it is true: the test stage of this workspace runs none of them
    assert.deepEqual(loadSpec(root, 'stages').stages.find((x) => x.id === 'test').gates.filter((g) => expected.test.includes(g)), []);
    // doctor says the same, every time it runs
    const lines = () => doctor(root).checks.filter((c) => String(c.id).startsWith('stages'));
    const seen = lines();
    assert.deepEqual(seen.filter((c) => c.id !== 'stages:ask').map((c) => [c.id, c.level]), Object.keys(expected).map((stage) => [`stages:${stage}`, 'warn']));
    const test = seen.find((c) => c.id === 'stages:test');
    assert.equal(test.message, `Your own stages.yaml: stage "test" does not run the gate(s) ${expected.test.join(', ')}. This version runs them in that stage; their checks do not apply to your tickets.`);
    assert.match(test.fix, /orgtomo\.config\/stages\.yaml.*spec\/stages\.yaml/);
    assert.equal(seen.find((c) => c.id === 'stages:ask').level, 'warn');
    // the person adds the gates of one stage: that line is gone and the others stay
    const file = path.join(root, 'orgtomo.config', 'stages.yaml');
    const shippedTest = shipped.find((x) => x.id === 'test').gates;
    fs.writeFileSync(file, STAGES_V03.replace('gates: [contract, evidence, assertion-referee, rerun, no-regression, test-quality, data-safe]', `gates: [${shippedTest.join(', ')}]`));
    assert.ok(!lines().some((c) => c.id === 'stages:test') && lines().some((c) => c.id === 'stages:build'));
    // a copy that runs everything the shipped one runs, and more, is fine and is said to be
    fs.writeFileSync(file, read('spec/stages.yaml').replace('gates: [contract, comms-safe]', 'gates: [contract, comms-safe, data-safe]'));
    assert.deepEqual(lines().map((c) => [c.id, c.level]), [['stages', 'ok']]);
    // no copy, nothing to say
    fs.rmSync(file);
    assert.deepEqual(lines(), []);
  } finally { cleanupV3(ws); }
  // the plan of a workspace whose copy runs every shipped gate, or that has no copy, has nothing to report
  for (const files of [{ 'orgtomo.config/stages.yaml': read('spec/stages.yaml').replace('gates: [contract, comms-safe]', 'gates: [contract, comms-safe, data-safe]') }, {}]) {
    const plain = makeV3Workspace({ patch(f) { Object.assign(f, files); } });
    try {
      const p = M.plan(plain.root);
      assert.deepEqual([p.ready, p.own_stages, p.warnings.filter((w) => /stages\.yaml/.test(w))], [true, undefined, []]);
    } finally { cleanupV3(plain); }
  }
});

test('upgrade: the migrate command: plan for everyone, apply and rollback for a human only', () => {
  const ws = makeV3Workspace();
  try {
    const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ws.root, env: { ...process.env, ORGTOMO_WORKSPACE: ws.root, ...env } });
    const p = cli(['migrate', 'plan'], { ORGTOMO_ACTOR: 'lead' });
    assert.equal(p.status, 0, p.stderr);
    assert.equal(JSON.parse(p.stdout).ready, true);
    const a = cli(['migrate', 'apply'], { ORGTOMO_ACTOR: 'lead' });
    assert.equal(a.status, 2);
    assert.equal(JSON.parse(a.stderr).code, 'HUMAN_ONLY');
    assert.equal(JSON.parse(cli(['migrate', 'status']).stdout).upgrade_needed, true);
    assert.equal(JSON.parse(cli(['status']).stdout).length, 4, 'reading the tickets of an old workspace still works');
    const b = cli(['block', 'RUN-4', '--reason', 'The sandbox login expired and needs a new login.'], { ORGTOMO_ACTOR: 'lead' });
    assert.equal(JSON.parse(b.stderr).code, 'MIGRATION_NEEDED');
  } finally { cleanupV3(ws); }
});

// ------------------------------------------------------------------ self-check

test('self-check: every test file is found by one rule and run by the test script', () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'fixtures' ? [] : walk(path.join(dir, e.name))) : e.name.endsWith('.test.mjs') ? [path.relative(REPO, path.join(dir, e.name)).split(path.sep).join('/')] : []));
  const independent = walk(path.join(REPO, 'tests')).sort();
  assert.deepEqual(discoverTests(), independent);
  const listed = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'test.mjs'), '--list'], { encoding: 'utf8', cwd: REPO });
  assert.deepEqual(listed.stdout.trim().split('\n'), independent, 'the runner runs exactly the files that exist');
  for (const f of independent) assert.match(read(f), /^test\(/m, `${f} registers at least one test`);
  assert.ok(independent.includes('tests/v040-migration.test.mjs'));
  const pkg = JSON.parse(read('package.json'));
  assert.deepEqual(testSetProblems(pkg, independent, strayTests()), []);
  // a file that looks like a test and would be skipped is a problem
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-repo-'));
  try {
    fs.mkdirSync(path.join(tmp, 'tests', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'engine'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'tests', 'a.test.mjs'), '');
    fs.writeFileSync(path.join(tmp, 'tests', 'deep', 'b.test.mjs'), '');
    fs.writeFileSync(path.join(tmp, 'tests', 'c.test.js'), '');
    fs.writeFileSync(path.join(tmp, 'engine', 'd.test.mjs'), '');
    assert.deepEqual(discoverTests(tmp), ['tests/a.test.mjs', 'tests/deep/b.test.mjs']);
    assert.deepEqual(strayTests(tmp), ['engine/d.test.mjs', 'tests/c.test.js']);
    assert.equal(testSetProblems({ scripts: { test: 'node --test tests/a.test.mjs' } }, discoverTests(tmp), strayTests(tmp)).length, 3);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('self-check: a gate that nothing runs, and a command that is not described, fail the self-check', () => {
  const stages = parse(read('spec/stages.yaml')).stages;
  const gates = parse(read('spec/gates.yaml')).gates;
  const readRepo = (f) => (fs.existsSync(path.join(REPO, f)) ? read(f) : null);
  assert.deepEqual(orphanGates(stages, gates, readRepo), []);
  assert.deepEqual(orphanGates(stages, { ...gates, lonely: { impl: 'lonely' } }, readRepo), ['gate "lonely" is in no stage and names no caller (used_by)']);
  assert.deepEqual(orphanGates(stages, { ...gates, lonely: { impl: 'lonely', used_by: 'engine/nowhere.js' } }, readRepo), ['gate "lonely": used_by "engine/nowhere.js" is not a file of the repository']);
  assert.deepEqual(orphanGates(stages, { ...gates, lonely: { impl: 'lonelyCheck', used_by: 'engine/cli.js' } }, readRepo), ['gate "lonely": engine/cli.js does not run it']);
  assert.deepEqual(commandProblems(COMMANDS, read('docs/COMMANDS.md')), []);
  const undocumented = Object.assign(() => ({}), { summary: 'x' });
  assert.deepEqual(commandProblems({ 'never-documented': undocumented }, read('docs/COMMANDS.md')), ['command "never-documented" is not described in docs/COMMANDS.md']);
  const check = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'check.mjs')], { encoding: 'utf8', cwd: REPO });
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /^ok: /);
});

test('self-check: the test process is isolated: its own home folder, no credentials, stand-in orgs only', () => {
  assert.equal(process.env.ORGTOMO_OFFLINE, '1');
  assert.ok(process.env.ORGTOMO_HOME.startsWith(fs.realpathSync(os.tmpdir())) || process.env.ORGTOMO_HOME.startsWith(os.tmpdir()), 'ORGTOMO_HOME is a temporary folder');
  for (const k of Object.keys(process.env)) assert.ok(!/^(SF_|SFDX_|ANTHROPIC_|GH_TOKEN|GITHUB_TOKEN)/.test(k), `${k} must not reach a test`);
  const ws = makeWorkspace();
  try {
    assert.ok(process.env.ORGTOMO_SF_BIN.endsWith('fake-sf.mjs'));
    assert.ok(projectOf(ws.root).projectId.startsWith('prj_'));
    assert.ok(process.env.ORGTOMO_HOME.startsWith(ws.root), 'each test workspace has its own registry');
  } finally { cleanup(ws); }
});

test('self-check: the packed package installs and runs outside the checkout', { timeout: 120_000 }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-pack-'));
  try {
    const pack = spawnSync('npm', ['pack', '--json', '--pack-destination', tmp], { encoding: 'utf8', cwd: REPO });
    assert.equal(pack.status, 0, pack.stderr);
    const info = JSON.parse(pack.stdout)[0];
    const names = info.files.map((f) => f.path);
    for (const must of ['engine/cli.js', 'engine/lib/store.js', 'engine/lib/migrate.js', 'spec/stages.yaml', 'spec/gates.yaml', 'docs/COMMANDS.md', '.claude-plugin/plugin.json', 'hooks/hooks.json', 'sf-skills.lock', 'LICENSE', 'NOTICE']) assert.ok(names.includes(must), `${must} ships`);
    // no test, script or CI file, no environment file, and no name that holds a machine path, a secret or a word a maintainer
    // lists as private (ORGTOMO_FORBIDDEN_STRINGS: such words come from the environment of the run, never from this file)
    for (const f of names) assert.ok(!/^(tests|scripts|\.github)\//.test(f) && !/\.env$/.test(f) && scanText(f, [...SECRET_PATTERNS, ...extraPatterns()]).length === 0, `${f} must not ship`);
    // and nothing outside what the package names: a working note, a state file or a login file put next to the code is not packed
    assert.deepEqual(packProblems(REPO, names), []);
    assert.deepEqual(packProblems(REPO, [...names, 'notes/plan-of-work.md', 'work-state.json']).map((x) => x.split(':')[0]), ['notes/plan-of-work.md', 'work-state.json'], 'the rule sees a file the package does not name');
    const x = spawnSync('tar', ['-xzf', path.join(tmp, info.filename), '-C', tmp], { encoding: 'utf8' });
    assert.equal(x.status, 0, x.stderr);
    const pkgDir = path.join(tmp, 'package');
    const cli = path.join(pkgDir, 'engine', 'cli.js');
    const v = spawnSync(process.execPath, [cli, 'version'], { encoding: 'utf8', cwd: tmp });
    assert.equal(v.stdout.trim(), JSON.parse(read('package.json')).version);
    // a new synthetic workspace made by the packed engine
    const wsRoot = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(wsRoot, 'orgtomo.config'), { recursive: true });
    fs.writeFileSync(path.join(wsRoot, 'orgtomo.config', 'orgs.yaml'), 'company: Packed Co\norgs:\n  dev: { alias: p-dev, role: build }\n  uat: { alias: p-uat, role: test }\n  prod: { alias: p-prod, role: production }\n');
    const env = { ...process.env, ORGTOMO_WORKSPACE: wsRoot, ORGTOMO_HOME: path.join(tmp, 'home', '.orgtomo') };
    const made = spawnSync(process.execPath, ['--input-type=module', '-e', `import { setup } from ${JSON.stringify(path.join(pkgDir, 'engine', 'lib', 'setup.js'))}; console.log(JSON.stringify(setup(${JSON.stringify(wsRoot)})));`], { encoding: 'utf8', cwd: tmp, env });
    assert.equal(made.status, 0, made.stderr);
    const out = JSON.parse(made.stdout);
    assert.deepEqual(out.errors, []);
    assert.match(out.project, /^prj_/);
    const st = spawnSync(process.execPath, [cli, 'migrate', 'status'], { encoding: 'utf8', cwd: wsRoot, env });
    assert.equal(JSON.parse(st.stdout).layout, 4);
    const pr = spawnSync(process.execPath, [cli, 'project', 'show'], { encoding: 'utf8', cwd: wsRoot, env });
    assert.equal(JSON.parse(pr.stdout).label, 'Packed Co');
    const opened = spawnSync(process.execPath, [cli, 'ticket', 'open', 'PK-1'], { encoding: 'utf8', cwd: wsRoot, env });
    assert.equal(JSON.parse(opened.stdout).stage, 'open', opened.stderr);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ stand-ins

test('stand-ins: the same seed replays to the same events; ids and times are the only difference', () => {
  const a = scenario(7);
  const b = scenario(7);
  const c = scenario(8);
  assert.deepEqual(normalize(a.sim), normalize(b.sim));
  assert.deepEqual(normalize(a.sf), normalize(b.sf));
  assert.equal(a.firstElement, b.firstElement, 'same seed, same generated ids');
  assert.notEqual(a.firstElement, c.firstElement, 'another seed gives other ids');
  assert.deepEqual(normalize(a.sim), normalize(c.sim), 'and still the same events');
  assert.deepEqual(a.after, { Subject: 'Printer on floor 2', Reason__c: null });
  // every entry says who asked, for which scope, and how it ended
  for (const e of a.sim) { assert.ok(e.seq > 0 && e.t && e.adapter && e.op && e.outcome, JSON.stringify(e)); assert.ok(e.scope.actor); }
  assert.deepEqual(a.sim.map((e) => `${e.adapter}:${e.op}:${e.outcome}`), ['tracker:get:ok', 'tracker:comment:denied:READ_ONLY', 'browser:open:ok', 'browser:fill:ok', 'browser:save:ok', 'browser:read:ok']);
  // the first read of an org asks it who it is (the org, then the logged-in user); the answer is then good for further reads
  assert.deepEqual(a.sf.map((e) => `${e.scope.org}:${e.op}:${e.outcome}`), ['t-dev:data query:ok', 't-dev:org display:ok', 't-dev:data query:ok', 't-dev:data query:error:SimulatedFault']);
  assert.deepEqual(a.sim.map((e) => e.t), [1, 2, 3, 4, 5, 6].map((n) => new Date(Date.parse('2026-01-05T09:00:00.000Z') + n * 1000).toISOString()), 'the clock is logical: one tick per request');

  /** One scenario across the three stand-ins, with one planned failure of the Salesforce CLI. Returns the journals. */
  function scenario(seed) {
    const ws = makeWorkspace();
    try {
      const state = JSON.parse(fs.readFileSync(ws.stateFile, 'utf8'));
      fs.writeFileSync(ws.stateFile, JSON.stringify({ ...state, faults: [{ op: 'data query', org: 't-dev', skip: 2, times: 1, message: 'sObject type Missing__c is not supported' }] }));
      const sim = createSim({ seed });
      const tracker = fakeTracker(sim, { project: 'CS', issues: { 'CS-184': { title: 'Reason is set on a Subject-only edit', type: 'bug' } } });
      const browser = fakeBrowser(sim, { records: { 'case-7': { Subject: 'Printer', Reason__c: null } } });
      tracker.get('CS-184', { actor: 'lead' });
      assert.throws(() => tracker.comment('CS-184', 'fixed', { actor: 'scribe' }), (e) => e.code === 'READ_ONLY');
      const page = browser.open('case-7');
      browser.fill('case-7', 'Subject', 'Printer on floor 2');
      browser.save('case-7');
      const after = browser.read('case-7');
      O.query(ws.root, ws.cfg, { org: 'dev', soql: 'SELECT Id, Subject FROM Case LIMIT 5' });
      assert.throws(() => O.query(ws.root, ws.cfg, { org: 'dev', soql: 'SELECT Id FROM Missing__c LIMIT 1' }), /Query failed on "dev": sObject type Missing__c is not supported/);
      return { sim: sim.journal, sf: readSfJournal(ws.stateFile), firstElement: page.elements[0].id, after };
    } finally { cleanup(ws); }
  }
});

test('stand-ins: a planned fault fires where it was planned, is journaled, and is used up', () => {
  const sim = createSim({ seed: 3 });
  const browser = fakeBrowser(sim, { records: { r1: { Subject: 'a' } } });
  sim.fault({ adapter: 'browser', op: 'save' }, { kind: 'disconnect', times: 1 });
  browser.open('r1');
  browser.fill('r1', 'Subject', 'b');
  assert.throws(() => browser.save('r1'), (e) => e.fault === 'disconnect');
  assert.deepEqual(browser.read('r1'), { Subject: 'a' }, 'the save that was cut never reached the server');
  browser.save('r1');
  assert.deepEqual(browser.read('r1'), { Subject: 'b' });
  assert.deepEqual(sim.journal.map((e) => e.outcome), ['ok', 'ok', 'fault:disconnect', 'ok', 'ok', 'ok']);
});

test('stand-ins: the offline guard: a real network request or a real command-line tool fails the test', async () => {
  await assert.rejects(() => fetch('https://example.com/'), (e) => e.code === 'ORGTOMO_OFFLINE');
  assert.throws(() => net.connect(443, 'example.com'), (e) => e.code === 'ORGTOMO_OFFLINE');
  assert.throws(() => spawnSync('sf', ['org', 'list']), (e) => e.code === 'ORGTOMO_OFFLINE');
  assert.throws(() => spawnSync('/usr/local/bin/sf', ['org', 'login', 'web']), (e) => e.code === 'ORGTOMO_OFFLINE');
  assert.throws(() => spawnSync('gh', ['auth', 'status']), (e) => e.code === 'ORGTOMO_OFFLINE');
  assert.throws(() => spawnSync('curl', ['https://example.com']), (e) => e.code === 'ORGTOMO_OFFLINE');
  // the engine with no stand-in configured would start the real CLI: refused
  const keep = process.env.ORGTOMO_SF_BIN;
  delete process.env.ORGTOMO_SF_BIN;
  try { assert.throws(() => O.runSf(['org', 'list']), (e) => e.code === 'ORGTOMO_OFFLINE'); } finally { if (keep) process.env.ORGTOMO_SF_BIN = keep; }
  // a process started by a test is under the same rule
  const child = spawnSync(process.execPath, ['-e', "fetch('https://example.com/').then(() => process.exit(0), (e) => { console.error(e.code); process.exit(7); })"], { encoding: 'utf8' });
  assert.equal(child.status, 7);
  assert.match(child.stderr, /ORGTOMO_OFFLINE/);
  // this machine itself stays reachable (the control panel tests need it)
  const server = net.createServer((sock) => sock.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const got = await new Promise((resolve, reject) => { const s = net.connect(server.address().port, '127.0.0.1'); let d = ''; s.on('data', (x) => { d += x; }); s.on('end', () => resolve(d)); s.on('error', reject); });
  server.close();
  assert.equal(got, 'ok');
});

test('stand-ins: the stand-in Salesforce CLI answers "who am I" with a token, and the engine never keeps it', () => {
  const ws = makeWorkspace();
  try {
    const r = O.runSf(['org', 'display', '--target-org', 't-dev']);
    assert.equal(r.ok, true);
    assert.equal(r.result.username, 't-dev@example.test');
    assert.match(r.result.accessToken, /MUST-NEVER-BE-STORED/);
    closeStore(ws.root);
  } finally { cleanup(ws); }
});
