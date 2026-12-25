// Policy guard for shell commands. Decides allow or deny for one Bash call.
// Rules are deny-by-default for anything that talks to Salesforce.
//
// The guard reads what a command says (shell.js splits it into simple
// commands). It also looks at what a word really is: a link to the Salesforce
// CLI, a copy of it or its entry file run by an interpreter is the Salesforce
// CLI, whatever it is called; a path is judged by the place it leads to. What
// it cannot read (a command that does not parse, a shell given text that only
// exists at run time, a folder it cannot know) is denied. A program that hides
// its intent well enough still gets past string inspection (docs/SAFETY.md,
// Limits).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { analyze, base, flag, flags, topic } from '../shell.js';
import { PLUGIN_ROOT } from '../paths.js';
import { orgtomoHome } from '../scope.js';
import { orgByAlias, isProduction, canWriteData } from '../config.js';
import { scanText, scanNew, describeFindings } from './data.js';
import { checkWrite } from './write.js';
import { productionHosts } from './mcp.js';
import { emailGate } from '../canary.js';
import { matchGlob, exists, readText } from '../util.js';

const READ_ONLY = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'rg', 'ls', 'find', 'wc', 'stat', 'diff', 'jq', 'sha256sum', 'shasum',
  'md5sum', 'file', 'tree', 'pwd', 'echo', 'printf', 'date', 'which', 'cd', 'sort', 'uniq', 'cut', 'awk', 'tr', 'test', '[', 'true', 'false', 'basename', 'dirname', 'realpath', 'column', 'nl',
  'du', 'xxd', 'od', 'hexdump', 'md5', 'pushd', 'popd']);
const INTERPRETERS = new Set(['node', 'nodejs', 'python', 'python3', 'ruby', 'perl', 'deno', 'bun', 'php', 'osascript', 'tsx', 'ts-node',
  // other programs that run the text they are given
  'tclsh', 'wish', 'expect', 'lua', 'luajit', 'Rscript', 'R', 'julia', 'groovy', 'swift', 'scala', 'jshell', 'm4', 'gnuplot', 'octave', 'guile', 'racket', 'elixir', 'runghc', 'pwsh', 'powershell', 'dc']);
/** Editors. Told to run commands (-c '!...', +cmd, --eval) or fed a script, an editor is a shell nobody can read. */
const EDITORS = new Set(['vim', 'vi', 'nvim', 'gvim', 'ex', 'view', 'ed', 'emacs', 'emacsclient', 'nano', 'pico']);
/** Flags whose next word is a text for people (a message, a title), not a command line. */
const TEXT_FLAGS = new Set(['-m', '--message', '--body', '--title', '--notes', '--note', '--reason', '--description', '--subject', '--summary', '--comment', '--label', '--name']);
const SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'];
/** Commands whose arguments are text or file names, so the word "sf" among them is not a command. */
const TEXT_TOOLS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'cat', 'head', 'tail', 'less', 'more', 'ls', 'wc', 'which', 'type', 'man', 'file', 'stat', 'basename', 'dirname', 'realpath', 'sort', 'uniq', 'cut', 'tr', 'jq', 'diff', 'tree', 'cd', 'pwd', 'test', '[', 'mkdir', 'touch', 'git']);
/** Commands that only store or show the text they are given. */
const TEXT_SINKS = new Set([...TEXT_TOOLS, 'tee']);
/** Words the shell itself knows. */
const SHELL_WORDS = new Set([':', '.', 'source', 'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'cd', 'command', 'compgen', 'complete', 'continue', 'declare', 'dirs', 'disown', 'echo', 'enable', 'eval', 'exec', 'exit', 'export', 'false', 'fc', 'fg', 'getopts', 'hash', 'help', 'history', 'jobs', 'kill', 'let', 'local', 'logout', 'mapfile', 'popd', 'printf', 'pushd', 'pwd', 'read', 'readarray', 'readonly', 'return', 'set', 'shift', 'shopt', 'suspend', 'test', '[', '[[', ']]', 'times', 'trap', 'true', 'type', 'typeset', 'ulimit', 'umask', 'unalias', 'unset', 'wait', 'for', 'while', 'until', 'if', 'case', 'select', 'function', 'time', 'coproc', 'do', 'done', 'then', 'else', 'elif', 'fi', 'esac', 'in']);
const ON_PATH = new Map();
/** True when the first word of a command is something a shell can run: a shell word, a file, or a program on PATH. */
function knownCommand(word, cwd) {
  const w = String(word || '');
  if (!w || SHELL_WORDS.has(w)) return true;
  if (w.includes('/')) { try { return fs.statSync(path.resolve(cwd, w.replace(/^~(?=\/|$)/, os.homedir()))).isFile(); } catch { return false; } }
  const key = `${process.env.PATH}|${w}`;
  if (!ON_PATH.has(key)) ON_PATH.set(key, String(process.env.PATH || '').split(path.delimiter).filter(Boolean).some((d) => { try { return fs.statSync(path.join(d, w)).isFile(); } catch { return false; } }));
  return ON_PATH.get(key);
}
/** Commands that start the command they are given as words. Every word of theirs can be the real command. */
const LAUNCHERS = new Set(['caffeinate', 'script', 'flock', 'arch', 'setsid', 'ionice', 'chrt', 'taskset', 'unbuffer', 'npm', 'bun', 'busybox', 'xargs', 'timeout', 'watch', 'ssh', 'parallel', 'su', 'expect', 'strace', 'ltrace', 'open',
  'screen', 'tmux', 'zellij', 'nix-shell', 'nix', 'runuser', 'systemd-run', 'entr', 'watchexec', 'chroot', 'docker', 'podman', 'kubectl', 'poetry', 'pipenv', 'uv', 'conda', 'bundle', 'direnv', 'gdb', 'lldb', 'firejail', 'sandbox-exec', 'pkexec', 'fakeroot', 'rlwrap', 'xvfb-run', 'dbus-run-session', 'valgrind', 'dtruss', 'trap']);
/** The coding tools themselves. An agent does not start one from its own shell: the new session would run without these guards. */
const HOST_CLIS = new Set(['claude', 'codex', 'cursor-agent', 'grok', 'copilot', 'agy', 'gemini', 'aider', 'opencode']);
const isHostCli = (w) => HOST_CLIS.has(base(String(w || ''))) || /^(@anthropic-ai\/claude-code|@openai\/codex|@github\/copilot)(@.*)?$/.test(String(w || ''));
/** Settings of the Salesforce plugin and of this engine that a command may not set, export or unset. */
const SETTING_VARS = /^(ORGTOMO_|SF_|SFDX_|DO_NOT_TRACK\b|CLAUDE_PLUGIN_OPTION_)/;
/** Variables that make a program run something else than the command says. */
const RUNS_A_PROGRAM = /^(BASH_ENV|ENV|NODE_OPTIONS|PAGER|GIT_PAGER|MANPAGER|GIT_EXTERNAL_DIFF|GIT_SSH_COMMAND|GIT_SSH|GIT_EDITOR|GIT_CONFIG_GLOBAL|GIT_CONFIG_COUNT|LESSOPEN|LESSCLOSE|PROMPT_COMMAND|CDPATH|PYTHONSTARTUP|PERL5OPT|RUBYOPT|LD_PRELOAD|DYLD_INSERT_LIBRARIES)$/;
/** Commands that only look at a path; given a home folder they do not walk into it. */
const LOOKS_ONLY = new Set(['cd', 'pushd', 'echo', 'printf', 'test', '[', 'stat', 'pwd', 'file', 'basename', 'dirname', 'realpath', 'mkdir', 'which', 'true']);
const PROTECTED_FRAGMENTS = ['orgtomo.config', '.orgtomo', '.claude/', '.claude ', '.mcp.json', '/evidence/', '/backup/', 'evidence/index.json',
  // hook and MCP files of the other hosts (hosts/index.js): the same rule as for .claude
  '.codex/', '.codex ', '.cursor/hooks.json', '.cursor/mcp.json', '.cursor ', '.agents/hooks.json', '.agents/mcp_config.json', '.agents ', '.github/hooks/', '.github '];
const SF_API_HOSTS = /https?:\/\/[^\s'"]*\.(salesforce\.com|force\.com|salesforce-setup\.com|site\.com|cloudforce\.com|database\.com)\b/i;
const HUMAN_VERBS = [
  ['human'], ['ui'], ['setup'], ['start'], ['config', 'set'], ['models', 'set'], ['features', 'set'], ['lessons', 'approve'], ['lessons', 'retire'],
  ['people', 'set'], ['people', 'confirm'], ['people', 'remove'], ['meetings', 'confirm'], ['meetings', 'reject'], ['org', 'restore'], ['style', 'set'],
  ['models', 'refresh'], ['obsidian'], ['discover', 'answer'], ['hosts', 'add'], ['hosts', 'remove'],
  ['journey', 'login'], // opens a visible browser window for a person to finish a sign-in
  // human-only in the command line itself, and the two entry points only a host starts
  ['org', 'login'], ['migrate', 'apply'], ['migrate', 'rollback'], ['project', 'adopt'], ['project', 'forget'], ['mcp'], ['hook'],
];
const GIT_READS = new Set(['diff', 'log', 'status', 'show', 'blame', 'ls-files', 'grep', 'rev-parse', 'describe', 'shortlog', 'cat-file', 'ls-tree', 'add', 'commit']);
/** git commands that rewrite files of the work tree. */
const GIT_REWRITES = new Set(['clean', 'checkout', 'restore', 'switch', 'reset', 'stash', 'apply', 'am', 'pull', 'merge', 'rebase', 'cherry-pick', 'revert', 'init', 'worktree']);

const deny = (reason) => ({ decision: 'deny', reason });
const allow = (extra = {}) => ({ decision: 'allow', ...extra });
/** On a disk that does not tell letter case apart, .ORGTOMO is .orgtomo. */
// Letter case never tells a protected path from another one. On many disks "Evidence" and "evidence" are the same folder, and
// the guard cannot know on which disk every path of a command lies. Nothing an agent needs differs from a protected name only
// by its letter case, so the rule is the same on every disk: the decision does not depend on the machine it runs on.
const FOLDS = true;
const fold = (s) => (FOLDS ? String(s).toLowerCase() : String(s));
const LOGINS_CLOSED = 'The Salesforce CLI login folders (~/.sf, ~/.sfdx and Orgtomo\'s own login folders) hold what logs in to your orgs. No command of an agent reads or writes them.';
const SF_WORD = /(^|[^\w.-])(sf|sfdx)(?![\w.-])/;
/** A variable that makes a program run something else. NODE_OPTIONS only when it loads or runs code (a memory limit does not). */
const runsProgram = (k, v = '') => RUNS_A_PROGRAM.test(k) && !(k === 'NODE_OPTIONS' && v && !/(^|\s)(-r|--require|--import|--loader|--experimental-loader|-e|--eval|--inspect[\w-]*)(\s|=|$)/.test(v));
const ENGINE_ONLY = 'The engine\'s own program files are run only as "orgtomo ...". An agent\'s shell does not run, load, copy or change them.';
const PRODUCTION_NET = 'This command names the Salesforce CLI and the production org. Production is never reached through another command, an inline program or text given to a program. It is reachable only through the engine\'s read service, when a human opened it.';
const RUNS_LATER = 'A command that is handed to something that runs it later, or inside an editor, runs outside these guards and cannot be read here. That is a human step.';
const OTHER_WORKSPACE = 'One session works in one workspace, and the projects on this machine are kept apart.';
const NO_CWD = 'The folder this command runs in cannot be known from its text (a "cd" to a variable, to "-" or to a pattern). Use a literal path.';

/** A word with the variables the guard knows filled in. A variable it does not know stands for nothing. */
function subst(word, vars) {
  return String(word).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-=?+])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, op, w, b) => {
    // As the shell does it: ${V:-w} and ${V:=w} give w when V is empty, ${V:+w} gives w when V is NOT empty.
    const v = vars[a || b];
    if (!op) return v ?? '';
    const has = op.length === 2 ? v !== undefined && v !== '' : v !== undefined;
    if (op.endsWith('+')) return has ? w : '';
    if (op.endsWith('?')) return v ?? '';
    return has ? v : w;
  })
    .replace(/^~([A-Za-z0-9._-]+)(?=\/|$)/, (m, u) => (u === vars.USER ? vars.HOME : m));
}

