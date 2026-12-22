// Reads a Flow file and says what the flow runs on, reads, writes, changes and
// calls. Every link carries the line of the element it came from.
import { kids, val, findAll } from '../xml.js';
import { walkPath, formulaLinks, fieldRef, objectRef } from './resolve.js';

const DATA_ELEMENTS = ['recordLookups', 'recordUpdates', 'recordCreates', 'recordDeletes', 'actionCalls'];
const WHEN = { RecordBeforeSave: 'before save', RecordAfterSave: 'after save', RecordBeforeDelete: 'before delete', Scheduled: 'on a schedule', PlatformEvent: 'on a platform event' };
const WHAT = { Create: 'create', Update: 'update', CreateAndUpdate: 'create or update', Delete: 'delete' };

/** Text of the entry conditions, for a person to read. */
function entryText(start) {
  const formula = val(start, 'filterFormula');
  if (formula) return formula.replace(/\s+/g, ' ').slice(0, 300);
  const items = kids(start, 'filters').map((f) => {
    const v = kids(f, 'value')[0];
    const value = v ? (v.children[0]?.text ?? '') : '';
    return `${val(f, 'field')} ${val(f, 'operator')} ${value}`.trim();
  });
  if (!items.length) return '';
  const logic = val(start, 'filterLogic');
  return `${items.join('; ')}${logic && logic !== 'and' ? ` (logic: ${logic})` : ''}`.slice(0, 300);
}

/**
 * @param {object} x    the parsed flow file (root node from parseXml)
 * @param {object} ctx  name resolution (see resolve.js)
 * @returns {{facts:object, edges:object[], unknowns:object[]}}
 */
