// What a build really changed, compared with what was approved.
//
// A plan names components. A component is a file, and a file can gain an
// e-mail action, a new recipient, a permission or a deletion without its name
// changing. So the engine compares the built files with the version that was
// in the org before the ticket touched it (the backup, taken before the first
// deploy and checked by digest), and turns the difference into facts:
//
//   Flow:Case_After_Save#action:Notify_Owner   + email   (to: owner@example.test)
//   PermissionSet:Support#field:Case.Reason__c + grant   (edit)
//   ApexClass:CaseService#method:recalc        - removal
//
// Two rules follow:
//   - every file that changed since the build began belongs to a component
//     the build declares; an undeclared file stops the build
//   - a fact of a sensitive kind (an e-mail, a changed recipient, a side effect
//     that now happens in other cases than before, a grant, an
//     elevated access mode, something asynchronous or outside the org, a
//     removal, a changed API version or transaction behaviour) must be an
//     effect the approved plan lists, or a human accepts exactly this change
//     (orgtomo human accept-change). Otherwise the build does not pass and no
//     deploy pack is made.
import fs from 'node:fs';
import path from 'node:path';
import { layout, rel } from './paths.js';
import { buildOrg } from './config.js';
import { parseXml, kids, val, findAll } from './xml.js';
import { parseRef, refFromPath } from './metadata.js';
import { stripCode, methods } from './apexscan.js';
import { listDecisions } from './decisions.js';
import { listReceipts } from './receipts.js';
import { exists, readJson, readText, writeJson, listFiles, sha256File, sha256, nowIso, uniq, SOURCE_IGNORE } from './util.js';

/** Kinds of change that always need to be an approved effect or a human decision. */
export const SENSITIVE = ['test-weakened', 'email', 'recipient-change', 'effect-condition', 'notification', 'callout', 'async', 'platform-event', 'grant', 'access-removal', 'elevated-access', 'record-delete', 'removal', 'rule-deactivated', 'api-version', 'transaction'];

const baseFile = (root, key) => path.join(layout(root).state, 'base', `${key}.json`);
const sourceRoot = (root, cfg) => path.join(root, cfg.pipeline.source_dir || 'source', buildOrg(cfg).name);

/**
 * Remember what the source of the build org looked like before this ticket
 * changed anything (file by file, with digests). Recorded once per ticket.
 */
export function recordBase(root, cfg, key) {
  const f = baseFile(root, key);
  if (exists(f)) return readJson(f);
  const src = sourceRoot(root, cfg);
  const files = Object.fromEntries(listFiles(src, { ignore: SOURCE_IGNORE }).map((x) => [x, sha256File(path.join(src, x))]));
  const base = { ticket: key, org: buildOrg(cfg).name, at: nowIso(), files, digest: sha256(JSON.stringify(files)).slice(0, 24) };
  writeJson(f, base);
  return base;
}
export const baseOf = (root, key) => readJson(baseFile(root, key), null);

/** Files of the build org's source that were added, changed or removed since the base was recorded. */
export function sourceChanges(root, cfg, key) {
  const base = baseOf(root, key);
  if (!base) return null;
  const src = sourceRoot(root, cfg);
  const now = Object.fromEntries(listFiles(src, { ignore: SOURCE_IGNORE }).map((x) => [x, sha256File(path.join(src, x))]));
  const prefix = rel(root, src);
  const out = { added: [], changed: [], removed: [] };
  for (const [f, d] of Object.entries(now)) { if (!(f in base.files)) out.added.push(`${prefix}/${f}`); else if (base.files[f] !== d) out.changed.push(`${prefix}/${f}`); }
  for (const f of Object.keys(base.files)) if (!(f in now)) out.removed.push(`${prefix}/${f}`);
  return out;
}

// ------------------------------------------------------------------ facts per kind of component

const count = (text, re) => (text.match(re) || []).length;
const fact = (ref, part, change, kind, detail = '') => ({ id: `${ref}#${part}${change}`, ref, part, change, kind, detail, sensitive: SENSITIVE.includes(kind) });

