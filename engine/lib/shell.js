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
const TEXT_RUNNERS = new Set(['ssh', 'parallel', 'expect', 'su', 'script', 'flock', 'caffeinate', 'arch', 'setsid', 'ionice', 'chrt', 'taskset', 'unbuffer',
  'tmux', 'screen', 'zellij', 'nix-shell', 'runuser', 'systemd-run', 'entr', 'watchexec', 'chroot']);
/** Options whose value is a command line, for the commands that have them (tar --to-command=, rsync -e, ssh -o ProxyCommand=, sort --compress-program= ...). */
const COMMAND_OPTION = /^--(to-command|checkpoint-action|use-compress-program|rsh|rsync-path|compress-program|filter|run|command|exec|eval|call|cmd|pager|shell-command|shell)=(.*)$/s;
const COMMAND_OPTION_NEXT = { tar: ['--to-command', '--use-compress-program', '-I'], bsdtar: ['--use-compress-program'], rsync: ['-e', '--rsh', '--rsync-path'], sort: ['--compress-program'], split: ['--filter'], 'nix-shell': ['--run', '--command'], entr: ['-s'], gdb: ['-ex', '--eval-command'], lldb: ['-o', '--one-line'], dc: ['-e'], psql: ['-c', '--command'], mysql: ['-e', '--execute'] };
/** What comes before the command in such a text: "!cmd", ":!cmd", "shell cmd", "\\! cmd", "exec=cmd" ... */
const afterPrefix = (t) => String(t).replace(/^\s*(:?!|\\!|\||exec=|shell\s+|system\s+|platform\s+shell\s+|spawn\s+)\s*/, '');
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

/** Index of the parenthesis that closes the one at `open`, or -1. Quotes, escapes and substitutions inside are skipped. */
function matchParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { i++; continue; }
    if (c === '$' && s[i + 1] === "'") { i += 2; while (i < s.length && s[i] !== "'") { if (s[i] === '\\') i++; i++; } if (i >= s.length) return -1; continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); if (j < 0) return -1; i = j; continue; }
    if (c === '"') { const j = closeQuote(s, i); if (j < 0) return -1; i = j; continue; }
    if (c === '`') { const j = closeTick(s, i); if (j < 0) return -1; i = j; continue; }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}
