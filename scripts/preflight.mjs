#!/usr/bin/env node
// Publication preflight: the checks to run before a branch of this repository
// is pushed for review. It changes nothing and fails closed: every finding is
// printed and the exit code is 1.
//
//   npm run preflight                         compare with origin/develop
//   node scripts/preflight.mjs --base <ref>   compare with another base
//   node scripts/preflight.mjs --json         the result as JSON
//
// What it looks at:
//   - the branch: not a protected one, not behind its base, nothing uncommitted
//   - every tracked file and every commit message since the base: no path of
//     a person's machine, no secret, and none of the words a maintainer lists
//     in ORGTOMO_FORBIDDEN_STRINGS (comma separated; names of clients, of
//     people, of private systems)
//   - what npm would pack: only the folders the package names, and nothing
//     that is state, a recording or a credential
//
// It does not run the tests. Run "npm run check" and "npm test" as well.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROTECTED = ['main', 'master', 'develop'];

/** What never belongs in a public repository, whatever the project. */
export const SECRET_PATTERNS = [
  [/\/Users\/[A-Za-z]/, 'a path of a person\'s machine (macOS)'],
  [/\/home\/[a-z][a-z0-9_-]*\//, 'a path of a person\'s machine (Linux)'],
  [/C:\\Users\\/, 'a path of a person\'s machine (Windows)'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b00D[A-Za-z0-9]{12,15}![A-Za-z0-9_.]{20,}/, 'a Salesforce session id'],
  [/\bforce:\/\/[^\s"']+@[^\s"']+/, 'a Salesforce login URL with a refresh token'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, 'a GitHub token'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, 'an API key'],
  [/\bxox[abpr]-[A-Za-z0-9-]{20,}/, 'a chat token'],
];
/** Files that hold these patterns on purpose (the scanners themselves). */
const SELF = ['scripts/preflight.mjs', 'scripts/check.mjs'];
/** Third-party files are kept exactly as they were published (a licence names its author). */
const THIRD_PARTY = /^engine\/vendor\//;
/**
 * A test of a filter needs something to filter. Under tests/ a secret-shaped value is accepted when the value itself
 * says that it is made up. Anywhere else, and for any value that does not say so, it is reported.
 */
const MADE_UP = /NotAReal|ForTestsOnly|OnlyForThisTest|MadeUpForATest/i;
const saysMadeUp = (text, re) => { const hits = text.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)) || []; return hits.length > 0 && hits.every((h) => MADE_UP.test(h)); };

export const extraPatterns = (list = process.env.ORGTOMO_FORBIDDEN_STRINGS || '') => String(list).split(',').map((s) => s.trim()).filter(Boolean)
  .map((s) => [new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), `the word "${s}" (listed in ORGTOMO_FORBIDDEN_STRINGS)`]);

/** Findings in one text. @returns {string[]} what was found, without the matching text itself */
export function scanText(text, patterns = SECRET_PATTERNS) {
  return patterns.filter(([re]) => re.test(text)).map(([, what]) => what);
}

const git = (root, args) => { const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024 }); return r.status === 0 ? r.stdout.replace(/\n$/, '') : null; };

/** Every tracked file with what was found in it. */
export function scanTree(root, { patterns = [...SECRET_PATTERNS, ...extraPatterns()] } = {}) {
  const listed = git(root, ['ls-files', '-z']);
  if (listed === null) return [`${root} is not a git repository, so its tracked files cannot be listed`];
  const out = [];
  for (const f of listed.split('\0').filter(Boolean)) {
    if (/\.(png|jpe?g|gif|ico|woff2?)$/i.test(f) || SELF.includes(f) || THIRD_PARTY.test(f)) continue;
    const abs = path.join(root, f);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
    const text = fs.readFileSync(abs, 'utf8');
    for (const [re, what] of patterns) if (re.test(text) && !(f.startsWith('tests/') && saysMadeUp(text, re))) out.push(`${f}: holds ${what}`);
    for (const what of scanText(f, patterns)) out.push(`${f}: its name holds ${what}`);
  }
  return out;
}

