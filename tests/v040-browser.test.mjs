// 0.4 browser execution: isolated sessions, replayable journeys, recovery from
// a save whose answer was lost, and minimal proof. Everything runs against the
// stand-in browser and the synthetic org in tests/fixtures/browser. The real
// Playwright driver is covered by contract tests against a stand-in of the
// Playwright API; it was not run against a real browser (docs/VERIFICATION.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { use, fakeState, HERE } from './helpers.mjs';
import { readSfJournal, normalize } from './fixtures/sim.mjs';
import { JOURNEY_IDS, JOURNEYS, runJourney, makeClient } from './fixtures/browser/journeys.mjs';
import { createStandinDriver } from './fixtures/browser/driver.mjs';
import { seedCase, seedTask } from './fixtures/browser/world.mjs';
import { createPlaywrightApi } from './fixtures/browser/playwright-api.mjs';
import * as J from '../engine/lib/browser/index.js';
import { createPlaywrightDriver, loadPlaywright } from '../engine/lib/browser/playwright-driver.js';
import { sameOrgHost } from '../engine/lib/browser/session.js';
import { HUMAN_ACTIONS } from '../engine/lib/human-actions.js';
import { handle } from '../engine/lib/hook.js';
import * as O from '../engine/lib/org.js';
import { assertClaim } from '../engine/lib/claims.js';
import { readEvidencePayload, verifyReceipt } from '../engine/lib/evidence.js';
import { listEffects, reconcile } from '../engine/lib/effects.js';
import { getJob, listJobs, listLeases } from '../engine/lib/leases.js';
import { projectOf } from '../engine/lib/scope.js';
import { closeStore } from '../engine/lib/store.js';
import { loadDefault, validateConfig, CONFIG_FILES } from '../engine/lib/config.js';
import { sha256File } from '../engine/lib/util.js';

const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const FIXTURES = path.join(HERE, 'fixtures', 'browser');
const EDIT = { role: 'dialog', name: 'Edit Case' };
const show = (v) => JSON.stringify(v, null, 1);
const code = (c) => (e) => e.code === c;
const payloadOf = (c, id) => readEvidencePayload(c.root, c.key, id).payload;
const sharedHome = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-home-')), '.orgtomo');
/** A journal that two runs can be compared by: times, ids and profile names are taken out. */
const comparable = (journal) => normalize(journal.map((e) => ({ ...e, scope: { ...e.scope, profile: 'profile' } })));
/** Every file under a folder, as text (to look for something that must not be anywhere). */
const allText = (dir) => fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile() && !/\.db(-wal|-shm)?$/.test(e.name)).map((e) => { const f = path.join(e.parentPath ?? e.path, e.name); return { file: f, text: fs.readFileSync(f, 'utf8') }; });

// ------------------------------------------------------------------ the twelve journeys

for (const id of JOURNEY_IDS) {
  test(`journey ${id}: the business oracle is met and the negative control is caught`, async () => {
    const r = await runJourney(id, { seed: 3 });
    assert.equal(r.oracle.ok, true, `oracle: ${show(r.oracle)}`);
    assert.equal(r.control.ok, true, `control: ${show(r.control)}`);
  });
}

// ------------------------------------------------------------------ isolated sessions

test('sessions: two clients with similar hosts and the same labels share no login and no page state', async () => {
  const home = sharedHome();
  const a = makeClient({ seed: 5, home, company: 'Service', stem: 'testco', orgNo: 1 });
  const b = makeClient({ seed: 5, home, company: 'Service', stem: 'testco1', orgNo: 2 });
  try {
    const caseA = seedCase(a.world);
    const caseB = seedCase(b.world);
    assert.equal(caseA, caseB, 'the same seed: both orgs hold a case with the same id, number and labels');
    assert.equal(a.world.user().id, b.world.user().id, 'and a user with the same id');
    // One machine and one network: the browser can reach both orgs. Only the engine keeps them apart.
    const browser = createStandinDriver({ worlds: [a.world, b.world] });
    use(a.ws);
    const sa = await J.openSession(a.root, a.cfg, { org: 'dev', driver: browser, holder: 'run-a' });
    use(b.ws);
    const sb = await J.openSession(b.root, b.cfg, { org: 'dev', driver: browser, holder: 'run-b' });
    assert.notEqual(sa.identity.id, sb.identity.id);
    assert.notEqual(sa.identity.dir, sb.identity.dir);
    for (const [c, s] of [[a, sa], [b, sb]]) {
      use(c.ws);
      assert.ok(s.identity.dir.startsWith(path.join(home, 'browser', projectOf(c.root).projectId) + path.sep), 'the profile sits in the folder of its own project');
      assert.equal(J.personalBrowserRoots().some((p) => s.identity.dir.startsWith(p)), false, 'never in the profile folder of a browser a person uses');
      assert.deepEqual((await s.handle.sessionHosts()).sort(), c.world.hosts().sort(), 'the profile holds a login for its own org only');
      assert.equal((await s.handle.whoami()).org_id, c.world.read().orgId);
    }
    // The same record, the same buttons. What client A types and saves stays with client A.
    const record = (c) => `https://${c.world.host}/lightning/r/Case/${caseA}/view`;
    await sa.handle.goto(record(a));
    await sb.handle.goto(record(b));
    await sa.handle.act({ role: 'button', name: 'Edit' }, 'click');
    await sa.handle.act({ role: 'textbox', name: 'Subject', scope: EDIT }, 'fill', { value: 'Only client A typed this' });
    assert.equal((await sb.handle.resolve(EDIT)).items.length, 0, 'the dialog that is open for client A is not open for client B');
    await sa.handle.act({ role: 'button', name: 'Save', scope: EDIT }, 'click');
    assert.equal(a.world.record('Case', caseA).Subject, 'Only client A typed this');
    assert.equal(b.world.record('Case', caseB).Subject, 'Printer does not print');
    // Client B's browser is sent to client A's org: B's login does not work there, and the engine stops at once.
    await sb.handle.goto(record(a));
    assert.notEqual(await sb.handle.signedIn(), 'yes');
    use(b.ws);
    await assert.rejects(J.verifySession(b.root, b.cfg, sb, 'step'), code('UNEXPECTED_ORIGIN'));
    await J.closeSession(b.root, sb);
    use(a.ws);
    await J.closeSession(a.root, sa);
    // Client A's profile folder is put in the place of client B's: it is recognised and not opened.
    fs.rmSync(sb.identity.dir, { recursive: true });
    fs.cpSync(sa.identity.dir, sb.identity.dir, { recursive: true });
    use(b.ws);
    const opened = a.world.journal().filter((e) => e.op === 'open').length;
    await assert.rejects(J.openSession(b.root, b.cfg, { org: 'dev', driver: browser, holder: 'run-b2' }), code('SESSION_LEAK'));
    assert.equal(a.world.journal().filter((e) => e.op === 'open').length, opened, 'no browser was started on the foreign profile');
    assert.throws(() => J.ensureIdentity(b.root, { org: 'dev', orgId: sb.expected.org_id, principal: sb.expected.principal }), code('SESSION_LEAK'), 'the identity is not handed out with a foreign folder behind it');
    assert.throws(() => J.checkMarker(b.root, { ...sb.identity, dir: sa.identity.dir }), code('SESSION_LEAK'), 'a folder outside the project is never accepted');
    assert.equal(sameOrgHost(b.world.hosts(), a.world.host), false, 'a host that differs in one character is another org');
  } finally { a.close(); b.close(); fs.rmSync(path.dirname(home), { recursive: true, force: true }); }
});

test('sessions: another host after the login, another user, or no sandbox answer stop before any click', async () => {
  const play = async ({ rules = {}, journey = 'scoped-save', before = () => {} }) => {
    const c = makeClient({ seed: 6, rules });
    try {
      const caseId = seedCase(c.world);
      before(c);
      const r = await c.run(JOURNEYS[journey], { caseId, subject: 'Must not be saved' });
      const stored = r.evidence ? JSON.stringify(payloadOf(c, r.evidence)) : '';
      return { outcome: r.outcome, code: r.code, actions: c.pageActions(), logins: c.journal().filter((e) => e.op === 'login').length, opened: c.journal().filter((e) => e.op === 'open').length, saves: c.activations('Save'), subject: c.world.record('Case', caseId).Subject, job: getJob(c.root, r.job).state, effects: listEffects(c.root, { ticket: c.key }).length, stored };
    } finally { c.close(); }
  };
  const untouched = (r) => r.saves === 0 && r.subject === 'Printer does not print' && r.effects === 0 && r.job === 'failed';

  const elsewhere = await play({ rules: { login_redirect: 'https://elsewhere.example.test/landing' } });
  assert.deepEqual([elsewhere.outcome, elsewhere.code, elsewhere.actions], ['HOLD', 'UNEXPECTED_ORIGIN', 0], show(elsewhere));
  assert.ok(untouched(elsewhere));
  assert.doesNotMatch(elsewhere.stored, /otp=|OTP\d/, 'the login link is not in the stored result');

  const otherUser = await play({ rules: { login_as: 'SupportRep' } });
  assert.deepEqual([otherUser.outcome, otherUser.code, otherUser.actions], ['HOLD', 'ACTOR_CHANGED', 0], show(otherUser));
  assert.ok(untouched(otherUser));

  // The user changes in the middle of the journey (somebody logged in as another user in this profile).
  const swapped = await play({ rules: { swap_user_after_ops: { n: 3, persona: 'SupportRep' } } });
  assert.deepEqual([swapped.outcome, swapped.code], ['HOLD', 'ACTOR_CHANGED'], show(swapped));
  assert.ok(untouched(swapped), 'the step that saves was never reached');

  // The org answers "I am not a sandbox": nothing is opened at all.
  const notSandbox = await play({ before: (c) => fakeState(c.ws, { production: ['t-prod', 't-dev'] }) });
  assert.deepEqual([notSandbox.outcome, notSandbox.code, notSandbox.opened, notSandbox.logins], ['HOLD', 'ROLE_MISMATCH', 0, 0], show(notSandbox));
  const personaNotSandbox = await play({ journey: 'case-subject-edit', before: (c) => fakeState(c.ws, { production: ['t-prod', 't-dev-rep'] }) });
  assert.deepEqual([personaNotSandbox.outcome, personaNotSandbox.code, personaNotSandbox.opened], ['HOLD', 'NO_SANDBOX_CONFIRMATION', 0], show(personaNotSandbox));
});

