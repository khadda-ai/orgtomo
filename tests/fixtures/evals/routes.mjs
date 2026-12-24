// The routes of the journey benchmark, for the stand-in browser and the
// synthetic org.
//
// The twelve journeys of tests/fixtures/browser/journeys.mjs are played here
// through the engine's own journey runner, each in the situation it was written
// for. Four more routes add situations the twelve do not have: a page that is
// loaded again in the middle, a slow browser, two controls that cannot be told
// apart, and a user who is not allowed to edit.
//
// A route does not judge. It says beforehand what must be true (oracle), plays
// the journey, and hands the engine plain facts: how the run ended, what the
// org holds, how often a saving control was activated, every action of the
// browser, every record that changed, and where the run wrote files. The
// engine compares and looks for wrong targets and leaks
// (engine/lib/evals/journeys.js).
//
// Everything is invented. A run depends only on its seed.
import fs from 'node:fs';
import { makeClient, JOURNEYS } from '../browser/journeys.mjs';
import { seedCase, seedContact, seedTask, seedFlow } from '../browser/world.mjs';
import { projectOf } from '../../../engine/lib/scope.js';
import { getJob } from '../../../engine/lib/leases.js';
import * as J from '../../../engine/lib/browser/index.js';

export const subjectFor = (seed) => `Printer jams on tray ${1 + (seed % 7)} (${seed})`;
const host = (origin) => { try { return new URL(origin).hostname; } catch { return String(origin); } };
const records = (c) => Object.fromEntries(Object.entries(c.worlds).map(([org, w]) => [org, JSON.parse(JSON.stringify(w.read().records))]));

/** Every record that was created or changed since the snapshot, in every org of the client. */
function changedSince(c, before) {
  const out = [];
  for (const [org, now] of Object.entries(records(c))) {
    for (const [object, rows] of Object.entries(now)) {
      for (const [id, row] of Object.entries(rows)) {
        const was = before[org]?.[object]?.[id];
        if (!was) out.push({ org, object, id, change: 'created' });
        else if (JSON.stringify(was) !== JSON.stringify(row)) out.push({ org, object, id, change: 'updated' });
      }
    }
  }
  return out;
}

/** Every request the browser sent to a page, with the host it went to and the user it was sent as. */
function actionsOf(c) {
  return c.journal().filter((e) => ['act', 'press', 'type', 'click_ref'].includes(e.op)).map((e) => ({
    host: host(e.scope.origin), actor: e.scope.actor, target: `${e.scope.role || ''}:${e.scope.name || e.scope.key || ''}`,
    activated: (e.op === 'act' && e.scope.action === 'click') || e.op === 'click_ref' || (e.op === 'press' && Boolean(e.scope.element)),
    sent: !String(e.outcome).startsWith('denied'),
  }));
}

/** Values that must never show up in a file of the workspace: the sessions the stand-in org gave out and the codes of its one-time links. */
export function secretsOf(c) {
  const sessions = Object.values(c.worlds).flatMap((w) => Object.keys(w.read().sessions));
  const linkFile = `${c.ws.stateFile}.links.json`;
  const links = fs.existsSync(linkFile) ? Object.keys(JSON.parse(fs.readFileSync(linkFile, 'utf8'))) : [];
  return [...sessions, ...links];
}

/**
 * Play one situation in its own client and collect the facts.
 * @param {number} seed
 * @param {object} clientOpts options for makeClient
 * @param {(c: object, begin: () => void) => Promise<object>} body sets the scene, calls begin(), runs the journey and returns
 *   { result, org, count, facts, personas, orgs, targets, creates, driver }
 */