export function analyzeFlow(x, ctx) {
  const edges = [];
  const unknowns = [];
  const emit = (kind, dst, line, detail, sure = true) => edges.push({ kind, dst, line, detail, sure });
  const unknown = (kind, detail, line) => unknowns.push({ kind, detail, line });
  const start = kids(x, 'start')[0];
  const processType = val(x, 'processType');
  const pmv = (name) => kids(x, 'processMetadataValues').find((p) => val(p, 'name') === name)?.children.find((c) => c.name === 'value')?.children[0]?.text;
  const isProcess = processType === 'Workflow' || processType === 'InvocableProcess';
  const flowObject = ctx.object(val(start, 'object') || (isProcess ? pmv('ObjectType') : '')) || val(start, 'object') || (isProcess ? pmv('ObjectType') : undefined) || null;
  const triggerType = val(start, 'triggerType') || (processType === 'Workflow' ? 'ProcessBuilder' : undefined);
  const recordTrigger = val(start, 'recordTriggerType') || (processType === 'Workflow' ? (pmv('TriggerType') === 'onCreateOnly' ? 'Create' : 'CreateAndUpdate') : undefined);

  // which record every variable holds
  const recordVars = new Map();
  const setVar = (name, object) => { const o = ctx.object(object) || object; if (name && o) recordVars.set(name, o); };
  for (const v of kids(x, 'variables')) if (val(v, 'dataType') === 'SObject') setVar(val(v, 'name'), val(v, 'objectType'));
  for (const el of kids(x, 'recordLookups')) { setVar(val(el, 'name'), val(el, 'object')); if (val(el, 'outputReference')) setVar(val(el, 'outputReference'), val(el, 'object')); }
  for (const el of kids(x, 'recordCreates')) if (val(el, 'object')) setVar(val(el, 'name'), val(el, 'object'));
  for (const el of kids(x, 'loops')) { const src = val(el, 'collectionReference'); if (src && recordVars.has(src)) setVar(val(el, 'name'), recordVars.get(src)); }
  const objectOfVar = (name) => (name === '$Record' || name === '$Record__Prior' ? flowObject : recordVars.get(name)) || null;

  /** A reference such as $Record.Owner.Name, Get_Case.Status or $Setup.Limits__c.Max__c. */
  const reference = (ref, line, kind = 'reads') => {
    const parts = String(ref || '').split('.');
    if (parts.length < 2) return;
    const head = parts[0];
    if (head.startsWith('$') && head !== '$Record' && head !== '$Record__Prior') { formulaLinks(ctx, emit, null, ref, line); return; }
    const object = objectOfVar(head);
    if (object) walkPath(ctx, emit, object, parts.slice(1), line, kind);
  };
  const mergeFields = (text, line) => { for (const m of String(text || '').matchAll(/\{!([^}]+)\}/g)) reference(m[1].trim(), line); };

  // every plain reference and every {!merge field} in the file is a read
  const usedInDml = new Set([...kids(x, 'recordUpdates'), ...kids(x, 'recordCreates')].map((el) => val(el, 'inputReference')).filter(Boolean));
  const visit = (node) => {
    for (const c of node.children) {
      if (c.name === 'elementReference' || c.name === 'leftValueReference') reference(c.text, c.line);
      else if (c.name === 'assignToReference') {
        const head = c.text.split('.')[0];
        if (c.text.startsWith('$Record.')) reference(c.text, c.line, 'writes');
        else if (usedInDml.has(head)) reference(c.text, c.line, 'writes');
      } else if (c.text && c.text.includes('{!')) mergeFields(c.text, c.line);
      if (c.children.length) visit(c);
    }
  };
  visit(x);
  // In a flow formula a bare name is a flow resource (a variable, another formula), never a field: only $Record paths,
  // record variables and globals such as $Setup are followed. The {!merge fields} were read by the walk above.
  for (const f of kids(x, 'formulas')) formulaLinks(ctx, emit, null, val(f, 'expression'), f.line, { recordGlobal: flowObject });
  if (val(start, 'filterFormula')) formulaLinks(ctx, emit, null, val(start, 'filterFormula'), start.line, { recordGlobal: flowObject });
  for (const f of kids(start, 'filters')) { const fld = ctx.field(flowObject, val(f, 'field')); if (fld) emit('reads', fieldRef(flowObject, fld.name), f.line, 'entry condition', !fld.missing); }

  // data elements
  const targetOf = (el) => {
    const named = val(el, 'object');
    if (named) return ctx.object(named) || named;
    return objectOfVar(val(el, 'inputReference') || '') || null;
  };
  const fieldsOf = (el, object, group, kind, detail) => {
    for (const item of kids(el, group)) {
      const name = val(item, 'field');
      if (!name) continue;
      const parts = name.split('.');
      if (parts.length > 1) walkPath(ctx, emit, object, parts, item.line, kind);
      else { const f = ctx.field(object, name); if (f) emit(kind, fieldRef(object, f.name), item.line, detail, !f.missing); }
    }
  };
  for (const el of kids(x, 'recordLookups')) {
    const object = targetOf(el);
    if (!object) continue;
    emit('queries', objectRef(object), el.line, `Get Records "${val(el, 'name')}"`, Boolean(ctx.object(object)));
    fieldsOf(el, object, 'filters', 'reads', 'filter');
    fieldsOf(el, object, 'outputAssignments', 'reads');
    for (const q of kids(el, 'queriedFields')) { const f = ctx.field(object, q.text); if (f) emit('reads', fieldRef(object, f.name), q.line, undefined, !f.missing); }
    const sort = ctx.field(object, val(el, 'sortField')); if (sort) emit('reads', fieldRef(object, sort.name), el.line, 'sort', !sort.missing);
  }
  // record choice sets read an object to fill a picklist on a screen
  for (const el of kids(x, 'dynamicChoiceSets')) {
    const object = ctx.object(val(el, 'object')) || val(el, 'object');
    if (!object) continue;
    emit('queries', objectRef(object), el.line, `choice set "${val(el, 'name')}"`, Boolean(ctx.object(object)));
    fieldsOf(el, object, 'filters', 'reads', 'filter');
    fieldsOf(el, object, 'outputAssignments', 'reads');
    for (const tag of ['displayField', 'valueField', 'sortField']) { const n = kids(el, tag)[0]; const f = n ? ctx.field(object, n.text) : null; if (f) emit('reads', fieldRef(object, f.name), n.line, tag === 'sortField' ? 'sort' : 'shown in the choice', !f.missing); }
  }
  // a screen field bound straight to a record field
  for (const n of findAll(x, 'objectFieldReference')) reference(n.text, n.line);
  for (const [group, op] of [['recordUpdates', 'update'], ['recordCreates', 'insert'], ['recordDeletes', 'delete']]) {
    for (const el of kids(x, group)) {
      const object = targetOf(el);
      const name = val(el, 'name');
      if (!object) { unknown('dml_target', `The "${name}" element changes records through a variable whose record type could not be worked out.`, el.line); continue; }
      // In a before-save flow, "update the record that started the flow" only sets values in memory: it is not a second save.
      const inMemory = triggerType === 'RecordBeforeSave' && op === 'update' && !val(el, 'object') && String(val(el, 'inputReference') || '').startsWith('$Record');
      if (!inMemory) emit('dml', objectRef(object), el.line, `${op} in "${name}"`, Boolean(ctx.object(object)));
      fieldsOf(el, object, 'filters', 'reads', 'filter');
      if (op !== 'delete') {
        fieldsOf(el, object, 'inputAssignments', 'writes', `set in "${name}"`);
        if (!kids(el, 'inputAssignments').length && val(el, 'inputReference') && !val(el, 'inputReference').startsWith('$Record')) unknown('record_variable', `"${name}" saves a whole record variable; the fields it changes are the ones assigned to that variable earlier.`, el.line);
      }
    }
  }
  const flags = [];
  for (const a of kids(x, 'actionCalls')) {
    const type = val(a, 'actionType');
    const target = val(a, 'actionName');
    if (type === 'apex' && target) emit('calls', `ApexClass:${ctx.cls(target) || target}`, a.line, 'Apex action', Boolean(ctx.cls(target)));
    else if (type === 'flow' && target) emit('calls', `Flow:${ctx.flow(target) || target}`, a.line, 'subflow action', Boolean(ctx.flow(target)));
    else if (type === 'emailAlert') { flags.push('sends_email'); if (target) emit('refers', `WorkflowAlert:${target}`, a.line, 'email alert', false); }
    else if (type === 'emailSimple' || type === 'sendEmail') flags.push('sends_email');
    else if (type === 'submit') flags.push('submits_for_approval');
    else if (type === 'quickAction' && target) emit('calls', `QuickAction:${target}`, a.line, 'quick action', false);
    else if (type === 'customNotificationAction') flags.push('sends_notification');
    else if (type === 'chatterPost') flags.push('posts_to_chatter');
  }
  for (const a of kids(x, 'apexPluginCalls')) { const c = val(a, 'apexClass'); if (c) emit('calls', `ApexClass:${ctx.cls(c) || c}`, a.line, 'Apex plug-in', Boolean(ctx.cls(c))); }
  for (const s of kids(x, 'subflows')) { const f = val(s, 'flowName'); if (f) emit('calls', `Flow:${ctx.flow(f) || f}`, s.line, 'subflow', Boolean(ctx.flow(f))); }

  const scheduled = kids(start, 'scheduledPaths');
  if (scheduled.some((p) => val(p, 'pathType') === 'AsyncAfterCommit')) flags.push('async_path');
  if (scheduled.some((p) => val(p, 'pathType') !== 'AsyncAfterCommit')) flags.push('scheduled_path');
  const noFault = DATA_ELEMENTS.flatMap((g) => kids(x, g)).filter((el) => !kids(el, 'faultConnector').length).length;

  if (flowObject && triggerType && (triggerType.startsWith('Record') || triggerType === 'ProcessBuilder')) {
    const when = triggerType === 'ProcessBuilder' ? 'process builder' : WHEN[triggerType] || triggerType;
    emit('runs_on', objectRef(flowObject), start?.line ?? x.line, `${when}${recordTrigger ? ` · ${WHAT[recordTrigger] || recordTrigger}` : ''}`, Boolean(ctx.object(flowObject)));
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
    flags: flags.length ? [...new Set(flags)] : undefined,
  };
  for (const k of Object.keys(facts)) if (facts[k] === undefined) delete facts[k];
  return { facts, edges, unknowns };
}
