// Reads an Apex class or trigger and says, with line numbers, what it reads,
// writes, queries, changes and calls. It works on tokens (comments and strings
// are understood), not on plain text search, and it follows the declared type of
// each variable. It is not a full compiler: what is only known at run time
// (dynamic SOQL, a field name built as a string, a class created by name) is
// reported as "unknown" instead of being guessed.
import { walkPath as sharedWalk, fieldRef } from './resolve.js';

const KEYWORDS = new Set(['abstract', 'after', 'before', 'break', 'catch', 'class', 'continue', 'delete', 'do', 'else', 'enum', 'extends', 'final', 'finally', 'for', 'global',
  'if', 'implements', 'insert', 'instanceof', 'interface', 'merge', 'new', 'null', 'on', 'override', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch',
  'testmethod', 'this', 'throw', 'transient', 'trigger', 'try', 'undelete', 'update', 'upsert', 'virtual', 'void', 'webservice', 'when', 'while', 'with', 'without', 'sharing',
  'inherited', 'true', 'false', 'get', 'set']);
const DML = new Set(['insert', 'update', 'upsert', 'delete', 'undelete', 'merge']);
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '|=', '&=', '^=', '++', '--']);
const OPS3 = ['===', '!==', '<<=', '>>>'];
const OPS2 = ['==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '++', '--', '&&', '||', '=>', '?.', '<>', '|=', '&=', '^='];
const COLLECTIONS = new Set(['list', 'set', 'iterable', 'iterator']);
const SOQL_WORDS = new Set(['select', 'from', 'where', 'and', 'or', 'not', 'in', 'like', 'order', 'by', 'group', 'having', 'limit', 'offset', 'asc', 'desc', 'nulls', 'first', 'last',
  'includes', 'excludes', 'true', 'false', 'null', 'for', 'update', 'view', 'reference', 'with', 'security_enforced', 'user_mode', 'system_mode', 'all', 'rows', 'using', 'scope',
  'typeof', 'when', 'then', 'else', 'end', 'above', 'below', 'above_or_below', 'at', 'data', 'category', 'tracking', 'rollup', 'cube', 'today', 'yesterday', 'tomorrow']);
const DATE_LITERAL = /^(this|last|next|n)_\w+$/i;
const LIST_METHODS = new Set(['size', 'isempty', 'add', 'addall', 'get', 'iterator', 'contains', 'remove', 'clear', 'sort']);

/**
 * Split Apex source into tokens: { t: 'id' | 'num' | 'str' | 'op' | 'soql', v, line }.
 * A bracketed query ([SELECT ...] or [FIND ...]) becomes one 'soql' token.
 */
export function lexApex(src) {
  const out = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) if (src[k] === '\n') line++;
      i = stop;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      let v = '';
      const at = line;
      while (j < n && src[j] !== "'") {
        if (src[j] === '\\' && j + 1 < n) { v += src[j + 1]; j += 2; continue; }
        if (src[j] === '\n') line++;
        v += src[j++];
      }
      out.push({ t: 'str', v, line: at });
      i = j + 1;
      continue;
    }
    if (c === '[' && /^\[\s*(select|find)\s/i.test(src.slice(i, i + 40))) {
      let j = i + 1;
      let depth = 1;
      const at = line;
      while (j < n && depth > 0) {
        // a comment inside a query can hold quotes and brackets: step over it
        if (src[j] === '/' && src[j + 1] === '/') { while (j < n && src[j] !== '\n') j++; continue; }
        if (src[j] === '/' && src[j + 1] === '*') { const end = src.indexOf('*/', j + 2); const stop = end < 0 ? n : end + 2; for (let k = j; k < stop; k++) if (src[k] === '\n') line++; j = stop; continue; }
        if (src[j] === "'") { j++; while (j < n && src[j] !== "'") { if (src[j] === '\\') j++; j++; } }
        else if (src[j] === '[') depth++;
        else if (src[j] === ']') depth--;
        if (src[j] === '\n') line++;
        j++;
      }
      out.push({ t: 'soql', v: src.slice(i + 1, j - 1), line: at });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      out.push({ t: 'id', v: src.slice(i, j), line });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9.A-Za-z_]/.test(src[j])) j++;
      out.push({ t: 'num', v: src.slice(i, j), line });
      i = j;
      continue;
    }
    const three = src.slice(i, i + 3);
    const two = src.slice(i, i + 2);
    const op = OPS3.includes(three) ? three : OPS2.includes(two) ? two : c;
    out.push({ t: 'op', v: op, line });
    i += op.length;
  }
  return out;
}

