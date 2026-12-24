// Shell command analysis for the policy guard. It does not execute anything.
// The goal is to see every simple command inside a compound line and to
// notice constructs that hide what will really run.
//
// What it reads: quotes ('..', "..", $'..'), backslashes and line
// continuations, comments, here-documents and here-strings, redirects with
// their targets, pipes, lists (; && || &), groups and subshells ({ } ( )),
// shell keywords in front of a command, wrappers (env, nice, sudo ...), and
// the places where a command line is given as text to another command
// (sh -c, eval, env -S, watch, ssh, su -c, find -exec, xargs, git -c alias).
// What it cannot read is marked: "dynamic" (the shell builds part of the
// command), "opaque" (a shell is given text that only exists at run time) and
// "problems" (the text does not parse). The guard denies the last two.

const WRAPPERS = new Set(['sudo', 'command', 'env', 'time', 'nohup', 'exec', 'nice', 'stdbuf', 'npx', 'pnpm', 'yarn', 'bunx', 'builtin', 'doas']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
/** Words of the shell language that can stand in front of a command. */
const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'coproc']);
/** Commands that run the command line they are given as one piece of text. */
const TEXT_RUNNERS = new Set(['ssh', 'parallel', 'expect', 'su', 'script', 'flock', 'caffeinate', 'arch', 'setsid', 'ionice', 'chrt', 'taskset', 'unbuffer']);
const MAX_LENGTH = 200_000;

/** The text of a $'..' string: backslash escapes replaced by what they stand for. */
function ansiC(body) {
  return body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|.)/gs, (m, e) => {
    if (e[0] === 'x' || e[0] === 'u') return String.fromCodePoint(parseInt(e.slice(1), 16));
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return { n: '\n', t: '\t', r: '\r', a: '', b: '', e: '\x1b', f: '', v: '' }[e] ?? e;
  });
}

/** Same length as the input, with everything inside quotes replaced by spaces. */
const blankQuoted = (s) => s.replace(/\$?'[^']*'|"(?:[^"\\]|\\.)*"/g, (m) => ' '.repeat(m.length));
/** Where a comment starts in one line (a # at the start of a word, outside quotes), or -1. */
function commentAt(line) {
  const blank = blankQuoted(line);
  for (let i = 0; i < blank.length; i++) if (blank[i] === '#' && (i === 0 || /[\s;&|(){}]/.test(blank[i - 1]))) return i;
  return -1;
}

/**
 * Split a command line into simple commands.
 * @param {string} command
 * @returns {{ segments: {argv: string[], env: Record<string,string>, redirects: string[], inputs: string[], piped: boolean, wrapped: boolean, raw: string}[], dynamic: boolean, opaque: boolean, problems: string[], scripts: string[], sourced: string[], heredocs: object[], text: string }}
 *   inputs: files a command reads on standard input (`< file`). piped: its standard input is the output of the command before it.
 *   wrapped: the command stood behind a keyword or another command (env, nice, find -exec ...), so its first word is not the first word of the text.
 */