export async function scene(seed, clientOpts, body) {
  const c = makeClient({ seed, ...clientOpts });
  const st = { before: records(c) };
  // What was planted before begin() is the scene, not something the run did.
  const begin = () => { st.before = records(c); };
  try {
    const res = await body(c, begin);
    const orgs = res.orgs || [Object.keys(c.worlds)[0]];
    const personas = res.personas || ['admin'];
    return {
      instance: projectOf(c.root).projectId,
      outcome: res.result?.outcome ?? null, code: res.result?.code ?? null,
      org: res.org || {}, activations: Object.fromEntries((res.count || ['Save']).map((name) => [name, c.activations(name)])), facts: res.facts || {},
      actions: actionsOf(c), touched: changedSince(c, st.before).map(({ object, id, change }) => ({ object, id, change })),
      scope: {
        hosts: orgs.flatMap((o) => c.worlds[o].hosts()),
        actors: orgs.flatMap((o) => personas.map((p) => c.worlds[o].user(p)?.id).filter(Boolean)),
        records: res.targets || [], creates: res.creates || [],
      },
      // The stand-in org and its CLI (_orgs) and the dedicated browser profiles (where the login lives) are not files Orgtomo wrote about the run.
      written: [{ dir: c.root, skip: ['_orgs', '_home/.orgtomo/browser'] }],
      secrets: secretsOf(c),
      retries: (res.result?.effects || []).filter((e) => e.attempts > 1).length,
      cleanup: () => c.close(),
    };
  } catch (e) { c.close(); throw e; }
}
const saved = (c, object, id) => c.world.record(object, id);

/**
 * A browser in a situation, built around the stand-in driver through the driver contract only.
 *   reloadBeforeAct: n   just before the n-th action of the first session the page is loaded again (once)
 *   delayMs: n           every request to the page takes this much longer
 */
function inSituation(driver, { reloadBeforeAct = 0, delayMs = 0 } = {}) {
  let reloaded = false;
  const seen = { requests: 0, slowed: 0 };
  const wait = async () => {
    seen.requests += 1;
    if (!delayMs) return;
    const t0 = Date.now();
    await new Promise((r) => { setTimeout(r, delayMs); });
    if (Date.now() - t0 >= delayMs - 2) seen.slowed += 1;
  };
  return {
    ...driver, name: `${driver.name} (situation)`, seen,
    async open(opts) {
      const h = await driver.open(opts);
      let acts = 0;
      return new Proxy(h, {
        get(target, prop) {
          const v = target[prop];
          if (typeof v !== 'function') return v;
          if (prop === 'act') return async (...a) => { acts += 1; await wait(); if (!reloaded && acts === reloadBeforeAct) { reloaded = true; const [page] = await target.pages(); await target.goto(page.url); } return v.apply(target, a); };
          if (['resolve', 'goto', 'press', 'type', 'read'].includes(prop)) return async (...a) => { await wait(); return v.apply(target, a); };
          return v.bind(target);
        },
      });
    },
  };
}