test('sessions: a profile that holds a login of another org is not used, and production is never opened', async () => {
  const c = makeClient({ seed: 7, orgs: ['dev', 'uat'] });
  try {
    const caseId = seedCase(c.world);
    const first = await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'First clean run' });
    assert.equal(first.outcome, 'PASS', show(first));
    const profile = J.listIdentities(c.root).find((i) => i.org === 'dev').dir;
    c.worlds.uat.humanSignsIn(profile); // a login of the other org ends up in this profile
    const before = { actions: c.pageActions(), logins: c.journal().filter((e) => e.op === 'login').length };
    const leak = await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'Second run' });
    assert.deepEqual([leak.outcome, leak.code], ['HOLD', 'SESSION_LEAK'], show(leak));
    assert.deepEqual({ actions: c.pageActions(), logins: c.journal().filter((e) => e.op === 'login').length }, before, 'no page was opened and nothing was clicked');
    assert.equal(c.world.record('Case', caseId).Subject, 'First clean run');
    // Production: refused before the org is contacted in any way.
    await assert.rejects(c.run(JOURNEYS['scoped-save'], { caseId, subject: 'Never' }, { org: 'prod' }), code('PRODUCTION'));
    await assert.rejects(J.openSession(c.root, c.cfg, { org: 'prod', driver: c.driver, holder: 'x' }), code('PRODUCTION'));
    assert.equal(readSfJournal(c.ws.stateFile).filter((e) => e.scope.org === 't-prod').length, 0);
  } finally { c.close(); }
});

test('sessions: one session per org and user at a time, and a session opened to look cannot change anything', async () => {
  const c = makeClient({ seed: 8 });
  try {
    use(c.ws);
    const one = await J.openSession(c.root, c.cfg, { org: 'dev', driver: c.driver, holder: 'one' });
    await assert.rejects(J.openSession(c.root, c.cfg, { org: 'dev', driver: c.driver, holder: 'two' }), code('LEASE_HELD'));
    // Another user of the same org has another profile and another lease.
    const rep = await J.openSession(c.root, c.cfg, { org: 'dev', persona: 'SupportRep', driver: c.driver, holder: 'three' });
    assert.notEqual(rep.identity.dir, one.identity.dir);
    assert.equal(rep.expected.user_id, c.world.user('SupportRep').id);
    assert.deepEqual(J.listSessions(c.root).map((s) => [s.persona, s.in_use, s.used_by]), [[null, true, 'one'], ['SupportRep', true, 'three']]);
    await J.assertSafeForEffect(c.root, c.cfg, one, 'a save');
    await J.closeSession(c.root, one);
    await J.closeSession(c.root, rep);
    assert.equal(listLeases(c.root).filter((l) => l.name.startsWith('browser:')).length, 0);
    const look = await J.openSession(c.root, c.cfg, { org: 'dev', driver: c.driver, holder: 'four', mutable: false });
    await assert.rejects(J.assertSafeForEffect(c.root, c.cfg, look, 'a save'), code('READ_ONLY_SESSION'));
    await J.closeSession(c.root, look);
    // A lease that ran out while the holder slept: the holder may not change anything any more.
    const slow = await J.openSession(c.root, c.cfg, { org: 'dev', driver: c.driver, holder: 'five', ttlMs: 1 });
    await new Promise((r) => { setTimeout(r, 15); });
    await assert.rejects(J.assertSafeForEffect(c.root, c.cfg, slow, 'a save'), code('STALE_LEASE'));
    await J.closeSession(c.root, slow);
  } finally { c.close(); }
});

test('sessions: a redirect or a new window that leaves the org stops the journey before the next action', async () => {
  const viaReport = { ...JOURNEYS['scoped-save'], id: 'edit-after-report', title: 'Open the report, then change the subject', steps: [{ id: 'open-report', action: 'click', locator: { role: 'button', name: 'Open Report' } }, ...JOURNEYS['scoped-save'].steps] };
  const play = async (link, { silent = false } = {}) => {
    const c = makeClient({ seed: 9, rules: { report_link: link } });
    try {
      const caseId = seedCase(c.world);
      // "silent": a driver that does not report where the browser went. The engine must not depend on being told.
      const driver = silent ? { name: 'silent', open: async (o) => { const h = await c.driver.open(o); h.drain = async () => []; return h; } } : c.driver;
      const r = await c.run(viaReport, { caseId, subject: 'After the report' }, { driver });
      return { outcome: r.outcome, code: r.code, edits: c.activations('Edit'), saves: c.activations('Save'), stored: JSON.stringify(payloadOf(c, r.evidence)), events: payloadOf(c, r.evidence).session_events };
    } finally { c.close(); }
  };
  // Left for good, a new window elsewhere, a detour through another site that came back, a window elsewhere that closed itself.
  for (const link of ['redirect-out', 'popup-out', 'bounce', 'popup-out-closed']) {
    const r = await play(link);
    assert.deepEqual([r.outcome, r.code, r.edits, r.saves], ['HOLD', 'UNEXPECTED_ORIGIN', 0, 0], `${link}: ${show({ ...r, stored: undefined })}`);
    assert.doesNotMatch(r.stored, /NOT-A-REAL-TOKEN|token=/, 'the address of the other site is kept without its query string');
    assert.ok(r.events.some((e) => e.host === 'reports.other-site.example.test'), 'the host that was left to is on record');
  }
  // Even when the driver reports nothing, a page or a window that sits on another site is found by asking where the pages are.
  for (const link of ['redirect-out', 'popup-out']) {
    const r = await play(link, { silent: true });
    assert.deepEqual([r.outcome, r.code, r.edits, r.saves], ['HOLD', 'UNEXPECTED_ORIGIN', 0, 0], `${link}, silent driver: ${show({ ...r, stored: undefined })}`);
  }
  // A new window on the org's own host, with the same user, is fine.
  const inside = await play('popup-in');
  assert.deepEqual([inside.outcome, inside.saves], ['PASS', 1], show({ ...inside, stored: undefined }));
});

test('sessions: a browser that fails closes the run properly, and its error text never carries the login link', async () => {
  const c = makeClient({ seed: 10 });
  try {
    const caseId = seedCase(c.world);
    const wrap = (change) => ({ name: 'failing', open: async (o) => { const h = await c.driver.open(o); change(h); return h; } });
    const ended = (r) => ({ outcome: r.outcome, code: r.code, run: J.getRun(c.root, r.run).state, job: getJob(c.root, r.job).state, leases: listLeases(c.root).filter((l) => l.live).length, text: JSON.stringify([r, payloadOf(c, r.evidence)]) });
    // The browser does not start at all.
    const noStart = ended(await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'No browser' }, { driver: { name: 'broken', open: async () => { throw new Error("browserType.launchPersistentContext: Chromium distribution 'chrome' is not found"); } } }));
    assert.deepEqual([noStart.outcome, noStart.code, noStart.run, noStart.job, noStart.leases], ['HOLD', 'DRIVER_ERROR', 'held', 'failed', 0], show(noStart));
    assert.match(noStart.text, /The browser could not be started/);
    // The browser fails on the login link and quotes the address in its error.
    const onLogin = ended(await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'No login' }, { driver: wrap((h) => { const goto = h.goto.bind(h); h.goto = async (u) => { if (u.includes('frontdoor')) throw new Error(`page.goto: net::ERR_CONNECTION_RESET at ${u}`); return goto(u); }; }) }));
    assert.deepEqual([onLogin.outcome, onLogin.code, onLogin.run, onLogin.job, onLogin.leases], ['HOLD', 'LOGIN_FAILED', 'held', 'failed', 0], show(onLogin));
    assert.doesNotMatch(onLogin.text, /otp=|OTP\d|frontdoor/);
    // The browser fails in the middle of a step and quotes an address with a session value.
    let looks = 0;
    const midStep = ended(await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'Lost page' }, { driver: wrap((h) => { const resolve = h.resolve.bind(h); h.resolve = async (l, o) => { looks += 1; if (looks === 2) throw Object.assign(new Error(`locator.count: Target page closed while loading https://${c.world.lightningHost}/lightning/r/Case/${caseId}/view?sid=00Dxx0000001gPL!AR8AQOnlyForThisTest.0000000001`), { name: 'TargetClosedError' }); return resolve(l, o); }; }) }));
    assert.deepEqual([midStep.outcome, midStep.code, midStep.run, midStep.job, midStep.leases], ['HOLD', 'DRIVER_ERROR', 'held', 'failed', 0], show(midStep));
    // An address that carried a session value keeps its host only.
    assert.ok(midStep.text.includes(`The browser failed (TargetClosedError): locator.count: Target page closed while loading https://${c.world.lightningHost} [login link removed]`), midStep.text.slice(0, 400));
    assert.doesNotMatch(midStep.text, /OnlyForThisTest|sid=/);
    assert.equal(c.activations('Save'), 0);
    assert.equal(J.safeText('see https://a.example.test/p/q?x=1#frag and https://b.example.test/secur/frontdoor.jsp?otp=abc then sid=abcdefghijkl'), 'see https://a.example.test/p/q and https://b.example.test [login link removed] then sid [removed]');
    // After all three failures the same journey still runs: nothing was left locked or half open.
    assert.equal((await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'After the failures' })).outcome, 'PASS');
  } finally { c.close(); }
});