/** Index of the double quote that closes the one at `open`, or -1. A substitution inside it may hold quotes of its own. */
function closeQuote(s, open) {
  for (let i = open + 1; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { i++; continue; }
    if (c === '"') return i;
    if (c === '$' && s[i + 1] === '(') { const j = matchParen(s, i + 1); if (j < 0) return -1; i = j; continue; }
    if (c === '`') { const j = closeTick(s, i); if (j < 0) return -1; i = j; }
  }
  return -1;
}
/** Index of the backtick that closes the one at `open`, or -1. */
function closeTick(s, open) {
  for (let i = open + 1; i < s.length; i++) { if (s[i] === '\\') { i++; continue; } if (s[i] === '`') return i; }
  return -1;
}
/** The command lines of every substitution in text the shell expands (a double-quoted string, an unquoted here-document). */
function substitutions(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '$' && text[i + 1] === '(') { const j = matchParen(text, i + 1); if (j < 0) return { out, bad: true }; out.push(text.slice(i + 2, j)); i = j; continue; }
    if (c === '`') { const j = closeTick(text, i); if (j < 0) return { out, bad: true }; out.push(text.slice(i + 1, j).replace(/\\([`\\$])/g, '$1')); i = j; }
  }
  return { out, bad: false };
}

/**
 * Split a command line into simple commands.
 * @param {string} command
 * @returns {{ segments: {argv: string[], env: Record<string,string>, redirects: string[], inputs: string[], piped: boolean, wrapped: boolean, background: boolean, scope: number[], feeder: object|null, raw: string}[], dynamic: boolean, opaque: boolean, problems: string[], scripts: string[], sourced: string[], heredocs: object[], text: string }}
 *   inputs: files a command reads on standard input (`< file`). piped: its standard input is the output of `feeder`, the command before it.
 *   wrapped: the command stood behind another command (env, nice, find -exec ...), so its first word is not the first word of the text.
 *   here: the here-documents and here-strings given to the command on standard input.
 *   scope: the subshells the command runs in, outermost first. A "cd" or a variable set in a subshell or a substitution ends with it.
 *   A substitution ($(..), backticks, <(..)) stays in its word as it was written, and its own commands are listed before the command that uses it.
 */
export function analyze(command, depth = 0, { lenient = false } = {}) {
  const result = { segments: [], dynamic: false, opaque: false, problems: [], scripts: [], sourced: [], heredocs: [], text: String(command ?? '') };
  if (depth > 5) { result.problems.push('nested shells too deep'); return result; }
  if (result.text.length > MAX_LENGTH) { result.problems.push('the command is too long to be checked'); return result; }
  const pre = stripHeredocs(result.text.replace(/\\\r?\n/g, ''), { lenient: depth > 0 }); // a backslash at the end of a line joins it with the next
  result.heredocs = pre.heredocs;
  result.problems.push(...pre.problems);
  command = pre.text;
  if (/`|\$\(|<\(|>\(/.test(command.replace(/'[^']*'/g, "''"))) result.dynamic = true;
  // An unquoted here-document is expanded by the shell, so substitutions inside it run.
  if (pre.heredocs.some((h) => !h.quoted && /`|\$\(/.test(h.body))) result.dynamic = true;
  if (pre.heredocs.length) result.heredoc = true;

  let argv = [];
  let redirects = [];
  let inputs = [];
  let subs = [];
  let cur = '';
  let has = false;
  let rawStart = 0;
  let piped = false;
  let lastTop = null;
  let pending = null; // the next word is the target of a redirect: 'out', 'in' or 'drop'
  let here = []; // the here-documents and here-strings of the command being read
  let nextDoc = 0;
  let gid = 0;
  const scope = [];
  const cuts = [];
  /** A substitution: its commands run first, in a shell of their own. */
  const sub = (inner, into = subs) => {
    result.dynamic = true;
    // $(( 1 + 2 )) is arithmetic, not a command. Only what clearly is arithmetic is read that way.
    if (/^\([^;'"`]*\)$/s.test(inner) && !/[A-Za-z_]\w*\s+[-\w./~]/.test(inner)) { for (const t of substitutions(inner).out) sub(t, into); return; }
    const id = ++gid;
    for (const s of nested(inner, result, depth, { wrapped: false, isText: false })) into.push({ ...s, scope: [...scope, id, ...(s.scope || [])] });
  };
  for (const h of pre.heredocs) {
    if (h.quoted) continue;
    const found = substitutions(h.body);
    if (found.bad) result.problems.push('unterminated substitution in a here-document');
    for (const t of found.out) sub(t, result.segments);
  }
  const inTest = () => argv.includes('[[') && !argv.includes(']]');
  const pushTok = () => {
    if (!has) return;
    if (pending === 'out') redirects.push(cur); else if (pending === 'in') inputs.push(cur); else if (!pending) argv.push(cur);
    pending = null; cur = ''; has = false;
  };
  const endSeg = (i, pipe = false, background = false) => {
    pushTok();
    pending = null;
    result.segments.push(...subs);
    subs = [];
    if (argv.length || redirects.length) {
      const out = finish(argv, redirects, command.slice(rawStart, i).trim(), result, depth);
      const child = out.length > 1 ? ++gid : 0;
      const top = { inputs, piped, background, here, feeder: piped ? lastTop : null, ...out[0], scope: [...scope] };
      result.segments.push(top, ...out.slice(1).map((s) => ({ inputs: [], piped: false, background: false, feeder: null, ...s, scope: [...scope, child, ...(s.scope || [])] })));
      lastTop = top;
    }
    argv = []; redirects = []; inputs = []; here = []; rawStart = i + 1; piped = pipe;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && i + 1 < command.length) { cur += command[++i]; has = true; continue; }
    // A comment runs to the end of its line. It is found here, where quotes are known, so a "#" line inside a quoted text stays text.
    if (c === '#' && !has && (i === 0 || /[\s;&|(){}]/.test(command[i - 1]))) { let j = command.indexOf('\n', i); if (j < 0) j = command.length; cuts.push([i, j]); i = j - 1; continue; }
    if (c === '$' && command[i + 1] === "'") {
      let j = i + 2; let body = '';
      while (j < command.length && command[j] !== "'") { if (command[j] === '\\' && j + 1 < command.length) body += command[j++]; body += command[j++]; }
      if (j >= command.length) { result.problems.push('unterminated quote'); break; }
      cur += ansiC(body); has = true; i = j; continue;
    }
    if ((c === '$' || c === '<' || c === '>') && command[i + 1] === '(' && !inTest()) {
      const end = matchParen(command, i + 1);
      if (end < 0) { result.problems.push('unterminated substitution'); break; }
      // A shell, "source" or "eval" that is fed by a substitution runs text nobody can read here.
      if (c !== '$' && argv.some((t) => SHELLS.has(base(t)) || t === 'source' || t === '.' || t === 'eval')) result.opaque = true;
      sub(command.slice(i + 2, end));
      cur += command.slice(i, end + 1); has = true; i = end; continue;
    }
    if (c === '`') {
      const end = closeTick(command, i);
      if (end < 0) { result.problems.push('unterminated backtick'); break; }
      sub(command.slice(i + 1, end).replace(/\\([`\\$])/g, '$1'));
      cur += command.slice(i, end + 1); has = true; i = end; continue;
    }
    if (c === "'") {
      const j = command.indexOf("'", i + 1);
      if (j < 0) { result.problems.push('unterminated quote'); break; }
      cur += command.slice(i + 1, j); has = true; i = j; continue;
    }
    if (c === '"') {
      const j = closeQuote(command, i);
      if (j < 0) { result.problems.push('unterminated quote'); break; }
      const text = command.slice(i + 1, j);
      for (const t of substitutions(text).out) sub(t);
      cur += text.replace(/\\([\s\S])/g, '$1'); has = true; i = j; continue;
    }
    if (c === '\n' || c === ';') { endSeg(i); continue; }
    if (inTest() && '()<>&|'.includes(c)) { cur += c; has = true; continue; } // inside [[ .. ]] these are part of the test
    if (c === '(') {
      if (has && cur.endsWith('=')) { // an array: X=(a b c)
        const end = matchParen(command, i);
        if (end < 0) { result.problems.push('unterminated parenthesis'); break; }
        for (const t of substitutions(command.slice(i + 1, end)).out) sub(t);
        cur += command.slice(i, end + 1); i = end; continue;
      }
      if (has && command[i + 1] === ')') { endSeg(i); i++; rawStart = i + 1; continue; } // name() { ..; }: a function. Its body is judged as commands.
      // @(a|b), +(a), zsh (a|b): a pattern the guard cannot expand, so it cannot say which files the word names.
      if (has && lenient) { cur += c; continue; } // text that may not be a command line at all (an SQL statement): the parenthesis is part of the word
      if (has) { result.problems.push('a parenthesis inside a word, which is a pattern the guard cannot read'); break; }
      endSeg(i); scope.push(++gid); continue; // a subshell
    }
    if (c === ')') { endSeg(i); scope.pop(); continue; }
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
        let k; let body;
        if (q === "'") { k = command.indexOf("'", j + 1); body = k < 0 ? '' : command.slice(j + 1, k); } else if (q === '"') { k = closeQuote(command, j); body = k < 0 ? '' : command.slice(j + 1, k); } else {
          k = j;
          while (k < command.length && !/[\s;&|]/.test(command[k])) { if (command[k] === '$' && command[k + 1] === '(') { const e = matchParen(command, k + 1); if (e < 0) { k = -1; break; } k = e; } else if (command[k] === '`') { const e = closeTick(command, k); if (e < 0) { k = -1; break; } k = e; } k++; }
          body = k < 0 ? '' : command.slice(j, k);
        }
        if (k < 0) { result.problems.push('unterminated quote'); break; }
        result.heredocs.push({ tag: '<<<', quoted: q === "'", body: q === '"' ? body.replace(/\\([\s\S])/g, '$1') : body });
        here.push(result.heredocs.at(-1));
        if (q !== "'") {
          const found = substitutions(body);
          for (const t of found.out) sub(t);
          // A shell that is given text which only exists at run time.
          if (argv.some((t) => SHELLS.has(base(t))) && /^\s*(\$|`)/.test(body)) result.opaque = true;
        }
        i = q ? k : k - 1; continue;
      }
      if (/[<>]&$/.test(op) && /[\d-]/.test(command[j] || '')) { while (/[\d-]/.test(command[j] || '')) j++; i = j - 1; continue; } // 2>&1: one descriptor to another, no file
      if (op.startsWith('<<') && pre.heredocs[nextDoc]) here.push(pre.heredocs[nextDoc++]); // the body that was taken out belongs to this command
      pending = op.startsWith('<<') ? 'drop' : op.includes('>') ? 'out' : 'in';
      i = j - 1; continue;
    }
    if (c === '&' || c === '|') {
      if (command[i + 1] === c) { endSeg(i); i++; rawStart = i + 1; continue; }
      if (c === '|' && command[i + 1] === '&') { endSeg(i, true); i++; rawStart = i + 1; continue; } // |& : a pipe that carries errors too
      endSeg(i, c === '|', c === '&'); continue;
    }
    if (/\s/.test(c)) { pushTok(); continue; }
    cur += c; has = true;
  }
  endSeg(command.length);
  // The text without its comments, for the rules that read the command as text.
  result.text = cuts.length ? cuts.reduceRight((t, [from, to]) => t.slice(0, from) + t.slice(to), command) : command;
  return result;
}

/** A command line given as text to another command: its commands are judged as commands. */
function nested(text, result, depth, { wrapped = true, isText = true, lenient = false } = {}) {
  const t = String(text || '');
  if (!t.trim()) return [];
  // Text that is itself a substitution or a variable exists only at run time.
  if (isText && !lenient && /^\s*(\$\(|`|\$\{?[A-Za-z_@*0-9])/.test(t)) result.opaque = true;
  // lenient: the text is the value of an option that may hold a command line. What does not read as one is not a problem of the command around it.
  const inner = analyze(t, depth + 1, { lenient });
  if (!lenient) result.problems.push(...inner.problems);
  result.dynamic ||= inner.dynamic;
  if (!lenient) result.opaque ||= inner.opaque;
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
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=(.*)$/s.exec(a[0] || ''); // X=1, X+=1, X[0]=1
    if (m) { env[m[1]] = m[2]; a.shift(); continue; }
    if (KEYWORDS.has(a[0])) { a.shift(); continue; } // a keyword does not hide the command: it still comes first
    // function name { body }: the word "function" and the name are not a command. What follows is the first command of the body,
    // and it is judged like any other (the rest of the body are commands of their own already).
    if (a[0] === 'function' && a.length > 1) { a.splice(0, a[1] !== undefined && a[2] === '()' ? 3 : 2); continue; }
    if (WRAPPERS.has(base(a[0])) && a.length > 1) {
      const w = base(a.shift());
      behind = true;
      while (a[0]?.startsWith('-')) {
        const f = a.shift();
        // env -S "<command line>": the text is split and run.
        if (w === 'env' && (f === '-S' || f === '--split-string')) more.push(...nested(a.shift(), result, depth));
        else if (w === 'env' && /^(-S|--split-string=)/.test(f)) more.push(...nested(f.replace(/^(-S|--split-string=)/, ''), result, depth));
        // npx -c "<command line>", pnpm -c ...: the text is run by a shell.
        else if (['npx', 'pnpm', 'yarn', 'bunx'].includes(w) && (f === '-c' || f === '--call')) more.push(...nested(a.shift(), result, depth));
        else if (['npx', 'pnpm', 'yarn', 'bunx'].includes(w) && /^--call=/.test(f)) more.push(...nested(f.slice(7), result, depth));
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
  if (name === 'source' || name === '.') { result.dynamic = true; if (a[1] && /^[<>]\(|\$\(|`|^\$/.test(a[1])) result.opaque = true; else if (a[1]) result.sourced.push(a[1]); }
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
    // git commands that run a command they are given: bisect run, submodule foreach, rebase --exec, filter-branch.
    const words = a.slice(1).filter((t) => !t.startsWith('-'));
    if (words[0] === 'bisect' && words[1] === 'run') { const cmd = a.slice(a.indexOf('run') + 1); if (cmd.length) more.push(...finish(cmd, [], cmd.join(' '), result, depth, { wrapped: true })); }
    if (words[0] === 'submodule' && a.includes('foreach')) more.push(...nested(a.slice(a.indexOf('foreach') + 1).filter((t) => !t.startsWith('-')).join(' '), result, depth));
    if (words[0] === 'rebase' || words[0] === 'filter-branch') a.forEach((t, k) => { if (/^(-x|--exec|--[a-z-]+-filter)$/.test(t) && a[k + 1]) more.push(...nested(a[k + 1], result, depth)); else if (/^(--exec|--[a-z-]+-filter)=/.test(t)) more.push(...nested(t.slice(t.indexOf('=') + 1), result, depth)); });
  }
  // trap '<commands>' SIGNAL...: the text runs when the signal comes (also at EXIT). One word alone is a signal name.
  if (name === 'trap') {
    const w = a.slice(1).filter((t, k) => !(k === 0 && /^-[lp]$/.test(t)) && t !== '--');
    if (w.length >= 2 && w[0] !== '-' && w[0] !== '') more.push(...nested(w[0], result, depth));
  }
  // npm exec -c "<command line>", npm exec -- <command>, bun x <command>
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) {
    const k = a.findIndex((t, i) => i > 0 && (t === '-c' || t === '--call'));
    if (k > 0 && a[k + 1] !== undefined) more.push(...nested(a[k + 1], result, depth));
    for (const t of a) if (/^--call=/.test(t)) more.push(...nested(t.slice(7), result, depth));
    const sub = a.findIndex((t, i) => i > 0 && ['exec', 'x', 'dlx'].includes(t));
    if (sub > 0 && k < 0) { const rest = a.slice(sub + 1).filter((t) => t !== '--'); while (rest[0]?.startsWith('-')) rest.shift(); if (rest.length) more.push(...finish(rest, [], rest.join(' '), result, depth, { wrapped: true })); }
  }
  // sqlite3: ".shell <command>", ".system <command>", and output sent to "|<command>", in an argument or in the text it reads.
  if (name === 'sqlite3') for (const t of a.slice(1)) for (const m of String(t).matchAll(/\.(?:shell|system)\s+([^\n]+)|\.(?:once|output|import|excel)\s+(?:-\w+\s+)*['"]?\|\s*([^\n'"]+)/g)) more.push(...nested(m[1] || m[2], result, depth));
  // An option whose value is a command line.
  a.forEach((t, k) => {
    if (k === 0) return;
    const m = COMMAND_OPTION.exec(t);
    if (m) more.push(...nested(afterPrefix(m[2]), result, depth, { lenient: true }));
    else if ((COMMAND_OPTION_NEXT[name] || []).includes(a[k - 1])) more.push(...nested(afterPrefix(t), result, depth, { lenient: true }));
    else if ((name === 'ssh' || name === 'scp' || name === 'sftp') && /^(ProxyCommand|LocalCommand|KnownHostsCommand|RemoteCommand)=/i.test(t.replace(/^-o/, ''))) more.push(...nested(t.slice(t.indexOf('=') + 1), result, depth, { lenient: true }));
  });
  // git config <key> <value> for the keys whose value git runs as a command.
  if (name === 'git' && a.includes('config')) {
    const w = a.slice(a.indexOf('config') + 1).filter((t) => !t.startsWith('-'));
    if (w.length >= 2 && /^(alias\.|core\.(pager|editor|sshcommand|fsmonitor|hookspath)$|pager\.|sequence\.editor$|diff\.external$|credential\.helper$|filter\.|.*\.textconv$|gpg\.program$)/i.test(w[0])) more.push(...nested(w[1].replace(/^!/, ''), result, depth, { lenient: true }));
  }
  if (name === 'man') { const k = a.findIndex((t) => t === '-P' || t === '--pager'); if (k > 0 && a[k + 1]) more.push(...nested(a[k + 1], result, depth)); }
  return [{ argv: a, env, redirects, raw, wrapped: behind }, ...more.map((s) => ({ inputs: [], piped: false, ...s }))];
}

export const base = (p) => (p || '').split('/').pop();

/**
 * Take here-document bodies out of a command. A body is input for the command
 * on the line above it; it is never a command itself. A quoted delimiter
 * (<<'EOF') means the shell passes the body through untouched.
 * @param {string} command
 * @param {{lenient?: boolean}} [options] lenient: a delimiter without a body is not a problem
 * @returns {{text: string, heredocs: {tag: string, quoted: boolean, body: string}[], problems: string[]}}
 */
export function stripHeredocs(command, { lenient = false } = {}) {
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
      if (!closed && !lenient) problems.push('unterminated here-document'); // lenient: the body was already taken out by the caller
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
