// Reads an Apex class or trigger and says, with line numbers, what it reads,
// writes, queries, changes and calls. It works on tokens (comments and strings
// are understood), not on plain text search, and it follows the declared type of
// each variable inside the block that declares it. It is not a full compiler:
// what is only known at run time (dynamic SOQL, a field name built as a string,
// a class created by name, a call on something whose type is not in the source)
// and what the reader does not follow (a field on the result of a call, a save
// of an expression) is reported as "unknown" with its line instead of being
// guessed, and instead of being left out without a word.
//
// Every link also says:
//   scope      the method it was seen in (Class.method)
//   condition  the if-conditions around it, as written
//   semantic   the exact label (see semantics.js). An assignment is ASSIGNS
//              until a save of the same record is seen later in the same
//              method, or the record is the one a before trigger is saving:
//              then MAY_WRITE. "The same record" goes by the declaration of a
//              variable, never by its name alone: two variables called "c" in
//              two blocks are two records.
import { walkPath as sharedWalk, fieldRef } from './resolve.js';
import { S, defaultSemantic } from './semantics.js';

const KEYWORDS = new Set(['abstract', 'after', 'before', 'break', 'catch', 'class', 'continue', 'delete', 'do', 'else', 'enum', 'extends', 'final', 'finally', 'for', 'global',
  'if', 'implements', 'insert', 'instanceof', 'interface', 'merge', 'new', 'null', 'on', 'override', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch',
  'testmethod', 'this', 'throw', 'transient', 'trigger', 'try', 'undelete', 'update', 'upsert', 'virtual', 'void', 'webservice', 'when', 'while', 'with', 'without', 'sharing',
  'inherited', 'true', 'false', 'get', 'set']);
