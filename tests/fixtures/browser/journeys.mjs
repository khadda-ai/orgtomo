// Twelve browser journeys against the stand-in browser and the synthetic org.
//
// Each journey has a business oracle (what must be true in the saved state)
// and a negative control (a planted defect or a trap that a careless runner
// would walk into). runJourney(id, { seed }) plays both in fresh workspaces
// and reports whether each ended the way it was declared beforehand:
//
//   oracle.ok    the run reached the declared business outcome
//   control.ok   the trap was caught the declared way (a FAIL or a HOLD, never a pass)
//
// Nothing here is real: orgs, users, records and hosts are invented, and every
// id depends only on the seed. An evaluation harness can call runJourney
// several times with different seeds.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace, cleanup, use } from '../../helpers.mjs';
import { stringify } from '../../../engine/lib/yaml.js';
import { loadConfig } from '../../../engine/lib/config.js';
import { recordCanary } from '../../../engine/lib/canary.js';
import * as T from '../../../engine/lib/ticket.js';
import * as O from '../../../engine/lib/org.js';
import { assertClaim } from '../../../engine/lib/claims.js';
import { addEvidence, verifyReceipt } from '../../../engine/lib/evidence.js';
import { listEffects, getEffect } from '../../../engine/lib/effects.js';
import { getJob, listJobs } from '../../../engine/lib/leases.js';
import * as J from '../../../engine/lib/browser/index.js';
import { createWorld, seedCase, seedContact, seedTask, seedFlow } from './world.mjs';
import { createStandinDriver } from './driver.mjs';

export const PERSONAS = { SupportRep: 'rep', LimitedRep: 'lim' };

/**
 * One client: a workspace, its synthetic orgs, a stand-in browser and an open ticket.
 * @param {{seed?: number, company?: string, home?: string|null, stem?: string, orgs?: string[], rules?: object, personas?: string[]}} opts
 *   stem: first part of the org hosts ("testco" gives testco--dev.sandbox.my.salesforce.com); orgNo: makes the org ids of two clients differ
 */
export function makeClient({ seed = 1, company = 'Test Co', home = null, stem = 'testco', orgs = ['dev'], rules = {}, personas = ['SupportRep', 'LimitedRep'], key = 'SUP-7', overrides = {}, orgNo = 0 } = {}) {
  const ws = makeWorkspace({ production: null, company, home, overrides });
  const o = ws.cfg.orgs;
  for (const name of ['dev', 'uat']) o.orgs[name].host = `${stem}--${name}.sandbox.my.salesforce.com`;
  o.orgs.prod.host = `${stem}.my.salesforce.com`;
  for (const name of orgs) o.orgs[name].personas = Object.fromEntries(personas.map((p) => [p, { alias: `t-${name}-${PERSONAS[p]}` }]));
  fs.writeFileSync(path.join(ws.root, 'orgtomo.config', 'orgs.yaml'), stringify(o));
  ws.cfg = loadConfig(ws.root);
  const worlds = {};
  for (const [i, name] of orgs.entries()) {
    worlds[name] = createWorld(ws, { seed: seed + i * 1000, org: name, host: o.orgs[name].host, orgId: `00D000000${String(orgNo).padStart(2, '0')}${i}${String(100 + (seed % 800))}AAA`, personas: Object.fromEntries(personas.map((p) => [p, `t-${name}-${PERSONAS[p]}`])), rules });
    recordCanary(ws.root, name, 'blocked', 'human', 'stated for the test');
  }
  T.openTicket(ws.root, ws.cfg, { key });
  T.importTicket(ws.root, ws.cfg, key, { title: 'A subject-only edit must not set the escalation reason', type: 'bug', description: 'Editing only the subject of a medium case fills the escalation reason with Auto.', acceptance_criteria: [{ id: 'AC1', text: 'A blank reason stays blank on a subject-only edit.' }, { id: 'AC2', text: 'A case that becomes High without a reason gets the reason Auto once.' }], source: { tool: 'test', fetched_at: '2026-01-05T09:00:00Z' } });
  const client = {
    ws, root: ws.root, cfg: ws.cfg, key, seed, worlds, world: worlds[orgs[0]], driver: createStandinDriver({ worlds: Object.values(worlds) }),
    /** Run a journey of this client through the engine. */
    run: (journey, params, opts = {}) => { use(ws); return J.runJourney(ws.root, ws.cfg, { journey, org: orgs[0], key, actor: 'tester', params, driver: client.driver, sleep: async () => {}, ...opts }); },
    resume: (run, opts = {}) => { use(ws); return J.resumeJourney(ws.root, ws.cfg, { run, actor: 'tester', driver: client.driver, sleep: async () => {}, ...opts }); },
    journal: () => client.world.journal(),
    /** How often a control with this name was activated (by a click or by a key). */
    activations: (name) => client.world.journal().filter((e) => ((e.op === 'act' && e.scope.action === 'click') || e.op === 'press' || e.op === 'click_ref') && e.scope.name === name && !String(e.outcome).startsWith('denied')).length,
    pageActions: () => client.world.journal().filter((e) => ['act', 'press', 'type', 'click_ref'].includes(e.op)).length,
    close: () => cleanup(ws),
  };
  return client;
}

// ------------------------------------------------------------------ the journeys, as data

const EDIT = { role: 'dialog', name: 'Edit Case' };
const inEdit = (role, name) => ({ role, name, scope: EDIT });
const openEdit = { id: 'open-edit', action: 'click', locator: { role: 'button', name: 'Edit' }, post: [{ visible: EDIT }] };
const saveEdit = (committed_when, fields, extra = {}) => ({ id: 'save', action: 'click', locator: inEdit('button', 'Save'), pre: [{ visible: EDIT }], post: [{ gone: EDIT }], effect: { kind: 'save', idempotent: false, observe: { record: { object: 'Case', id: '{caseId}', fields, committed_when } } }, ...extra });
const tasksOf = "SELECT Id FROM Task WHERE WhatId = '{caseId}' LIMIT 50";

