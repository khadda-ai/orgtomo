// Setup: the folder a workspace is made in, and the answers the terminal wizard takes.
// Found on the first real install of 0.4.0: the wizard took an org name with a space, which the configuration check
// then refused, and it ran in the home folder, which made the whole home folder the workspace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, wizard, setupRequest, unfitWorkspace, orgNameProblem, orgAliasProblem } from '../engine/lib/setup.js';
import { loadConfig, validateConfig, allowsEveryAddress, ORG_NAME } from '../engine/lib/config.js';
import { checkAnswers } from '../engine/lib/onboarding.js';
import { doctor } from '../engine/lib/doctor.js';
import { createDemo } from '../engine/lib/demo.js';
import { listProjects } from '../engine/lib/scope.js';
import { closeStore } from '../engine/lib/store.js';
import { HERE } from './helpers.mjs';

const code = (c) => (e) => e.code === c;
const ENV = ['HOME', 'ORGTOMO_HOME', 'ORGTOMO_CLAUDE_HOME', 'ORGTOMO_SF_HOME', 'ORGTOMO_WORKSPACE', 'ORGTOMO_SF_BIN', 'FAKE_SF_STATE', 'CLAUDE_PROJECT_DIR'];

/** A throwaway machine: its own home folder, and nothing of the developer's own Orgtomo, Claude Code or Salesforce CLI. */
function machine({ ownHome = true } = {}) {
  const before = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-setup-')));
  const home = path.join(top, 'home');
  fs.mkdirSync(home);
  for (const k of ENV) delete process.env[k];
  process.env.HOME = home;
  if (!ownHome) process.env.ORGTOMO_HOME = path.join(top, 'machine', '.orgtomo');
  process.env.ORGTOMO_CLAUDE_HOME = path.join(top, 'claude');
  process.env.ORGTOMO_SF_HOME = path.join(top, 'sf');
  const state = path.join(top, 'fake-sf.json');
  fs.writeFileSync(state, JSON.stringify({ orgs: {}, production: [], queries: {}, failing_tests: [] }));
  process.env.ORGTOMO_SF_BIN = path.join(HERE, 'fixtures', 'fake-sf.mjs');
  process.env.FAKE_SF_STATE = state;
  const made = [];
  return {
    top,
    home,
    make: (root, opts) => { made.push(root); return setup(root, opts); },
    done: () => {
      for (const root of made) closeStore(root);
      for (const k of ENV) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; }
      fs.rmSync(top, { recursive: true, force: true });
    },
  };
}

/** The wizard with typed answers. It stops with an error when the wizard asks more than the script answers. */
async function typed(answers, opts = {}) {
  const left = [...answers];
  const asked = [];
  const said = [];
  const out = await wizard({ ...opts, prompt: async (q) => { asked.push(q); if (!left.length) throw new Error(`the wizard asked more than was answered: ${q}`); return left.shift(); }, say: (line) => said.push(line) });
  return { out, asked, said: said.join('\n'), left };
}
const DEFAULTS_AFTER_ORGS = ['', '', '', '']; // e-mail addresses, phone numbers, meeting notes, people profiles
/** A whole configuration around one list of orgs, for the check alone. */
const configOf = (orgs, safety = {}) => ({
  orgs: { orgs }, pipeline: { build_org: Object.keys(orgs)[0], brain_base: Object.keys(orgs)[0], autonomy: 'medium' },
  safety: { email_mode: 'blocked', allowed_emails: ['t@example.com'], ...safety }, agents: { agents: {} }, features: {}, conventions: {}, capabilities: {},
});