/** The commit messages between the base and HEAD, checked the same way. */
export function scanCommits(root, base, { patterns = [...SECRET_PATTERNS, ...extraPatterns()] } = {}) {
  const log = git(root, ['log', '--format=%h%x09%an <%ae>%x09%B%x00', `${base}..HEAD`]);
  if (log === null) return [`the commits since ${base} cannot be listed (is "${base}" known here? run: git fetch)`];
  const out = [];
  for (const entry of log.split('\0').map((x) => x.trim()).filter(Boolean)) {
    const [hash, ...rest] = entry.split('\t');
    for (const what of scanText(rest.join('\t'), patterns)) out.push(`commit ${hash}: its message or author holds ${what}`);
  }
  return out;
}

/** Where the checkout stands. */
export function branchState(root, base) {
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const counts = git(root, ['rev-list', '--left-right', '--count', `${base}...HEAD`]);
  const [behind, ahead] = counts === null ? [null, null] : counts.split(/\s+/).map(Number);
  const status = git(root, ['status', '--porcelain']) || '';
  return { branch, base, ahead, behind, uncommitted: status.split('\n').filter(Boolean).map((l) => l.slice(3)) };
}

/** @returns {string[]} why this state must not be pushed for review */
export function branchProblems(s, { protectedBranches = PROTECTED } = {}) {
  const out = [];
  if (!s.branch || s.branch === 'HEAD') out.push('no branch is checked out (detached HEAD)');
  else if (protectedBranches.includes(s.branch)) out.push(`"${s.branch}" is a protected branch: work goes to a branch of its own and reaches ${s.branch} through a pull request`);
  if (s.ahead === null) out.push(`the base "${s.base}" is not known here, so it cannot be said what this branch adds`);
  else {
    if (s.ahead === 0) out.push(`this branch adds no commit to ${s.base}`);
    if (s.behind > 0) out.push(`this branch is ${s.behind} commit(s) behind ${s.base}: bring it up to date first`);
  }
  if (s.uncommitted.length) out.push(`${s.uncommitted.length} file(s) are changed or new and not committed: ${s.uncommitted.slice(0, 8).join(', ')}${s.uncommitted.length > 8 ? ', ...' : ''}`);
  return out;
}

const NOT_IN_A_PACKAGE = [/(^|\/)\.orgtomo(\/|$)/, /(^|\/)node_modules\//, /\.(db|db-wal|db-shm|sqlite)$/, /(^|\/)\.env(\.|$)/, /\.(har|zip|webm|mp4)$/, /(^|\/)\.playwright-mcp\//, /(^|\/)tests?\//, /(^|\/)\.(sf|sfdx)\//, /(^|\/)(key\.json|credentials\.json)$/];
/** What npm would pack, checked against the folders the package names. */
export function packProblems(root, files = null) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  let list = files;
  if (!list) {
    const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024 });
    try { list = JSON.parse(r.stdout)[0].files.map((f) => f.path); } catch { return ['"npm pack --dry-run --json" gave no list of files']; }
  }
  const allowed = new Set([...(pkg.files || []), 'package.json', 'README.md', 'LICENSE', 'NOTICE', 'CHANGELOG.md']);
  const out = [];
  for (const f of list) {
    if (!allowed.has(f.split('/')[0])) out.push(`${f}: would be packed, and the package does not name its folder`);
    if (NOT_IN_A_PACKAGE.some((re) => re.test(f))) out.push(`${f}: is state, a test, a recording or a credential, and would be packed`);
  }
  return out;
}

/** Run every check. @returns {{ok: boolean, state: object, problems: string[]}} */
export function preflight(root, { base = 'origin/develop', pack = true } = {}) {
  const state = branchState(root, base);
  const problems = [...branchProblems(state), ...scanTree(root), ...(state.ahead === null ? [] : scanCommits(root, base)), ...(pack ? packProblems(root) : [])];
  return { ok: problems.length === 0, state, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--base');
  const root = path.resolve(HERE, '..');
  const result = preflight(root, { base: at >= 0 ? args[at + 1] : 'origin/develop', pack: !args.includes('--no-pack') });
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else if (result.ok) console.log(`ok: ${result.state.branch} is ${result.state.ahead} commit(s) ahead of ${result.state.base}, nothing uncommitted, no private text, package contents as named`);
  else console.error(`${result.problems.length} problem(s). Nothing should be pushed until they are gone:\n- ${result.problems.join('\n- ')}`);
  process.exit(result.ok ? 0 : 1);
}
