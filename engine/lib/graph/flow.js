// Reads one version of a Flow and says what it runs on, reads, writes, changes
// and calls. Every link carries the line of the element it came from, and how
// that element is reached:
//   phase      before save, after save, an asynchronous or scheduled path, or "when called"
//   condition  the decisions on the way to the element, the fault path it sits on, the loop around it
//   semantic   an assignment to the record a before-save flow is saving MAY_WRITE; an assignment to a
//              variable that no element saves only ASSIGNS; a create or update element MAY_PERSIST
// The reader follows the connectors from the start element. An element no connector leads to is marked as
// not connected. A flow file with no connectors at all (an older or a hand-written one) is read without paths.
//
// The same reader is used for the retrieved file and for the body of another version that the org handed out
// as data (see flowTreeFromMetadata).
import { kids, val, findAll } from '../xml.js';
import { walkPath, formulaLinks, fieldRef, objectRef } from './resolve.js';
import { S } from './semantics.js';

const DATA_ELEMENTS = ['recordLookups', 'recordUpdates', 'recordCreates', 'recordDeletes', 'actionCalls'];
/** Element groups of a flow file that are steps (they sit on a path), not resources. */
const STEP_GROUPS = ['actionCalls', 'apexPluginCalls', 'assignments', 'collectionProcessors', 'customErrors', 'decisions', 'loops', 'orchestratedStages', 'recordCreates', 'recordDeletes',
  'recordLookups', 'recordRollbacks', 'recordUpdates', 'screens', 'steps', 'subflows', 'transforms', 'waits'];
const WHEN = { RecordBeforeSave: 'before save', RecordAfterSave: 'after save', RecordBeforeDelete: 'before delete', Scheduled: 'on a schedule', PlatformEvent: 'on a platform event' };
const WHAT = { Create: 'create', Update: 'update', CreateAndUpdate: 'create or update', Delete: 'delete' };
const PHASE = { RecordBeforeSave: 'before_save', RecordAfterSave: 'after_save', RecordBeforeDelete: 'before_delete', Scheduled: 'scheduled', PlatformEvent: 'platform_event', ProcessBuilder: 'after_save' };
const MAX_VISITS = 4000;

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
 * @returns {{known: boolean, reach: Map<string, {phase: string, conditions: string[], fault?: string, loop?: string, paths: number}>, scheduled: object[]}}
 */