test('setup: the wizard asks again for a name or an alias that the configuration check refuses', async () => {
  const m = machine();
  try {
    const { out, said, asked, left } = await typed([
      'Test Co',
      'My Dev', // a space: 0.4.0 wrote this into orgs.yaml
      '2nd',
      'dev', 't-dev', 'build', '',
      'dev', '', // twice: it asks whether to enter it again, and the default is no
      't-dev', // the alias of dev
      'uat', 't-dev', 'dev', 't-uat', 'test', 'testco--uat.sandbox.my.salesforce.com',
      'prod', 't-prod', 'production',
      '',
      'blue-canvas', 'change-set',
      '*', '*@*.*', 'tester+*@example.com', '', '', '',
      'prod', 'nowhere', 'uat',
      '',
    ]);
    assert.deepEqual(left, [], 'every answer was asked for');
    // each refusal says what is wrong in the words of the person, and names a way out
    assert.match(said, /"my dev" cannot be an org name\. Use lowercase letters, digits, - or _, and start with a letter\. For example: my-dev/);
    assert.match(said, /"2nd" cannot be an org name\. Use lowercase letters, digits, - or _, and start with a letter\.$/m);
    assert.ok(asked.some((q) => q.startsWith('  "dev" is already added (alias t-dev, role build). Enter it again? (no / yes) [no]')));
    assert.match(said, /"t-dev" is the alias of "dev"\. Give this org another name\./);
    assert.match(said, /The alias "t-dev" is already given to "dev"\. Every org needs its own alias\./);
    assert.match(said, /"dev" is the name of another org here\./);
    assert.equal(said.split('A pattern that allows every address defeats the data guard.').length - 1, 2, 'both allow-all patterns were refused');
    assert.match(said, /"prod" is production\. A new workspace does not contact production, so it cannot be studied\. Choose a sandbox\./);
    assert.match(said, /Please type one of: dev, uat, or - to decide later\./);
    // what comes out is what was accepted, and nothing that was refused
    assert.deepEqual(Object.keys(out.orgs.orgs), ['dev', 'uat', 'prod']);
    assert.deepEqual(out.orgs.orgs.dev, { alias: 't-dev', role: 'build', host: '', data_write: true }, 'the first entry of dev was kept');
    assert.deepEqual(out.orgs.orgs.uat, { alias: 't-uat', role: 'test', host: 'testco--uat.sandbox.my.salesforce.com', data_write: true });
    assert.deepEqual(out.orgs.orgs.prod, { alias: 't-prod', role: 'production', host: '' });
    assert.equal(out.pipeline.build_org, 'dev');
    assert.equal(out.pipeline.brain_base, 'uat');
    assert.deepEqual(out.pipeline.targets.map((t) => `${t.org}:${t.tool}:${t.retest}`), ['uat:blue-canvas:true', 'prod:change-set:false']);
    assert.equal(out.pipeline.discover.org, 'uat');
    assert.deepEqual(out.safety.allowed_emails, ['tester+*@example.com']);
    // the proof that matters: the files the wizard's answers make pass the check, and the first command works
    const root = path.join(m.top, 'work');
    const made = m.make(root, { answers: out });
    assert.deepEqual(made.errors, []);
    assert.deepEqual(validateConfig(loadConfig(root)).errors, []);
    for (const name of ['dev', 'uat', 'prod']) assert.ok(fs.existsSync(path.join(root, 'source', name, 'sfdx-project.json')), `source/${name}`);
    assert.equal(doctor(root).checks.some((c) => c.id === 'config' && c.level === 'fail'), false);
  } finally { m.done(); }
});