// ------------------------------------------------------------------ executable journeys

test('journeys: the same scoped action replays after every element got a new id, with the same data', async () => {
  const twice = async (seed) => {
    const c = makeClient({ seed, rules: { page_save_button: true } });
    try {
      const caseId = seedCase(c.world);
      const first = await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'Tray two is bent' });
      const second = await c.run('scoped-save', { caseId, subject: 'Tray two was replaced' }); // by id: the pinned text is replayed
      return { first, second, saves: c.journal().filter((e) => e.op === 'act' && e.scope.name === 'Save' && e.outcome === 'ok'), journal: comparable(c.journal()), pinned: J.getJourney(c.root, 'scoped-save'), subject: c.world.record('Case', caseId).Subject, payloads: [first, second].map((r) => payloadOf(c, r.evidence)) };
    } finally { c.close(); }
  };
  const x = await twice(12);
  assert.deepEqual([x.first.outcome, x.second.outcome, x.subject], ['PASS', 'PASS', 'Tray two was replaced'], show([x.first, x.second]));
  assert.equal(x.saves.length, 2);
  assert.match(x.saves[0].scope.element, /^el_[0-9a-f]{8}$/);
  assert.notEqual(x.saves[0].scope.element, x.saves[1].scope.element, 'the Save button had another element id in the second run');
  assert.deepEqual(x.payloads.map((p) => [p.journey.id, p.journey.version, p.journey.digest]), [['scoped-save', 1, x.pinned.digest], ['scoped-save', 1, x.pinned.digest]], 'both runs replayed the same pinned journey');
  // The whole exchange with the browser is the same for the same seed.
  const y = await twice(12);
  assert.deepEqual(y.journal, x.journal);
  assert.ok(x.journal.length > 20);
});

test('journeys: the keyboard does the same edit, and the key that saves is handled like a click that saves', async () => {
  const kb = JOURNEYS['case-subject-edit-keyboard'];
  const c = makeClient({ seed: 13 });
  try {
    const caseId = seedCase(c.world);
    const r = await c.run(kb, { caseId, subject: 'Typed without a mouse' });
    assert.equal(r.outcome, 'PASS', show(r));
    const j = c.journal();
    assert.equal(j.filter((e) => e.op === 'act' && e.scope.action === 'click').length, 0, 'nothing was clicked');
    assert.deepEqual(j.filter((e) => e.op === 'press').map((e) => `${e.scope.key}${e.scope.name ? `:${e.scope.name}` : ''}`), ['Enter:Edit', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Enter:Save']);
    assert.deepEqual(listEffects(c.root, { ticket: c.key }).map((e) => [e.kind, e.state, e.attempts]), [['ui-save', 'committed', 1]]);
    assert.equal(c.world.record('Case', caseId).Subject, 'Typed without a mouse');
    assert.equal(assertClaim(c.root, c.key, { subject: caseId, field: 'Subject', operator: 'equals', expected: 'Typed without a mouse', receipt: r.evidence, org: 'dev', persona: 'SupportRep' }, { actor: 'tester' }).outcome, 'PASS');
    // One Tab too few: the focus is on Cancel, not on Save. The key is not pressed.
    const other = seedCase(c.world);
    const short = await c.run({ ...kb, id: 'keyboard-one-tab-short', steps: kb.steps.filter((s) => s.id !== 'tab-to-save') }, { caseId: other, subject: 'Must not be saved' });
    assert.deepEqual([short.outcome, short.code], ['HOLD', 'PRECONDITION'], show(short));
    assert.equal(c.world.record('Case', other).Subject, 'Printer does not print');
    assert.equal(j.filter((e) => e.op === 'press' && e.scope.name === 'Save').length, c.journal().filter((e) => e.op === 'press' && e.scope.name === 'Save').length, 'no second key press on Save');
  } finally { c.close(); }
});

test('journeys: ids, CSS, positions and undeclared saves are refused when a journey is checked', () => {
  const base = () => structuredClone(JOURNEYS['scoped-save']);
  const problems = (change) => { const j = base(); change(j); return J.journeyProblems(j).join('\n'); };
  assert.deepEqual(J.journeyProblems(base()), []);
  for (const j of Object.values(JOURNEYS)) assert.deepEqual(J.journeyProblems(j), [], j.id);
  assert.match(problems((j) => { j.steps[2].locator = { css: '#save-0091' }; }), /role: required|unknown field/);
  assert.match(problems((j) => { j.steps[2].locator.id = 'el_12ab34cd'; }), /locator\.id: unknown field/);
  assert.match(problems((j) => { j.steps[2].locator.nth = 1; }), /unknown field/);
  assert.match(problems((j) => { j.steps[2].locator.role = 'div'; }), /must be one of the known roles/);
  assert.match(problems((j) => { delete j.steps[2].locator.name; }), /needs its accessible name/);
  assert.match(problems((j) => { delete j.steps[2].effect; }), /"Save" looks like a control that changes the org/);
  assert.match(problems((j) => { delete j.steps[2].effect.observe.record; }), /say how the engine can see from the server/);
  assert.match(problems((j) => { delete j.steps[2].effect.idempotent; }), /idempotent: required/);
  assert.match(problems((j) => { j.mutates = false; }), /mutates is false, but a step is declared as an effect/);
  assert.match(problems((j) => { j.steps[1].value = '{nobody}'; }), /\{nobody\} is not a parameter/);
  assert.match(problems((j) => { j.related[0].soql = "SELECT Id FROM CaseHistory WHERE Field = '{subject}' LIMIT 5"; }), /only ids and whole numbers may be filled into a query/);
  assert.match(problems((j) => { j.related[0].soql = "SELECT Id FROM CaseHistory WHERE CaseId = '{caseId}'"; }), /needs a LIMIT/);
  assert.match(problems((j) => { j.assertions.push({ field: 'Priority', operator: 'equals', expected: 'High' }); }), /Priority is not among the fields that are read/);
  assert.match(problems((j) => { j.assertions[0].operator = 'unchanged'; j.readback.before = false; }), /unchanged needs readback\.before/);
  assert.match(problems((j) => { j.steps.push({ id: 'enter', action: 'press', key: 'Enter', effect: j.steps[2].effect }); }), /needs a "focused" condition/);
  // A pinned version cannot change its text; and what is typed passes the data rules.
  const c = makeClient({ seed: 14 });
  try {
    const v1 = J.registerJourney(c.root, base(), { by: 'tester' });
    assert.equal(J.registerJourney(c.root, base()).digest, v1.digest);
    const changed = base();
    changed.assertions[0].operator = 'not_null';
    assert.throws(() => J.registerJourney(c.root, changed), code('JOURNEY_CHANGED'));
    assert.throws(() => J.bindParams(base(), { caseId: seedCase(c.world), subject: 'write to someone.real@client.example' }, c.cfg.safety), code('BAD_PARAMS'));
    assert.throws(() => J.bindParams(base(), { caseId: 'not-an-id', subject: 'x' }, c.cfg.safety), code('BAD_PARAMS'));
    // A journey file is read from inside the workspace only.
    fs.writeFileSync(path.join(path.dirname(c.root), `outside-${path.basename(c.root)}.json`), JSON.stringify(base()));
    assert.throws(() => J.readJourneyFile(c.root, `../outside-${path.basename(c.root)}.json`), code('OUTSIDE_ROOT'));
    fs.rmSync(path.join(path.dirname(c.root), `outside-${path.basename(c.root)}.json`));
  } finally { c.close(); }
});

test('journeys: a repair may rename a control; it may not touch what decides pass or fail, or weaken a locator', async () => {
  const c = makeClient({ seed: 15, rules: { save_label: 'Save Case' } }); // the button got a new label
  try {
    const caseId = seedCase(c.world);
    const held = await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'After the rename' });
    assert.deepEqual([held.outcome, held.code, c.activations('Save Case')], ['HOLD', 'LOCATOR_NOT_FOUND', 0], show(held));
    const v1 = J.getJourney(c.root, 'scoped-save');
    const heal = (steps, extra = {}, by = 'tester') => J.applyHeal(c.root, { journey: 'scoped-save', steps, reason: 'the button is called Save Case now', ...extra }, { by });
    const good = { role: 'button', name: 'Save Case', scope: EDIT };
    // The digest a repair must leave alone: a renamed control and a new version number do not move it; everything else does.
    const digest = (change) => { const j = structuredClone(JOURNEYS['scoped-save']); change(j); return J.assertionDigestOf(j); };
    assert.equal(digest((j) => { j.steps[2].locator = good; j.steps[0].locator.name = 'Change'; j.version = 9; }), v1.assertion_digest);
    for (const change of [(j) => { j.assertions[0].operator = 'not_null'; }, (j) => { j.steps[1].value = 'something easier'; }, (j) => { j.steps[2].effect.idempotent = true; }, (j) => { j.steps[2].effect.observe.record.committed_when[0].operator = 'not_null'; },
      (j) => { j.readback.fields = ['Priority']; }, (j) => { j.related[0].delta = 0; }, (j) => { j.steps[2].post = []; }, (j) => { delete j.steps[2].effect; }, (j) => { delete j.steps[2].locator; }, (j) => { j.steps.pop(); }, (j) => { j.params.subject.type = 'choice'; }]) assert.notEqual(digest(change), v1.assertion_digest, String(change));
    // What a repair may not do.
    assert.throws(() => heal({ save: { locator: good } }, { assertions: [{ field: 'Subject', operator: 'not_null' }] }), (e) => e.code === 'HEAL_REFUSED' && /may not carry: assertions/.test(e.message));
    assert.throws(() => heal({ save: { locator: good, effect: { kind: 'save', idempotent: true, observe: {} } } }), (e) => e.code === 'HEAL_REFUSED' && /only the locator can be repaired/.test(e.message));
    assert.throws(() => heal({ 'fill-subject': { locator: { role: 'textbox', name: 'Subject', scope: EDIT }, value: 'something easier' } }), code('HEAL_REFUSED'));
    assert.throws(() => heal({ save: { locator: { role: 'button', name: 'Save Case' } } }), (e) => e.code === 'HEAL_REFUSED' && /the scope was removed/.test(e.message));
    assert.throws(() => heal({ save: { locator: { ...good, exact: false } } }), (e) => /exact matching was switched off/.test(e.message));
    assert.throws(() => heal({ save: { locator: { role: 'link', name: 'Save Case', scope: EDIT } } }), (e) => /the role changed/.test(e.message));
    assert.throws(() => heal({ save: { locator: { ...good, css: '.slds-button_brand' } } }), code('HEAL_REFUSED'));
    assert.throws(() => heal({ 'no-such-step': { locator: good } }), code('HEAL_REFUSED'));
    assert.throws(() => heal({ save: { locator: good } }, {}, 'builder'), code('WRONG_ACTOR'));
    assert.equal(J.getJourney(c.root, 'scoped-save').version, 1, 'nothing was pinned by a refused repair');
    // What it may do: give the step its new name, in the same place.
    const v2 = heal({ save: { locator: good } });
    assert.deepEqual([v2.version, v2.origin, v2.healed_from, v2.assertion_digest === v1.assertion_digest, v2.digest === v1.digest], [2, 'healed', 1, true, false]);
    assert.deepEqual(v2.body.assertions, v1.body.assertions);
    const again = await c.run('scoped-save', { caseId, subject: 'After the rename' });
    assert.equal(again.outcome, 'PASS', show(again));
    assert.deepEqual(payloadOf(c, again.evidence).journey.repaired, { from_version: 1, reason: 'the button is called Save Case now', steps: [{ step: 'save', from: 'button "Save" in dialog "Edit Case"', to: 'button "Save Case" in dialog "Edit Case"' }] });
  } finally { c.close(); }
});