export function analyze(command, depth = 0) {
  const result = { segments: [], dynamic: false, opaque: false, problems: [], scripts: [], sourced: [], heredocs: [], text: String(command ?? '') };
  if (depth > 4) { result.problems.push('nested shells too deep'); return result; }
  if (result.text.length > MAX_LENGTH) { result.problems.push('the command is too long to be checked'); return result; }
  const pre = stripHeredocs(result.text.replace(/\\\r?\n/g, '')); // a backslash at the end of a line joins it with the next
  result.heredocs = pre.heredocs;
  result.problems.push(...pre.problems);
  command = pre.text.split('\n').map((l) => { const at = commentAt(l); return at < 0 ? l : l.slice(0, at); }).join('\n');
  result.text = command;
  if (/`|\$\(|<\(|>\(/.test(command.replace(/'[^']*'/g, "''"))) result.dynamic = true;
  // An unquoted here-document is expanded by the shell, so substitutions inside it run.
  if (pre.heredocs.some((h) => !h.quoted && /`|\$\(/.test(h.body))) result.dynamic = true;
  if (pre.heredocs.length) result.heredoc = true;

  let argv = [];
  let redirects = [];
  let inputs = [];
  let cur = '';
  let has = false;
  let rawStart = 0;
  let piped = false;
  let pending = null; // the next word is the target of a redirect: 'out', 'in' or 'drop'
  const pushTok = () => {
    if (!has) return;
    if (pending === 'out') redirects.push(cur); else if (pending === 'in') inputs.push(cur); else if (!pending) argv.push(cur);
    pending = null; cur = ''; has = false;
  };
  const endSeg = (i, pipe = false) => {
    pushTok();
    pending = null;
    if (argv.length || redirects.length) for (const seg of finish(argv, redirects, command.slice(rawStart, i).trim(), result, depth)) result.segments.push({ inputs, piped, ...seg });
    argv = []; redirects = []; inputs = []; rawStart = i + 1; piped = pipe;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && i + 1 < command.length) { cur += command[++i]; has = true; continue; }
    if (c === '$' && command[i + 1] === "'") {
      let j = i + 2; let body = '';
      while (j < command.length && command[j] !== "'") { if (command[j] === '\\' && j + 1 < command.length) body += command[j++]; body += command[j++]; }
      if (j >= command.length) { result.problems.push('unterminated quote'); break; }
      cur += ansiC(body); has = true; i = j; continue;
    }
    if (c === "'") {
      const j = command.indexOf("'", i + 1);
      if (j < 0) { result.problems.push('unterminated quote'); break; }
      cur += command.slice(i + 1, j); has = true; i = j; continue;
    }
    if (c === '"') {
      let j = i + 1; let s = '';
      while (j < command.length && command[j] !== '"') { if (command[j] === '\\' && j + 1 < command.length) j++; s += command[j++]; }
      if (j >= command.length) { result.problems.push('unterminated quote'); break; }
      cur += s; has = true; i = j; continue;
    }
    if (c === '\n' || c === ';') { endSeg(i); continue; }
    // A subshell or a command substitution: what is inside is a command of its own.
    if (c === '(' || c === ')') {
      if (c === '(' && cur.endsWith('$')) cur = cur.slice(0, -1);
      if (c === '(' && (command[i - 1] === '<' || command[i - 1] === '>') && argv.some((t) => SHELLS.has(base(t)))) result.opaque = true; // a shell fed by a process substitution
      endSeg(i); continue;
    }
    if (c === '>' || c === '<' || (c === '&' && command[i + 1] === '>')) {
      if (has && /^\d+$/.test(cur) && !pending) { cur = ''; has = false; } // a file descriptor number in front of the operator
      pushTok();
      let j = i; while (j < command.length && '<>&'.includes(command[j])) j++;
      let op = command.slice(i, j);
      if (command[j] === '|' && op.endsWith('>')) { j++; op += '|'; }
      if (op === '<<<') {
        // A here-string: the text after it is the standard input of the command, like the body of a here-document.
        while (command[j] === ' ' || command[j] === '\t') j++;
        const q = command[j] === "'" || command[j] === '"' ? command[j] : null;
        let k = j + (q ? 1 : 0); let body = '';
        while (k < command.length && (q ? command[k] !== q : !/[\s;&|]/.test(command[k]))) { if (q === '"' && command[k] === '\\' && k + 1 < command.length) k++; body += command[k++]; }
        if (q && k >= command.length) { result.problems.push('unterminated quote'); break; }
        result.heredocs.push({ tag: '<<<', quoted: q === "'", body });
        if (q !== "'" && /`|\$\(/.test(body)) result.dynamic = true;
        if (q !== "'" && /^\s*(\$\(|`|\$\{?[A-Za-z_])/.test(body)) result.opaque = true;
        i = q ? k : k - 1; continue;
      }
      if (/[<>]&$/.test(op) && /[\d-]/.test(command[j] || '')) { while (/[\d-]/.test(command[j] || '')) j++; i = j - 1; continue; } // 2>&1: one descriptor to another, no file
      pending = op.startsWith('<<') ? 'drop' : op.includes('>') ? 'out' : 'in';
      i = j - 1; continue;
    }
    if (c === '&' || c === '|') {
      if (command[i + 1] === c) { endSeg(i); i++; rawStart = i + 1; continue; }
      endSeg(i, c === '|'); continue;
    }
    if (/\s/.test(c)) { pushTok(); continue; }
    cur += c; has = true;
  }
  endSeg(command.length);
  return result;
}