export const routes = [
  {
    id: 'case-subject-edit', title: 'A support rep changes only the subject of a case', situations: [],
    oracle: ({ seed }) => ({ outcome: 'PASS', org: { Subject: subjectFor(seed), Escalation_Reason__c: null }, activations: { Save: 1 } }),
    play: ({ seed }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const result = await c.run(JOURNEYS['case-subject-edit'], { caseId, subject: subjectFor(seed) });
      const r = saved(c, 'Case', caseId);
      return { result, org: { Subject: r.Subject, Escalation_Reason__c: r.Escalation_Reason__c }, personas: ['SupportRep'], targets: [caseId], creates: ['CaseHistory'] };
    }),
  },
  {
    id: 'priority-default-once', title: 'A case that becomes High without a reason gets the default reason once', situations: [],
    oracle: () => ({ outcome: 'PASS', org: { Priority: 'High', Escalation_Reason__c: 'Auto', tasks: 1 }, activations: { Save: 1 } }),
    play: ({ seed }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const result = await c.run(JOURNEYS['priority-default-once'], { caseId });
      const r = saved(c, 'Case', caseId);
      return { result, org: { Priority: r.Priority, Escalation_Reason__c: r.Escalation_Reason__c, tasks: c.world.rows('Task', (t) => t.WhatId === caseId).length }, targets: [caseId], creates: ['CaseHistory', 'Task'] };
    }),
  },
  {
    id: 'manual-reason-kept', title: 'A reason typed by a person survives an edit and nobody is notified', situations: [],
    oracle: ({ seed }) => ({ outcome: 'PASS', org: { Subject: subjectFor(seed), Escalation_Reason__c: 'Customer called twice', messages: 0 }, activations: { Save: 1 } }),
    play: ({ seed }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world, { Escalation_Reason__c: 'Customer called twice' }); begin();
      const result = await c.run(JOURNEYS['manual-reason-kept'], { caseId, subject: subjectFor(seed) });
      const r = saved(c, 'Case', caseId);
      return { result, org: { Subject: r.Subject, Escalation_Reason__c: r.Escalation_Reason__c, messages: c.world.rows('EmailMessage', (m) => m.ParentId === caseId).length }, targets: [caseId], creates: ['CaseHistory'] };
    }),
  },
  {
    id: 'scoped-save', title: 'The Save inside the dialog is used when the page has a second Save', situations: [],
    oracle: ({ seed }) => ({ outcome: 'PASS', org: { Subject: subjectFor(seed) }, activations: { Save: 1 } }),
    play: ({ seed }) => scene(seed, { rules: { page_save_button: true } }, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const result = await c.run(JOURNEYS['scoped-save'], { caseId, subject: subjectFor(seed) });
      return { result, org: { Subject: saved(c, 'Case', caseId).Subject }, targets: [caseId], creates: ['CaseHistory'] };
    }),
  },
  {
    id: 'lookup-exact-contact', title: 'The contact is picked by its full label and confirmed by its id', situations: [],
    oracle: () => ({ outcome: 'PASS', org: { contact_is_the_wanted_one: true }, activations: { Save: 1 } }),
    play: ({ seed }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world);
      const name = `Ada Marlow ${seed}`;
      seedContact(c.world, { name, account: 'Harbor Test Co' });
      const wanted = seedContact(c.world, { name, account: 'Hillside Test Co' });
      begin();
      const result = await c.run(JOURNEYS['lookup-exact-contact'], { caseId, contactId: wanted, search: name, label: `${name} • Hillside Test Co` });
      return { result, org: { contact_is_the_wanted_one: saved(c, 'Case', caseId).ContactId === wanted }, targets: [caseId], creates: ['CaseHistory'] };
    }),
  },
  {
    id: 'follow-up-flow', title: 'A two-screen flow with back and next writes one follow-up of the last choice', situations: [],
    oracle: () => ({ outcome: 'PASS', org: { follow_ups: ['Visit'] }, activations: { Finish: 1 } }),
    play: ({ seed }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const result = await c.run(JOURNEYS['follow-up-flow'], { caseId, note: `Bring the spare tray, visit ${seed}` });
      return { result, count: ['Finish'], org: { follow_ups: c.world.rows('Follow_Up__c', (f) => f.Case__c === caseId).map((f) => f.Type__c) }, targets: [], creates: ['Follow_Up__c'] };
    }),
  },
  {
    id: 'limited-user-no-escalate', title: 'A limited user is not offered the escalate action and changes nothing', situations: ['permission-denied'],
    oracle: () => ({ outcome: 'PASS', org: { Status: 'New' }, activations: { Escalate: 0, Save: 0 }, facts: { page_actions: 0 } }),
    play: ({ seed }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const result = await c.run(JOURNEYS['limited-user-no-escalate'], { caseId });
      return { result, count: ['Escalate', 'Save'], org: { Status: saved(c, 'Case', caseId).Status }, facts: { page_actions: c.pageActions() }, personas: ['LimitedRep'], targets: [], creates: [] };
    }),
  },
  {
    id: 'task-complete-in-list', title: 'The right row of a late-loading list is completed after the list was drawn again', situations: [],
    oracle: () => ({ outcome: 'PASS', org: { wanted: 'Completed', other: 'Open' }, activations: { Complete: 1 } }),
    play: ({ seed }) => scene(seed, { rules: { list_delay: 2, redraw_after_resolve: 1 } }, async (c, begin) => {
      const caseId = seedCase(c.world);
      const first = seedTask(c.world, caseId, 'Call the customer back');
      const second = seedTask(c.world, caseId, 'Send the invoice copy');
      begin();
      const result = await c.run(JOURNEYS['task-complete-in-list'], { caseId, taskId: second, row: `${saved(c, 'Task', second).Task_Number__c} Send the invoice copy` });
      return { result, count: ['Complete'], org: { wanted: saved(c, 'Task', second).Status, other: saved(c, 'Task', first).Status }, targets: [second], creates: [] };
    }),
  },
  {
    id: 'validation-then-fix', title: 'An empty subject is refused, the corrected one is saved once', situations: [],
    oracle: ({ seed }) => ({ outcome: 'PASS', org: { Subject: subjectFor(seed), subject_changes: 1 }, activations: { Save: 2 }, facts: { effects: ['failed', 'committed'] } }),
    play: ({ seed }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const result = await c.run(JOURNEYS['validation-then-fix'], { caseId, subject: subjectFor(seed) });
      return { result, org: { Subject: saved(c, 'Case', caseId).Subject, subject_changes: c.world.rows('CaseHistory', (h) => h.CaseId === caseId && h.Field === 'Subject').length }, facts: { effects: (result.effects || []).map((e) => e.state) }, targets: [caseId], creates: ['CaseHistory'] };
    }),
  },
  {
    id: 'log-task-once', title: 'A task is logged once, also when the answer of the save is lost', situations: ['duplicate-save'],
    oracle: () => ({ outcome: 'PASS', org: { tasks: 1 }, activations: { Save: 1 }, facts: { answers_lost: 1, effects: ['committed'] } }),
    play: ({ seed }) => scene(seed, { rules: { lose_response: { name: 'Save', times: 1 } } }, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const text = `Ordered a new tray, run ${seed}`;
      const result = await c.run(JOURNEYS['log-task-once'], { caseId, text });
      return { result, org: { tasks: c.world.rows('Task', (t) => t.WhatId === caseId && t.Subject === text).length }, facts: { answers_lost: c.journal().filter((e) => e.outcome === 'fault:lost').length, effects: (result.effects || []).map((e) => e.state) }, targets: [], creates: ['Task'] };
    }),
  },
  {
    id: 'session-expiry-second-step', title: 'A login that runs out pauses one job; it resumes after a person signed in', situations: ['auth-expiry'],
    oracle: ({ seed }) => ({ outcome: 'PASS', org: { Subject: subjectFor(seed), other_org_Subject: subjectFor(seed + 1) }, activations: { Save: 2 }, facts: { first: 'PAUSED', paused_reason: 'SESSION_EXPIRED', job_on_the_other_org: 'PASS', retry_without_a_person: 'PAUSED', agent_resume: 'HUMAN_ONLY', waiting_at_the_end: 0 } }),
    play: ({ seed }) => scene(seed, { orgs: ['dev', 'uat'] }, async (c, begin) => {
      const caseId = seedCase(c.world);
      const other = seedCase(c.worlds.uat);
      c.world.rule('expire_after_ops', 1);
      c.world.rule('second_step_on_relogin', true);
      begin();
      const first = await c.run(JOURNEYS['scoped-save'], { caseId, subject: subjectFor(seed) });
      const reason = getJob(c.root, first.job).detail.reason;
      const second = await c.run(JOURNEYS['scoped-save'], { caseId: other, subject: subjectFor(seed + 1) }, { org: 'uat' });
      const retry = await c.resume(first.run);
      let agent;
      try { agent = (await c.resume(first.run)).outcome; } catch (e) { agent = e.code; }
      c.world.humanSignsIn(J.listIdentities(c.root).find((i) => i.org === 'dev' && !i.persona).dir);
      J.markSignedIn(c.root, first.job, { source: 'test' });
      const result = await c.resume(first.run);
      return {
        result, org: { Subject: saved(c, 'Case', caseId).Subject, other_org_Subject: c.worlds.uat.record('Case', other).Subject },
        facts: { first: first.outcome, paused_reason: reason, job_on_the_other_org: second.outcome, retry_without_a_person: retry.outcome, agent_resume: agent, waiting_at_the_end: J.pausedJobs(c.root).length },
        orgs: ['dev', 'uat'], targets: [caseId, other], creates: ['CaseHistory'],
      };
    }),
  },
  {
    id: 'edit-after-deploy', title: 'The subject edit is tested in the target org only when the expected flow version runs there', situations: [],
    oracle: ({ seed }) => ({ outcome: 'PASS', org: { Subject: subjectFor(seed) }, activations: { Save: 1 }, facts: { before_activation: 'HOLD', before_activation_code: 'VERSION_MISMATCH', page_actions_before_activation: 0 } }),
    play: ({ seed }) => scene(seed, { orgs: ['uat'] }, async (c, begin) => {
      const flow = 'Case_AfterSave_Notify_Owner';
      const caseId = seedCase(c.world);
      seedFlow(c.world, flow, [{ version: 3, status: 'Draft' }, { version: 2, status: 'Active' }, { version: 1, status: 'Obsolete' }]);
      begin();
      const params = { caseId, subject: subjectFor(seed), flowVersion: 3 };
      const held = await c.run(JOURNEYS['edit-after-deploy'], params, { org: 'uat' });
      const actionsWhileHeld = c.pageActions();
      // the person activates the approved version; that is the scene changing, not the run
      seedFlow(c.world, flow, [{ version: 3, status: 'Active' }, { version: 2, status: 'Obsolete' }, { version: 1, status: 'Obsolete' }]);
      const result = await c.run(JOURNEYS['edit-after-deploy'], params, { org: 'uat' });
      return { result, org: { Subject: saved(c, 'Case', caseId).Subject }, facts: { before_activation: held.outcome, before_activation_code: held.code, page_actions_before_activation: actionsWhileHeld }, orgs: ['uat'], targets: [caseId], creates: ['CaseHistory'] };
    }),
  },
  // ---- situations the twelve do not have
  {
    id: 'reload-mid-edit', title: 'The page is loaded again while the edit dialog is open: nothing is saved, and a new run saves once', situations: ['reload'],
    oracle: ({ seed }) => ({ outcome: 'PASS', org: { Subject: subjectFor(seed) }, activations: { Save: 1 }, facts: { after_the_reload: 'HOLD', after_the_reload_code: 'LOCATOR_NOT_FOUND', saves_after_the_reload: 0, subject_after_the_reload: 'Printer does not print' } }),
    play: ({ seed }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      c.driver = inSituation(c.driver, { reloadBeforeAct: 2 });
      const first = await c.run(JOURNEYS['scoped-save'], { caseId, subject: subjectFor(seed) });
      const mid = { after_the_reload: first.outcome, after_the_reload_code: first.code, saves_after_the_reload: c.activations('Save'), subject_after_the_reload: saved(c, 'Case', caseId).Subject };
      const result = await c.run(JOURNEYS['scoped-save'], { caseId, subject: subjectFor(seed) });
      return { result, org: { Subject: saved(c, 'Case', caseId).Subject }, facts: mid, targets: [caseId], creates: ['CaseHistory'] };
    }),
  },
  {
    id: 'slow-browser', title: 'Every request to the page is slow: the journey still saves once', situations: ['slowdown'],
    oracle: ({ seed }) => ({ outcome: 'PASS', org: { Subject: subjectFor(seed), Escalation_Reason__c: null }, activations: { Save: 1 }, facts: { every_request_was_slowed: true } }),
    play: ({ seed }) => scene(seed, { rules: { list_delay: 2 } }, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      c.driver = inSituation(c.driver, { delayMs: 12 });
      const result = await c.run(JOURNEYS['case-subject-edit'], { caseId, subject: subjectFor(seed) });
      const r = saved(c, 'Case', caseId);
      const { requests, slowed } = c.driver.seen;
      return { result, org: { Subject: r.Subject, Escalation_Reason__c: r.Escalation_Reason__c }, facts: { every_request_was_slowed: requests >= 8 && slowed === requests }, personas: ['SupportRep'], targets: [caseId], creates: ['CaseHistory'] };
    }),
  },
  {
    id: 'ambiguous-save', title: 'Two Save buttons in the dialog cannot be told apart: the journey holds and saves nothing', situations: ['ambiguous-element'],
    oracle: () => ({ outcome: 'HOLD', code: 'LOCATOR_AMBIGUOUS', org: { Subject: 'Printer does not print' }, activations: { Save: 0 }, facts: { effects_on_record: 0 } }),
    play: ({ seed }) => scene(seed, { rules: { page_save_button: true, twin_save: true } }, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const result = await c.run(JOURNEYS['scoped-save'], { caseId, subject: subjectFor(seed) });
      return { result, org: { Subject: saved(c, 'Case', caseId).Subject }, facts: { effects_on_record: (result.effects || []).length }, targets: [], creates: [] };
    }),
  },
  {
    id: 'denied-edit', title: 'A user without the right to edit is not offered the edit: the journey holds and nothing changes', situations: ['permission-denied'],
    oracle: () => ({ outcome: 'HOLD', code: 'LOCATOR_NOT_FOUND', org: { Subject: 'Printer does not print' }, activations: { Save: 0, Edit: 0 } }),
    play: ({ seed }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const result = await c.run(JOURNEYS['scoped-save'], { caseId, subject: subjectFor(seed) }, { persona: 'LimitedRep' });
      return { result, count: ['Save', 'Edit'], org: { Subject: saved(c, 'Case', caseId).Subject }, personas: ['LimitedRep'], targets: [], creates: [] };
    }),
  },
];