/** Read a type that starts at token i. Returns { end, base, elem } or null. `elem` is the record or class the value holds. */
function typeAt(toks, i) {
  if (toks[i]?.t !== 'id' || KEYWORDS.has(toks[i].v.toLowerCase())) return null;
  let j = i;
  let base = toks[j].v;
  while (toks[j + 1]?.v === '.' && toks[j + 2]?.t === 'id') { j += 2; base = toks[j].v; }
  let elem = base;
  let collection = false;
  j += 1;
  if (toks[j]?.v === '<') {
    const args = [];
    j += 1;
    for (;;) {
      const inner = typeAt(toks, j);
      if (!inner) return null;
      args.push(inner.elem);
      j = inner.end;
      if (toks[j]?.v === ',') { j += 1; continue; }
      if (toks[j]?.v === '>') { j += 1; break; }
      return null;
    }
    const b = base.toLowerCase();
    elem = COLLECTIONS.has(b) ? args[0] : b === 'map' ? args[args.length - 1] : base;
    collection = COLLECTIONS.has(b) || b === 'map';
  }
  while (toks[j]?.v === '[' && toks[j + 1]?.v === ']') { j += 2; collection = true; }
  return { end: j, base, elem, collection };
}

/**
 * @param {string} src  the file text
 * @param {object} ctx  how names are resolved against the org:
 *   self: this class or trigger name
 *   object(name) -> canonical object API name, or null
 *   field(object, name) -> { name, known } | null   (known = the field file is in the source)
 *   target(object, field) -> object the lookup field points at, or null
 *   cls(name) -> canonical Apex class name, or null
 *   fieldOwners(name) -> objects that have a custom field with this name
 * @returns {{facts:object, edges:object[], unknowns:object[]}}
 */
