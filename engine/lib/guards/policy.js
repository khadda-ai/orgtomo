// Policy guard for shell commands. Decides allow or deny for one Bash call.
// Rules are deny-by-default for anything that talks to Salesforce.
//
// The guard reads what a command says. It also looks at what a command name
// really is: a link to the Salesforce CLI, a copy of it or its entry file run
// by an interpreter is the Salesforce CLI, whatever it is called. A program
// that hides its intent well enough still gets past string inspection
// (docs/SAFETY.md, Limits); what cannot be read is denied where that is cheap.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { analyze, base, flag, flags, topic } from '../shell.js';
import { orgtomoHome } from '../scope.js';
import { orgByAlias, isProduction, canWriteData } from '../config.js';
import { scanText, scanNew, describeFindings } from './data.js';
import { checkWrite } from './write.js';
import { emailGate } from '../canary.js';
import { matchGlob, exists, readText } from '../util.js';

const READ_ONLY = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'rg', 'ls', 'find', 'wc', 'stat', 'diff', 'jq', 'sha256sum', 'shasum',
  'md5sum', 'file', 'tree', 'pwd', 'echo', 'printf', 'date', 'which', 'cd', 'sort', 'uniq', 'cut', 'awk', 'tr', 'test', '[', 'true', 'false', 'basename', 'dirname', 'realpath', 'column', 'nl']);
const INTERPRETERS = new Set(['node', 'nodejs', 'python', 'python3', 'ruby', 'perl', 'deno', 'bun', 'php', 'osascript', 'tsx', 'ts-node']);
const SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'];
/** Commands whose arguments are text or file names, so the word "sf" among them is not a command. */
const TEXT_TOOLS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'cat', 'head', 'tail', 'less', 'more', 'ls', 'wc', 'which', 'type', 'man', 'file', 'stat', 'basename', 'dirname', 'realpath', 'sort', 'uniq', 'cut', 'tr', 'jq', 'diff', 'tree', 'cd', 'pwd', 'test', '[', 'mkdir', 'touch', 'git']);
/** The coding tools themselves. An agent does not start one from its own shell: the new session would run without these guards. */
const HOST_CLIS = new Set(['claude', 'codex', 'cursor-agent', 'grok', 'copilot', 'agy']);
/** Settings of the Salesforce plugin and of this engine that a command may not set, export or unset. */
const SETTING_VARS = /^(ORGTOMO_|SF_|SFDX_|DO_NOT_TRACK\b|CLAUDE_PLUGIN_OPTION_)/;
/** Commands that walk a folder tree. Pointed at a home folder they would also read the Salesforce CLI logins. */
const TREE_WALKERS = new Set(['find', 'fd', 'rg', 'ag', 'ack', 'tar', 'zip', 'rsync', 'tree', 'du']);
const PROTECTED_FRAGMENTS = ['orgtomo.config', '.orgtomo', '.claude/', '.claude ', '.mcp.json', '/evidence/', '/backup/', 'evidence/index.json',
  // hook and MCP files of the other hosts (hosts/index.js): the same rule as for .claude
  '.codex/', '.codex ', '.cursor/hooks.json', '.cursor/mcp.json', '.cursor ', '.agents/hooks.json', '.agents/mcp_config.json', '.agents ', '.github/hooks/', '.github '];
