// "What runs when a record of this object is saved, and in what order."
// The steps follow the list Salesforce publishes (Apex Developer Guide,
// "Triggers and Order of Execution"). The engine only places the org's own
// components into those steps. Where Salesforce gives no order (two triggers on
// one event, Process Builder), the step is marked as unordered and no order is
// claimed.
import { parseRef } from '../metadata.js';
import { S, firstLabel } from './semantics.js';

const FLOW_ORDER_NOTE = 'Order between flows: trigger order 1 to 1,000 first (lowest first, ties by API name), then flows with no value, then 1,001 to 2,000.';
const TRIGGER_NOTE = 'Salesforce does not guarantee the order between two triggers on the same event.';
const STEPS = [
  { step: '3', key: 'before_flows', title: 'Before-save flows', ordered: true, note: FLOW_ORDER_NOTE },
  { step: '4', key: 'before_triggers', title: 'Before triggers', ordered: false, note: TRIGGER_NOTE },
  { step: '5', key: 'validation', title: 'Validation rules', ordered: false, order_matters: false, note: 'Every active rule is checked. Order does not matter.' },
  { step: '6', key: 'duplicate', order_matters: false, title: 'Duplicate rules', ordered: false, note: null },
  { step: '8', key: 'after_triggers', title: 'After triggers', ordered: false, note: TRIGGER_NOTE },
  { step: '9', key: 'assignment', order_matters: false, title: 'Assignment rules', ordered: false, note: 'Run when the save asks for them.' },
  { step: '10', key: 'autoresponse', order_matters: false, title: 'Auto-response rules', ordered: false, note: null },
  { step: '11', key: 'workflow', order_matters: false, title: 'Workflow rules', ordered: false, note: 'A workflow field update saves the record again: before and after update triggers run one more time.' },
  { step: '12', key: 'escalation', order_matters: false, title: 'Escalation rules', ordered: false, note: null },
  { step: '13', key: 'processes', title: 'Processes (Process Builder)', ordered: false, note: 'Salesforce gives no order here.' },
  { step: '14', key: 'after_flows', title: 'After-save flows', ordered: true, note: FLOW_ORDER_NOTE },
  { step: '15', key: 'entitlement', order_matters: false, title: 'Entitlement processes', ordered: false, note: null },
  { step: '16', key: 'rollups', title: 'Roll-ups on the parent', ordered: false, order_matters: false, note: 'The parent record is saved, so the parent\'s own automation runs too.' },
  { step: '20', key: 'after_commit', title: 'After the commit', ordered: false, note: 'Queued Apex and asynchronous flow paths start here, in no particular order.' },
];
const NOT_COVERED = [
  'The order for delete and undelete is not in the published list.',
  'Approval processes, platform events and milestones are not placed in the steps.',
  'Automation inside managed packages cannot be read.',
];
const FLOW_EVENTS = { insert: ['Create', 'CreateAndUpdate'], update: ['Update', 'CreateAndUpdate'], delete: ['Delete'] };

/** Sort flows the way Salesforce documents it. Returns [{...flow, order_known}] */
function orderFlows(flows) {
  const num = (f) => { const n = Number(f.facts.trigger_order); return Number.isFinite(n) && n > 0 ? n : null; };
  const low = flows.filter((f) => num(f) !== null && num(f) <= 1000).sort((a, b) => num(a) - num(b) || a.name.localeCompare(b.name));
  const none = flows.filter((f) => num(f) === null).sort((a, b) => a.name.localeCompare(b.name));
  // only flows that run can be out of order with each other
  const running = none.filter((f) => !f.facts.status || f.facts.status === 'Active').length;
  const high = flows.filter((f) => num(f) !== null && num(f) > 1000).sort((a, b) => num(a) - num(b) || a.name.localeCompare(b.name));
  return [...low.map((f) => ({ ...f, order_known: true })), ...none.map((f) => ({ ...f, order_known: running <= 1 || (f.facts.status && f.facts.status !== 'Active') })), ...high.map((f) => ({ ...f, order_known: true }))];
}

/**
 * Flows that share one trigger order value. Salesforce runs those in the order of their API names, so the
 * answer names which one is first instead of leaving the reader to work it out.
 * @returns {{order: number, flows: string[], first: string, rule: string, semantic: string, label: string}[]}
 */
function tiesOf(flows) {
  const by = new Map();
  for (const f of flows) { const n = Number(f.facts.trigger_order); if (Number.isFinite(n) && n > 0 && (!f.facts.status || f.facts.status === 'Active')) by.set(n, [...(by.get(n) || []), f.name]); }
  return [...by].filter(([, names]) => names.length > 1).sort((a, b) => a[0] - b[0]).map(([order, names]) => { const sorted = [...names].sort((a, b) => a.localeCompare(b)); return { order, flows: sorted, first: sorted[0], rule: 'the same trigger order value: by API name', semantic: S.NAME_ORDER, label: firstLabel(sorted[0]) }; });
}