// ------------------------------------------------------------------ uncertain writes

test('recovery: the intent is on record before the click, and the receipt of the run backs a claim', async () => {
  const c = makeClient({ seed: 16 });
  try {
    const caseId = seedCase(c.world);
    const seen = [];
    // A driver that looks into the effects ledger at the very moment the engine asks it to click Save.
    const spy = { name: 'spy', open: async (o) => { const h = await c.driver.open(o); const act = h.act.bind(h); h.act = async (l, a, x) => { if (l.name === 'Save') seen.push(listEffects(c.root, { ticket: c.key }).map((e) => `${e.state}:${e.kind}:${e.intent.step}:${e.target}`)); return act(l, a, x); }; return h; } };
    const r = await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'Written down first' }, { driver: spy });
    assert.equal(r.outcome, 'PASS', show(r));
    assert.deepEqual(seen, [['intended:ui-save:save:dev']]);
    assert.deepEqual(listEffects(c.root, { ticket: c.key }).map((e) => [e.state, e.evidence !== null]), [['committed', true]]);
    // The receipt: kind ui-journey, with the read-back a claim is checked against, and the scope it was observed in.
    const v = verifyReceipt(c.root, c.key, r.evidence);
    assert.deepEqual([v.ok, v.receipt.kind, v.receipt.ok, v.receipt.actor], [true, 'ui-journey', true, 'tester']);
    assert.deepEqual(Object.keys(v.payload.readback).sort(), ['before', 'fields', 'found', 'masked', 'object', 'read_as', 'readable', 'receipt', 'subject']);
    assert.deepEqual([v.payload.readback.subject, v.payload.readback.fields.Subject, v.payload.readback.before.Subject, v.payload.readback.masked], [caseId, 'Written down first', 'Printer does not print', []]);
    assert.deepEqual([v.receipt.scope.org_id, v.receipt.scope.principal, /^SR-\d+$/.test(v.receipt.scope.scope_receipt)], [c.world.read().orgId, 't-dev@example.test', true]);
    const claim = (more) => assertClaim(c.root, c.key, { subject: caseId, receipt: r.evidence, org: 'dev', ...more }, { actor: 'tester' });
    assert.equal(claim({ field: 'Subject', operator: 'equals', expected: 'Written down first' }).outcome, 'PASS');
    assert.equal(claim({ field: 'Subject', operator: 'changed' }).outcome, 'PASS');
    assert.equal(claim({ field: 'Subject', operator: 'equals', expected: 'Something else' }).outcome, 'FAIL');
    assert.equal(claim({ field: 'Priority', operator: 'equals', expected: 'Medium' }).outcome, 'HOLD', 'a field the journey did not read back cannot be claimed from it');
    assert.equal(assertClaim(c.root, c.key, { subject: '500000000000999AAA', field: 'Subject', operator: 'not_null', receipt: r.evidence }, { actor: 'tester' }).outcome, 'HOLD', 'another record cannot be claimed from it');
    // Whoever built the change does not run the journey that checks it.
    await assert.rejects(c.run(JOURNEYS['scoped-save'], { caseId, subject: 'By the builder' }, { actor: 'builder' }), code('WRONG_ACTOR'));
  } finally { c.close(); }
});

test('recovery: a run whose process died is continued by a look at the org, never by a second click', async () => {
  // The run happens in another process, which dies at a scripted moment. This process then continues it.
  const dies = (c, caseId, subject) => {
    const script = `import { runJourney } from ${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'engine', 'lib', 'browser', 'index.js')).href)};
      import { loadConfig } from ${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'engine', 'lib', 'config.js')).href)};
      import { createDriver } from ${JSON.stringify(pathToFileURL(path.join(FIXTURES, 'driver.mjs')).href)};
      import { JOURNEYS } from ${JSON.stringify(pathToFileURL(path.join(FIXTURES, 'journeys.mjs')).href)};
      const root = process.env.ORGTOMO_WORKSPACE;
      await runJourney(root, loadConfig(root), { journey: JOURNEYS['scoped-save'], org: 'dev', key: ${JSON.stringify(c.key)}, actor: 'tester', params: { caseId: ${JSON.stringify(caseId)}, subject: ${JSON.stringify(subject)} }, driver: createDriver() });
      console.log('finished');`;
    use(c.ws);
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, FAKE_BROWSER_WORLDS: JSON.stringify([c.world.file]) } });
  };
  const later = async (minutes, fn) => { process.env.ORGTOMO_NOW = new Date(Date.now() + minutes * 60_000).toISOString(); try { return await fn(); } finally { delete process.env.ORGTOMO_NOW; } };
  for (const when of ['after-send', 'after-settle']) {
    const c = makeClient({ seed: 26, rules: { crash: { name: 'Save', when } } });
    try {
      const caseId = seedCase(c.world);
      const child = dies(c, caseId, 'Saved, then the process died');
      assert.deepEqual([child.status, child.stdout.includes('finished')], [86, false], `${when}: ${child.stderr.slice(0, 400)}`);
      // What the dead process left: the org holds the change, the run is still "running".
      assert.equal(c.world.record('Case', caseId).Subject, 'Saved, then the process died');
      closeStore(c.root);
      const [run] = J.listRuns(c.root);
      const [fx] = listEffects(c.root, { ticket: c.key });
      assert.deepEqual([run.state, fx.state], ['running', when === 'after-send' ? 'intended' : 'committed'], when);
      // The action was written down before the click, so nothing of the same kind starts while its end is open.
      if (when === 'after-send') await assert.rejects(c.run(JOURNEYS['scoped-save'], { caseId, subject: 'Saved, then the process died' }), code('RECONCILE_FIRST'));
      // While the lease of the dead process still runs, nobody else drives its run.
      await assert.rejects(c.resume(run.id), code('RUN_ACTIVE'));
      const clicksBefore = c.activations('Save');
      const r = await later(11, () => c.resume(run.id));
      assert.deepEqual([r.outcome, r.run, c.activations('Save') - clicksBefore], ['PASS', run.id, 0], `${when}: ${show(r)}`);
      assert.deepEqual(listEffects(c.root, { ticket: c.key }).map((e) => [e.state, e.attempts]), [['committed', 1]], when);
      assert.equal(c.world.rows('CaseHistory', (h) => h.CaseId === caseId && h.Field === 'Subject').length, 1, 'one save in the org');
      assert.equal(r.effects[0].lost_response, when === 'after-send');
      assert.match(JSON.stringify(payloadOf(c, r.evidence).events), when === 'after-send' ? /found in the org after an interruption; not repeated/ : /already on record as done; not repeated/);
      assert.equal(getJob(c.root, r.job).state, 'done');
    } finally { c.close(); }
  }
});

