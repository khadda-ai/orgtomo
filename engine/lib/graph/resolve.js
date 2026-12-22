// Name resolution shared by every reader of the graph build: which object a
// name means, whether a field exists in the retrieved source, where a lookup
// points, and how a dotted path (Account.Owner.Name) walks from record to record.
import { parseRef } from '../metadata.js';

const STANDARD_PARENTS = { owner: 'User', createdby: 'User', lastmodifiedby: 'User' };
/**
 * Standard objects that Apex and flows commonly name. The list only tells the
 * readers "this word is a record type"; whether the org uses the object is a
 * separate question, so these stay marked as "not retrieved" in the graph.
 */
const WELL_KNOWN_OBJECTS = ['Account', 'AccountContactRelation', 'AccountTeamMember', 'Asset', 'Attachment', 'BusinessHours', 'Campaign', 'CampaignMember', 'Case', 'CaseComment',
  'CaseTeamMember', 'CollaborationGroup', 'Contact', 'ContentDocument', 'ContentDocumentLink', 'ContentVersion', 'Contract', 'Document', 'EmailMessage', 'EmailTemplate', 'Entitlement',
  'Event', 'FeedItem', 'Folder', 'Group', 'GroupMember', 'Holiday', 'Individual', 'Lead', 'Note', 'Opportunity', 'OpportunityContactRole', 'OpportunityLineItem', 'OpportunityTeamMember',
  'Order', 'OrderItem', 'Organization', 'PermissionSet', 'PermissionSetAssignment', 'Pricebook2', 'PricebookEntry', 'Product2', 'Profile', 'QueueSobject', 'Quote', 'QuoteLineItem',
  'RecordType', 'ServiceAppointment', 'ServiceContract', 'Solution', 'Task', 'Topic', 'User', 'UserRole', 'WorkOrder', 'WorkOrderLineItem'];
export const fieldRef = (object, field) => `CustomField:${object}.${field}`;
export const objectRef = (object) => `CustomObject:${object}`;

/**
 * Build the lookup helpers from the parsed components.
 * Apex and formulas do not care about letter case, so every lookup is case-blind
 * and returns the name as the org spells it.
 * @param {Map<string, object>} comps  ref -> component (with .type, .name, .facts)
 * @param {{standardObjects?: string[]}} opts
 */
export function makeContext(comps, { standardObjects = [] } = {}) {
  const objects = new Map(); // lower -> canonical
  const fields = new Map(); // object -> Map(lower field -> canonical)
  const targets = new Map(); // "Object.Field" -> object
  const classes = new Map();
  const flows = new Map();
  const bundles = new Map();
  const owners = new Map(); // lower field -> Set(object)
  const addObject = (o) => { if (o && !objects.has(o.toLowerCase())) objects.set(o.toLowerCase(), o); };
  for (const o of standardObjects) addObject(o);
  for (const o of WELL_KNOWN_OBJECTS) addObject(o);
  for (const c of comps.values()) {
    if (c.type === 'CustomObject') addObject(c.name);
    else if (c.type === 'ApexClass') classes.set(c.name.toLowerCase(), c.name);
    else if (c.type === 'Flow') flows.set(c.name.toLowerCase(), c.name);
    else if (c.type === 'LightningComponentBundle' || c.type === 'AuraDefinitionBundle') bundles.set(c.name.toLowerCase(), { name: c.name, type: c.type });
    if (c.name.includes('.') && ['CustomField', 'ValidationRule', 'RecordType', 'ListView', 'CompactLayout', 'WebLink', 'FieldSet', 'BusinessProcess'].includes(c.type)) addObject(c.name.split('.')[0]);
    if (c.type === 'CustomField') {
      const [o, f] = c.name.split('.');
      if (!fields.has(o)) fields.set(o, new Map());
      fields.get(o).set(f.toLowerCase(), f);
      if (!owners.has(f.toLowerCase())) owners.set(f.toLowerCase(), new Set());
      owners.get(f.toLowerCase()).add(o);
      if (c.facts?.reference_to) targets.set(`${o}.${f}`, c.facts.reference_to);
    }
  }
  const ctx = {
    self: null,
    object: (name) => objects.get(String(name || '').toLowerCase()) || null,
    /**
     * A field of an object. known: its file is in the source. A standard field has no file, so it is never "known".
     * missing: a custom field that is not in the source (not retrieved, or the wrong object was assumed).
     */
    field: (object, name) => {
      const n = String(name || '');
      if (!object || !/^[A-Za-z]\w*$/.test(n)) return null;
      const hit = fields.get(object)?.get(n.toLowerCase());
      if (hit) return { name: hit, known: true };
      if (/__(r|pr)$/i.test(n)) return null;
      if (/__(c|pc)$/i.test(n)) return { name: n, known: false, missing: true };
      return { name: n, known: false };
    },
    target: (object, field) => { const t = targets.get(`${object}.${field}`); return t ? objects.get(t.toLowerCase()) || t : null; },
    cls: (name) => classes.get(String(name || '').toLowerCase()) || null,
    flow: (name) => flows.get(String(name || '').toLowerCase()) || null,
    bundle: (name) => bundles.get(String(name || '').toLowerCase()) || null,
    fieldOwners: (name) => [...(owners.get(String(name || '').toLowerCase()) || [])],
    has: (ref) => comps.has(ref),
    objects: () => [...objects.values()],
  };
  return ctx;
}