test('setup: the wizard does not end without a build org, a wrong entry can be entered again, and the study can be left for later', async () => {
  const m = machine();
  try {
    const { out, said, left } = await typed(['', 'uat', '', 'test', '', '', 'dev', '', 'build', '', '', '', ...DEFAULTS_AFTER_ORGS, '-', '']);
    assert.deepEqual(left, []);
    assert.match(said, /One org needs the role build: the sandbox the agents build in\. Add it, or type the name of an org again to change it\./);
    assert.equal(out.orgs.company, 'My Company');
    assert.deepEqual(Object.keys(out.orgs.orgs), ['uat', 'dev']);
    assert.equal(out.orgs.orgs.uat.alias, 'uat', 'an empty alias is the name');
    assert.equal(out.pipeline.build_org, 'dev');
    assert.equal(out.pipeline.discover.org, '', '"-" leaves the study for later');
    assert.deepEqual(m.make(path.join(m.top, 'work'), { answers: out }).errors, []);
    // one sandbox, entered with the wrong role: without a way back the person could only invent a second org
    const fixed = await typed(['', 'dev', 'my-sandbox', 'test', '', '', 'dev', 'yes', 'my-sandbox', 'build', '', '', ...DEFAULTS_AFTER_ORGS, '', '']);
    assert.deepEqual(fixed.left, []);
    assert.deepEqual(fixed.out.orgs.orgs, { dev: { alias: 'my-sandbox', role: 'build', host: '', data_write: true } }, 'the alias was free again for the same org');
    assert.deepEqual(fixed.out.pipeline.targets, []);
    assert.deepEqual(m.make(path.join(m.top, 'fixed'), { answers: fixed.out }).errors, []);
    // with no answer at all the first org is still asked for
    const none = await typed(['', '', 'dev', '', '', '', '', ...DEFAULTS_AFTER_ORGS, '', '']);
    assert.match(none.said, /At least one org is needed\./);
    assert.equal(none.out.pipeline.discover.org, 'dev', 'the default study org is the org the map is built from');
  } finally { m.done(); }
});

test('setup: the wizard, the panel and the configuration check agree on what an org name is', () => {
  const config = (name) => validateConfig(configOf({ [name]: { alias: 'a', role: 'build' } })).errors.filter((e) => e.includes('org name'));
  const panel = (name) => checkAnswers({ orgs: [{ name, alias: 'a', role: 'build' }] }).problems.filter((p) => p.field === 'orgs[0].name');
  const long = 'a'.repeat(64);
  const names = ['dev', 'uat', 'qa-2', 'a_b', 'x', 'constructor', long, `${long}b`, 'my dev', 'Dev', 'dev!', '-dev', '_dev', '9dev', 'dev.sandbox', 'dév', ' dev', 'dev/..', ''];
  let refused = 0;
  for (const name of names) {
    const ok = ORG_NAME.test(name);
    if (!ok) refused += 1;
    assert.equal(config(name).length === 0, ok, `the configuration check on "${name}"`);
    if (name) assert.equal(orgNameProblem(name) === '', ok, `the wizard on "${name}"`);
    // the panel takes what was typed without the spaces around it, as the wizard does before it looks at a name
    if (name) assert.equal(panel(name).length === 0, ORG_NAME.test(name.trim()), `the panel on "${name}"`);
  }
  assert.equal(refused, 12, 'the list holds names that are refused');
  // a name of 65 characters is refused for its length, in the wizard and in the check (the engine reads no longer name)
  assert.match(orgNameProblem(`${long}b`), /That name has 65 characters\. An org name has 64 at most\./);
  assert.match(config(`${long}b`)[0], /has 65 characters\. An org name has 64 at most\./);
  // a suggestion is only made when it is itself a name that would be taken now
  assert.match(orgNameProblem('my dev'), /For example: my-dev$/);
  assert.match(orgNameProblem('dev!'), /For example: dev$/);
  assert.doesNotMatch(orgNameProblem('dev!', { dev: { alias: 'x' } }), /For example/, 'not a name that is already added');
  assert.doesNotMatch(orgNameProblem('9 dev'), /For example/);
  assert.doesNotMatch(orgNameProblem('!!!'), /For example/);
  // an alias: one alias is one org, and it is not the name of another org
  const orgs = { dev: { alias: 'main-sandbox' }, uat: { alias: 'uat' } };
  assert.equal(orgAliasProblem('qa-login', 'qa', orgs), '');
  assert.equal(orgAliasProblem('qa', 'qa', orgs), '', 'an alias may be the org\'s own name');
  assert.match(orgAliasProblem('main-sandbox', 'qa', orgs), /already given to "dev"/);
  assert.match(orgAliasProblem('uat', 'qa', orgs), /already given to "uat"/);
  assert.match(orgAliasProblem('dev', 'qa', orgs), /is the name of another org here/);
  // a word that every object answers to is not an org: the wizard and the check take it as an alias
  for (const alias of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    assert.equal(orgAliasProblem(alias, 'qa', orgs), '', `the wizard on the alias ${alias}`);
    assert.deepEqual(validateConfig(configOf({ dev: { alias, role: 'build' } })).errors, [], `the check on the alias ${alias}`);
  }
  // a pattern that takes every address is refused in both places, whatever its spelling; a pattern for one mailbox or one domain is not
  for (const all of ['*', '*@*', '**', '*@**', '**@*', '*@*.*', '?*@*']) {
    assert.equal(allowsEveryAddress(all), true, all);
    assert.deepEqual(validateConfig(configOf({ dev: { alias: 'a', role: 'build' } }, { allowed_emails: ['t@example.com', all] })).errors, ['safety.yaml: an allow-all e-mail pattern defeats the data guard.'], all);
  }
  for (const some of ['tester+*@example.com', '*@example.com', 'you+*@*', 't@example.com']) assert.equal(allowsEveryAddress(some), false, some);
});