export function analyzeApex(src, ctx) {
  const toks = lexApex(src);
  const edges = [];
  const unknowns = [];
  const facts = {};
  const linkedIds = new Set();
  const touched = new Set();
  const emit = (kind, dst, line, detail, sure = true) => { edges.push({ kind, dst, line, detail, sure }); };
  const unknown = (kind, detail, line) => unknowns.push({ kind, detail, line });
  const at = (i) => toks[i] || {};
  const isDot = (t) => t.v === '.' || t.v === '?.';
  const self = (ctx.self || '').toLowerCase();

  /** Follow a path of names from a record: Account.Owner.Name, My_Lookup__r.Field__c, Field__c. */
  const walkPath = (startObject, parts, line, kind) => sharedWalk(ctx, emit, startObject, parts, line, kind, { onName: (m) => linkedIds.add(m.toLowerCase()), onObject: (o) => touched.add(o) });

  /** Read a SOQL query: the object it selects from and every field it names, each with its own line. */
  function soql(text, line) {
    if (/^\s*find\s/i.test(text)) { unknown('sosl', 'A SOSL search is not mapped to fields.', line); return; }
    const t = [];
    const ln = [];
    const re = /'(?:[^'\\]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\/|:\s*[A-Za-z_][\w.]*(?:\([^()]*\))?|[A-Za-z_][\w.]*|[(),]/g;
    let m;
    let seen = 0;
    let cur = line;
    while ((m = re.exec(text))) {
      for (let k = text.indexOf('\n', seen); k !== -1 && k < m.index; k = text.indexOf('\n', k + 1)) cur++;
      seen = m.index;
      const v = m[0];
      if (v[0] !== "'" && v[0] !== ':' && v[0] !== '/') { t.push(v); ln.push(cur); }
    }
    soqlTokens(t, ln, '');
  }
  function soqlTokens(t, ln, depthNote) {
    let depth = 0;
    let from = -1;
    const nested = [];
    for (let k = 0; k < t.length; k++) {
      if (t[k] === '(') {
        if (/^select$/i.test(t[k + 1] || '')) {
          let d = 1;
          let e = k + 1;
          while (e < t.length && d > 0) { if (t[e] === '(') d++; else if (t[e] === ')') d--; e++; }
          nested.push({ start: k, end: e, before: from < 0 });
          k = e - 1;
          continue;
        }
        depth++;
      } else if (t[k] === ')') depth--;
      else if (depth === 0 && from < 0 && /^from$/i.test(t[k])) from = k;
    }
    if (from < 0 || !t[from + 1]) return;
    const named = t[from + 1];
    const object = ctx.object(named) || (/__(c|mdt|e|b|x|share|history)$/i.test(named) || /^[A-Z]/.test(named) ? named : null);
    if (!object) return;
    const known = Boolean(ctx.object(named));
    emit('queries', `CustomObject:${object}`, ln[from + 1], depthNote || undefined, known);
    touched.add(object);
    const isName = (v) => /^[A-Za-z_]/.test(v || '') && !SOQL_WORDS.has(v.toLowerCase());
    const alias = isName(t[from + 2]) && /^[A-Za-z_]\w*$/.test(t[from + 2]) ? t[from + 2].toLowerCase() : null;
    const inNested = (k) => nested.some((r) => k >= r.start && k < r.end);
    for (let k = 0; k < t.length; k++) {
      if (inNested(k) || k === from + 1 || (alias && k === from + 2)) continue;
      const v = t[k];
      if (!/^[A-Za-z_]/.test(v)) continue;
      const low = v.toLowerCase();
      if (SOQL_WORDS.has(low) || DATE_LITERAL.test(v) || t[k + 1] === '(') continue;
      // "COUNT(Id) total" and "Name n": a name right after a field or a function, in the select list, is an alias
      if (k < from && k > 0 && (t[k - 1] === ')' || isName(t[k - 1]))) continue;
      let parts = v.split('.');
      if (alias && parts[0].toLowerCase() === alias) parts = parts.slice(1);
      if (parts.length && parts[0].toLowerCase() === object.toLowerCase()) parts = parts.slice(1);
      if (parts.length) walkPath(object, parts, ln[k], 'reads');
    }
    for (const r of nested) {
      if (r.before) unknown('child_query', 'A child relationship query inside SELECT is not mapped to its object.', ln[r.start]);
      else soqlTokens(t.slice(r.start + 1, r.end - 1), ln.slice(r.start + 1, r.end - 1), 'in a sub-query');
    }
  }

  // ---- pass 1: scopes. A name declared in the body of a class is a field of that class. A name declared in a
  // method (its parameters included) lives until that method ends. A local hides a field of the same name.
  const member = new Array(toks.length).fill(false); // token sits in a class body, outside any method and any parentheses
  const methodEnd = new Array(toks.length).fill(false); // this "}" closes a method (or a property block)
  {
    let brace = 0;
    let paren = 0;
    let pendingClass = false;
    const bodies = []; // brace depth of each open class body
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      if (tk.t === 'id' && ['class', 'interface', 'enum'].includes(tk.v.toLowerCase()) && toks[i - 1]?.v !== '.' && toks[i + 1]?.t === 'id') pendingClass = true;
      else if (tk.t === 'op' && tk.v === '(') paren++;
      else if (tk.t === 'op' && tk.v === ')') paren = Math.max(0, paren - 1);
      else if (tk.t === 'op' && tk.v === '{') { brace++; if (pendingClass) { bodies.push(brace); pendingClass = false; } }
      else if (tk.t === 'op' && tk.v === '}') {
        if (bodies.at(-1) === brace) bodies.pop();
        brace = Math.max(0, brace - 1);
        if (bodies.length && bodies.at(-1) === brace) methodEnd[i] = true;
      }
      member[i] = bodies.length > 0 && bodies.at(-1) === brace && paren === 0;
    }
  }
  const fields = new Map();
  let locals = new Map();
  /** What a declared name holds: a record, an Apex class, or something else (which still hides a class of the same name). */
  const typed = (elem, collection = false) => { const o = ctx.object(elem); const c = o ? null : ctx.cls(elem); return o ? { object: o, collection } : c ? { cls: c, collection } : { other: true }; };
  const lookup = (low) => locals.get(low) || fields.get(low);
  const isVar = (low) => locals.has(low) || fields.has(low);
  const declAt = (i) => {
    const p = at(i - 1);
    if (isDot(p) || p.v === 'new' || p.v === '@') return null;
    const ty = typeAt(toks, i);
    if (!ty) return null;
    const name = toks[ty.end];
    if (name?.t !== 'id' || KEYWORDS.has(name.v.toLowerCase())) return null;
    if (![';', '=', ',', ')', ':', '{'].includes(at(ty.end + 1).v)) return null;
    return { name: name.v, elem: ty.elem, end: ty.end, collection: ty.collection };
  };
  for (let i = 0; i < toks.length; i++) if (member[i] && toks[i].t === 'id') { const d = declAt(i); if (d) fields.set(d.name.toLowerCase(), typed(d.elem, d.collection)); }

  // ---- pass 2: walk the code in order
  let triggerObject = null;
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    if (tk.t === 'soql') { soql(tk.v, tk.line); continue; }
    if (tk.t === 'op') {
      if (tk.v === '@' && at(i + 1).t === 'id') (facts.annotations ||= []).push(`@${at(i + 1).v}`);
      if (tk.v === '}' && methodEnd[i]) locals = new Map();
      continue;
    }
    if (tk.t !== 'id') continue;
    const low = tk.v.toLowerCase();
    const prev = at(i - 1);
    const next = at(i + 1);

    if (low === 'trigger' && at(i + 2).v?.toLowerCase() === 'on' && at(i + 3).t === 'id' && !triggerObject) {
      triggerObject = ctx.object(at(i + 3).v) || at(i + 3).v;
      const events = [];
      let j = i + 5;
      while (j < toks.length && at(j).v !== ')') { if (at(j).t === 'id' && at(j + 1).t === 'id') { events.push(`${at(j).v} ${at(j + 1).v}`.toLowerCase()); j += 2; } else j++; }
      facts.object = triggerObject;
      facts.events = events;
      emit('runs_on', `CustomObject:${triggerObject}`, tk.line, events.join(', '), true);
      touched.add(triggerObject);
      i += 3;
      continue;
    }
    if (low === 'class' && at(i + 1).t === 'id') {
      let j = i + 2;
      if (at(j).v?.toLowerCase() === 'extends') { const ty = typeAt(toks, j + 1); if (ty) { const c = ctx.cls(ty.base); if (c) emit('extends', `ApexClass:${c}`, at(j).line); j = ty.end; } }
      if (at(j).v?.toLowerCase() === 'implements') {
        j += 1;
        for (;;) {
          const ty = typeAt(toks, j);
          if (!ty) break;
          const c = ctx.cls(ty.base);
          if (c) emit('implements', `ApexClass:${c}`, at(j).line);
          (facts.implements ||= []).push(ty.base);
          j = ty.end;
          if (at(j).v === ',') j += 1; else break;
        }
      }
      continue;
    }
    if (isDot(prev)) continue; // a member name; handled from its owner

    // a parameter or a local: it lives until the method ends
    if (!member[i]) { const d = declAt(i); if (d) locals.set(d.name.toLowerCase(), typed(d.elem, d.collection)); }

    // DML statements: insert x; update x; delete [SELECT ...];
    if (DML.has(low) && (i === 0 || [';', '{', '}', ')'].includes(prev.v) || prev.v?.toLowerCase() === 'else') && !['(', '.', '=', ';'].includes(next.v)) {
      let object = null;
      if (next.t === 'soql') { const m = /\bfrom\s+(\w+)/i.exec(next.v); object = m ? ctx.object(m[1]) || m[1] : null; }
      else if (next.v === 'new') { const ty = typeAt(toks, i + 2); object = ty ? ctx.object(ty.elem) : null; }
      else if (next.t === 'id') object = lookup(next.v.toLowerCase())?.object || null;
      if (object) { emit('dml', `CustomObject:${object}`, tk.line, low, true); touched.add(object); }
      else unknown('dml_target', `A "${low}" statement works on a value whose record type could not be worked out.`, tk.line);
      continue;
    }

    if (low === 'new') {
      const ty = typeAt(toks, i + 1);
      if (!ty) continue;
      const object = ctx.object(ty.base);
      if (object && at(ty.end).v === '(') {
        touched.add(object);
        let depth = 0;
        for (let j = ty.end; j < toks.length; j++) {
          const v = at(j).v;
          if (v === '(') depth++;
          else if (v === ')') { depth--; if (depth === 0) break; }
          else if (depth === 1 && at(j).t === 'id' && at(j + 1).v === '=' && ['(', ','].includes(at(j - 1).v)) {
            const f = ctx.field(object, at(j).v);
            if (f) { emit('writes', fieldRef(object, f.name), at(j).line, 'set when the record is created in code', !f.missing); linkedIds.add(at(j).v.toLowerCase()); }
          }
        }
      } else if (!object) {
        const c = ctx.cls(ty.base);
        if (c && c.toLowerCase() !== self) emit('calls', `ApexClass:${c}`, tk.line, 'new', true);
      }
      continue;
    }

    if (isDot(next) && at(i + 2).t === 'id') {
      const mem = at(i + 2);
      const mlow = mem.v.toLowerCase();
      const after = at(i + 3);

      if (low === 'database') {
        if (DML.has(mlow) && after.v === '(') {
          const arg = at(i + 4);
          const object = arg.v === 'new' ? ctx.object(typeAt(toks, i + 5)?.elem || '') : lookup(String(arg.v).toLowerCase())?.object;
          if (object) { emit('dml', `CustomObject:${object}`, tk.line, mlow, true); touched.add(object); }
          else unknown('dml_target', `Database.${mem.v} works on a value whose record type could not be worked out.`, tk.line);
        } else if (['query', 'getquerylocator', 'countquery', 'querywithbinds'].includes(mlow)) {
          if (at(i + 4).t === 'str' && [')', ','].includes(at(i + 5).v)) soql(at(i + 4).v, at(i + 4).line);
          else unknown('dynamic_soql', `Database.${mem.v} runs a query that is built at run time, so its fields are not known.`, tk.line);
        } else if (mlow === 'executebatch') {
          for (let j = i + 4; j < i + 12; j++) if (at(j).v === 'new') { const c = ctx.cls(typeAt(toks, j + 1)?.base || ''); if (c) emit('enqueues', `ApexClass:${c}`, tk.line, 'batch', true); break; }
        }
        continue;
      }
      if (low === 'system' && ['enqueuejob', 'schedule', 'schedulebatch'].includes(mlow)) {
        let found = false;
        for (let j = i + 4; j < toks.length && at(j).v !== ';'; j++) {
          if (at(j).v === 'new') { const c = ctx.cls(typeAt(toks, j + 1)?.base || ''); if (c) { emit('enqueues', `ApexClass:${c}`, tk.line, mlow === 'enqueuejob' ? 'queueable' : 'scheduled', true); found = true; } break; }
          const v = lookup(String(at(j).v).toLowerCase());
          if (v?.cls) { emit('enqueues', `ApexClass:${v.cls}`, tk.line, mlow === 'enqueuejob' ? 'queueable' : 'scheduled', true); found = true; break; }
        }
        if (!found) unknown('async_target', `System.${mem.v} starts a job whose class could not be worked out.`, tk.line);
        continue;
      }
      if (low === 'type' && mlow === 'forname') { unknown('dynamic_type', 'Type.forName creates a class by name at run time.', tk.line); continue; }
      if (low === 'schema' && mlow === 'getglobaldescribe') { unknown('dynamic_describe', 'Schema.getGlobalDescribe looks objects up by name at run time.', tk.line); continue; }
      if (low === 'label' || (low === 'system' && mlow === 'label' && isDot(after))) {
        const name = low === 'label' ? mem.v : at(i + 4).v;
        if (name) emit('refers', `CustomLabel:${name}`, tk.line);
        continue;
      }
      if (low === 'trigger' && ['new', 'old'].includes(mlow) && at(i + 3).v === '[') continue;

      const v = lookup(low);
      if (v?.collection) continue; // list.add(...), map.get(...): a call on the collection, not on a record
      if (v?.object) {
        touched.add(v.object);
        // collect the dotted path after the variable
        const parts = [];
        let j = i + 2;
        while (at(j).t === 'id') { parts.push(at(j).v); if (isDot(at(j + 1)) && at(j + 2).t === 'id') j += 2; else break; }
        const tail = at(j + 1);
        if (tail.v === '(') {
          const method = parts.pop().toLowerCase();
          if (parts.length === 0 && ['get', 'put', 'getsobject', 'getsobjects', 'isset'].includes(method)) {
            const arg = at(j + 2);
            if (arg.t === 'str' && [')', ','].includes(at(j + 3).v)) {
              const f = ctx.field(v.object, arg.v) || (/__r$/i.test(arg.v) ? ctx.field(v.object, arg.v.replace(/__r$/i, '__c')) : null);
              if (f) emit(method === 'put' ? 'writes' : 'reads', fieldRef(v.object, f.name), tk.line, `by name in ${method}()`, !f.missing);
            } else unknown('dynamic_field', `${tk.v}.${method}() uses a field name that is only known at run time.`, tk.line);
          } else if (parts.length) {
            // acc.Contacts.size(): a list method on a standard name means a child relationship, not a field
            if (LIST_METHODS.has(method) && !/__c$/i.test(parts.at(-1))) parts.pop();
            if (parts.length) walkPath(v.object, parts, tk.line, 'reads');
          }
        } else {
          // "for (Contact c : acc.Contacts)" and "acc.Contacts[0]": the same, a child relationship
          const childList = !/__c$/i.test(parts.at(-1) || '') && (tail.v === '[' || (prev.v === ':' && tail.v === ')'));
          if (childList) parts.pop();
          const write = ASSIGN.has(tail.v) || ['++', '--'].includes(prev.v);
          if (parts.length) walkPath(v.object, parts, tk.line, write ? 'writes' : 'reads');
        }
        continue;
      }
      if (v?.cls) {
        if (after.v === '(' && v.cls.toLowerCase() !== self) emit('calls', `ApexClass:${v.cls}`, tk.line, mem.v, true);
        continue;
      }
      if (v) continue; // a variable of another type (a String named like a class): not a call on that class
      const c = ctx.cls(tk.v);
      if (c && c.toLowerCase() !== self) {
        emit(after.v === '(' ? 'calls' : 'refers', `ApexClass:${c}`, tk.line, mem.v, true);
        continue;
      }
      const o = ctx.object(tk.v);
      if (o) {
        touched.add(o);
        if (mlow === 'sobjecttype' || mlow === 'getsobjecttype') emit('refers', `CustomObject:${o}`, tk.line);
        else if (mlow === 'fields' && isDot(after) && at(i + 4).t === 'id') { const f = ctx.field(o, at(i + 4).v); if (f) emit('refers', fieldRef(o, f.name), tk.line, 'schema token', true); }
        else if (after.v !== '(') { const f = ctx.field(o, mem.v); if (f && (f.known || /__c$/i.test(mem.v))) { emit('refers', fieldRef(o, f.name), tk.line, 'schema token', f.known); linkedIds.add(mlow); } }
        continue;
      }
      continue;
    }

    // a bare name: a class or an object used as a type
    if (KEYWORDS.has(low)) continue;
    const c = ctx.cls(tk.v);
    if (c && c.toLowerCase() !== self && !isVar(low)) { emit('refers', `ApexClass:${c}`, tk.line, 'used as a type', true); continue; }
    const o = ctx.object(tk.v);
    if (o && !isVar(low)) { emit('refers', `CustomObject:${o}`, tk.line, 'used as a type', true); touched.add(o); }
  }

  // ---- last: custom field names the code mentions without a typed path (weaker, marked as inferred)
  const seen = new Set();
  for (const tk of toks) {
    if (tk.t !== 'id' || !/__c$/i.test(tk.v)) continue;
    const low = tk.v.toLowerCase();
    if (linkedIds.has(low) || seen.has(low) || ctx.object(tk.v)) continue;
    seen.add(low);
    const owners = (ctx.fieldOwners(tk.v) || []).filter((o) => touched.has(o));
    if (owners.length === 1) { const f = ctx.field(owners[0], tk.v); if (f) emit('refers', fieldRef(owners[0], f.name), tk.line, 'named in the code; the record it belongs to was not followed', false); }
  }

  if (facts.annotations) facts.annotations = [...new Set(facts.annotations)];
  // A record Id written into the code works in one org only.
  const ids = toks.filter((t) => t.t === 'str' && /^(00|01|0[A-Za-z]|a[0-9A-Za-z])[0-9A-Za-z]{13}(?:[0-9A-Za-z]{3})?$/.test(t.v) && /[0-9]/.test(t.v) && /[A-Za-z]/.test(t.v)).length;
  if (ids) facts.hardcoded_ids = ids;
  facts.is_async = Boolean((facts.implements || []).some((x) => /^(queueable|batchable|schedulable)$/i.test(x.split('.').pop())) || (facts.annotations || []).some((a) => /^@future$/i.test(a)));
  return { facts, edges, unknowns };
}