/** The same context with `self` set to the component that is being read. */
export const forComponent = (ctx, c) => ({ ...ctx, self: parseRef(c.ref).name.split('.').pop() });

/**
 * Follow a dotted path from a record and emit one link per step.
 *   My_Lookup__r.Field__c   -> reads Object.My_Lookup__c, then <kind> Target.Field__c
 *   Account.Owner.Name      -> reads Object.AccountId (assumed), ... then <kind> User.Name (assumed)
 * A step through a standard relationship is an assumption, so what follows it is
 * emitted as "not sure" unless the field is in the source.
 * @param {(kind:string, dst:string, line:number, detail?:string, sure?:boolean)=>void} emit
 */
export function walkPath(ctx, emit, startObject, parts, line, kind, { onName, onObject } = {}) {
  let cur = startObject;
  let guessed = false;
  for (let k = 0; k < parts.length; k++) {
    const m = parts[k];
    const last = k === parts.length - 1;
    if (!last) {
      if (/__r$/i.test(m)) {
        const f = ctx.field(cur, m.replace(/__r$/i, '__c'));
        if (!f) return;
        emit('reads', fieldRef(cur, f.name), line, `through ${m}`, f.known);
        onName?.(m);
        const next = ctx.target(cur, f.name);
        if (!next) return;
        cur = next;
      } else {
        const low = m.toLowerCase();
        const next = low === 'parent' ? cur : STANDARD_PARENTS[low] || ctx.object(m);
        emit('reads', fieldRef(cur, `${m}Id`), line, `through ${m}`, false);
        if (!next) return;
        cur = next;
        guessed = true;
      }
      onObject?.(cur);
      continue;
    }
    const f = ctx.field(cur, m);
    if (!f) return;
    const note = f.missing ? 'this custom field is not in the retrieved source' : guessed && !f.known ? 'on the record a standard relationship points at' : undefined;
    emit(kind, fieldRef(cur, f.name), line, note, f.known || (!guessed && !f.missing));
    onName?.(m);
  }
}

const FORMULA_WORDS = new Set(['true', 'false', 'null', 'and', 'or', 'not']);

/**
 * Names a formula refers to. Functions (a name followed by "(") and text in
 * quotes are left out. Returns paths such as ['Account','Tier__c'] and globals
 * such as { global: '$Setup', parts: ['Limits__c','Max__c'] }.
 */
export function formulaPaths(text) {
  const clean = String(text || '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ' ').replace(/\{!|\}/g, ' ');
  const out = [];
  const re = /(\$?[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*(\()?/g;
  let m;
  while ((m = re.exec(clean))) {
    if (m[2]) continue;
    const parts = m[1].split('.');
    if (parts[0].startsWith('$')) out.push({ global: parts[0], parts: parts.slice(1) });
    else if (!FORMULA_WORDS.has(parts[0].toLowerCase())) out.push({ global: null, parts });
  }
  return out;
}

/**
 * Emit the links of a formula written on `object` (a formula field, a
 * validation rule, an entry condition).
 */
export function formulaLinks(ctx, emit, object, text, line, { recordGlobal = null } = {}) {
  for (const p of formulaPaths(text)) {
    if (p.global) {
      const g = p.global.toLowerCase();
      if (g === '$setup' && p.parts.length >= 2) { const o = ctx.object(p.parts[0]) || p.parts[0]; const f = ctx.field(o, p.parts[1]); if (f) emit('reads', fieldRef(o, f.name), line, 'custom setting', f.known); }
      else if (g === '$label' && p.parts[0]) emit('refers', `CustomLabel:${p.parts[0]}`, line);
      else if (g === '$permission' && p.parts[0]) emit('refers', `CustomPermission:${p.parts[0]}`, line);
      else if (g === '$custommetadata' && p.parts.length >= 3) { const o = ctx.object(p.parts[0]) || p.parts[0]; emit('refers', `CustomMetadata:${p.parts[0].replace(/__mdt$/i, '')}.${p.parts[1]}`, line); const f = ctx.field(o, p.parts[2]); if (f) emit('reads', fieldRef(o, f.name), line, 'custom metadata', f.known); }
      else if (recordGlobal && (g === '$record' || g === '$record__prior') && p.parts.length) walkPath(ctx, emit, recordGlobal, p.parts, line, 'reads');
      continue;
    }
    if (!object) continue;
    // a bare standard name in a formula could also be a constant, so it is only sure when the field file exists
    const first = ctx.field(object, p.parts[0].replace(/__r$/i, '__c'));
    if (!first) continue;
    if (p.parts.length === 1) emit('reads', fieldRef(object, first.name), line, undefined, first.known);
    else walkPath(ctx, emit, object, p.parts, line, 'reads');
  }
}