test('setup: "orgtomo setup" takes the folder it is given, with or without --yes', () => {
  assert.deepEqual(setupRequest([]), { folder: '.', yes: false });
  assert.deepEqual(setupRequest([undefined]), { folder: '.', yes: false });
  assert.deepEqual(setupRequest(['my-company']), { folder: 'my-company', yes: false });
  assert.deepEqual(setupRequest(['my-company', '--yes']), { folder: 'my-company', yes: true });
  // 0.4.0 read the folder as the value of the switch and used the folder the terminal was in
  assert.deepEqual(setupRequest(['--yes', 'my-company']), { folder: 'my-company', yes: true });
  assert.deepEqual(setupRequest(['--yes']), { folder: '.', yes: true });
  assert.deepEqual(setupRequest(['-y', 'My Company']), { folder: 'My Company', yes: true });
  assert.deepEqual(setupRequest(['--yes=false', 'my-company']), { folder: 'my-company', yes: false });
});

test('setup: the home folder, a folder above it and the folder of this machine are refused before anything is written', () => {
  const m = machine();
  try {
    assert.equal(os.homedir(), m.home, 'the test has its own home folder');
    // the home folder itself: what 0.4.0 did when "orgtomo setup" was typed in a new terminal window
    assert.match(unfitWorkspace(m.home), /is your home folder\. A workspace needs a folder of its own\. Make one and name it: orgtomo setup <folder>$/);
    assert.throws(() => setup(m.home), code('BAD_WORKSPACE_FOLDER'));
    assert.throws(() => setup(m.home, { answers: { orgs: { company: 'x', orgs: { dev: { alias: 'd', role: 'build' } } } } }), code('BAD_WORKSPACE_FOLDER'));
    assert.throws(() => createDemo(m.home), code('BAD_WORKSPACE_FOLDER'), 'the demo is not made there either');
    assert.deepEqual(fs.readdirSync(m.home), [], 'nothing was written into the home folder');
    // a folder above it, and the same folders spelled another way
    assert.match(unfitWorkspace(m.top), /holds your home folder/);
    assert.match(unfitWorkspace(path.parse(m.top).root), /holds your home folder/);
    fs.symlinkSync(m.home, path.join(m.top, 'link'));
    assert.match(unfitWorkspace(path.join(m.top, 'link')), /is your home folder/);
    assert.match(unfitWorkspace(`${m.home}${path.sep}work${path.sep}..`), /is your home folder/);
    assert.match(unfitWorkspace(`${m.home}${path.sep}`), /is your home folder/);
    assert.match(unfitWorkspace(path.relative(process.cwd(), m.home)), /is your home folder/, 'a relative path');
    assert.throws(() => setup(path.join(m.top, 'link')), code('BAD_WORKSPACE_FOLDER'));
    // on a disk that does not tell upper case from lower case (macOS, Windows) the same folder has more than one spelling
    const shouted = m.home.toUpperCase();
    if (shouted !== m.home && fs.existsSync(shouted)) {
      assert.match(unfitWorkspace(shouted), /is your home folder/);
      assert.throws(() => setup(shouted), code('BAD_WORKSPACE_FOLDER'));
      assert.equal(unfitWorkspace(path.join(shouted, 'WORK')), '', 'a folder of its own, however it is spelled');
    }
    // macOS names every folder of the data volume a second way; the disk says it is the same folder
    const second = path.join('/System/Volumes/Data', m.home);
    if (fs.existsSync(second)) {
      assert.match(unfitWorkspace(second), /is your home folder/);
      assert.match(unfitWorkspace(path.dirname(second)), /holds your home folder/);
      assert.equal(unfitWorkspace(path.join(second, 'work')), '');
    }
    // the folder Orgtomo keeps for this machine, and anything in it. It is not there yet on a new machine: then the name decides,
    // and a name that differs only in letter case counts as the same, because the disk may not tell the two apart
    assert.equal(fs.existsSync(path.join(m.home, '.orgtomo')), false);
    assert.match(unfitWorkspace(path.join(m.home, '.orgtomo')), /is the folder where Orgtomo keeps the data of this machine/);
    assert.match(unfitWorkspace(path.join(m.home, '.orgtomo', 'sessions')), /is inside .*where Orgtomo keeps the data of this machine/);
    assert.match(unfitWorkspace(path.join(m.home, '.ORGTOMO')), /where Orgtomo keeps the data of this machine/);
    assert.match(unfitWorkspace(path.join(m.home, '.Orgtomo', 'ws')), /is inside /);
    assert.match(unfitWorkspace(path.join(m.top, 'link', '.orgtomo', 'not-there-yet')), /is inside /, 'through a link, with parts that do not exist');
    assert.throws(() => createDemo(path.join(m.home, '.orgtomo', 'demo')), code('BAD_WORKSPACE_FOLDER'));
    assert.deepEqual(fs.readdirSync(m.home), [], 'looking at a folder, and refusing one, creates nothing');
    // a folder of its own is fine: below the home folder, not yet there, reached through a link, or with a name that only starts like a refused one
    for (const ok of [path.join(m.home, 'work'), path.join(m.home, 'Documents', 'My Company'), path.join(m.home, '.orgtomo-2'), path.join(m.top, 'home-2'), path.join(m.top, 'hom'), path.join(m.top, 'link', 'new-folder'), path.join(m.top, 'elsewhere', 'deep')]) assert.equal(unfitWorkspace(ok), '', ok);
    const made = m.make(path.join(m.home, 'Documents', 'My Company'));
    assert.ok(made.created.includes('orgtomo.config/orgs.yaml'));
    assert.deepEqual(listProjects().map((p) => p.root), [path.join(m.home, 'Documents', 'My Company')]);
    assert.ok(fs.existsSync(path.join(m.home, '.orgtomo', 'projects.json')), 'the machine folder is in the home folder, the workspace is not');
    // now that the machine folder is there, it is still refused, and so is the home folder
    assert.match(unfitWorkspace(path.join(m.home, '.orgtomo')), /is the folder where Orgtomo keeps the data of this machine/);
    assert.match(unfitWorkspace(path.join(m.home, '.orgtomo', 'sessions', 'x')), /is inside /);
    assert.match(unfitWorkspace(m.home), /is your home folder/);
  } finally { m.done(); }
});