function flowModel(xml) {
  const root = parseXml(xml);
  const els = new Map();
  const put = (kind, el, extra) => { const name = val(el, 'name'); if (name) els.set(`${kind}:${name}`, { kind, name, ...extra }); };
  for (const a of kids(root, 'actionCalls')) {
    const type = val(a, 'actionType') || '';
    const params = kids(a, 'inputParameters').map((p) => ({ name: val(p, 'name'), value: [...findAll(p, 'stringValue'), ...findAll(p, 'elementReference')].map((x) => x.text).join(',') }));
    const to = params.filter((p) => /address|recipient|^to$|userid|targetid/i.test(p.name || '')).map((p) => `${p.name}=${p.value}`).sort().join('; ');
    const cls = /^email/i.test(type) || /email/i.test(val(a, 'actionName') || '') ? 'email' : /notification|chatter/i.test(type) ? 'notification' : /^externalService/i.test(type) ? 'callout' : 'action';
    put('action', a, { cls, type, target: val(a, 'actionName') || '', to });
  }
  for (const [tag, cls] of [['recordCreates', 'record-create'], ['recordUpdates', 'record-update'], ['recordDeletes', 'record-delete'], ['recordLookups', 'record-read']]) {
    for (const e of kids(root, tag)) put(cls, e, { cls, object: val(e, 'object') || val(e, 'inputReference') || '', fields: kids(e, 'inputAssignments').map((x) => val(x, 'field')).filter(Boolean).sort().join(',') });
  }
  for (const e of kids(root, 'subflows')) put('subflow', e, { cls: 'subflow', target: val(e, 'flowName') || '' });
  const start = kids(root, 'start')[0];
  // When the flow starts, and how it decides: the same e-mail action sent in more cases is another behaviour.
  const leaf = (el) => ['stringValue', 'elementReference', 'booleanValue', 'numberValue', 'dateValue', 'dateTimeValue'].flatMap((t) => findAll(el, t)).map((x) => x.text).join(',');
  const cond = (c) => `${val(c, 'leftValueReference') || val(c, 'field') || ''} ${val(c, 'operator') || ''} ${leaf(c)}`.trim();
  const entry = start ? [`object ${val(start, 'object') || ''}`, `on ${val(start, 'recordTriggerType') || ''}`, `at ${val(start, 'triggerType') || ''}`, `logic ${val(start, 'filterLogic') || ''}`, `formula ${val(start, 'filterFormula') || ''}`, `only when changed ${val(start, 'doesRequireRecordChangedToMeetCriteria') || ''}`, `filters ${kids(start, 'filters').map(cond).sort().join(' ; ')}`].join(' | ') : '';
  const decisions = kids(root, 'decisions').map((d) => `${val(d, 'name')}: ${kids(d, 'rules').map((r) => `${val(r, 'name')} [${val(r, 'conditionLogic') || ''}] ${kids(r, 'conditions').map(cond).join(' ; ')}`).join(' || ')}`).sort();
  return { els, entry, decisions, runInMode: val(root, 'runInMode') || '', scheduled: start ? findAll(start, 'scheduledPaths').length : 0, status: val(root, 'status') || '' };
}

function flowFacts(ref, now, before) {
  const a = before === null ? { els: new Map(), entry: '', decisions: [], runInMode: '', scheduled: 0 } : flowModel(before);
  const b = flowModel(now);
  const out = [];
  for (const [k, e] of b.els) {
    const old = a.els.get(k);
    if (!old) out.push(fact(ref, k, '+', e.cls === 'action' ? 'action' : e.cls, e.cls === 'email' ? `to: ${e.to || 'not stated in the flow'}` : e.target || e.object || ''));
    else if (e.cls === 'email' && old.to !== e.to) out.push(fact(ref, k, '~', 'recipient-change', `was: ${old.to || '(none)'}; now: ${e.to || '(none)'}`));
    else if (JSON.stringify(old) !== JSON.stringify(e)) out.push(fact(ref, k, '~', `${e.cls}-change`, e.fields || e.target || ''));
  }
  for (const [k, e] of a.els) if (!b.els.has(k)) out.push(fact(ref, k, '-', 'removal', `${e.kind} ${e.name} was removed`));
  // A side effect that was there before and is still there, in a flow that now starts or decides differently.
  const risky = (m) => [...m.els.values()].filter((e) => ['email', 'notification', 'callout', 'record-delete'].includes(e.cls));
  if (before !== null && risky(a).length && risky(b).length) {
    const what = uniq(risky(b).map((e) => `${e.cls} ${e.name}`)).join(', ');
    if (a.entry !== b.entry) out.push(fact(ref, 'start', '~', 'effect-condition', `the flow starts in other cases than before, and it holds ${what}. Was: ${a.entry}. Now: ${b.entry}`));
    if (a.decisions.join('\n') !== b.decisions.join('\n')) out.push(fact(ref, 'decisions', '~', 'effect-condition', `a decision of the flow changed, and the flow holds ${what}`));
  }
  if (b.runInMode !== a.runInMode && /WithoutSharing/i.test(b.runInMode)) out.push(fact(ref, 'runInMode', '~', 'elevated-access', `runs as ${b.runInMode}`));
  if (b.scheduled > a.scheduled) out.push(fact(ref, 'scheduledPaths', '+', 'async', `${b.scheduled - a.scheduled} scheduled path(s) added`));
  return out;
}

