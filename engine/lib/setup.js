// Setup: creates a workspace. Nothing here talks to an org.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { SPEC_DIR, layout } from './paths.js';
import { loadConfig, loadDefault, validateConfig, allowsEveryAddress, CONFIG_FILES, ROLES, DEPLOY_TOOLS, ORG_NAME } from './config.js';
import { stringify } from './yaml.js';
import { initVault } from './brain.js';
import { sync } from './sync.js';
import { exists, readText, writeText, writeJson, fail } from './util.js';
import { readLayout, initStore } from './store.js';
import { registerProject, orgtomoHome } from './scope.js';

/**
 * A path as the disk names it: links resolved and, where the disk does not tell upper case from lower case, the letters
 * as they are stored. It also works when the last parts of the path do not exist yet.
 */
const settled = (p) => { let probe = path.resolve(p); const tail = []; for (;;) { try { return path.join(fs.realpathSync.native(probe), ...tail); } catch { const up = path.dirname(probe); if (up === probe) return path.resolve(p); tail.unshift(path.basename(probe)); probe = up; } } };
/** What the disk says a folder is, or null when it is not there. Two spellings of one folder give one answer. */
const diskId = (p) => { try { const st = fs.statSync(p, { bigint: true }); return `${st.dev}:${st.ino}`; } catch { return null; } };
const folded = (p) => settled(p).normalize('NFC').toLowerCase();
/**
 * Are two paths one folder? The disk is asked when both are there. When neither is there yet, the names decide, and
 * letter case does not count: the disk may not tell the two apart once one of them is made.
 */
const sameFolder = (a, b) => { const x = diskId(a); const y = diskId(b); if (x && y) return x === y; if (x || y) return false; return folded(a) === folded(b); };
/** Is `p` the folder `dir`, or inside it? */
const within = (dir, p) => { for (let d = settled(p); ; d = path.dirname(d)) { if (sameFolder(d, dir)) return true; if (path.dirname(d) === d) return false; } };
const OWN_FOLDER = 'A workspace needs a folder of its own. Make one and name it: orgtomo setup <folder>';

/**
 * Why a folder cannot be a workspace, or '' when it can.
 * A workspace owns its folder: orgtomo.config/, source/, vault/ and .orgtomo/ are made in it, and every folder below it
 * resolves to it. The home folder cannot be one: everything the user has would sit inside the workspace, its .claude
 * folder is the user's own, and its .orgtomo folder is the one Orgtomo keeps for this machine.
 * @param {string} root
 * @returns {string}
 */
export function unfitWorkspace(root) {
  const at = settled(root);
  let home = '';
  try { home = os.homedir(); } catch { home = ''; } // no home folder is known: nothing to compare with
  if (home && sameFolder(at, home)) {
    if (exists(path.join(at, 'orgtomo.config'))) return `${at} is your home folder, and a workspace was made in it. Move the workspace into a folder of its own: docs/SETUP.md, "A workspace in the wrong folder".`;
    return `${at} is your home folder. ${OWN_FOLDER}`;
  }
  if (home && within(at, home)) return `${at} holds your home folder. ${OWN_FOLDER}`;
  const machine = orgtomoHome();
  if (sameFolder(at, machine)) return `${at} is the folder where Orgtomo keeps the data of this machine. ${OWN_FOLDER}`;
  if (sameFolder(path.join(at, '.orgtomo'), machine)) return `${settled(machine)} is where Orgtomo keeps the data of this machine, so ${at} cannot be a workspace. ${OWN_FOLDER}`;
  if (within(machine, at)) return `${at} is inside ${settled(machine)}, where Orgtomo keeps the data of this machine. ${OWN_FOLDER}`;
  return '';
}
/** Stop before anything is written when the folder cannot be a workspace. */
export function requireWorkspaceFolder(root) {
  const why = unfitWorkspace(root);
  if (why) fail(why, 'BAD_WORKSPACE_FOLDER');
}

/**
 * Create orgtomo.config/, the vault and the source folders.
 * Existing files are never overwritten. A folder that cannot be a workspace (the home folder) is refused before anything is written.
 * @param {string} root target folder
 * @param {{answers?: object}} opts answers: values collected by the wizard
 */