test('setup: a machine folder named by ORGTOMO_HOME is protected the same way, and the layout the tests use stays allowed', () => {
  const m = machine({ ownHome: false });
  try {
    const machineFolder = process.env.ORGTOMO_HOME;
    assert.match(unfitWorkspace(path.dirname(machineFolder)), /is where Orgtomo keeps the data of this machine, so .* cannot be a workspace/);
    assert.throws(() => setup(path.dirname(machineFolder)), code('BAD_WORKSPACE_FOLDER'));
    assert.match(unfitWorkspace(path.join(machineFolder, 'x')), /is inside /);
    assert.equal(fs.existsSync(machineFolder), false, 'looking at a folder creates nothing');
    // a machine folder deeper inside the workspace is not the workspace's own .orgtomo folder
    const root = path.join(m.top, 'ws');
    process.env.ORGTOMO_HOME = path.join(root, '_home', '.orgtomo');
    assert.equal(unfitWorkspace(root), '');
    assert.equal(m.make(root).workspace, root);
    // the home folder is still refused when the machine folder is somewhere else
    assert.throws(() => setup(m.home), code('BAD_WORKSPACE_FOLDER'));
  } finally { m.done(); }
});

test('setup: a workspace that 0.4.0 made in the home folder is named by doctor, and moving its configuration repairs it', () => {
  const m = machine();
  try {
    // what 0.4.0 left: the configuration in the home folder (made here in another folder and moved, because setup now refuses)
    const elsewhere = path.join(m.top, 'elsewhere');
    m.make(elsewhere);
    fs.renameSync(path.join(elsewhere, 'orgtomo.config'), path.join(m.home, 'orgtomo.config'));
    const sick = doctor(m.home);
    const found = sick.checks.find((c) => c.id === 'workspace');
    assert.equal(sick.ok, false);
    assert.equal(found?.level, 'fail');
    assert.match(found.message, /is your home folder, and a workspace was made in it\. Move the workspace into a folder of its own: docs\/SETUP\.md/);
    assert.match(found.fix, /docs\/SETUP\.md/);
    // setup says the same: making a second workspace somewhere else would leave this one where it is
    assert.throws(() => setup(m.home), (e) => e.code === 'BAD_WORKSPACE_FOLDER' && /a workspace was made in it/.test(e.message) && !/Make one and name it/.test(e.message));
    // the repair of docs/SETUP.md: move the configuration into a folder of its own and run setup there
    const root = path.join(m.home, 'my-company');
    fs.mkdirSync(root);
    fs.renameSync(path.join(m.home, 'orgtomo.config'), path.join(root, 'orgtomo.config'));
    const made = m.make(root);
    assert.deepEqual(made.errors, []);
    assert.equal(made.created.some((f) => f.startsWith('orgtomo.config/')), false, 'the answers that were given are kept');
    assert.equal(doctor(root).checks.some((c) => c.id === 'workspace'), false);
    assert.ok(fs.existsSync(path.join(root, '.orgtomo', 'layout.json')), 'the store of the workspace is in the workspace');
  } finally { m.done(); }
});

