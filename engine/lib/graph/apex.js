// Reads an Apex class or trigger and says, with line numbers, what it reads,
// writes, queries, changes and calls. It works on tokens (comments and strings
// are understood), not on plain text search, and it follows the declared type of
// each variable inside the block that declares it. It is not a full compiler:
// what is only known at run time (dynamic SOQL, a field name built as a string,
// a class created by name, a call on something whose type is not in the source)
// is reported as "unknown" with its line instead of being guessed.
//
// Every link also says:
//   scope      the method it was seen in (Class.method)
//   condition  the if-conditions around it, as written
//   semantic   the exact label (see semantics.js). An assignment is ASSIGNS
//              until a save of the same record is seen in the same method, or
//              the record is the one a before trigger is saving: then MAY_WRITE.
import { walkPath as sharedWalk, fieldRef } from './resolve.js';
import { S } from './semantics.js';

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
const DATE_LITERAL = /^(this|last|next|n)_\w+$/i;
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
  'describefieldresult', 'displaytype', 'picklistentry', 'recordtypeinfo', 'childrelationship', 'soaptype', 'batchable', 'allowscallouts', 'stateful', 'raisesplatformevents']);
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

/**
 * Read a type that starts at token i. Returns { end, base, elem, qual, collection } or null.
 * `elem` is the record or class the value holds; `qual` is what stands before the last dot of that name
 * (a namespace, an outer class, or a platform name such as Schema).
 */
