// A small structural reader for Apex and JavaScript source, for the checks that
// look at what code does around a place: is this call inside a loop, inside a
// catch block, inside which method, and what kind of entry point is that method.
//
// It is not a compiler. It removes comments and string contents (so a word in a
// comment is never taken for code), matches braces, and finds blocks by their
// head. What it cannot place it leaves alone; the checks built on it report
// only what they can point at with a line number.

/**
 * The same text with comments and the inside of string literals replaced by
 * spaces. Positions and line numbers stay the same.
 */
export function stripCode(src) {
  const out = src.split('');
  const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0;
  while (i < src.length) {
    const two = src.slice(i, i + 2);
    if (two === '//') { const e = src.indexOf('\n', i); const end = e < 0 ? src.length : e; blank(i, end); i = end; } else if (two === '/*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? src.length : e + 2; blank(i, end); i = end; } else if (src[i] === "'" || src[i] === '"' || src[i] === '`') {
      const q = src[i];
      let j = i + 1;
      while (j < src.length && src[j] !== q) { if (src[j] === '\\') j += 1; j += 1; }
      blank(i + 1, Math.min(j, src.length));
      i = j + 1;
    } else i += 1;
  }
  return out.join('');
}

export const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** The index of the brace that closes the one at `open`, or -1. `code` is stripped code. */
export function closing(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth += 1;
    else if (code[i] === '}') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

/** Blocks whose head matches `head` (a global RegExp that ends at the opening brace). */
export function blocks(code, head) {
  const out = [];
  for (const m of code.matchAll(head)) {
    const open = m.index + m[0].length - 1;
    const close = closing(code, open);
    if (close < 0) continue;
    out.push({ start: m.index, open, close, line: lineOf(code, m.index), endLine: lineOf(code, close), head: m[0], groups: m.slice(1), body: code.slice(open + 1, close) });
  }
  return out;
}

export const catchBlocks = (code) => blocks(code, /\bcatch\s*\(([^)]*)\)\s*\{/g);
export const loopBlocks = (code) => [...blocks(code, /\bfor\s*\((?:[^()]|\([^()]*\))*\)\s*\{/g), ...blocks(code, /\bwhile\s*\((?:[^()]|\([^()]*\))*\)\s*\{/g), ...blocks(code, /\bdo\s*\{/g)];
export const inside = (list, index) => list.some((b) => index > b.open && index < b.close);

const ENTRY = [
  [/@AuraEnabled\b/i, 'aura'], [/@InvocableMethod\b/i, 'invocable'], [/@Http(Get|Post|Put|Patch|Delete)\b/i, 'rest'], [/@RemoteAction\b/i, 'remote'], [/@future\b/i, 'future'],
];

/**
 * The methods of an Apex class or trigger, with what kind of entry point each is.
 * entry: trigger | aura | invocable | rest | remote | future | queueable | batch | schedulable | null
 * @param {string} src the original source (annotations are read from it)
 * @param {{isTrigger?: boolean}} opts
 */
export function methods(src, { isTrigger = false } = {}) {
  const code = stripCode(src);
  const out = [];
  if (isTrigger) {
    const m = /\btrigger\s+\w+\s+on\s+(\w+)\s*\([^)]*\)\s*\{/i.exec(code);
    if (m) { const open = m.index + m[0].length - 1; const close = closing(code, open); if (close > 0) out.push({ name: 'trigger', entry: 'trigger', object: m[1], start: m.index, open, close, line: lineOf(code, m.index), endLine: lineOf(code, close), body: code.slice(open + 1, close) }); }
    return out;
  }
  const impl = /\bimplements\b([^{]*)\{/.exec(code)?.[1] || '';
  const iface = /Queueable/.test(impl) ? 'queueable' : /Batchable/.test(impl) ? 'batch' : /Schedulable/.test(impl) ? 'schedulable' : null;
  const classRest = /@RestResource\b/i.test(src);
  const head = /(?:^|[;{}\s])((?:@\w+(?:\s*\([^)]*\))?\s*)*)((?:(?:public|private|protected|global|static|override|virtual|abstract|testmethod|webservice)\s+)+)([\w.<>,\[\]\s]+?)\s+(\w+)\s*\(([^)]*)\)\s*\{/gi;
  for (const m of code.matchAll(head)) {
    const name = m[4];
    if (['if', 'for', 'while', 'switch', 'catch', 'class', 'new', 'return'].includes(name)) continue;
    const open = m.index + m[0].length - 1;
    const close = closing(code, open);
    if (close < 0) continue;
    // Only the annotations written directly on this method count (the first group of the head), not those of the method before.
    let entry = (ENTRY.find(([re]) => re.test(m[1] || '')) || [])[1] || null;
    if (!entry && iface && ['execute', 'start', 'finish'].includes(name)) entry = iface;
    if (!entry && classRest && /\bglobal\b/.test(m[2])) entry = 'rest';
    out.push({ name, entry, modifiers: m[2].trim(), start: m.index, open, close, line: lineOf(code, m.index + m[0].indexOf(m[2])), endLine: lineOf(code, close), body: code.slice(open + 1, close) });
  }
  return out;
}
export const methodAt = (list, index) => list.filter((m) => index > m.open && index < m.close).sort((a, b) => (a.close - a.open) - (b.close - b.open))[0] || null;

/** Calls of one of the given dotted names ("Logger.error"), with their argument text. */
export function calls(code, names, original = code) {
  const out = [];
  for (const name of names) {
    const re = new RegExp(`(?<![\\w.])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`, 'g');
    for (const m of code.matchAll(re)) {
      let depth = 0;
      let end = -1;
      for (let i = m.index + m[0].length - 1; i < code.length; i++) { if (code[i] === '(') depth += 1; else if (code[i] === ')') { depth -= 1; if (depth === 0) { end = i; break; } } }
      if (end < 0) continue;
      out.push({ name, index: m.index, line: lineOf(code, m.index), args: code.slice(m.index + m[0].length, end), argsText: original.slice(m.index + m[0].length, end) });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/** SOQL queries and DML statements in stripped Apex code, with their text and place. */
export function dataOps(code) {
  const out = [];
  for (const m of code.matchAll(/\[\s*(SELECT|FIND)\b[^\]]*\]/gi)) out.push({ kind: 'soql', index: m.index, line: lineOf(code, m.index), text: m[0] });
  for (const m of code.matchAll(/(?<![\w.])(insert|update|upsert|delete|undelete|merge)\s+(as\s+(?:user|system)\s+)?[\w.\[\]()<>,' ]+;/gi)) out.push({ kind: 'dml', op: m[1].toLowerCase(), index: m.index, line: lineOf(code, m.index), text: m[0] });
  for (const m of code.matchAll(/\bDatabase\s*\.\s*(query|queryWithBinds|countQuery|getQueryLocator|insert|update|upsert|delete|undelete|merge|convertLead)\s*\(/gi)) {
    let depth = 0;
    let end = m.index + m[0].length;
    for (let i = m.index + m[0].length - 1; i < code.length; i++) { if (code[i] === '(') depth += 1; else if (code[i] === ')') { depth -= 1; if (depth === 0) { end = i + 1; break; } } }
    const op = m[1].toLowerCase();
    out.push({ kind: /query|locator/.test(op) ? 'soql' : 'dml', op, database: true, index: m.index, line: lineOf(code, m.index), text: code.slice(m.index, end) });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Line numbers of `now` that are not in `before` (all lines when there is no earlier version). */
export function changedLineNumbers(now, before) {
  const lines = now.split('\n');
  if (before === null || before === undefined) return new Set(lines.map((_, i) => i + 1));
  const old = new Set(before.split('\n').map((l) => l.trim()));
  return new Set(lines.map((l, i) => [l, i + 1]).filter(([l]) => l.trim() && !old.has(l.trim())).map(([, n]) => n));
}
export const touches = (changed, fromLine, toLine) => { for (let n = fromLine; n <= toLine; n++) if (changed.has(n)) return true; return false; };

/** The end of the statement that starts at `index`: the first semicolon that is not inside brackets or braces. */
export function statementEnd(code, index) {
  let depth = 0;
  for (let i = index; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '{' || c === '[') depth += 1;
    else if (c === ')' || c === '}' || c === ']') { depth -= 1; if (depth < 0) return i; } else if (c === ';' && depth === 0) return i;
  }
  return code.length;
}