const APEX_MARKS = [
  ['email', /\bMessaging\s*\.\s*(sendEmail|SingleEmailMessage|MassEmailMessage)\b/g, 'sends e-mail'],
  ['callout', /\bnew\s+Http\s*\(|\bHttpRequest\b|callout\s*=\s*true|Database\s*\.\s*AllowsCallouts/gi, 'calls out of the org'],
  ['async', /\bSystem\s*\.\s*(enqueueJob|schedule|scheduleBatch)\b|\bDatabase\s*\.\s*executeBatch\b|@future\b/gi, 'starts work outside the transaction'],
  ['platform-event', /\bEventBus\s*\.\s*publish\b/g, 'publishes a platform event'],
  ['elevated-access', /\bwithout\s+sharing\b|\bWITH\s+SYSTEM_MODE\b|\bas\s+system\b|AccessLevel\s*\.\s*SYSTEM_MODE/gi, 'runs with more access than the user'],
  ['record-delete', /(?<![\w.])delete\s+[\w.\[\]]+\s*;|\bDatabase\s*\.\s*(delete|emptyRecycleBin)\s*\(/gi, 'deletes records'],
  ['transaction', /\bDatabase\s*\.\s*(insert|update|upsert|delete)\s*\([^;]*,\s*false\s*[,)]|\bDatabase\s*\.\s*(setSavepoint|rollback)\b/gi, 'changes how a failure inside the transaction is handled'],
];

const RECIPIENT_SETTER = /\.\s*(setToAddresses|setCcAddresses|setBccAddresses|setTargetObjectId|setWhatId|setReplyTo|setOrgWideEmailAddressId|setTemplateId|setTreatTargetObjectAsRecipient)\s*\(/g;
const CONTROL = /^(else\s+if|if|else|for|while|do|switch\s+on|when|try|catch|finally)\b/i;
const squeeze = (x) => x.replace(/\s+/g, ' ').trim();

/** Whom the e-mails of a file go to: every recipient setter with its arguments, as written. code: the source without comments and strings (same length as raw). */
function recipientsOf(code, raw) {
  const out = [];
  for (const m of code.matchAll(RECIPIENT_SETTER)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let end = Math.min(code.length, open + 400);
    for (let i = open; i < code.length; i++) { if (code[i] === '(') depth += 1; else if (code[i] === ')') { depth -= 1; if (depth === 0) { end = i; break; } } }
    out.push(`${m[1]}(${squeeze(raw.slice(open + 1, end))})`);
  }
  return out.sort();
}

/**
 * For every call of a sensitive kind: the conditions it sits in (the if, else, loop and catch blocks around it), as written.
 * Two files with the same number of e-mail calls differ here when a guard was removed or widened.
 * @returns {Map<string, string[]>} kind -> one line per call, sorted
 */
function conditionsOf(code, raw) {
  const marks = [];
  for (const [kind, re] of APEX_MARKS) if (['email', 'callout', 'async', 'platform-event', 'record-delete'].includes(kind)) for (const m of code.matchAll(new RegExp(re.source, re.flags))) marks.push([m.index, kind]);
  marks.sort((x, y) => x[0] - y[0]);
  const out = new Map();
  const stack = [];
  // the text of a block header or of the words before a call, without the comment lines in front of it, with its string values
  const header = (from, to) => { const lead = code.slice(from, to).length - code.slice(from, to).trimStart().length; const h = squeeze(raw.slice(from + lead, to)); return CONTROL.test(squeeze(code.slice(from + lead, to))) ? h : null; };
  let last = 0;
  let parens = 0;
  let next = 0;
  for (let i = 0; i < code.length && next < marks.length; i++) {
    while (next < marks.length && marks[next][0] === i) {
      const here = header(last, i); // "if (x) Messaging.sendEmail(...)" without braces
      const chain = [...stack.filter(Boolean), ...(here ? [here] : [])];
      const kind = marks[next][1];
      out.set(kind, [...(out.get(kind) || []), chain.join(' > ') || 'always']);
      next += 1;
    }
    const ch = code[i];
    if (ch === '(') parens += 1;
    else if (ch === ')') parens = Math.max(0, parens - 1);
    else if (ch === '{') { stack.push(header(last, i)); last = i + 1; } else if (ch === '}') { stack.pop(); last = i + 1; } else if (ch === ';' && parens === 0) last = i + 1;
  }
  for (const [k, v] of out) out.set(k, v.sort());
  return out;
}

function apexFacts(ref, now, before, { isTrigger }) {
  const out = [];
  const b = stripCode(now);
  const a = before === null ? '' : stripCode(before);
  if (before !== null && /@isTest\b/i.test(before)) {
    // A test that asserts less, or tests that are gone, make a red result green without the code being right.
    const asserts = (x) => count(x, /\bAssert\s*\.\s*\w+\s*\(|\bSystem\s*\.\s*assert(Equals|NotEquals)?\s*\(/g);
    const tests = (x) => count(x, /@isTest\s+(?:(?:static|private|public)\s+)+void\b|\btestMethod\b/gi);
    if (tests(b) < tests(a)) out.push(fact(ref, 'tests', '-', 'test-weakened', `${tests(a) - tests(b)} test method(s) were removed (${tests(a)} before, ${tests(b)} now)`));
    if (asserts(b) < asserts(a)) out.push(fact(ref, 'assertions', '-', 'test-weakened', `the tests assert less than before (${asserts(a)} assertions before, ${asserts(b)} now)`));
    return out;
  }
  for (const [kind, re, text] of APEX_MARKS) {
    const nb = count(b, re);
    const na = count(a, re);
    if (nb > na) out.push(fact(ref, kind, '+', kind, `${text} (${na} before, ${nb} now)`));
    else if (nb < na && kind !== 'transaction') out.push(fact(ref, kind, '-', kind === 'elevated-access' ? 'access-change' : 'behaviour-removed', `${text}: ${na} before, ${nb} now`));
  }
  if (before !== null) {
    // The same number of calls can still be another behaviour: other recipients, or other cases in which the call is made.
    const email = APEX_MARKS[0][1];
    const ra = recipientsOf(a, before);
    const rb = recipientsOf(b, now);
    if (count(b, email) > 0 && count(a, email) > 0 && ra.join(' | ') !== rb.join(' | ')) out.push(fact(ref, 'email:recipients', '~', 'recipient-change', `was: ${ra.join('; ') || '(none set)'}; now: ${rb.join('; ') || '(none set)'}`));
    const ca = conditionsOf(a, before);
    const cb = conditionsOf(b, now);
    for (const [kind, , text] of APEX_MARKS) {
      const x = ca.get(kind);
      const y = cb.get(kind);
      if (x && y && x.length === y.length && x.join(' | ') !== y.join(' | ')) out.push(fact(ref, `${kind}:condition`, '~', 'effect-condition', `${text} in other cases than before. Was under: ${x.join(' | ')}. Now under: ${y.join(' | ')}`));
    }
  }
  if (before !== null && !isTrigger) {
    const visible = (src) => new Set(methods(src).filter((m) => /\b(public|global)\b/.test(m.modifiers)).map((m) => m.name));
    const gone = [...visible(before)].filter((n) => !visible(now).has(n));
    for (const n of gone) out.push(fact(ref, `method:${n}`, '-', 'removal', `the public method ${n} was removed`));
  }
  return out;
}

function metaFacts(ref, nowMeta, beforeMeta) {
  const v = (x) => (x ? /<apiVersion>([\d.]+)<\/apiVersion>/.exec(x)?.[1] || null : null);
  const a = v(beforeMeta);
  const b = v(nowMeta);
  return a && b && a !== b ? [fact(ref, 'apiVersion', '~', 'api-version', `API version ${a} to ${b}${Number(a) < 67 && Number(b) >= 67 ? ': from 67.0 on, database operations run in user mode by default' : ''}`)] : [];
}

function permissionFacts(ref, now, before) {
  const model = (xml) => {
    const root = parseXml(xml);
    const m = new Map();
    for (const f of kids(root, 'fieldPermissions')) m.set(`field:${val(f, 'field')}`, [val(f, 'readable') === 'true' ? 'read' : '', val(f, 'editable') === 'true' ? 'edit' : ''].filter(Boolean).join('+'));
    for (const o of kids(root, 'objectPermissions')) m.set(`object:${val(o, 'object')}`, ['allowRead', 'allowCreate', 'allowEdit', 'allowDelete', 'viewAllRecords', 'modifyAllRecords'].filter((k) => val(o, k) === 'true').join('+'));
    for (const u of kids(root, 'userPermissions')) if (val(u, 'enabled') === 'true') m.set(`user:${val(u, 'name')}`, 'enabled');
    for (const c of kids(root, 'classAccesses')) if (val(c, 'enabled') === 'true') m.set(`class:${val(c, 'apexClass')}`, 'enabled');
    return m;
  };
  const a = before === null ? new Map() : model(before);
  const b = model(now);
  const out = [];
  for (const [k, v] of b) {
    const old = a.get(k) || '';
    const added = v.split('+').filter((x) => x && !old.split('+').includes(x));
    const lost = old.split('+').filter((x) => x && !v.split('+').includes(x));
    if (added.length) out.push(fact(ref, k, '+', 'grant', added.join(', ')));
    if (lost.length) out.push(fact(ref, k, '-', 'access-removal', lost.join(', ')));
  }
  for (const [k, v] of a) if (!b.has(k) && v) out.push(fact(ref, k, '-', 'access-removal', v));
  return out;
}

function configFacts(ref, type, now, before) {
  const out = [];
  if (type === 'ValidationRule' && before !== null && /<active>true<\/active>/.test(before) && /<active>false<\/active>/.test(now)) out.push(fact(ref, 'active', '~', 'rule-deactivated', 'the rule was switched off'));
  if (type === 'CustomField' && before !== null) {
    const t = (x) => /<type>(\w+)<\/type>/.exec(x)?.[1] || '';
    if (t(before) !== t(now)) out.push(fact(ref, 'type', '~', 'field-type-change', `${t(before)} to ${t(now)}`));
  }
  if (type === 'Workflow') {
    const rec = (x) => (x ? uniq((x.match(/<recipient>[\s\S]*?<\/recipient>/g) || []).map((r) => r.replace(/\s+/g, ''))).sort().join('|') : '');
    if (before !== null && rec(before) !== rec(now)) out.push(fact(ref, 'alerts', '~', 'recipient-change', 'the recipients of an e-mail alert changed'));
  }
  return out;
}

/** The version of a component file that was in the org before the ticket (from the backup), or null when it is new. */
function before(root, cfg, key, ref, file) {
  const bdir = path.join(layout(root).ticketDir(key), 'backup', buildOrg(cfg).name);
  if (!exists(bdir)) return null;
  const hit = listFiles(bdir).find((x) => refFromPath(x) === ref && path.basename(x) === path.basename(file));
  return hit ? readText(path.join(bdir, hit)) : null;
}

/**
 * Every change of behaviour the built components carry, compared with their backup.
 * @param {{ref: string, path: string, change: string}[]} components from the build contract
 */
export function behaviourFacts(root, cfg, key, components) {
  const out = [];
  for (const c of components) {
    const { type } = parseRef(c.ref);
    if (c.change === 'delete') { out.push(fact(c.ref, 'component', '-', 'removal', 'the component is deleted')); continue; }
    const abs = path.resolve(root, c.path);
    if (!exists(abs)) continue;
    const files = fs.statSync(abs).isDirectory() ? listFiles(abs).map((x) => path.join(abs, x)) : [abs, `${abs}-meta.xml`].filter(exists);
    for (const file of files) {
      const now = readText(file);
      const old = c.change === 'new' ? null : before(root, cfg, key, c.ref, file);
      if (old !== null && old === now) continue;
      if (file.endsWith('.flow-meta.xml')) out.push(...flowFacts(c.ref, now, old));
      else if (/\.(cls|trigger)$/.test(file)) out.push(...apexFacts(c.ref, now, old, { isTrigger: file.endsWith('.trigger') }));
      else if (/\.(cls|trigger)-meta\.xml$/.test(file)) out.push(...metaFacts(c.ref, now, old));
      else if (/\.(permissionset|profile|mutingpermissionset)-meta\.xml$/.test(file)) out.push(...permissionFacts(c.ref, now, old));
      else out.push(...configFacts(c.ref, type, now, old));
    }
  }
  return out;
}

/** The digest of the files of a component as they are now (an accepted change is accepted for exactly these files). */
export function componentDigest(root, c) {
  const abs = path.resolve(root, c.path);
  if (!exists(abs)) return null;
  const files = fs.statSync(abs).isDirectory() ? listFiles(abs).map((x) => path.join(abs, x)) : [abs, `${abs}-meta.xml`].filter(exists);
  return sha256(files.map((x) => `${path.basename(x)}:${sha256File(x)}`).join('\n')).slice(0, 24);
}

/**
 * Compare a build with what was approved.
 * @param {{build: object, plan: object|null}} c the build contract and the plan contract
 * @returns {{ok: boolean, problems: string[], facts: object[], undeclared: string[], needs_decision: object[], accepted: string[]}}
 */
export function behaviourCheck(root, cfg, key, { build, plan }) {
  const problems = [];
  const declared = new Set(build.components.map((c) => c.ref));
  // 1. files
  const ch = sourceChanges(root, cfg, key);
  const undeclared = [];
  // A ticket that was built before 0.4 has no recorded base. Its files cannot be compared; that is said, not guessed.
  const builtHere = listReceipts(root, key).some((e) => e.kind === 'deploy' && e.origin === 'v4');
  if (!ch && builtHere) problems.push('the state of the source before this ticket was not recorded, so the engine cannot tell which files changed. Back up the components first (orgtomo org backup), before any file is edited');
  if (ch) for (const f of [...ch.added, ...ch.changed, ...ch.removed]) { const ref = refFromPath(f); if (!ref || !declared.has(ref)) undeclared.push(f); }
  for (const f of undeclared) problems.push(`${f} changed and belongs to no component of this build (${refFromPath(f) || 'not a component file'}). Declare it, with the plan, or put it back`);
  // 2. behaviour
  const facts = behaviourFacts(root, cfg, key, build.components);
  const effects = plan?.effects || [];
  const covered = (f) => effects.some((e) => e.kind === f.kind && (!e.component || e.component === f.ref || e.component === '*'));
  const byRef = new Map(build.components.map((c) => [c.ref, c]));
  const decisions = listDecisions(root, key, { verb: 'accept-change', valid: true });
  const accepted = [];
  const needs = [];
  for (const f of facts.filter((x) => x.sensitive)) {
    if (covered(f)) continue;
    const dig = componentDigest(root, byRef.get(f.ref));
    if (decisions.some((d) => d.target === f.id && d.digest === dig)) { accepted.push(f.id); continue; }
    needs.push({ ...f, digest: dig });
    problems.push(`${f.ref}: ${f.kind} (${f.detail || f.part}) is not an effect the approved plan lists. The plan approved the component, not this. Either the plan gets this effect and is approved again, or a human accepts exactly this change: orgtomo human accept-change ${key} "${f.id}" <why>`);
  }
  // 3. tests the build adds protect something that was agreed
  const linked = new Set([...(plan?.regression_tests || []), ...(plan?.tests || []).map((t) => t.class).filter(Boolean)]);
  for (const t of build.unit_tests_added || []) if (plan && !linked.has(t)) problems.push(`the test class ${t} is linked to nothing: name it in a planned test (tests[].class, with the criteria it covers) or in regression_tests (the existing behaviour it protects)`);
  return { ok: problems.length === 0, problems, facts, undeclared, needs_decision: needs, accepted, base: ch ? 'recorded' : 'not recorded: the files of this build were not compared with an earlier state' };
}