test('recovery: after a lost request only a step marked as safe to repeat is tried again, once', async () => {
  const play = async (idempotent) => {
    const c = makeClient({ seed: 17, rules: { lose_request: { name: 'Complete', times: 1 } } });
    try {
      const caseId = seedCase(c.world);
      const taskId = seedTask(c.world, caseId, 'Call the customer back');
      const j = structuredClone(JOURNEYS['task-complete-in-list']);
      j.id = idempotent ? 'task-complete-safe-to-repeat' : 'task-complete-not-repeatable';
      j.steps[0].effect.idempotent = idempotent;
      const r = await c.run(j, { caseId, taskId, row: `${c.world.record('Task', taskId).Task_Number__c} Call the customer back` });
      return { r, tries: c.activations('Complete'), lost: c.journal().filter((e) => e.outcome === 'fault:request_lost').length, effects: listEffects(c.root, { ticket: c.key }).map((e) => `${e.state}:${e.attempts}`), status: c.world.record('Task', taskId).Status };
    } finally { c.close(); }
  };
  const safe = await play(true);
  assert.deepEqual([safe.r.outcome, safe.tries, safe.lost, safe.effects, safe.status], ['PASS', 2, 1, ['committed:2'], 'Completed'], show(safe));
  assert.equal(safe.r.effects[0].lost_response, true);
  const unsafe = await play(false);
  assert.deepEqual([unsafe.r.outcome, unsafe.r.code, unsafe.tries, unsafe.effects, unsafe.status], ['HOLD', 'NOT_REPEATED', 1, ['absent:1'], 'Open'], show(unsafe));
});

test('recovery: an effect nobody could establish blocks every further run until somebody looked', async () => {
  const c = makeClient({ seed: 18, rules: { lose_response: { name: 'Save', times: 1, org_unreachable: true } } });
  try {
    const caseId = seedCase(c.world);
    const params = { caseId, text: 'Ordered a new tray' };
    const r = await c.run(JOURNEYS['log-task-once'], params);
    assert.deepEqual([r.outcome, r.code, getJob(c.root, r.job).state], ['HOLD', 'RECONCILE_NEEDED', 'uncertain'], show(r));
    const [fx] = listEffects(c.root, { open: true });
    assert.equal(fx.state, 'uncertain');
    assert.match(r.next, new RegExp(`orgtomo effects reconcile ${fx.id}`));
    assert.equal(verifyReceipt(c.root, c.key, r.evidence).receipt.ok, false, 'the receipt of a held run cannot back a pass');
    assert.equal(assertClaim(c.root, c.key, { subject: caseId, field: 'Subject', operator: 'not_null', receipt: r.evidence }, { actor: 'tester' }).outcome, 'HOLD');
    c.world.reconnect();
    await assert.rejects(c.run(JOURNEYS['log-task-once'], params), code('RECONCILE_FIRST'));
    assert.equal(c.activations('Save'), 1, 'one click in total');
    // The Lead looks at the org and records what is there. Only then the block is gone.
    use(c.ws);
    const look = O.query(c.root, c.cfg, { org: 'dev', soql: `SELECT Id FROM Task WHERE WhatId = '${caseId}' LIMIT 50`, key: c.key, actor: 'lead' });
    assert.equal(look.total, 1, 'the server had stored the task');
    assert.equal(reconcile(c.root, fx.id, { observed: 'committed', evidence: look.evidence }).state, 'committed');
    assert.equal(listEffects(c.root, { open: true }).length, 0);
    assert.equal(c.world.rows('Task', (t) => t.WhatId === caseId).length, 1);
  } finally { c.close(); }
});

test('recovery: queued work that has not finished is never read as done', async () => {
  const j = structuredClone(JOURNEYS['scoped-save']);
  j.id = 'edit-with-queued-work';
  j.steps[2].effect.observe.async = { soql: "SELECT Id, Status FROM AsyncApexJob WHERE JobType = 'Queueable' LIMIT 20", pending: ['Queued', 'Preparing', 'Processing', 'Holding'] };
  j.readback.fields.push('Recalc_Done__c');
  j.assertions.push({ field: 'Recalc_Done__c', operator: 'equals', expected: true });
  const c = makeClient({ seed: 19, rules: { queues_recalc: true } });
  try {
    const caseId = seedCase(c.world, { Recalc_Done__c: false });
    let waits = 0;
    const stuck = await c.run(j, { caseId, subject: 'Saved, recalculation queued' }, { sleep: async () => { waits += 1; } });
    assert.deepEqual([stuck.outcome, stuck.code, waits], ['HOLD', 'ASYNC_PENDING', 5], show(stuck));
    assert.deepEqual(listEffects(c.root, { ticket: c.key }).map((e) => e.state), ['committed'], 'the save itself is known; only the end state is not');
    assert.equal(c.activations('Save'), 1);
    // The same journey when the queue drains while the engine waits.
    const done = await c.run(j, { caseId, subject: 'Saved, recalculation done' }, { sleep: async () => { c.world.drainQueue(); } });
    assert.equal(done.outcome, 'PASS', show(done));
    assert.equal(payloadOf(c, done.evidence).readback.fields.Recalc_Done__c, true);
  } finally { c.close(); }
});

// ------------------------------------------------------------------ minimal proof

test('proof: a trace with a login link becomes a safe summary with the read-back and the scope', async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'trace-with-login.json'), 'utf8'));
  assert.deepEqual([...new Set(J.findBlocked(raw).map((f) => f.kind))].sort(), ['cookie', 'image', 'inbox', 'session-url', 'token']);
  assert.throws(() => J.assertExportable(raw), code('EXPORT_BLOCKED'));
  const c = makeClient({ seed: 20 });
  try {
    const summary = J.summarizeTrace(raw, { safety: c.cfg.safety });
    assert.deepEqual(summary.events[0], { type: 'navigate', host: 'testco--dev.sandbox.my.salesforce.com', path: '[login link removed]', note: 'a one-time login link was used; its address is not kept' });
    assert.deepEqual(summary.events.map((e) => e.type), ['navigate', 'navigate', 'action', 'action', 'action', 'popup']);
    assert.equal(summary.events[1].path, '/lightning/r/Case/500000000000007AAA/view');
    assert.equal(summary.events[3].target, 'textbox "Subject" in dialog "Edit Case"');
    assert.doesNotMatch(summary.events[3].value, /vip\.person/, 'an address that was typed is masked');
    assert.deepEqual(summary.removed, { login_links: 1, query_strings: 1, cookies: 2, headers: 2, bodies: 2, console: 1, images: 1, inbox: 1, requests: 2, other: 0 });
    assert.doesNotThrow(() => J.assertExportable(summary));
    // The real path: a run, then an export of it together with the raw trace.
    const caseId = seedCase(c.world);
    const r = await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'For the export' });
    fs.writeFileSync(path.join(c.root, 'raw-trace.json'), JSON.stringify(raw));
    const out = J.exportRun(c.root, c.cfg, r.run, { trace: 'raw-trace.json' });
    assert.equal(out.exported, `vault/tickets/${c.key}/exports/journey-${r.run}.json`);
    const text = fs.readFileSync(path.join(c.root, out.exported), 'utf8');
    const exported = JSON.parse(text);
    assert.doesNotMatch(text, /otp=|RAW-OTP|NotARealSessionValue|sid=|iVBORw0KGgo|482913|vip\.person/);
    assert.deepEqual(exported.trace_summary, JSON.parse(JSON.stringify(summary)));
    assert.deepEqual([exported.readback.subject, exported.readback.fields.Subject], [caseId, 'For the export']);
    assert.match(exported.scope.scope_receipt, /^SR-\d+$/);
    assert.match(exported.scope.binding, /^B-\d+$/);
    assert.deepEqual([exported.scope.org, exported.scope.org_id, exported.outcome], ['dev', c.world.read().orgId, 'PASS']);
    assert.ok(exported.session_events.some((e) => e.type === 'login' && /not kept/.test(e.note)));
    // The one-time links the CLI made for this workspace are in no file the engine wrote: not in the store's
    // text files, not in a receipt, not in the export, not in the browser journal.
    const links = Object.keys(JSON.parse(fs.readFileSync(`${c.ws.stateFile}.links.json`, 'utf8')));
    assert.ok(links.length >= 1);
    const written = [...allText(path.join(c.root, '.orgtomo')), ...allText(path.join(c.root, 'vault')), ...allText(c.ws.home), { file: 'browser journal', text: JSON.stringify(c.journal()) }, { file: 'run', text: JSON.stringify(J.getRun(c.root, r.run)) }];
    for (const otp of links) for (const f of written) assert.equal(f.text.includes(otp), false, `${otp} found in ${f.file}`);
    // The store itself (run context, effects, jobs) is a database file: it is searched as bytes.
    const store = ['store.db', 'store.db-wal'].map((f) => path.join(c.root, '.orgtomo', 'v4', f)).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f));
    for (const otp of links) assert.equal(store.some((bytes) => bytes.includes(otp)), false, `${otp} found in the store`);
    // The search itself works: something that IS stored is found by it, in the files and in the store.
    assert.ok(written.some((f) => f.text.includes('For the export')));
    assert.ok(store.some((bytes) => bytes.includes('For the export')));
    assert.ok(store.some((bytes) => bytes.includes(r.run)));
  } finally { c.close(); }
});