function tracePaths(x, start, basePhase) {
  const steps = new Map();
  for (const g of STEP_GROUPS) for (const el of kids(x, g)) { const n = val(el, 'name'); if (n) steps.set(n, { group: g, el }); }
  const first = start ? targetOfConnector(start, 'connector') : null;
  const scheduled = kids(start, 'scheduledPaths').map((p) => ({ name: val(p, 'name') || val(p, 'label') || 'path', type: val(p, 'pathType') || 'Scheduled', offset: val(p, 'offsetNumber'), unit: val(p, 'offsetUnit'), field: val(p, 'recordField') || val(p, 'timeSource'), target: targetOfConnector(p, 'connector') }));
  const entry = first || val(x, 'startElementReference') || null;
  const known = Boolean(entry) || scheduled.some((p) => p.target);
  const reach = new Map();
  if (!known) return { known, reach, scheduled, steps };
  const queue = [];
  const push = (name, c) => { if (name && steps.has(name)) queue.push([name, c]); };
  push(entry, { phase: basePhase, conditions: [] });
  for (const p of scheduled) push(p.target, { phase: p.type === 'AsyncAfterCommit' ? 'async_after_commit' : `scheduled:${p.name}`, conditions: [] });
  const seen = new Set();
  let visits = 0;
  while (queue.length && visits < MAX_VISITS) {
    const [name, c] = queue.shift();
    const key = `${name}|${c.phase}|${c.fault || ''}|${c.loop || ''}|${c.conditions.join('&')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    visits += 1;
    const had = reach.get(name);
    // an element reached with no condition on one path can always run: that is what is said about it
    if (!had) reach.set(name, { ...c, paths: 1 });
    else { had.paths += 1; if (!c.conditions.length && !c.fault) { had.conditions = []; delete had.fault; } }
    if (had && had.paths > 6) continue;
    const { group, el } = steps.get(name);
    const next = (target, extra = {}) => push(target, { ...c, ...extra, conditions: extra.conditions || c.conditions });
    if (group === 'decisions') {
      for (const r of kids(el, 'rules')) next(targetOfConnector(r, 'connector'), { conditions: [...c.conditions, `decision ${name}, outcome ${val(r, 'name') || val(r, 'label')}: ${ruleText(r)}`].slice(-4) });
      next(targetOfConnector(el, 'defaultConnector'), { conditions: [...c.conditions, `decision ${name}: no outcome matched`].slice(-4) });
    } else if (group === 'loops') {
      next(targetOfConnector(el, 'nextValueConnector'), { loop: name });
      next(targetOfConnector(el, 'noMoreValuesConnector'), { loop: undefined });
    } else if (group === 'waits') {
      for (const w of kids(el, 'waitEvents')) next(targetOfConnector(w, 'connector'), { phase: `after_wait:${val(w, 'name') || name}` });
      next(targetOfConnector(el, 'defaultConnector'));
    } else next(targetOfConnector(el, 'connector'));
    const fault = targetOfConnector(el, 'faultConnector');
    if (fault) next(fault, { fault: name });
  }
  return { known, reach, scheduled, steps };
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
    // an element that cannot be reached proves nothing about what the flow does
    edges.push({ kind, dst, line, detail: p.connected === false ? [detail, 'this element is not connected to the start'].filter(Boolean).join('; ') : detail, sure: p.connected === false ? false : sure, phase: p.phase, condition: p.condition, ...extra });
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

  // what is saved: the record of a before-save flow, and every variable an update or create element hands to the database
  const usedInDml = new Set([...kids(x, 'recordUpdates'), ...kids(x, 'recordCreates')].map((el) => val(el, 'inputReference')).filter(Boolean));
  const savesTheRecord = triggerType === 'RecordBeforeSave' || usedInDml.has('$Record');
  const visit = (node, inDecision) => {
    for (const c of node.children) {
      if (c.name === 'elementReference' || c.name === 'leftValueReference') reference(c.text, c.line, 'reads', {}, { guard: inDecision && c.name === 'leftValueReference' });
      else if (c.name === 'assignToReference') {
        const head = c.text.split('.')[0];
        if (head === '$Record') reference(c.text, c.line, 'writes', savesTheRecord ? { semantic: S.MAY_WRITE, detail: triggerType === 'RecordBeforeSave' ? 'before-save assignment to the record being saved' : 'assigned, then saved by an update element' } : { semantic: S.ASSIGNS, detail: 'assigned in memory; no element saves the record' });
        else if (usedInDml.has(head)) reference(c.text, c.line, 'writes', { semantic: S.MAY_WRITE, detail: 'assigned to a record variable that a later element saves' });
        else if (recordVars.has(head)) reference(c.text, c.line, 'writes', { semantic: S.ASSIGNS, detail: 'assigned to a variable in memory; no element saves it' });
      } else if (c.text && c.text.includes('{!')) mergeFields(c.text, c.line);
      if (c.children.length) visit(c, inDecision);
    }
  };
  // every plain reference and every {!merge field} in the file is a read; each step is read in its own place on the path
  for (const top of x.children) {
    const isStep = STEP_GROUPS.includes(top.name);
    here = isStep ? place(val(top, 'name')) : { phase: basePhase };
    if (top.name === 'start') here = { phase: basePhase, condition: undefined };
    visit(top, top.name === 'decisions');
  }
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
    const sort = ctx.field(object, val(el, 'sortField')); if (sort) emit('reads', fieldRef(object, sort.name), el.line, 'sort', !sort.missing, asQuery);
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
