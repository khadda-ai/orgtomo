// Release checks: the version is the same everywhere, the package holds what
// the engine loads and nothing else, the packed files run outside the
// checkout, every test file is run, and the publication preflight stops on
// private text, secrets, a protected branch and uncommitted work.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, HERE } from './helpers.mjs';
import { discoverTests } from '../scripts/tests-list.mjs';
import { scanText, scanTree, scanCommits, branchState, branchProblems, packProblems, extraPatterns, preflight, SECRET_PATTERNS } from '../scripts/preflight.mjs';
import { conformance, LEVELS } from '../engine/lib/hosts/conformance.js';
import { witnessSettings } from '../engine/lib/graph/witness.js';
import { parse } from '../engine/lib/yaml.js';
import { reEscape } from '../engine/lib/util.js';

const REPO = path.join(HERE, '..');
const json = (p) => JSON.parse(fs.readFileSync(path.join(REPO, p), 'utf8'));
const text = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024, ...opts });
let packed = null;
/** What npm would pack, asked once. */
const packList = () => {
  if (!packed) { const r = run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: REPO }); packed = JSON.parse(r.stdout)[0].files.map((f) => f.path); }
  return packed;
};
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `orgtomo-${name}-`));
const git = (dir, ...args) => run('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=develop', ...args]);