export function setup(root, { answers } = {}) {
  requireWorkspaceFolder(root);
  const L = layout(root);
  const created = [];
  for (const name of CONFIG_FILES) {
    const target = path.join(L.config, `${name}.yaml`);
    if (exists(target)) continue;
    let text = readText(path.join(SPEC_DIR, 'defaults', `${name}.yaml`));
    if (answers?.[name]) text = `${text.split('\n').filter((l) => l.startsWith('#')).join('\n')}\n${stringify(answers[name])}`;
    writeText(target, text);
    created.push(`orgtomo.config/${name}.yaml`);
  }
  const cfg = loadConfig(root);
  for (const name of Object.keys(cfg.orgs.orgs || {})) {
    const dir = path.join(root, cfg.pipeline.source_dir || 'source', name);
    if (!exists(path.join(dir, 'sfdx-project.json'))) {
      writeJson(path.join(dir, 'sfdx-project.json'), { packageDirectories: [{ path: 'force-app', default: true }], namespace: '', sfdcLoginUrl: 'https://login.salesforce.com', ...(cfg.pipeline.api_version ? { sourceApiVersion: String(cfg.pipeline.api_version) } : {}) });
      fs.mkdirSync(path.join(dir, 'force-app', 'main', 'default'), { recursive: true });
      created.push(`${cfg.pipeline.source_dir || 'source'}/${name}/`);
    }
  }
  initVault(root, cfg);
  // A new workspace gets its store and its identity now. A workspace of Orgtomo 0.3 is left as it is: "orgtomo migrate" upgrades it.
  const lay = readLayout(root);
  if (lay.layout === 0) initStore(root);
  const project = readLayout(root).layout === 4 ? registerProject(root, { label: cfg.orgs.company || '' }) : null;
  const gi = path.join(root, '.gitignore');
  if (!exists(gi)) writeText(gi, '# Orgtomo workspace: keep org data and engine state out of git\n.orgtomo/\n.orgtomo-tmp/\n.sf/\n.sfdx/\nnode_modules/\n');
  const { errors, warnings } = validateConfig(cfg);
  const synced = errors.length ? null : sync(root, cfg);
  const base = cfg.pipeline.brain_base;
  const study = cfg.pipeline.discover?.org;
  const next = [
    'orgtomo doctor --orgs                 checks every org, including one real retrieve',
    `orgtomo brain sync --all                  reads every sandbox into the org map: components, typed links, self-checks, the Org X-ray page (a few minutes per org; "brain sync ${base}" does one org)`,
    study ? `orgtomo discover run ${study} --retrieve   studies how the business uses the org and writes the questions only you can answer` : 'orgtomo discover run <org> --retrieve   optional: study how the business uses one org',
    'claude plugin install orgtomo@orgtomo --scope project   (in this folder, so the plugins load here and nowhere else; see docs/SETUP.md)',
    'orgtomo obsidian status               optional: a nicer way to browse the vault',
  ];
  return { workspace: root, project: project?.projectId || null, ...(lay.layout === 3 ? { migration: 'This workspace was made by Orgtomo 0.3. See the upgrade plan: orgtomo migrate plan' } : {}), created, errors, warnings, synced: synced ? synced.written.length : 0, next };
}

/**
 * What "orgtomo setup" was asked for: the folder, and whether the questions are skipped.
 * "--yes" is a switch. A word after it is the folder, not a value of the switch.
 * @param {string[]} args the words after "setup"
 */
export function setupRequest(args = []) {
  const words = args.filter((a) => typeof a === 'string' && a !== '');
  return { folder: words.find((a) => !a.startsWith('-')) || '.', yes: words.some((a) => /^(--yes(=.*)?|-y)$/.test(a) && !/^--yes=(false|no|0)$/.test(a)) };
}

/** A name near the one that was typed that the rule accepts, or ''. */
const nearName = (typed) => { const near = String(typed).toLowerCase().trim().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64); return ORG_NAME.test(near) && near !== typed ? near : ''; };

