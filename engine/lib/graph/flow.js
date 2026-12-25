// Reads one version of a Flow and says what it runs on, reads, writes, changes
// and calls. Every link carries the line of the element it came from, and how
// that element is reached:
//   phase      before save, after save, an asynchronous or scheduled path, or "when called"
//   condition  what is true on every way that leads to the element: the decisions all ways share, a fault
//              path only when every way comes over it, the loop around it
//   semantic   an assignment to the record a before-save flow is saving MAY_WRITE; an assignment to a record
//              variable MAY_WRITE only when an element that saves the variable can be reached from it,
//              otherwise ASSIGNS; a create or update element MAY_PERSIST
// The reader follows the connectors from the start element. An element no connector leads to does not run:
// what it names is kept as a plain reference, never as a write, a save or a call. A flow file with no
// connectors at all (an older or a hand-written one) is read without paths, and says so.
//
// The same reader is used for the retrieved file and for the body of another version that the org handed out
// as data (see flowTreeFromMetadata).
import { kids, val, findAll } from '../xml.js';
import { walkPath, formulaLinks, fieldRef, objectRef } from './resolve.js';
import { S, defaultSemantic } from './semantics.js';

const DATA_ELEMENTS = ['recordLookups', 'recordUpdates', 'recordCreates', 'recordDeletes', 'actionCalls'];
/** Element groups of a flow file that are steps (they sit on a path), not resources. */
const STEP_GROUPS = ['actionCalls', 'apexPluginCalls', 'assignments', 'collectionProcessors', 'customErrors', 'decisions', 'loops', 'orchestratedStages', 'recordCreates', 'recordDeletes',
  'recordLookups', 'recordRollbacks', 'recordUpdates', 'screens', 'steps', 'subflows', 'transforms', 'waits'];
const WHEN = { RecordBeforeSave: 'before save', RecordAfterSave: 'after save', RecordBeforeDelete: 'before delete', Scheduled: 'on a schedule', PlatformEvent: 'on a platform event' };
const WHAT = { Create: 'create', Update: 'update', CreateAndUpdate: 'create or update', Delete: 'delete' };
const PHASE = { RecordBeforeSave: 'before_save', RecordAfterSave: 'after_save', RecordBeforeDelete: 'before_delete', Scheduled: 'scheduled', PlatformEvent: 'platform_event', ProcessBuilder: 'after_save' };
const MAX_ROUNDS = 2000;

const valueText = (v) => (v ? (v.children[0]?.text ?? '') : '');
/** Text of the entry conditions, for a person to read. */
function entryText(start) {
  const formula = val(start, 'filterFormula');
  if (formula) return formula.replace(/\s+/g, ' ').slice(0, 300);
  const items = kids(start, 'filters').map((f) => `${val(f, 'field')} ${val(f, 'operator')} ${valueText(kids(f, 'value')[0])}`.trim());
  if (!items.length) return '';
  const logic = val(start, 'filterLogic');
  return `${items.join('; ')}${logic && logic !== 'and' ? ` (logic: ${logic})` : ''}`.slice(0, 300);
}
const ruleText = (rule) => {
  const items = kids(rule, 'conditions').map((c) => `${val(c, 'leftValueReference')} ${val(c, 'operator')} ${valueText(kids(c, 'rightValue')[0])}`.trim());
  const logic = val(rule, 'conditionLogic');
  return `${items.join('; ')}${logic && logic !== 'and' ? ` (logic: ${logic})` : ''}`.slice(0, 200);
};
const targetOfConnector = (node, tag) => val(kids(node, tag)[0], 'targetReference') || null;

/**
 * The body of a flow version as the org hands it out as data (an object with arrays), turned into the same
 * tree the XML reader gives. There are no line numbers in such a body.
 * @param {object} metadata
 * @returns {{name: string, text: string, children: object[]}}
 */
export function flowTreeFromMetadata(metadata) {
  const make = (name, value) => {
    if (value === null || value === undefined) return [];
    if (Array.isArray(value)) return value.flatMap((v) => make(name, v));
    if (typeof value === 'object') return [{ name, text: '', children: Object.entries(value).flatMap(([k, v]) => make(k, v)) }];
    return [{ name, text: String(value), children: [] }];
  };
  return { name: 'Flow', text: '', children: Object.entries(metadata || {}).flatMap(([k, v]) => make(k, v)) };
}