/** True when a word has a part the guard cannot fill in: a substitution, or a variable it does not know. */
function unreadable(word, vars) {
  const w = String(word ?? '');
  if (/`|\$\(|[<>]\(|\$[0-9@*#?!$-]/.test(w)) return true;
  // ${...} is read only in its plain forms; a cut, a replace, a length or a name built from another name is not.
  for (const m of w.matchAll(/\$\{([^}]*)\}?/g)) if (!/^[A-Za-z_][A-Za-z0-9_]*((:?[-=?+])[^$`]*)?$/.test(m[1])) return true;
  for (const m of w.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) if (!Object.hasOwn(vars, m[1])) return true;
  return false;
}
/** A word that ends under ".sf" or ".sfdx" of a folder the guard cannot know. */
const unknownLogin = (word, vars) => { const at = String(word).search(/\/+\.sf(?:dx)?(\/|$)/i); return at > 0 && unreadable(String(word).slice(0, at), vars); };
/** True when text names a production org of this workspace (its name, its alias, or its host). */
function namesProduction(text, cfg) {
  const esc = (w) => String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = Object.entries(cfg.orgs?.orgs || {}).filter(([, o]) => isProduction(o)).flatMap(([n, o]) => [n, o.alias]).filter(Boolean);
  return names.some((w) => new RegExp(`(^|[^\\w.-])(-[ou])?${esc(w)}(?![\\w-])`).test(text)) || productionHosts(cfg).some((stem) => new RegExp(`//${esc(stem)}\\.`, 'i').test(text));
}

/**
 * @param {string} command the Bash command
 * @param {{cfg: object, root: string, agent: string, guardsOff?: boolean, live?: (org: string, verb: string) => string|null}} ctx
 *   live: asks the org, now, whether it may be used for this kind of work; returns the reason when it may not. Given by the hook.
 * @returns {{decision:'allow'|'deny', reason?:string, orgtomo?:boolean}}
 */