/**
 * Why a typed org name cannot be used, or '' when it can. The configuration check refuses the same names;
 * the wizard asks again instead of writing a file that the first command then refuses.
 * @param {string} name
 * @param {Record<string, {alias: string}>} orgs the orgs entered so far
 */
export function orgNameProblem(name, orgs = {}) {
  if (!ORG_NAME.test(name)) {
    if (name.length > 64 && ORG_NAME.test(name.slice(0, 64))) return `That name has ${name.length} characters. An org name has 64 at most.`;
    const near = nearName(name);
    return `"${name}" cannot be an org name. Use lowercase letters, digits, - or _, and start with a letter${near && !orgNameProblem(near, orgs) ? `. For example: ${near}` : '.'}`;
  }
  if (Object.hasOwn(orgs, name)) return `"${name}" is already added. Give every org its own name.`;
  const owner = Object.keys(orgs).find((n) => orgs[n].alias === name);
  if (owner) return `"${name}" is the alias of "${owner}". Give this org another name.`;
  return '';
}
/** Why a typed alias cannot be used for the org `name`, or '' when it can. One alias is one org. */
export function orgAliasProblem(alias, name, orgs = {}) {
  const owner = Object.keys(orgs).find((n) => orgs[n].alias === alias);
  if (owner) return `The alias "${alias}" is already given to "${owner}". Every org needs its own alias.`;
  if (alias !== name && Object.hasOwn(orgs, alias)) return `"${alias}" is the name of another org here. Give the alias the Salesforce CLI knows this org by (see: sf org list).`;
  return '';
}

/**
 * Ask the questions a first-time user needs, in the terminal. Every answer is checked when it is given, so what
 * the wizard returns passes the configuration check.
 * @param {{root?: string, prompt?: (question: string) => Promise<string>, say?: (line: string) => void}} io
 *   root: the folder the workspace is made in (shown, and looked at). prompt and say replace the terminal (tests).
 */