test('proof: a cookie, a session address, inbox content or an unapproved picture blocks the export; raw output is off', async () => {
  const blocked = (v) => { try { J.assertExportable(v); return null; } catch (e) { return e.code === 'EXPORT_BLOCKED' ? [...new Set(J.findBlocked(v).map((f) => f.kind))].join() : e.message; } };
  assert.equal(blocked({ events: [{ headers: { Cookie: 'sid=00Dxx0000001gPL!AR8AQOnlyForThisTest.0000000001' } }] }), 'cookie');
  assert.equal(blocked({ note: 'sid=00Dxx0000001gPL!AR8AQOnlyForThisTest.0000000001' }), 'cookie');
  assert.equal(blocked({ url: 'https://testco--dev.sandbox.my.salesforce.com/secur/frontdoor.jsp?otp=abc123&startURL=%2F' }), 'session-url');
  assert.equal(blocked({ url: 'https://testco--dev.sandbox.lightning.force.com/lightning/page/home?sid=abcdef0123456789' }), 'session-url');
  assert.equal(blocked({ authorization: 'Bearer 00Dxx0000001gPL!AR8AQOnlyForThisTest.0000000001' }), 'token');
  assert.equal(blocked({ inbox: [{ subject: 'Your code', text: 'Use 123456' }] }), 'inbox');
  assert.equal(blocked({ log: 'The verification code for this login is 482913.' }), 'inbox');
  assert.equal(blocked({ type: 'screenshot', path: 'page.png' }), 'image');
  assert.equal(blocked({ picture: 'data:image/png;base64,AAAA' }), 'image');
  assert.equal(blocked({ files: ['trace.zip'] }), 'raw-artifact');
  assert.equal(blocked({ type: 'har', path: 'network.har' }), 'raw-artifact');
  assert.equal(blocked({ removed: { cookies: 2, inbox: 1 }, events: [{ type: 'navigate', host: 'testco--dev.sandbox.lightning.force.com', path: '/lightning/page/home' }] }), null, 'counts and plain addresses pass');
  // Raw browser output is off unless safety.yaml switches it on.
  const defaults = Object.fromEntries(CONFIG_FILES.map((n) => [n, loadDefault(n)]));
  assert.deepEqual(J.artifactPolicy(defaults), { screenshots: false, trace: false, har: false, video: false });
  assert.deepEqual(J.artifactPolicy({ safety: { browser: { artifacts: { trace: 'yes', video: 1 } } } }), { screenshots: false, trace: false, har: false, video: false }, 'only a plain true switches something on');
  const c = makeClient({ seed: 21 });
  try {
    const caseId = seedCase(c.world);
    const r = await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'With a picture' });
    assert.deepEqual(payloadOf(c, r.evidence).raw_artifacts, { kept: false });
    assert.equal(fs.existsSync(path.join(c.root, '.orgtomo', 'browser-raw')), false);
    // A picture is named in an export only after a person approved exactly that file.
    const picture = path.join(c.root, 'case-page.png');
    fs.writeFileSync(picture, Buffer.from('not really a picture, but a file with a digest'));
    assert.throws(() => J.exportRun(c.root, c.cfg, r.run, { images: ['case-page.png'] }), code('EXPORT_BLOCKED'));
    assert.equal(fs.existsSync(path.join(c.root, 'vault', 'tickets', c.key, 'exports')), false, 'nothing was written');
    assert.throws(() => HUMAN_ACTIONS['browser-approve-image'](c.root, c.cfg, ['abc'], { source: 'test' }), code('BAD_DIGEST'));
    assert.equal(HUMAN_ACTIONS['browser-approve-image'](c.root, c.cfg, [sha256File(picture), 'the case page'], { source: 'test' }).by, 'human');
    const out = J.exportRun(c.root, c.cfg, r.run, { images: ['case-page.png'] });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(c.root, out.exported), 'utf8')).images, [{ type: 'image', file: 'case-page.png', sha256: sha256File(picture) }]);
    fs.appendFileSync(picture, 'changed after the approval');
    assert.throws(() => J.exportRun(c.root, c.cfg, r.run, { images: ['case-page.png'] }), code('EXPORT_BLOCKED'), 'the approval was for the other content');
  } finally { c.close(); }
});

test('proof: a second sign-in step is finished by a person only, and the identity is checked before the run goes on', async () => {
  const c = makeClient({ seed: 22 });
  try {
    const caseId = seedCase(c.world);
    c.world.rule('expire_after_ops', 1);
    c.world.rule('second_step_on_relogin', true);
    const paused = await c.run(JOURNEYS['scoped-save'], { caseId, subject: 'After the second step' });
    assert.deepEqual([paused.outcome, getJob(c.root, paused.job).state], ['PAUSED', 'awaiting_login'], show(paused));
    assert.match(paused.next, /orgtomo journey resume/);
    const again = await c.resume(paused.run);
    assert.deepEqual([again.outcome, again.resumed, again.code, getJob(c.root, paused.job).detail.needs_human], ['PAUSED', false, 'LOGIN_NEEDS_HUMAN', true], show(again));
    assert.deepEqual(J.pausedJobs(c.root).map((j) => [j.job, j.org, j.needs]), [[paused.job, 'dev', 'a person to finish the sign-in']]);
    // An agent cannot resume it, cannot confirm the sign-in and cannot open the sign-in window.
    await assert.rejects(c.resume(paused.run), code('HUMAN_ONLY'));
    const cli = (args, actor) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: c.root, env: { ...process.env, ORGTOMO_WORKSPACE: c.root, ...(actor ? { ORGTOMO_ACTOR: actor } : {}) } });
    for (const args of [['human', 'browser-signed-in', paused.job], ['journey', 'login', 'dev']]) assert.equal(JSON.parse(cli(args, 'tester').stderr).code, 'HUMAN_ONLY', args.join(' '));
    assert.equal(getJob(c.root, paused.job).detail.human_cleared, null);
    // A confirmation without a real sign-in changes nothing: the browser is still not signed in, so the run stays paused.
    HUMAN_ACTIONS['browser-signed-in'](c.root, c.cfg, [paused.job], { source: 'test' });
    const empty = await c.resume(paused.run);
    assert.deepEqual([empty.outcome, empty.resumed, getJob(c.root, paused.job).detail.human_cleared], ['PAUSED', false, null], show(empty));
    assert.equal(c.pageActions(), 0);
    // The person signs in in the dedicated profile and says so in Claude Code; the hook records it.
    c.world.humanSignsIn(J.listIdentities(c.root).find((i) => i.org === 'dev').dir);
    const said = handle({ hook_event_name: 'UserPromptSubmit', prompt: `/orgtomo:do browser-signed-in ${paused.job}`, cwd: c.root, session_id: 'session-1' });
    assert.match(said.hookSpecificOutput.additionalContext, /recorded by the engine/);
    assert.equal(getJob(c.root, paused.job).detail.human_cleared.source, 'claude-code:UserPromptSubmit');
    const done = await c.resume(paused.run);
    assert.deepEqual([done.outcome, getJob(c.root, paused.job).state, c.world.record('Case', caseId).Subject, c.activations('Save')], ['PASS', 'done', 'After the second step', 1], show(done));
    assert.deepEqual(listJobs(c.root, { state: 'awaiting_login' }), []);
    assert.throws(() => HUMAN_ACTIONS['browser-signed-in'](c.root, c.cfg, [paused.job], { source: 'test' }), code('NOT_PAUSED'));
  } finally { c.close(); }
});

// ------------------------------------------------------------------ commands and configuration

test('commands: journey validate, run, list, show, runs, sessions and export work from the command line', async () => {
  const c = makeClient({ seed: 23, overrides: { safety: { browser: { journeys: { driver: path.join(FIXTURES, 'driver.mjs') } } } } });
  try {
    const caseId = seedCase(c.world);
    fs.mkdirSync(path.join(c.root, 'journeys'));
    fs.writeFileSync(path.join(c.root, 'journeys', 'scoped-save.json'), JSON.stringify(JOURNEYS['scoped-save'], null, 2));
    const broken = structuredClone(JOURNEYS['scoped-save']);
    delete broken.steps[2].effect;
    fs.writeFileSync(path.join(c.root, 'journeys', 'broken.json'), JSON.stringify(broken));
    const cli = (args, actor = 'tester') => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: c.root, env: { ...process.env, ORGTOMO_WORKSPACE: c.root, FAKE_BROWSER_WORLDS: JSON.stringify([c.world.file]), ...(actor ? { ORGTOMO_ACTOR: actor } : {}) } }); return r.status === 0 ? JSON.parse(r.stdout) : { failed: JSON.parse(r.stderr || '{}'), stdout: r.stdout }; };
    const ok = cli(['journey', 'validate', 'journeys/scoped-save.json']);
    assert.deepEqual([ok.ok, ok.id, ok.changes_the_org], [true, 'scoped-save', ['save']], show(ok));
    assert.match(ok.next, /orgtomo journey run journeys\/scoped-save\.json --ticket <KEY> --org <org> --param caseId=<value> --param subject=<value>/);
    const bad = cli(['journey', 'validate', 'journeys/broken.json']);
    assert.equal(bad.ok, false);
    assert.match(bad.problems.join(' '), /looks like a control that changes the org/);
    assert.deepEqual(cli(['journey', 'list']).files, ['journeys/broken.json', 'journeys/scoped-save.json']);
    const run = ['journey', 'run', 'journeys/scoped-save.json', '--ticket', c.key, '--org', 'dev', '--param', `caseId=${caseId}`, '--param', 'subject=Saved from the command line'];
    assert.equal(cli(run, 'builder').failed.code, 'WRONG_ACTOR');
    assert.equal(cli(['journey', 'run', 'journeys/broken.json', '--ticket', c.key, '--org', 'dev']).failed.code, 'BAD_JOURNEY');
    assert.equal(cli([...run.slice(0, 6), 'prod', ...run.slice(7)]).failed.code, 'PRODUCTION');
    assert.equal(cli(run.slice(0, 7)).failed.code, 'BAD_PARAMS');
    assert.equal(c.pageActions(), 0);
    const r = cli(run);
    assert.deepEqual([r.outcome, r.steps_done, r.effects[0].state], ['PASS', 3, 'committed'], show(r));
    assert.equal(c.world.record('Case', caseId).Subject, 'Saved from the command line');
    assert.deepEqual(cli(['journey', 'list']).pinned.map((j) => [j.id, j.version, j.changes_the_org]), [['scoped-save', 1, true]]);
    const shown = cli(['journey', 'show', 'scoped-save']);
    assert.deepEqual(shown.steps.map((s) => s.control), ['button "Edit"', 'textbox "Subject" in dialog "Edit Case"', 'button "Save" in dialog "Edit Case"']);
    assert.deepEqual(shown.steps[2], { id: 'save', action: 'click', control: 'button "Save" in dialog "Edit Case"', changes_the_org: true, safe_to_repeat: false, observed_by: 'record' });
    assert.deepEqual(cli(['journey', 'runs', '--ticket', c.key]).map((x) => [x.id, x.state, x.outcome, x.receipt]), [[r.run, 'done', 'PASS', r.evidence]]);
    const sessions = cli(['journey', 'sessions']);
    assert.deepEqual(sessions.sessions.map((s) => [s.org, s.persona, s.user, s.in_use]), [['dev', null, 't-dev@example.test', false]]);
    assert.deepEqual(sessions.waiting_for_login, []);
    const claim = cli(['claim', 'assert', c.key, '--subject', caseId, '--field', 'Subject', '--op', 'equals', '--expected', '"Saved from the command line"', '--evidence', r.evidence, '--org', 'dev']);
    assert.equal(claim.outcome, 'PASS', show(claim));
    assert.match(cli(['journey', 'export', r.run]).exported, /exports\/journey-run_[0-9a-f]+\.json$/);
    assert.equal(cli(['journey', 'nonsense']).failed.code, 'ERROR');
    const outline = cli(['contract', 'show', 'journey']);
    assert.deepEqual([outline.contract, Object.keys(outline.fields.steps[0]).includes('effect (optional)'), Object.keys(outline.fields.steps[0]['locator (optional)'])], ['journey', true, ['role', 'name (optional)', 'exact (optional)', 'scope (optional)']]);
  } finally { c.close(); }
});