/**
 * How every step of the flow is reached from the start.
 *
 * Each step gets what is true on EVERY way that leads to it: the decisions all those ways share, a fault path only
 * when every way comes over it, the loops every way is inside. The phases are collected: a step that is reached from
 * the immediate path and from a scheduled path has both. So a step after two branches join again has no condition of
 * either branch.
 * @returns {{known: boolean, reach: Map<string, {phase: string, conditions: string[], fault?: string, loop?: string}>, scheduled: object[], steps: Map, canReach: (from: string, to: string) => boolean}}
 */
function tracePaths(x, start, basePhase) {
  const steps = new Map();
  for (const g of STEP_GROUPS) for (const el of kids(x, g)) { const n = val(el, 'name'); if (n) steps.set(n, { group: g, el }); }
  const first = start ? targetOfConnector(start, 'connector') : null;
  const scheduled = kids(start, 'scheduledPaths').map((p) => ({ name: val(p, 'name') || val(p, 'label') || 'path', type: val(p, 'pathType') || 'Scheduled', offset: val(p, 'offsetNumber'), unit: val(p, 'offsetUnit'), field: val(p, 'recordField') || val(p, 'timeSource'), target: targetOfConnector(p, 'connector') }));
  const entry = first || val(x, 'startElementReference') || null;
  /** Where a step leads, and what is added on the way: [{ target, change(context) }]. */
  const outOf = (name) => {
    const { group, el } = steps.get(name);
    const out = [];
    const go = (target, change = (c) => c) => { if (target && steps.has(target)) out.push({ target, change }); };
    const more = (c, text) => (c.conditions.length >= 8 || c.conditions.includes(text) ? c : { ...c, conditions: [...c.conditions, text] });
    if (group === 'decisions') {
      for (const r of kids(el, 'rules')) go(targetOfConnector(r, 'connector'), (c) => more(c, `decision ${name}, outcome ${val(r, 'name') || val(r, 'label')}: ${ruleText(r)}`));
      go(targetOfConnector(el, 'defaultConnector'), (c) => more(c, `decision ${name}: no outcome matched`));
    } else if (group === 'loops') {
      go(targetOfConnector(el, 'nextValueConnector'), (c) => ({ ...c, loops: [...c.loops.filter((l) => l !== name), name] }));
      go(targetOfConnector(el, 'noMoreValuesConnector'), (c) => ({ ...c, loops: c.loops.filter((l) => l !== name) }));
    } else if (group === 'waits') {
      for (const w of kids(el, 'waitEvents')) go(targetOfConnector(w, 'connector'), (c) => ({ ...c, phases: [`after_wait:${val(w, 'name') || name}`] }));
      go(targetOfConnector(el, 'defaultConnector'));
    } else go(targetOfConnector(el, 'connector'));
    go(targetOfConnector(el, 'faultConnector'), (c) => ({ ...c, fault: name }));
    return out;
  };
  const outs = new Map([...steps.keys()].map((n) => [n, outOf(n)]));
  // The file has connectors when the start, a scheduled path or any step leads somewhere. Then a step nothing leads
  // to does not run. A file with no connector at all (an older or a hand-written one) is read without paths.
  let known = Boolean(entry) || scheduled.some((p) => p.target) || [...outs.values()].some((o) => o.length > 0);
  // every step that can be reached, in the order it is first met
  const entries = [];
  if (entry && steps.has(entry)) entries.push({ target: entry, context: { conditions: [], phases: [basePhase], fault: null, loops: [] } });
  for (const p of scheduled) if (p.target && steps.has(p.target)) entries.push({ target: p.target, context: { conditions: [], phases: [p.type === 'AsyncAfterCommit' ? 'async_after_commit' : `scheduled:${p.name}`], fault: null, loops: [] } });
  const order = [];
  const seen = new Set();
  for (const todo = entries.map((e) => e.target); todo.length;) { const n = todo.shift(); if (seen.has(n)) continue; seen.add(n); order.push(n); for (const o of outs.get(n)) todo.push(o.target); }
  const into = new Map(order.map((n) => [n, []])); // step -> the ways that lead to it: { from, change }
  for (const n of order) for (const o of outs.get(n)) into.get(o.target).push({ from: n, change: o.change });
  // What is known about a step is what every way to it shares: a decision all ways pass with the same outcome, a
  // fault path only when every way comes over it, the loops every way is inside. The phases are collected. It is
  // worked out again from the steps before it until nothing changes, so that a way that is found later, or one
  // that is longer, does not leave an older answer standing.
  const both = (a, b) => a.filter((v) => b.includes(v));
  const state = new Map();
  if (known) {
    let changed = true;
    let rounds = 0;
    while (changed) {
      // what is known about a step only gets weaker (conditions) or wider (phases), so this ends; the limit is for a file that is not a flow at all
      if (++rounds > MAX_ROUNDS) { known = false; break; }
      changed = false;
      for (const n of order) {
        const ways = [...entries.filter((e) => e.target === n).map((e) => e.context), ...into.get(n).filter((w) => state.has(w.from)).map((w) => w.change(state.get(w.from)))];
        if (!ways.length) continue;
        const next = { conditions: ways.map((w) => w.conditions).reduce(both), phases: [...new Set(ways.flatMap((w) => w.phases))].sort(), fault: ways.every((w) => (w.fault ?? null) === (ways[0].fault ?? null)) ? ways[0].fault ?? null : null, loops: ways.map((w) => w.loops).reduce(both) };
        const cur = state.get(n);
        if (!cur || cur.conditions.join('\n') !== next.conditions.join('\n') || cur.phases.join('\n') !== next.phases.join('\n') || cur.fault !== next.fault || cur.loops.join('\n') !== next.loops.join('\n')) { state.set(n, next); changed = true; }
      }
    }
  }
  const reach = new Map();
  if (known) for (const [name, st] of state) reach.set(name, { phase: st.phases.join(' or '), conditions: st.conditions, fault: st.fault || undefined, loop: st.loops.at(-1) });
  const forward = new Map();
  /**
   * Can the flow get from one step to another by following connectors?
   * @param {string} [not] a step the way may not pass (the loop whose item a variable is: behind it the variable holds another record)
   */
  const canReach = (from, to, not = null) => {
    const k = `${from}|${not || ''}`;
    if (!forward.has(k)) {
      const met = new Set();
      const todo = steps.has(from) ? outs.get(from).map((o) => o.target) : [];
      while (todo.length) { const n = todo.pop(); if (met.has(n)) continue; met.add(n); if (n === not) continue; for (const o of outs.get(n)) todo.push(o.target); }
      forward.set(k, met);
    }
    return forward.get(k).has(to);
  };
  return { known, reach, scheduled, steps, canReach };
}