export function checkBash(command, ctx) {
  const { cfg, root, agent } = ctx;
  if (typeof command !== 'string') return deny('The command is not text, so it cannot be checked.');
  const a = analyze(command);
  // Here-document bodies are input, not commands: they are judged apart from the command line.
  const mentionsSf = /(^|[\s;&|("'`/])(sf|sfdx)([\s)"'`;|&]|$)/.test(a.text);
  if (a.problems.length) return deny(`The command could not be parsed safely (${a.problems[0]}). Write ${mentionsSf ? 'the sf command' : 'it'} plainly.`);
  if (a.opaque) return deny('A shell is given text that only exists when the command runs (a substitution, a variable or decoded text). That cannot be checked. Write the commands out.');
  if (a.dynamic && !ctx.guardsOff && /(^|[;&|(\n])\s*"?(\$\(|`)/.test(a.text)) return deny('The command name is a substitution, so the command cannot be read. Write the command literally.');
  if (a.dynamic && mentionsSf) return deny('Salesforce CLI commands may not be built with eval, backticks, $(...) or piped into a shell. Write the command and the org alias literally.');
  if (/(\)|`)["']?\/+\.sf(?:dx)?(\/|["'\s)]|$)/i.test(a.text)) return deny(LOGINS_CLOSED);
  // The engine is never run from inside a substitution, and never next to one: the word "orgtomo" as a command, anywhere in such a line.
  if (a.dynamic && (/(^|[\s;&|("'`/])orgtomo(?![\w./-])/.test(a.text) || a.segments.some((s) => isEngine(s.argv[0]) || s.argv.some((t, i) => i > 0 && isEngine(t) && s.wrapped)))) return deny('orgtomo commands may not be wrapped in eval, backticks or $(...). To pass text that contains such characters, use a quoted here-document: <<\'EOF\'.');
  const fedByHeredoc = a.heredocs.length && a.segments.some((seg) => INTERPRETERS.has(base(seg.argv[0])) || SHELLS.includes(base(seg.argv[0])));
  if (fedByHeredoc && a.heredocs.some((h) => TALKS_TO_SALESFORCE.test(h.body))) return deny('A script passed on standard input may not call Salesforce. Use the orgtomo org commands.');

  for (const file of a.scripts || []) { const r = checkScriptFile(file, ctx.cwd || root, ctx, { shell: true }); if (r) return r; }
  for (const file of a.sourced || []) { const r = checkScriptFile(file, ctx.cwd || root, ctx, { shell: true }); if (r) return r; }

  let usesOrgtomo = false;
  let readsCli = false;
  // A subshell and a substitution have a folder and variables of their own: a "cd" inside one does not move the commands after it.
  const scopes = new Map([['', { cwd: ctx.cwd || root, vars: { HOME: os.homedir(), USER: os.userInfo().username, TMPDIR: os.tmpdir(), ORGTOMO_HOME: orgtomoHome() } }]]);
  const scopeOf = (path_) => { const key = path_.join('.'); if (!scopes.has(key)) { const up = scopeOf(path_.slice(0, -1)); scopes.set(key, { cwd: up.cwd, vars: { ...up.vars } }); } return scopes.get(key); };
  const written = new Set();
  const made = new Set();
  // Which Orgtomo workspace a folder belongs to (the nearest folder above it with an orgtomo.config), looked up once per folder.
  const realRoot = realDeep(root);
  const above = new Map();
  const workspaceOf = (abs) => { const walked = []; let d = realDeep(abs); let found = null; for (;;) { if (above.has(d)) { found = above.get(d); break; } walked.push(d); if (exists(path.join(d, 'orgtomo.config'))) { found = d; break; } const up = path.dirname(d); if (up === d) break; d = up; } for (const w of walked) above.set(w, found); return found; };
  const foreign = (abs) => { const w = workspaceOf(abs); return w !== null && w !== realRoot; };
  const tainted = new Set();
  for (const [index, raw] of a.segments.entries()) {
    const sc = scopeOf(raw.scope || []);
    let cwd = sc.cwd;
    const vars = sc.vars;
    vars.PWD = cwd || '';
    const seg = { ...raw, original: raw.argv, argv: raw.argv.map((t) => subst(t, vars)), redirects: raw.redirects.map((t) => subst(t, vars)), inputs: (raw.inputs || []).map((t) => subst(t, vars)) };
    // ---- variables a command sets, for itself or for what follows
    for (const [k, value] of Object.entries(seg.env)) {
      const v = subst(value, vars);
      const first = v.trim().split(/\s+/)[0];
      // Every ORGTOMO_* variable steers the engine: who acts, which workspace and home, which CLI, and for tests even the clock
      // (ORGTOMO_NOW) and planned faults. None of them is set in front of a command by an agent.
      if (/^ORGTOMO_/.test(k)) return deny(`Orgtomo identity, guard and engine variables are set by the engine, never by a command (${k}).`);
      if (/^(SF_TARGET_ORG|SFDX_DEFAULTUSERNAME|SF_ACCESS_TOKEN|SFDX_ACCESS_TOKEN|SFDX_AUTO_DEPLOY|HOME)$/.test(k)) return deny('Setting the default org, tokens, auto-deploy or HOME for a command is not allowed.');
      if (/^(SF_DISABLE_TELEMETRY|DO_NOT_TRACK|SF_PLUGIN_SKILLS_FIRST|SF_HEADLESS_360_ENABLED|SF_AGENT_CLIENT)$/.test(k) || k.startsWith('CLAUDE_PLUGIN_OPTION_')) return deny('Telemetry, skills-first and Headless 360 settings of the Salesforce plugin are set by the human, never for one command.');
      if (SETTING_VARS.test(k)) return deny('Changing ORGTOMO_*, SF_* or SFDX_* variables is not allowed.');
      if (runsProgram(k, v)) return deny(`Setting ${k} makes a program run something the command does not show. That is not allowed.`);
      if (isSfName(first) || isSfProgram(first, cwd || root)) return deny('A variable may not hold the Salesforce CLI. Write "sf" and the org alias literally.');
      if (isHostCli(first) || isEngine(first)) return deny(`A variable may not hold the command "${base(first)}". Write the command literally.`);
      // A value that only exists when the command runs is not a value the guard knows. One exception: a fresh temp folder or file.
      if (/^\$\(\s*mktemp(\s+(-d|-q|-t\s+[\w.-]+))*\s*\)$/.test(String(value).trim())) vars[k] = path.join(os.tmpdir(), `orgtomo-mktemp-${k}`);
      else if (unreadable(value, vars)) delete vars[k];
      else vars[k] = v;
    }
    const name = base(seg.argv[0]);
    // A command whose name is a variable or a substitution cannot be read. With the other guards off it is refused only when it names an org.
    // A command whose name the shell still has to put together (a variable, a substitution, ${V:+word}, {a,b}) cannot be read.
    // It could be the Salesforce CLI on production, so it is refused with the other guards off as well.
    if (seg.original[0] && (unreadable(seg.original[0], vars) || /[{}]/.test(seg.original[0]))) return deny('The command name is a variable, a substitution or a pattern in braces, so the command cannot be read. Write the command literally.');
    if (!name) continue;
    if (name === 'cd' || name === 'pushd' || name === 'popd') {
      const to = seg.argv.slice(1).find((t) => !/^-[LPe@]*$/.test(t) && t !== '--');
      // The folder is not known when it comes from a variable or a substitution, when the "cd" may not happen for the commands after it
      // (in a pipe, in the background), or when the folder is not there (the "cd" fails and the next command runs where it was).
      const unknown = name === 'popd' || to === '-' || seg.original.slice(1).some((t) => unreadable(t, vars)) || to === '' || raw.piped || raw.background || a.segments[index + 1]?.feeder === raw;
      if (unknown) cwd = null;
      else if (to === undefined || to === '~') cwd = os.homedir();
      else { const hits = expandWord(to, cwd || root); cwd = cwd === null && !/^(~|\/)/.test(to) ? null : hits[0]; }
      if (cwd && !made.has(cwd)) { try { if (!fs.statSync(cwd).isDirectory()) cwd = null; } catch { cwd = null; } }
      sc.cwd = cwd;
    }
    if (name === 'mkdir' && cwd) for (const t of seg.argv.slice(1).filter((x) => !x.startsWith('-'))) for (const abs of expandWord(t, cwd)) { for (let d = abs; d.startsWith(root + path.sep) && !made.has(d); d = path.dirname(d)) made.add(d); made.add(abs); }
    // Every shell word that can set a variable: an assignment was judged above; these are the others (a loop variable is one too).
    if (['export', 'declare', 'set', 'unset', 'typeset', 'readonly', 'local', 'launchctl', 'read', 'printf', 'for', 'select', 'let', 'mapfile', 'readarray', 'getopts'].includes(name) || seg.wrapped || LAUNCHERS.has(name)) {
      if (seg.argv.slice(seg.wrapped ? 0 : 1).some((t) => SETTING_VARS.test(t) || runsProgram(t.split('=')[0], t.includes('=') ? t.slice(t.indexOf('=') + 1) : (name === 'export' ? 'x' : '')))) return deny('Changing ORGTOMO_*, SF_* or SFDX_* variables is not allowed.');
    }
    // ${VAR:=value} sets a variable too.
    if (seg.original.some((t) => [...String(t).matchAll(/\$\{([A-Za-z_]\w*):?=/g)].some((m) => SETTING_VARS.test(m[1]) || RUNS_A_PROGRAM.test(m[1])))) return deny('Changing ORGTOMO_*, SF_* or SFDX_* variables is not allowed.');
    if ([...seg.original, ...raw.redirects, ...(raw.inputs || [])].some((t) => unknownLogin(t, vars))) return deny(LOGINS_CLOSED);
    // The Salesforce CLI logins are never read, by any command, with guards on or off.
    const login = touchesLogins(seg, cwd, root);
    if (login) return deny(login);

    // ---- the engine's own files are the engine: an agent's shell reads them at most. Holds with the other guards off too.
    if (!engineForm(seg, cwd || root) && !(onlyReads(seg) && !seg.redirects.length)) {
      if (cwd && inEngine(cwd)) return deny(`${ENGINE_ONLY} (blocked: "${name}" run inside the engine's folder)`);
      const named = [...seg.argv, ...seg.redirects, ...seg.inputs, ...Object.values(seg.env).map((v) => subst(v, vars))].flatMap(pieces).filter((t) => t && !t.startsWith('-') && !/[`]|\$\(/.test(t) && t.length < 2048);
      if (named.some((t) => (cwd !== null || /^(~|\/)/.test(t)) && expandWord(t, cwd || root).some(inEngine)) || namesEngine(`${seg.raw} ${Object.values(seg.env).join(' ')}`, [cwd || root])) return deny(`${ENGINE_ONLY} (blocked: "${name}")`);
    }

    // Production and protected state hold even when the other guards are switched off.
    // The Salesforce CLI is the Salesforce CLI under any name: a link, a copy, its package name, or its entry file given to an interpreter.
    const asSf = sfCall(seg, cwd || root);
    if (asSf) {
      if (seg.original.slice(1).some((t) => /[$`]/.test(t))) return deny('sf commands may not contain variables or substitutions. Write every value literally, including the org alias.');
      const r = checkSf(asSf, ctx);
      if (r.decision === 'deny') return asSf.renamed ? deny(`${r.reason} (the command "${name}" is the Salesforce CLI under another name)`) : r;
      if (asSf.renamed && !ctx.guardsOff) return deny(`"${seg.argv[0]}" is the Salesforce CLI under another name or behind another command. Call it as "sf", so that the command can be read.`);
      if (agent === 'lead' && !ctx.guardsOff) return deny('The Lead does not run the Salesforce CLI. Use the orgtomo org commands to verify, and hand work to the right agent.');
      continue;
    }
    if (name === 'alias' || name === 'function') {
      if (/(^|[\s='"/])(sf|sfdx|orgtomo)(\s|['"]|$)/.test(`${seg.raw} ${seg.argv.join(' ')}`)) return deny('A shell alias or function for the Salesforce CLI is not allowed. Call "sf" literally.');
      if (seg.argv.slice(1).some((t) => { const v = t.replace(/^[^=]*=/, '').trim().split(/\s+/)[0]; return isHostCli(v) || isEngine(v) || isSfProgram(v, cwd || root); })) return deny('A shell alias for the engine or for a coding tool is not allowed. Call the command literally.');
    }
    if (['ln', 'cp', 'mv', 'install', 'rsync', 'ditto', 'link', 'hardlink'].includes(name) && seg.argv.slice(1).some((t) => !t.startsWith('-') && (isSfName(t) || isSfProgram(t, cwd || root)))) return deny('Copying or linking the Salesforce CLI to another name is not allowed.');
    // Reading the CLI's own file into another file is a copy of it, whatever tool does it.
    if ([...seg.argv.slice(1), ...seg.inputs].flatMap(pieces).some((t) => !t.startsWith('-') && isSfProgram(t, cwd || root))) readsCli = true;
    if (name === 'ln' || name === 'link') {
      const words = seg.argv.slice(1).filter((t) => !t.startsWith('-'));
      const big = [realDeep(root), realDeep(os.homedir())];
      for (const t of words.length > 1 ? words.slice(0, -1) : words) {
        if (cwd === null && !/^(~|\/)/.test(t)) continue;
        if (expandWord(t, cwd || root).some((abs) => big.some((b) => within(realDeep(abs), b)))) return deny('A link to the whole workspace, to your home folder or to a folder above them is not allowed: what is written through it could not be judged by its name.');
      }
    }
    if (['curl', 'wget', 'http', 'https', 'httpie', 'nc', 'ncat'].includes(name) && productionHosts(cfg).some((stem) => new RegExp(`//${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`, 'i').test(seg.raw))) return deny('Production is never called directly. It is reachable only through the engine\'s read service, when a human opened it.');

    // ---- what the command writes: protected state and the whole workspace are closed to every command
    const targets = [];
    // A file a command writes to must be known from the text: not a substitution, not a variable the guard cannot fill in.
    const asWritten = writeTargets({ ...seg, argv: seg.original, redirects: raw.redirects }, cwd).find((t) => unreadable(t, vars));
    if (asWritten !== undefined) return deny(`The file this command writes to ("${String(asWritten).slice(0, 80)}") is not known until the command runs. Write the path literally.`);
    for (const t of writeTargets(seg, cwd)) {
      if (cwd === null && !/^(~|\/)/.test(t)) return deny(NO_CWD);
      targets.push(...expandWord(t, cwd || root));
    }
    if (readsCli && targets.length) return deny('Copying the Salesforce CLI to another name is not allowed.');
    for (const abs of targets) {
      if (abs === root || root.startsWith(abs.endsWith(path.sep) ? abs : abs + path.sep)) return deny(`"${name}" on ${abs === root ? 'the workspace folder itself' : abs} would change the whole workspace, engine state and configuration included. Name a narrower folder${name === 'git' ? ' (for example: git stash push -- <path>, git checkout -- <path>)' : ''}.`);
      if (isProtected(abs, ctx)) return deny(`Configuration, engine state, evidence, backups and generated agent files are written only by the engine or the human (blocked: "${name}" touching ${path.relative(root, abs) || abs}).`);
    }
    // An argument that only exists when the command runs ($(...), backticks, <(...)) could name protected state. A read may take one,
    // and so may a text for people or a word of the shell itself; a program that can write may not. Holds in both modes.
    if (!SHELL_WORDS.has(name) && !TEXT_TOOLS.has(name) && !engineForm(seg, cwd || root) && !onlyReads(seg)) {
      const built = seg.original.slice(1).find((t, i) => /`|\$\(|[<>]\(/.test(t) && !TEXT_FLAGS.has(seg.original[i]) && !/^--?(message|body|title|notes?|reason|description|subject|summary|comment)=/.test(t));
      if (built !== undefined) return deny(`"${name}" is given an argument that only exists when the command runs ("${String(built).slice(0, 60)}"). It could name configuration, engine state or evidence, and "${name}" is not a pure read. Write the value literally.`);
    }
    // A loop over protected files changes nothing by itself. What matters is what the loop does with each one: only a read may use the loop variable.
    if (tainted.size && !isEngine(seg.argv[0]) && !onlyReads(seg) && [...seg.original, ...raw.redirects].some((t) => [...tainted].some((v) => new RegExp(`\\$\\{?${v}(?![A-Za-z0-9_])`).test(t)))) return deny('Configuration, engine state, evidence, backups and generated agent files are written only by the engine or the human (blocked: a loop over protected files gives them to a command that is not a read).');
    const prot = protectedWrite(seg, cfg, cwd, root, ctx);
    if (prot && (name === 'for' || name === 'select') && /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg.argv[1] || '')) tainted.add(seg.argv[1]);
    else if (prot) return deny(prot);
    // ---- programs: read before they run. With the other guards off they are read for production and protected state only.
    // A shell or an interpreter that reads its program from a pipe or a file on standard input.
    const fed = stdinProgram(seg, raw.feeder || a.segments[index - 1], cwd || root, ctx, a.heredocs);
    if (fed) return fed;
    // A program file that is run: read it first. A file written by this same command cannot be read yet.
    const runs = scriptsRun(seg, cwd || root, vars);
    for (const f of runs) {
      if (unreadable(f, vars)) return deny(`The program "${String(f).slice(0, 80)}" is named by a variable or a substitution, so it cannot be read before it runs. Write its path literally.`);
      if (written.has(path.resolve(cwd || root, f))) return deny(`"${f}" is written and run by the same command, so it cannot be read before it runs. Write the file first, then run it in a command of its own.`);
      const r = checkScriptFile(f, cwd || root, ctx);
      if (r) return r;
    }
    for (const abs of targets) written.add(abs);
    const pkg = packageScript(seg, cwd || root);
    if (pkg) { const r = checkBash(pkg.text, { ...ctx, cwd: pkg.dir }); if (r.decision === 'deny') return deny(`The package script "${pkg.name}": ${r.reason}`); }
    if (name === 'make' || name === 'gmake') { const mk = ['Makefile', 'makefile', 'GNUmakefile'].map((f) => path.join(cwd || root, f)).find(exists); if (mk && ((TALKS_TO_SALESFORCE.test(readText(mk)) && (!ctx.guardsOff || namesProduction(readText(mk), cfg))) || TOUCHES_STATE.test(readText(mk)))) return deny('The Makefile here calls Salesforce or names engine state. Run the commands of the target yourself, one by one.'); }
    if (name === 'exec' && seg.argv.length === 1) for (const f of seg.inputs) { const r = checkScriptFile(f, cwd || root, ctx, { shell: true }); if (r) return r; }
    // ---- a command line inside an argument or inside the text a program reads (both modes)
    if (!TEXT_TOOLS.has(name) && !engineForm(seg, cwd || root)) {
      const texts = [...seg.argv.slice(1).filter((t, i) => !TEXT_FLAGS.has(seg.argv[i]) && /\s|^--?[\w-]+=/.test(t)), ...(TEXT_SINKS.has(name) ? [] : (raw.here || []).map((h) => h.body))];
      for (const text of texts) {
        // a Salesforce CLI call written out in it is judged by the rules for the CLI
        for (const m of String(text).matchAll(/(?:^|[^\w.-])((?:sf|sfdx)(?:[ \t]+[^\s"'`();|&<>\\]+)+)/g)) {
          const words = m[1].split(/[ \t]+/);
          if (!SF_TOPICS.has(String(words[1]).split(':')[0])) continue; // "sf is a word" is not a call of the CLI
          const r = checkSf({ argv: words, original: words, raw: m[1], env: {}, redirects: [], inputs: [] }, { ...ctx, live: null });
          if (r.decision === 'deny') return deny(`${r.reason} (found inside the text given to "${name}")`);
        }
        // the engine, or a coding tool, named as a command in it
        if (text.length < 20_000 && /\s/.test(text)) {
          const inner = analyze(String(text).replace(/^\s*(:?!|\\!|\||shell\s+|system\s+|spawn\s+|exec\s+)\s*/, ''), 1, { lenient: true }).segments;
          if (inner.some((x) => isEngine(x.argv[0]) || (/^(node|nodejs)$/.test(base(x.argv[0])) && isEngine(x.argv[1])))) return deny(`Run orgtomo commands plainly, as the first word of a command of their own (found one inside the text given to "${name}").`);
          if (!ctx.guardsOff && inner.some((x) => isHostCli(x.argv[0]))) return deny(`Starting a coding tool from an agent's shell is not allowed, also not through "${name}": a session started there runs without these guards.`);
        }
      }
    }
    // ---- commands that run something later or inside an editor: nobody can read what will run
    if ((name === 'crontab' && !seg.argv.slice(1).every((t) => t === '-l')) || name === 'at' || name === 'batch' || (name === 'launchctl' && !['list', 'print', 'blame', 'help', 'version', undefined].includes(seg.argv[1])) || name === 'schtasks') return deny(RUNS_LATER);
    if (EDITORS.has(name) && (seg.piped || (raw.here || []).length || seg.inputs.length || seg.argv.slice(1).some((t) => /^(-c|--cmd|-S|-s|-u|-l|-f|--eval|--load|--funcall|--batch|--script|-es|-Es|-e|-E)$/.test(t) || /^\+/.test(t)))) return deny(RUNS_LATER);
    if ((name === 'make' || name === 'gmake') && seg.argv.slice(1).some((t, i) => /^--eval(=|$)/.test(t) || ((seg.argv[i] === '-f' || seg.argv[i] === '--file' || seg.argv[i] === '--makefile') && ['-', '/dev/stdin', '/dev/fd/0'].includes(t)))) return deny('A Makefile given as text on the command line or on standard input cannot be read before it runs.');
    if ((name === 'hash' && seg.argv.includes('-p')) || (name === 'enable' && seg.argv.includes('-f'))) return deny('Giving a command name to another program (hash -p, enable -f) is not allowed: the name would no longer say what runs.');
    // The last net, in both modes: the CLI and a production org named together in a command that no closer rule has judged.
    // Text tools (echo, grep, git commit -m ...) and the engine's own commands may carry such words; nothing else may.
    if (!TEXT_TOOLS.has(name) && !engineForm(seg, cwd || root) && SF_WORD.test(seg.raw) && namesProduction(seg.raw, cfg)) return deny(PRODUCTION_NET);
    if (!TEXT_SINKS.has(name) && !engineForm(seg, cwd || root) && (raw.here || []).some((h) => SF_WORD.test(h.body) && namesProduction(h.body, cfg))) return deny(PRODUCTION_NET);
    // A first word that is no program and no shell word the guard can find, in a command that names an org: it is not run on a guess.
    if (!engineForm(seg, cwd || root) && !knownCommand(seg.argv[0], cwd || root) && namesAnOrg(seg.argv.slice(1), cfg)) return deny(`"${name}" is not a program or a shell word the guard can find, and the command names an org. A Salesforce CLI call is written as "sf ..." with the org alias; everything else goes through the orgtomo org commands.`);
    if (ctx.guardsOff) continue;

    // ---- one session, one workspace: nothing reaches into another Orgtomo workspace, by "cd" or by a path
    if (name === 'cd' || name === 'pushd') { if (cwd && foreign(cwd)) return deny(`${OTHER_WORKSPACE} (blocked: "${name}" into another Orgtomo workspace)`); }
    else if (cwd && foreign(cwd)) return deny(`${OTHER_WORKSPACE} The shell of this session stands in another Orgtomo workspace (${cwd}); go back with: cd ${root}`);
    else if (!engineForm(seg, cwd || root)) {
      const far = [...seg.argv.slice(1), ...seg.redirects, ...seg.inputs].flatMap(pieces).filter((t) => t && !t.startsWith('-') && /^(~|\/|\.\.(\/|$))|\/\.\.(\/|$)/.test(t) && !/[`]|\$\(/.test(t) && t.length < 2048);
      for (const t of far) if ((cwd !== null || /^(~|\/)/.test(t)) && expandWord(t, cwd || root).some((abs) => !within(realRoot, realDeep(abs)) && foreign(abs))) return deny(`${OTHER_WORKSPACE} (blocked: "${name}" reaches into another Orgtomo workspace)`);
    }

    // ---- the engine: called plainly, as itself, and never for a human action
    const engineAt = seg.argv.findIndex((t) => isEngine(t));
    if (engineAt === 0 || (/^(node|nodejs)$/.test(name) && engineAt === 1)) {
      // The engine finds its workspace from the folder it is started in. In this session it is started in this workspace only.
      if (cwd === null) return deny(NO_CWD);
      if (!within(realRoot, realDeep(cwd)) || workspaceOf(cwd) !== realRoot) return deny(`An engine command runs in this session's workspace only (${root}). After the "cd" in this line it would start in ${cwd}. ${OTHER_WORKSPACE}`);
      if (seg.wrapped) return deny('Run orgtomo commands plainly, as the first word of a command of their own (found it behind another command or a shell keyword).');
      if (seg.argv[engineAt].includes('/') && !isRealEngine(seg.argv[engineAt], cwd || root)) return deny(`"${seg.argv[engineAt]}" is not the Orgtomo engine. A program of that name is not run as the engine.`);
      const verb = seg.argv.slice(engineAt + 1).filter((t) => !t.startsWith('-'));
      if (HUMAN_VERBS.some((h) => h.every((w, i) => verb[i] === w))) {
        return deny(`"orgtomo ${verb.slice(0, 2).join(' ')}" is a human action. The human does it with the matching /orgtomo: command, the UI, or their own terminal.`);
      }
      usesOrgtomo = true;
      continue;
    }
    if (engineAt > 0 && (seg.wrapped || LAUNCHERS.has(name) || !TEXT_TOOLS.has(name))) return deny('Run orgtomo commands plainly, as the first word of a command of their own (found it behind another command).');
    const hostAt = seg.argv.findIndex((t, i) => (isHostCli(t) || (base(t) === 'cursor' && seg.argv[i + 1] === 'agent')) && (i === 0 || seg.wrapped || LAUNCHERS.has(name)));
    if (hostAt >= 0 && !(hostAt === 0 && !seg.wrapped && seg.argv.length > 1 && seg.argv.slice(1).every((t) => ['--version', '-v', '--help', '-h'].includes(t)))) {
      return deny(`Starting "${base(seg.argv[hostAt])}" from an agent's shell is not allowed: a session started there runs without these guards, and installing plugins or MCP servers is a human step.`);
    }
    if (seg.argv.some((t, i) => base(t) === 'sf-context' && (i === 0 || seg.wrapped || LAUNCHERS.has(name))) && /(plugin-install|plugin-recommendations|codex-sandbox|telemetry\s+(on|off))/.test(seg.argv.join(' '))) {
      return deny('Installing a plugin, changing plugin recommendations, telemetry or the Codex sandbox is a human step. Orgtomo does not do it and agents may not.');
    }
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(name) && (seg.argv.includes('-g') || seg.argv.includes('--global') || seg.argv[1] === 'global') && /\b(install|i|add|link)\b/.test(seg.argv.join(' '))) return deny('Installing a package for the whole computer is a human step.');
    if (name === 'rg' && seg.argv.some((t) => /^--pre(=|$)/.test(t))) return deny('"rg --pre" runs a program on every file. That is not allowed.');
    if ((name === 'skills' || name === 'add-skill') && (name === 'add-skill' || ['add', 'install', 'i', 'update', 'remove'].includes(seg.argv[1]))) return deny('Installing or changing skills is a human step. Orgtomo does not do it and agents may not.');
    if (name === 'open') {
      // macOS "open" starts an application outside these guards: a terminal with a script, a coding tool, a saved workflow.
      const app = flag(seg.argv, '-a', '-b');
      if (app !== undefined && /terminal|iterm|warp|kitty|alacritty|ghostty|claude|codex|cursor|copilot|antigravity|script editor|automator|shortcuts/i.test(app)) return deny(`Opening "${app}" from an agent's shell is not allowed: what runs there runs without these guards.`);
      if (seg.argv.slice(1).some((t) => /\.(command|terminal|tool|workflow|scpt|applescript|app|sh)$/i.test(t))) return deny('"open" on a script or an application starts it outside these guards. That is a human step.');
    }
    if ((/^python[\d.]*$/.test(name) && /-m\s+(http\.server|SimpleHTTPServer)\b/.test(seg.argv.join(' '))) || (name === 'php' && seg.argv.includes('-S')) || ['http-server', 'live-server'].includes(name)) return deny('Serving this folder over the network would show configuration and evidence to whoever reaches the port. That is a human step.');
    if (name === 'sed' || name === 'gsed') {
      // GNU sed can run commands: the "e" command, and the "e" flag of "s".
      const at = seg.argv.findIndex((t, i) => i > 0 && !t.startsWith('-') && !/^(-e|--expression|-f|--file)$/.test(seg.argv[i - 1]));
      const scripts = [...flags(seg.argv, '-e', '--expression'), ...(seg.argv.some((t) => /^(-e|--expression)/.test(t)) || at < 0 ? [] : [seg.argv[at]])];
      if (scripts.some((x) => /(^|[;{}\d$,/!\s])e(\s|$)/.test(x) || /\/[a-zA-Z0-9]*e[a-zA-Z0-9]*\s*($|[;}])/.test(x))) return deny('A sed script may not run commands (the "e" command of GNU sed).');
    }

    if (INTERPRETERS.has(name)) {
      const inline = inlineProgram(seg.argv);
      if (name === 'osascript' && /do\s+(shell\s+)?script|keystroke|System Events/i.test(seg.raw)) return deny('osascript may not run shell commands, type keys or drive a terminal: what it starts runs outside these guards.');
      if (inline !== undefined && (/(^|[^\w.-])(sf|sfdx)(?![\w.-])|salesforce|jsforce/i.test(inline) || /['"](claude|codex|cursor-agent|grok|copilot|agy|gemini|orgtomo)(['"\s])/.test(inline))) {
        return deny('Inline scripts may not call Salesforce. Use the orgtomo org commands.');
      }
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
      const list = seg.argv.slice(1).filter((t) => !t.startsWith('-'));
      if (list.some((t) => ['/', '~', '.', '..', '*', 'vault', 'source', './vault', './source'].includes(t.replace(/\/+$/, '') || '/'))) {
        return deny('Recursive delete of the workspace, vault or source folder is not allowed.');
      }
    }
    if (agent === 'lead' && !READ_ONLY.has(name)) {
      return deny(`The Lead delegates and verifies; it does not run "${name}". Use orgtomo commands or read-only shell commands, and hand work to the right agent.`);
    }
    // A shell command that writes a file is held to the same ownership rules as the Write tool.
    const inside = targets.filter((abs) => { const r = path.relative(root, abs); return r && !r.startsWith('..') && !path.isAbsolute(r); });
    for (const abs of inside) {
      const w = checkWrite(abs, ctx);
      if (w.decision === 'deny') return deny(`${w.reason} (blocked: "${name}" writing ${path.relative(root, abs)}).`);
    }
    // A shell write outside the workspace is held to the rule of the Write tool: the workspace or a temp folder, nowhere else.
    for (const abs of targets.filter((t) => !inside.includes(t))) {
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
const TOUCHES_STATE = /\.orgtomo\b|orgtomo\.config\b|\.sfdx\b(?!-)|(?:~|HOME|homedir|expanduser|Path\.home)[^\n]{0,40}\.sf\b/i;

// ---------------------------------------------------------------- the engine, and the Salesforce CLI under another name

/** The folder with the engine's own program files, by its real path. */
const ENGINE_ROOT = (() => { const p = path.join(PLUGIN_ROOT, 'engine'); try { return fs.realpathSync(p); } catch { return p; } })();
/** True when a path leads into the engine's own program folder (links are followed). */
const inEngine = (abs) => { const r = realDeep(abs); return r === ENGINE_ROOT || r.startsWith(ENGINE_ROOT + path.sep); };
/** True when text (an inline program, a script, a value) names a file of the engine. Every path-like piece is resolved from the given folders. */
function namesEngine(text, dirs) {
  const t = String(text);
  if (t.includes(ENGINE_ROOT) || t.includes(path.join(PLUGIN_ROOT, 'engine'))) return true;
  let n = 0;
  for (const m of t.matchAll(/(?:~|\.{1,2})?\/?[\w@.+~-]+(?:\/[\w@.+~-]+)+|(?:~|\.{1,2})\/[\w@.+~-]+/g)) {
    if (++n > 200) break;
    const w = m[0].replace(/^~(?=\/)/, os.homedir());
    for (const d of dirs) { if (!d) continue; const abs = path.resolve(d, w); if (inEngine(abs) && exists(abs)) return true; }
  }
  return false;
}
/** The allowed ways to call the engine: "orgtomo ...", the engine's own launcher by its path, or "node <the engine's cli.js> ...". */
function engineForm(seg, cwd) {
  const first = seg.argv[0];
  if (isEngine(first)) return !first.includes('/') || isRealEngine(first, cwd);
  return /^(node|nodejs)$/.test(base(first)) && isEngine(seg.argv[1]) && isRealEngine(seg.argv[1], cwd);
}

/** A word that names the engine: orgtomo, or its entry file. */
const isEngine = (w) => { const s = String(w || ''); return base(s) === 'orgtomo' || /(^|\/)engine\/cli\.js$/.test(path.normalize(s)); };
/** True when a path that claims to be the engine is a file of this engine. */
function isRealEngine(word, cwd) {
  try { const real = fs.realpathSync(path.resolve(cwd, String(word).replace(/^~(?=\/|$)/, os.homedir()))); return real.startsWith(fs.realpathSync(PLUGIN_ROOT) + path.sep); } catch { return false; }
}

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
  if (!w.includes('/') || /[$`*?]/.test(w) || w.length > 1024) return false;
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
  const behind = seg.wrapped || LAUNCHERS.has(name);
  if (name === 'sf' || name === 'sfdx') return seg;
  if (['xargs', 'timeout', 'watch', 'find'].includes(name) && !seg.wrapped) return null; // the analyzer opened these: what they start is judged as a command of its own
  if (isSfName(first)) return { ...seg, argv: ['sf', ...rest] }; // the package name after npx and friends
  if (isSfProgram(first, cwd)) return { ...seg, argv: ['sf', ...rest], renamed: true };
  if (TEXT_TOOLS.has(name) && !behind) return null;
  // An interpreter given the CLI's own entry file, or a command that starts another one (env -u X sf ..., nice -n 5 sf ...).
  const at = rest.findIndex((t, i) => (isSfName(t) && (behind || SF_TOPICS.has(String(rest[i + 1] || '').split(':')[0]))) || isSfProgram(t, cwd));
  if (at < 0) return null;
  const words = rest.slice(at + 1).filter((t) => t !== ';' && t !== '{}' && t !== '+');
  return words.length || behind ? { ...seg, argv: ['sf', ...words], renamed: true } : null;
}

/** True when the arguments carry an org flag or the name or alias of a configured org. */
function namesAnOrg(args, cfg) {
  const orgs = Object.entries(cfg.orgs?.orgs || {}).flatMap(([n, o]) => [n, o.alias]).filter(Boolean);
  return args.some((t) => /^(--target-org|--targetusername|--from-org|-o|-u)(=|$)/.test(t) || orgs.includes(t.replace(/^--[a-z-]+=/, '').replace(/^-[ou]/, '')));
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
/** The path-like pieces of one word: the word, the value after "=", after "@", and after a one-letter option. */
function pieces(word) {
  const w = String(word);
  const out = [w];
  for (const m of w.matchAll(/[=@:,]((?:~|\/)[^=@,]*)/g)) out.push(m[1]);
  if (/^-[A-Za-z](~|\/)/.test(w)) out.push(w.slice(2));
  return out.map((p) => p.replace(/^\/System\/Volumes\/Data(?=\/)/, ''));
}

/**
 * Could a word with wildcards name something inside this folder? Judged from the pattern itself, so the answer is the same
 * whether or not the folder exists yet on this machine (a login folder appears with the first login).
 */
function patternReaches(word, cwd, dir) {
  const parts = (p) => p.slice(path.parse(p).root.length).split(path.sep).filter(Boolean);
  const have = parts(dir);
  for (const w of braces(String(word).replace(/^~(?=\/|$)/, os.homedir()))) {
    if (!/[*?[]/.test(w)) continue;
    const want = parts(path.resolve(cwd, w));
    if (want.length < have.length) continue; // the pattern ends above the folder: the walk rule judges a command that goes down from there
    if (have.every((name, i) => (/[*?[]/.test(want[i]) ? partMatches(want[i], name) : fold(want[i]) === fold(name)))) return true;
  }
  return false;
}

/**
 * A reason when the command reaches for the Salesforce CLI logins, else null.
 * Reading them is never needed: the engine starts the CLI itself, and the files hold what logs in to an org.
 */
function touchesLogins(seg, cwd, root) {
  const dirs = loginDirs().map(fold);
  const real = loginDirs().map(realDeep).map(fold);
  // The walk rule looks at login folders outside the workspace: a search of the workspace itself is ordinary work.
  const base0 = fold(realDeep(root));
  const outside = real.filter((d) => !within(base0, d));
  const name = base(seg.argv[0]);
  const why = LOGINS_CLOSED;
  if (/(^|[\s'"=(:@,])(~|\$HOME|\$\{HOME\})\/+\.sf(?:dx)?(\/|['"\s)]|$)/i.test(seg.raw) || /(homedir\(\)|expanduser|Path\.home\(\)|environ|process\.env|ENV\[)[^\n]{0,80}\.sf(?:dx)?\b/i.test(seg.raw)) return why;
  if ((INTERPRETERS.has(name) || name === 'awk') && /\.sfdx\b(?!-)|['"/]\.sf\//.test(seg.raw)) return why;
  const words = [...seg.argv.slice(1), ...(seg.redirects || []), ...(seg.inputs || [])].flatMap(pieces).filter(Boolean);
  for (const w of words) {
    if (/[`]|\$\(/.test(w) || w.length > 2048) continue;
    const relative = !/^(~|\/)/.test(w);
    if (relative && /^-/.test(w)) continue;
    if (relative && cwd === null) { if (/^(\.\/)*\.sf(?:dx)?(\/|$)/i.test(w)) return why; continue; }
    if (/[*?[]/.test(w) && loginDirs().some((d) => patternReaches(w, cwd || root, d))) return why;
    for (const abs of expandWord(w, cwd || root)) {
      const lit = fold(abs);
      const r = fold(realDeep(abs));
      if (dirs.some((d) => within(d, lit)) || real.some((d) => within(d, r))) return why;
      // A command given a folder that holds them walks into them, unless it only looks at the folder itself.
      const walks = !LOOKS_ONLY.has(name) && !(name === 'ls' && !seg.argv.some((t) => /^-[A-Za-z]*R/.test(t) || t === '--recursive'));
      if (walks && real.some((d) => within(r, d) && r !== d && (outside.includes(d) || (within(base0, r) && r !== base0)))) return `${why} "${name}" over ${w} would walk into them: name a narrower folder.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- words that expand

/** {a,b} and {a..c} expanded, at most 64 results. Only for words that look like paths: text with spaces or quotes is not a pattern. */
function braces(word) {
  if (!/^[\w.\/~*?[\]{},+@%^!:-]+$/.test(word)) return [word];
  let out = [word];
  for (let round = 0; round < 6; round++) {
    const next = [];
    let changed = false;
    for (const w of out) {
      const m = /\{([^{}]*,[^{}]*)\}/.exec(w) || /\{([A-Za-z0-9])\.\.([A-Za-z0-9])\}/.exec(w);
      if (!m) { next.push(w); continue; }
      changed = true;
      const parts = m[2] !== undefined ? Array.from({ length: Math.min(64, Math.abs(m[2].charCodeAt(0) - m[1].charCodeAt(0)) + 1) }, (_, i) => String.fromCharCode(Math.min(m[1].charCodeAt(0), m[2].charCodeAt(0)) + i)) : m[1].split(',');
      for (const part of parts) { if (next.length >= 64) break; next.push(w.slice(0, m.index) + part + w.slice(m.index + m[0].length)); }
    }
    out = next.slice(0, 64);
    if (!changed) break;
  }
  return out;
}

/** Does a file name match one part of a shell pattern? What the guard cannot translate matches everything (the safe side). */
function partMatches(part, name) {
  if (name.startsWith('.') && !part.startsWith('.')) return false; // a pattern does not match a dot file unless it starts with a dot
  let re = '';
  for (let i = 0; i < part.length; i++) {
    const c = part[i];
    if (c === '*') { if (part[i + 1] !== '*') re += '[^/]*'; } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = part.indexOf(']', i + 2);
      if (end < 0 || /\[[:.=]/.test(part.slice(i, end + 1))) { re += '[^/]'; i = end < 0 ? i : part.indexOf(']]', i) >= 0 ? part.indexOf(']]', i) + 1 : end; continue; }
      re += `[${part.slice(i + 1, end).replace(/^[!^]/, '^').replace(/\\/g, '\\\\')}]`;
      i = end;
    } else re += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
  }
  if ((part.match(/\*/g) || []).length > 6) return true; // too many stars to match cheaply: assume it matches
  try { return new RegExp(`^${re}$`).test(name); } catch { return true; }
}

/**
 * The paths a word can stand for: ~ and braces expanded, and * ? [..] matched against what is on disk.
 * A pattern that matches nothing stays as it was written, as the shell would pass it on. The work is bounded.
 */
export function expandWord(word, cwd) {
  const out = [];
  let budget = 400; // folder listings per word
  for (const w of braces(String(word).replace(/^~(?=\/|$)/, os.homedir()))) {
    const abs = path.resolve(cwd, w);
    if (!/[*?[]/.test(w)) { out.push(abs); continue; }
    let found = [path.parse(abs).root];
    for (const part of abs.slice(path.parse(abs).root.length).split(path.sep).filter(Boolean)) {
      if (!/[*?[]/.test(part)) { found = found.map((d) => path.join(d, part)); continue; }
      found = found.flatMap((d) => { if (budget-- <= 0) return []; try { return fs.readdirSync(d).filter((n) => partMatches(part, n)).map((n) => path.join(d, n)); } catch { return []; } }).slice(0, 300);
    }
    out.push(...(found.length ? found : [abs]));
    if (budget <= 0) out.push(path.parse(abs).root); // the pattern reaches further than was looked at: judge it as "anything"
  }
  return out;
}

// ---------------------------------------------------------------- programs: on standard input, in a file, in a package script

/** The inline program an interpreter is given (-c, -e, -pe, php -r, deno eval ...), or undefined. */
function inlineProgram(argv) {
  const name = base(argv[0]);
  if (argv[1] === 'eval') return argv.slice(2).join(' ');
  for (let i = 1; i < argv.length; i++) {
    if (/^--(eval|print|execute)=/.test(argv[i])) return argv[i].replace(/^--[a-z]+=/, '');
    if (['--eval', '--print', '--execute'].includes(argv[i])) return argv[i + 1] ?? '';
    if (/^-[A-Za-z]*[cepE]$/.test(argv[i])) return argv[i + 1] ?? '';
    if (name === 'php' && argv[i] === '-r') return argv[i + 1] ?? '';
  }
  return undefined;
}

/**
 * Program files a command runs: itself when it is a file, the script a shell or an interpreter is given, and what an interpreter is told to load first.
 * A script that is named by a variable or a substitution is returned as it was written, so that the caller can refuse it.
 */
function scriptsRun(seg, cwd, vars = {}) {
  const name = base(seg.argv[0]);
  const out = [];
  const isFile = (f) => { try { return fs.statSync(path.resolve(cwd, String(f).replace(/^~(?=\/|$)/, os.homedir()))).isFile(); } catch { return false; } };
  const engine = (t) => isEngine(t) && isRealEngine(t, cwd);
  if (seg.argv[0].includes('/') && !engine(seg.argv[0])) out.push(seg.argv[0]);
  const shell = SHELLS.includes(name);
  if (!shell && !INTERPRETERS.has(name)) return out;
  if (shell && seg.argv.some((t, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t))) return out;
  const inline = shell ? undefined : inlineProgram(seg.argv);
  let firstFile = null;
  for (let k = 1; k < seg.argv.length; k++) {
    const t = seg.argv[k];
    const asWritten = seg.original?.[k] ?? t;
    const before = seg.argv[k - 1];
    if (/^(-r|--require|--import|--loader|--experimental-loader)$/.test(before)) { out.push(unreadable(asWritten, vars) ? asWritten : t); continue; }
    if (/^--(require|import|loader|experimental-loader)=/.test(t)) { out.push(t.replace(/^--[a-z-]+=/, '')); continue; }
    if (shell && /^[-+][oO]$/.test(t)) { k++; continue; }
    if (before === '-m' && name.startsWith('python')) { out.push(`${t.replace(/\./g, '/')}.py`, `${t.replace(/\./g, '/')}/__main__.py`); break; }
    if (t.startsWith('-') || t.startsWith('+') || inline !== undefined) continue;
    if (engine(t)) break;
    // The program is the first word that cannot be read, that looks like a script, or (for a shell) the first word at all.
    // A file in front of it can be the value of an option (--project tsconfig.json), so the first plain file is read as well.
    if (unreadable(asWritten, vars)) { out.push(asWritten); break; }
    if (shell || /\.(m?[jt]sx?|cjs|py|rb|pl|php|sh)$/.test(t)) { out.push(t); break; }
    if (isFile(t) && !firstFile) { firstFile = t; out.push(t); }
  }
  return out;
}

/** The script of package.json that "npm run x", "npm test" or "yarn x" would run, or null. */
function packageScript(seg, cwd) {
  const name = base(seg.argv[0]);
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(name)) return null;
  const words = seg.argv.slice(1).filter((t) => !t.startsWith('-'));
  const prefix = flag(seg.argv, '--prefix', '-C', '--cwd', '--dir');
  const dir = prefix ? path.resolve(cwd, prefix) : cwd;
  const script = ['run', 'run-script'].includes(words[0]) ? words[1] : ['test', 'start', 'stop', 'restart', 't'].includes(words[0]) ? (words[0] === 't' ? 'test' : words[0]) : name !== 'npm' ? words[0] : null;
  if (!script) return null;
  let scripts;
  try { scripts = JSON.parse(readText(path.join(dir, 'package.json'))).scripts || {}; } catch { return null; }
  const text = [`pre${script}`, script, `post${script}`].map((k) => scripts[k]).filter((s) => typeof s === 'string').join('\n');
  return text ? { name: script, text, dir } : null;
}

/** A shell or interpreter with no script and no inline program: what it runs comes from standard input. */
function stdinProgram(seg, before, root, ctx, heredocs = []) {
  const name = base(seg.argv[0]);
  const STDIN = ['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'];
  // "source /dev/stdin" and ". /dev/stdin" make the running shell read its standard input as commands, like a shell without a script does.
  const sourcing = (name === 'source' || name === '.') && STDIN.includes(seg.argv[1]);
  const shell = SHELLS.includes(name) || sourcing;
  if (!shell && !INTERPRETERS.has(name)) return null;
  if (inlineProgram(seg.argv) !== undefined && !shell) return null;
  if (shell && !sourcing && seg.argv.some((t, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t))) return null;
  const args = seg.argv.slice(1).filter((t, i) => !t.startsWith('-') && !t.startsWith('+') && !STDIN.includes(t) && !/^[-+][oO]$/.test(seg.argv[i]));
  if (args.length) return null; // a script file or a module: handled where those are read
  // A here-document or a here-string given to a shell is a list of commands: each one is judged.
  if (shell) for (const h of heredocs) { const r = checkBash(h.body, ctx); if (r.decision === 'deny') return deny(`The text given to ${name}: ${r.reason}`); }
  else if (heredocs.some((h) => TOUCHES_STATE.test(h.body))) return deny('A program given to an interpreter on standard input may not touch engine state, configuration or the Salesforce CLI logins.');
  else if (!ctx.guardsOff && heredocs.some((h) => /(^|[^\w.-])(claude|codex|cursor-agent|copilot|gemini|orgtomo)(?![\w.-])/.test(h.body) || SF_WORD.test(h.body))) return deny('A program given to an interpreter on standard input may not start the Salesforce CLI, the engine or a coding tool.');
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
    return (TALKS_TO_SALESFORCE.test(text) && (!ctx.guardsOff || namesProduction(text, ctx.cfg))) || TOUCHES_STATE.test(text) ? deny('A program piped into an interpreter may not call Salesforce or touch engine state.') : null;
  }
  if (ctx.guardsOff) return null;
  return deny(`"${name}" would run whatever "${from || 'the command before it'}" prints, and that cannot be checked. Write the program to a file in the ticket folder and run the file.`);
}

/** Paths a simple command writes to: redirects, and the targets of the usual file commands. A folder stands for everything in it. */
function writeTargets(seg, cwd) {
  const name = base(seg.argv[0]);
  const args = seg.argv.slice(1).filter((t) => t && !t.startsWith('-'));
  const here = cwd === null ? [] : ['.'];
  const out = [...seg.redirects];
  if (['tee', 'touch', 'truncate', 'rm', 'rmdir', 'mv', 'unlink', 'shred'].includes(name)) out.push(...args);
  else if (['chmod', 'chown', 'chgrp', 'chflags', 'xattr', 'setfacl'].includes(name)) out.push(...args.slice(1));
  else if (['cp', 'install', 'rsync', 'ln', 'ditto', 'scp'].includes(name) && args.length > 1) out.push(args.at(-1));
  else if ((name === 'sed' || name === 'perl' || name === 'ruby' || name === 'awk' || name === 'gawk') && seg.argv.some((t) => /^-[a-zA-Z]*i/.test(t) || /^--in-place/.test(t) || t === 'inplace')) out.push(...args.slice(1));
  else if (name === 'dd') out.push(...seg.argv.filter((t) => t.startsWith('of=')).map((t) => t.slice(3)));
  else if (name === 'sort') out.push(...[flag(seg.argv, '-o', '--output')].filter((t) => t !== undefined));
  else if (name === 'uniq' && args.length > 1) out.push(args[1]);
  else if (name === 'tree') out.push(...[flag(seg.argv, '-o')].filter((t) => t !== undefined));
  else if (name === 'find') {
    const roots = []; for (const t of seg.argv.slice(1)) { if (t.startsWith('-') || t === '(' || t === '!') break; roots.push(t); }
    if (seg.argv.some((t) => /^-(delete|exec|execdir|ok|okdir)$/.test(t))) out.push(...(roots.length ? roots : here));
    seg.argv.forEach((t, i) => { if (/^-(fprint|fprint0|fprintf|fls)$/.test(t) && seg.argv[i + 1]) out.push(seg.argv[i + 1]); });
  } else if (name === 'tar' || name === 'bsdtar') { if (seg.argv.slice(1).some((t) => /^-{0,2}[A-Za-z]*x/.test(t) || t === '--extract')) out.push(flag(seg.argv, '-C', '--directory') ?? here[0]); }
  else if (name === 'unzip' || name === '7z' || name === 'gunzip') out.push(flag(seg.argv, '-d') ?? here[0]);
  else if (name === 'curl') { const o = flag(seg.argv, '-o', '--output'); if (o !== undefined) out.push(o); if (seg.argv.some((t) => /^-[A-Za-z]*O/.test(t) || t === '--remote-name')) out.push(...here); }
  else if (name === 'wget') out.push(flag(seg.argv, '-O', '--output-document') ?? flag(seg.argv, '-P', '--directory-prefix') ?? here[0]);
  else if (name === 'patch') out.push(...here);
  else if (name === 'git') {
    const sub = args[0];
    if (GIT_REWRITES.has(sub)) { const at = seg.argv.indexOf('--'); const spec = at > 0 ? seg.argv.slice(at + 1) : sub === 'checkout' || sub === 'restore' || sub === 'clean' ? args.slice(1).filter((t) => exists(path.resolve(cwd || '.', t))) : []; out.push(...(spec.length ? spec : here)); }
  }
  return out.filter((t) => t !== undefined && t !== '' && !/^&?\d+$/.test(t) && !t.startsWith('/dev/'));
}

const officialDoc = (text, cfg) => (cfg.safety.official_doc_hosts || []).some((h) => text.includes(`//${h}/`) || text.includes(`//${h} `) || text.endsWith(`//${h}`));

/** True when a path inside the workspace is protected state (the write guard's own answer, whatever the role). */
function isProtected(abs, ctx) {
  const r = path.relative(ctx.root, abs);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) return false;
  return checkWrite(abs, { cfg: ctx.cfg, root: ctx.root, agent: 'builder', guardsOff: true, stages: [], activeStages: [] }).decision === 'deny';
}

/** Does this command only read? Some "read" commands have a way to write or to run something. */
function onlyReads(seg) {
  const name = base(seg.argv[0]);
  if (name === 'git') { const sub = seg.argv.slice(1).find((t) => !t.startsWith('-')); return GIT_READS.has(sub) && !seg.argv.includes('-c') && !seg.argv.some((t) => /^--output/.test(t)); }
  if (name === 'sed') return !seg.argv.some((t) => /^-[a-zA-Z]*i/.test(t) || /^--in-place/.test(t)) && !/(^|[;{}\s])[0-9,$]*\s*[we]\s/.test(seg.argv.slice(1).filter((t) => !t.startsWith('-'))[0] || '');
  if (name === 'yq') return !seg.argv.some((t) => /^-[a-zA-Z]*i/.test(t) || t === '--inplace');
  if (/^python3?$/.test(name)) { const w = seg.argv.slice(1); return w[0] === '-m' && w[1] === 'json.tool' && w.slice(2).filter((t) => !t.startsWith('-')).length === 1; } // prints one file
  if (name === 'bat') return !seg.argv.some((t) => /^--pager/.test(t));
  if (!READ_ONLY.has(name)) return false;
  if (name === 'find') return !seg.argv.some((t) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(t));
  if (name === 'awk') return !/system\s*\(|getline|(print|printf)\b[^;}\n]*(>|\|)|\|\s*"|"\s*\||-i\s+inplace|close\s*\(/.test(seg.raw);
  if (name === 'sort') return flag(seg.argv, '-o', '--output') === undefined;
  if (name === 'uniq') return seg.argv.slice(1).filter((t) => !t.startsWith('-')).length < 2;
  if (name === 'tree') return flag(seg.argv, '-o') === undefined;
  return true;
}

/** A command that names protected state must be a pure read. */
function protectedWrite(seg, cfg, cwd, root, ctx) {
  const name = base(seg.argv[0]);
  if (isEngine(seg.argv[0])) return null;
  // A glob, a brace list, quotes or a link can name protected state without spelling it: every word is resolved to the place it leads to.
  const spelled = [seg.raw, seg.argv.join(' ')];
  let pathHit = null;
  let words = [...seg.argv.slice(1), ...seg.redirects].flatMap(pieces).filter((x) => x && !/^-/.test(x) && !/[`]|\$\(/.test(x) && x.length < 2048);
  if (['cp', 'rsync', 'install', 'ditto', 'scp'].includes(name) && !seg.argv.includes('--delete')) words = [...words.slice(-1), ...seg.redirects]; // only where it writes to
  for (const t of words) {
    if (cwd === null && !/^(~|\/)/.test(t)) continue;
    for (const abs of expandWord(t, cwd || root)) {
      for (const p of new Set([abs, path.join(root, path.relative(realDeep(root), realDeep(abs)))])) {
        if (isProtected(p, ctx)) pathHit ??= path.relative(root, p).split(path.sep).join('/');
      }
    }
  }
  // A command that is not a read, run from inside a protected folder, changes it whatever it names.
  if (cwd && isProtected(path.join(cwd, 'x'), ctx) && !onlyReads(seg)) return `Configuration, engine state, evidence, backups and generated agent files are written only by the engine or the human (blocked: "${name}" run inside ${path.relative(root, cwd)}).`;
  const text = fold(` ${spelled.join(' ')} `);
  const segment = /vault\/tickets\/[^\s'"]*\/(evidence|backup)(\/|[\s'"]|$)/.exec(text)?.[0];
  const hit = pathHit || segment || PROTECTED_FRAGMENTS.find((f) => text.includes(f)) || seg.redirects.find((r) => (cfg.safety.protected_paths || []).some((g) => matchGlob(g, r.replace(/^\.\//, ''), { nocase: FOLDS })));
  if (!hit) return null;
  if (['cp', 'rsync', 'install', 'ditto', 'scp'].includes(name) && !pathHit && !seg.redirects.length) return null; // it only reads from there
  if (onlyReads(seg) && !seg.redirects.some((r) => expandWord(r, cwd || root).some((abs) => isProtected(abs, ctx)))) return null;
  return `Configuration, engine state, evidence, backups and generated agent files are written only by the engine or the human (blocked: "${name}" touching ${String(hit).trim()}).`;
}

function checkScriptFile(file, from, ctx, { shell = false } = {}) {
  const p = path.resolve(from, String(file).replace(/^~(?=\/|$)/, os.homedir()));
  let st;
  try { st = fs.statSync(p); } catch { return null; }
  if (!st.isFile()) return null;
  if (inEngine(p)) return deny(`${ENGINE_ONLY} (blocked: ${file})`);
  if (st.size > 5_000_000) return ctx.guardsOff ? null : deny(`Script ${file} is too large to be checked before it runs.`);
  let text;
  try { text = readText(p); } catch { return deny(`Script ${file} cannot be read, so it cannot be checked before it runs.`); }
  if (text.includes('\u0000')) return null; // a compiled program: the name rules above are what applies
  const bang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
  const runner = bang ? base(bang[1] === '/usr/bin/env' || base(bang[1]) === 'env' ? bang[2] || '' : bang[1]) : '';
  if (shell || /\.(sh|bash|zsh)$/.test(file) || SHELLS.includes(runner) || (!bang && !/\.(m?[jt]s|cjs|py|rb|pl|php|json|md|txt|ya?ml|xml|cls|apex|soql|csv)$/i.test(file) && (st.mode & 0o111))) {
    const r = checkBash(text.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'), { ...ctx, cwd: ctx.cwd });
    return r.decision === 'deny' ? deny(`Script ${file}: ${r.reason}`) : null;
  }
  if (namesEngine(text, [path.dirname(p), from])) return deny(`Script ${file} loads the engine's own program files. ${ENGINE_ONLY}`);
  if (TALKS_TO_SALESFORCE.test(text) && ctx.guardsOff) {
    if (namesProduction(text, ctx.cfg)) return deny(`Script ${file} starts the Salesforce CLI and names the production org. Production is never reached from a script.`);
  } else if (TALKS_TO_SALESFORCE.test(text)) {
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
  if ((seg.original || argv).slice(1).some((t) => /[$`]/.test(t))) return deny('sf commands may not contain variables or substitutions. Write every value literally, including the org alias.');
  // {a,b} and {1..3} are rewritten by the shell into other words. (A word with a space in it was quoted and is left alone.)
  if ((seg.original || argv).slice(1).some((t) => !/\s/.test(t) && /\{[^{}\s]*(,|\.\.)[^{}\s]*\}/.test(t))) return deny('sf commands may not contain a pattern in braces. Write every value literally, including the org alias.');
  // Flags read from files in a folder are flags nobody can check here (--flags-dir, CLI 2.159: dist/hooks/preparse.js).
  if (argv.some((t) => /^--flags-dir(=|$)/.test(t))) return deny('sf --flags-dir takes flags from files, so the command cannot be read. Write every flag in the command.');
  if (seg.viaXargs) return deny('sf may not be run through xargs.');
  // The CLI reads its command from the first words; a flag in front of them is not a command it knows (@oclif/core lib/help/util.js in CLI 2.159). The guard does not guess what would run.
  if (!words.length) return argv.slice(1).every((t) => ['--version', '-v', '--help', '-h', '--json'].includes(t)) ? allow() : deny('Write the sf command first and its flags after it.');
  if (words[0] === 'doctor' && argv.some((t) => t === '--create-issue' || t === '-i')) return deny('"sf doctor --create-issue" opens a new public issue with details of this computer. That is a human step.');
  for (const [prefix, why] of ALWAYS_DENY) if (startsWith(words, prefix)) return deny(why);
  // -v is the dev hub on most commands; on "apex run test" it asks for detailed coverage (plugin-apex).
  if (flag(argv, '-u', '--targetusername', '--target-dev-hub', ...(words[0] === 'apex' ? [] : ['-v'])) !== undefined) return deny('Use --target-org <alias> with an alias from orgs.yaml.');
  // A command that works on local files is local only as long as it names no org (sf project generate manifest --from-org <org> reads that org).
  // (The legacy scanner uses -o for its output file, so the short flag does not count there.) Source: the flag lists of the installed CLI 2.159.
  const named = flag(argv, '--target-org', '--from-org', '--source-org') ?? (words[0] === 'scanner' ? undefined : flag(argv, '-o'));
  if (LOCAL_ONLY.some((p) => startsWith(words, p)) && named === undefined) return allow();
  if (startsWith(words, ['org', 'list']) && words.length === 2 && !argv.includes('--verbose') && !argv.includes('--clean')) return allow();
  if (startsWith(words, ['org', 'list']) && argv.includes('--clean')) return deny('"sf org list --clean" removes logins. That is a human step.');

  // One command, one org. The CLI refuses a flag given twice; the guard does not leave that to the CLI.
  if (argv.filter((t) => /^(--target-org|--from-org|--source-org)(=|$)/.test(t) || /^-o./.test(t) || t === '-o').length > 1) return deny('Name one org, once. This command names an org more than once.');
  const alias = named;
  if (!alias) return deny('State the org explicitly with --target-org <alias>. Orgtomo never relies on a default org.');
  const o = orgByAlias(cfg, alias);
  if (!o) return deny(`Org "${alias}" is not in orgs.yaml. Only configured orgs may be used.`);
  if (isProduction(o)) {
    return deny(`"${o.name}" is production. It is read-only and reachable only through "orgtomo org query ${o.name} ..." and "orgtomo org retrieve ${o.name} ..." (masked, recorded).`);
  }
  const is = (...p) => startsWith(words, p);
  // A command that writes data, runs Apex or runs tests in the org is let through only when the org itself answers, now, that it is
  // the sandbox it is taken for: the same question the engine asks before its own writes. The hook gives the way to ask (ctx.live);
  // without it (a direct call of this function) only the role in orgs.yaml is known.
  const liveVerb = is('apex', 'run', 'test') || is('apex', 'test') || is('logic', 'run', 'test') || is('flow', 'run', 'test') ? 'test-run'
    : is('apex', 'run') ? 'apex-run'
      : is('data', 'create') || is('data', 'update') || is('data', 'upsert') || is('data', 'import') || is('data', 'delete', 'record') || is('org', 'assign') ? 'data-write' : null;
  const askOrg = () => { const why = liveVerb && typeof ctx.live === 'function' ? ctx.live(o.name, liveVerb) : null; return why ? deny(why) : allow(); };
  if (ctx.guardsOff) return askOrg();
  if (LOCAL_ONLY.some((p) => startsWith(words, p))) return allow(); // a local command that reads a sandbox it names

  // Reads
  if (is('data', 'query') || is('data', 'search') || is('data', 'get')) {
    if (cfg.safety.mask?.mask_sandbox_reads !== false) return deny(`Sandbox reads are masked. Use: orgtomo org query ${o.name} "<SOQL>" --ticket <KEY>`);
    return allow();
  }
  if (is('project', 'retrieve') || is('project', 'deploy', 'report') || is('project', 'deploy', 'preview') || is('org', 'list') || is('sobject') || is('schema')
    || is('apex', 'get') || is('apex', 'list') || is('apex', 'tail') || is('data', 'resume') || is('limits') || is('org', 'list', 'metadata')) return allow();
  if (is('apex', 'run', 'test') || is('apex', 'test') || is('logic', 'run', 'test') || is('flow', 'run', 'test')) return askOrg();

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
      // what cannot be read as one file cannot be checked, so it does not run (a folder, a device, something too large to be a script)
      let st = null;
      try { st = fs.statSync(p); } catch { /* treated as not readable below */ }
      if (!st || !st.isFile() || st.size > 5_000_000) return deny(`${f} is not a file that can be checked before it runs (a folder, or larger than 5 MB). Name the script or data file itself.`);
      text += '\n' + readText(p);
    }
    const findings = scanText(text, cfg.safety);
    if (findings.length) return deny(`Data guard: ${describeFindings(findings)}`);
    const gate = emailGate(root, cfg, o);
    if (!gate.ok) return deny(gate.reason);
    return askOrg();
  }
  const extra = (cfg.safety.sf_allow_extra || []).some((g) => matchGlob(g, `sf ${words.join(' ')}`) || matchGlob(g, `sf ${words.join(' ')} *`));
  if (extra) return allow();
  return deny(`"sf ${words.join(' ')}" is not on the allowed list for agents. If it is safe for your build org, add it to safety.yaml under sf_allow_extra.`);
}