test('commands: without a Playwright the user installed, a run says so before anything is started', async () => {
  const c = makeClient({ seed: 24, overrides: { safety: { browser: { journeys: { playwright_module: 'tools/no-playwright-here' } } } } });
  try {
    const caseId = seedCase(c.world);
    fs.writeFileSync(path.join(c.root, 'j.json'), JSON.stringify(JOURNEYS['scoped-save']));
    const r = spawnSync(process.execPath, [CLI, 'journey', 'run', 'j.json', '--ticket', c.key, '--org', 'dev', '--param', `caseId=${caseId}`, '--param', 'subject=x'], { encoding: 'utf8', cwd: c.root, env: { ...process.env, ORGTOMO_WORKSPACE: c.root, ORGTOMO_ACTOR: 'tester' } });
    const err = JSON.parse(r.stderr);
    assert.equal(err.code, 'NO_PLAYWRIGHT', r.stderr);
    assert.match(err.error, /Orgtomo does not install it\. Install Playwright and Google Chrome yourself/);
    assert.deepEqual(J.listRuns(c.root), [], 'no run was started');
    assert.equal(readSfJournal(c.ws.stateFile).filter((e) => e.op.startsWith('org open')).length, 0, 'no login link was made');
    await assert.rejects(loadPlaywright(c.root, c.cfg), code('NO_PLAYWRIGHT'));
    // The place safety.yaml names is where it is loaded from, and only when a journey asks for it.
    const cfg = structuredClone(c.cfg);
    cfg.safety.browser.journeys.playwright_module = path.join(FIXTURES, 'playwright-module.mjs');
    assert.equal(typeof (await loadPlaywright(c.root, cfg)).chromium.launchPersistentContext, 'function');
    cfg.safety.browser.journeys.playwright_module = path.join(FIXTURES, 'world.mjs');
    await assert.rejects(loadPlaywright(c.root, cfg), (e) => e.code === 'NO_PLAYWRIGHT' && /is not Playwright/.test(e.message));
    cfg.safety.browser.provider = 'none';
    await assert.rejects(J.loadDriver(c.root, cfg), code('NO_BROWSER'));
  } finally { c.close(); }
});

test('configuration: the journey settings are checked, and the shipped defaults keep raw output off', () => {
  const cfg = () => Object.fromEntries(CONFIG_FILES.map((n) => [n, structuredClone(loadDefault(n))]));
  const errors = (change) => { const x = cfg(); x.orgs = { orgs: { dev: { alias: 'd', role: 'build' } } }; x.pipeline.build_org = 'dev'; x.pipeline.brain_base = 'dev'; x.pipeline.targets = []; change(x.safety.browser); return validateConfig(x).errors.join('\n'); };
  assert.equal(errors(() => {}), '');
  const shipped = cfg().safety.browser;
  assert.deepEqual([shipped.provider, shipped.login, shipped.session_minutes, shipped.claude_in_chrome], ['playwright', 'frontdoor', 60, false], 'the keys that existed before still read the same');
  assert.deepEqual(shipped.artifacts, { screenshots: false, trace: false, har: false, video: false });
  assert.deepEqual(J.journeySettings(cfg()), { driver: 'playwright', headless: true, stepTimeoutMs: 30_000, leaseMs: 600_000, playwrightModule: '' });
  assert.match(errors((b) => { b.journeys.driver = 'selenium'; }), /browser\.journeys\.driver must be "playwright" or the path of a driver module/);
  assert.equal(errors((b) => { b.journeys.driver = 'tools/my-driver.mjs'; }), '');
  assert.match(errors((b) => { b.journeys.lease_minutes = 0; }), /browser\.journeys\.lease_minutes must be a number above 0/);
  assert.match(errors((b) => { b.artifacts.trace = 'on'; }), /browser\.artifacts\.trace must be true or false/);
  assert.match(errors((b) => { b.artifacts.pdf = true; }), /browser\.artifacts\.pdf is not a kind of raw browser output/);
});

// ------------------------------------------------------------------ the Playwright driver (contract tests against a stand-in of the API)

const page = () => [
  { role: 'button', name: 'Save' },
  { role: 'button', name: 'Edit' },
  { role: 'dialog', name: 'Edit Case', children: [
    { role: 'textbox', name: 'Subject', value: 'Printer does not print' },
    { role: 'button', name: 'Save' },
    { role: 'button', name: 'Save and New' },
    { role: 'button', name: 'Delete', visible: false },
    { role: 'button', name: 'Clone', enabled: false },
  ] },
  { role: 'region', name: 'Tasks', children: [{ role: 'row', name: 'T-0001 Call back', children: [{ role: 'button', name: 'Complete' }] }, { role: 'row', name: 'T-0002 Send copy', children: [{ role: 'button', name: 'Complete' }] }] },
];
const pwDriver = (api, cfg = {}) => createPlaywrightDriver({ root: os.tmpdir(), cfg, playwright: api });