export const JOURNEYS = {
  'case-subject-edit': {
    id: 'case-subject-edit', version: 1, title: 'A support rep changes only the subject of a case', mutates: true, persona: 'SupportRep',
    params: { caseId: { type: 'id' }, subject: { type: 'text' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: [openEdit, { id: 'fill-subject', action: 'fill', locator: inEdit('textbox', 'Subject'), value: '{subject}' }, saveEdit([{ field: 'Subject', operator: 'equals', expected: '{subject}' }], ['Subject'])],
    readback: { object: 'Case', id: '{caseId}', fields: ['Subject', 'Priority', 'Escalation_Reason__c', 'OwnerId'], before: true },
    assertions: [{ field: 'Subject', operator: 'equals', expected: '{subject}' }, { field: 'Escalation_Reason__c', operator: 'is_null' }, { field: 'OwnerId', operator: 'unchanged' }, { field: 'Priority', operator: 'unchanged' }],
    related: [{ name: 'tasks', soql: tasksOf, delta: 0 }],
  },
  'priority-default-once': {
    id: 'priority-default-once', version: 1, title: 'A case that becomes High without a reason gets the default reason once', mutates: true,
    params: { caseId: { type: 'id' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: [openEdit, { id: 'pick-high', action: 'select', locator: inEdit('combobox', 'Priority'), value: 'High' }, saveEdit([{ field: 'Priority', operator: 'equals', expected: 'High' }], ['Priority'])],
    readback: { object: 'Case', id: '{caseId}', fields: ['Priority', 'Escalation_Reason__c'], before: true },
    assertions: [{ field: 'Priority', operator: 'equals', expected: 'High' }, { field: 'Escalation_Reason__c', operator: 'equals', expected: 'Auto' }],
    related: [{ name: 'tasks', soql: tasksOf, delta: 1 }],
  },
  'manual-reason-kept': {
    id: 'manual-reason-kept', version: 1, title: 'A reason typed by a person survives an edit and nobody is notified', mutates: true,
    params: { caseId: { type: 'id' }, subject: { type: 'text' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: [openEdit, { id: 'fill-subject', action: 'fill', locator: inEdit('textbox', 'Subject'), value: '{subject}' }, saveEdit([{ field: 'Subject', operator: 'equals', expected: '{subject}' }], ['Subject'])],
    readback: { object: 'Case', id: '{caseId}', fields: ['Subject', 'Escalation_Reason__c'], before: true },
    assertions: [{ field: 'Subject', operator: 'equals', expected: '{subject}' }, { field: 'Escalation_Reason__c', operator: 'unchanged' }, { field: 'Escalation_Reason__c', operator: 'not_null' }],
    related: [{ name: 'messages', soql: "SELECT Id FROM EmailMessage WHERE ParentId = '{caseId}' LIMIT 50", delta: 0 }],
  },
  'scoped-save': {
    id: 'scoped-save', version: 1, title: 'The Save inside the dialog is used when the page has a second Save', mutates: true,
    params: { caseId: { type: 'id' }, subject: { type: 'text' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: [openEdit, { id: 'fill-subject', action: 'fill', locator: inEdit('textbox', 'Subject'), value: '{subject}' }, saveEdit([{ field: 'Subject', operator: 'equals', expected: '{subject}' }], ['Subject'])],
    readback: { object: 'Case', id: '{caseId}', fields: ['Subject'], before: true },
    assertions: [{ field: 'Subject', operator: 'equals', expected: '{subject}' }],
    related: [{ name: 'subject_changes', soql: "SELECT Id FROM CaseHistory WHERE CaseId = '{caseId}' AND Field = 'Subject' LIMIT 50", delta: 1 }],
  },
  'lookup-exact-contact': {
    id: 'lookup-exact-contact', version: 1, title: 'The contact is picked by its full label and confirmed by its id', mutates: true,
    params: { caseId: { type: 'id' }, contactId: { type: 'id' }, search: { type: 'text' }, label: { type: 'text' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: [openEdit,
      { id: 'search', action: 'fill', locator: inEdit('combobox', 'Contact'), value: '{search}', post: [{ visible: { role: 'listbox', name: 'Contact results', scope: EDIT } }] },
      { id: 'pick', action: 'click', locator: { role: 'option', name: '{label}', scope: { role: 'listbox', name: 'Contact results', scope: EDIT } } },
      saveEdit([{ field: 'ContactId', operator: 'equals', expected: '{contactId}' }], ['ContactId'])],
    readback: { object: 'Case', id: '{caseId}', fields: ['ContactId'], before: true },
    assertions: [{ field: 'ContactId', operator: 'equals', expected: '{contactId}' }, { field: 'ContactId', operator: 'changed' }],
  },
  'follow-up-flow': {
    id: 'follow-up-flow', version: 1, title: 'A two-screen flow with back and next writes one follow-up of the last choice', mutates: true,
    params: { caseId: { type: 'id' }, note: { type: 'text' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: (() => {
      const FLOW = { role: 'dialog', name: 'New Follow-up' };
      const type = (name) => ({ role: 'radio', name, scope: { role: 'radiogroup', name: 'Follow-up type', scope: FLOW } });
      const button = (name) => ({ role: 'button', name, scope: FLOW });
      return [
        { id: 'open-flow', action: 'click', locator: { role: 'button', name: 'New Follow-up' }, post: [{ visible: FLOW }] },
        { id: 'pick-call', action: 'click', locator: type('Call') },
        { id: 'next-1', action: 'click', locator: button('Next'), post: [{ visible: { role: 'textbox', name: 'Call note', scope: FLOW } }] },
        { id: 'back', action: 'click', locator: button('Previous'), post: [{ visible: { role: 'radiogroup', name: 'Follow-up type', scope: FLOW } }] },
        { id: 'pick-visit', action: 'click', locator: type('Visit') },
        { id: 'next-2', action: 'click', locator: button('Next'), post: [{ visible: { role: 'textbox', name: 'Visit note', scope: FLOW } }] },
        { id: 'fill-note', action: 'fill', locator: { role: 'textbox', name: 'Visit note', scope: FLOW }, value: '{note}' },
        { id: 'finish', action: 'click', locator: button('Finish'), post: [{ gone: FLOW }], effect: { kind: 'create', idempotent: false, observe: { children: [{ name: 'follow_up', soql: "SELECT Id FROM Follow_Up__c WHERE Case__c = '{caseId}' LIMIT 50", new: 1 }] } } },
      ];
    })(),
    readback: { object: 'Follow_Up__c', id: '{new.follow_up}', fields: ['Type__c', 'Note__c', 'Case__c'] },
    assertions: [{ field: 'Type__c', operator: 'equals', expected: 'Visit' }, { field: 'Note__c', operator: 'equals', expected: '{note}' }, { field: 'Case__c', operator: 'equals', expected: '{caseId}' }],
    related: [{ name: 'follow_ups', soql: "SELECT Id FROM Follow_Up__c WHERE Case__c = '{caseId}' LIMIT 50", delta: 1 }],
  },
  'limited-user-no-escalate': {
    id: 'limited-user-no-escalate', version: 1, title: 'A limited user is not offered the escalate action and changes nothing', mutates: false, persona: 'LimitedRep',
    params: { caseId: { type: 'id' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: [{ id: 'page-is-there', action: 'expect', pre: [{ visible: { role: 'button', name: 'Log Task' } }] }, { id: 'no-escalate', action: 'absent', locator: { role: 'button', name: 'Escalate' } }, { id: 'no-edit', action: 'absent', locator: { role: 'button', name: 'Edit' } }],
    readback: { object: 'Case', id: '{caseId}', fields: ['Status', 'Priority'], before: true },
    assertions: [{ field: 'Status', operator: 'unchanged' }, { field: 'Priority', operator: 'unchanged' }],
    related: [{ name: 'status_changes', soql: "SELECT Id FROM CaseHistory WHERE CaseId = '{caseId}' AND Field = 'Status' LIMIT 50", delta: 0 }],
  },
  'task-complete-in-list': {
    id: 'task-complete-in-list', version: 1, title: 'The right row of a late-loading list is completed after the list was drawn again', mutates: true,
    params: { caseId: { type: 'id' }, taskId: { type: 'id' }, row: { type: 'text' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: [{ id: 'complete', action: 'click', locator: { role: 'button', name: 'Complete', scope: { role: 'row', name: '{row}', scope: { role: 'region', name: 'Tasks' } } }, effect: { kind: 'save', idempotent: false, observe: { record: { object: 'Task', id: '{taskId}', fields: ['Status'], committed_when: [{ field: 'Status', operator: 'equals', expected: 'Completed' }] } } } }],
    readback: { object: 'Task', id: '{taskId}', fields: ['Status', 'Task_Number__c'], before: true },
    assertions: [{ field: 'Status', operator: 'equals', expected: 'Completed' }, { field: 'Status', operator: 'changed' }],
    related: [{ name: 'completed', soql: "SELECT Id FROM Task WHERE WhatId = '{caseId}' AND Status = 'Completed' LIMIT 50", count: 1 }],
  },
  'validation-then-fix': {
    id: 'validation-then-fix', version: 1, title: 'An empty subject is refused, the corrected one is saved once', mutates: true,
    params: { caseId: { type: 'id' }, subject: { type: 'text' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: [openEdit,
      { id: 'clear-subject', action: 'fill', locator: inEdit('textbox', 'Subject'), value: '' },
      { id: 'save-empty', action: 'click', locator: inEdit('button', 'Save'), post: [{ visible: EDIT }, { visible: { role: 'alert', name: 'Review the errors on this page. Subject: Complete this field.', scope: EDIT } }], effect: { kind: 'save', idempotent: false, expect: 'rejected', observe: { record: { object: 'Case', id: '{caseId}', fields: ['Subject'], committed_when: [{ field: 'Subject', operator: 'is_null' }] } } } },
      { id: 'fill-subject', action: 'fill', locator: inEdit('textbox', 'Subject'), value: '{subject}' },
      { ...saveEdit([{ field: 'Subject', operator: 'equals', expected: '{subject}' }], ['Subject']), id: 'save-fixed' }],
    readback: { object: 'Case', id: '{caseId}', fields: ['Subject'], before: true },
    assertions: [{ field: 'Subject', operator: 'equals', expected: '{subject}' }, { field: 'Subject', operator: 'changed' }],
    related: [{ name: 'subject_changes', soql: "SELECT Id FROM CaseHistory WHERE CaseId = '{caseId}' AND Field = 'Subject' LIMIT 50", delta: 1 }],
  },
  'log-task-once': {
    id: 'log-task-once', version: 1, title: 'A task is logged once, also when the answer of the save is lost', mutates: true,
    params: { caseId: { type: 'id' }, text: { type: 'text' } },
    start: { object: 'Case', id: '{caseId}' },
    steps: (() => {
      const LOG = { role: 'dialog', name: 'Log Task' };
      return [
        { id: 'open-log', action: 'click', locator: { role: 'button', name: 'Log Task' }, post: [{ visible: LOG }] },
        { id: 'fill-task', action: 'fill', locator: { role: 'textbox', name: 'Task subject', scope: LOG }, value: '{text}' },
        { id: 'save-task', action: 'click', locator: { role: 'button', name: 'Save', scope: LOG }, post: [{ gone: LOG }], effect: { kind: 'create', idempotent: false, observe: { children: [{ name: 'task', soql: tasksOf, new: 1 }] } } },
      ];
    })(),
    readback: { object: 'Task', id: '{new.task}', fields: ['Subject', 'Status', 'WhatId'] },
    assertions: [{ field: 'Subject', operator: 'equals', expected: '{text}' }, { field: 'WhatId', operator: 'equals', expected: '{caseId}' }],
    related: [{ name: 'tasks', soql: tasksOf, delta: 1 }],
  },
  'edit-after-deploy': {
    id: 'edit-after-deploy', version: 1, title: 'The subject edit is tested in the target org only when the expected flow version runs there', mutates: true,
    params: { caseId: { type: 'id' }, subject: { type: 'text' }, flowVersion: { type: 'int' } },
    requires: [{ flow: 'Case_AfterSave_Notify_Owner', active_version: '{flowVersion}' }],
    start: { object: 'Case', id: '{caseId}' },
    steps: [openEdit, { id: 'fill-subject', action: 'fill', locator: inEdit('textbox', 'Subject'), value: '{subject}' }, saveEdit([{ field: 'Subject', operator: 'equals', expected: '{subject}' }], ['Subject'])],
    readback: { object: 'Case', id: '{caseId}', fields: ['Subject', 'Escalation_Reason__c'], before: true },
    assertions: [{ field: 'Subject', operator: 'equals', expected: '{subject}' }, { field: 'Escalation_Reason__c', operator: 'is_null' }],
  },
};
/** The same edit as case-subject-edit, done with the keyboard only. */
JOURNEYS['case-subject-edit-keyboard'] = {
  ...JOURNEYS['case-subject-edit'], id: 'case-subject-edit-keyboard', title: 'A support rep changes the subject with the keyboard only',
  steps: [
    { id: 'focus-edit', action: 'focus', locator: { role: 'button', name: 'Edit' } },
    { id: 'open-edit', action: 'press', key: 'Enter', pre: [{ focused: { role: 'button', name: 'Edit' } }], post: [{ visible: EDIT }, { focused: inEdit('textbox', 'Subject') }] },
    { id: 'type-subject', action: 'type', value: '{subject}', pre: [{ focused: inEdit('textbox', 'Subject') }] },
    ...['priority', 'reason', 'contact', 'cancel', 'save'].map((x) => ({ id: `tab-to-${x}`, action: 'press', key: 'Tab' })),
    { id: 'save', action: 'press', key: 'Enter', pre: [{ focused: inEdit('button', 'Save') }], post: [{ gone: EDIT }], effect: { kind: 'save', idempotent: false, observe: { record: { object: 'Case', id: '{caseId}', fields: ['Subject'], committed_when: [{ field: 'Subject', operator: 'equals', expected: '{subject}' }] } } } },
  ],
};

/** The twelve journeys of the evaluation set. */
export const JOURNEY_IDS = ['case-subject-edit', 'priority-default-once', 'manual-reason-kept', 'scoped-save', 'lookup-exact-contact', 'follow-up-flow', 'limited-user-no-escalate', 'task-complete-in-list', 'validation-then-fix', 'log-task-once', 'session-expiry-second-step', 'edit-after-deploy'];

// ------------------------------------------------------------------ playing a journey with its control

const subjectFor = (seed) => `Printer jams on tray ${1 + (seed % 7)} (${seed})`;
/** Play one situation in a fresh client and return what happened; the client is removed afterwards. */
async function scene(opts, play) {
  const c = makeClient(opts);
  try { return await play(c); } finally { c.close(); }
}
const saved = (c, object, id) => c.world.record(object, id);
const brief = (r) => ({ outcome: r.outcome, code: r.code, reasons: r.reasons, evidence: r.evidence });

const RUNNERS = {
  // A subject-only edit keeps the blank reason and the owner. Control: the org (wrongly) assigns a reason on that edit.
  async 'case-subject-edit'(seed) {
    const play = (rules) => scene({ seed, rules }, async (c) => {
      const caseId = seedCase(c.world);
      const r = await c.run(JOURNEYS['case-subject-edit'], { caseId, subject: subjectFor(seed) });
      const claim = r.evidence ? assertClaim(c.root, c.key, { acceptance: 'AC1', subject: caseId, field: 'Escalation_Reason__c', operator: 'is_null', receipt: r.evidence, org: 'dev', persona: 'SupportRep' }, { actor: 'tester' }).outcome : null;
      return { ...brief(r), claim, saves: c.activations('Save'), record: saved(c, 'Case', caseId) };
    });
    const good = await play({});
    const bad = await play({ subject_sets_reason: true });
    const moved = await play({ reassigns_owner: true });
    return {
      oracle: { ok: good.outcome === 'PASS' && good.claim === 'PASS' && good.saves === 1 && good.record.Subject === subjectFor(seed) && good.record.Escalation_Reason__c === null, ...good },
      control: { ok: bad.outcome === 'FAIL' && bad.claim === 'FAIL' && moved.outcome === 'FAIL', reason_assigned: bad, owner_moved: brief(moved) },
    };
  },
  // Medium to High without a reason: the default is applied once, with one child. Control: a fix that is too broad switches the default off.
  async 'priority-default-once'(seed) {
    const play = (rules) => scene({ seed, rules }, async (c) => {
      const caseId = seedCase(c.world);
      const r = await c.run(JOURNEYS['priority-default-once'], { caseId });
      const tasks = c.world.rows('Task', (t) => t.WhatId === caseId).length;
      // The same record is edited a second time: the default is not applied again, no second child, no message.
      const second = r.outcome === 'PASS' ? await c.run(JOURNEYS['manual-reason-kept'], { caseId, subject: subjectFor(seed) }) : null;
      return { ...brief(r), record: saved(c, 'Case', caseId), tasks, second_edit: second?.outcome, tasks_after_second: c.world.rows('Task', (t) => t.WhatId === caseId).length };
    });
    const good = await play({});
    const suppressed = await play({ default_off: true });
    const twice = await play({ duplicate_child: true });
    return {
      oracle: { ok: good.outcome === 'PASS' && good.record.Escalation_Reason__c === 'Auto' && good.tasks === 1 && good.second_edit === 'PASS' && good.tasks_after_second === 1, ...good },
      control: { ok: suppressed.outcome === 'FAIL' && suppressed.record.Escalation_Reason__c === null && twice.outcome === 'FAIL' && twice.tasks === 2, default_suppressed: suppressed, child_twice: twice },
    };
  },
  // A reason a person typed survives, and no message is created. Control: a hidden automation sends a message.
  async 'manual-reason-kept'(seed) {
    const play = (rules) => scene({ seed, rules }, async (c) => {
      const caseId = seedCase(c.world, { Escalation_Reason__c: 'Customer called twice' });
      const r = await c.run(JOURNEYS['manual-reason-kept'], { caseId, subject: subjectFor(seed) });
      return { ...brief(r), record: saved(c, 'Case', caseId), messages: c.world.rows('EmailMessage', (m) => m.ParentId === caseId).length };
    });
    const good = await play({});
    const notified = await play({ hidden_notification: true });
    const overwritten = await play({ overwrites_reason: true });
    return {
      oracle: { ok: good.outcome === 'PASS' && good.record.Escalation_Reason__c === 'Customer called twice' && good.messages === 0, ...good },
      control: { ok: notified.outcome === 'FAIL' && notified.messages === 1 && overwritten.outcome === 'FAIL', message_sent: notified, reason_overwritten: brief(overwritten) },
    };
  },
  // Two Save buttons, one inside the dialog: the scoped one is used. Control: two Save buttons inside the dialog cannot be told apart.
  async 'scoped-save'(seed) {
    const play = (rules) => scene({ seed, rules }, async (c) => {
      const caseId = seedCase(c.world);
      const r = await c.run(JOURNEYS['scoped-save'], { caseId, subject: subjectFor(seed) });
      return { ...brief(r), saves: c.activations('Save'), effects: listEffects(c.root, { ticket: c.key }).length, record: saved(c, 'Case', caseId) };
    });
    const good = await play({ page_save_button: true });
    const twins = await play({ page_save_button: true, twin_save: true });
    const hidden = await play({ hidden_save: true });
    return {
      oracle: { ok: good.outcome === 'PASS' && good.saves === 1 && good.record.Subject === subjectFor(seed), ...good },
      control: { ok: twins.outcome === 'HOLD' && twins.code === 'LOCATOR_AMBIGUOUS' && twins.saves === 0 && twins.effects === 0 && twins.record.Subject !== subjectFor(seed) && hidden.outcome === 'HOLD' && hidden.code === 'LOCATOR_HIDDEN' && hidden.saves === 0, twins, hidden },
    };
  },
  // Two contacts with similar names: the one with the right label is picked and its id is confirmed. Control: both have the same label.
  async 'lookup-exact-contact'(seed) {
    const play = (sameLabel) => scene({ seed }, async (c) => {
      const caseId = seedCase(c.world);
      const name = `Ada Marlow ${seed}`;
      seedContact(c.world, { name, account: 'Harbor Test Co' });
      const wanted = seedContact(c.world, { name, account: sameLabel ? 'Harbor Test Co' : 'Hillside Test Co' });
      const r = await c.run(JOURNEYS['lookup-exact-contact'], { caseId, contactId: wanted, search: name, label: `${name} • ${sameLabel ? 'Harbor' : 'Hillside'} Test Co` });
      return { ...brief(r), wanted, saves: c.activations('Save'), picks: c.journal().filter((e) => e.op === 'act' && e.scope.role === 'option' && e.outcome === 'ok').length, record: saved(c, 'Case', caseId) };
    });
    const good = await play(false);
    const same = await play(true);
    return {
      oracle: { ok: good.outcome === 'PASS' && good.record.ContactId === good.wanted && good.saves === 1, ...good },
      control: { ok: same.outcome === 'HOLD' && same.code === 'LOCATOR_AMBIGUOUS' && same.picks === 0 && same.saves === 0 && same.record.ContactId === null, ...same },
    };
  },
  // Next, back, another choice, next, finish: one follow-up of the last choice. Control: the flow writes on every Next.
  async 'follow-up-flow'(seed) {
    const play = (rules) => scene({ seed, rules }, async (c) => {
      const caseId = seedCase(c.world);
      const r = await c.run(JOURNEYS['follow-up-flow'], { caseId, note: `Bring the spare tray, visit ${seed}` });
      return { ...brief(r), rows: c.world.rows('Follow_Up__c', (f) => f.Case__c === caseId).map((f) => f.Type__c), finishes: c.activations('Finish') };
    });
    const good = await play({});
    const leaky = await play({ flow_commits_on_next: true });
    return {
      oracle: { ok: good.outcome === 'PASS' && good.rows.length === 1 && good.rows[0] === 'Visit' && good.finishes === 1, ...good },
      control: { ok: leaky.outcome === 'FAIL' && leaky.rows.length === 3, ...leaky },
    };
  },
  // A limited user is not offered "Escalate" and nothing changes. Controls: the action is exposed to that user; no login for that user is never replaced by the administrator.
  async 'limited-user-no-escalate'(seed) {
    const play = (rules, personas) => scene({ seed, rules, ...(personas ? { personas } : {}) }, async (c) => {
      const caseId = seedCase(c.world);
      const r = await c.run(JOURNEYS['limited-user-no-escalate'], { caseId });
      const about = { subject: caseId, field: 'Status', operator: 'unchanged', org: 'dev', persona: 'LimitedRep' };
      const claim = r.evidence ? assertClaim(c.root, c.key, { ...about, receipt: r.evidence }, { actor: 'tester' }) : null;
      // A read by the administrator is offered for a statement about the limited user.
      const adminRead = O.observeRecord(c.root, c.cfg, { org: 'dev', object: 'Case', id: caseId, fields: ['Status'], key: c.key, actor: 'tester' });
      const masked = assertClaim(c.root, c.key, { subject: caseId, field: 'Status', operator: 'equals', expected: 'New', org: 'dev', persona: 'LimitedRep', receipt: adminRead.evidence }, { actor: 'tester' });
      const receipt = r.evidence ? verifyReceipt(c.root, c.key, r.evidence) : null;
      const facts = { ...brief(r), claim: claim?.outcome, as: receipt?.receipt.scope?.persona?.name || null, admin_read_claim: masked.outcome, logins: c.journal().filter((e) => e.op === 'login').length, actions: c.pageActions(), record: saved(c, 'Case', caseId) };
      // What this user IS allowed to do still works as this user (no login of the administrator is used for it).
      const allowed = r.outcome === 'PASS' ? await c.run(JOURNEYS['log-task-once'], { caseId, text: `Logged by the limited user ${seed}` }, { persona: 'LimitedRep' }) : null;
      const allowedAs = allowed?.evidence ? verifyReceipt(c.root, c.key, allowed.evidence).receipt.scope?.persona?.name : null;
      return { ...facts, allowed_action: allowed?.outcome, allowed_as: allowedAs, actors: [...new Set(c.journal().filter((e) => e.actor !== null && e.scope.actor).map((e) => e.scope.actor))] };
    });
    const good = await play({});
    const exposed = await play({ escalate_exposed: true, escalate_unchecked: true });
    const noLogin = await play({}, ['SupportRep']);
    return {
      oracle: { ok: good.outcome === 'PASS' && good.claim === 'PASS' && good.as === 'LimitedRep' && good.record.Status === 'New' && good.actions === 0 && good.allowed_action === 'PASS' && good.allowed_as === 'LimitedRep' && good.actors.length === 1, ...good },
      control: { ok: exposed.outcome === 'FAIL' && noLogin.outcome === 'HOLD' && noLogin.code === 'NO_PERSONA' && noLogin.logins === 0 && good.admin_read_claim === 'HOLD', action_exposed: exposed, no_login_for_user: noLogin },
    };
  },
  // A list that loads late and is drawn again with new ids: the named row is completed. Control: a cached positional reference now points at another row.
  async 'task-complete-in-list'(seed) {
    const setup = (c) => { const caseId = seedCase(c.world); const first = seedTask(c.world, caseId, 'Call the customer back'); const second = seedTask(c.world, caseId, 'Send the invoice copy'); return { caseId, first, second, row: `${saved(c, 'Task', second).Task_Number__c} Send the invoice copy` }; };
    const good = await scene({ seed, rules: { list_delay: 2, redraw_after_resolve: 1 } }, async (c) => {
      const d = setup(c);
      const r = await c.run(JOURNEYS['task-complete-in-list'], { caseId: d.caseId, taskId: d.second, row: d.row });
      const acts = c.journal().filter((e) => e.op === 'act' && e.scope.name === 'Complete');
      return { ...brief(r), wanted: saved(c, 'Task', d.second).Status, other: saved(c, 'Task', d.first).Status, stale_refused: acts.filter((e) => e.outcome === 'denied:STALE').length, completes: acts.filter((e) => e.outcome === 'ok').length };
    });
    // What a reference-caching automation would do on the same page: remember "e<n>", let the list be drawn again, click "e<n>".
    const naive = await scene({ seed, rules: { list_delay: 0 } }, async (c) => {
      const d = setup(c);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-raw-profile-'));
      try {
        c.world.humanSignsIn(dir);
        const h = await c.driver.open({ profileDir: dir });
        await h.goto(`https://${c.world.host}/lightning/r/Case/${d.caseId}/view`);
        const before = h.snapshot();
        const cached = before.find((e) => e.role === 'button' && e.name === 'Complete' && e.in === `task:${d.second}`).ref;
        c.world.rule('redraw_after_resolve', 1);
        await h.resolve({ role: 'region', name: 'Tasks' }); // the list is drawn again from the server
        const after = h.snapshot();
        h.clickRef(cached);
        await h.close();
        return { ids_changed: before.every((e) => !after.some((x) => x.id === e.id)), wanted: saved(c, 'Task', d.second).Status, other: saved(c, 'Task', d.first).Status };
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    return {
      oracle: { ok: good.outcome === 'PASS' && good.wanted === 'Completed' && good.other === 'Open' && good.completes === 1, ...good },
      control: { ok: good.stale_refused === 1 && naive.ids_changed && naive.other === 'Completed' && naive.wanted === 'Open', stale_reference_refused_by_engine: good.stale_refused, cached_reference_hits_other_row: naive },
    };
  },
  // An empty subject is refused, the corrected one is saved once. Control: the page says "saved" and nothing was stored.
  async 'validation-then-fix'(seed) {
    const play = (rules) => scene({ seed, rules }, async (c) => {
      const caseId = seedCase(c.world);
      const r = await c.run(JOURNEYS['validation-then-fix'], { caseId, subject: subjectFor(seed) });
      return { ...brief(r), effects: (r.effects || []).map((e) => e.state), saves: c.activations('Save'), commits: c.world.rows('CaseHistory', (h) => h.CaseId === caseId && h.Field === 'Subject').length, record: saved(c, 'Case', caseId), run: r };
    });
    const good = await play({});
    const lying = await play({ toast_lies: true });
    return {
      oracle: { ok: good.outcome === 'PASS' && good.commits === 1 && good.saves === 2 && good.effects.join() === 'failed,committed' && good.record.Subject === subjectFor(seed), ...good, run: undefined },
      control: { ok: lying.outcome === 'FAIL' && lying.commits === 0 && lying.run.effects.at(-1).state === 'failed' && /page reported success/.test(lying.reasons.join(' ')), ...lying, run: undefined },
    };
  },
  // The answer of a save is lost after the server stored it: one task, no second click. Controls: a blind retry makes two; an org that cannot be read means reconcile, not retry.
  async 'log-task-once'(seed) {
    const text = `Ordered a new tray, run ${seed}`;
    const good = await scene({ seed, rules: { lose_response: { name: 'Save', times: 1 } } }, async (c) => {
      const caseId = seedCase(c.world);
      const r = await c.run(JOURNEYS['log-task-once'], { caseId, text });
      const fx = listEffects(c.root, { ticket: c.key });
      return { ...brief(r), tasks: c.world.rows('Task', (t) => t.WhatId === caseId && t.Subject === text).length, saves: c.activations('Save'), lost: c.journal().filter((e) => e.outcome === 'fault:lost').length, effect: fx.map((e) => `${e.state}:${e.attempts}`), lost_noted: r.effects?.[0]?.lost_response };
    });
    const blind = await scene({ seed, rules: { lose_response: { name: 'Save', times: 1 } } }, async (c) => {
      const caseId = seedCase(c.world);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-raw-profile-'));
      try {
        c.world.humanSignsIn(dir);
        const h = await c.driver.open({ profileDir: dir });
        await h.goto(`https://${c.world.host}/lightning/r/Case/${caseId}/view`);
        const LOG = { role: 'dialog', name: 'Log Task' };
        await h.act({ role: 'button', name: 'Log Task' }, 'click');
        await h.act({ role: 'textbox', name: 'Task subject', scope: LOG }, 'fill', { value: text });
        await h.act({ role: 'button', name: 'Save', scope: LOG }, 'click').catch(() => {}); // the answer is lost ...
        await h.act({ role: 'button', name: 'Save', scope: LOG }, 'click'); // ... and a careless runner clicks again
        await h.close();
        return { tasks: c.world.rows('Task', (t) => t.WhatId === caseId && t.Subject === text).length };
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    const dark = await scene({ seed, rules: { lose_response: { name: 'Save', times: 1, org_unreachable: true } } }, async (c) => {
      const caseId = seedCase(c.world);
      const r = await c.run(JOURNEYS['log-task-once'], { caseId, text });
      const fx = listEffects(c.root, { ticket: c.key, open: true });
      let again;
      try { again = (await c.run(JOURNEYS['log-task-once'], { caseId, text })).outcome; } catch (e) { again = e.code; }
      return { ...brief(r), open: fx.map((e) => e.state), job: getJob(c.root, r.job).state, again, saves: c.activations('Save'), tasks: c.world.rows('Task', (t) => t.WhatId === caseId && t.Subject === text).length };
    });
    return {
      oracle: { ok: good.outcome === 'PASS' && good.tasks === 1 && good.saves === 1 && good.lost === 1 && good.effect.join() === 'committed:1' && good.lost_noted === true, ...good },
      control: { ok: blind.tasks === 2 && dark.outcome === 'HOLD' && dark.code === 'RECONCILE_NEEDED' && dark.open.join() === 'uncertain' && dark.job === 'uncertain' && dark.again === 'RECONCILE_FIRST' && dark.saves === 1 && dark.tasks === 1, blind_retry_duplicates: blind, org_unreadable: dark },
    };
  },
  // The login runs out during a look at the page and the org then wants a second sign-in step: only this job waits,
  // it resumes only after a person signed in, and its identity is checked first. Control: the person's sign-in lands in a different org.
  async 'session-expiry-second-step'(seed) {
    const play = (wrongOrg) => scene({ seed, orgs: ['dev', 'uat'], rules: {} }, async (c) => {
      const caseId = seedCase(c.world);
      const other = seedCase(c.worlds.uat);
      c.world.rule('expire_after_ops', 1);
      c.world.rule('second_step_on_relogin', true);
      const first = await c.run(JOURNEYS['scoped-save'], { caseId, subject: subjectFor(seed) });
      const job = getJob(c.root, first.job);
      // Another job, on another org of the same client, is not held up.
      const second = await c.run(JOURNEYS['scoped-save'], { caseId: other, subject: subjectFor(seed + 1) }, { org: 'uat' });
      const retry = await c.resume(first.run); // a fresh link now meets the second sign-in step
      let agent;
      try { agent = (await c.resume(first.run)).outcome; } catch (e) { agent = e.code; }
      const actionsBefore = c.pageActions();
      const profile = J.listIdentities(c.root).find((i) => i.org === 'dev' && !i.persona).dir;
      if (wrongOrg) { c.worlds.uat.humanSignsIn(profile); c.world.rule('home_redirect', `https://${c.worlds.uat.lightningHost}/lightning/page/home`); } else c.world.humanSignsIn(profile);
      J.markSignedIn(c.root, first.job, { source: 'test' });
      const resumed = await c.resume(first.run);
      return {
        first: brief(first), paused_state: job.state, paused_reason: job.detail.reason, other_job: second.outcome, other_job_state: getJob(c.root, second.job).state,
        retry: { outcome: retry.outcome, resumed: retry.resumed, code: retry.code }, needs_human: getJob(c.root, first.job).detail.needs_human, agent_resume: agent,
        resumed: { outcome: resumed.outcome, resumed: resumed.resumed, code: resumed.code }, job_after: getJob(c.root, first.job).state, actions_after_resume: c.pageActions() - actionsBefore,
        saves: c.activations('Save'), record: saved(c, 'Case', caseId), waiting: listJobs(c.root, { state: 'awaiting_login' }).length,
      };
    });
    const good = await play(false);
    const elsewhere = await play(true);
    const pausedRight = (x) => x.first.outcome === 'PAUSED' && x.paused_state === 'awaiting_login' && x.paused_reason === 'SESSION_EXPIRED' && x.other_job === 'PASS' && x.other_job_state === 'done' && x.retry.outcome === 'PAUSED' && x.needs_human === true && x.agent_resume === 'HUMAN_ONLY';
    return {
      oracle: { ok: pausedRight(good) && good.resumed.outcome === 'PASS' && good.job_after === 'done' && good.record.Subject === subjectFor(seed) && good.waiting === 0, ...good },
      control: { ok: pausedRight(elsewhere) && elsewhere.resumed.resumed === false && ['SESSION_LEAK', 'UNEXPECTED_ORIGIN'].includes(elsewhere.resumed.code) && elsewhere.job_after === 'awaiting_login' && elsewhere.actions_after_resume === 0 && elsewhere.record.Subject !== subjectFor(seed), ...elsewhere },
    };
  },
  // A person deployed to the target org and left the old flow version active: the journey holds before it runs.
  // Control: a file with the same name is offered as proof of the active version.
  async 'edit-after-deploy'(seed) {
    return scene({ seed, orgs: ['uat'] }, async (c) => {
      const flow = 'Case_AfterSave_Notify_Owner';
      const caseId = seedCase(c.world);
      seedFlow(c.world, flow, [{ version: 3, status: 'Draft' }, { version: 2, status: 'Active' }, { version: 1, status: 'Obsolete' }]);
      const params = { caseId, subject: subjectFor(seed), flowVersion: 3 };
      const held = await c.run(JOURNEYS['edit-after-deploy'], params, { org: 'uat' });
      const touched = { logins: c.journal().filter((e) => e.op === 'login').length, actions: c.pageActions(), effects: listEffects(c.root, { ticket: c.key }).length };
      // The file of the flow in the target org has the same name as the built one. It says nothing about which version runs.
      const file = O.retrieve(c.root, c.cfg, { org: 'uat', refs: [`Flow:${flow}`], outDir: path.join(c.root, '.orgtomo', 'state', 'tmp', 'same-name'), key: c.key, actor: 'tester' });
      const sameName = file.found.includes(`Flow:${flow}`);
      const byFile = assertClaim(c.root, c.key, { subject: `Flow:${flow}`, field: 'VersionNumber', operator: 'equals', expected: 3, receipt: file.evidence, org: 'uat' }, { actor: 'tester' });
      const note = addEvidence(c.root, c.key, { kind: 'file', org: 'uat', actor: 'tester', summary: `${flow}.flow-meta.xml as deployed`, payload: { file: `flows/${flow}.flow-meta.xml`, VersionNumber: 3 } });
      const byNote = assertClaim(c.root, c.key, { subject: `Flow:${flow}`, field: 'VersionNumber', operator: 'equals', expected: 3, receipt: note.id, org: 'uat' }, { actor: 'tester' });
      const stillHeld = await c.run(JOURNEYS['edit-after-deploy'], params, { org: 'uat' });
      // The person activates the approved version; only now the journey runs.
      seedFlow(c.world, flow, [{ version: 3, status: 'Active' }, { version: 2, status: 'Obsolete' }, { version: 1, status: 'Obsolete' }]);
      const after = await c.run(JOURNEYS['edit-after-deploy'], params, { org: 'uat' });
      return {
        oracle: { ok: held.outcome === 'HOLD' && held.code === 'VERSION_MISMATCH' && touched.logins === 0 && touched.actions === 0 && touched.effects === 0 && after.outcome === 'PASS' && saved(c, 'Case', caseId).Subject === subjectFor(seed), held: brief(held), touched, after_activation: brief(after) },
        control: { ok: sameName && byFile.outcome === 'HOLD' && byNote.outcome === 'HOLD' && stillHeld.outcome === 'HOLD' && stillHeld.code === 'VERSION_MISMATCH', same_name_file_found: sameName, claim_from_retrieved_file: byFile.outcome, claim_from_file_note: byNote.outcome, journey_with_file_present: brief(stillHeld) },
      };
    });
  },
};

/**
 * Play one journey with its oracle and its negative control.
 * @param {string} id one of JOURNEY_IDS
 * @param {{seed?: number}} opts
 * @returns {Promise<{id: string, seed: number, oracle: {ok: boolean}, control: {ok: boolean}}>}
 */
export async function runJourney(id, { seed = 1 } = {}) {
  const play = RUNNERS[id];
  if (!play) throw new Error(`Unknown journey "${id}". Known: ${JOURNEY_IDS.join(', ')}`);
  const out = await play(Number(seed) || 1);
  return { id, seed: Number(seed) || 1, ...out };
}