test('release: one version in the package, the plugin, the marketplace, the changelog and the readme', () => {
  const version = json('package.json').version;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(json('.claude-plugin/plugin.json').version, version);
  assert.equal(json('.claude-plugin/marketplace.json').metadata.version, version);
  const log = text('CHANGELOG.md');
  const entry = new RegExp(`^## \\[${reEscape(version)}\\] - \\d{4}-\\d{2}-\\d{2}$`, 'm');
  assert.match(log, entry, 'the changelog has a dated entry for this version');
  // it is the newest entry
  assert.equal(/^## \[(\d+\.\d+\.\d+)\]/m.exec(log)[1], version);
  assert.match(log, new RegExp(`^\\[${reEscape(version)}\\]: https://github\\.com/khadda-ai/orgtomo/compare/v\\d+\\.\\d+\\.\\d+\\.\\.\\.v${reEscape(version)}$`, 'm'));
  assert.match(text('README.md'), new RegExp(`Version ${reEscape(version)}\\.`));
  // the engine answers with the same number
  assert.equal(run(process.execPath, [path.join(REPO, 'engine', 'cli.js'), 'version']).stdout.trim().replace(/"/g, ''), version);
  // the pinned Salesforce plugins are named the same in both places that name them
  const lock = json('sf-skills.lock');
  const market = json('.claude-plugin/marketplace.json').plugins.filter((p) => p.source?.sha);
  assert.ok(market.length >= 2);
  for (const p of market) assert.equal(p.source.sha, lock.sha, `${p.name} is pinned to the commit of sf-skills.lock`);
});

test('release: the package holds every file the engine loads, the assets it reads, and nothing that is state, a test or a secret', () => {
  const files = packList();
  const set = new Set(files);
  // 1. every relative import of a packed module is packed too
  const missing = [];
  for (const f of files.filter((x) => /\.(js|mjs)$/.test(x) && !x.startsWith('engine/vendor/') && !x.startsWith('engine/ui/'))) {
    const src = text(f);
    for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^'"\n]*?from\s+['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1] || m[2]));
      if (!set.has(target)) missing.push(`${f} imports ${target}`);
    }
  }
  assert.deepEqual(missing, []);
  // 2. the assets the engine reads at run time
  for (const need of ['engine/cli.js', 'engine/hook.js', 'engine/lib/store.js', 'engine/lib/migrate.js', 'engine/ui/index.html', 'engine/ui/app.js', 'spec/stages.yaml', 'spec/gates.yaml', 'spec/defaults/pipeline.yaml', 'spec/defaults/safety.yaml', 'spec/defaults/features.yaml', 'spec/defaults/capabilities.yaml',
    'spec/schemas/plan.schema.json', 'spec/schemas/qa.schema.json', 'spec/schemas/journey.schema.json', 'spec/sf-skills/reviewed.json', 'hooks/hooks.json', 'commands/deployed.md', 'commands/do.md', 'docs/COMMANDS.md', 'docs/MIGRATION.md', 'docs/VERIFICATION.md', 'docs/SAFETY.md', 'docs/BROWSER.md', 'docs/HOSTS.md',
    '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', 'sf-skills.lock', 'LICENSE', 'NOTICE', 'README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'package.json']) assert.ok(set.has(need), `${need} is packed`);
  for (const dir of ['spec/schemas', 'spec/defaults', 'commands', 'agents-src', 'engine/ui', 'engine/lib/commands', 'engine/lib/i18n'].filter((d) => fs.existsSync(path.join(REPO, d)))) {
    for (const f of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true }).filter((e) => e.isFile())) assert.ok(set.has(`${dir}/${f.name}`), `${dir}/${f.name} is packed`);
  }
  for (const skill of fs.readdirSync(path.join(REPO, 'skills-src'))) assert.ok(set.has(`skills-src/${skill}/SKILL.md`), `skill ${skill} is packed`);
  // 3. nothing else
  assert.deepEqual(packProblems(REPO, files), []);
  assert.ok(!files.some((f) => /^(tests|scripts|\.github)\//.test(f)), 'tests, scripts and CI files are not part of the package');
  assert.ok(!files.some((f) => /\.orgtomo|\.db$|\.env|playwright-mcp|node_modules/.test(f)));
  // 4. and no packed file holds a machine path or a secret
  const dirty = files.filter((f) => !/\.(png|jpe?g|gif|ico)$/.test(f)).flatMap((f) => scanText(text(f)).map((what) => `${f}: ${what}`));
  assert.deepEqual(dirty, []);
  // the rule itself: a file outside the named folders, state, a recording or a login file would be reported
  assert.deepEqual(packProblems(REPO, ['engine/cli.js', 'notes/plan.md', 'engine/.orgtomo/v4/store.db', 'docs/run.har', 'engine/.sfdx/key.json']).map((x) => x.split(':')[0]).sort(), ['docs/run.har', 'engine/.orgtomo/v4/store.db', 'engine/.sfdx/key.json', 'notes/plan.md']);
});

test('release: every link from a packed page to another file leads to a file that is packed too', () => {
  const files = packList();
  const set = new Set(files);
  const pages = files.filter((f) => f.endsWith('.md'));
  assert.ok(pages.includes('README.md') && pages.includes('docs/SAFETY.md') && pages.length > 60);
  const broken = [];
  let links = 0;
  for (const page of pages) {
    // a command or a path inside a code block is not a link
    const prose = text(page).replace(/```[\s\S]*?```/g, '');
    for (const m of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#)/.test(m[1])) continue;
      links += 1;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(page), m[1].split('#')[0]));
      if (!set.has(target) && !files.some((f) => f.startsWith(`${target.replace(/\/$/, '')}/`))) broken.push(`${page} -> ${m[1]}`);
    }
  }
  assert.ok(links > 60, `${links} links looked at`);
  assert.deepEqual(broken, [], 'after an install these links would lead nowhere');
  // the two pages the readme and the safety page send a reader to
  for (const [from, to] of [['README.md', '(SECURITY.md)'], ['README.md', '(CONTRIBUTING.md)'], ['docs/SAFETY.md', '(../SECURITY.md)']]) assert.ok(text(from).includes(to), `${from} links ${to}`);
});