test('setup: the wizard names the folder, and asks before it takes a folder that already holds other things', async () => {
  const m = machine();
  try {
    const answers = ['Test Co', 'dev', '', '', '', '', ...DEFAULTS_AFTER_ORGS, '', ''];
    // an empty folder, a folder that is not there yet and a folder with only hidden files: no extra question
    const empty = path.join(m.top, 'empty');
    fs.mkdirSync(empty);
    fs.writeFileSync(path.join(empty, '.DS_Store'), '');
    for (const root of [empty, path.join(m.top, 'not-there-yet')]) {
      const { asked, said, left } = await typed(answers, { root });
      assert.deepEqual(left, []);
      assert.ok(said.includes(`The workspace is made in this folder: ${root}`));
      assert.equal(asked.some((q) => q.includes('Make the workspace here?')), false);
    }
    // a folder that holds other things: the default answer is no, and no means nothing is asked or written after it
    const full = path.join(m.top, 'documents');
    fs.mkdirSync(full);
    for (const n of ['a.txt', 'b.txt', 'c.txt', 'photos']) fs.writeFileSync(path.join(full, n), '');
    await assert.rejects(typed([''], { root: full }), code('SETUP_STOPPED'));
    await assert.rejects(typed(['what', 'no'], { root: full }), code('SETUP_STOPPED'));
    assert.deepEqual(fs.readdirSync(full).sort(), ['a.txt', 'b.txt', 'c.txt', 'photos']);
    // yes carries on, and the question names the count and a few of the things
    const went = await typed(['yes', ...answers], { root: full });
    assert.deepEqual(went.left, []);
    assert.match(went.asked[0], /^It already holds 4 other file\(s\) or folder\(s\): a\.txt, b\.txt, c\.txt, \.\.\.\. Make the workspace here\? \(no \/ yes\) \[no\]: $/);
    assert.deepEqual(Object.keys(went.out.orgs.orgs), ['dev']);
  } finally { m.done(); }
});