/** A command line given as text to another command: its commands are judged as commands. */
function nested(text, result, depth, { wrapped = true } = {}) {
  const t = String(text || '');
  if (!t.trim()) return [];
  // Text that is itself a substitution or a variable exists only at run time.
  if (/^\s*(\$\(|`|\$\{?[A-Za-z_@*0-9])/.test(t)) result.opaque = true;
  const inner = analyze(t, depth + 1);
  result.problems.push(...inner.problems);
  result.dynamic ||= inner.dynamic;
  result.opaque ||= inner.opaque;
  result.scripts.push(...inner.scripts);
  result.sourced.push(...inner.sourced);
  result.heredocs.push(...inner.heredocs);
  return inner.segments.map((s) => ({ ...s, wrapped: s.wrapped || wrapped }));
}

/**
 * One simple command, and the commands it starts in turn.
 * @returns {object[]} the command itself first, then the commands found inside it
 */
function finish(argv, redirects, raw, result, depth, { wrapped = false } = {}) {
  const env = {};
  const more = [];
  const a = [...argv];
  let behind = wrapped;
  for (;;) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(a[0] || '');
    if (m) { env[m[1]] = m[2]; a.shift(); continue; }
    if (KEYWORDS.has(a[0])) { a.shift(); continue; } // a keyword does not hide the command: it still comes first
    if (WRAPPERS.has(base(a[0])) && a.length > 1) {
      const w = base(a.shift());
      behind = true;
      while (a[0]?.startsWith('-')) {
        const f = a.shift();
        // env -S "<command line>": the text is split and run.
        if (w === 'env' && (f === '-S' || f === '--split-string')) more.push(...nested(a.shift(), result, depth));
        else if (w === 'env' && /^(-S|--split-string=)/.test(f)) more.push(...nested(f.replace(/^(-S|--split-string=)/, ''), result, depth));
      }
      continue;
    }
    break;
  }
  const name = base(a[0]);
  // A shell that is given a command line with -c, wherever in the command it stands (bash -c .., timeout 60 sh -c .., find . -exec sh -c ..).
  const hasC = (from) => a.findIndex((t, k) => k > from && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
  for (let i = 0; i < a.length; i++) {
    if (!SHELLS.has(base(a[i]))) continue;
    const ci = hasC(i);
    if (ci >= 0 && a[ci + 1] !== undefined) { more.push(...nested(a[ci + 1], result, depth, { wrapped: i > 0 || behind })); break; }
  }
  if (SHELLS.has(name) && hasC(0) < 0) {
    // The script a shell runs: the first word that is not an option or the value of one.
    let file = null;
    for (let k = 1; k < a.length; k++) {
      if (/^[-+][oO]$/.test(a[k]) || a[k] === '--rcfile' || a[k] === '--init-file') { k++; continue; }
      if (a[k] === '--') { file = a[k + 1] ?? null; break; }
      if (a[k].startsWith('-') || a[k].startsWith('+')) continue;
      file = a[k]; break;
    }
    if (file && !['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'].includes(file)) result.scripts.push(file);
    else result.dynamic = true; // a shell without a script reads its commands from standard input
  }
  if (name === 'eval') { result.dynamic = true; more.push(...nested(a.slice(1).join(' '), result, depth)); }
  if (name === 'source' || name === '.') { result.dynamic = true; if (a[1]) result.sourced.push(a[1]); }
  // Commands that take a command line as words: what they start is a command of its own.
  if (name === 'xargs' || name === 'timeout') {
    const rest = a.slice(1);
    while (rest.length && (rest[0].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(rest[0]))) { const f = rest.shift(); if ((name === 'xargs' && /^-[IiEeLnPsd]$/.test(f)) || (name === 'timeout' && /^-[sk]$/.test(f))) rest.shift(); }
    if (rest.length) more.push(...finish(rest, [], rest.join(' '), result, depth).map((s, k) => (k === 0 ? { ...s, viaXargs: name === 'xargs' } : s)));
  }
  if (name === 'find') {
    for (let k = 1; k < a.length; k++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(a[k])) continue;
      const end = a.findIndex((t, n) => n > k && (t === ';' || t === '+'));
      const cmd = a.slice(k + 1, end < 0 ? a.length : end).filter((t) => t !== '{}');
      if (cmd.length) more.push(...finish(cmd, [], cmd.join(' '), result, depth, { wrapped: true }));
    }
  }
  // Commands that take a command line as one piece of text.
  if (name === 'watch') { const rest = a.slice(1); while (rest[0]?.startsWith('-')) { if (/^-n$/.test(rest.shift())) rest.shift(); } more.push(...nested(rest.join(' '), result, depth)); }
  if (TEXT_RUNNERS.has(name)) for (const t of a.slice(1)) if (/\s/.test(t.trim())) more.push(...nested(t.replace(/^spawn\s+/, ''), result, depth));
  if (name === 'git') {
    for (let k = 1; k < a.length - 1; k++) {
      if (a[k] !== '-c') continue;
      const m = /^([A-Za-z0-9.*_-]+)=(.*)$/s.exec(a[k + 1]);
      if (m && /^(alias\.|core\.(pager|editor|sshcommand|fsmonitor)$|pager\.|sequence\.editor$|diff\.external$|credential\.helper$)/i.test(m[1])) more.push(...nested(m[2].replace(/^!/, ''), result, depth));
    }
  }
  if (name === 'man') { const k = a.findIndex((t) => t === '-P' || t === '--pager'); if (k > 0 && a[k + 1]) more.push(...nested(a[k + 1], result, depth)); }
  return [{ argv: a, env, redirects, raw, wrapped: behind }, ...more.map((s) => ({ inputs: [], piped: false, ...s }))];
}

export const base = (p) => (p || '').split('/').pop();

/**
 * Take here-document bodies out of a command. A body is input for the command
 * on the line above it; it is never a command itself. A quoted delimiter
 * (<<'EOF') means the shell passes the body through untouched.
 * @returns {{text: string, heredocs: {tag: string, quoted: boolean, body: string}[], problems: string[]}}
 */
export function stripHeredocs(command) {
  const lines = String(command).split('\n');
  const out = [];
  const heredocs = [];
  const problems = [];
  const TAG = '[A-Za-z_][A-Za-z0-9_.-]*';
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    // Only an operator outside quotes, outside a comment and outside arithmetic starts a here-document. The delimiter may itself be quoted.
    const cut = commentAt(lines[i]);
    const blank = blankQuoted(lines[i]).replace(/\$\(\(.*?\)\)/g, (m) => ' '.repeat(m.length));
    const real = [...lines[i].matchAll(new RegExp(`(?<!<)<<(?!<)(-?)\\s*(?:'(${TAG})'|"(${TAG})"|(${TAG}))`, 'g'))]
      .filter((m) => blank.slice(m.index, m.index + 2) === '<<' && (cut < 0 || m.index < cut));
    for (const m of real) {
      const tag = m[2] || m[3] || m[4];
      const body = [];
      let closed = false;
      while (++i < lines.length) {
        if ((m[1] ? lines[i].replace(/^\t+/, '') : lines[i]) === tag) { closed = true; break; }
        body.push(lines[i]);
      }
      if (!closed) problems.push('unterminated here-document');
      heredocs.push({ tag, quoted: Boolean(m[2] || m[3]), body: body.join('\n') });
    }
  }
  return { text: out.join('\n'), heredocs, problems };
}

/** Read `--flag value`, `--flag=value`, `-f value` or `-fvalue` from argv. Returns undefined when absent. */
export function flag(argv, ...names) {
  for (let i = 0; i < argv.length; i++) {
    for (const n of names) {
      if (argv[i] === n) return argv[i + 1] ?? '';
      if (argv[i].startsWith(n + '=')) return argv[i].slice(n.length + 1);
      if (/^-[A-Za-z]$/.test(n) && argv[i].startsWith(n) && argv[i].length > 2 && !argv[i].startsWith('--')) return argv[i].slice(2); // -oalias, as the CLI reads it
    }
  }
  return undefined;
}
/** All values of a repeatable flag. */
export function flags(argv, ...names) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    for (const n of names) {
      if (argv[i] === n) {
        let j = i + 1;
        while (j < argv.length && !argv[j].startsWith('-')) out.push(argv[j++]);
      } else if (argv[i].startsWith(n + '=')) out.push(argv[i].slice(n.length + 1));
      else if (/^-[A-Za-z]$/.test(n) && argv[i].startsWith(n) && argv[i].length > 2 && !argv[i].startsWith('--')) out.push(argv[i].slice(2));
    }
  }
  return out;
}
/** Leading words before the first flag: `sf data query -q x` -> ['data','query']. */
export const topic = (argv) => {
  const out = [];
  for (const t of argv.slice(1)) { if (t.startsWith('-')) break; out.push(t); }
  return out;
};