export async function wizard({ root = '', prompt = null, say = (line) => console.log(line) } = {}) {
  const rl = prompt ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
  const read = prompt || ((q) => rl.question(q));
  const ask = async (q, def = '') => String((await read(`${q}${def ? ` [${def}]` : ''}: `)) ?? '').trim() || def;
  const pick = async (q, options, def) => { for (;;) { const a = await ask(`${q} (${options.join(' / ')})`, def); if (options.includes(a)) return a; say(`  Please type one of: ${options.join(', ')}`); } };
  try {
    say('\nOrgtomo setup. Nothing is sent anywhere; this only writes configuration files.');
    if (root) {
      say(`The workspace is made in this folder: ${root}`);
      // Everything in the folder becomes part of the workspace. A folder that already holds other things is most often the wrong one.
      const others = exists(root) ? fs.readdirSync(root).filter((n) => !n.startsWith('.')) : [];
      const sample = `${others.slice(0, 3).join(', ')}${others.length > 3 ? ', ...' : ''}`;
      if (others.length && (await pick(`It already holds ${others.length} other file(s) or folder(s): ${sample}. Make the workspace here?`, ['no', 'yes'], 'no')) === 'no') {
        fail('Nothing was written. Make a folder for the workspace and name it: orgtomo setup <folder>', 'SETUP_STOPPED');
      }
    }
    say('');
    const company = await ask('Company or project name', 'My Company');
    const orgs = {};
    say('\nAdd your Salesforce orgs. Leave the name empty when you are done.');
    say('Roles: build = your dev sandbox (agents build here), test = UAT/QA (you deploy, agents retest), production = read-only.\n');
    for (;;) {
      const name = (await ask('Org name (short: lowercase letters, digits, - or _; e.g. dev)', '')).toLowerCase();
      if (!name) {
        if (!Object.keys(orgs).length) { say('  At least one org is needed.'); continue; }
        if (!Object.values(orgs).some((o) => o.role === 'build')) { say('  One org needs the role build: the sandbox the agents build in. Add it, or type the name of an org again to change it.'); continue; }
        break;
      }
      if (Object.hasOwn(orgs, name)) {
        // the way back from a wrong answer: the same name again replaces what was entered for it
        if ((await pick(`  "${name}" is already added (alias ${orgs[name].alias}, role ${orgs[name].role}). Enter it again?`, ['no', 'yes'], 'no')) === 'no') continue;
        delete orgs[name];
      }
      const badName = orgNameProblem(name, orgs);
      if (badName) { say(`  ${badName}`); continue; }
      let alias;
      for (;;) {
        alias = await ask('  sf CLI alias of this org (see: sf org list)', name);
        const badAlias = orgAliasProblem(alias, name, orgs);
        if (!badAlias) break;
        say(`  ${badAlias}`);
      }
      const role = await pick('  Role', ROLES, Object.values(orgs).some((o) => o.role === 'build') ? 'test' : 'build');
      const host = role === 'production' ? '' : await ask('  My Domain host for the browser, e.g. acme--dev.sandbox.my.salesforce.com (empty = no browser)', '');
      orgs[name] = { alias, role, host, ...(role === 'production' ? {} : { data_write: true }) };
    }
    const names = Object.keys(orgs);
    const build = names.find((n) => orgs[n].role === 'build');
    const base = names.find((n) => orgs[n].role === 'test') || build;
    const targets = [];
    for (const n of names.filter((x) => x !== build)) {
      const tool = await pick(`How do you deploy to "${n}"?`, DEPLOY_TOOLS, 'blue-canvas');
      targets.push({ org: n, tool, retest: orgs[n].role === 'test' });
    }
    say('\nTest data safety. Only these may ever appear in test records, scripts and browser input.');
    let emails;
    for (;;) {
      emails = (await ask('Allowed test e-mail addresses, comma separated (globs allowed, e.g. you+*@example.com)', 'tester+*@example.com')).split(',').map((x) => x.trim()).filter(Boolean);
      if (!emails.some(allowsEveryAddress)) break;
      say('  A pattern that allows every address defeats the data guard. Name the addresses made for testing.');
    }
    const phones = (await ask('Allowed test phone numbers, comma separated', '+15555550100')).split(',').map((x) => x.trim()).filter(Boolean);
    const meet = await pick('\nMeeting notes: bring decisions from meetings into tickets?', ['off', 'granola', 'zoom', 'google-meet', 'file'], 'off');
    const people = await pick('People profiles: tailor drafts to each reader?', ['off', 'on'], 'off');
    say('\nBusiness discovery (optional). Orgtomo can study one org end to end: it groups the objects into areas, describes what runs on them,');
    say('and writes down the questions only you can answer. It reads metadata and record totals, never record values.');
    // A new workspace does not contact production, so only a sandbox can be studied. "-" cannot be an org name.
    const studyable = names.filter((n) => orgs[n].role !== 'production');
    let study;
    for (;;) {
      study = (await ask(`Which org should it study? (${studyable.join(' / ')}; - = decide later)`, base)).toLowerCase();
      if (study === '-' || studyable.includes(study)) break;
      say(names.includes(study) ? `  "${study}" is production. A new workspace does not contact production, so it cannot be studied. Choose a sandbox.` : `  Please type one of: ${studyable.join(', ')}, or - to decide later.`);
    }
    say('\nObsidian (optional) is a free app for browsing the vault: a graph of what is connected to what, a map per object,');
    say('sortable tables, and click-through from a field to everything that uses it. Orgtomo works the same without it.');
    const obsidian = await pick('Install Obsidian now if a package manager can do it?', ['no', 'yes'], 'no');
    const d = (name) => loadDefaultRaw(name);
    return {
      orgs: { company, orgs },
      pipeline: { ...d('pipeline'), build_org: build, brain_base: base, drift_check: names.filter((n) => orgs[n].role === 'production'), targets, discover: { ...d('pipeline').discover, org: study === '-' ? '' : study } },
      safety: { ...d('safety'), allowed_emails: emails, allowed_phones: phones },
      features: { ...d('features'), meetings: { ...d('features').meetings, enabled: meet !== 'off', provider: meet === 'off' ? 'granola' : meet }, people_profiles: { enabled: people === 'on' } },
      extras: { obsidian: obsidian === 'yes' },
    };
  } finally { rl?.close(); }
}
const loadDefaultRaw = (name) => JSON.parse(JSON.stringify(loadDefault(name)));