/**
 * @param {object} x    the parsed flow file (root node from parseXml, or from flowTreeFromMetadata)
 * @param {object} ctx  name resolution (see resolve.js)
 * @returns {{facts:object, edges:object[], unknowns:object[]}}
 */
export function analyzeFlow(x, ctx) {
  const edges = [];
  const unknowns = [];
  const unknown = (kind, detail, line) => unknowns.push({ kind, detail, line });
  const start = kids(x, 'start')[0];
  const processType = val(x, 'processType');
  const pmv = (name) => kids(x, 'processMetadataValues').find((p) => val(p, 'name') === name)?.children.find((c) => c.name === 'value')?.children[0]?.text;
  const isProcess = processType === 'Workflow' || processType === 'InvocableProcess';
  const flowObject = ctx.object(val(start, 'object') || (isProcess ? pmv('ObjectType') : '')) || val(start, 'object') || (isProcess ? pmv('ObjectType') : undefined) || null;
  const triggerType = val(start, 'triggerType') || (processType === 'Workflow' ? 'ProcessBuilder' : undefined);
  const recordTrigger = val(start, 'recordTriggerType') || (processType === 'Workflow' ? (pmv('TriggerType') === 'onCreateOnly' ? 'Create' : 'CreateAndUpdate') : undefined);
  const basePhase = PHASE[triggerType] || 'when_called';
  const trace = tracePaths(x, start, basePhase);

  // ---- where the reader is: every link is tagged with how its element is reached
  let here = null; // { phase, condition, connected }
  const place = (name) => {
    if (!name) return { phase: basePhase };
    const r = trace.reach.get(name);
    if (!trace.known) return { phase: basePhase };
    if (!r) return { phase: 'not_connected', condition: 'no connector leads to this element', connected: false };
    const bits = [...r.conditions];
    if (r.fault) bits.push(`fault path of ${r.fault}`);
    if (r.loop) bits.push(`inside the loop ${r.loop}`);
    return { phase: r.phase, condition: bits.join(' and ') || undefined };
  };
  const emit = (kind, dst, line, detail, sure = true, extra = {}) => {
    const p = here || { phase: basePhase };
    const e = { kind, dst, line, detail, sure, phase: p.phase, condition: p.condition, ...extra };
    if (!e.semantic) e.semantic = defaultSemantic(kind);
    // An element no connector leads to does not run. What it names is kept as a plain reference, in kind and in
    // label: it is never a write, a save or a call, whatever the element would do if it were connected.
    if (p.connected === false) { e.would_be = kind; e.kind = 'refers'; e.sure = false; e.semantic = S.REFERENCES; e.detail = [extra.detail || detail, `this element is not connected to the start, so it does not run (connected, it would be: ${kind})`].filter(Boolean).join('; '); }
    edges.push(e);
  };

  // which record every variable holds
  const recordVars = new Map();
  const setVar = (name, object) => { const o = ctx.object(object) || object; if (name && o) recordVars.set(name, o); };
  for (const v of kids(x, 'variables')) if (val(v, 'dataType') === 'SObject') setVar(val(v, 'name'), val(v, 'objectType'));
  for (const el of kids(x, 'recordLookups')) { setVar(val(el, 'name'), val(el, 'object')); if (val(el, 'outputReference')) setVar(val(el, 'outputReference'), val(el, 'object')); }
  for (const el of kids(x, 'recordCreates')) if (val(el, 'object')) setVar(val(el, 'name'), val(el, 'object'));
  for (const el of kids(x, 'loops')) { const src = val(el, 'collectionReference'); if (src && recordVars.has(src)) setVar(val(el, 'name'), recordVars.get(src)); }
  const objectOfVar = (name) => (name === '$Record' || name === '$Record__Prior' ? flowObject : recordVars.get(name)) || null;

  /** A reference such as $Record.Owner.Name, Get_Case.Status or $Setup.Limits__c.Max__c. */
  const reference = (ref, line, kind = 'reads', extra = {}, { guard = false } = {}) => {
    const parts = String(ref || '').split('.');
    if (parts.length < 2) return;
    const head = parts[0];
    if (head.startsWith('$') && head !== '$Record' && head !== '$Record__Prior') { formulaLinks(ctx, emit, null, ref, line, { guard }); return; }
    const object = objectOfVar(head);
    if (!object) return;
    const prior = head === '$Record__Prior';
    walkPath(ctx, (k, dst, ln, detail, sure, x2) => emit(k, dst, ln, prior ? [detail, 'the value before this save'].filter(Boolean).join('; ') : detail, sure, { ...(x2 || {}), ...(k === kind ? extra : {}) }), object, parts.slice(1), line, kind);
  };
  const mergeFields = (text, line) => { for (const m of String(text || '').matchAll(/\{!([^}]+)\}/g)) reference(m[1].trim(), line); };

  // What is saved: the record of a before-save flow, and a variable that an update or create element hands to the
  // database AFTER the assignment. A record that is added to a collection is saved when the collection is, when the
  // order is: assignment, then the Add, then the save. An update element that sets fields of its own saves those
  // fields, not what was assigned to the variable before.
  const savers = new Map(); // variable -> names of the elements that save it as a whole
  for (const el of [...kids(x, 'recordUpdates'), ...kids(x, 'recordCreates')]) {
    const variable = val(el, 'inputReference');
    if (variable && !kids(el, 'inputAssignments').length) savers.set(variable, [...(savers.get(variable) || []), val(el, 'name')]);
  }
  const adds = new Map(); // variable -> [{ at: the assignment element with the Add, list }]
  for (const a of kids(x, 'assignments')) for (const item of kids(a, 'assignmentItems')) {
    const list = val(item, 'assignToReference');
    const from = val(kids(item, 'value')[0], 'elementReference');
    if (val(item, 'operator') === 'Add' && list && from && !list.includes('.') && !from.includes('.')) adds.set(from, [...(adds.get(from) || []), { at: val(a, 'name'), list }]);
  }
  /** The loop whose item this variable is: behind that loop element the variable holds the next record. */
  const loopOf = (variable) => { const l = kids(x, 'loops').find((el) => val(el, 'name') === variable || val(el, 'assignNextValueToReference') === variable); return l ? val(l, 'name') : null; };
  /** Is this variable saved after the element that assigns it? 'yes', 'no', or 'order not known' for a file without connectors. */
  const savedAfter = (element, variable) => {
    const direct = savers.get(variable) || [];
    const viaList = (adds.get(variable) || []).filter((a) => (savers.get(a.list) || []).length);
    if (!direct.length && !viaList.length) return 'no';
    if (!trace.known) return 'order not known';
    const not = loopOf(variable);
    if (direct.some((saver) => trace.canReach(element, saver, not))) return 'yes';
    return viaList.some((a) => (a.at === element || trace.canReach(element, a.at, not)) && savers.get(a.list).some((saver) => trace.canReach(a.at, saver))) ? 'yes' : 'no';
  };
  let orderMatters = false;
  let element = null; // the step whose children are being read
  const visit = (node, inDecision) => {
    for (const c of node.children) {
      if (c.name === 'elementReference' || c.name === 'leftValueReference') reference(c.text, c.line, 'reads', {}, { guard: inDecision && c.name === 'leftValueReference' });
      else if (c.name === 'assignToReference') {
        const head = c.text.split('.')[0];
        if (head === '$Record' && triggerType === 'RecordBeforeSave') reference(c.text, c.line, 'writes', { semantic: S.MAY_WRITE, detail: 'before-save assignment to the record being saved' });
        else if (head === '$Record' || recordVars.has(head)) {
          const saved = savedAfter(element, head);
          if (saved === 'order not known') orderMatters = true;
          const what = head === '$Record' ? 'the record' : 'a record variable';
          reference(c.text, c.line, 'writes', saved === 'no'
            ? { semantic: S.ASSIGNS, detail: head === '$Record' ? 'assigned in memory; no later element saves the record' : 'assigned to a variable in memory; no later element saves it' }
            : { semantic: S.MAY_WRITE, detail: saved === 'yes' ? `assigned to ${what} that a later element saves` : `assigned to ${what} that an element of this flow saves; the order of the elements is not known` });
        }
      } else if (c.text && c.text.includes('{!')) mergeFields(c.text, c.line);
      if (c.children.length) visit(c, inDecision);
    }
  };
  // every plain reference and every {!merge field} in the file is a read; each step is read in its own place on the path
  for (const top of x.children) {
    const isStep = STEP_GROUPS.includes(top.name);
    element = isStep ? val(top, 'name') : null;
    here = isStep ? place(element) : { phase: basePhase };
    if (top.name === 'start') here = { phase: basePhase, condition: undefined };
    visit(top, top.name === 'decisions');
  }
  element = null;
  here = { phase: basePhase };
  // In a flow formula a bare name is a flow resource (a variable, another formula), never a field: only $Record paths,
  // record variables and globals such as $Setup are followed. The {!merge fields} were read by the walk above.
  for (const f of kids(x, 'formulas')) formulaLinks(ctx, emit, null, val(f, 'expression'), f.line, { recordGlobal: flowObject });
  if (val(start, 'filterFormula')) formulaLinks(ctx, emit, null, val(start, 'filterFormula'), start.line, { recordGlobal: flowObject, guard: true });
  for (const f of kids(start, 'filters')) { const fld = ctx.field(flowObject, val(f, 'field')); if (fld) emit('reads', fieldRef(flowObject, fld.name), f.line, 'entry condition', !fld.missing); }

  // data elements
  const targetOf = (el) => {
    const named = val(el, 'object');
    if (named) return ctx.object(named) || named;
    return objectOfVar(val(el, 'inputReference') || '') || null;
  };
  const fieldsOf = (el, object, group, kind, detail, extra) => {
    for (const item of kids(el, group)) {
      const name = val(item, 'field');
      if (!name) continue;
      const parts = name.split('.');
      if (parts.length > 1) walkPath(ctx, (k, dst, ln, d, sure, x2) => emit(k, dst, ln, d, sure, { ...(x2 || {}), ...(k === kind ? extra || {} : {}) }), object, parts, item.line, kind);
      else { const f = ctx.field(object, name); if (f) emit(kind, fieldRef(object, f.name), item.line, detail, !f.missing, extra); }
    }
  };
  const asQuery = { semantic: S.QUERIES };
  for (const el of kids(x, 'recordLookups')) {
    const object = targetOf(el);
    if (!object) continue;
    here = place(val(el, 'name'));
    emit('queries', objectRef(object), el.line, `Get Records "${val(el, 'name')}"`, Boolean(ctx.object(object)), asQuery);
    fieldsOf(el, object, 'filters', 'reads', 'filter', asQuery);
    fieldsOf(el, object, 'outputAssignments', 'reads', undefined, asQuery);
    for (const q of kids(el, 'queriedFields')) { const f = ctx.field(object, q.text); if (f) emit('reads', fieldRef(object, f.name), q.line, undefined, !f.missing, asQuery); }
    const sort = val(el, 'sortField') ? ctx.field(object, val(el, 'sortField')) : null; if (sort) emit('reads', fieldRef(object, sort.name), el.line, 'sort', !sort.missing, asQuery);
  }
  // record choice sets read an object to fill a picklist on a screen
  here = { phase: basePhase };
  for (const el of kids(x, 'dynamicChoiceSets')) {
    const object = ctx.object(val(el, 'object')) || val(el, 'object');
    if (!object) continue;
    emit('queries', objectRef(object), el.line, `choice set "${val(el, 'name')}"`, Boolean(ctx.object(object)), asQuery);
    fieldsOf(el, object, 'filters', 'reads', 'filter', asQuery);
    fieldsOf(el, object, 'outputAssignments', 'reads', undefined, asQuery);
    for (const tag of ['displayField', 'valueField', 'sortField']) { const n = kids(el, tag)[0]; const f = n ? ctx.field(object, n.text) : null; if (f) emit('reads', fieldRef(object, f.name), n.line, tag === 'sortField' ? 'sort' : 'shown in the choice', !f.missing, asQuery); }
  }
  // a screen field bound straight to a record field
  for (const n of findAll(x, 'objectFieldReference')) reference(n.text, n.line);
  let dmlInLoop = 0;
  for (const [group, op] of [['recordUpdates', 'update'], ['recordCreates', 'insert'], ['recordDeletes', 'delete']]) {
    for (const el of kids(x, group)) {
      const object = targetOf(el);
      const name = val(el, 'name');
      here = place(name);
      if (trace.reach.get(name)?.loop) dmlInLoop += 1;
      if (!object) { unknown('dml_target', `The "${name}" element changes records through a variable whose record type could not be worked out.`, el.line); continue; }
      // In a before-save flow, "update the record that started the flow" only sets values in memory: it is not a second save.
      const inMemory = triggerType === 'RecordBeforeSave' && op === 'update' && !val(el, 'object') && String(val(el, 'inputReference') || '').startsWith('$Record');
      if (!inMemory) emit('dml', objectRef(object), el.line, `${op} in "${name}"`, Boolean(ctx.object(object)), { semantic: op === 'delete' ? S.MAY_DELETE : S.MAY_PERSIST });
      fieldsOf(el, object, 'filters', 'reads', 'filter', asQuery);
      if (op !== 'delete') {
        fieldsOf(el, object, 'inputAssignments', 'writes', `set in "${name}"`, { semantic: S.MAY_WRITE });
        if (!kids(el, 'inputAssignments').length && val(el, 'inputReference') && !val(el, 'inputReference').startsWith('$Record')) unknown('record_variable', `"${name}" saves a whole record variable; the fields it changes are the ones assigned to that variable earlier.`, el.line);
      }
    }
  }
  const flags = [];
  for (const a of kids(x, 'actionCalls')) {
    const type = val(a, 'actionType');
    const target = val(a, 'actionName');
    here = place(val(a, 'name'));
    if (type === 'apex' && target) emit('calls', `ApexClass:${ctx.cls(target) || target}`, a.line, 'Apex action', Boolean(ctx.cls(target)), { semantic: S.CALLS });
    else if (type === 'flow' && target) emit('calls', `Flow:${ctx.flow(target) || target}`, a.line, 'subflow action', Boolean(ctx.flow(target)), { semantic: S.CALLS });
    else if (type === 'emailAlert') { flags.push('sends_email'); if (target) emit('refers', `WorkflowAlert:${target}`, a.line, 'email alert', false); }
    else if (type === 'emailSimple' || type === 'sendEmail') flags.push('sends_email');
    else if (type === 'submit') flags.push('submits_for_approval');
    else if (type === 'quickAction' && target) emit('calls', `QuickAction:${target}`, a.line, 'quick action', false, { semantic: S.CALLS });
    else if (type === 'customNotificationAction') flags.push('sends_notification');
    else if (type === 'chatterPost') flags.push('posts_to_chatter');
  }
  for (const a of kids(x, 'apexPluginCalls')) { const c = val(a, 'apexClass'); here = place(val(a, 'name')); if (c) emit('calls', `ApexClass:${ctx.cls(c) || c}`, a.line, 'Apex plug-in', Boolean(ctx.cls(c)), { semantic: S.CALLS }); }
  const subflowNames = [];
  for (const s of kids(x, 'subflows')) { const f = val(s, 'flowName'); here = place(val(s, 'name')); if (f) { subflowNames.push(f); emit('calls', `Flow:${ctx.flow(f) || f}`, s.line, 'subflow', Boolean(ctx.flow(f)), { semantic: S.CALLS }); } }
  here = { phase: basePhase };

  const scheduled = trace.scheduled;
  if (scheduled.some((p) => p.type === 'AsyncAfterCommit')) flags.push('async_path');
  if (scheduled.some((p) => p.type !== 'AsyncAfterCommit')) flags.push('scheduled_path');
  const noFault = DATA_ELEMENTS.flatMap((g) => kids(x, g)).filter((el) => !kids(el, 'faultConnector').length).length;
  const faultPaths = STEP_GROUPS.flatMap((g) => kids(x, g)).filter((el) => kids(el, 'faultConnector').length).length;
  const notConnected = trace.known ? [...trace.steps.keys()].filter((n) => !trace.reach.has(n)) : [];

  if (flowObject && triggerType && (triggerType.startsWith('Record') || triggerType === 'ProcessBuilder')) {
    const when = triggerType === 'ProcessBuilder' ? 'process builder' : WHEN[triggerType] || triggerType;
    emit('runs_on', objectRef(flowObject), start?.line ?? x.line, `${when}${recordTrigger ? ` · ${WHAT[recordTrigger] || recordTrigger}` : ''}`, Boolean(ctx.object(flowObject)), { semantic: S.RUNS_ON });
  } else if (flowObject) emit('refers', objectRef(flowObject), start?.line ?? x.line, 'start object', Boolean(ctx.object(flowObject)));

  // a flow file without connectors: an answer that depends on the order of its elements is the best case, not a fact
  if (!trace.known && orderMatters) unknown('flow_paths', 'This flow file has no connectors, so the order of its elements is not known. An assignment that is labelled as saved may sit after the save.', x.line);
  const facts = {
    object: flowObject || undefined,
    trigger_type: triggerType,
    record_trigger: recordTrigger,
    trigger_order: val(x, 'triggerOrder'),
    status: val(x, 'status'),
    process_type: processType,
    requires_change: val(start, 'doesRequireRecordChangedToMeetCriteria') === 'true' ? true : undefined,
    entry: start ? entryText(start) || undefined : undefined,
    no_fault_path: triggerType === 'RecordBeforeSave' ? undefined : noFault || undefined,
    fault_paths: faultPaths || undefined,
    flags: flags.length ? [...new Set(flags)] : undefined,
    scheduled_paths: scheduled.length ? scheduled.map((p) => `${p.name}: ${p.type === 'AsyncAfterCommit' ? 'runs asynchronously after the save' : `${p.offset ?? '?'} ${p.unit || ''} ${p.field ? `from ${p.field}` : ''}`.replace(/\s+/g, ' ').trim()}`).slice(0, 12) : undefined,
    subflows: subflowNames.length ? [...new Set(subflowNames)].slice(0, 24) : undefined,
    loops: kids(x, 'loops').length || undefined,
    saves_inside_a_loop: dmlInLoop || undefined,
    paths_read: trace.known ? true : undefined,
    not_connected: notConnected.length ? notConnected.slice(0, 12) : undefined,
  };
  for (const k of Object.keys(facts)) if (facts[k] === undefined) delete facts[k];
  return { facts, edges, unknowns };
}