test('playwright driver: starts Chrome stable on exactly the given profile and records nothing unless switched on', async () => {
  const api = createPlaywrightApi({ dom: page() });
  const h = await pwDriver(api).open({ profileDir: '/profiles/bid_one', headless: true, timeoutMs: 20_000, artifacts: { screenshots: false, trace: false, har: false, video: false }, artifactsDir: '/raw/run_one' });
  J.assertHandle(h, 'the Playwright driver');
  assert.deepEqual(api.state.launches, [{ userDataDir: '/profiles/bid_one', options: { channel: 'chrome', headless: true, acceptDownloads: false } }]);
  await h.goto('https://testco--dev.sandbox.my.salesforce.com/lightning/page/home');
  await h.close();
  assert.deepEqual(api.calls.filter((x) => ['tracing', 'page'].includes(x.on) && ['start', 'stop', 'screenshot'].includes(x.method)), [], 'no trace and no screenshot');
  // every address inside an argument is read as an address, and its host is compared as a host
  const hostsIn = (a) => (String(a).match(/https?:\/\/[^\s"'<>]+/g) || []).map((u) => { try { return new URL(u).hostname; } catch { return ''; } });
  assert.equal(api.calls.some((x) => x.args.some((a) => typeof a === 'string' && hostsIn(a).some((h) => h === 'my.salesforce.com' || h.endsWith('.my.salesforce.com')))), false, 'the stand-in does not even keep the address it was sent to');
  assert.equal(api.state.closed, true);
  // Switched on in safety.yaml: the raw output goes to the local folder it was given, and nowhere else.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-raw-'));
  try {
    const on = createPlaywrightApi({ dom: page() });
    const h2 = await pwDriver(on).open({ profileDir: '/profiles/bid_two', headless: false, artifacts: { screenshots: true, trace: true, har: true, video: true }, artifactsDir: dir });
    await h2.close();
    assert.deepEqual(on.state.launches[0].options, { channel: 'chrome', headless: false, acceptDownloads: false, recordHar: { path: path.join(dir, 'network.har') }, recordVideo: { dir: path.join(dir, 'video') } });
    assert.deepEqual(on.calls.filter((x) => x.on === 'tracing' || x.method === 'screenshot').map((x) => [x.method, x.args[0].path || Object.keys(x.args[0]).join()]), [['start', 'screenshots,snapshots'], ['screenshot', path.join(dir, 'last-page.png')], ['stop', path.join(dir, 'trace.zip')]]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('playwright driver: role, name and scope become chained role locators; several or hidden matches are reported, never chosen', async () => {
  const api = createPlaywrightApi({ dom: page() });
  const h = await pwDriver(api).open({ profileDir: '/p' });
  const save = { role: 'button', name: 'Save' };
  const inDialog = (l) => ({ ...l, scope: EDIT });
  // Without a scope there are two "Save" buttons; with the dialog as scope there is one. "Save and New" is not "Save".
  assert.deepEqual((await h.resolve(save)).items, [{ visible: true, enabled: true }, { visible: true, enabled: true }]);
  api.calls.length = 0;
  assert.deepEqual(await h.resolve(inDialog(save)), { items: [{ visible: true, enabled: true }], hidden: 0, generation: null });
  assert.deepEqual(api.calls.filter((x) => x.method === 'getByRole').slice(-4).map((x) => [x.on, ...x.args]), [['page', 'dialog', { name: 'Edit Case', exact: true }], ['locator', 'button', { name: 'Save', exact: true }], ['page', 'dialog', { name: 'Edit Case', exact: true }], ['locator', 'button', { name: 'Save', exact: true, includeHidden: true }]]);
  assert.deepEqual((await h.resolve(inDialog({ ...save, exact: false }))).items.length, 2, 'only an explicit exact: false matches by part of the name');
  // A hidden control is reported as hidden; a disabled one as disabled.
  assert.deepEqual(await h.resolve(inDialog({ role: 'button', name: 'Delete' })), { items: [], hidden: 1, generation: null });
  assert.deepEqual((await h.resolve(inDialog({ role: 'button', name: 'Clone' }))).items, [{ visible: true, enabled: false }]);
  // A scope that is not there, or that is there twice, is a problem of its own.
  assert.deepEqual((await h.resolve({ ...save, scope: { role: 'dialog', name: 'New Case' } })).scope_problem, { scope: { role: 'dialog', name: 'New Case' }, count: 0 });
  assert.deepEqual((await h.resolve({ role: 'button', name: 'Complete', scope: { role: 'row' } })).scope_problem, { scope: { role: 'row' }, count: 2 });
  assert.deepEqual((await h.resolve({ role: 'button', name: 'Complete', scope: { role: 'row', name: 'T-0002 Send copy', scope: { role: 'region', name: 'Tasks' } } })).items.length, 1);
  // The engine's exactly-one rule on top of it.
  await assert.rejects(J.resolveOne(h, save), code('LOCATOR_AMBIGUOUS'));
  await assert.rejects(J.resolveOne(h, inDialog({ role: 'button', name: 'Delete' })), code('LOCATOR_HIDDEN'));
  await assert.rejects(J.resolveOne(h, inDialog({ role: 'button', name: 'Clone' })), code('LOCATOR_DISABLED'));
  await assert.rejects(J.resolveOne(h, inDialog({ role: 'button', name: 'Archive' })), code('LOCATOR_NOT_FOUND'));
  assert.deepEqual(await J.resolveOne(h, inDialog(save)), { generation: null, item: { visible: true, enabled: true } });
});

test('playwright driver: an action on several, hidden or disabled matches sends nothing; one match gets exactly one action', async () => {
  let clicks = 0;
  const dom = page();
  dom[2].children[1].onClick = () => { clicks += 1; };
  const api = createPlaywrightApi({ dom });
  const h = await pwDriver(api).open({ profileDir: '/p' });
  const sent = () => api.calls.filter((x) => x.on === 'locator' && ['click', 'fill', 'selectOption', 'focus'].includes(x.method)).map((x) => x.method);
  await assert.rejects(h.act({ role: 'button', name: 'Save' }, 'click'), code('NOT_ONE'));
  await assert.rejects(h.act({ role: 'button', name: 'Delete', scope: EDIT }, 'click'), code('NOT_ONE'));
  await assert.rejects(h.act({ role: 'button', name: 'Clone', scope: EDIT }, 'click'), code('NOT_ACTIONABLE'));
  assert.deepEqual(sent(), []);
  await h.act({ role: 'textbox', name: 'Subject', scope: EDIT }, 'fill', { value: 'Typed by the driver' });
  await h.act({ role: 'button', name: 'Save', scope: EDIT }, 'click');
  assert.deepEqual([sent(), clicks], [['fill', 'click'], 1]);
  assert.deepEqual(await h.read({ role: 'textbox', name: 'Subject', scope: EDIT }), { value: 'Typed by the driver', text: 'Subject' });
  // The page changed between the engine's look and the action: Playwright's own strictness refuses, and that is "nothing sent".
  dom[2].children.push({ role: 'button', name: 'Save' });
  await assert.rejects(h.act({ role: 'button', name: 'Save', scope: EDIT }, 'click'), code('NOT_ONE'));
  assert.equal(clicks, 1);
  // Keys go to whatever has the focus; the focus is asked for by locator.
  await h.act({ role: 'button', name: 'Edit' }, 'focus');
  assert.equal(await h.isFocused({ role: 'button', name: 'Edit' }), true);
  assert.equal(await h.isFocused({ role: 'textbox', name: 'Subject', scope: EDIT }), false);
  await h.press('Tab');
  await h.type('abc');
  assert.deepEqual(api.calls.filter((x) => x.on === 'keyboard').map((x) => [x.method, x.args[0]]), [['press', 'Tab'], ['type', 'abc']]);
});

test('playwright driver: reports addresses, session hosts and the user, and never hands out a cookie value', async () => {
  const lightning = 'testco--dev.sandbox.lightning.force.com';
  const api = createPlaywrightApi({
    dom: page(), userId: '005000000000001AAA',
    cookies: [{ name: 'sid', value: 'SECRET-SESSION-VALUE', domain: 'testco--dev.sandbox.my.salesforce.com' }, { name: 'sid', value: 'SECRET-SESSION-VALUE-2', domain: `.${lightning}` }, { name: 'BrowserId', value: 'x', domain: '.salesforce.com' }],
    landing: (u) => (u.includes('/secur/frontdoor.jsp') ? `https://${lightning}/lightning/page/home` : u),
  });
  const h = await pwDriver(api).open({ profileDir: '/p', hosts: ['testco--dev.sandbox.my.salesforce.com', lightning] });
  await h.goto('https://testco--dev.sandbox.my.salesforce.com/secur/frontdoor.jsp?otp=ONE-TIME-FOR-THIS-TEST&startURL=%2F');
  const raw = await h.drain();
  assert.deepEqual(raw.map((e) => e.type), ['navigation', 'navigation'], 'every address the page went through, the redirect included');
  assert.deepEqual(await h.drain(), [], 'drained once');
  // What the driver hands over is raw. The engine filters it before anything else happens to it.
  assert.deepEqual(J.summarizeTrace(raw).events.map((e) => [e.host, e.path]), [['testco--dev.sandbox.my.salesforce.com', '[login link removed]'], [lightning, '/lightning/page/home']]);
  assert.deepEqual(await h.pages(), [{ url: `https://${lightning}/lightning/page/home` }]);
  assert.deepEqual(await h.sessionHosts(), ['testco--dev.sandbox.my.salesforce.com', lightning]);
  assert.doesNotMatch(JSON.stringify(await h.sessionHosts()), /SECRET/);
  assert.deepEqual(await h.whoami(), { user_id: '005000000000001AAA', org_id: null });
  assert.equal(await h.signedIn(), 'yes');
  api.state.openPopup('https://elsewhere.example.test/x?token=abc');
  assert.deepEqual((await h.drain()).map((e) => e.type), ['popup']);
  assert.equal((await h.pages()).length, 2);
  // The page does not say who is logged in: the driver says "unknown", it does not guess.
  api.state.userId = null;
  assert.deepEqual([await h.signedIn(), (await h.whoami()).user_id], ['unknown', null]);
  api.state.passwordField = true;
  assert.equal(await h.signedIn(), 'login');
  // Cookie hosts of the same sandbox (files, Visualforce) are the same org; another sandbox is not.
  const own = ['testco--dev.sandbox.my.salesforce.com', lightning];
  assert.deepEqual(['testco--dev.sandbox.file.force.com', 'testco--dev--c.sandbox.vf.force.com', 'testco--dev2.sandbox.my.salesforce.com', 'testco--uat.sandbox.lightning.force.com', 'testco--dev.example.test'].map((x) => sameOrgHost(own, x)), [true, true, false, false, false]);
});

test('playwright driver: the engine opens and checks a session through it, and holds when the page names no user', async () => {
  const c = makeClient({ seed: 25 });
  try {
    use(c.ws);
    const lightning = c.world.lightningHost;
    const make = (userId) => createPlaywrightApi({ dom: page(), userId, cookies: [{ name: 'sid', value: 'v', domain: c.world.host }], landing: (u) => (u.includes('/secur/frontdoor.jsp') ? `https://${lightning}/lightning/page/home` : u) });
    const good = make(c.world.user().id);
    const s = await J.openSession(c.root, c.cfg, { org: 'dev', driver: pwDriver(good, c.cfg), holder: 'pw-1' });
    assert.equal(good.state.launches[0].userDataDir, s.identity.dir, 'the dedicated profile of this org, and no other folder');
    assert.deepEqual(s.events.map((e) => [e.type, e.host, e.path]), [['login', c.world.host, undefined], ['navigate', c.world.host, '[login link removed]'], ['navigate', lightning, '/lightning/page/home'], ['check', lightning, undefined]]);
    assert.doesNotMatch(JSON.stringify(s.events), /otp=|OTP\d/);
    await J.assertSafeForEffect(c.root, c.cfg, s, 'a save');
    await J.closeSession(c.root, s);
    assert.equal(good.state.closed, true);
    for (const [who, want] of [[null, 'SESSION_EXPIRED'], [c.world.user('SupportRep').id, 'ACTOR_CHANGED']]) {
      const api = make(who);
      await assert.rejects(J.openSession(c.root, c.cfg, { org: 'dev', driver: pwDriver(api, c.cfg), holder: 'pw-2' }), code(want));
      assert.equal(api.state.closed, true, 'the browser is closed again');
      assert.equal(api.calls.filter((x) => x.on === 'locator' && x.method === 'click').length, 0);
    }
    assert.equal(listLeases(c.root).filter((l) => l.name.startsWith('browser:')).length, 0);
  } finally { c.close(); }
});