function typeAt(toks, i) {
  if (toks[i]?.t !== 'id' || KEYWORDS.has(toks[i].v.toLowerCase())) return null;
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
  const unknown = (kind, detail, line) => unknowns.push({ kind, detail, line });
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
  const self = (ctx.self || '').toLowerCase();
  const childOf = (object, rel) => (ctx.child ? ctx.child(object, rel) : null);
  const isSwitch = (object) => /__mdt$/i.test(String(object || '')) || Boolean(ctx.isSwitch?.(object));
  const isNamespace = (name) => Boolean(ctx.isNamespace?.(name));

  // ---- pass 1: class bodies and methods. A name declared in the body of a class is a field of that class.
  const member = new Array(toks.length).fill(false); // token sits in a class body, outside any method and any parentheses
  const methodAt = new Array(toks.length).fill(-1); // index of the method (or property block) a token sits in
  const methods = [];
  const typeNames = [];
  {
    let brace = 0;
    let paren = 0;
    let pendingClass = null;
    let pendingMethod = null;
    let current = null;
    const bodies = []; // { depth, name } of each open class body
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      const inBody = bodies.length > 0 && bodies.at(-1).depth === brace && !current;
      if (tk.t === 'id' && ['class', 'interface', 'enum'].includes(tk.v.toLowerCase()) && toks[i - 1]?.v !== '.' && toks[i + 1]?.t === 'id') { pendingClass = toks[i + 1].v; typeNames.push({ name: toks[i + 1].v, kind: tk.v.toLowerCase(), i }); }
      else if (tk.t === 'op' && tk.v === '(') {
        if (inBody && paren === 0 && toks[i - 1]?.t === 'id' && !KEYWORDS.has(toks[i - 1].v.toLowerCase())) pendingMethod = { name: toks[i - 1].v, line: toks[i - 1].line, header: i };
        paren++;
      } else if (tk.t === 'op' && tk.v === ')') paren = Math.max(0, paren - 1);
      else if (tk.t === 'op' && tk.v === ';' && paren === 0 && inBody) pendingMethod = null; // a declaration without a body, or a field with a value
      else if (tk.t === 'op' && tk.v === '{') {
        brace++;
        if (pendingClass) { bodies.push({ depth: brace, name: pendingClass }); pendingClass = null; pendingMethod = null; }
        else if (!current && bodies.length && bodies.at(-1).depth === brace - 1 && paren === 0) {
          // a block that opens directly in a class body: a method, a constructor, a property or an initialiser
          const prop = toks[i - 1]?.t === 'id' && !pendingMethod ? toks[i - 1].v : null;
          methods.push({ name: pendingMethod?.name || prop || '(init)', cls: bodies.at(-1).name, line: pendingMethod?.line ?? tk.line, header: pendingMethod?.header ?? -1, start: i, end: toks.length, end_line: null });
          current = { index: methods.length - 1, depth: brace };
          pendingMethod = null;
        }
      } else if (tk.t === 'op' && tk.v === '}') {
        if (current && current.depth === brace) { methods[current.index].end = i; methods[current.index].end_line = tk.line; methodAt[i] = current.index; current = null; }
        else if (bodies.length && bodies.at(-1).depth === brace) bodies.pop();
        brace = Math.max(0, brace - 1);
      }
      member[i] = bodies.length > 0 && bodies.at(-1).depth === brace && paren === 0 && !current;
      if (current) methodAt[i] = current.index;
    }
    // the header of a method (its parameters) belongs to the method too
    for (const [index, m] of methods.entries()) if (m.header >= 0) for (let i = m.header; i < m.start; i++) methodAt[i] = index;
  }
  const scopeName = (i) => { const m = methods[methodAt[i]]; return m ? `${m.cls}.${m.name}` : null; };

  // ---- names
  const fields = new Map();
  /** Types this file declares itself (the class, inner classes, enums): a call on one of them stays inside the file. */
  const ownTypes = new Set(typeNames.map((t) => t.name.toLowerCase()));
  /** What a qualified class name means: never the local class of the same short name when a namespace stands in front. */
  const resolveClass = (name, qual) => {
    if (!qual) return { cls: ctx.cls(name), known: Boolean(ctx.cls(name)) };
    const q = String(qual).split('.')[0];
    if (PLATFORM.has(q.toLowerCase())) return { cls: null, platform: true };
    if (ctx.cls(q)) return { cls: ctx.cls(q), known: true, inner: name }; // Outer.Inner: the outer class holds the code
    const full = `${q}__${name}`;
    if (ctx.cls(full)) return { cls: ctx.cls(full), known: true, namespaced: true };
    return { cls: full, known: false, namespaced: true };
  };
  /** What a declared name holds: a record, an Apex class, or something else (which still hides a class of the same name). */
  const typed = (elem, collection = false, qual = null) => {
    const o = qual ? null : ctx.object(elem);
    if (o) return { object: o, collection };
    const c = resolveClass(elem, qual);
    if (c.cls) return { cls: c.cls, known: c.known, collection };
    if (!c.platform && !PLATFORM.has(String(elem).toLowerCase()) && !ownTypes.has(String(elem).toLowerCase()) && /^[A-Z]/.test(String(elem))) return { other: true, unresolved: elem };
    return { other: true };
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
  for (let i = 0; i < toks.length; i++) if (member[i] && toks[i].t === 'id') { const d = declAt(i); if (d) fields.set(d.name.toLowerCase(), typed(d.elem, d.collection, d.qual)); }

  // ---- what each link carries: the method, the conditions around it, and its label
  let cursor = 0; // index of the token being read: every link is tagged with where the reader is
  const condStack = [];
  const conditionText = () => { const t = condStack.map((c) => c.text).join(' and '); return t ? (t.length > 220 ? `${t.slice(0, 217)}...` : t) : undefined; };
  const emit = (kind, dst, line, detail, sure = true, extra = {}) => {
    const e = { kind, dst, line, detail, sure, scope: scopeName(cursor) || (facts.declares === 'trigger' ? ctx.self || undefined : undefined), condition: conditionText(), ...extra };
    edges.push(e);
    return e;
  };

  // ---- which records are saved. Names that mean the same record (a loop variable and its list, a record and the list
  // it was added to) form one group; a save of any name in the group can carry every assignment made through the group.
  const TRIGGER_NEW = '#trigger.new';
  let group = new Map();
  let saves = []; // { name, at }: a save of this name was seen at this token
  let params = new Map(); // parameter name -> position
  let pendingWrites = [];
  const find = (name) => { let n = name; while (group.has(n) && group.get(n) !== n) n = group.get(n); return n; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) group.set(ra, rb); };
  const membersOf = (root) => [...new Set([root, ...group.keys()])].filter((n) => find(n) === root);
  let beforeTrigger = false;
  // a save carries the assignments made before it. One made after the last save of the record is still only in memory.
  const savedAfter = (root, at) => saves.some((x) => find(x.name) === root && x.at > at);
  const settleWrites = () => {
    for (const w of pendingWrites) {
      const root = find(w.name);
      const names = membersOf(root);
      const viaTrigger = names.includes(TRIGGER_NEW);
      const param = names.find((n) => params.has(n));
      if (w.edge.via) { w.edge.semantic = S.ASSIGNS; w.edge.detail = [w.edge.detail, 'on the related record; a save of that record is not seen'].filter(Boolean).join('; '); }
      else if (w.inline || savedAfter(root, w.at)) w.edge.semantic = S.MAY_WRITE;
      else if (viaTrigger && beforeTrigger) { w.edge.semantic = S.MAY_WRITE; w.edge.detail = [w.edge.detail, 'the record a before trigger is saving'].filter(Boolean).join('; '); }
      else {
        w.edge.semantic = S.ASSIGNS;
        if (param !== undefined) { w.edge.param = params.get(param); w.edge.detail = [w.edge.detail, 'on a record handed in by the caller; no save is seen in this method'].filter(Boolean).join('; '); }
      }
    }
    group = new Map(); saves = []; params = new Map(); pendingWrites = [];
  };
  const noteWrite = (edge, name, inline = false) => { if (edge) pendingWrites.push({ edge, name, inline, at: cursor }); };
  const noteSave = (name) => saves.push({ name, at: cursor });

  /** Follow a path of names from a record: Account.Owner.Name, My_Lookup__r.Field__c, Field__c. Returns the last link. */
  const walkPath = (startObject, parts, line, kind, extra) => {
    let last = null;
    const first = edges.length;
    sharedWalk(ctx, (k, dst, ln, detail, sure, x) => { last = emit(k, dst, ln, detail, sure, { ...(x || {}), ...(extra || {}) }); }, startObject, parts, line, kind, { onName: (m) => linkedIds.add(m.toLowerCase()), onObject: (o) => touched.add(o) });
    return edges.length > first ? last : null;
  };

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
      object = ctx.object(named) || (/__(c|mdt|e|b|x|share|history)$/i.test(named) || /^[A-Z]/.test(named) ? named : null);
      if (!object) return;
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
      if (SOQL_WORDS.has(low) || DATE_LITERAL.test(v) || t[k + 1] === '(') continue;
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
      const direct = ctx.object(tk.v);
      const viaVar = scopeLookup(low)?.object;
      const object = direct && isSwitch(direct) ? direct : viaVar && isSwitch(viaVar) ? viaVar : null;
      if (!object) continue;
      // the field that is read from the switch: Setting__c.getInstance().Flag__c, or flag.Enabled__c
      let j = k + 1;
      let fieldName = null;
      if (direct && isDot(at(j)) && SWITCH_READS.has(String(at(j + 1).v || '').toLowerCase()) && at(j + 2).v === '(') {
        let d = 0;
        for (j += 2; j < to; j++) { if (at(j).v === '(') d++; else if (at(j).v === ')') { d--; if (d === 0) break; } }
        if (isDot(at(j + 1)) && at(j + 2).t === 'id') fieldName = at(j + 2).v;
      } else if (!direct && isDot(at(j)) && at(j + 1).t === 'id' && at(j + 2).v !== '(') fieldName = at(j + 1).v;
      else if (direct && !isDot(at(j))) continue; // the type used as a type, not read
      const f = fieldName ? ctx.field(object, fieldName) : null;
      emit('guarded_by', f ? fieldRef(object, f.name) : `CustomObject:${object}`, line, detail, f ? !f.missing : Boolean(ctx.object(object)), { semantic: S.GUARDED_BY });
      touched.add(object);
    }
  }

  // ---- pass 2: walk the code in order. A name declared in a block lives until that block ends; a name declared in
  // parentheses (parameters, a for header, a catch) belongs to the block or the single statement that follows.
  const scopes = [];
  let pending = new Map();
  let parenDepth = 0;
  let braceDepth = 0;
  let condPending = null;
  let lastCond = null;
  const scopeLookup = (low) => {
    if (pending.has(low)) return pending.get(low);
    for (let k = scopes.length - 1; k >= 0; k--) if (scopes[k].has(low)) return scopes[k].get(low);
    return fields.get(low);
  };
  const lookup = scopeLookup;
  const isVar = (low) => scopeLookup(low) !== undefined;
  const declare = (low, value) => { if (parenDepth > 0 || !scopes.length) pending.set(low, value); else scopes.at(-1).set(low, value); };
  /** Names in the arguments of the call that opens at token `open`. */
  const argNames = (open) => {
    const out = [];
    let d = 0;
    for (let j = open; j < toks.length; j++) {
      const v = at(j).v;
      if (v === '(') d++;
      else if (v === ')') { d--; if (d === 0) break; }
      else if (d === 1 && at(j).t === 'id' && !isDot(at(j - 1))) {
        const low = v.toLowerCase();
        if (low === 'trigger' && isDot(at(j + 1)) && /^(new|newmap)$/i.test(at(j + 2).v || '')) out.push(TRIGGER_NEW);
        else if (scopeLookup(low)?.object) out.push(low);
      }
    }
    return out;
  };
  const handsOver = (cls, method, open, line) => { if (argNames(open).some((n) => n === TRIGGER_NEW || membersOf(find(n)).includes(TRIGGER_NEW))) handoffs.push({ cls, method, line }); };

  let triggerObject = null;
  let methodNow = -1;
  const literal = new Set(); // strings a reader understood as what they are (a query, a field name handed to get or put)
  const mentions = []; // { names, line, scope }: API names that only appear inside a text in quotes
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    cursor = i;
    if (methodAt[i] !== methodNow) { settleWrites(); methodNow = methodAt[i]; }
    if (condPending && i === condPending.at + 1) {
      condStack.push(tk.v === '{' ? { text: condPending.text, depth: braceDepth + 1 } : { text: condPending.text, single: true });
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
        if (m) { if (facts.pendingFuture) { (facts.future_methods ||= []).push(m.name); delete facts.pendingFuture; } let pos = 0; for (let j = i + 1; j < m.start; j++) { const d = declAt(j); if (d) { params.set(d.name.toLowerCase(), pos); pos += 1; j = d.end; } } }
      } else if (tk.v === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (tk.v === '{') {
        braceDepth++;
        if (parenDepth === 0) { scopes.push(pending); pending = new Map(); } else scopes.push(new Map());
      } else if (tk.v === '}') {
        while (condStack.length && condStack.at(-1).depth === braceDepth) lastCond = condStack.pop().text;
        scopes.pop();
        braceDepth = Math.max(0, braceDepth - 1);
        while (condStack.length && condStack.at(-1).single) lastCond = condStack.pop().text;
      } else if (tk.v === ';' && parenDepth === 0) {
        pending = new Map();
        while (condStack.length && condStack.at(-1).single) lastCond = condStack.pop().text;
      }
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
    if (low === 'if' && next.v === '(') {
      let d = 0;
      let j = i + 1;
      for (; j < toks.length; j++) { if (at(j).v === '(') d++; else if (at(j).v === ')') { d--; if (d === 0) break; } }
      const text = toks.slice(i + 2, j).map((x) => (x.t === 'str' ? `'${x.v}'` : x.t === 'soql' ? '[query]' : x.v)).join(' ').replace(/\s*\.\s*/g, '.').replace(/\s*\(\s*/g, '(').replace(/\s*\)/g, ')').replace(/\s+,/g, ',').slice(0, 160);
      const label = prev.v?.toLowerCase() === 'else' && lastCond ? `else of (${lastCond}), then ${text}` : text;
      guards(i + 2, j, text, tk.line);
      condPending = { text: label, at: j };
      continue;
    }
    if (low === 'else' && next.v?.toLowerCase() !== 'if') { condPending = { text: `not (${lastCond || 'the condition before'})`, at: i }; continue; }
    // this.name: the owner is this class, so the name is read like a bare one
    if (isDot(prev) && !(at(i - 2).t === 'id' && at(i - 2).v.toLowerCase() === 'this' && !isDot(at(i - 3)))) continue; // a member name; handled from its owner

    // a parameter or a local
    if (!member[i]) {
      const d = declAt(i);
      if (d) {
        const dlow = d.name.toLowerCase();
        declare(dlow, typed(d.elem, d.collection, d.qual));
        // names that now mean the same record
        const after = at(d.end + 1);
        if (after.v === ':') {
          const src0 = at(d.end + 2);
          if (src0.t === 'id' && src0.v.toLowerCase() === 'trigger' && isDot(at(d.end + 3)) && /^new$/i.test(at(d.end + 4).v || '')) union(dlow, TRIGGER_NEW);
          else if (src0.t === 'id' && scopeLookup(src0.v.toLowerCase())?.object && !isDot(at(d.end + 3))) union(dlow, src0.v.toLowerCase());
        } else if (after.v === '=') {
          const src0 = at(d.end + 2);
          if (src0.t === 'id' && src0.v.toLowerCase() === 'trigger' && isDot(at(d.end + 3)) && /^new$/i.test(at(d.end + 4).v || '') && at(d.end + 5).v === ';') union(dlow, TRIGGER_NEW);
          else if (src0.t === 'id' && scopeLookup(src0.v.toLowerCase())?.object && at(d.end + 3).v === ';') union(dlow, src0.v.toLowerCase());
        }
      }
    }

    // DML statements: insert x; update x; delete [SELECT ...];
    if (DML.has(low) && (i === 0 || [';', '{', '}', ')'].includes(prev.v) || prev.v?.toLowerCase() === 'else') && !['(', '.', '=', ';'].includes(next.v)) {
      let object = null;
      if (next.t === 'soql') { const m = /\bfrom\s+(\w+)/i.exec(next.v); object = m ? ctx.object(m[1]) || m[1] : null; }
      else if (next.v === 'new') { const ty = typeAt(toks, i + 2); object = ty ? ctx.object(ty.elem) : null; }
      else if (next.t === 'id') { object = lookup(next.v.toLowerCase())?.object || null; if (object && SAVES.has(low)) noteSave(next.v.toLowerCase()); }
      if (object) { emit('dml', `CustomObject:${object}`, tk.line, low, true, { semantic: low === 'delete' ? S.MAY_DELETE : S.MAY_PERSIST }); touched.add(object); }
      else unknown('dml_target', `A "${low}" statement works on a value whose record type could not be worked out.`, tk.line);
      continue;
    }

    if (low === 'new') {
      const ty = typeAt(toks, i + 1);
      if (!ty) continue;
      const object = ty.baseQual ? null : ctx.object(ty.base);
      if (object && at(ty.end).v === '(') {
        touched.add(object);
        // the name the new record is given, and whether the statement itself saves it: "insert new Case(...)"
        const declared = at(i - 1).v === '=' && at(i - 2).t === 'id' ? at(i - 2).v.toLowerCase() : null;
        const inline = (DML.has(String(at(i - 1).v || '').toLowerCase()) && SAVES.has(at(i - 1).v.toLowerCase())) || (at(i - 1).v === '(' && SAVES.has(String(at(i - 2).v || '').toLowerCase()) && /^database$/i.test(at(i - 4).v || ''));
        let depth = 0;
        for (let j = ty.end; j < toks.length; j++) {
          const v = at(j).v;
          if (v === '(') depth++;
          else if (v === ')') { depth--; if (depth === 0) break; }
          else if (depth === 1 && at(j).t === 'id' && at(j + 1).v === '=' && ['(', ','].includes(at(j - 1).v)) {
            const f = ctx.field(object, at(j).v);
            if (f) { const e = emit('writes', fieldRef(object, f.name), at(j).line, 'set when the record is created in code', !f.missing); noteWrite(e, declared || `#new${i}`, inline); linkedIds.add(at(j).v.toLowerCase()); }
          }
        }
      } else if (!object) {
        const c = resolveClass(ty.base, ty.baseQual);
        if (c.cls && c.cls.toLowerCase() !== self) emit('calls', `ApexClass:${c.cls}`, tk.line, 'new', c.known !== false, { semantic: S.CALLS });
      }
      continue;
    }

    if (isDot(next) && at(i + 2).t === 'id') {
      const mem = at(i + 2);
      const mlow = mem.v.toLowerCase();
      const after = at(i + 3);

      if (low === 'database' && !isVar(low)) {
        if (DML.has(mlow) && after.v === '(') {
          const arg = at(i + 4);
          const object = arg.v === 'new' ? ctx.object(typeAt(toks, i + 5)?.elem || '') : lookup(String(arg.v).toLowerCase())?.object;
          if (object) { emit('dml', `CustomObject:${object}`, tk.line, mlow, true, { semantic: mlow === 'delete' ? S.MAY_DELETE : S.MAY_PERSIST }); touched.add(object); if (arg.t === 'id' && arg.v !== 'new' && SAVES.has(mlow)) noteSave(arg.v.toLowerCase()); }
          else unknown('dml_target', `Database.${mem.v} works on a value whose record type could not be worked out.`, tk.line);
        } else if (['query', 'getquerylocator', 'countquery', 'querywithbinds'].includes(mlow)) {
          if (at(i + 4).t === 'str' && [')', ','].includes(at(i + 5).v)) { literal.add(i + 4); soql(at(i + 4).v, at(i + 4).line); }
          else unknown('dynamic_soql', `Database.${mem.v} runs a query that is built at run time, so its fields are not known.`, tk.line);
        } else if (mlow === 'executebatch') {
          let found = false;
          for (let j = i + 4; j < toks.length && at(j).v !== ';' && j < i + 16; j++) {
            if (at(j).v === 'new') { const ty = typeAt(toks, j + 1); const c = ty ? resolveClass(ty.base, ty.baseQual) : {}; if (c.cls) { emit('enqueues', `ApexClass:${c.cls}`, tk.line, 'batch', c.known !== false, { semantic: S.SCHEDULES, phase: 'after_commit' }); found = true; } break; }
            const v = lookup(String(at(j).v).toLowerCase());
            if (v?.cls) { emit('enqueues', `ApexClass:${v.cls}`, tk.line, 'batch', v.known !== false, { semantic: S.SCHEDULES, phase: 'after_commit' }); found = true; break; }
          }
          if (!found) unknown('async_target', 'Database.executeBatch starts a batch whose class could not be worked out.', tk.line);
        }
        continue;
      }
      if (low === 'system' && !isVar(low) && ['enqueuejob', 'schedule', 'schedulebatch'].includes(mlow)) {
        let found = false;
        const how = mlow === 'enqueuejob' ? 'queueable' : 'scheduled';
        for (let j = i + 4; j < toks.length && at(j).v !== ';'; j++) {
          if (at(j).v === 'new') { const ty = typeAt(toks, j + 1); const c = ty ? resolveClass(ty.base, ty.baseQual) : {}; if (c.cls) { emit('enqueues', `ApexClass:${c.cls}`, tk.line, how, c.known !== false, { semantic: S.SCHEDULES, phase: 'after_commit' }); found = true; } break; }
          const v = lookup(String(at(j).v).toLowerCase());
          if (v?.cls) { emit('enqueues', `ApexClass:${v.cls}`, tk.line, how, v.known !== false, { semantic: S.SCHEDULES, phase: 'after_commit' }); found = true; break; }
        }
        if (!found) unknown('async_target', `System.${mem.v} starts a job whose class could not be worked out.`, tk.line);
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
      if ((low === 'label' && !isVar(low)) || (low === 'system' && mlow === 'label' && isDot(after))) {
        const name = low === 'label' ? mem.v : at(i + 4).v;
        if (name) emit('refers', `CustomLabel:${name}`, tk.line, undefined, true, { semantic: S.REFERENCES });
        continue;
      }
      if (low === 'trigger' && ['new', 'old'].includes(mlow) && at(i + 3).v === '[') continue;

      const v = lookup(low);
      if (v?.collection) {
        // list.add(record), map.put(key, record): from now on a save of the collection saves the record too
        if (['add', 'addall', 'put', 'putall'].includes(mlow) && after.v === '(' && v.object) for (const n of argNames(i + 3)) if (n !== TRIGGER_NEW) union(n, low); else union(low, TRIGGER_NEW);
        continue; // a call on the collection, not on a record
      }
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
              literal.add(j + 2);
              const f = ctx.field(v.object, arg.v) || (/__r$/i.test(arg.v) ? ctx.field(v.object, arg.v.replace(/__r$/i, '__c')) : null);
              if (f) { const e = emit(method === 'put' ? 'writes' : 'reads', fieldRef(v.object, f.name), tk.line, `by name in ${method}()`, !f.missing, method === 'put' ? {} : { semantic: S.READS }); if (method === 'put') noteWrite(e, low); }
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
          if (parts.length) { const e = walkPath(v.object, parts, tk.line, write ? 'writes' : 'reads'); if (write && e?.kind === 'writes') noteWrite(e, low); }
        }
        continue;
      }
      if (v?.cls) {
        if (after.v === '(' && v.cls.toLowerCase() !== self) { emit('calls', `ApexClass:${v.cls}`, tk.line, mem.v, v.known !== false, { semantic: S.CALLS, receiver: tk.v }); handsOver(v.cls, mem.v, i + 3, tk.line); }
        continue;
      }
      if (v?.unresolved && after.v === '(') { unknown('unresolved_receiver', `${tk.v}.${mem.v}() is a call on a value of type ${v.unresolved}, which is not in the retrieved source. What it runs is not known.`, tk.line); continue; }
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
        else if (after.v !== '(') { const f = ctx.field(o, mem.v); if (f && (f.known || /__c$/i.test(mem.v))) { emit('refers', fieldRef(o, f.name), tk.line, 'schema token', f.known, { semantic: S.REFERENCES }); linkedIds.add(mlow); } }
        continue;
      }
      // ns.Helper.run(): a class of a package. It is never the local class that happens to have the same short name.
      if (!PLATFORM.has(low) && isDot(after) && at(i + 4).t === 'id' && (isNamespace(tk.v) || ctx.cls(`${tk.v}__${mem.v}`))) {
        const full = ctx.cls(`${tk.v}__${mem.v}`) || `${tk.v}__${mem.v}`;
        const call = at(i + 5).v === '(';
        emit(call ? 'calls' : 'refers', `ApexClass:${full}`, tk.line, at(i + 4).v, Boolean(ctx.cls(full)), { semantic: call ? S.CALLS : S.REFERENCES });
        continue;
      }
      // a call on a name that is neither a variable, a class of the source, an object nor a platform class
      if (after.v === '(' && /^[A-Z]/.test(tk.v) && !PLATFORM.has(low) && !KEYWORDS.has(low) && !ownTypes.has(low)) unknown('unresolved_receiver', `${tk.v}.${mem.v}() is a call on ${tk.v}, which is not a class in the retrieved source. What it runs is not known.`, tk.line);
      continue;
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

  // ---- last: custom field names the code mentions without a typed path (weaker, marked as inferred)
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
  const scopesSeen = methods.filter((m) => m.name !== '(init)').map((m) => ({ name: `${m.cls}.${m.name}`, line: m.line, end_line: m.end_line }));
  if (scopesSeen.length) facts.method_scopes = scopesSeen.length;
  return { facts, edges, unknowns, handoffs, methods: scopesSeen };
}