test('release: the packed tarball runs outside the checkout, on its own files only', () => {
  const dir = tmp('pack');
  try {
    const r = run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', dir], { cwd: REPO });
    assert.equal(r.status, 0, r.stderr);
    const tarball = path.join(dir, JSON.parse(r.stdout)[0].filename);
    assert.ok(fs.existsSync(tarball));
    assert.equal(run('tar', ['-xzf', tarball, '-C', dir]).status, 0);
    const pkg = path.join(dir, 'package');
    const cli = path.join(pkg, 'engine', 'cli.js');
    const env = { ...process.env, ORGTOMO_WORKSPACE: '', ORGTOMO_HOME: path.join(dir, 'home') };
    delete env.ORGTOMO_WORKSPACE;
    const at = (cwd, ...args) => run(process.execPath, [cli, ...args], { cwd, env });
    const elsewhere = path.join(dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    // version, help and a contract come from the packed files (package.json, docs, spec/schemas)
    assert.equal(at(elsewhere, 'version').stdout.trim().replace(/"/g, ''), JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version);
    assert.match(at(elsewhere, 'help').stdout, /# Command reference/);
    const contract = at(elsewhere, 'contract', 'show', 'qa');
    assert.equal(contract.status, 0, contract.stderr);
    assert.equal(JSON.parse(contract.stdout).contract, 'qa');
    // the simulator of the demo is started as a program, so the package must carry it as one (not on Windows, which has no such bit)
    const sim = path.join(pkg, 'engine', 'demo', 'sim-sf.mjs');
    assert.ok(fs.existsSync(sim), 'the simulator of the demo is in the package');
    if (process.platform !== 'win32') assert.ok((fs.statSync(sim).mode & 0o111) !== 0, 'the simulator of the demo is packed as a program that can be started');
    // the demo command answers where no workspace is, from the packed files alone
    const demo = at(elsewhere, 'demo', 'status', elsewhere);
    assert.equal(demo.status, 0, demo.stderr);
    assert.equal(JSON.parse(demo.stdout).demo, false);
    // every module of the packed engine loads (a missing file or a broken import shows here)
    const probe = `import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
      const root = ${JSON.stringify(path.join(pkg, 'engine', 'lib'))}; const bad = [];
      const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []);
      // two files are not modules to load: one needs a browser library the user installs, one is the start file of a worker process
      const files = walk(root).filter((f) => !/(playwright-driver|journey-worker)\\.js$/.test(f));
      for (const f of files) { try { await import(pathToFileURL(f).href); } catch (e) { bad.push(path.relative(root, f) + ': ' + e.message.split('\\n')[0]); } }
      console.log(JSON.stringify({ loaded: files.length, bad }));`;
    const loaded = run(process.execPath, ['--input-type=module', '-e', probe], { cwd: elsewhere, env });
    assert.equal(loaded.status, 0, loaded.stderr);
    const result = JSON.parse(loaded.stdout.trim().split('\n').at(-1));
    assert.deepEqual(result.bad, []);
    assert.ok(result.loaded > 80, `${result.loaded} modules loaded`);
    // a command that needs a workspace says so, in words, and does not create one
    const none = at(elsewhere, 'status');
    assert.notEqual(none.status, 0);
    assert.ok(!fs.existsSync(path.join(elsewhere, '.orgtomo')) && !fs.existsSync(path.join(elsewhere, 'orgtomo.config')));
    // the tarball holds no tests and no state
    const inside = run('tar', ['-tzf', tarball]).stdout.split('\n').filter(Boolean);
    assert.ok(inside.length > 100 && !inside.some((f) => /package\/(tests|scripts)\//.test(f) || /\.orgtomo|\.db$/.test(f)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('release: every test file is run by the package script, and both supported Node lines are tested in CI', () => {
  const found = [];
  const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) { if (!['node_modules', '.git'].includes(e.name)) walk(path.join(d, e.name), `${rel}${e.name}/`); } else if (/\.test\.(m?js|ts)$/.test(e.name)) found.push(`${rel}${e.name}`); } };
  walk(REPO, '');
  assert.deepEqual(found.filter((f) => !f.includes('/fixtures/')).sort(), discoverTests());
  assert.equal(json('package.json').scripts.test, 'node scripts/test.mjs');
  const listed = run(process.execPath, [path.join(REPO, 'scripts', 'test.mjs'), '--list']).stdout.trim().split('\n');
  assert.deepEqual(listed, discoverTests());
  assert.ok(listed.includes('tests/v040-release.test.mjs'));
  const ci = text('.github/workflows/ci.yml');
  assert.match(ci, /node: \[22, 24\]/);
  assert.match(ci, /run: npm run check/);
  assert.match(ci, /run: npm test/);
  assert.match(json('package.json').engines.node, /^>=22\./);
  // CI needs no secret and writes nothing
  assert.match(ci, /permissions:\n {2}contents: read/);
  assert.doesNotMatch(ci, /secrets\./);
});

test('release: no coding tool is called verified without a recorded check by a person', () => {
  const ws = makeWorkspace();
  try {
    const rows = conformance(ws.root, ws.cfg);
    assert.ok(rows.length >= 5);
    assert.ok(rows.every((r) => r.level === LEVELS[0]), `a fresh workspace knows every host as "${LEVELS[0]}": ${rows.map((r) => `${r.host}=${r.level}`).join(', ')}`);
    const hosts = text('docs/HOSTS.md');
    assert.match(hosts, /\*\*No host was run in a real session, Claude Code included\.\*\*/);
    assert.match(hosts, /\| Tested \| offline, no real session \| docs only \| docs only \| docs only \| docs only \|/);
    // no page of the package says that Claude Code was run for real
    for (const page of ['README.md', 'docs/HOSTS.md', 'docs/VERIFICATION.md', 'spec/defaults/features.yaml']) assert.doesNotMatch(text(page), /Only Claude Code has been run|built and tested on \[?Claude Code/, page);
    assert.match(hosts, /Nothing in the 0\.4 work ran a real host client/);
    // the verification page says what was not run against a real system
    const ver = text('docs/VERIFICATION.md');
    assert.match(ver, /never a real browser/);
    assert.match(ver, /None of this was run against a real org in this release/);
    // a look in a real browser is named with the version it was made for, and 0.4 claims none
    assert.match(ver, /^For 0\.3\.0 the pages and the control panel were opened in a real browser/m);
    assert.match(ver, /no page or screen of 0\.4 was opened in a real browser/);
    assert.doesNotMatch(ver, /^The pages and the control panel were opened in a real browser/m);
    // what the tests did not use, and what was read for reference, are two sentences
    assert.match(ver, /Nothing that 0\.4\.0 adds was run by the tests against a real Salesforce org, a real browser, a real host client or an outside service\./);
    assert.match(text('CHANGELOG.md'), /The tests used no real org, no real browser, no host client and no outside service\./);
  } finally { cleanup(ws); }
});

test('release: what breaks a habit of 0.3 is named under "Changed" and in the upgrade page', () => {
  const version = '0.4.0'; // the version that changed these habits, not the one in the package today
  const entry = text('CHANGELOG.md').split(/^## \[/m).find((part) => part.startsWith(`${version}]`));
  const changed = entry.split(/^### /m).find((part) => part.startsWith('Changed'));
  const upgrade = text('docs/MIGRATION.md');
  // the facts in the engine, each next to the words both pages must hold
  assert.deepEqual(witnessSettings({ pipeline: { brain: { witness: true } } }), { discovery: true, dependencies: false }, 'the 0.3 setting alone asks for no dependency data');
  assert.deepEqual(witnessSettings({ pipeline: { brain: { witness: true, dependency_witness: true } } }), { discovery: true, dependencies: true });
  const matcher = json('hooks/hooks.json').hooks.PreToolUse[0].matcher.split('|');
  assert.ok(matcher.includes('Skill') && matcher.includes('PowerShell'));
  assert.match(text('engine/lib/ticket.js'), /'REPAIR_LIMIT'/);
  for (const [what, words] of Object.entries({
    'the dependency witness': ['brain.witness', 'brain.dependency_witness', '--dependencies', '`confirmed`'],
    'the repair count after a resume': ['resume', 'orgtomo human new-line'],
    'a lesson worded from feedback': ['feedback', '/orgtomo:rule'],
    'the tools the hook judges': ['`Skill`', '`PowerShell`', 'pinned pair'],
  })) for (const page of [['CHANGELOG.md, Changed', changed], ['docs/MIGRATION.md', upgrade]]) for (const w of words) assert.ok(page[1].includes(w), `${page[0]} says what changed for ${what}: "${w}"`);
  // and the readme does not present "confirmed" as a kind of link every map has
  const readme = text('README.md');
  assert.doesNotMatch(readme, /A link is `confirmed`/);
  assert.match(readme, /`confirmed`[^\n]*appears only when you switch the experimental dependency witness on/);
});

test('release: the verification page calls no gate of the stage machine "not wired", and holds no row twice', () => {
  const ver = text('docs/VERIFICATION.md');
  const stages = text('spec/stages.yaml');
  // the two gates that came with 0.4 are in the stage machine, and the page says so
  for (const gate of ['lesson-rules', 'adopted-criteria']) {
    assert.match(stages, new RegExp(`gates: \\[[^\\]]*\\b${gate}\\b`), `${gate} is a gate of a stage`);
    assert.match(ver, new RegExp(`Wired: the gate \`${gate}\``), `the page says that ${gate} is wired`);
  }
  assert.doesNotMatch(ver, /Not wired/);
  // a table row is named by its first cell: the same name twice under one heading is the same row twice
  let rows = 0;
  for (const section of ver.split(/^#{2,3} /m)) {
    const names = section.split('\n').filter((l) => l.startsWith('| ') && !/^\|[\s|-]+$/.test(l)).map((l) => l.split('|')[1].trim());
    rows += names.length;
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), [], `under "${section.split('\n')[0]}"`);
  }
  assert.ok(rows > 150, `${rows} rows read`);
});

test('release: no default setting ships whose name nothing but the configuration writers know', () => {
  const walk = (dir) => fs.readdirSync(path.join(REPO, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'vendor' ? [] : walk(`${dir}/${e.name}`)) : [`${dir}/${e.name}`]));
  // the code that only writes configuration files does not count as a reader of a setting
  const writers = ['engine/lib/setup.js', 'engine/lib/onboarding.js', 'engine/lib/demo.js'];
  const readers = ['engine', 'agents-src', 'skills-src', 'commands'].flatMap(walk).filter((f) => /\.(js|mjs|md|html)$/.test(f) && !writers.includes(f)).map((f) => text(f));
  // a list a person keeps: the page says that the engine does not run it
  const forPeople = ['pipeline.drift_check'];
  assert.match(text('docs/CONFIGURATION.md'), /\| `drift_check` \|[^\n]*The engine does not run the comparison by itself/);
  const unread = [];
  let seen = 0;
  for (const file of ['pipeline', 'safety', 'features', 'conventions', 'agents']) {
    const leaves = [];
    const go = (o, at) => { for (const [k, v] of Object.entries(o || {})) { if (v && typeof v === 'object' && !Array.isArray(v)) go(v, [...at, k]); else leaves.push([...at, k]); } };
    go(parse(text(`spec/defaults/${file}.yaml`)), [file]);
    for (const key of leaves) {
      seen += 1;
      const name = new RegExp(['\\b', key.at(-1).replace(/[^A-Za-z0-9_]/g, '\\$&'), '\\b'].join(''));
      if (!forPeople.includes(key.join('.')) && !readers.some((t) => name.test(t))) unread.push(key.join('.'));
    }
  }
  assert.ok(seen > 100, `${seen} settings looked at`);
  assert.deepEqual(unread, []);
  // the one that was removed for this reason stays out of the default file and of the page
  assert.doesNotMatch(text('spec/defaults/pipeline.yaml'), /max_test_classes/);
  assert.doesNotMatch(text('docs/CONFIGURATION.md'), /max_test_classes/);
});

test('preflight: private words, secrets, a protected branch, a branch behind its base and uncommitted work stop publication', () => {
  // the rules, on text
  // (the sample path is put together here, so that this file does not hold one itself)
  assert.deepEqual(scanText(`const home = "/${'Users'}/dana/project";`), ['a path of a person\'s machine (macOS)']);
  assert.deepEqual(scanText(`-----BEGIN RSA ${'PRIVATE'} KEY-----`), ['a private key']);
  assert.deepEqual(scanText(`sid=00D${'5'.repeat(15)}!${'A'.repeat(40)}`), ['a Salesforce session id']);
  assert.deepEqual(scanText(`token: ghp_${'a'.repeat(36)}`), ['a GitHub token']);
  assert.deepEqual(scanText('an ordinary sentence about /usr/local and example.test'), []);
  assert.deepEqual(scanText('Shipped for Northwind Freight', extraPatterns('northwind, acme corp')), ['the word "northwind" (listed in ORGTOMO_FORBIDDEN_STRINGS)']);
  assert.ok(SECRET_PATTERNS.length >= 8);
  // the rules, on a branch
  const ok = { branch: 'feat/thing', base: 'origin/develop', ahead: 3, behind: 0, uncommitted: [] };
  assert.deepEqual(branchProblems(ok), []);
  assert.match(branchProblems({ ...ok, branch: 'develop' })[0], /"develop" is a protected branch/);
  assert.match(branchProblems({ ...ok, branch: 'main' })[0], /"main" is a protected branch/);
  assert.match(branchProblems({ ...ok, behind: 2 })[0], /2 commit\(s\) behind origin\/develop/);
  assert.match(branchProblems({ ...ok, ahead: 0 })[0], /adds no commit/);
  assert.match(branchProblems({ ...ok, uncommitted: ['notes.md'] })[0], /1 file\(s\) are changed or new and not committed: notes\.md/);
  assert.match(branchProblems({ ...ok, ahead: null, behind: null })[0], /the base "origin\/develop" is not known here/);

  // the whole check, on a small repository of its own
  const dir = tmp('preflight');
  const was = process.env.ORGTOMO_FORBIDDEN_STRINGS;
  try {
    assert.equal(git(dir, 'init', '-q').status, 0);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sample', version: '1.0.0', files: ['lib'] }));
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'lib', 'a.js'), 'export const a = 1;\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'chore: start');
    process.env.ORGTOMO_FORBIDDEN_STRINGS = 'northwind';
    // on the protected branch itself
    assert.ok(preflight(dir, { base: 'develop', pack: false }).problems.some((p) => /protected branch/.test(p)));
    git(dir, 'checkout', '-q', '-b', 'feat/work');
    assert.deepEqual(preflight(dir, { base: 'develop', pack: false }).problems, ['this branch adds no commit to develop']);
    fs.writeFileSync(path.join(dir, 'lib', 'b.js'), 'export const b = 2;\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'feat: add b');
    let r = preflight(dir, { base: 'develop', pack: false });
    assert.deepEqual([r.ok, r.problems, r.state.ahead, r.state.behind, r.state.branch], [true, [], 1, 0, 'feat/work']);
    // a private word in a file, a secret in a file, a private word in a commit message, an uncommitted file
    fs.writeFileSync(path.join(dir, 'lib', 'c.js'), '// written for Northwind\n');
    fs.writeFileSync(path.join(dir, 'lib', 'd.js'), `const t = "ghp_${'b'.repeat(36)}";\n`);
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'fix: what Northwind asked for');
    fs.writeFileSync(path.join(dir, 'scratch.txt'), 'not committed\n');
    r = preflight(dir, { base: 'develop', pack: false });
    assert.equal(r.ok, false);
    const all = r.problems.join(' | ');
    assert.match(all, /lib\/c\.js: holds the word "northwind"/);
    assert.match(all, /lib\/d\.js: holds a GitHub token/);
    assert.match(all, /commit [0-9a-f]{7,}: its message or author holds the word "northwind"/);
    assert.match(all, /1 file\(s\) are changed or new and not committed: scratch\.txt/);
    assert.ok(!all.includes('ghp_'), 'a finding never repeats the secret it found');
    assert.deepEqual(scanTree(dir).length, 2);
    // a test fixture may hold a secret-shaped value that says of itself that it is made up; the same value outside tests/ is reported
    fs.mkdirSync(path.join(dir, 'tests'));
    const made = `00D${'0'.repeat(12)}AAA!AQ0AQNotARealSessionValue.ForTestsOnly_0001`;
    fs.writeFileSync(path.join(dir, 'tests', 'trace.json'), JSON.stringify({ cookie: made }));
    fs.writeFileSync(path.join(dir, 'tests', 'leak.json'), JSON.stringify({ cookie: `00D${'0'.repeat(12)}AAA!${'Q'.repeat(40)}` }));
    fs.writeFileSync(path.join(dir, 'lib', 'trace.json'), JSON.stringify({ cookie: made }));
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'test: fixtures');
    assert.deepEqual(scanTree(dir).filter((p) => /session id/.test(p)).sort(), ['lib/trace.json: holds a Salesforce session id', 'tests/leak.json: holds a Salesforce session id']);
    assert.equal(scanCommits(dir, 'develop').length, 1);
    assert.equal(branchState(dir, 'develop').ahead, 3);
    // an unknown base is a problem, not a pass
    assert.ok(preflight(dir, { base: 'origin/nowhere', pack: false }).problems.some((p) => /the base "origin\/nowhere" is not known here/.test(p)));
    // the base moved on: the branch is behind
    git(dir, 'stash', '-u', '-q'); git(dir, 'checkout', '-q', 'develop');
    fs.writeFileSync(path.join(dir, 'lib', 'e.js'), 'export const e = 5;\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'feat: e on develop'); git(dir, 'checkout', '-q', 'feat/work');
    assert.ok(preflight(dir, { base: 'develop', pack: false }).problems.some((p) => /1 commit\(s\) behind develop/.test(p)));
  } finally { if (was === undefined) delete process.env.ORGTOMO_FORBIDDEN_STRINGS; else process.env.ORGTOMO_FORBIDDEN_STRINGS = was; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('release: the numbers on the front page are the numbers of the repository, and the documentation index names every page', () => {
  const readme = text('README.md');
  const count = (dir, re) => fs.readdirSync(path.join(REPO, dir)).filter((n) => re.test(n)).length;
  // agents and gates, counted from the files that define them
  const agents = count('agents-src', /\.md$/);
  const gates = Object.keys(parse(text('spec/gates.yaml')).gates).length;
  assert.ok(readme.includes(`| ${agents} agents with one job each`), `the front page names ${agents} agents`);
  assert.ok(readme.includes(`| ${gates} gates.`), `the front page names ${gates} gates`);
  // the number of tests on the front page is the one on the verification page, which is copied from a run
  const said = /Run with `npm test`: (\d+) tests in (\d+) files/.exec(text('docs/VERIFICATION.md'));
  assert.equal(Number(said[2]), count('tests', /\.test\.mjs$/), 'the verification page counts the test files that exist');
  assert.ok(readme.includes(`| ${said[1]} offline tests in ${said[2]} files`), 'the front page and the verification page give the same count');
  assert.ok(readme.includes(`${said[1]} tests on Node.js 22 and 24`));
  // every version of the changelog is on the front page, with its date and the branch that keeps it
  const versions = [...text('CHANGELOG.md').matchAll(/^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})/gm)].map((m) => [m[1], m[2]]);
  assert.ok(versions.length >= 4);
  for (const [v, date] of versions) assert.ok(readme.includes(`| ${v} | ${date} | \`npm install -g github:khadda-ai/orgtomo#release/v${v}\` |`), `the front page lists ${v} of ${date}`);
  // no claim of the front page that the product's own records do not back
  assert.doesNotMatch(readme, /trusted by|used by (leading|top)|enterprise-grade|production-ready|battle-tested|world-class|\d+\+? (customers|companies|teams)/i);
  // the index names every page under docs/, and the pages a visitor is sent to exist
  const index = text('docs/README.md');
  for (const page of fs.readdirSync(path.join(REPO, 'docs')).filter((n) => n.endsWith('.md') && n !== 'README.md')) assert.ok(index.includes(`(${page})`), `docs/README.md links ${page}`);
  for (const root of ['SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md']) assert.ok(index.includes(`(../${root})`), `docs/README.md links ${root}`);
  for (const f of ['CODE_OF_CONDUCT.md', 'SUPPORT.md', 'docs/RELEASING.md', '.github/release.yml']) assert.ok(fs.existsSync(path.join(REPO, f)), `${f} exists`);
  // every relative link of the front page, the index and the two new pages leads to a file
  for (const page of ['README.md', 'docs/README.md', 'docs/RELEASING.md', 'SUPPORT.md', 'CODE_OF_CONDUCT.md', 'CONTRIBUTING.md']) {
    for (const m of text(page).matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)(#[^)]*)?\)/g)) assert.ok(fs.existsSync(path.join(REPO, path.dirname(page), m[1])), `${page} links ${m[1]}, which does not exist`);
  }
});