const DML = new Set(['insert', 'update', 'upsert', 'delete', 'undelete', 'merge']);
/** DML that puts field values into the database. A delete does not. */
const SAVES = new Set(['insert', 'update', 'upsert', 'merge', 'undelete']);
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '|=', '&=', '^=', '++', '--']);
const OPS3 = ['===', '!==', '<<=', '>>>'];
const OPS2 = ['==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '++', '--', '&&', '||', '=>', '?.', '<>', '|=', '&=', '^='];
const COLLECTIONS = new Set(['list', 'set', 'iterable', 'iterator']);
const SOQL_WORDS = new Set(['select', 'from', 'where', 'and', 'or', 'not', 'in', 'like', 'order', 'by', 'group', 'having', 'limit', 'offset', 'asc', 'desc', 'nulls', 'first', 'last',
  'includes', 'excludes', 'true', 'false', 'null', 'for', 'update', 'view', 'reference', 'with', 'security_enforced', 'user_mode', 'system_mode', 'all', 'rows', 'using', 'scope',
  'typeof', 'when', 'then', 'else', 'end', 'above', 'below', 'above_or_below', 'at', 'data', 'category', 'tracking', 'rollup', 'cube', 'today', 'yesterday', 'tomorrow']);
/** The date words of SOQL. A field called Last_Review__c is not one of them. */
const DATE_LITERAL = /^(yesterday|today|tomorrow|(this|last|next)_(week|month|quarter|year|fiscal_quarter|fiscal_year)|(last|next)_90_days|(last|next)_n_(days|weeks|months|quarters|years|fiscal_quarters|fiscal_years)|n_(days|weeks|months|quarters|years|fiscal_quarters|fiscal_years)_ago)$/i;
const LIST_METHODS = new Set(['size', 'isempty', 'add', 'addall', 'get', 'iterator', 'contains', 'remove', 'clear', 'sort']);
/**
 * Names the platform itself defines. A call on one of these is not a call on a class of the org, and a
 * dotted name that starts with one of them (System.Type, Schema.SObjectField) is not a namespace of a package.
 */
const PLATFORM = new Set(['system', 'schema', 'database', 'messaging', 'apexpages', 'connectapi', 'test', 'auth', 'dom', 'flow', 'process', 'site', 'cache', 'reports', 'quickaction',
  'approval', 'userinfo', 'string', 'integer', 'long', 'double', 'decimal', 'boolean', 'date', 'datetime', 'time', 'blob', 'id', 'object', 'sobject', 'math', 'json', 'limits', 'pattern',
  'matcher', 'encodingutil', 'crypto', 'http', 'httprequest', 'httpresponse', 'url', 'label', 'trigger', 'pagereference', 'search', 'network', 'featuremanagement', 'eventbus', 'formula',
  'assert', 'savepoint', 'exception', 'dmlexception', 'queryexception', 'nullpointerexception', 'list', 'set', 'map', 'iterable', 'iterator', 'type', 'jsonparser', 'jsongenerator',
  'xmlstreamreader', 'xmlstreamwriter', 'businesshours', 'timezone', 'userrole', 'request', 'restcontext', 'restrequest', 'restresponse', 'queueablecontext', 'schedulablecontext',
  'finalizercontext', 'batchablecontext', 'selectoption', 'aggregateresult', 'location', 'address', 'currency', 'version', 'comparable', 'comparator', 'callable', 'queueable', 'schedulable',
  'stubprovider', 'invocable', 'component', 'visualforce', 'ideas', 'answers', 'support', 'sfc', 'canvas', 'datacloud', 'metadata', 'compression', 'functions', 'wave', 'lxscheduler',
  'this', 'super', 'null', 'void', 'collator', 'uuid', 'domain', 'domainparser', 'domaincreator', 'ipaddress', 'packaging', 'sandboxcontext', 'installcontext', 'uninstallcontext',
  'aurahandledexception', 'calloutexception', 'illegalargumentexception', 'listexception', 'mathexception', 'typeexception', 'securityexception', 'handledexception', 'email',
  'emailtemplate', 'sites', 'cookie', 'continuation', 'accesslevel', 'accesstype', 'logginglevel', 'triggeroperation', 'webservicemock',
  'httpcalloutmock', 'multistaticresourcecalloutmock', 'staticresourcecalloutmock', 'sobjectaccessdecision', 'security', 'sobjecttype', 'sobjectfield', 'fieldset', 'describesobjectresult',
  'page', 'apex', 'userinfo', 'sobjectdescribeoptions',
  'describefieldresult', 'displaytype', 'picklistentry', 'recordtypeinfo', 'childrelationship', 'soaptype', 'batchable', 'allowscallouts', 'stateful', 'raisesplatformevents']);
/** Member names that are never a field of a record: parts of the describe calls and of the type system. */
const NOT_A_FIELD = new Set(['class', 'sobjecttype', 'getsobjecttype', 'fields', 'fieldsets', 'length']);
/** Calls that read a switch record. In a condition they mean "this branch runs only when the switch says so". */
const SWITCH_READS = new Set(['getinstance', 'getorgdefaults', 'getvalues', 'getall']);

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
    if (c === '[' && /^\[\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*(select|find)\s/i.test(src.slice(i, i + 400))) {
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

/**
 * Read a type that starts at token i. Returns { end, base, elem, qual, collection } or null.
 * `elem` is the record or class the value holds; `qual` is what stands before the last dot of that name
 * (a namespace, an outer class, or a platform name such as Schema).
 */
function typeAt(toks, i) {
  // "set" and "get" are words of a property block, and Set<...> is a type: the angle bracket tells them apart
  if (toks[i]?.t !== 'id' || (KEYWORDS.has(toks[i].v.toLowerCase()) && !(toks[i].v.toLowerCase() === 'set' && toks[i + 1]?.v === '<'))) return null;
  let j = i;
  let base = toks[j].v;
  let qual = null;
  while (toks[j + 1]?.v === '.' && toks[j + 2]?.t === 'id') { qual = qual ? `${qual}.${base}` : base; j += 2; base = toks[j].v; }
  let elem = base;
  let elemQual = qual;
  let collection = false;
  j += 1;
  if (toks[j]?.v === '<') {
    const args = [];
    j += 1;
    for (;;) {
      const inner = typeAt(toks, j);
      if (!inner) return null;
      args.push(inner);
      j = inner.end;
      if (toks[j]?.v === ',') { j += 1; continue; }
      if (toks[j]?.v === '>') { j += 1; break; }
      return null;
    }
    const b = base.toLowerCase();
    const held = COLLECTIONS.has(b) ? args[0] : b === 'map' ? args[args.length - 1] : null;
    if (held) { elem = held.elem; elemQual = held.qual; }
    collection = COLLECTIONS.has(b) || b === 'map';
  }
  while (toks[j]?.v === '[' && toks[j + 1]?.v === ']') { j += 2; collection = true; }
  return { end: j, base, elem, qual: elemQual, baseQual: qual, collection };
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
 *   child(object, relationship) -> { object, field } for a child relationship that is in the source   (optional)
 *   isSwitch(object) -> true for a custom metadata type or a custom setting   (optional)
 *   isNamespace(name) -> true for the namespace of a package seen in the source   (optional)
 * @returns {{facts:object, edges:object[], unknowns:object[], handoffs:object[]}}
 */
export function analyzeApex(src, ctx) {
  const edges = [];
  const unknowns = [];
  const facts = {};
  const handoffs = [];
  const told = new Set();
  /** Write down a place the reader could not follow. The same thing on the same line is said once. */
  const unknown = (kind, detail, line) => { const k = `${kind}|${line}|${detail}`; if (told.has(k)) return; told.add(k); unknowns.push({ kind, detail, line }); };
  // A managed class comes back from the org as the single word "(hidden)": there is nothing to read.
  if (/^\s*\(hidden\)\s*$/.test(src)) {
    facts.restricted = true;
    unknown('restricted_body', 'The package hides the body of this class. What it reads, writes and calls cannot be known.', 1);
    return { facts, edges, unknowns, handoffs };
  }
  const toks = lexApex(src);
  const linkedIds = new Set();
  const touched = new Set();
  const at = (i) => toks[i] || {};
  const isDot = (t) => t.v === '.' || t.v === '?.';
  const lower = (t) => String(t?.v || '').toLowerCase();
  const self = (ctx.self || '').toLowerCase();
  const childOf = (object, rel) => (ctx.child ? ctx.child(object, rel) : null);
  const isSwitch = (object) => /__mdt$/i.test(String(object || '')) || Boolean(ctx.isSwitch?.(object));
  const isNamespace = (name) => Boolean(ctx.isNamespace?.(name));
  /** The token that closes the bracket opened at token `open` ("(", "[" or "{"). */
  const closeOf = (open) => { let d = 0; for (let j = open; j < toks.length; j++) { if (at(j).t !== 'op') continue; const v = at(j).v; if (v === '(' || v === '[' || v === '{') d++; else if (v === ')' || v === ']' || v === '}') { d--; if (d === 0) return j; } } return toks.length; };
  /** The token that opens the bracket closed at token `close`. */
  const openOf = (close) => { let d = 0; for (let j = close; j >= 0 && j > close - 400; j--) { if (at(j).t !== 'op') continue; const v = at(j).v; if (v === ')' || v === ']' || v === '}') d++; else if (v === '(' || v === '[' || v === '{') { d--; if (d === 0) return j; } } return -1; };
  /** The arguments of the call that opens at token `open`, as token ranges. */
  const argsOf = (open) => {
    const out = [];
    const close = closeOf(open);
    let d = 0;
    let angle = 0; // inside the angle brackets of a type: Map<Id, Case>
    let start = open + 1;
    for (let j = open + 1; j < close; j++) {
      if (at(j).t !== 'op') continue;
      const v = at(j).v;
      if (v === '(' || v === '[' || v === '{') d++;
      else if (v === ')' || v === ']' || v === '}') d--;
      else if (v === '<' && at(j - 1).t === 'id' && /^[A-Z]/.test(at(j - 1).v) && (at(j + 1).t === 'id' || at(j + 1).v === '>')) angle++;
      else if (v === '>' && angle > 0) angle--;
      else if (v === ',' && d === 0 && angle === 0) { out.push({ from: start, to: j }); start = j + 1; }
    }
    if (close > start) out.push({ from: start, to: close });
    return out;
  };

  // ---- pass 1: class bodies, methods and property blocks. A name declared in the body of a class is a field of that class.
  const member = new Array(toks.length).fill(false); // token sits in a class body, outside any method and any parentheses
  const methodAt = new Array(toks.length).fill(-1); // index of the method (or property block) a token sits in
  const classAt = new Array(toks.length).fill(-1); // index of the innermost class body a token sits in
  const accessor = new Set(); // the "{" of a get or set block inside a property
  const methods = [];
  const classes = []; // { name, parent }
  const typeNames = [];
  {
    let brace = 0;
    let paren = 0;
    let pendingClass = null;
    let pendingMethod = null;
    let current = null;
    const bodies = []; // { depth, cls } of each open class body
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      const inBody = bodies.length > 0 && bodies.at(-1).depth === brace && !current;
      if (tk.t === 'id' && ['class', 'interface', 'enum'].includes(tk.v.toLowerCase()) && toks[i - 1]?.v !== '.' && toks[i + 1]?.t === 'id') { pendingClass = toks[i + 1].v; typeNames.push({ name: toks[i + 1].v, kind: tk.v.toLowerCase(), i }); }
      else if (tk.t === 'op' && tk.v === '(') {
        // a name before "(" in a class body is a method, unless it is the name of an annotation: @AuraEnabled(cacheable=true)
        if (inBody && paren === 0 && toks[i - 1]?.t === 'id' && toks[i - 2]?.v !== '@') pendingMethod = { name: toks[i - 1].v, line: toks[i - 1].line, header: i };
        paren++;
      } else if (tk.t === 'op' && tk.v === ')') paren = Math.max(0, paren - 1);
      else if (tk.t === 'op' && tk.v === ';' && paren === 0 && inBody) pendingMethod = null; // a declaration without a body, or a field with a value
      else if (tk.t === 'op' && tk.v === '{') {
        brace++;
        if (pendingClass) { classes.push({ name: pendingClass, parent: bodies.length ? bodies.at(-1).cls : -1 }); bodies.push({ depth: brace, cls: classes.length - 1 }); pendingClass = null; pendingMethod = null; }
        else if (!current && bodies.length && bodies.at(-1).depth === brace - 1 && paren === 0) {
          // a block that opens directly in a class body: a method, a constructor, a property, or an initialiser
          const before = toks[i - 1];
          const isStatic = before?.t === 'id' && before.v.toLowerCase() === 'static';
          const prop = !pendingMethod && !isStatic && before?.t === 'id' ? before.v : null;
          methods.push({ name: pendingMethod?.name || prop || (isStatic ? '(static block)' : '(init)'), cls: classes[bodies.at(-1).cls].name, prop: Boolean(prop), line: pendingMethod?.line ?? tk.line, header: pendingMethod?.header ?? -1, start: i, end: toks.length, end_line: null });
          current = { index: methods.length - 1, depth: brace };
          pendingMethod = null;
        } else if (current && methods[current.index].prop && brace === current.depth + 1 && ['get', 'set'].includes(lower(toks[i - 1]))) accessor.add(i);
      } else if (tk.t === 'op' && tk.v === '}') {
        if (current && current.depth === brace) { methods[current.index].end = i; methods[current.index].end_line = tk.line; methodAt[i] = current.index; current = null; }
        else if (bodies.length && bodies.at(-1).depth === brace) bodies.pop();
        brace = Math.max(0, brace - 1);
      }
      member[i] = bodies.length > 0 && bodies.at(-1).depth === brace && paren === 0 && !current;
      classAt[i] = bodies.length ? bodies.at(-1).cls : -1;
      if (current) methodAt[i] = current.index;
    }
    // the header of a method (its parameters) belongs to the method too
    for (const [index, m] of methods.entries()) if (m.header >= 0) for (let i = m.header; i < m.start; i++) methodAt[i] = index;
  }
  const scopeName = (i) => { const m = methods[methodAt[i]]; return m ? `${m.cls}.${m.name}` : null; };

  // ---- names
  /** Types this file declares itself (the class, inner classes, enums): a call on one of them stays inside the file. */
  const ownTypes = new Set(typeNames.map((t) => t.name.toLowerCase()));
  /** What a qualified class name means: never the local class of the same short name when a namespace stands in front. */
  const resolveClass = (name, qual) => {
    if (!qual) return { cls: ctx.cls(name), known: Boolean(ctx.cls(name)) };
    const parts = String(qual).split('.');
    const q = parts[0];
    if (PLATFORM.has(q.toLowerCase())) return { cls: null, platform: true };
    if (ctx.cls(q)) return { cls: ctx.cls(q), known: true, inner: name }; // Outer.Inner: the outer class holds the code
    // ns.Helper is the class Helper of the package; ns.Outer.Inner is an inner class, and Outer holds the code
    const full = `${q}__${parts.length > 1 ? parts[1] : name}`;
    if (ctx.cls(full)) return { cls: ctx.cls(full), known: true, namespaced: true };
    return { cls: full, known: false, namespaced: true };
  };
  let serial = 0;
  /**
   * What a declared name holds: a record, an Apex class, or something else (which still hides a class of the same name).
   * Every declaration is its own thing: two variables called "c" in two blocks are two records. `key` names the record
   * the variable holds right now; it changes when the variable is given another record.
   */
  const typed = (elem, collection = false, qual = null) => {
    const id = `v${++serial}`;
    const o = qual ? null : ctx.object(elem);
    if (o) return { id, key: id, object: o, collection };
    const c = resolveClass(elem, qual);
    if (c.cls) return { id, key: id, cls: c.cls, known: c.known, collection };
    if (!qual && /^sobject$/i.test(String(elem))) return { id, key: id, other: true, generic: true, collection };
    if (!c.platform && !PLATFORM.has(String(elem).toLowerCase()) && !ownTypes.has(String(elem).toLowerCase()) && /^[A-Z]/.test(String(elem))) return { id, key: id, other: true, unresolved: elem };
    return { id, key: id, other: true };
  };
  const declAt = (i) => {
    const p = at(i - 1);
    if (isDot(p) || p.v === 'new' || p.v === '@') return null;
    const ty = typeAt(toks, i);
    if (!ty) return null;
    const name = toks[ty.end];
    if (name?.t !== 'id' || KEYWORDS.has(name.v.toLowerCase())) return null;
    if (![';', '=', ',', ')', ':', '{'].includes(at(ty.end + 1).v)) return null;
    return { name: name.v, elem: ty.elem, qual: ty.qual, end: ty.end, collection: ty.collection };
  };
  /** Further names of one declaration: "Case a = new Case(), b = new Case();" declares b too. */
  const moreNames = (d) => {
    const out = [];
    let depth = 0;
    for (let j = d.end + 1; j < toks.length; j++) {
      const t = at(j);
      if (t.t === 'op' && ['(', '[', '{'].includes(t.v)) depth++;
      else if (t.t === 'op' && [')', ']', '}'].includes(t.v)) { depth--; if (depth < 0) break; }
      else if (t.t === 'op' && (t.v === ';' || t.v === ':') && depth === 0) break;
      else if (t.t === 'op' && t.v === ',' && depth === 0 && at(j + 1).t === 'id' && !KEYWORDS.has(lower(at(j + 1))) && ['=', ',', ';'].includes(at(j + 2).v)) out.push(at(j + 1).v);
      else if (t.t === 'op' && t.v === '<' && depth === 0) break; // a generic type: the commas that follow are not more names
    }
    return out;
  };
  const fieldsByClass = new Map(); // class index -> Map(lower name -> variable)
  for (let i = 0; i < toks.length; i++) {
    if (!member[i] || toks[i].t !== 'id') continue;
    const d = declAt(i);
    if (!d) continue;
    if (!fieldsByClass.has(classAt[i])) fieldsByClass.set(classAt[i], new Map());
    for (const n of [d.name, ...moreNames(d)]) fieldsByClass.get(classAt[i]).set(n.toLowerCase(), typed(d.elem, d.collection, d.qual));
  }

  // ---- what each link carries: the method, the conditions around it, and its label
  let cursor = 0; // index of the token being read: every link is tagged with where the reader is
  const condStack = []; // { text, neg, kind: 'block' | 'stmt', depth }; neg is what holds in the else of this condition
  const conditionText = () => { const t = condStack.map((c) => c.text).join(' and '); return t ? (t.length > 220 ? `${t.slice(0, 217)}...` : t) : undefined; };
  const emit = (kind, dst, line, detail, sure = true, extra = {}) => {
    const e = { kind, dst, line, detail, sure, scope: scopeName(cursor) || (facts.declares === 'trigger' ? ctx.self || undefined : undefined), condition: conditionText(), ...extra };
    // a write gets its label when the method ends and it is known whether a save follows; everything else has it now
    if (!e.semantic && kind !== 'writes') e.semantic = defaultSemantic(kind);
    edges.push(e);
    return e;
  };

  // ---- which records are saved. Variables that hold the same record (a loop variable and its list, a record and the list
  // it was added to) form one group; a save of any of them, later in the same method, carries the assignments made before it.
  const TRIGGER_NEW = '#trigger.new';
  let group = new Map();
  let saves = []; // { key, at }: a save of this record was seen at this token
  let params = new Map(); // key of a parameter -> its position
  let pendingWrites = [];
  const find = (key) => { let n = key; while (group.has(n) && group.get(n) !== n) n = group.get(n); return n; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) group.set(ra, rb); };
  const membersOf = (root) => [...new Set([root, ...group.keys(), ...params.keys()])].filter((n) => find(n) === root);
  let beforeTrigger = false;
  const savedAfter = (root, pos) => saves.some((x) => find(x.key) === root && x.at > pos);
  const settleWrites = () => {
    for (const w of pendingWrites) {
      const root = find(w.key);
      const names = membersOf(root);
      const viaTrigger = names.includes(TRIGGER_NEW);
      const param = names.find((n) => params.has(n));
      if (w.edge.via) { w.edge.semantic = S.ASSIGNS; w.edge.detail = [w.edge.detail, 'on the related record; a save of that record is not seen'].filter(Boolean).join('; '); }
      else if (w.inline || savedAfter(root, w.at)) w.edge.semantic = S.MAY_WRITE;
      // inside "if (Trigger.isAfter)" the records are read-only: an assignment there is not saved by the trigger
      else if (viaTrigger && beforeTrigger && !(/Trigger\.isAfter/i.test(w.edge.condition || '') && !/Trigger\.isBefore/i.test(w.edge.condition || ''))) { w.edge.semantic = S.MAY_WRITE; w.edge.detail = [w.edge.detail, 'the record a before trigger is saving'].filter(Boolean).join('; '); }
      else {
        w.edge.semantic = S.ASSIGNS;
        if (param !== undefined) { w.edge.param = params.get(param); w.edge.detail = [w.edge.detail, 'on a record handed in by the caller; no save is seen in this method'].filter(Boolean).join('; '); }
      }
    }
    group = new Map(); saves = []; params = new Map(); pendingWrites = [];
  };
  const noteWrite = (edge, key, inline = false) => { if (edge && key) pendingWrites.push({ edge, key, inline, at: cursor }); else if (edge) edge.semantic = inline ? S.MAY_WRITE : S.ASSIGNS; };
  const noteSave = (key) => saves.push({ key, at: cursor });

  /** Follow a path of names from a record: Account.Owner.Name, My_Lookup__r.Field__c, Field__c. Returns the last link. */
  const walkPath = (startObject, parts, line, kind, extra) => {
    let last = null;
    const first = edges.length;
    sharedWalk(ctx, (k, dst, ln, detail, sure, x) => { last = emit(k, dst, ln, detail, sure, { ...(x || {}), ...(extra || {}) }); }, startObject, parts, line, kind, {
      onName: (m) => linkedIds.add(m.toLowerCase()), onObject: (o) => touched.add(o),
      onLost: (rel, rest) => unknown('unfollowed_path', `The relationship ${rel} could not be followed to its object, so ${rest.join('.')} after it is not linked.`, line),
    });
    return edges.length > first ? last : null;
  };

  // ---- scopes. A name declared in a block lives until that block ends. A name declared in parentheses (parameters, a
  // for header, a catch) belongs to what follows: a block, or one statement (which can hold blocks of its own).
  const scopes = []; // { map, kind: 'block' | 'stmt', depth }
  let pending = new Map();
  let parenDepth = 0;
  let braceDepth = 0;
  const fieldLookup = (low) => { for (let c = classAt[Math.min(cursor, toks.length - 1)] ?? -1; c >= 0; c = classes[c].parent) { const v = fieldsByClass.get(c)?.get(low); if (v) return v; } return fieldsByClass.get(-1)?.get(low); };
  const scopeLookup = (low) => {
    if (pending.has(low)) return pending.get(low);
    for (let k = scopes.length - 1; k >= 0; k--) if (scopes[k].map.has(low)) return scopes[k].map.get(low);
    return fieldLookup(low);
  };
  let viaThis = false; // the name being read stands after "this.": it is the field of the class
  const lookup = (low) => (viaThis ? fieldLookup(low) : scopeLookup(low));
  const isVar = (low) => lookup(low) !== undefined;
  const declare = (low, value) => { if (parenDepth > 0 || !scopes.length) pending.set(low, value); else scopes.at(-1).map.set(low, value); return value; };
  const continues = (i) => ['else', 'catch', 'finally'].includes(lower(at(i)));
  /** One statement ended at brace depth `depth`: names and conditions that only lived for that statement are gone. */
  let lastCond = null; // { text, neg } of the if that just ended: an else that follows belongs to it
  const endStatement = (nextIndex, closedAnIf = false) => {
    const top = () => condStack.at(-1);
    if (!continues(nextIndex)) {
      while (scopes.length && scopes.at(-1).kind === 'stmt' && scopes.at(-1).depth === braceDepth) scopes.pop();
      while (condStack.length && top().kind === 'stmt' && top().depth === braceDepth) lastCond = condStack.pop();
    } else if (lower(at(nextIndex)) === 'else' && !closedAnIf && condStack.length && top().kind === 'stmt' && top().depth === braceDepth) {
      // "if (a) x = 1; else ...": the else belongs to the if whose one statement just ended, and to no other
      lastCond = condStack.pop();
    }
  };

  /**
   * The record(s) a piece of code stands for: a record variable, a list of records, one entry of such a list,
   * or the records of the trigger. A cast in front does not change which records they are.
   */
  const recordKeyIn = (r) => {
    let from = r.from;
    const to = r.to;
    if (at(from).t === 'op' && at(from).v === '(') { const ty = typeAt(toks, from + 1); if (ty && at(ty.end).v === ')') from = ty.end + 1; }
    const own = lower(at(from)) === 'this' && isDot(at(from + 1));
    if (own) from += 2;
    const first = at(from);
    if (first.t !== 'id') return null;
    const n = to - from;
    /** The rest of the range is "[...]", ".get(...)" or ".values()": still the same records. */
    const entryOf = (k) => (at(k).t === 'op' && at(k).v === '[' && closeOf(k) === to - 1) || (isDot(at(k)) && /^(get|values)$/i.test(at(k + 1).v || '') && at(k + 2).v === '(' && closeOf(k + 2) === to - 1);
    if (!own && lower(first) === 'trigger' && isDot(at(from + 1)) && /^(new|newmap)$/i.test(at(from + 2).v || '')) return n === 3 || entryOf(from + 3) ? TRIGGER_NEW : null;
    const v = own ? fieldLookup(lower(first)) : scopeLookup(lower(first));
    if (!v?.object) return null;
    if (n === 1) return v.key;
    return v.collection && entryOf(from + 1) ? v.key : null;
  };
  const handsOver = (cls, method, open, line) => {
    const positions = argsOf(open).map((r, k) => { const key = recordKeyIn(r); return key && (key === TRIGGER_NEW || membersOf(find(key)).includes(TRIGGER_NEW)) ? k : -1; }).filter((k) => k >= 0);
    if (positions.length) handoffs.push({ cls, method, line, positions });
  };

  /** Does the dotted name at token i stand where a type stands (a declaration, a cast, new, a type argument)? */
  const typePosition = (i) => {
    if (member[i] || declAt(i)) return true;
    const before = at(i - 1);
    if (['new', 'extends', 'implements', 'instanceof'].includes(lower(before))) return true;
    const ty = typeAt(toks, i);
    if (!ty) return false;
    const after = at(ty.end);
    if (after.t === 'id' && !KEYWORDS.has(lower(after))) return true; // a declaration
    if ((before.v === '<' || before.v === ',') && (after.v === '>' || after.v === ',')) return true; // a type argument
    if (before.v === '(' && after.v === ')' && (at(ty.end + 1).t === 'id' || at(ty.end + 1).v === '(')) return true; // a cast
    return lower(at(i + 4)) === 'class' && isDot(at(i + 3));
  };
  const handled = new Set(); // member names an owner already read
  const skipped = new Set(); // names that are the target of a save statement: a path there is not a field read
  /** The dotted names that start at token j. */
  const pathFrom = (j) => { const parts = []; let k = j; while (at(k).t === 'id') { parts.push(at(k).v); handled.add(k); if (isDot(at(k + 1)) && at(k + 2).t === 'id') k += 2; else break; } return { parts, tail: at(k + 1) }; };
  /** A field path on a record whose object is known, reached through an index, a get() or a cast. */
  const accessFrom = (object, j, line, key, before) => {
    const { parts, tail } = pathFrom(j);
    if (!parts.length) return;
    touched.add(object);
    if (tail.v === '(') { parts.pop(); if (parts.length) walkPath(object, parts, line, 'reads'); return; }
    const write = ASSIGN.has(tail.v) || ['++', '--'].includes(before?.v);
    const e = walkPath(object, parts, line, write ? 'writes' : 'reads');
    if (write && e?.kind === 'writes') noteWrite(e, key);
  };

  /** The object a query selects from: the FROM that is not inside brackets. */
  const soqlObject = (text) => {
    const t = String(text).replace(/'(?:[^'\\]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ').match(/[A-Za-z_][\w.]*|[()]/g) || [];
    let d = 0;
    for (let k = 0; k < t.length; k++) { if (t[k] === '(') d++; else if (t[k] === ')') d--; else if (d === 0 && /^from$/i.test(t[k]) && t[k + 1]) return t[k + 1]; }
    return null;
  };

  /** Read a SOQL query: the object it selects from and every field it names, each with its own line. */
  function soql(text, line) {
    if (/^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*find\s/i.test(text)) { unknown('sosl', 'A SOSL search is not mapped to fields.', line); return; }
    const lineAt = (pos) => line + (text.slice(0, pos).match(/\n/g) || []).length;
    // A bind (":name", ":rec.Field__c", ":new Set<Id>(ids)") is Apex inside the query. It is taken out first, so that no
    // word of it is read as a field of the queried object.
    let clean = '';
    for (let p = 0; p < text.length;) {
      const c = text[p];
      if (c === "'") { let q = p + 1; while (q < text.length && text[q] !== "'") { if (text[q] === '\\') q++; q++; } clean += text.slice(p, q + 1); p = q + 1; continue; }
      if (c !== ':') { clean += c; p++; continue; }
      let q = p + 1;
      while (/\s/.test(text[q] || '')) q++;
      const start = q;
      const skip = (open, close) => { let d = 0; for (; q < text.length; q++) { if (text[q] === open) d++; else if (text[q] === close) { d--; if (d === 0) { q++; return; } } } };
      if (text[q] === '(') skip('(', ')');
      else {
        if (/^new\s/i.test(text.slice(q, q + 4))) q += 4;
        while (/[\w.?]/.test(text[q] || '')) q++;
        for (;;) {
          if (text[q] === '<') skip('<', '>');
          else if (text[q] === '(') skip('(', ')');
          else if (text[q] === '[') skip('[', ']');
          else if (text[q] === '.' && /[A-Za-z_]/.test(text[q + 1] || '')) { q++; while (/\w/.test(text[q] || '')) q++; }
          else break;
        }
      }
      const bind = text.slice(start, q);
      const simple = /^[A-Za-z_]\w*(?:\??\.[A-Za-z_]\w*)*$/.test(bind) ? bind.replace(/\?/g, '').split('.') : null;
      const v = simple ? scopeLookup(simple[0].toLowerCase()) : null;
      if (simple && simple.length > 1 && v?.object && !v.collection) walkPath(v.object, simple.slice(1), lineAt(p), 'reads');
      else if (!simple && (bind.match(/[A-Za-z_]\w*/g) || []).some((w) => scopeLookup(w.toLowerCase())?.object || /__(c|r)$/i.test(w))) unknown('soql_bind', 'A bind expression in a query is Apex code that works on a record. The reader did not follow it.', lineAt(p));
      clean += text.slice(p, q).replace(/[^\n]/g, ' ');
      p = q;
    }
    const t = [];
    const ln = [];
    // text in quotes, comments and numbers (dates and times included) are not names
    const re = /'(?:[^'\\]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\/|\d[\w.:+-]*|[A-Za-z_][\w.]*|[(),]/g;
    let m;
    while ((m = re.exec(clean))) { const v = m[0]; if (v[0] !== "'" && v[0] !== '/' && !/^\d/.test(v)) { t.push(v); ln.push(lineAt(m.index)); } }
    // TYPEOF ... END picks fields by the type of a parent: it is not mapped
    for (let k = 0; k < t.length; k++) {
      if (!/^typeof$/i.test(t[k])) continue;
      let e = k;
      while (e < t.length && !/^end$/i.test(t[e])) e++;
      unknown('soql_typeof', 'A TYPEOF clause in a query is not mapped to fields.', ln[k]);
      t.splice(k, e - k + 1);
      ln.splice(k, e - k + 1);
      k -= 1;
    }
    soqlTokens(t, ln, '', null);
  }
  function soqlTokens(t, ln, depthNote, parent) {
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
    let object;
    let known;
    let extra = { semantic: S.QUERIES };
    if (parent) {
      // a query inside SELECT names a child relationship of the outer object, not an object
      const child = childOf(parent, named.replace(/__r$/i, ''));
      if (!child) { unknown('child_query', `The child relationship "${named}" of ${parent} is not in the retrieved source, so the object it selects is not known.`, ln[from + 1]); return; }
      object = child.object;
      known = true;
      extra = { semantic: S.QUERIES_CHILD, via: named };
      depthNote = `child relationship ${named}`;
      const f = ctx.field(child.object, child.field);
      if (f) emit('reads', fieldRef(child.object, f.name), ln[from + 1], `the lookup behind ${named}`, f.known, { semantic: S.QUERIES_CHILD, via: named });
    } else {
      // whatever stands after FROM is an object; one the source does not know is linked as written, and not as sure
      object = ctx.object(named) || named;
      known = Boolean(ctx.object(named));
    }
    emit('queries', `CustomObject:${object}`, ln[from + 1], depthNote || undefined, known, extra);
    touched.add(object);
    const isName = (v) => /^[A-Za-z_]/.test(v || '') && !SOQL_WORDS.has(v.toLowerCase());
    const alias = isName(t[from + 2]) && /^[A-Za-z_]\w*$/.test(t[from + 2]) ? t[from + 2].toLowerCase() : null;
    const inNested = (k) => nested.some((r) => k >= r.start && k < r.end);
    for (let k = 0; k < t.length; k++) {
      if (inNested(k) || k === from + 1 || (alias && k === from + 2)) continue;
      const v = t[k];
      if (!/^[A-Za-z_]/.test(v)) continue;
      const low = v.toLowerCase();
      // FIELDS(ALL), FIELDS(STANDARD), FIELDS(CUSTOM): the fields are not named
      if (low === 'fields' && t[k + 1] === '(') { unknown('soql_fields', 'FIELDS() selects fields that the query does not name.', ln[k]); while (k < t.length && t[k] !== ')') k++; continue; }
      if (SOQL_WORDS.has(low) || DATE_LITERAL.test(v) || t[k + 1] === '(') continue;
      // USING SCOPE mine: the word after SCOPE is a filter scope, not a field
      if (/^scope$/i.test(t[k - 1] || '') && /^using$/i.test(t[k - 2] || '')) continue;
      // "COUNT(Id) total" and "Name n": a name right after a field or a function, in the select list, is an alias
      if (k < from && k > 0 && (t[k - 1] === ')' || isName(t[k - 1]))) continue;
      let parts = v.split('.');
      if (alias && parts[0].toLowerCase() === alias) parts = parts.slice(1);
      if (parts.length && parts[0].toLowerCase() === object.toLowerCase()) parts = parts.slice(1);
      if (parts.length) walkPath(object, parts, ln[k], 'reads', { semantic: parent ? S.QUERIES_CHILD : S.QUERIES });
    }
    for (const r of nested) {
      const inner = t.slice(r.start + 1, r.end - 1);
      const lines = ln.slice(r.start + 1, r.end - 1);
      if (r.before) soqlTokens(inner, lines, '', object);
      else soqlTokens(inner, lines, 'in a sub-query', null);
    }
  }

  /** In a condition: a read of a custom metadata record, a custom setting or a custom permission is a switch. */
  function guards(from, to, text, line) {
    for (let k = from; k < to; k++) {
      const tk = at(k);
      if (tk.t !== 'id' || isDot(at(k - 1))) continue;
      const low = tk.v.toLowerCase();
      const detail = `condition: ${text}`;
      if (low === 'featuremanagement' && isDot(at(k + 1)) && /^checkpermission$/i.test(at(k + 2).v || '') && at(k + 4).t === 'str') { emit('guarded_by', `CustomPermission:${at(k + 4).v}`, line, detail, true, { semantic: S.GUARDED_BY }); continue; }
      const direct = isVar(low) ? null : ctx.object(tk.v);
      const viaVar = scopeLookup(low)?.object;
      const object = direct && isSwitch(direct) ? direct : viaVar && isSwitch(viaVar) ? viaVar : null;
      if (!object) continue;
      // the field that is read from the switch: Setting__c.getInstance().Flag__c, or flag.Enabled__c
      let j = k + 1;
      let fieldName = null;
      if (direct && isDot(at(j)) && SWITCH_READS.has(String(at(j + 1).v || '').toLowerCase()) && at(j + 2).v === '(') {
        j = closeOf(j + 2);
        if (isDot(at(j + 1)) && at(j + 2).t === 'id') fieldName = at(j + 2).v;
      } else if (!direct && isDot(at(j)) && at(j + 1).t === 'id' && at(j + 2).v !== '(') fieldName = at(j + 1).v;
      else if (direct && !isDot(at(j))) continue; // the type used as a type, not read
      const f = fieldName ? ctx.field(object, fieldName) : null;
      emit('guarded_by', f ? fieldRef(object, f.name) : `CustomObject:${object}`, line, detail, f ? !f.missing : Boolean(ctx.object(object)), { semantic: S.GUARDED_BY });
      touched.add(object);
    }
  }

  /** The class a statement starts as a job: "new Job()" anywhere in it, else a variable that holds a class. */
  const jobClass = (from, pick) => {
    const end = (() => { for (let j = from; j < toks.length; j++) if (at(j).t === 'op' && at(j).v === ';') return j; return toks.length; })();
    for (let j = from; j < end; j++) if (at(j).v === 'new' && at(j).t === 'id') { const ty = typeAt(toks, j + 1); const c = ty ? resolveClass(ty.base, ty.baseQual) : {}; if (c.cls) return c; }
    const vars = [];
    for (let j = from; j < end; j++) if (at(j).t === 'id' && !isDot(at(j - 1)) && !isDot(at(j + 1))) { const v = lookup(lower(at(j))); if (v?.cls) vars.push(v); }
    const v = pick === 'last' ? vars.at(-1) : vars[0];
    return v ? { cls: v.cls, known: v.known } : null;
  };

  // ---- pass 2: walk the code in order
  let triggerObject = null;
  let methodNow = -1;
  let condPending = null;
  const literal = new Set(); // strings a reader understood as what they are (a query, a field name handed to get or put)
  const mentions = []; // { names, line, scope }: API names that only appear inside a text in quotes
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    cursor = i;
    if (methodAt[i] !== methodNow) { settleWrites(); methodNow = methodAt[i]; }
    if (condPending && i === condPending.at + 1) {
      condStack.push(tk.v === '{' && tk.t === 'op' ? { text: condPending.text, neg: condPending.neg, kind: 'block', depth: braceDepth + 1 } : { text: condPending.text, neg: condPending.neg, kind: 'stmt', depth: braceDepth });
      condPending = null;
    }
    if (tk.t === 'soql') { soql(tk.v, tk.line); continue; }
    if (tk.t === 'str') {
      // a text in quotes is text. An API name inside it is written down as a place to look, never as a use.
      const names = literal.has(i) ? [] : [...new Set(tk.v.match(/[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*__(?:c|mdt|e|b|x)\b/g) || [])];
      if (names.length) mentions.push({ names, line: tk.line, scope: scopeName(i) || undefined });
      continue;
    }
    if (tk.t === 'op') {
      if (tk.v === '@' && at(i + 1).t === 'id') {
        (facts.annotations ||= []).push(`@${at(i + 1).v}`);
        if (/^future$/i.test(at(i + 1).v)) facts.pendingFuture = true;
      } else if (tk.v === '(') {
        parenDepth++;
        // the method whose header this is: its parameters, and whether it runs later
        const m = methods.find((x) => x.header === i);
        if (m && facts.pendingFuture) { (facts.future_methods ||= []).push(m.name); delete facts.pendingFuture; }
      } else if (tk.v === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        // the names of a header that is not followed by a block live for the one statement that follows
        if (parenDepth === 0 && pending.size && !(at(i + 1).t === 'op' && at(i + 1).v === '{')) { scopes.push({ map: pending, kind: 'stmt', depth: braceDepth }); pending = new Map(); }
      } else if (tk.v === '{') {
        braceDepth++;
        if (accessor.has(i)) {
          settleWrites(); // the get block and the set block of a property are two pieces of code
          // inside "set", the word "value" is what the caller hands in: a value of the type of the property
          const prop = methods[methodAt[i]];
          const own = lower(at(i - 1)) === 'set' && prop ? fieldLookup(prop.name.toLowerCase()) : null;
          if (own) pending.set('value', { ...own, id: `v${++serial}`, key: `v${serial}` });
        }
        if (parenDepth === 0) { scopes.push({ map: pending, kind: 'block', depth: braceDepth }); pending = new Map(); } else scopes.push({ map: new Map(), kind: 'block', depth: braceDepth });
      } else if (tk.v === '}') {
        let closedAnIf = false;
        while (condStack.length && condStack.at(-1).depth >= braceDepth && !(condStack.at(-1).kind === 'block' && condStack.at(-1).depth === braceDepth)) condStack.pop();
        if (condStack.length && condStack.at(-1).kind === 'block' && condStack.at(-1).depth === braceDepth) { lastCond = condStack.pop(); closedAnIf = true; }
        while (scopes.length && !(scopes.at(-1).kind === 'block' && scopes.at(-1).depth === braceDepth)) scopes.pop();
        scopes.pop();
        braceDepth = Math.max(0, braceDepth - 1);
        if (parenDepth === 0) endStatement(i + 1, closedAnIf);
      } else if (tk.v === ';' && parenDepth === 0) {
        pending = new Map();
        endStatement(i + 1);
      }
      continue;
    }
    if (tk.t !== 'id' || skipped.has(i)) continue;
    const low = tk.v.toLowerCase();
    const prev = at(i - 1);
    const next = at(i + 1);
    viaThis = isDot(prev) && lower(at(i - 2)) === 'this' && !isDot(at(i - 3));
    /** A statement starts right after this token. */
    const opensStatement = (k) => k < 0 || (at(k).t === 'op' && [';', '{', '}', ')'].includes(at(k).v)) || ['else', 'do'].includes(lower(at(k)));

    if (low === 'trigger' && at(i + 2).v?.toLowerCase() === 'on' && at(i + 3).t === 'id' && !triggerObject) {
      triggerObject = ctx.object(at(i + 3).v) || at(i + 3).v;
      const events = [];
      let j = i + 5;
      while (j < toks.length && at(j).v !== ')') { if (at(j).t === 'id' && at(j + 1).t === 'id') { events.push(`${at(j).v} ${at(j + 1).v}`.toLowerCase()); j += 2; } else j++; }
      facts.object = triggerObject;
      facts.events = events;
      facts.declares = 'trigger';
      beforeTrigger = events.some((e) => /^before (insert|update)$/.test(e));
      emit('runs_on', `CustomObject:${triggerObject}`, tk.line, events.join(', '), true, { semantic: S.RUNS_ON });
      touched.add(triggerObject);
      i += 3;
      continue;
    }
    if (['class', 'interface'].includes(low) && at(i + 1).t === 'id' && !isDot(prev)) {
      if (!facts.declares) {
        facts.declares = low;
        const mods = [];
        for (let k = i - 1; k >= 0 && at(k).t === 'id' && KEYWORDS.has(at(k).v.toLowerCase()); k--) mods.push(at(k).v.toLowerCase());
        if (mods.includes('virtual')) facts.open_to_override = 'virtual';
        if (mods.includes('abstract')) facts.open_to_override = 'abstract';
      }
      let j = i + 2;
      if (at(j).v?.toLowerCase() === 'extends') {
        // an interface can extend several interfaces
        j += 1;
        for (;;) {
          const ty = typeAt(toks, j);
          if (!ty) break;
          const c = resolveClass(ty.base, ty.baseQual);
          if (c.cls) emit('extends', `ApexClass:${c.cls}`, at(j).line, undefined, c.known !== false, { semantic: S.STRUCTURE });
          j = ty.end;
          if (at(j).v === ',') j += 1; else break;
        }
      }
      if (at(j).v?.toLowerCase() === 'implements') {
        j += 1;
        for (;;) {
          const ty = typeAt(toks, j);
          if (!ty) break;
          const c = resolveClass(ty.base, ty.baseQual);
          if (c.cls) emit('implements', `ApexClass:${c.cls}`, at(j).line, undefined, c.known !== false, { semantic: S.STRUCTURE });
          (facts.implements ||= []).push(ty.base);
          j = ty.end;
          if (at(j).v === ',') j += 1; else break;
        }
      }
      continue;
    }
    if (low === 'if' && next.v === '(' && !isDot(prev)) {
      const j = closeOf(i + 1);
      const text = toks.slice(i + 2, j).map((x) => (x.t === 'str' ? `'${x.v}'` : x.t === 'soql' ? '[query]' : x.v)).join(' ').replace(/\s*\.\s*/g, '.').replace(/\s*\(\s*/g, '(').replace(/\s*\)/g, ')').replace(/\s+,/g, ',').slice(0, 160);
      // "else if (b)" holds when nothing before it in the chain held, and b does
      const chain = prev.v?.toLowerCase() === 'else' && lastCond ? lastCond.neg : null;
      const one = /\|\||\?/.test(text) ? `(${text})` : text;
      guards(i + 2, j, text, tk.line);
      condPending = { text: chain ? `${chain} and ${one}` : text, neg: chain ? `${chain} and not (${text})` : `not (${text})`, at: j };
      if (chain) lastCond = null;
      continue;
    }
    // "when else" of a switch is not the else of an if
    if (low === 'else' && lower(next) !== 'if' && lower(prev) !== 'when' && lastCond) { condPending = { text: lastCond.neg, neg: lastCond.text, at: i }; lastCond = null; continue; }

    if (isDot(prev) && !viaThis) {
      // a member name. Its owner read it, or the owner is something the reader did not follow.
      if (handled.has(i)) continue;
      const owner = at(i - 2);
      if (owner.t === 'op' && (owner.v === ')' || owner.v === ']') && next.v !== '(' && !NOT_A_FIELD.has(low)) {
        // a cast names the type in so many words: ((Case) something).Status
        const open = owner.v === ')' ? openOf(i - 2) : -1;
        const cast = open >= 0 && at(open + 1).v === '(' ? typeAt(toks, open + 2) : null;
        const castObject = cast && at(cast.end).v === ')' && !cast.baseQual ? ctx.object(cast.base) : null;
        if (castObject) accessFrom(castObject, i, tk.line, null, null);
        else unknown('unfollowed_access', `.${tk.v} is read or set on a value whose type the reader did not follow (the result of a call, an entry of a list, a cast to something that is not an object of the org).`, tk.line);
      }
      continue;
    }

    // a parameter or a local
    if (!member[i]) {
      const d = declAt(i);
      if (d) {
        const inHeader = methodAt[i] >= 0 && i < methods[methodAt[i]].start && i > methods[methodAt[i]].header;
        const names = [d.name, ...(inHeader ? [] : moreNames(d))];
        const vars = names.map((n) => declare(n.toLowerCase(), typed(d.elem, d.collection, d.qual)));
        const v = vars[0];
        if (inHeader && v.object) params.set(v.key, Math.max(0, argsOf(methods[methodAt[i]].header).findIndex((r) => i >= r.from && i < r.to)));
        // names that now mean the same record
        const after = at(d.end + 1);
        if (v.object && (after.v === ':' || after.v === '=')) {
          const stop = (() => { let depth = 0; for (let j = d.end + 2; j < toks.length; j++) { const t = at(j); if (t.t !== 'op') continue; if (['(', '[', '{'].includes(t.v)) depth++; else if ([')', ']', '}'].includes(t.v)) { if (depth === 0) return j; depth--; } else if ((t.v === ';' || t.v === ',') && depth === 0) return j; } return toks.length; })();
          const key = recordKeyIn({ from: d.end + 2, to: stop });
          if (key) union(v.key, key);
        }
      }
    }

    // DML statements: insert x; update x; delete [SELECT ...];
    if (DML.has(low) && (i === 0 || [';', '{', '}', ')'].includes(prev.v) || prev.v?.toLowerCase() === 'else') && !['.', '=', ';'].includes(next.v)) {
      // "insert as user x": the words say in which mode the save runs
      let first = lower(next) === 'as' && ['user', 'system'].includes(lower(at(i + 2))) ? i + 3 : i + 1;
      // "update this.rec;" names the field of the class
      const ownField = lower(at(first)) === 'this' && isDot(at(first + 1));
      if (ownField) { skipped.add(first); first += 2; skipped.add(first); }
      const target = at(first);
      const targetVar = (name) => (ownField ? fieldLookup(name) : scopeLookup(name));
      const semantic = low === 'delete' ? S.MAY_DELETE : S.MAY_PERSIST;
      let object = null;
      if (target.t === 'soql') { const named = soqlObject(target.v); object = named ? ctx.object(named) || named : null; }
      else if (target.v === 'new' && target.t === 'id') {
        const ty = typeAt(toks, first + 1);
        object = ty ? ctx.object(ty.elem) : null;
        // update new List<Case>{ a, b }: the records in the braces are saved
        if (ty && at(ty.end).v === '{' && SAVES.has(low)) for (const r of argsOf(ty.end)) { const key = recordKeyIn(r); if (key) noteSave(key); }
      } else if (target.t === 'id' && !isDot(at(first + 1)) && at(first + 1).v !== '(') {
        const v = targetVar(lower(target));
        object = v?.object || null;
        if (object && SAVES.has(low)) noteSave(v.key);
      } else if (target.t === 'id' && isDot(at(first + 1))) {
        // "update byId.values();" saves the records of the map. Any other path ("update acc.Contacts;") is a related
        // record or list: its object is not worked out, and the path is not read as a field.
        const v = targetVar(lower(target));
        if (v?.collection && v.object && /^values$/i.test(at(first + 2).v || '') && at(first + 3).v === '(') { object = v.object; if (SAVES.has(low)) noteSave(v.key); }
        for (let j = first; at(j).t === 'id' || isDot(at(j)); j++) skipped.add(j);
      }
      if (object) { emit('dml', `CustomObject:${object}`, tk.line, low, true, { semantic }); touched.add(object); }
      else unknown('dml_target', `A "${low}" statement works on a value whose record type could not be worked out.`, tk.line);
      continue;
    }

    if (low === 'new') {
      const ty = typeAt(toks, i + 1);
      if (!ty) continue;
      const object = ty.baseQual ? null : ctx.object(ty.base);
      if (object && at(ty.end).v === '(') {
        touched.add(object);
        // which record this is: the variable it is given to, the list it is added to, or nothing that has a name
        const holder = at(i - 1).v === '=' && at(i - 2).t === 'id' && (!isDot(at(i - 3)) || lower(at(i - 4)) === 'this') ? scopeLookup(lower(at(i - 2))) : null;
        const list = at(i - 1).v === '(' && /^(add|addall)$/i.test(at(i - 2).v || '') && isDot(at(i - 3)) && at(i - 4).t === 'id' ? scopeLookup(lower(at(i - 4))) : null;
        const key = holder?.object ? holder.key : list?.object && list.collection ? list.key : null;
        // the statement itself saves it: "insert new Case(...)", "Database.insert(new Case(...))"
        const inline = (SAVES.has(lower(at(i - 1))) && !isDot(at(i - 2))) || (at(i - 1).v === '(' && SAVES.has(lower(at(i - 2))) && /^database$/i.test(at(i - 4).v || ''));
        for (const r of argsOf(ty.end)) {
          if (at(r.from).t !== 'id' || at(r.from + 1).v !== '=') continue;
          const f = ctx.field(object, at(r.from).v);
          if (f) { const e = emit('writes', fieldRef(object, f.name), at(r.from).line, 'set when the record is created in code', !f.missing); noteWrite(e, key, inline); linkedIds.add(lower(at(r.from))); }
        }
      } else if (!object) {
        const c = resolveClass(ty.base, ty.baseQual);
        if (c.cls && c.cls.toLowerCase() !== self) emit('calls', `ApexClass:${c.cls}`, tk.line, 'new', c.known !== false, { semantic: S.CALLS });
      }
      continue;
    }

    // a record variable that is given another record: what was assigned through it before belongs to the old one
    if (next.v === '=' && next.t === 'op' && (opensStatement(i - 1) || (viaThis && opensStatement(i - 3)))) {
      const v = lookup(low);
      if (v?.object) {
        v.key = `${v.id}#${++serial}`;
        let end = i + 2;
        while (end < toks.length && !(at(end).t === 'op' && at(end).v === ';')) end++;
        const key = recordKeyIn({ from: i + 2, to: end });
        if (key) union(v.key, key);
      }
    }

    if (isDot(next) && at(i + 2).t === 'id') {
      const mem = at(i + 2);
      const mlow = mem.v.toLowerCase();
      const after = at(i + 3);

      if (low === 'database' && !isVar(low)) {
        if (DML.has(mlow) && after.v === '(') {
          const [first] = argsOf(i + 3);
          const semantic = mlow === 'delete' ? S.MAY_DELETE : S.MAY_PERSIST;
          let object = null;
          if (first && at(first.from).v === 'new') { const ty = typeAt(toks, first.from + 1); object = ty ? ctx.object(ty.elem) : null; if (ty && at(ty.end).v === '{' && SAVES.has(mlow)) for (const r of argsOf(ty.end)) { const key = recordKeyIn(r); if (key) noteSave(key); } }
          else if (first && first.to - first.from === 1 && at(first.from).t === 'id') { const v = lookup(lower(at(first.from))); object = v?.object || null; if (object && SAVES.has(mlow)) noteSave(v.key); }
          else if (first && at(first.from).t === 'id' && isDot(at(first.from + 1))) {
            const v = lookup(lower(at(first.from)));
            if (v?.collection && v.object && /^values$/i.test(at(first.from + 2).v || '') && at(first.from + 3).v === '(') { object = v.object; if (SAVES.has(mlow)) noteSave(v.key); }
            for (let j = first.from; j < first.to && (at(j).t === 'id' || isDot(at(j))); j++) skipped.add(j);
          }
          else if (first && at(first.from).t === 'soql') { const named = soqlObject(at(first.from).v); object = named ? ctx.object(named) || named : null; }
          if (object) { emit('dml', `CustomObject:${object}`, tk.line, mlow, true, { semantic }); touched.add(object); }
          else unknown('dml_target', `Database.${mem.v} works on a value whose record type could not be worked out.`, tk.line);
        } else if (['query', 'getquerylocator', 'countquery', 'querywithbinds'].includes(mlow)) {
          if (at(i + 4).t === 'str' && [')', ','].includes(at(i + 5).v)) { literal.add(i + 4); soql(at(i + 4).v, at(i + 4).line); }
          else unknown('dynamic_soql', `Database.${mem.v} runs a query that is built at run time, so its fields are not known.`, tk.line);
        } else if (mlow === 'executebatch') {
          const c = jobClass(i + 4, 'first');
          if (c) emit('enqueues', `ApexClass:${c.cls}`, tk.line, 'batch', c.known !== false, { semantic: S.SCHEDULES, phase: 'after_commit' });
          else unknown('async_target', 'Database.executeBatch starts a batch whose class could not be worked out.', tk.line);
        }
        continue;
      }
      if (low === 'system' && !isVar(low) && ['enqueuejob', 'schedule', 'schedulebatch'].includes(mlow)) {
        const how = mlow === 'enqueuejob' ? 'queueable' : 'scheduled';
        // System.schedule(name, cron, job): the job is the last argument; System.enqueueJob(job): the first
        const c = jobClass(i + 4, mlow === 'enqueuejob' ? 'first' : 'last');
        if (c) emit('enqueues', `ApexClass:${c.cls}`, tk.line, how, c.known !== false, { semantic: S.SCHEDULES, phase: 'after_commit' });
        else unknown('async_target', `System.${mem.v} starts a job whose class could not be worked out.`, tk.line);
        continue;
      }
      if (low === 'eventbus' && !isVar(low) && mlow === 'publish') {
        let object = null;
        for (let j = i + 4; j < toks.length && at(j).v !== ';' && j < i + 12; j++) {
          if (at(j).v === 'new') { object = ctx.object(typeAt(toks, j + 1)?.elem || '') || (/__e$/i.test(typeAt(toks, j + 1)?.elem || '') ? typeAt(toks, j + 1).elem : null); break; }
          const v = lookup(String(at(j).v).toLowerCase());
          if (v?.object) { object = v.object; break; }
        }
        if (object) emit('enqueues', `CustomObject:${object}`, tk.line, 'platform event', Boolean(ctx.object(object)), { semantic: S.SCHEDULES, phase: 'after_commit' });
        else unknown('async_target', 'EventBus.publish sends an event whose type could not be worked out.', tk.line);
        continue;
      }
      if (low === 'type' && !isVar(low) && mlow === 'forname') { unknown('dynamic_type', 'Type.forName creates a class by name at run time.', tk.line); continue; }
      if (low === 'schema' && !isVar(low) && mlow === 'getglobaldescribe') { unknown('dynamic_describe', 'Schema.getGlobalDescribe looks objects up by name at run time.', tk.line); continue; }
      // Schema.SObjectType.Case and Schema.SObjectType.Case.fields.Status: tokens that name an object and a field
      if (low === 'schema' && !isVar(low) && mlow === 'sobjecttype' && isDot(after) && at(i + 4).t === 'id') {
        const o = ctx.object(at(i + 4).v);
        if (o) {
          touched.add(o);
          const fieldTok = isDot(at(i + 5)) && /^fields$/i.test(at(i + 6).v || '') && isDot(at(i + 7)) && at(i + 8).t === 'id' ? at(i + 8) : null;
          const f = fieldTok ? ctx.field(o, fieldTok.v) : null;
          if (f) { emit('refers', fieldRef(o, f.name), tk.line, 'schema token', f.known, { semantic: S.REFERENCES }); linkedIds.add(lower(fieldTok)); }
          else emit('refers', `CustomObject:${o}`, tk.line, 'schema token', true, { semantic: S.REFERENCES });
        }
        continue;
      }
      if ((low === 'label' && !isVar(low)) || (low === 'system' && mlow === 'label' && isDot(after))) {
        const name = low === 'label' ? mem.v : at(i + 4).v;
        if (name) emit('refers', `CustomLabel:${name}`, tk.line, undefined, true, { semantic: S.REFERENCES });
        continue;
      }
      // Trigger.new[0].Field, Trigger.newMap.get(id).Field: a record of the object the trigger is on
      if (low === 'trigger' && !isVar(low) && triggerObject && ['new', 'old', 'newmap', 'oldmap'].includes(mlow)) {
        const isNew = mlow.startsWith('new');
        let close = -1;
        if (after.v === '[') close = closeOf(i + 3);
        else if (isDot(after) && /^get$/i.test(at(i + 4).v || '') && at(i + 5).v === '(') close = closeOf(i + 5);
        if (close > 0 && isDot(at(close + 1)) && at(close + 2).t === 'id') accessFrom(triggerObject, close + 2, tk.line, isNew ? TRIGGER_NEW : null, prev);
        continue;
      }

      const v = lookup(low);
      if (v?.collection) {
        if (after.v === '(' && v.object) {
          // list.add(record), map.put(key, record): from now on a save of the collection saves the record too
          const args = argsOf(i + 3);
          const held = mlow === 'put' ? args.slice(-1) : ['add', 'addall', 'putall'].includes(mlow) ? args : [];
          // a list that is emptied no longer holds what was added to it before
          if (mlow === 'clear') v.key = `${v.id}#${++serial}`;
          for (const r of held) { const key = recordKeyIn(r); if (key) union(key, v.key); }
          // list.get(0).Field, map.get(key).Field: a record of the collection
          const close = closeOf(i + 3);
          if (mlow === 'get' && isDot(at(close + 1)) && at(close + 2).t === 'id') accessFrom(v.object, close + 2, tk.line, v.key, prev);
        }
        continue; // a call on the collection, not on a record
      }
      if (v?.object) {
        touched.add(v.object);
        // collect the dotted path after the variable
        const parts = [];
        let j = i + 2;
        while (at(j).t === 'id') { parts.push(at(j).v); handled.add(j); if (isDot(at(j + 1)) && at(j + 2).t === 'id') j += 2; else break; }
        const tail = at(j + 1);
        if (tail.v === '(') {
          const method = parts.pop().toLowerCase();
          if (parts.length === 0 && ['get', 'put', 'isset'].includes(method)) {
            const arg = at(j + 2);
            if (arg.t === 'str' && [')', ','].includes(at(j + 3).v)) {
              literal.add(j + 2);
              const f = ctx.field(v.object, arg.v) || (/__r$/i.test(arg.v) ? ctx.field(v.object, arg.v.replace(/__r$/i, '__c')) : null);
              if (f) { const e = emit(method === 'put' ? 'writes' : 'reads', fieldRef(v.object, f.name), tk.line, `by name in ${method}()`, !f.missing, method === 'put' ? {} : { semantic: S.READS }); if (method === 'put') noteWrite(e, v.key); }
            } else unknown('dynamic_field', `${tk.v}.${method}() uses a field name that is only known at run time.`, tk.line);
          } else if (parts.length === 0 && ['getsobject', 'getsobjects'].includes(method)) {
            // the name handed in is a relationship, not a field: the lookup field behind it is what is read
            const arg = at(j + 2);
            if (arg.t === 'str' && [')', ','].includes(at(j + 3).v)) {
              literal.add(j + 2);
              const custom = /__r$/i.test(arg.v) ? ctx.field(v.object, arg.v.replace(/__r$/i, '__c')) : null;
              if (custom) emit('reads', fieldRef(v.object, custom.name), tk.line, `through ${arg.v} in ${method}()`, custom.known, { semantic: S.READS });
              else if (method === 'getsobject' && !/__/.test(arg.v)) emit('reads', fieldRef(v.object, `${arg.v}Id`), tk.line, `through ${arg.v} in ${method}()`, false, { semantic: S.READS });
            } else unknown('dynamic_field', `${tk.v}.${method}() uses a relationship name that is only known at run time.`, tk.line);
          } else if (parts.length) {
            // acc.Contacts.size(): a list method on a standard name means a child relationship, not a field
            if (LIST_METHODS.has(method) && !/__c$/i.test(parts.at(-1))) parts.pop();
            if (parts.length) walkPath(v.object, parts, tk.line, 'reads');
          }
        } else {
          // "for (Contact c : acc.Contacts)" and "acc.Contacts[0]": the same, a child relationship
          // also "List<Contact> cs = acc.Contacts;": a field never holds a list of records
          const intoList = prev.v === '=' && at(i - 2).t === 'id' && Boolean(scopeLookup(lower(at(i - 2)))?.collection) && Boolean(scopeLookup(lower(at(i - 2)))?.object) && tail.v === ';';
          const childList = !/__c$/i.test(parts.at(-1) || '') && (tail.v === '[' || (prev.v === ':' && tail.v === ')') || intoList);
          if (childList) parts.pop();
          const write = ASSIGN.has(tail.v) || ['++', '--'].includes(prev.v);
          if (parts.length) { const e = walkPath(v.object, parts, tk.line, write ? 'writes' : 'reads'); if (write && e?.kind === 'writes') noteWrite(e, v.key); }
        }
        continue;
      }
      if (v?.cls) {
        if (after.v === '(' && v.cls.toLowerCase() !== self) { emit('calls', `ApexClass:${v.cls}`, tk.line, mem.v, v.known !== false, { semantic: S.CALLS, receiver: tk.v }); handsOver(v.cls, mem.v, i + 3, tk.line); }
        continue;
      }
      if (v?.unresolved && after.v === '(') { unknown('unresolved_receiver', `${tk.v}.${mem.v}() is a call on a value of type ${v.unresolved}, which is not in the retrieved source. What it runs is not known.`, tk.line); continue; }
      // a record whose object is not said (SObject): the field is only known by a name, at best
      if (v?.generic && after.v === '(' && ['get', 'put', 'getsobject', 'getsobjects'].includes(mlow)) {
        const arg = at(i + 4);
        if (arg.t === 'str') literal.add(i + 4);
        unknown('dynamic_field', `${tk.v}.${mem.v}(${arg.t === 'str' ? `'${arg.v}'` : '...'}) works on a record whose object is not known here, so the field cannot be linked.`, tk.line);
        continue;
      }
      if (v) continue; // a variable of another type (a String named like a class): not a call on that class
      const c = ctx.cls(tk.v);
      if (c && c.toLowerCase() !== self) {
        emit(after.v === '(' ? 'calls' : 'refers', `ApexClass:${c}`, tk.line, mem.v, true, { semantic: after.v === '(' ? S.CALLS : S.REFERENCES });
        if (after.v === '(') handsOver(c, mem.v, i + 3, tk.line);
        continue;
      }
      const o = ctx.object(tk.v);
      if (o) {
        touched.add(o);
        if (mlow === 'sobjecttype' || mlow === 'getsobjecttype') emit('refers', `CustomObject:${o}`, tk.line, undefined, true, { semantic: S.REFERENCES });
        else if (mlow === 'fields' && isDot(after) && at(i + 4).t === 'id') { const f = ctx.field(o, at(i + 4).v); if (f) emit('refers', fieldRef(o, f.name), tk.line, 'schema token', true, { semantic: S.REFERENCES }); }
        // Case.Status as a token: a custom field or one with a file is sure; a standard name is a field as far as anybody can tell
        else if (after.v !== '(' && !NOT_A_FIELD.has(mlow)) { const f = ctx.field(o, mem.v); if (f) { emit('refers', fieldRef(o, f.name), tk.line, 'schema token', f.known, { semantic: S.REFERENCES }); linkedIds.add(mlow); } }
        continue;
      }
      // ns.Helper.run(): a class of a package. It is never the local class that happens to have the same short name.
      if (!PLATFORM.has(low) && !KEYWORDS.has(low) && !ownTypes.has(low) && isDot(after) && at(i + 4).t === 'id') {
        const full = ctx.cls(`${tk.v}__${mem.v}`);
        const call = at(i + 5).v === '(';
        if (full || isNamespace(tk.v)) emit(call ? 'calls' : 'refers', `ApexClass:${full || `${tk.v}__${mem.v}`}`, tk.line, at(i + 4).v, Boolean(full), { semantic: call ? S.CALLS : S.REFERENCES });
        else if (call && /^[A-Za-z]/.test(tk.v)) unknown('unresolved_receiver', `${tk.v}.${mem.v}.${at(i + 4).v}() is a call on something that is not in the retrieved source (a class of a package, or an inner class of a class that was not retrieved). What it runs is not known.`, tk.line);
        continue;
      }
      // a name that is neither a variable, a class of the source, an object nor a platform class
      if (!PLATFORM.has(low) && !KEYWORDS.has(low) && !ownTypes.has(low)) {
        if (after.v === '(' && /^[A-Z]/.test(tk.v)) unknown('unresolved_receiver', `${tk.v}.${mem.v}() is a call on ${tk.v}, which is not a class in the retrieved source. What it runs is not known.`, tk.line);
        // A value this file does not declare, used as a value: by convention a name that starts with a small letter is
        // a variable (often a field of a parent class). Where the name stands for a type, nothing is said.
        else if (after.v !== '(' && /^[a-z]/.test(tk.v) && !NOT_A_FIELD.has(mlow) && !isNamespace(tk.v) && !typePosition(i)) unknown('unfollowed_access', `.${mem.v} is read or set on "${tk.v}", which this file does not declare (a field of a parent class, for example). Its type is not known here.`, tk.line);
      }
      continue;
    }

    // rows[0].Field: a record of a list
    if (next.v === '[' && next.t === 'op') {
      const v = lookup(low);
      if (v?.collection && v.object) { const close = closeOf(i + 1); if (isDot(at(close + 1)) && at(close + 2).t === 'id') accessFrom(v.object, close + 2, tk.line, v.key, prev); continue; }
    }

    // a bare name: a class or an object used as a type
    if (KEYWORDS.has(low)) continue;
    const c = ctx.cls(tk.v);
    if (c && c.toLowerCase() !== self && !isVar(low)) { emit('refers', `ApexClass:${c}`, tk.line, 'used as a type', true, { semantic: S.REFERENCES }); continue; }
    const o = ctx.object(tk.v);
    if (o && !isVar(low)) { emit('refers', `CustomObject:${o}`, tk.line, 'used as a type', true, { semantic: S.REFERENCES }); touched.add(o); }
  }
  cursor = toks.length;
  settleWrites();

  // ---- custom field names the code mentions without a typed path (weaker, marked as inferred)
  const seen = new Set();
  for (const tk of toks) {
    if (tk.t !== 'id' || !/__c$/i.test(tk.v)) continue;
    const low = tk.v.toLowerCase();
    if (linkedIds.has(low) || seen.has(low) || ctx.object(tk.v)) continue;
    seen.add(low);
    const owners = (ctx.fieldOwners(tk.v) || []).filter((o) => touched.has(o));
    if (owners.length === 1) { const f = ctx.field(owners[0], tk.v); if (f) edges.push({ kind: 'refers', dst: fieldRef(owners[0], f.name), line: tk.line, detail: 'named in the code; the record it belongs to was not followed', sure: false, semantic: S.REFERENCES }); }
    else if (owners.length > 1) unknown('ambiguous_field', `${tk.v} is a field of ${owners.length} objects this file touches (${owners.slice(0, 4).join(', ')}). The reader could not tell which one is meant here.`, tk.line);
  }

  // ---- API names that only stand inside a text in quotes: each place is an unknown with its line. Where the name can
  // only mean one component, a weak link (never a write, never proven) says which one.
  for (const m of mentions) {
    const targets = [];
    for (const name of m.names) {
      const o = ctx.object(name);
      if (o) { targets.push(`CustomObject:${o}`); continue; }
      const all = ctx.fieldOwners(name) || [];
      const near = all.filter((x) => touched.has(x));
      const owner = all.length === 1 ? all[0] : near.length === 1 ? near[0] : null;
      const f = owner ? ctx.field(owner, name) : null;
      if (f) targets.push(fieldRef(owner, f.name));
    }
    for (const dst of new Set(targets)) edges.push({ kind: 'refers', dst, line: m.line, detail: 'named inside a text in quotes; whether it is used is only known when the code runs', sure: false, semantic: S.REFERENCES, scope: m.scope, mention: true });
    unknown('string_mention', `A text in quotes names ${m.names.join(', ')}. Whether that text is used as a field or object name is only known when the code runs.`, m.line);
  }

  delete facts.pendingFuture;
  if (facts.annotations) facts.annotations = [...new Set(facts.annotations)];
  if (facts.future_methods) facts.future_methods = [...new Set(facts.future_methods)];
  // A record Id written into the code works in one org only.
  const ids = toks.filter((t) => t.t === 'str' && /^(00|01|0[A-Za-z]|a[0-9A-Za-z])[0-9A-Za-z]{13}(?:[0-9A-Za-z]{3})?$/.test(t.v) && /[0-9]/.test(t.v) && /[A-Za-z]/.test(t.v)).length;
  if (ids) facts.hardcoded_ids = ids;
  facts.is_async = Boolean((facts.implements || []).some((x) => /^(queueable|batchable|schedulable)$/i.test(x.split('.').pop())) || (facts.annotations || []).some((a) => /^@future$/i.test(a)));
  const scopesSeen = methods.filter((m) => !m.name.startsWith('(')).map((m) => ({ name: `${m.cls}.${m.name}`, line: m.line, end_line: m.end_line }));
  if (scopesSeen.length) facts.method_scopes = scopesSeen.length;
  return { facts, edges, unknowns, handoffs, methods: scopesSeen };
}
