// Readers for the metadata types that are plain configuration: fields, rules,
// layouts, pages, permission sets, list views, workflow, components. Each one
// turns a file into typed links with the line they were found on.
//
// SUPPORT says, per type, how much of what the type can hold is read:
//   yes      the links this type holds are read
//   partial  some are read; the note says what is missing
//   none     this type holds no links to other components
// A type that is not listed here is reported as "not read" in the coverage table.
import path from 'node:path';
import { parseXml, kids, val, findAll, xmlComplete } from '../xml.js';
import { readText } from '../util.js';
import { walkPath, formulaLinks, fieldRef, objectRef } from './resolve.js';
import { S } from './semantics.js';

export const SUPPORT = {
  ApexClass: ['partial', 'Dynamic SOQL, field names built as text and classes created by name are not visible. Each such place is listed as an unknown.'],
  ApexTrigger: ['partial', 'Same limits as Apex classes. The order between two triggers on the same event is not defined by Salesforce.'],
  Flow: ['partial', 'The retrieved file is the latest version, which is not always the active one. Fields saved through a whole record variable are listed only where the flow assigns them.'],
  CustomObject: ['none', null],
  CustomField: ['yes', 'Lookups, formulas, roll-up summaries and controlling fields.'],
  ValidationRule: ['yes', null],
  RecordType: ['yes', null],
  BusinessProcess: ['none', null],
  Layout: ['partial', 'Fields, quick actions and custom buttons are read. Related lists and standard buttons are not.'],
  CompactLayout: ['yes', null],
  FieldSet: ['yes', null],
  ListView: ['partial', 'Columns and filters on custom fields are read. Standard column tokens such as CASES.CASE_NUMBER are not API names and are not mapped. Private list views are never retrieved.'],
  WebLink: ['partial', 'Merge fields, flows and pages in the link are read. JavaScript inside a button is not.'],
  FlexiPage: ['partial', 'Fields, custom components, flows and visibility rules are read. What a component does with its own settings is not.'],
  QuickAction: ['yes', null],
  PermissionSet: ['yes', 'Object, field, class, flow, record type, tab, app and custom permission access.'],
  Profile: ['partial', 'Same as permission sets. A profile file only holds access to the components retrieved with it, so a grant that is missing from the file is not proof that the profile lacks it.'],
  PermissionSetGroup: ['yes', 'The permission sets of the group and the muting permission set that takes access away inside this group only.'],
  MutingPermissionSet: ['yes', 'What a muting permission set takes away. It only works inside the group that names it.'],
  Report: ['partial', 'Columns, groupings and filters named as Object.Field or Object$Field are read. Other column tokens (standard report columns) are not API names and are counted as not mapped. Formulas in a report are not read.'],
  Dashboard: ['partial', 'The reports a dashboard uses are read. What a component shows comes from its report.'],
  EmailTemplate: ['partial', 'Merge fields written as {!Object.Field} or {{{Object.Field}}} are read from the subject and the body. Fields reached inside Visualforce expressions are not.'],
  ReportFolder: ['none', null], DashboardFolder: ['none', null], EmailFolder: ['none', null], EmailTemplateFolder: ['none', null],
  Workflow: ['partial', 'Rules, field updates, alerts and outbound messages are read from the object file. Time-based actions are not ordered.'],
  AssignmentRules: ['yes', null],
  AutoResponseRules: ['yes', null],
  EscalationRules: ['yes', null],
  DuplicateRule: ['partial', 'The object is read. Matching rules are named, not opened.'],
  ApprovalProcess: ['partial', 'Entry criteria and e-mail templates are read. Field updates used as approval actions are named, not followed.'],
  EntitlementProcess: ['partial', 'The object is read. Milestones are not.'],
  PathAssistant: ['yes', null],
  SharingRules: ['partial', 'Criteria fields are read. Who the records are shared with is not mapped.'],
  LightningComponentBundle: ['partial', 'Apex methods, schema fields, labels and child components named in imports and templates are read. Fields read through wire adapters with dynamic names are not.'],
  AuraDefinitionBundle: ['partial', 'The Apex controller and child components are read. JavaScript logic is not.'],
  ApexPage: ['partial', 'Controller, extensions and standard controller are read. Merge fields in the page are not.'],
  ApexComponent: ['partial', 'The controller is read. Merge fields are not.'],
  CustomTab: ['yes', null],
  CustomApplication: ['partial', 'Tabs and page overrides are read.'],
  CustomMetadata: ['partial', 'Each record is linked to its type. Values that name other components are not followed.'],
  CustomLabels: ['yes', 'Each label becomes its own entry.'],
  ReportType: ['partial', 'The base object and its own columns are read. Joined objects are not.'],
  Queue: ['yes', null],
  Group: ['none', null], Role: ['none', null], CustomPermission: ['none', null], NamedCredential: ['none', null], RemoteSiteSetting: ['none', null],
  StaticResource: ['none', null], GlobalValueSet: ['none', null], StandardValueSet: ['none', null], ConnectedApp: ['none', null],
  InstalledPackage: ['none', 'What a managed package does inside is not visible to any tool.'],
};