/**
 * @param {object} g  an open graph (see store.js)
 * @param {string} object  API name, any letter case
 * @param {string} event   insert | update | delete
 */
export function runsOnData(g, object, event = 'update') {
  const ev = String(event || 'update').toLowerCase();
  const node = g.get('SELECT ref, name FROM nodes WHERE type = ? AND lower(name) = lower(?)', 'CustomObject', object);
  const obj = node?.name || object;
  const objRef = `CustomObject:${obj}`;
  const parseNode = (r) => ({ ...r, flags: JSON.parse(r.flags), facts: JSON.parse(r.facts) });
  const onObject = g.all(`SELECT n.ref, n.type, n.name, n.flags, n.facts, e.detail FROM edges e JOIN nodes n ON n.ref = e.src WHERE e.dst = ? AND e.kind = 'runs_on'`, objRef).map(parseNode);
  const out = (ref) => g.all('SELECT kind, dst, detail FROM edges WHERE src = ? AND kind IN (\'reads\', \'writes\', \'dml\', \'calls\', \'enqueues\')', ref);

  /** Classes a component reaches through calls (three levels deep at most). */
  const reach = (ref) => {
    const seen = new Set([ref]);
    let frontier = [ref];
    for (let d = 0; d < 3 && frontier.length && seen.size < 60; d++) {
      const next = [];
      for (const r of frontier) for (const e of out(r)) if (e.kind === 'calls' && !seen.has(e.dst) && e.dst.startsWith('ApexClass:')) { seen.add(e.dst); next.push(e.dst); }
      frontier = next;
    }
    return [...seen];
  };
  const describe = (n) => {
    const members = reach(n.ref);
    const reads = new Set();
    const writes = new Set();
    const hops = new Map();
    const queued = new Set();
    for (const m of members) for (const e of out(m)) {
      const via = m === n.ref ? null : parseRef(m).name;
      if ((e.kind === 'reads' || e.kind === 'writes') && e.dst.startsWith(`CustomField:${obj}.`)) (e.kind === 'reads' ? reads : writes).add(e.dst.slice(`CustomField:${obj}.`.length));
      else if (e.kind === 'writes' && e.dst.startsWith('CustomField:')) { const o = parseRef(e.dst).name.split('.')[0]; if (!hops.has(`${o}|write`)) hops.set(`${o}|write`, { object: o, op: 'writes fields', via }); }
      else if (e.kind === 'dml') {
        const o = parseRef(e.dst).name;
        const op = String(e.detail || '').split(' ')[0] || 'saves';
        if (o === obj && n.type === 'ApexTrigger' && /^before/.test((n.facts.events || [])[0] || '') && members.length === 1) continue;
        hops.set(`${o}|${op}`, { object: o, op: o === obj ? `${op} (the same object: its save runs again)` : op, via });
      } else if (e.kind === 'enqueues') queued.add(e.dst);
    }
    return {
      ref: n.ref, type: n.type, name: n.name,
      status: n.facts.status || (n.facts.active !== undefined ? (String(n.facts.active) === 'true' ? 'Active' : 'Inactive') : null),
      order: n.facts.trigger_order ? Number(n.facts.trigger_order) : null,
      order_known: n.order_known,
      entry: n.facts.entry || null, requires_change: n.facts.requires_change || false,
      flags: [...(n.facts.flags || []), ...n.flags.filter((f) => f === 'source_is_not_the_active_version')],
      reads: [...reads].sort().slice(0, 12), writes: [...writes].sort().slice(0, 12), reads_total: reads.size, writes_total: writes.size,
      hops: [...hops.values()], queued: [...queued],
    };
  };

  const flows = onObject.filter((n) => n.type === 'Flow');
  const flowsFor = (when) => orderFlows(flows.filter((f) => f.facts.trigger_type === when && (FLOW_EVENTS[ev] || []).includes(f.facts.record_trigger || 'CreateAndUpdate')));
  const triggers = (when) => onObject.filter((n) => n.type === 'ApexTrigger' && (n.facts.events || []).includes(`${when} ${ev}`));
  const typed = (type) => onObject.filter((n) => n.type === type);
  const groups = {
    before_flows: ev === 'delete' ? orderFlows(flows.filter((f) => f.facts.trigger_type === 'RecordBeforeDelete')) : flowsFor('RecordBeforeSave'),
    before_triggers: triggers('before'),
    validation: ev === 'delete' ? [] : typed('ValidationRule'),
    duplicate: ev === 'delete' ? [] : typed('DuplicateRule'),
    after_triggers: triggers('after'),
    assignment: ev === 'delete' ? [] : typed('AssignmentRules'),
    autoresponse: ev === 'insert' ? typed('AutoResponseRules') : [],
    workflow: ev === 'delete' ? [] : typed('Workflow').filter((w) => Number(w.facts.active_rules) > 0 || w.facts.rules === undefined),
    escalation: ev === 'delete' ? [] : typed('EscalationRules'),
    processes: ev === 'delete' ? [] : flows.filter((f) => f.facts.trigger_type === 'ProcessBuilder' && (ev === 'insert' || f.facts.record_trigger !== 'Create')),
    after_flows: ev === 'delete' ? [] : flowsFor('RecordAfterSave'),
    entitlement: ev === 'delete' ? [] : typed('EntitlementProcess'),
    rollups: (() => {
      // one entry per parent object, however many roll-up fields it has
      const by = new Map();
      for (const n of g.all('SELECT ref, name FROM nodes WHERE type = \'CustomField\' AND facts LIKE ?', `%"rollup_of":"${obj}"%`)) { const p = n.name.split('.')[0]; by.set(p, [...(by.get(p) || []), n.name.split('.')[1]]); }
      return [...by].sort().map(([parent, fields]) => ({ ref: `CustomObject:${parent}`, type: 'CustomObject', name: `${parent} (${fields.length} roll-up field${fields.length === 1 ? '' : 's'})`, flags: [], facts: {}, rollupParent: parent, rollupFields: fields.sort().slice(0, 12) }));
    })(),
  };
  const steps = [];
  const queued = new Map();
  for (const s of STEPS) {
    if (s.key === 'after_commit') continue;
    const items = (groups[s.key] || []).map((n) => {
      const d = n.rollupParent ? { ref: n.ref, type: n.type, name: n.name, status: null, order: null, entry: null, flags: [], reads: [], writes: n.rollupFields || [], reads_total: 0, writes_total: (n.rollupFields || []).length, hops: [{ object: n.rollupParent, op: 'update (roll-up summary)', via: null }], queued: [] } : describe(n);
      for (const q of d.queued) queued.set(q, n.name);
      if ((d.flags || []).includes('async_path')) queued.set(n.ref, n.name);
      return d;
    });
    const ties = s.ordered ? tiesOf(groups[s.key] || []) : [];
    if (items.length) steps.push({ step: s.step, title: s.title, order_matters: s.order_matters !== false, ordered: s.ordered && items.every((i) => i.order_known !== false), note: s.ordered && items.some((i) => i.order_known === false) ? `${s.note} Two or more flows here have no trigger order value; they run by activation date, which is not in the source.` : s.note, ...(ties.length ? { ties } : {}), items });
  }
  if (queued.size) {
    const last = STEPS.at(-1);
    steps.push({ step: last.step, title: last.title, order_matters: true, ordered: false, note: last.note, items: [...queued].map(([ref, from]) => { const n = g.get('SELECT ref, type, name, flags, facts FROM nodes WHERE ref = ?', ref); const d = n ? describe(parseNode(n)) : { ref, ...parseRef(ref), reads: [], writes: [], hops: [], flags: [] }; return { ...d, started_by: from }; }) });
  }
  const notCovered = [...NOT_COVERED];
  if (ev === 'delete') notCovered.unshift('This is a delete: Salesforce does not publish an order for it, so the steps below only group what exists.');
  const other = onObject.filter((n) => ['ApprovalProcess', 'PathAssistant'].includes(n.type)).map((n) => `${n.type} ${n.name}`);
  if (other.length) notCovered.push(`Also on this object, without a place in the steps: ${other.slice(0, 8).join(', ')}.`);
  // an active flow whose body the org did not hand out can run on any object: say so instead of leaving it out silently
  const unknownFlows = g.all(`SELECT name FROM nodes WHERE type = 'Flow' AND flags LIKE '%"active_body_unknown"%' ORDER BY name`).map((r) => r.name);
  if (unknownFlows.length) notCovered.unshift(`${unknownFlows.length} active flow(s) run a version whose body is not known (${unknownFlows.slice(0, 6).join(', ')}). They may run on this object; the steps below cannot place them.`);
  return { object: obj, event: ev, known_object: Boolean(node), steps, not_covered: notCovered, ...(unknownFlows.length ? { unknown_flows: unknownFlows } : {}), source: 'Apex Developer Guide, "Triggers and Order of Execution"' };
}

/** Objects that have automation, with a count per kind, busiest first. */
export function automationByObject(g, { limit = 50 } = {}) {
  const rows = g.all(`SELECT e.dst AS object, n.type AS type, COUNT(*) AS n FROM edges e JOIN nodes n ON n.ref = e.src WHERE e.kind = 'runs_on' GROUP BY e.dst, n.type`);
  const by = new Map();
  for (const r of rows) { const o = parseRef(r.object).name; const x = by.get(o) || { object: o, total: 0, by_type: {} }; x.by_type[r.type] = r.n; x.total += r.n; by.set(o, x); }
  return [...by.values()].sort((a, b) => b.total - a.total || a.object.localeCompare(b.object)).slice(0, limit);
}