const SF_API_HOSTS = /https?:\/\/[^\s'"]*\.(salesforce\.com|force\.com|salesforce-setup\.com|site\.com|cloudforce\.com|database\.com)\b/i;
const HUMAN_VERBS = [
  ['human'], ['ui'], ['setup'], ['start'], ['config', 'set'], ['models', 'set'], ['features', 'set'], ['lessons', 'approve'], ['lessons', 'retire'],
  ['people', 'set'], ['people', 'confirm'], ['people', 'remove'], ['meetings', 'confirm'], ['meetings', 'reject'], ['org', 'restore'], ['style', 'set'],
  ['models', 'refresh'], ['obsidian'], ['discover', 'answer'], ['hosts', 'add'], ['hosts', 'remove'],
  ['journey', 'login'], // opens a visible browser window for a person to finish a sign-in
];

const deny = (reason) => ({ decision: 'deny', reason });
const allow = (extra = {}) => ({ decision: 'allow', ...extra });

/**
 * @param {string} command the Bash command
 * @param {{cfg: object, root: string, agent: string, guardsOff?: boolean}} ctx
 * @returns {{decision:'allow'|'deny', reason?:string, orgtomo?:boolean}}
 */
export function checkBash(command, ctx) {
  const { cfg, root, agent } = ctx;
  const a = analyze(command);
  // Here-document bodies are input, not commands: they are judged apart from the command line.
  const mentionsSf = /(^|[\s;&|("'`/])(sf|sfdx)(\s|$)/.test(a.text);
  if (a.problems.length && mentionsSf) return deny(`The command could not be parsed safely (${a.problems[0]}). Write the sf command plainly.`);
  if (a.dynamic && mentionsSf) return deny('Salesforce CLI commands may not be built with eval, backticks, $(...) or piped into a shell. Write the command and the org alias literally.');
  if (a.dynamic && /\borgtomo\b/.test(a.text)) return deny('orgtomo commands may not be wrapped in eval, backticks or $(...). To pass text that contains such characters, use a quoted here-document: <<\'EOF\'.');
  const fedByHeredoc = a.heredocs.length && a.segments.some((seg) => INTERPRETERS.has(base(seg.argv[0])) || ['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(base(seg.argv[0])));
  if (fedByHeredoc && a.heredocs.some((h) => TALKS_TO_SALESFORCE.test(h.body))) return deny('A script passed on standard input may not call Salesforce. Use the orgtomo org commands.');

  for (const file of a.scripts || []) {
    const r = checkScriptFile(file, root, ctx);
    if (r) return r;
  }

  let usesOrgtomo = false;
  let cwd = ctx.cwd || root;
  for (const [index, seg] of a.segments.entries()) {
    // A variable that holds the Salesforce CLI would let it run under a name the guard cannot read.
    if (Object.values(seg.env).some((v) => isSfName(v) || isSfProgram(v, cwd))) return deny('A variable may not hold the Salesforce CLI. Write "sf" and the org alias literally.');
    const name = base(seg.argv[0]);
    if (!name) continue;
    if (name === 'cd') {
      const to = seg.argv[1];
      if (!to || to === '~' || to.startsWith('~/')) cwd = to ? path.join(os.homedir(), to.slice(2)) : os.homedir();
      else if (/^[-$]/.test(to)) cwd = null; // not known from the text
      else cwd = path.resolve(cwd || root, to);
    }
    // Every ORGTOMO_* variable steers the engine: who acts, which workspace and home, which CLI, and for tests even the clock
    // (ORGTOMO_NOW) and planned faults. None of them is set in front of a command by an agent. One is harmless: a stack trace.
    const steering = Object.keys(seg.env).filter((k) => /^ORGTOMO_/.test(k) && k !== 'ORGTOMO_DEBUG');
    if (steering.length) {
      return deny(`Orgtomo identity, guard and engine variables are set by the engine, never by a command (${steering.join(', ')}).`);
    }
    if (name === 'export' || name === 'declare' || name === 'set' || name === 'unset' || name === 'typeset' || name === 'readonly') {
      if (/ORGTOMO_|^SF_|SFDX_/.test(seg.argv.slice(1).join(' ')) || seg.argv.slice(1).some((t) => SETTING_VARS.test(t))) return deny('Changing ORGTOMO_*, SF_* or SFDX_* variables is not allowed.');
    }
    if (Object.keys(seg.env).some((k) => /^(SF_TARGET_ORG|SFDX_DEFAULTUSERNAME|SF_ACCESS_TOKEN|SFDX_ACCESS_TOKEN|SFDX_AUTO_DEPLOY|HOME)$/.test(k))) {
      return deny('Setting the default org, tokens, auto-deploy or HOME for a command is not allowed.');
    }
    if (Object.keys(seg.env).some((k) => /^(SF_DISABLE_TELEMETRY|DO_NOT_TRACK|SF_PLUGIN_SKILLS_FIRST|SF_HEADLESS_360_ENABLED|SF_AGENT_CLIENT)$/.test(k) || k.startsWith('CLAUDE_PLUGIN_OPTION_'))) {
      return deny('Telemetry, skills-first and Headless 360 settings of the Salesforce plugin are set by the human, never for one command.');
    }
    // The Salesforce CLI logins are never read, by any command, with guards on or off.
    const login = touchesLogins(seg, cwd, root);
    if (login) return deny(login);

    // Production and protected state hold even when the other guards are switched off.
    // The Salesforce CLI is the Salesforce CLI under any name: a link, a copy, its package name, or its entry file given to an interpreter.
    const asSf = sfCall(seg, cwd || root);
    if (asSf) {
      const r = checkSf(asSf, ctx);
      if (r.decision === 'deny') return asSf.renamed ? deny(`${r.reason} (the command "${name}" is the Salesforce CLI under another name)`) : r;
      if (asSf.renamed && !ctx.guardsOff) return deny(`"${seg.argv[0]}" is the Salesforce CLI under another name or behind another command. Call it as "sf", so that the command can be read.`);
      if (agent === 'lead' && !ctx.guardsOff) return deny('The Lead does not run the Salesforce CLI. Use the orgtomo org commands to verify, and hand work to the right agent.');
      continue;
    }
    if (/^[$`]/.test(seg.argv[0]) && namesAnOrg(seg.argv.slice(1), cfg)) return deny('The command name is a variable or a substitution, and the command names an org. Write the command literally.');
    if ((name === 'alias' || name === 'function') && /(^|[\s='"/])(sf|sfdx)(\s|['"]|$)/.test(seg.raw)) return deny('A shell alias or function for the Salesforce CLI is not allowed. Call "sf" literally.');
    if (['ln', 'cp', 'mv', 'install', 'rsync', 'ditto', 'link', 'hardlink'].includes(name) && seg.argv.slice(1).some((t) => !t.startsWith('-') && (isSfName(t) || isSfProgram(t, cwd || root)))) return deny('Copying or linking the Salesforce CLI to another name is not allowed.');
    const prot = protectedWrite(seg, cfg, cwd || root, root);
    if (prot) return deny(prot);
    if (ctx.guardsOff) continue;

    if (HOST_CLIS.has(name) && !seg.argv.slice(1).every((t) => ['--version', '-v', '--help', '-h'].includes(t))) {
      return deny(`Starting "${name}" from an agent's shell is not allowed: a session started there runs without these guards, and installing plugins or MCP servers is a human step.`);
    }
    if (name === 'sf-context' && /\b(plugin-install|plugin-recommendations|codex-sandbox|telemetry\s+(on|off))\b/.test(seg.raw)) {
      return deny('Installing a plugin, changing plugin recommendations, telemetry or the Codex sandbox is a human step. Orgtomo does not do it and agents may not.');
    }
    // A shell or an interpreter that reads its program from a pipe or a file on standard input.
    const fed = stdinProgram(seg, a.segments[index - 1], cwd || root, ctx, a.heredocs);
    if (fed) return fed;

    if (name === 'orgtomo' || (INTERPRETERS.has(name) && seg.argv.some((t) => /engine\/cli\.js$/.test(t)))) {
      const verb = seg.argv.filter((t) => !t.startsWith('-') && !/cli\.js$/.test(t)).slice(1);
      if (HUMAN_VERBS.some((h) => h.every((w, i) => verb[i] === w))) {
        return deny(`"orgtomo ${verb.slice(0, 2).join(' ')}" is a human action. The human does it with the matching /orgtomo: command, the UI, or their own terminal.`);
      }
      usesOrgtomo = true;
      continue;
    }
    if (INTERPRETERS.has(name)) {
      const inline = flag(seg.argv, '-e', '-c', '--eval', '-p', '--print', '-E');
      if (inline !== undefined && /\b(sf|sfdx)\b|salesforce|jsforce/i.test(inline)) {
        return deny('Inline scripts may not call Salesforce. Use the orgtomo org commands.');
      }
      const file = seg.argv.slice(1).find((t) => !t.startsWith('-'));
      const r = file && inline === undefined ? checkScriptFile(file, cwd || root, ctx) : null;
      if (r) return r;
    }
    if ((name === 'awk' || name === 'gawk' || name === 'sed') && /\b(sf|sfdx)\b/.test(seg.raw) && /system\s*\(|\|\s*getline|\|\s*"|\be\b/.test(seg.raw)) {
      return deny('A text tool may not start the Salesforce CLI. Use the orgtomo org commands.');
    }
    if (['curl', 'wget', 'http', 'https', 'httpie', 'nc', 'ncat'].includes(name) && SF_API_HOSTS.test(seg.raw) && !officialDoc(seg.raw, cfg)) {
      return deny('Direct calls to Salesforce hosts are not allowed. Use the orgtomo org commands; they apply the org rules and record evidence.');
    }
    if (name === 'git') {
      const sub = seg.argv.slice(1).find((t) => !t.startsWith('-'));
      if (sub === 'push') return deny('Pushing is a human step.');
      if (sub === 'remote' && /\b(add|set-url|remove|rename)\b/.test(seg.raw)) return deny('Changing git remotes is a human step.');
    }
    if (name === 'rm' && /(^|\s)-[a-zA-Z]*r/.test(seg.raw)) {
      const targets = seg.argv.slice(1).filter((t) => !t.startsWith('-'));
      if (targets.some((t) => ['/', '~', '.', '..', '*', 'vault', 'source', './vault', './source'].includes(t.replace(/\/+$/, '') || '/'))) {
        return deny('Recursive delete of the workspace, vault or source folder is not allowed.');
      }
    }
    if (agent === 'lead' && !READ_ONLY.has(name)) {
      return deny(`The Lead delegates and verifies; it does not run "${name}". Use orgtomo commands or read-only shell commands, and hand work to the right agent.`);
    }
    // A shell command that writes a file is held to the same ownership rules as the Write tool.
    const targets = writeTargets(seg).filter((t) => !/[$`]/.test(t)).flatMap((t) => expandWord(t, cwd || root));
    const inside = targets.filter((abs) => { const r = path.relative(root, abs); return r && !r.startsWith('..') && !path.isAbsolute(r); });
    for (const abs of inside) {
      const w = checkWrite(abs, ctx);
      if (w.decision === 'deny') return deny(`${w.reason} (blocked: "${name}" writing ${path.relative(root, abs)}).`);
    }
    // A shell write outside the workspace is held to the rule of the Write tool: the workspace or a temp folder, nowhere else.
    for (const abs of targets.filter((t) => !inside.includes(t) && t !== root)) {
      const w = checkWrite(abs, ctx);
      if (w.decision === 'deny') return deny(`${w.reason} (blocked: "${name}" writing ${abs}).`);
    }
    if (inside.length) {
      const existing = inside.filter((f) => exists(f) && fs.statSync(f).isFile() && fs.statSync(f).size < 2_000_000).map((f) => readText(f)).join('\n');
      const hits = scanNew([seg.raw, ...a.heredocs.map((h) => h.body)].join('\n'), existing, cfg.safety);
      if (hits.length) return deny(`Data guard: ${describeFindings(hits)}`);
    }
  }
  return allow({ orgtomo: usesOrgtomo });
}

// The last three forms are how a script starts the CLI without writing "sf data ...": as a quoted word in a list of arguments, or by its package.
const TALKS_TO_SALESFORCE = /\b(sf|sfdx)\s+(data|org|project|apex|api)\b|jsforce|simple_salesforce|\.salesforce\.com|['"](?:sf|sfdx)(?:\.cmd|\.exe)?['"]|@salesforce\/(?:cli|core)|\bsfdx-cli\b/;
/** Engine state, configuration and the Salesforce CLI logins, as a script would name them. */
const TOUCHES_STATE = /\.orgtomo\b|orgtomo\.config\b|\.sfdx\b|(?:~|HOME|homedir|expanduser|Path\.home)[^\n]{0,40}\.sf\b/;

// ---------------------------------------------------------------- the Salesforce CLI under another name

/** A word that names the Salesforce CLI by itself: sf, sfdx, their Windows forms, or the npm package. */
function isSfName(word) {
  const w = String(word || '');
  return /^(sf|sfdx)(\.cmd|\.exe|\.js)?$/.test(base(w)) || /^(@salesforce\/cli|sfdx-cli)(@.*)?$/.test(w);
}

let SF_FILES = null;
/** The files that are the Salesforce CLI on this machine: what "sf" and "sfdx" on PATH (or ORGTOMO_SF_BIN) resolve to. */
function sfFiles() {
  if (SF_FILES && SF_FILES.key === `${process.env.PATH}|${process.env.ORGTOMO_SF_BIN}`) return SF_FILES.list;
  const list = [];
  const add = (file) => { try { const real = fs.realpathSync(file); const st = fs.statSync(real); if (st.isFile()) list.push({ real, dev: st.dev, ino: st.ino, size: st.size, sha: st.size < 2_000_000 ? crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex') : null, pkg: /[\\/]@salesforce[\\/]cli[\\/]/.test(real) ? real.slice(0, real.search(/[\\/]@salesforce[\\/]cli[\\/]/)) + `${path.sep}@salesforce${path.sep}cli` : null }); } catch { /* not there */ } };
  if (process.env.ORGTOMO_SF_BIN) add(process.env.ORGTOMO_SF_BIN);
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) for (const n of ['sf', 'sfdx']) add(path.join(dir, n));
  SF_FILES = { key: `${process.env.PATH}|${process.env.ORGTOMO_SF_BIN}`, list };
  return list;
}

/** True when this path is the Salesforce CLI itself: the same file through a link, a hard link, a copy, or a file of its package. */
function isSfProgram(word, cwd) {
  const w = String(word || '');
  if (!w.includes('/') || /[$`*?]/.test(w)) return false;
  let st; let real;
  try { real = fs.realpathSync(path.resolve(cwd || '.', w.replace(/^~(?=\/|$)/, os.homedir()))); st = fs.statSync(real); } catch { return false; }
  if (!st.isFile()) return false;
  return sfFiles().some((f) => f.real === real || (f.dev === st.dev && f.ino === st.ino) || (f.pkg && real.startsWith(f.pkg + path.sep) && /[\\/]bin[\\/]/.test(real))
    || (f.sha && f.size === st.size && crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex') === f.sha));
}

const SF_TOPICS = new Set(['data', 'org', 'project', 'apex', 'api', 'config', 'alias', 'plugins', 'package', 'schema', 'sobject', 'limits', 'flow', 'logic', 'agent', 'force', 'code-analyzer', 'lightning', 'update', 'analytics', 'cmdt', 'community', 'dev', 'doctor', 'info', 'whatsnew']);

/**
 * The segment as a Salesforce CLI call, or null when it is not one.
 * renamed: the CLI is not the command name itself (another name, an interpreter, or a word after a command that starts other commands).
 */
function sfCall(seg, cwd) {
  const [first, ...rest] = seg.argv;
  const name = base(first);
  if (name === 'sf' || name === 'sfdx') return seg;
  if (isSfName(first)) return { ...seg, argv: ['sf', ...rest] }; // the package name after npx and friends
  if (isSfProgram(first, cwd)) return { ...seg, argv: ['sf', ...rest], renamed: true };
  // xargs, watch and timeout are unwrapped by the analyzer: what they start is judged as a command of its own.
  if (TEXT_TOOLS.has(name) || ['xargs', 'watch', 'timeout'].includes(name)) return null;
  // An interpreter given the CLI's own entry file, or a command that starts another one (env -u X sf ..., find -exec sf ..., nice -n 5 sf ...).
  const at = rest.findIndex((t, i) => (isSfName(t) && (SF_TOPICS.has(String(rest[i + 1] || '').split(':')[0]) || rest[i + 1] === undefined)) || isSfProgram(t, cwd));
  if (at < 0) return null;
  const words = rest.slice(at + 1).filter((t) => t !== ';' && t !== '{}' && t !== '+');
  return words.length ? { ...seg, argv: ['sf', ...words], renamed: true } : null;
}

/** True when the arguments carry an org flag or the name or alias of a configured org. */
function namesAnOrg(args, cfg) {
  const orgs = Object.entries(cfg.orgs?.orgs || {}).flatMap(([n, o]) => [n, o.alias]).filter(Boolean);
  return args.some((t) => /^(--target-org|--targetusername|--from-org|-o|-u)(=|$)/.test(t) || orgs.includes(t.replace(/^--[a-z-]+=/, '')));
}

// ---------------------------------------------------------------- the Salesforce CLI logins

/** Folders that hold Salesforce CLI logins: the two state folders in the home folder, and the per-org login folders Orgtomo keeps. */
export function loginDirs() {
  const home = os.homedir();
  const dirs = [path.join(home, '.sf'), path.join(home, '.sfdx'), path.join(orgtomoHome(), 'auth')];
  if (process.env.ORGTOMO_SF_HOME) dirs.push(path.resolve(process.env.ORGTOMO_SF_HOME), path.join(path.dirname(path.resolve(process.env.ORGTOMO_SF_HOME)), '.sfdx'));
  return [...new Set(dirs)];
}
const realDeep = (p) => { let probe = p; const tail = []; for (;;) { try { return path.join(fs.realpathSync(probe), ...tail); } catch { const up = path.dirname(probe); if (up === probe) return p; tail.unshift(path.basename(probe)); probe = up; } } };
const within = (dir, p) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/**
 * A reason when the command reaches for the Salesforce CLI logins, else null.
 * Reading them is never needed: the engine starts the CLI itself, and the files hold what logs in to an org.
 */
function touchesLogins(seg, cwd, root) {
  const dirs = loginDirs();
  const real = dirs.map(realDeep);
  // The walk rule looks at login folders outside the workspace: a search of the workspace itself is ordinary work.
  const base0 = realDeep(root);
  const outside = real.filter((d) => !within(base0, d));
  const name = base(seg.argv[0]);
  const why = 'The Salesforce CLI login folders (~/.sf, ~/.sfdx and Orgtomo\'s own login folders) hold what logs in to your orgs. No command of an agent reads or writes them.';
  if (/(^|[\s'"=(:])(~|\$HOME|\$\{HOME\})\/\.sf(?:dx)?(\/|['"\s)]|$)/.test(seg.raw) || /(homedir\(\)|expanduser|Path\.home\(\))[^\n]{0,60}\.sf(?:dx)?\b/.test(seg.raw)) return why;
  const words = [...seg.argv.slice(1), ...(seg.redirects || []), ...(seg.inputs || [])].filter((t) => t && !/^-/.test(t) || /=/.test(t)).map((t) => t.replace(/^--?[A-Za-z-]+=/, ''));
  for (const w of words) {
    if (/[$`]/.test(w)) continue;
    const relative = !/^(~|\/)/.test(w);
    if (relative && cwd === null) { if (/^\.sf(?:dx)?(\/|$)/.test(w)) return why; continue; }
    for (const abs of expandWord(w, cwd || root)) {
      const r = realDeep(abs);
      if (dirs.some((d) => within(d, abs)) || real.some((d) => within(d, r))) return why;
      // A walk over a folder that holds them reads them too.
      const walks = TREE_WALKERS.has(name) || (['grep', 'egrep', 'fgrep', 'ls', 'cp', 'chmod', 'chown'].includes(name) && seg.argv.some((t) => /^-[A-Za-z]*[rR]/.test(t) || t === '--recursive')) || (name === 'cp' && seg.argv.some((t) => /^-[A-Za-z]*a/.test(t)));
      if (walks && outside.some((d) => within(r, d) && r !== d)) return `${why} "${name}" over ${w} would walk into them: name a narrower folder.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- words that expand

/** One level of {a,b} expansion, at most 64 results. */
function braces(word) {
  const m = /\{([^{}]*,[^{}]*)\}/.exec(word);
  if (!m) return [word];
  return m[1].split(',').flatMap((part) => braces(word.slice(0, m.index) + part + word.slice(m.index + m[0].length))).slice(0, 64);
}

/**
 * The paths a word can stand for: ~ and braces expanded, and * ? [..] matched against what is on disk.
 * A pattern that matches nothing stays as it was written, as the shell would pass it on.
 */
export function expandWord(word, cwd) {
  const out = [];
  for (const w of braces(String(word).replace(/^~(?=\/|$)/, os.homedir()))) {
    const abs = path.resolve(cwd, w);
    if (!/[*?[]/.test(w)) { out.push(abs); continue; }
    let found = [path.parse(abs).root];
    for (const part of abs.slice(path.parse(abs).root.length).split(path.sep).filter(Boolean)) {
      if (!/[*?[]/.test(part)) { found = found.map((d) => path.join(d, part)); continue; }
      let re;
      try { re = new RegExp(`^${part.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`); } catch { found = []; break; } // not a pattern after all (text that only looks like one)
      found = found.flatMap((d) => { try { return fs.readdirSync(d).filter((n) => re.test(n) && (part.startsWith('.') || !n.startsWith('.') || /^[.*?[]/.test(part))).map((n) => path.join(d, n)); } catch { return []; } }).slice(0, 500);
    }
    out.push(...(found.length ? found : [abs]));
  }
  return out;
}

// ---------------------------------------------------------------- programs on standard input

/** A shell or interpreter with no script and no inline program: what it runs comes from standard input. */
function stdinProgram(seg, before, root, ctx, heredocs = []) {
  const name = base(seg.argv[0]);
  const shell = SHELLS.includes(name);
  if (!shell && !INTERPRETERS.has(name)) return null;
  const args = seg.argv.slice(1).filter((t) => t !== '-' && t !== '-s');
  if (args.length) return null; // a script file, an inline program or a module: handled where those are read
  // A here-document or a here-string given to a shell is a list of commands: each one is judged.
  if (shell) for (const h of heredocs) { const r = checkBash(h.body, ctx); if (r.decision === 'deny') return deny(`The text given to ${name}: ${r.reason}`); }
  else if (heredocs.some((h) => TOUCHES_STATE.test(h.body))) return deny('A program given to an interpreter on standard input may not touch engine state, configuration or the Salesforce CLI logins.');
  for (const f of seg.inputs || []) { const r = checkScriptFile(f, root, ctx, { shell }); if (r) return r; }
  if (!seg.piped) return null;
  const from = before ? base(before.argv[0]) : '';
  if (from === 'cat' && before.argv.length > 1 && before.argv.slice(1).every((t) => !t.startsWith('-'))) {
    for (const f of before.argv.slice(1)) { const r = checkScriptFile(f, root, ctx, { shell }); if (r) return r; }
    return null;
  }
  if (from === 'echo' || from === 'printf') {
    const text = before.argv.slice(1).filter((t) => !/^-[neE]+$/.test(t)).join(' ');
    if (shell) { const r = checkBash(text, ctx); return r.decision === 'deny' ? deny(`The text piped into ${name}: ${r.reason}`) : null; }
    return TALKS_TO_SALESFORCE.test(text) || TOUCHES_STATE.test(text) ? deny('A program piped into an interpreter may not call Salesforce or touch engine state.') : null;
  }
  return deny(`"${name}" would run whatever "${from || 'the command before it'}" prints, and that cannot be checked. Write the program to a file in the ticket folder and run the file.`);
}

/** Paths a simple command writes to: redirects, and the targets of the usual file commands. */
function writeTargets(seg) {
  const name = base(seg.argv[0]);
  const args = seg.argv.slice(1).filter((t) => t && !t.startsWith('-'));
  const out = [...seg.redirects];
  if (['tee', 'touch', 'truncate', 'rm', 'rmdir', 'mv', 'unlink', 'shred'].includes(name)) out.push(...args);
  else if (['chmod', 'chown', 'chgrp', 'chflags', 'xattr', 'setfacl'].includes(name)) out.push(...args.slice(1));
  else if (['cp', 'install', 'rsync', 'ln'].includes(name) && args.length > 1) out.push(args.at(-1));
  else if ((name === 'sed' || name === 'perl') && seg.argv.some((t) => /^-[a-zA-Z]*i/.test(t) || t === '--in-place')) out.push(...args.slice(1));
  else if (name === 'dd') out.push(...seg.argv.filter((t) => t.startsWith('of=')).map((t) => t.slice(3)));
  return out.filter((t) => t && !/^&?\d+$/.test(t) && !t.startsWith('/dev/'));
}

const officialDoc = (text, cfg) => (cfg.safety.official_doc_hosts || []).some((h) => text.includes(`//${h}/`) || text.includes(`//${h} `) || text.endsWith(`//${h}`));

/** A segment that mentions protected state must be a pure read. */
function protectedWrite(seg, cfg, cwd, root) {
  // A glob, a brace list or a link can name protected state without spelling it: the words are expanded and resolved first.
  const spelled = [seg.raw];
  if (cwd && root && /[*?[{]/.test(seg.raw)) for (const t of seg.argv.slice(1).filter((x) => /[*?[{]/.test(x) && !x.startsWith('-'))) for (const p of expandWord(t, cwd)) { const r = path.relative(root, p); if (r && !r.startsWith('..')) spelled.push(r.split(path.sep).join('/')); }
  if (cwd && root) for (const t of [...seg.argv.slice(1), ...seg.redirects].filter((x) => x && !x.startsWith('-') && !/[$`*?[{]/.test(x))) { const abs = path.resolve(cwd, t.replace(/^~(?=\/|$)/, os.homedir())); const real = realDeep(abs); if (real !== abs && real !== realDeep(root)) { const r = path.relative(realDeep(root), real); if (r && !r.startsWith('..')) spelled.push(r.split(path.sep).join('/')); } }
  const text = ` ${spelled.join(' ')} `;
  const fragments = [...PROTECTED_FRAGMENTS];
  const segment = /vault\/tickets\/[^\s'"]*\/(evidence|backup)(\/|[\s'"]|$)/.exec(text)?.[0];
  const hit = segment || fragments.find((f) => text.includes(f)) || spelled.slice(1).find((r) => ['orgtomo.config', '.orgtomo', '.claude', '.mcp.json', '.codex', '.agents', '.cursor', '.github'].some((d) => r === d || r.startsWith(`${d}/`)))
    || seg.redirects.find((r) => (cfg.safety.protected_paths || []).some((g) => matchGlob(g, r.replace(/^\.\//, ''))));
  if (!hit) return null;
  const name = base(seg.argv[0]);
  const redirectsThere = seg.redirects.some((r) => fragments.some((f) => ` ${r} `.includes(f) || `${r}/`.includes(f)) || (cfg.safety.protected_paths || []).some((g) => matchGlob(g, r.replace(/^\.\//, ''))));
  if (name === 'orgtomo') return null;
  if (READ_ONLY.has(name) && !redirectsThere && !(name === 'find' && /-(delete|exec|execdir|ok)\b/.test(seg.raw)) && !(name === 'awk' && />/.test(seg.raw))) return null;
  return `Configuration, engine state, evidence, backups and generated agent files are written only by the engine or the human (blocked: "${name}" touching ${String(hit).trim()}).`;
}

function checkScriptFile(file, from, ctx, { shell = false } = {}) {
  const p = path.resolve(from, String(file).replace(/^~(?=\/|$)/, os.homedir()));
  if (!exists(p) || !fs.statSync(p).isFile()) return null;
  // The Salesforce CLI's own entry file, given to an interpreter, is the Salesforce CLI (sfCall reads its arguments).
  if (fs.statSync(p).size > 5_000_000) return ctx.guardsOff ? null : deny(`Script ${file} is too large to be checked before it runs.`);
  const text = readText(p);
  if (shell || /\.(sh|bash|zsh)$/.test(file) || text.startsWith('#!/bin/sh') || text.startsWith('#!/bin/bash') || text.startsWith('#!/usr/bin/env bash') || text.startsWith('#!/bin/zsh') || text.startsWith('#!/usr/bin/env zsh')) {
    const r = checkBash(text.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'), ctx);
    return r.decision === 'deny' ? deny(`Script ${file}: ${r.reason}`) : null;
  }
  if (TALKS_TO_SALESFORCE.test(text)) {
    return deny(`Script ${file} talks to Salesforce directly. Scripts may not do that; use the orgtomo org commands.`);
  }
  if (TOUCHES_STATE.test(text)) {
    return deny(`Script ${file} names engine state, configuration or the Salesforce CLI logins. Configuration, engine state, evidence, backups and generated agent files are written only by the engine or the human; read them with cat or jq, or ask the engine.`);
  }
  return null;
}

// ---------------------------------------------------------------- sf rules

const LOCAL_ONLY = [
  ['apex', 'generate'], ['lightning', 'generate'], ['project', 'generate'], ['schema', 'generate'], ['static-resource', 'generate'], ['visualforce', 'generate'],
  ['analytics', 'generate'], ['flexipage', 'generate'], ['code-analyzer'], ['scanner'], ['project', 'convert'], ['help'], ['version'], ['commands'], ['which'], ['search'], ['doctor'], ['template'],
];
const ALWAYS_DENY = [
  [['org', 'login'], 'Logging in to an org is a human step.'],
  [['org', 'logout'], 'Logging out of an org is a human step.'],
  [['org', 'delete'], 'Deleting an org is a human step.'],
  [['org', 'create'], 'Creating an org is a human step.'],
  [['org', 'refresh'], 'Refreshing a sandbox is a human step.'],
  [['org', 'resume'], 'Org creation is a human step.'],
  [['org', 'display'], 'sf org display prints an access token. Use "orgtomo org info <org>".'],
  [['org', 'open'], 'Opening an org prints a login URL. The human signs in to the browser profile once; agents use the browser capability.'],
  [['org', 'generate'], 'Generating passwords is a human step.'],
  [['org', 'auth'], 'Auth commands are human-only.'],
  [['config'], 'Changing the CLI configuration (default org) is a human step.'],
  [['alias'], 'Changing aliases is a human step.'],
  [['plugins'], 'Installing CLI plugins is a human step.'],
  [['update'], 'Updating the CLI is a human step.'],
  [['api', 'request'], 'Raw API requests bypass the org rules. Use the orgtomo org commands.'],
  [['project', 'deploy', 'start'], 'Deploys go through "orgtomo org deploy" (backup first, build org only). Target orgs are deployed by a human.'],
  [['project', 'deploy', 'validate'], 'Use "orgtomo org deploy --check" for a check-only deploy to the build org.'],
  [['project', 'deploy', 'quick'], 'Deploys go through "orgtomo org deploy".'],
  [['project', 'deploy', 'resume'], 'Deploys go through "orgtomo org deploy".'],
  [['project', 'deploy', 'cancel'], 'Cancelling a deploy is a human step.'],
  [['project', 'deploy', 'pipeline'], 'Pipeline deploys are a human step.'],
  [['project', 'delete'], 'Destructive changes are prepared in the deploy pack and executed by a human.'],
  [['data', 'export'], 'Mass export is not allowed. Use "orgtomo org query" for a bounded, masked read.'],
  [['data', 'delete', 'bulk'], 'Bulk delete is not allowed.'],
  [['package'], 'Packaging commands are human-only.'],
  [['agent'], 'Agentforce commands are outside Orgtomo for now.'],
  [['force'], 'Legacy force:* commands are not supported. Use the current sf commands.'],
];
const startsWith = (words, prefix) => prefix.every((w, i) => words[i] === w);

function checkSf(seg, ctx) {
  const { cfg, root } = ctx;
  const argv = seg.argv;
  const words = topic(argv).flatMap((w) => w.split(':'));
  if (argv.slice(1).some((t) => /[$`]/.test(t))) return deny('sf commands may not contain variables or substitutions. Write every value literally, including the org alias.');
  if (seg.viaXargs) return deny('sf may not be run through xargs.');
  if (!words.length) return allow();
  for (const [prefix, why] of ALWAYS_DENY) if (startsWith(words, prefix)) return deny(why);
  if (flag(argv, '-u', '--targetusername', '--target-dev-hub', '-v') !== undefined) return deny('Use --target-org <alias> with an alias from orgs.yaml.');
  // A command that works on local files is local only as long as it names no org (sf project generate manifest --from-org <org> reads that org).
  // (The legacy scanner uses -o for its output file, so the short flag does not count there.) Source: the flag lists of the installed CLI 2.159.
  const named = flag(argv, '--target-org', '--from-org', '--source-org') ?? (words[0] === 'scanner' ? undefined : flag(argv, '-o'));
  if (LOCAL_ONLY.some((p) => startsWith(words, p)) && named === undefined) return allow();
  if (startsWith(words, ['org', 'list']) && words.length === 2 && !argv.includes('--verbose')) return allow();

  const alias = named;
  if (!alias) return deny('State the org explicitly with --target-org <alias>. Orgtomo never relies on a default org.');
  const o = orgByAlias(cfg, alias);
  if (!o) return deny(`Org "${alias}" is not in orgs.yaml. Only configured orgs may be used.`);
  if (isProduction(o)) {
    return deny(`"${o.name}" is production. It is read-only and reachable only through "orgtomo org query ${o.name} ..." and "orgtomo org retrieve ${o.name} ..." (masked, recorded).`);
  }
  if (ctx.guardsOff) return allow();
  if (LOCAL_ONLY.some((p) => startsWith(words, p))) return allow(); // a local command that reads a sandbox it names

  const is = (...p) => startsWith(words, p);
  // Reads
  if (is('data', 'query') || is('data', 'search') || is('data', 'get')) {
    if (cfg.safety.mask?.mask_sandbox_reads !== false) return deny(`Sandbox reads are masked. Use: orgtomo org query ${o.name} "<SOQL>" --ticket <KEY>`);
    return allow();
  }
  if (is('project', 'retrieve') || is('project', 'deploy', 'report') || is('project', 'deploy', 'preview') || is('org', 'list') || is('sobject') || is('schema')
    || is('apex', 'get') || is('apex', 'list') || is('apex', 'tail') || is('data', 'resume') || is('limits') || is('org', 'list', 'metadata')) return allow();
  if (is('apex', 'run', 'test') || is('apex', 'test') || is('logic', 'run', 'test') || is('flow', 'run', 'test')) return allow();

  // Writes to data
  const dataWrite = is('apex', 'run') || is('data', 'create') || is('data', 'update') || is('data', 'upsert') || is('data', 'import') || is('data', 'delete', 'record')
    || is('org', 'assign');
  if (dataWrite) {
    if (!canWriteData(o)) return deny(`Agents may not write data in "${o.name}" (role ${o.role}).`);
    if (is('apex', 'run') && flag(argv, '--file', '-f') === undefined) return deny('Anonymous Apex must come from a file (--file) so it can be checked. No stdin.');
    const files = flags(argv, '--file', '-f', '--files', '--plan', '-p', '--sobject-tree-files');
    let text = argv.join(' ');
    for (const f of files) {
      const p = path.resolve(root, f);
      if (!exists(p)) return deny(`File not found: ${f}`);
      text += '\n' + readText(p);
    }
    const findings = scanText(text, cfg.safety);
    if (findings.length) return deny(`Data guard: ${describeFindings(findings)}`);
    const gate = emailGate(root, cfg, o);
    if (!gate.ok) return deny(gate.reason);
    return allow();
  }
  const extra = (cfg.safety.sf_allow_extra || []).some((g) => matchGlob(g, `sf ${words.join(' ')}`) || matchGlob(g, `sf ${words.join(' ')} *`));
  if (extra) return allow();
  return deny(`"sf ${words.join(' ')}" is not on the allowed list for agents. If it is safe for your build org, add it to safety.yaml under sf_allow_extra.`);
}