/**
 * Types whose reader either reads every link the file can hold, or writes down each place it could not follow as an
 * unknown. Only for these can "no link was found" be said of a file. For every other type a missing link is not known:
 * the note of the type in SUPPORT says what its reader leaves out.
 */
export const READ_IN_FULL = new Set(['ApexClass', 'ApexTrigger', 'Flow', 'FlowVersion', 'CustomField', 'ValidationRule', 'RecordType', 'BusinessProcess', 'CompactLayout', 'FieldSet', 'ListView',
  'QuickAction', 'PermissionSet', 'PermissionSetGroup', 'MutingPermissionSet', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules', 'PathAssistant', 'Queue', 'CustomTab', 'CustomLabels',
  'Workflow']);

const objectOfName = (name) => (name.includes('.') ? name.split('.')[0] : null);
const kebabToCamel = (s) => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());

/**
 * Read one component. `api` gives: emit(kind, dst, line, detail, sure, file?), unknown(kind, detail, line),
 * fact(key, value), node(ref, {type,name,object,label,line}) to add an entry that has no file of its own.
 */
export function extractComponent(sourceDir, c, ctx, api) {
  const { emit, unknown, fact } = api;
  const file = (test) => { const f = c.files.find(test); return f ? readText(path.join(sourceDir, f)) : ''; };
  const xmlOf = (test = (f) => f.endsWith('-meta.xml')) => {
    const t = file(test);
    if (!t) return null;
    // a file that ends before its root element is closed was cut off: what is missing cannot be read, so the file is not read at all
    if (!xmlComplete(t)) throw new Error('the file ends before its root element is closed');
    return parseXml(t);
  };
  const own = objectOfName(c.name);
  const object = own ? ctx.object(own) || own : null;
  /** "Object.Field" or "Field" (on the given object) -> a field link. */
  const field = (text, onObject, kind, line, detail, extra) => {
    const t = String(text || '').trim();
    if (!t) return;
    const parts = t.split('.');
    const o = parts.length > 1 && ctx.object(parts[0]) ? ctx.object(parts[0]) : onObject;
    const rest = parts.length > 1 && ctx.object(parts[0]) ? parts.slice(1) : parts;
    if (!o || !rest.length) return;
    if (rest.length > 1) { walkPath(ctx, emit, o, rest, line, kind); return; }
    const f = ctx.field(o, rest[0]);
    // a custom field with no file in the source is linked, but never as "proven": it may not exist
    if (f) emit(kind, fieldRef(o, f.name), line, f.missing ? [detail, 'this custom field is not in the retrieved source'].filter(Boolean).join('; ') : detail, !f.missing, extra);
  };
  const partOf = (o, line = 1) => { if (o) emit('part_of', objectRef(o), line, undefined, true); };
  /** The folder a report, dashboard or e-mail template sits in: the part of its name before the last slash. */
  const inFolder = (folderType) => { const i = c.name.lastIndexOf('/'); if (i > 0) emit('part_of', `${folderType}:${c.name.slice(0, i)}`, 1, 'folder', ctx.has(`${folderType}:${c.name.slice(0, i)}`)); };
  /** A column of a report: "Object.Field", "Object$Field" or "Object$Lookup__c.Field". Returns false for a token that is not an API name. */
  const reportColumn = (text, kind, line, detail, extra) => {
    const m = /^([A-Za-z_]\w*)[.$]([A-Za-z_][\w.]*)$/.exec(String(text || '').trim());
    const o = m ? ctx.object(m[1]) : null;
    if (!o) return false;
    const parts = m[2].split('.');
    if (parts.length > 1) { walkPath(ctx, (k, dst, ln, d, sure, x2) => emit(k, dst, ln, d, sure, { ...(x2 || {}), ...(k === kind ? extra || {} : {}) }), o, parts, line, kind); return true; }
    const f = ctx.field(o, parts[0]);
    // a standard column token is written in capitals (ACCOUNT.NAME): it is not an API name unless the field file exists
    if (!f || (!f.known && /^[A-Z0-9_]+$/.test(parts[0]))) return false;
    emit(kind, fieldRef(o, f.name), line, detail, !f.missing, extra);
    return true;
  };

  switch (c.type) {
    case 'CustomField': {
      const x = xmlOf(() => true);
      if (!x) return;
      partOf(object, x.line);
      const to = val(x, 'referenceTo');
      if (to) emit('lookup', objectRef(ctx.object(to) || to), kids(x, 'referenceTo')[0].line, val(x, 'relationshipName') || val(x, 'type'), true);
      const formula = kids(x, 'formula')[0];
      if (formula) formulaLinks(ctx, emit, object, formula.text, formula.line);
      const fk = kids(x, 'summaryForeignKey')[0];
      if (fk) { field(fk.text, object, 'refers', fk.line, 'roll-up summary of the child records'); fact('rollup_of', fk.text.split('.')[0]); }
      const summarized = kids(x, 'summarizedField')[0];
      if (summarized) field(summarized.text, object, 'reads', summarized.line, 'summarized field');
      for (const cf of findAll(x, 'controllingField')) field(cf.text, object, 'reads', cf.line, 'controlling field');
      // the filter of a roll-up summary names fields of the child object as Child.Field
      for (const item of kids(x, 'summaryFilterItems')) { const f = kids(item, 'field')[0]; if (f) field(f.text, object, 'reads', f.line, 'roll-up filter'); }
      // a lookup filter names fields of the object the lookup points at, and of this object as $Source.Field
      const lf = kids(x, 'lookupFilter')[0];
      if (lf) for (const item of kids(lf, 'filterItems')) for (const tag of ['field', 'valueField']) {
        const f = kids(item, tag)[0];
        if (!f) continue;
        if (/^\$Source\./i.test(f.text)) field(f.text.replace(/^\$Source\./i, ''), object, 'reads', f.line, 'lookup filter');
        else if (!f.text.startsWith('$')) field(f.text, object, 'reads', f.line, 'lookup filter');
      }
      const dv = kids(x, 'defaultValue')[0];
      if (dv && /[A-Za-z_$]/.test(dv.text)) formulaLinks(ctx, emit, object, dv.text, dv.line);
      const gvs = findAll(x, 'valueSetName')[0];
      if (gvs) emit('refers', `GlobalValueSet:${gvs.text}`, gvs.line);
      return;
    }
    case 'ValidationRule': {
      const x = xmlOf(() => true);
      if (!x) return;
      emit('runs_on', objectRef(object), x.line, 'validation rule', true);
      const f = kids(x, 'errorConditionFormula')[0];
      if (f) formulaLinks(ctx, emit, object, f.text, f.line, { guard: true });
      fact('active', val(x, 'active'));
      const shown = kids(x, 'errorDisplayField')[0];
      if (shown) field(shown.text, object, 'refers', shown.line, 'error shown on this field');
      return;
    }
    case 'RecordType': {
      const x = xmlOf(() => true);
      partOf(object);
      if (!x) return;
      // the picklist values a record type allows, the business process and the compact layout it uses
      for (const pv of kids(x, 'picklistValues')) { const f = kids(pv, 'picklist')[0]; if (f) field(f.text, object, 'refers', f.line, 'picklist values for this record type'); }
      const bp = kids(x, 'businessProcess')[0];
      if (bp) emit('uses', `BusinessProcess:${object}.${bp.text}`, bp.line, 'business process', ctx.has(`BusinessProcess:${object}.${bp.text}`));
      const cl = kids(x, 'compactLayoutAssignment')[0];
      if (cl) emit('uses', `CompactLayout:${object}.${cl.text}`, cl.line, 'compact layout', ctx.has(`CompactLayout:${object}.${cl.text}`));
      return;
    }
    case 'BusinessProcess': partOf(object); return;
    case 'CompactLayout': case 'FieldSet': {
      const x = xmlOf(() => true);
      partOf(object);
      for (const f of [...findAll(x, 'fields'), ...findAll(x, 'field')]) if (!f.children.length) field(f.text, object, 'shows', f.line);
      return;
    }
    case 'ListView': {
      const x = xmlOf(() => true);
      partOf(object);
      let tokens = 0;
      for (const col of [...kids(x, 'columns'), ...findAll(x, 'field').filter((n) => !n.children.length)]) {
        const f = ctx.field(object, col.text);
        if (f && (f.known || !/^[A-Z0-9_.]+$/.test(col.text))) emit('shows', fieldRef(object, f.name), col.line, col.name === 'columns' ? 'column' : 'filter', f.known);
        else tokens += 1;
      }
      if (tokens) unknown('column_tokens', `${tokens} column or filter name(s) are standard tokens, not API names, and were not mapped.`, x.line);
      return;
    }
    case 'WebLink': {
      const text = file(() => true);
      partOf(object);
      const lines = text.split('\n');
      lines.forEach((ln, i) => {
        for (const m of ln.matchAll(/\{!\s*([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*\}/g)) { const o = ctx.object(m[1]); if (o) field(m[2], o, 'reads', i + 1, 'merge field'); }
        for (const m of ln.matchAll(/\/flow\/([A-Za-z_]\w*)/g)) emit('calls', `Flow:${ctx.flow(m[1]) || m[1]}`, i + 1, 'opens a flow', Boolean(ctx.flow(m[1])));
        for (const m of ln.matchAll(/<page>([^<]+)<\/page>/g)) emit('uses', `ApexPage:${m[1]}`, i + 1, undefined, ctx.has(`ApexPage:${m[1]}`));
      });
      return;
    }
    case 'Layout': {
      const x = xmlOf();
      const o = ctx.object(c.name.split('-')[0]) || c.name.split('-')[0];
      partOf(o);
      for (const item of findAll(x, 'layoutItems')) { const f = kids(item, 'field')[0]; if (f) field(f.text, o, 'shows', f.line, val(item, 'behavior') || undefined); }
      for (const a of [...findAll(x, 'quickActionName'), ...findAll(x, 'actionName')]) { const ref = ctx.has(`QuickAction:${a.text}`) ? `QuickAction:${a.text}` : ctx.has(`QuickAction:${o}.${a.text}`) ? `QuickAction:${o}.${a.text}` : null; if (ref) emit('uses', ref, a.line, 'action on the layout', true); }
      for (const b of findAll(x, 'customButtons')) if (ctx.has(`WebLink:${o}.${b.text}`)) emit('uses', `WebLink:${o}.${b.text}`, b.line, 'button', true);
      for (const r of findAll(x, 'relatedList')) if (r.text.includes('.') && ctx.object(r.text.split('.')[0])) field(r.text, o, 'refers', r.line, 'related list');
      return;
    }
    case 'FlexiPage': {
      const x = xmlOf();
      const o = ctx.object(val(x, 'sobjectType')) || val(x, 'sobjectType') || null;
      partOf(o);
      for (const f of findAll(x, 'fieldItem')) field(f.text.replace(/^Record\./, ''), o, 'shows', f.line);
      for (const cn of findAll(x, 'componentName')) {
        const m = /^(?:c:|c__)?([A-Za-z_]\w*)$/.exec(cn.text);
        const b = m ? ctx.bundle(m[1]) : null;
        if (b) emit('uses', `${b.type}:${b.name}`, cn.line, 'component on the page', true);
      }
      for (const p of findAll(x, 'componentInstanceProperties')) if (val(p, 'name') === 'flowName' && val(p, 'value')) emit('calls', `Flow:${ctx.flow(val(p, 'value')) || val(p, 'value')}`, p.line, 'flow on the page', Boolean(ctx.flow(val(p, 'value'))));
      for (const lv of findAll(x, 'leftValue')) { const m = /\{!Record\.([\w.]+)\}/.exec(lv.text); if (m && o) walkPath(ctx, emit, o, m[1].split('.'), lv.line, 'reads'); }
      return;
    }
    case 'QuickAction': {
      const x = xmlOf();
      partOf(object);
      const target = ctx.object(val(x, 'targetObject')) || val(x, 'targetObject') || object;
      if (val(x, 'targetObject')) emit('refers', objectRef(target), kids(x, 'targetObject')[0].line, 'creates or updates this object', Boolean(ctx.object(target)));
      const fl = kids(x, 'flowDefinition')[0];
      if (fl) emit('calls', `Flow:${ctx.flow(fl.text) || fl.text}`, fl.line, 'runs a flow', Boolean(ctx.flow(fl.text)));
      for (const tag of ['lightningWebComponent', 'lightningComponent']) { const n = kids(x, tag)[0]; const b = n ? ctx.bundle(n.text.replace(/^c:/, '')) : null; if (b) emit('uses', `${b.type}:${b.name}`, n.line, undefined, true); }
      const page = kids(x, 'page')[0];
      if (page) emit('uses', `ApexPage:${page.text}`, page.line, undefined, ctx.has(`ApexPage:${page.text}`));
      for (const item of findAll(x, 'quickActionLayoutItems')) { const f = kids(item, 'field')[0]; if (f) field(f.text, target, 'shows', f.line); }
      for (const ov of kids(x, 'fieldOverrides')) { const f = kids(ov, 'field')[0]; if (f) field(f.text, target, 'writes', f.line, 'predefined value', { semantic: S.MAY_WRITE }); const fm = kids(ov, 'formula')[0]; if (fm) formulaLinks(ctx, emit, object, fm.text, fm.line); }
      return;
    }
    case 'PermissionSet': case 'Profile': case 'MutingPermissionSet': {
      const x = xmlOf(() => true);
      if (!x) return;
      // In a muting permission set "true" means "taken away". It is a different kind of link, never a grant.
      const muting = c.type === 'MutingPermissionSet';
      const access = muting ? 'mutes' : 'grants';
      if (c.type === 'Profile') fact('holds_only_what_was_retrieved', true);
      for (const p of kids(x, 'objectPermissions')) {
        const o = val(p, 'object');
        const rights = [['allowRead', 'read'], ['allowCreate', 'create'], ['allowEdit', 'edit'], ['allowDelete', 'delete'], ['viewAllRecords', 'view all'], ['modifyAllRecords', 'modify all'], ['viewAllFields', 'view all fields']].filter(([k]) => val(p, k) === 'true').map(([, v]) => v);
        if (o && rights.length) emit(access, objectRef(ctx.object(o) || o), p.line, rights.join(', '), true);
        // a profile that was retrieved with the object says "no" in so many words: that is known, not missing
        const no = [['allowRead', 'read'], ['allowEdit', 'edit']].filter(([k]) => val(p, k) === 'false').map(([, v]) => v);
        if (c.type === 'Profile' && o && no.length) emit('withholds', objectRef(ctx.object(o) || o), p.line, no.join(', '), true);
      }
      for (const p of kids(x, 'fieldPermissions')) {
        const [o, f] = String(val(p, 'field') || '').split('.');
        // a grant: edit comes with read. A muting set: each right that says "true" is taken away, and no other.
        const rights = muting ? [val(p, 'readable') === 'true' ? 'read' : null, val(p, 'editable') === 'true' ? 'edit' : null].filter(Boolean).join(', ')
          : val(p, 'editable') === 'true' ? 'read, edit' : val(p, 'readable') === 'true' ? 'read' : '';
        const obj = ctx.object(o) || o;
        const fld = obj && f ? ctx.field(obj, f) : null;
        if (fld && rights) emit(access, fieldRef(obj, fld.name), p.line, rights, !fld.missing);
        if (c.type === 'Profile' && fld && rights !== 'read, edit') emit('withholds', fieldRef(obj, fld.name), p.line, rights === 'read' ? 'edit' : 'read, edit', !fld.missing);
      }
      if (muting) return;
      for (const p of kids(x, 'classAccesses')) if (val(p, 'enabled') === 'true') emit('grants', `ApexClass:${ctx.cls(val(p, 'apexClass')) || val(p, 'apexClass')}`, p.line, 'run', true);
      for (const p of kids(x, 'flowAccesses')) if (val(p, 'enabled') === 'true') emit('grants', `Flow:${ctx.flow(val(p, 'flow')) || val(p, 'flow')}`, p.line, 'run', true);
      for (const p of kids(x, 'recordTypeVisibilities')) if (val(p, 'visible') === 'true') emit('grants', `RecordType:${val(p, 'recordType')}`, p.line, 'visible', true);
      for (const p of kids(x, 'customPermissions')) if (val(p, 'enabled') === 'true') emit('grants', `CustomPermission:${val(p, 'name')}`, p.line, 'enabled', true);
      for (const p of kids(x, 'tabSettings')) if (val(p, 'tab') && val(p, 'visibility') !== 'None') emit('grants', `CustomTab:${val(p, 'tab')}`, p.line, val(p, 'visibility'), true);
      for (const p of kids(x, 'applicationVisibilities')) if (val(p, 'visible') === 'true') emit('grants', `CustomApplication:${val(p, 'application')}`, p.line, 'visible', true);
      for (const p of kids(x, 'pageAccesses')) if (val(p, 'enabled') === 'true') emit('grants', `ApexPage:${val(p, 'apexPage')}`, p.line, 'open', true);
      for (const tag of ['customMetadataTypeAccesses', 'customSettingAccesses']) for (const p of kids(x, tag)) if (val(p, 'enabled') === 'true') emit('grants', objectRef(ctx.object(val(p, 'name')) || val(p, 'name')), p.line, 'read', true);
      return;
    }
    case 'PermissionSetGroup': {
      const x = xmlOf();
      for (const p of kids(x, 'permissionSets')) emit('includes', `PermissionSet:${p.text}`, p.line, undefined, true);
      for (const p of kids(x, 'mutingPermissionSets')) emit('includes', `MutingPermissionSet:${p.text}`, p.line, 'takes access away inside this group only', true);
      return;
    }
    case 'Workflow': {
      const x = xmlOf();
      const o = ctx.object(c.name) || c.name;
      const rules = kids(x, 'rules');
      const active = rules.filter((r) => val(r, 'active') === 'true').length;
      if (rules.length) emit('runs_on', objectRef(o), x.line, `workflow rules (${active} active of ${rules.length})`, true);
      else partOf(o, x.line);
      fact('rules', rules.length); fact('active_rules', active);
      for (const r of rules) {
        for (const ci of findAll(r, 'criteriaItems')) { const f = kids(ci, 'field')[0]; if (f) field(f.text, o, 'reads', f.line, `rule "${val(r, 'fullName')}"`); }
        const fm = kids(r, 'formula')[0];
        if (fm) formulaLinks(ctx, emit, o, fm.text, fm.line, { guard: true });
      }
      for (const u of kids(x, 'fieldUpdates')) { const f = kids(u, 'field')[0]; if (f) field(f.text, o, 'writes', f.line, `field update "${val(u, 'fullName')}"`, { semantic: S.MAY_WRITE }); const fm = kids(u, 'formula')[0]; if (fm) formulaLinks(ctx, emit, o, fm.text, fm.line); }
      const alerts = kids(x, 'alerts');
      for (const a of alerts) {
        const t = kids(a, 'template')[0];
        if (t) emit('refers', `EmailTemplate:${t.text}`, t.line, `email alert "${val(a, 'fullName')}"`, false);
        // an alert can be sent to the address or the user a field of the record holds
        for (const r of kids(a, 'recipients')) { const f = kids(r, 'field')[0]; if (f) field(f.text, o, 'reads', f.line, `recipient of the alert "${val(a, 'fullName')}"`); }
      }
      // a flow that a workflow rule starts
      for (const fa of kids(x, 'flowActions')) { const f = kids(fa, 'flow')[0]; if (f) emit('calls', `Flow:${ctx.flow(f.text) || f.text}`, f.line, `flow action "${val(fa, 'fullName')}"`, Boolean(ctx.flow(f.text)), { semantic: S.CALLS }); }
      if (alerts.length) fact('flags', ['sends_email']);
      for (const om of kids(x, 'outboundMessages')) for (const f of kids(om, 'fields')) field(f.text, o, 'reads', f.line, `outbound message "${val(om, 'fullName')}"`);
      if (kids(x, 'outboundMessages').length) fact('calls_out', true);
      return;
    }
    case 'AssignmentRules': case 'AutoResponseRules': case 'EscalationRules': {
      const x = xmlOf();
      const o = ctx.object(c.name) || c.name;
      const label = { AssignmentRules: 'assignment rules', AutoResponseRules: 'auto-response rules', EscalationRules: 'escalation rules' }[c.type];
      emit('runs_on', objectRef(o), x.line, label, true);
      // each rule of the set says whether it is active; a rule that does not say so is counted as such, not as active
      const rules = kids(x, { AssignmentRules: 'assignmentRule', AutoResponseRules: 'autoResponseRule', EscalationRules: 'escalationRule' }[c.type]);
      fact('rules', rules.length); fact('active_rules', rules.filter((r) => val(r, 'active') === 'true').length); fact('rules_without_flag', rules.filter((r) => val(r, 'active') === undefined).length);
      for (const ci of findAll(x, 'criteriaItems')) { const f = kids(ci, 'field')[0]; if (f) field(f.text, o, 'reads', f.line, 'rule criteria'); }
      for (const fm of findAll(x, 'formula')) formulaLinks(ctx, emit, o, fm.text, fm.line);
      for (const entry of findAll(x, 'ruleEntry')) {
        if (val(entry, 'assignedToType') === 'Queue' && val(entry, 'assignedTo')) emit('refers', `Queue:${val(entry, 'assignedTo')}`, entry.line, 'assigns to this queue', ctx.has(`Queue:${val(entry, 'assignedTo')}`));
        const t = kids(entry, 'template')[0];
        if (t) emit('refers', `EmailTemplate:${t.text}`, t.line, 'sends this template', false);
      }
      return;
    }
    case 'DuplicateRule': case 'EntitlementProcess': case 'ApprovalProcess': {
      const x = xmlOf();
      const o = object || ctx.object(val(x, 'SObjectType')) || val(x, 'SObjectType') || null;
      const label = { DuplicateRule: 'duplicate rule', EntitlementProcess: 'entitlement process', ApprovalProcess: 'approval process' }[c.type];
      if (o) emit('runs_on', objectRef(o), x.line, label, true);
      // a duplicate rule says "isActive"; an entitlement process and an approval process say "active"
      fact('active', c.type === 'DuplicateRule' ? val(x, 'isActive') : val(x, 'active'));
      for (const ci of findAll(x, 'criteriaItems')) { const f = kids(ci, 'field')[0]; if (f) field(f.text, o, 'reads', f.line, 'criteria'); }
      for (const fm of findAll(x, 'formula')) formulaLinks(ctx, emit, o, fm.text, fm.line);
      for (const t of findAll(x, 'emailTemplate')) emit('refers', `EmailTemplate:${t.text}`, t.line, undefined, false);
      return;
    }
    case 'PathAssistant': {
      const x = xmlOf();
      const o = ctx.object(val(x, 'entityName')) || val(x, 'entityName');
      partOf(o);
      const f = kids(x, 'fieldName')[0];
      if (f && o) field(f.text, o, 'reads', f.line, 'path field');
      return;
    }
    case 'SharingRules': {
      const x = xmlOf();
      const o = ctx.object(c.name) || c.name;
      partOf(o);
      for (const ci of findAll(x, 'criteriaItems')) { const f = kids(ci, 'field')[0]; if (f) field(f.text, o, 'reads', f.line, 'sharing criteria'); }
      return;
    }
    case 'LightningComponentBundle': {
      for (const f of c.files) {
        const text = readText(path.join(sourceDir, f));
        const lines = text.split('\n');
        const emit = (kind, dst, line, detail, sure, extra) => api.emit(kind, dst, line, detail, sure, { ...(extra || {}), file: f }); // eslint-disable-line no-shadow
        // an import of a field says the component names it; what it does with the value is in its JavaScript
        const imported = (kind, dst, line, detail, sure, extra) => emit(kind, dst, line, detail || 'schema import', sure, { ...(extra || {}), semantic: S.REFERENCES });
        if (f.endsWith('.js')) lines.forEach((ln, i) => {
          for (const m of ln.matchAll(/@salesforce\/apex\/([\w]+)\.([\w]+)/g)) emit('calls', `ApexClass:${ctx.cls(m[1]) || m[1]}`, i + 1, m[2], Boolean(ctx.cls(m[1])), { semantic: S.CALLS });
          for (const m of ln.matchAll(/@salesforce\/schema\/([\w]+)(?:\.([\w.]+))?/g)) {
            const o = ctx.object(m[1]) || m[1];
            if (m[2]) walkPath(ctx, imported, o, m[2].split('.'), i + 1, 'reads');
            else emit('refers', objectRef(o), i + 1, undefined, Boolean(ctx.object(m[1])));
          }
          // import("c/" + name) and friends: which component is loaded is only known when the code runs
          if (/\bimport\s*\(/.test(ln) && !/\bimport\s*\(\s*['"]c\/[\w]+['"]\s*\)/.test(ln)) unknown('dynamic_component', 'A component is loaded by a name that is built at run time.', i + 1);
          for (const m of ln.matchAll(/\bimport\s*\(\s*['"]c\/([\w]+)['"]\s*\)/g)) { const b = ctx.bundle(m[1]); if (b && b.name !== c.name) emit('uses', `${b.type}:${b.name}`, i + 1, 'loaded on demand', true); }
          for (const m of ln.matchAll(/@salesforce\/label\/c\.([\w]+)/g)) emit('refers', `CustomLabel:${m[1]}`, i + 1);
          for (const m of ln.matchAll(/@salesforce\/customPermission\/([\w]+)/g)) emit('refers', `CustomPermission:${m[1]}`, i + 1);
          for (const m of ln.matchAll(/from\s+['"]c\/([\w]+)['"]/g)) { const b = ctx.bundle(m[1]); if (b && b.name !== c.name) emit('uses', `${b.type}:${b.name}`, i + 1, 'imports', true); }
        });
        if (f.endsWith('.html')) lines.forEach((ln, i) => {
          for (const m of ln.matchAll(/<c-([a-z0-9-]+)/g)) { const b = ctx.bundle(kebabToCamel(m[1])); if (b && b.name !== c.name) emit('uses', `${b.type}:${b.name}`, i + 1, 'in the template', true); }
          for (const m of ln.matchAll(/flow-api-name="([\w]+)"/g)) emit('calls', `Flow:${ctx.flow(m[1]) || m[1]}`, i + 1, 'lightning-flow', Boolean(ctx.flow(m[1])));
        });
      }
      return;
    }
    case 'AuraDefinitionBundle': case 'ApexPage': case 'ApexComponent': {
      for (const f of c.files.filter((n) => n.endsWith('.js'))) readText(path.join(sourceDir, f)).split('\n').forEach((ln, i) => {
        // $A.createComponent("c:" + name, ...): the component is chosen when the code runs
        if (/\$A\.createComponents?\s*\(/.test(ln) && !/\$A\.createComponents?\s*\(\s*['"][\w:]+['"]/.test(ln)) unknown('dynamic_component', 'A component is created by a name that is built at run time.', i + 1);
      });
      for (const f of c.files.filter((n) => /\.(cmp|app|page|component)$/.test(n))) {
        const emit = (kind, dst, line, detail, sure, extra) => api.emit(kind, dst, line, detail, sure, { ...(extra || {}), file: f }); // eslint-disable-line no-shadow
        readText(path.join(sourceDir, f)).split('\n').forEach((ln, i) => {
          for (const m of ln.matchAll(/\bcontroller="(?:c\.)?([\w]+)"/g)) emit('calls', `ApexClass:${ctx.cls(m[1]) || m[1]}`, i + 1, 'controller', Boolean(ctx.cls(m[1])));
          for (const m of ln.matchAll(/\bextensions="([\w,\s]+)"/g)) for (const n of m[1].split(',').map((s) => s.trim()).filter(Boolean)) emit('calls', `ApexClass:${ctx.cls(n) || n}`, i + 1, 'extension', Boolean(ctx.cls(n)));
          for (const m of ln.matchAll(/\bstandardController="([\w]+)"/g)) emit('refers', objectRef(ctx.object(m[1]) || m[1]), i + 1, 'standard controller', Boolean(ctx.object(m[1])));
          for (const m of ln.matchAll(/<c:([\w]+)/g)) { const b = ctx.bundle(m[1]); if (b && b.name !== c.name) emit('uses', `${b.type}:${b.name}`, i + 1, 'child component', true); else if (ctx.has(`ApexComponent:${m[1]}`)) emit('uses', `ApexComponent:${m[1]}`, i + 1, 'child component', true); }
        });
      }
      return;
    }
    case 'CustomTab': {
      const x = xmlOf();
      if (ctx.object(c.name)) partOf(ctx.object(c.name));
      for (const [tag, type] of [['page', 'ApexPage'], ['flexiPage', 'FlexiPage']]) { const n = kids(x, tag)[0]; if (n) emit('uses', `${type}:${n.text}`, n.line, undefined, ctx.has(`${type}:${n.text}`)); }
      for (const tag of ['lwcComponent', 'auraComponent']) { const n = kids(x, tag)[0]; const b = n ? ctx.bundle(n.text) : null; if (b) emit('uses', `${b.type}:${b.name}`, n.line, undefined, true); }
      return;
    }
    case 'CustomApplication': {
      const x = xmlOf();
      for (const t of kids(x, 'tabs')) emit('includes', `CustomTab:${t.text}`, t.line, undefined, ctx.has(`CustomTab:${t.text}`));
      for (const n of [...findAll(x, 'content'), ...kids(x, 'utilityBar')]) if (ctx.has(`FlexiPage:${n.text}`)) emit('uses', `FlexiPage:${n.text}`, n.line, 'page override', true);
      return;
    }
    case 'CustomMetadata': {
      const type = `${c.name.split('.')[0]}__mdt`;
      emit('instance_of', objectRef(ctx.object(type) || type), 1, undefined, Boolean(ctx.object(type)));
      return;
    }
    case 'CustomLabels': {
      const x = xmlOf();
      for (const l of kids(x, 'labels')) { const name = val(l, 'fullName'); if (name) api.node(`CustomLabel:${name}`, { type: 'CustomLabel', name, label: (val(l, 'value') || '').slice(0, 120), line: l.line }); }
      return;
    }
    case 'ReportType': {
      const x = xmlOf();
      const o = ctx.object(val(x, 'baseObject')) || val(x, 'baseObject');
      if (o) emit('refers', objectRef(o), kids(x, 'baseObject')[0].line, 'base object', Boolean(ctx.object(o)));
      for (const col of findAll(x, 'columns')) if (val(col, 'table') === val(x, 'baseObject') && val(col, 'field')) field(val(col, 'field'), o, 'shows', col.line, 'report column');
      return;
    }
    case 'Report': {
      const x = xmlOf();
      if (!x) return;
      inFolder('ReportFolder');
      const rt = kids(x, 'reportType')[0];
      if (rt) { fact('report_type', rt.text); if (ctx.has(`ReportType:${rt.text}`)) emit('uses', `ReportType:${rt.text}`, rt.line, 'report type', true); else if (ctx.object(rt.text)) emit('refers', objectRef(ctx.object(rt.text)), rt.line, 'report type', true); }
      let tokens = 0;
      for (const col of kids(x, 'columns')) { const f = kids(col, 'field')[0]; if (f && !reportColumn(f.text, 'shows', f.line, 'report column')) tokens += 1; }
      for (const g of [...kids(x, 'groupingsDown'), ...kids(x, 'groupingsAcross')]) { const f = kids(g, 'field')[0]; if (f && !reportColumn(f.text, 'shows', f.line, 'report grouping')) tokens += 1; }
      for (const ci of findAll(x, 'criteriaItems')) { const f = kids(ci, 'column')[0]; if (f && !reportColumn(f.text, 'reads', f.line, 'report filter')) tokens += 1; }
      if (tokens) unknown('column_tokens', `${tokens} column, grouping or filter name(s) are standard report tokens, not API names, and were not mapped.`, x.line);
      if (kids(x, 'aggregates').length || kids(x, 'customDetailFormulas').length) unknown('report_formula', 'A formula inside this report is not read for the fields it uses.', x.line);
      return;
    }
    case 'Dashboard': {
      const x = xmlOf();
      if (!x) return;
      inFolder('DashboardFolder');
      for (const r of findAll(x, 'report')) if (r.text) emit('uses', `Report:${r.text}`, r.line, 'the report behind a dashboard component', ctx.has(`Report:${r.text}`));
      return;
    }
    case 'EmailTemplate': {
      inFolder('EmailFolder');
      const metaText = file((f) => f.endsWith('-meta.xml'));
      const meta = metaText ? parseXml(metaText) : null;
      let related = meta ? val(meta, 'relatedEntityType') : null;
      for (const f of c.files) {
        const text = readText(path.join(sourceDir, f));
        const emit = (kind, dst, line, detail, sure, extra) => api.emit(kind, dst, line, detail, sure, { ...(extra || {}), file: f }); // eslint-disable-line no-shadow
        const vf = /relatedToType\s*=\s*"([\w]+)"/.exec(text);
        if (vf) related = vf[1];
        text.split('\n').forEach((ln, i) => {
          const merges = [...ln.matchAll(/\{!\s*([A-Za-z_$]\w*)\.([A-Za-z_][\w.]*)\s*\}/g), ...ln.matchAll(/\{\{\{\s*([A-Za-z_]\w*)\.([A-Za-z_][\w.]*)\s*\}\}\}/g)];
          for (const m of merges) {
            if (m[1] === '$Label') { emit('refers', `CustomLabel:${m[2]}`, i + 1, 'merge field'); continue; }
            const head = /^relatedto$/i.test(m[1]) ? related : m[1];
            const o = head ? ctx.object(head) : null;
            if (!o) continue; // Recipient, Sender, a Visualforce variable: not an object of the org
            const parts = m[2].split('.');
            if (parts.length > 1) walkPath(ctx, emit, o, parts, i + 1, 'reads');
            else { const fld = ctx.field(o, parts[0]); if (fld) emit('reads', fieldRef(o, fld.name), i + 1, 'merge field', !fld.missing, { semantic: S.READS }); }
          }
        });
      }
      return;
    }
    case 'Queue': {
      const x = xmlOf();
      for (const q of findAll(x, 'sobjectType')) emit('refers', objectRef(ctx.object(q.text) || q.text), q.line, 'queue for this object', Boolean(ctx.object(q.text)));
      return;
    }
    default: return;
  }
}
