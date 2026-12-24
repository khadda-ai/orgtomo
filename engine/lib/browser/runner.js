// The journey runner: replays a pinned journey in a checked browser session
// and ends with a look at what the org really saved.
//
// Outcomes:
//   PASS     the journey ran, the saved state was read back, every assertion holds
//   FAIL     the journey ran and the saved state is something else (the tool
//            worked; the business expectation did not hold)
//   HOLD     the journey could not be run to an observation: a control could
//            not be told apart, the session was not the expected one, an
//            effect could not be established. A hold is never a pass.
//   PAUSED   the login ran out. Only this job waits; it can be resumed.
//
// A step that changes the org (an "effect") is handled in a fixed order:
//   1. look     the server state before, so that a later look can tell a new save from the old state
//   2. resolve  exactly one visible, enabled control
//   3. check    the page is this org, the user is the expected one, the lease is ours
//   4. intend   the action is written down (effects.js) before the click
//   5. act      one click or one key press, under the writer lock of the org
//   6. look     the record, its children and the queue, read through the
//               engine's own org channel. What the page shows does not count.
//   7. settle   committed, failed or uncertain
// When the answer of the click is lost, step 6 decides. Found: it happened
// once, nothing is clicked again. Not found: it is tried again only when the
// step says it is safe to repeat. Not clear: the effect stays uncertain and a
// person or the Lead reconciles it (orgtomo effects reconcile). There is no
// blind second save.
import path from 'node:path';
import { org as getOrg, isProduction, canWriteData } from '../config.js';
import * as O from '../org.js';
import { layout } from '../paths.js';
import { addEvidence, verifyReceipt } from '../evidence.js';
import { emailGate } from '../canary.js';
import { intend, settle, reconcile, getEffect, listEffects } from '../effects.js';
import { acquire, release, renew, assertCurrent, startJob, setJob, getJob, listJobs, listLeases, acquireOrgWriter, releaseOrgWriter } from '../leases.js';
import { checkBrowserUrl } from '../guards/mcp.js';
import { scanText, describeFindings } from '../guards/data.js';
import { readTicket } from '../ticketstore.js';
import { hasStore, newId } from '../store.js';
import { assertInside } from '../scope.js';
import { browserDb } from './identity.js';
import { getJourney, registerJourney, bindParams, filler, fillValue, bindLocator } from './journey.js';
import { resolveOne, countVisible, describe, Hold } from './locator.js';
import { openSession, verifySession, assertSafeForEffect, closeSession, keepAlive, journeySettings } from './session.js';
import { assertExportable, findBlocked, safeEvent, safeText, summarizeTrace, approvedImages, artifactPolicy, ARTIFACT_KINDS } from './proof.js';
import { sha256, sha256File, nowIso, readJson, writeText, exists, fail, OrgtomoError } from '../util.js';

const PAUSE = ['SESSION_EXPIRED', 'LOGIN_NEEDS_HUMAN'];
/** Driver errors that mean "nothing was sent to the page". Any other error during an effect leaves its end unknown. */
const NOT_SENT = ['STALE', 'NOT_ONE', 'NOT_ACTIONABLE'];
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const blank = (v) => v === null || v === undefined || v === '';
/** The comparisons a journey can make on saved values. They mean the same as the operators of a claim (claims.js). */
const COMPARE = {
  equals: (a, e) => same(a, e),
  not_equals: (a, e) => !same(a, e),
  is_null: (a) => blank(a),
  not_null: (a) => !blank(a),
  contains: (a, e) => String(a ?? '').includes(String(e)),
  not_contains: (a, e) => !String(a ?? '').includes(String(e)),
  in: (a, e) => Array.isArray(e) && e.some((x) => same(x, a)),
};
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));

// ------------------------------------------------------------------ runs (the durable record of one replay)

const runRow = (r) => (r ? { id: r.id, journey: r.journey, version: Number(r.version), ticket: r.ticket, org: r.org, persona: r.persona || null, job: r.job, state: r.state, outcome: r.outcome, step: Number(r.step), receipt: r.receipt, context: JSON.parse(r.context), started_at: r.started_at, updated_at: r.updated_at } : null);
export const getRun = (root, id) => runRow(browserDb(root).get('SELECT * FROM journey_runs WHERE id = ?', id));
export const listRuns = (root, { ticket, state } = {}) => (hasStore(root)
  ? browserDb(root).all(`SELECT * FROM journey_runs WHERE 1 = 1 ${ticket ? 'AND ticket = ?' : ''} ${state ? 'AND state = ?' : ''} ORDER BY started_at, id`, ...[ticket, state].filter(Boolean)).map(runRow).map(({ context, ...rest }) => rest)
  : []);
function saveRun(root, run, patch = {}) {
  Object.assign(run, patch, { updated_at: nowIso() });
  const s = browserDb(root);
  s.tx(() => s.run('UPDATE journey_runs SET state = ?, outcome = ?, step = ?, receipt = ?, job = ?, context = ?, updated_at = ? WHERE id = ?', run.state, run.outcome || null, run.step, run.receipt || null, run.job || null, JSON.stringify(run.context), run.updated_at, run.id));
  return run;
}

// ------------------------------------------------------------------ looking at the server

/** Judge one comparison on values that were read. "unknown" when the value is masked or was not read. */
function judge(a, fields, masked, fill, before = null) {
  if (!fields || !(a.field in fields)) return { verdict: 'unknown', why: `${a.field} was not read` };
  if ((masked || []).includes(a.field)) return { verdict: 'unknown', why: `${a.field} is masked, so it cannot be compared` };
  const actual = fields[a.field];
  if (a.operator === 'changed' || a.operator === 'unchanged') {
    if (!before || !(a.field in before)) return { verdict: 'unknown', why: `there is no earlier value of ${a.field}` };
    const moved = !same(before[a.field], actual);
    return { verdict: (a.operator === 'changed') === moved ? 'yes' : 'no', actual, before: before[a.field] };
  }
  const expected = fill(a.expected);
  return { verdict: COMPARE[a.operator](actual, expected) ? 'yes' : 'no', actual, expected };
}

/**
 * Look at what the server holds for one effect: the record, its children and
 * the queue. Nothing of this goes through the page.
 * @param {object|null} pre the look taken before the action (null: this IS the look before)
 * @returns {{state: 'committed'|'absent'|'unknown', evidence: string[], children: object, why?: string, pending?: number}}
 */
function lookAt(env, observe, pre) {
  const { root, cfg, run, actor } = env;
  const fill = (v) => fillValue(env.values, v);
  const out = { state: 'unknown', evidence: [], children: {} };
  const signals = [];
  try {
    if (observe.record) {
      const r = O.observeRecord(root, cfg, { org: run.org, object: observe.record.object, id: fill(observe.record.id), fields: observe.record.fields, key: run.ticket, actor });
      out.evidence.push(r.evidence);
      if (!r.found || !r.readable) { signals.push('unknown'); out.why = `${observe.record.object} ${r.subject} could not be read`; } else {
        const verdicts = observe.record.committed_when.map((a) => judge(a, r.fields, r.masked, fill));
        const unknown = verdicts.find((v) => v.verdict === 'unknown');
        if (unknown) out.why = unknown.why;
        signals.push(unknown ? 'unknown' : verdicts.every((v) => v.verdict === 'yes') ? 'yes' : 'no');
      }
    }
    for (const c of observe.children || []) {
      const soql = filler(env.values)(c.soql);
      const q = O.query(root, cfg, { org: run.org, soql, key: run.ticket, actor });
      out.evidence.push(q.evidence);
      const ids = (q.records || []).map((x) => x.Id).filter(Boolean);
      const limit = Number(/\blimit\s+(\d+)/i.exec(soql)?.[1] || 0);
      if (ids.length >= limit) { signals.push('unknown'); out.why = `the query for ${c.name} reached its LIMIT, so new rows cannot be counted`; out.children[c.name] = { ids }; continue; }
      const fresh = pre ? ids.filter((x) => !(pre.children[c.name]?.ids || []).includes(x)) : [];
      out.children[c.name] = { ids, fresh };
      signals.push(fresh.length ? 'yes' : 'no');
    }
    if (observe.async && pre) {
      const q = O.query(root, cfg, { org: run.org, soql: filler(env.values)(observe.async.soql), key: run.ticket, actor });
      out.evidence.push(q.evidence);
      const field = observe.async.field || 'Status';
      out.pending = (q.records || []).filter((x) => observe.async.pending.includes(x[field])).length;
    }
  } catch (e) {
    if (!(e instanceof OrgtomoError)) throw e;
    signals.push('unknown');
    out.why = `the org could not be read (${e.code})`;
  }
  out.state = !signals.length || signals.includes('unknown') ? 'unknown' : signals.every((s) => s === 'yes') ? 'committed' : signals.every((s) => s === 'no') ? 'absent' : 'unknown';
  if (out.state === 'unknown' && !out.why) out.why = 'the record and its children do not agree on whether the change happened';
  return out;
}

/** The look after the action. Queued work gets a bounded time to finish; work that is still queued is never read as "done". */
async function lookAfter(env, observe, pre) {
  let look = lookAt(env, observe, pre);
  for (let i = 0; look.pending > 0 && i < env.asyncPolls; i += 1) {
    await env.sleep(env.asyncWaitMs);
    look = lookAt(env, observe, pre);
  }
  // The click itself can be known to have happened while its queued work is still running. That is a hold of its own:
  // the action is settled, but nothing is claimed about the end state.
  if (look.pending > 0 && look.state !== 'committed') { look.state = 'unknown'; look.why = `${look.pending} queued job(s) did not finish in time, and the record does not show the change yet`; }
  return look;
}

// ------------------------------------------------------------------ steps

function log(env, e) {
  env.run.context.events.push(safeEvent({ seq: env.run.context.events.length + 1, at: nowIso(), ...e }, env.cfg.safety));
}
function guardValue(env, value, step) {
  if (typeof value !== 'string') return;
  const hits = scanText(value, env.cfg.safety);
  if (hits.length) throw new Hold('DATA_GUARD', `Step ${step.id} would type something the data rules do not allow: ${describeFindings(hits)}`);
}

async function conditionHolds(env, c) {
  const h = env.session.handle;
  const fill = filler(env.values);
  if (c.visible) { const n = await countVisible(h, bindLocator(c.visible, fill)); return { ok: n.visible === 1, what: `${describe(c.visible)} is shown`, found: n.visible }; }
  if (c.gone) { const n = await countVisible(h, bindLocator(c.gone, fill)); return { ok: n.visible === 0, what: `${describe(c.gone)} is gone`, found: n.visible }; }
  if (c.focused) { const l = bindLocator(c.focused, fill); await resolveOne(h, l, { what: 'the key press' }); return { ok: (await h.isFocused(l)) === true, what: `the focus is on ${describe(c.focused)}` }; }
  const l = bindLocator(c.value.locator, fill);
  await resolveOne(h, l, { what: 'the check' });
  const got = await h.read(l);
  return { ok: String(got?.value ?? got?.text ?? '') === fill(c.value.equals), what: `${describe(c.value.locator)} shows the expected value` };
}
async function checkConditions(env, step, phase) {
  for (const c of step[phase] || []) {
    const r = await conditionHolds(env, c);
    if (!r.ok) throw new Hold(phase === 'pre' ? 'PRECONDITION' : 'POSTCONDITION', `Step ${step.id}: ${phase === 'pre' ? 'before' : 'after'} the step, "${r.what}" should be true and is not. ${phase === 'pre' ? 'Nothing was done.' : 'The journey stopped here.'}`, { step: step.id });
  }
}
async function conditionsClaim(env, step) {
  try { for (const c of step.post || []) if (!(await conditionHolds(env, c)).ok) return false; return true; } catch (e) { if (e.hold) return false; throw e; }
}

/** Resolve and act on the same drawing of the page. When the page was drawn again in between, resolve again; never act on an old reference. */
async function actFresh(env, step, loc, value) {
  const h = env.session.handle;
  for (let attempt = 1; ; attempt += 1) {
    const found = await resolveOne(h, loc);
    try {
      await h.act(loc, step.action, { value, generation: found.generation });
      log(env, { type: 'step', step: step.id, action: step.action, locator: loc, value, outcome: 'ok', ...(attempt > 1 ? { attempt } : {}) });
      return;
    } catch (e) {
      if (e.code === 'STALE' && attempt < 3) { log(env, { type: 'step', step: step.id, action: step.action, locator: loc, outcome: 'page was drawn again; located again' }); continue; }
      throw e.hold ? e : new Hold(NOT_SENT.includes(e.code) ? e.code : 'DRIVER_ERROR', `Step ${step.id}: the browser could not ${step.action} ${describe(loc)} (${e.code || 'error'}). The journey stopped here.`, { step: step.id });
    }
  }
}

/** The same step of the same journey with the same values on the same org is one logical action, whichever run asks for it. */
const logical = (orgName, journeyId, stepId, params) => sha256([orgName, journeyId, stepId, canonical(params)].join('|')).slice(0, 16);
const logicalOf = (env, step) => logical(env.run.org, env.journey.id, step.id, env.run.context.params);

/** Work that the change queued and that did not finish in the time given: no pass is claimed, and nothing is clicked again. */
function stillQueued(step, look) {
  if (look.pending > 0) throw new Hold('ASYNC_PENDING', `Step ${step.id}: the change is saved, but ${look.pending} queued job(s) did not finish in time. The end state is not known yet, so nothing is claimed. Run the journey again when the queue is empty.`, { step: step.id });
}

/** One step that changes the org. See the order at the top of this file. */
async function doEffect(env, step, loc, perform) {
  const { root, cfg, run, session } = env;
  const fx = step.effect;
  const ctx = run.context;
  const key = `ui:${logicalOf(env, step)}:${run.id}`;
  const entry = { step: step.id, kind: fx.kind, attempts: 0, lost_response: false };
  const done = (look, effect) => {
    Object.assign(entry, { effect: effect.id, state: effect.state, look: look.state, evidence: look.evidence });
    for (const [name, c] of Object.entries(look.children || {})) {
      entry[`new_${name}`] = (c.fresh || []).length;
      if ((c.fresh || []).length === 1) env.values[`new.${name}`] = c.fresh[0];
    }
    ctx.captured = Object.fromEntries(Object.entries(env.values).filter(([k]) => k.startsWith('new.')));
    ctx.effects = [...ctx.effects.filter((x) => x.step !== step.id), entry];
  };
  const uncertain = (effectId, look) => {
    ctx.uncertain = effectId;
    done(look, getEffect(root, effectId));
    throw new Hold('RECONCILE_NEEDED', `Step ${step.id}: nobody knows whether the change reached the org (${look.why}). It was not tried again. Look at the org, then record what you found: orgtomo effects reconcile ${effectId} --observed committed|absent --evidence <E###>`, { step: step.id, effect: effectId });
  };

  // An action of this run that was cut off earlier (the process died after the click): look first, never click again blind.
  let pre = ctx.effect_pre?.[step.id] || null;
  const earlier = getEffect(root, key);
  if (earlier && ['intended', 'uncertain'].includes(earlier.state) && pre) {
    if (earlier.state === 'intended') settle(root, earlier.id, 'uncertain', { result: { interrupted: true } });
    entry.lost_response = true;
    const look = await lookAfter(env, fx.observe, pre);
    if (look.state === 'unknown') uncertain(earlier.id, look);
    reconcile(root, earlier.id, { observed: look.state, evidence: look.evidence[0] });
    if (look.state === 'committed') { done(look, getEffect(root, earlier.id)); ctx.page_unknown = true; log(env, { type: 'effect', step: step.id, outcome: 'found in the org after an interruption; not repeated', state: 'committed', evidence: look.evidence[0] }); return; }
    if (!fx.idempotent) { done(look, getEffect(root, earlier.id)); throw new Hold('NOT_REPEATED', `Step ${step.id} was cut off earlier and the org does not hold its change. The step is not marked as safe to repeat, so it was not tried again.`, { step: step.id, effect: earlier.id }); }
  } else if (earlier?.state === 'committed') {
    // The run was cut off after this step was settled: it happened, and it is on record. It is not done again.
    entry.attempts = earlier.attempts;
    done({ state: 'committed', evidence: [earlier.evidence].filter(Boolean), children: {} }, earlier);
    Object.assign(env.values, ctx.captured || {});
    ctx.page_unknown = true;
    log(env, { type: 'effect', step: step.id, outcome: 'already on record as done; not repeated', state: 'committed' });
    return;
  }

  // 1. the look before
  pre = lookAt(env, fx.observe, null);
  if (pre.state !== 'absent') throw new Hold('CANNOT_OBSERVE', `Step ${step.id}: ${pre.state === 'committed' ? 'the org already holds what this step would save, so a later look could not tell a new save from the old state' : `the state before the step could not be read (${pre.why})`}. Nothing was clicked.`, { step: step.id });
  (ctx.effect_pre ||= {})[step.id] = { children: pre.children };
  saveRun(root, run);

  for (let attempt = 1; ; attempt += 1) {
    // 2 and 3. exactly one control; this org, this user, our lease
    const found = loc ? await resolveOne(session.handle, loc, { what: 'the change' }) : null;
    if (!loc) await checkConditions(env, { id: step.id, pre: (step.pre || []).filter((c) => c.focused) }, 'pre');
    await assertSafeForEffect(root, cfg, session, `step ${step.id}`);
    assertCurrent(root, env.lease, `step ${step.id}`);
    // 4. the intent, before the click
    const intent = intend(root, { key, kind: `ui-${fx.kind}`, target: run.org, ticket: run.ticket, idempotent: fx.idempotent === true, intent: { run: run.id, journey: env.journey.id, version: env.journey.version, step: step.id, logical: logicalOf(env, step), persona: run.persona } });
    if (!intent.proceed) throw new Hold('EFFECT_NOT_REPEATED', `Step ${step.id}: ${intent.why}`, { step: step.id, effect: intent.effect.id });
    entry.attempts = intent.effect.attempts;
    // 5. one action, under the writer lock of the org
    let lock;
    try { lock = acquireOrgWriter(root, session.expected.org_id, { ttlMs: journeySettings(cfg).leaseMs }); } catch (e) { settle(root, intent.effect.id, 'failed', { result: { not_sent: e.code } }); throw e; }
    let lost = null;
    let look;
    try {
      try { await perform(found?.generation); } catch (e) { lost = e; }
      log(env, { type: 'effect', step: step.id, action: step.action, locator: loc, key: step.key, attempt, outcome: lost ? (NOT_SENT.includes(lost.code) ? `not sent (${lost.code})` : 'the answer was lost') : 'sent' });
      if (lost && NOT_SENT.includes(lost.code)) {
        settle(root, intent.effect.id, 'failed', { result: { not_sent: lost.code } });
        if (lost.code === 'STALE' && attempt < 3) continue;
        throw new Hold(lost.code, `Step ${step.id}: the browser did not ${step.action} ${describe(loc)} (${lost.code}). Nothing was sent.`, { step: step.id });
      }
      // 6. the look after
      look = await lookAfter(env, fx.observe, pre);
    } finally { releaseOrgWriter(lock); }

    if (!lost) {
      // 7. settle. What the page shows is noted; the look decides.
      entry.page_confirmed = await conditionsClaim(env, step);
      if (look.state === 'unknown') { settle(root, intent.effect.id, 'uncertain', { result: { why: look.why } }); uncertain(intent.effect.id, look); }
      const expected = fx.expect || 'committed';
      settle(root, intent.effect.id, look.state === 'committed' ? 'committed' : 'failed', { evidence: look.evidence[0], result: { look: look.state, page_confirmed: entry.page_confirmed } });
      done(look, getEffect(root, intent.effect.id));
      stillQueued(step, look);
      if (look.state === 'committed' && expected === 'rejected') ctx.early_end = { step: step.id, reason: 'the org saved a change the journey expects it to refuse' };
      if (look.state === 'absent' && expected === 'committed') ctx.early_end = { step: step.id, reason: entry.page_confirmed ? 'the page reported success, but the org does not hold the change' : 'the org did not save the change' };
      if (look.state === 'absent' && expected === 'rejected' && !entry.page_confirmed) throw new Hold('POSTCONDITION', `Step ${step.id}: the org refused the change as expected, but the page does not show what the journey expects after it. The journey stopped here.`, { step: step.id });
      return;
    }
    // The answer was lost. Nobody saw how the action ended: the look decides, and nothing is repeated blind.
    entry.lost_response = true;
    settle(root, intent.effect.id, 'uncertain', { result: { lost: lost.code || 'error' } });
    if (look.state === 'unknown') uncertain(intent.effect.id, look);
    reconcile(root, intent.effect.id, { observed: look.state, evidence: look.evidence[0] });
    log(env, { type: 'effect', step: step.id, outcome: look.state === 'committed' ? 'found in the org; not repeated' : 'not in the org', state: look.state, evidence: look.evidence[0] });
    if (look.state === 'committed') {
      done(look, getEffect(root, intent.effect.id));
      if ((fx.expect || 'committed') === 'rejected') ctx.early_end = { step: step.id, reason: 'the org saved a change the journey expects it to refuse' };
      ctx.page_unknown = true;
      stillQueued(step, look);
      return;
    }
    if (fx.idempotent === true && attempt < 2) { await reload(env); continue; }
    done(look, getEffect(root, intent.effect.id));
    throw new Hold('NOT_REPEATED', `Step ${step.id}: the answer was lost and the org does not hold the change. The step is not marked as safe to repeat, so it was not tried again.`, { step: step.id, effect: intent.effect.id });
  }
}

async function execStep(env, step) {
  const h = env.session.handle;
  const fill = filler(env.values);
  const loc = step.locator ? bindLocator(step.locator, fill) : null;
  const value = step.value !== undefined ? fill(step.value) : undefined;
  guardValue(env, value, step);
  await checkConditions(env, step, 'pre');
  if (step.action === 'expect') log(env, { type: 'step', step: step.id, action: 'expect', outcome: 'ok' });
  else if (step.action === 'absent') {
    const n = await countVisible(h, loc);
    const ok = n.visible === 0;
    env.run.context.ui_checks.push({ step: step.id, check: 'absent', target: describe(loc), ok });
    log(env, { type: 'step', step: step.id, action: 'absent', locator: loc, outcome: ok ? 'ok' : 'the control is there' });
    if (!ok) env.run.context.early_end = { step: step.id, reason: `${describe(loc)} is available to this user, and the journey expects it not to be` };
  } else if (step.effect) await doEffect(env, step, loc, step.action === 'press' ? () => h.press(step.key) : (generation) => h.act(loc, step.action, { value, generation }));
  else if (step.action === 'press') { await h.press(step.key); log(env, { type: 'step', step: step.id, action: 'press', key: step.key, outcome: 'ok' }); } else if (step.action === 'type') { await h.type(value); log(env, { type: 'step', step: step.id, action: 'type', value, outcome: 'ok' }); } else await actFresh(env, step, loc, value);
  if (!step.effect) await checkConditions(env, step, 'post');
}

const startUrl = (env) => `${env.session.home}/lightning/r/${env.journey.start.object}/${fillValue(env.values, env.journey.start.id)}/view`;
async function reload(env) {
  const url = startUrl(env);
  const fence = checkBrowserUrl(url, env.cfg);
  if (fence.decision === 'deny') throw new Hold('NAVIGATION_REFUSED', fence.reason);
  await env.session.handle.goto(url);
}

// ------------------------------------------------------------------ the end of a run

function relatedCounts(env, phase) {
  const { root, cfg, run, actor } = env;
  const out = {};
  for (const r of env.journey.related || []) {
    if (phase === 'before' && r.delta === undefined) continue;
    const q = O.query(root, cfg, { org: run.org, soql: filler(env.values)(r.soql), key: run.ticket, actor });
    out[r.name] = { total: Number(q.total) || 0, receipt: q.evidence };
  }
  return out;
}

/** Read the saved state back, judge the assertions, store the receipt. */
function conclude(env, hold = null) {
  const { root, cfg, run, journey: j, actor } = env;
  const ctx = run.context;
  const reasons = [];
  let outcome = hold ? 'HOLD' : 'PASS';
  if (hold) reasons.push(hold.message);
  let readback = null;
  const assertions = [];
  const related = [];
  if (!hold) {
    try {
      const fill = (v) => fillValue(env.values, v);
      const rb = O.observeRecord(root, cfg, { org: run.org, object: j.readback.object, id: fill(j.readback.id), fields: j.readback.fields, key: run.ticket, actor, persona: j.readback.as === 'persona' ? run.persona : null, before: ctx.before?.receipt || null });
      readback = { subject: rb.subject, object: rb.object, found: rb.found, readable: rb.readable, fields: rb.fields, masked: rb.masked, ...(rb.before ? { before: rb.before } : {}), receipt: rb.evidence, read_as: j.readback.as === 'persona' ? run.persona : 'the administrator login' };
      if (!rb.found || !rb.readable) { outcome = 'HOLD'; reasons.push(`${j.readback.object} ${rb.subject} could not be read back, so nothing was observed`); }
      for (const a of rb.found && rb.readable ? j.assertions : []) {
        const v = judge(a, rb.fields, rb.masked, fill, rb.before);
        assertions.push({ field: a.field, operator: a.operator, ...(v.expected !== undefined ? { expected: v.expected } : {}), ...('actual' in v ? { actual: v.actual } : {}), ok: v.verdict === 'yes', ...(v.verdict === 'unknown' ? { unknown: v.why } : {}) });
        if (v.verdict === 'unknown') { outcome = 'HOLD'; reasons.push(v.why); } else if (v.verdict === 'no' && outcome !== 'HOLD') { outcome = 'FAIL'; reasons.push(`${a.field} ${a.operator.replace(/_/g, ' ')}${v.expected !== undefined ? ` ${JSON.stringify(v.expected)}` : ''} does not hold: the org has ${JSON.stringify(v.actual ?? null)}`); }
      }
      const after = relatedCounts(env, 'after');
      for (const r of j.related || []) {
        const got = after[r.name].total;
        const base = ctx.related_before?.[r.name]?.total;
        const ok = r.count !== undefined ? got === r.count : got - base === r.delta;
        related.push({ name: r.name, ...(r.count !== undefined ? { expected_count: r.count } : { expected_new: r.delta, before: base }), after: got, ok, receipt: after[r.name].receipt });
        if (!ok && outcome !== 'HOLD') { outcome = 'FAIL'; reasons.push(r.count !== undefined ? `${r.name}: ${got} row(s), expected ${r.count}` : `${r.name}: ${got - base} new row(s), expected ${r.delta}`); }
      }
      if (ctx.early_end && outcome !== 'HOLD') { outcome = 'FAIL'; reasons.unshift(`step ${ctx.early_end.step}: ${ctx.early_end.reason}`); }
    } catch (e) {
      if (!(e instanceof OrgtomoError)) throw e;
      outcome = 'HOLD';
      reasons.push(`The saved state could not be read back (${e.code}): ${e.message}`);
    }
  }
  const raw = ARTIFACT_KINDS.filter((k) => artifactPolicy(cfg)[k]);
  const payload = {
    journey: { id: j.id, version: j.version, digest: env.pinned.digest, assertion_digest: env.pinned.assertion_digest, title: j.title, ...(env.pinned.origin === 'healed' ? { repaired: { from_version: env.pinned.healed_from, ...env.pinned.heal } } : {}) },
    run: run.id, outcome, reasons, ...(hold ? { hold: { code: hold.code, ...(hold.detail?.step ? { step: hold.detail.step } : {}) } } : {}),
    scope: { org: run.org, ...ctx.scope, identity: ctx.identity || null },
    steps_done: run.step, steps: j.steps.length,
    events: ctx.events, session_events: ctx.session_events,
    effects: ctx.effects, ui_checks: ctx.ui_checks,
    ...(readback ? { readback } : {}), assertions, related,
    raw_artifacts: raw.length ? { kept_locally: raw, folder: `.orgtomo/browser-raw/${run.id}`, exported: false } : { kept: false },
  };
  let receipt = null;
  try {
    assertExportable(payload);
    receipt = addEvidence(root, run.ticket, {
      kind: 'ui-journey', org: run.org, actor, ok: outcome === 'PASS' || outcome === 'FAIL', command: `journey ${j.id}@${j.version}`,
      summary: `Journey ${j.id} v${j.version} on ${run.org}${run.persona ? ` as ${run.persona}` : ''}: ${outcome}${readback?.found ? ` (read-back of ${j.readback.object} ${readback.subject})` : ''}`,
      payload, meta: { journey: j.id, version: j.version, run: run.id, outcome, persona: run.persona || null, subject: readback?.subject || null },
      scope: { binding: ctx.scope?.binding, org_id: ctx.scope?.org_id, principal: ctx.scope?.principal, environment: ctx.scope?.environment, auth_epoch: ctx.scope?.auth_epoch, scope_receipt: ctx.scope?.scope_receipt, ...(ctx.scope?.persona ? { persona: ctx.scope.persona } : {}) },
    }).id;
  } catch (e) {
    if (!(e instanceof OrgtomoError)) throw e;
    outcome = 'HOLD';
    reasons.push(`The result could not be stored (${e.code}): ${e.message}`);
  }
  return { outcome, reasons, receipt, readback, assertions, related, hold };
}

/** What a caller (and so a model) gets to see of a run. It passes the same filter as a receipt; what does not pass is not shown. */
function result(run, j, extra = {}) {
  const out = { run: run.id, journey: j.id, version: j.version, org: run.org, persona: run.persona, job: run.job, outcome: run.outcome, steps_done: run.step, steps: j.steps.length, ...extra };
  const hits = findBlocked(out);
  if (!hits.length) return out;
  return { run: run.id, journey: j.id, version: j.version, org: run.org, persona: run.persona, job: run.job, outcome: run.outcome, ...(extra.code ? { code: extra.code } : {}), evidence: extra.evidence, reasons: [`Part of this answer was held back because it carried ${[...new Set(hits.map((h) => h.kind))].join(', ')}. See the receipt and: orgtomo journey runs`] };
}

// ------------------------------------------------------------------ run and resume

/** The loop over the steps of one run, with one open session. */
async function drive(env) {
  const { root, cfg, run, journey: j, session } = env;
  const ctx = run.context;
  let hold = null;
  try {
    assertCurrent(root, env.lease, 'this run');
    await reload(env);
    await verifySession(root, cfg, session, 'step');
    if (j.readback.before && !ctx.before) {
      const b = O.observeRecord(root, cfg, { org: run.org, object: j.readback.object, id: fillValue(env.values, j.readback.id), fields: j.readback.fields, key: run.ticket, actor: env.actor, persona: j.readback.as === 'persona' ? run.persona : null });
      if (!b.found || !b.readable) throw new Hold('NO_BASELINE', `${j.readback.object} ${b.subject} could not be read before the journey, so "changed" and "unchanged" cannot be judged. Nothing was done.`);
      ctx.before = { receipt: b.evidence };
    }
    if (!ctx.related_before) ctx.related_before = relatedCounts(env, 'before');
    saveRun(root, run);
    for (let i = run.step; i < j.steps.length && !ctx.early_end; i += 1) {
      const step = j.steps[i];
      env.lease = renew(root, env.lease, { ttlMs: journeySettings(cfg).leaseMs });
      keepAlive(root, cfg, session);
      if (ctx.page_unknown) { ctx.page_unknown = false; await reload(env); }
      await execStep(env, step);
      // After every step: a redirect or a new window that left the org stops the work before the next action.
      if (!ctx.page_unknown) await verifySession(root, cfg, session, 'step');
      run.step = i + 1;
      // A step that changed the org is a point of no return: a resumed run starts after it, never before it.
      if (step.effect) ctx.checkpoint = i + 1;
      saveRun(root, run);
    }
  } catch (e) {
    let err = e;
    if (!(err instanceof OrgtomoError) && !err.hold) err = new Hold(err.code || 'DRIVER_ERROR', `The browser failed (${err.code || err.name}): ${safeText(err.message)}`);
    // A page that fell back to the login screen makes every control "not found". Say what really happened.
    if (!PAUSE.includes(err.code) && !session.closed) {
      const state = session.handle ? await session.handle.signedIn().catch(() => 'unknown') : 'unknown';
      if (state === 'login' || state === 'challenge') err = new Hold(state === 'challenge' ? 'LOGIN_NEEDS_HUMAN' : 'SESSION_EXPIRED', `The browser is not signed in to "${run.org}" any more.`);
    }
    hold = err;
  }
  ctx.session_events.push(...session.events.map((x) => safeEvent(x, cfg.safety)));
  session.events.length = 0;
  if (hold && PAUSE.includes(hold.code) && !ctx.uncertain) return pause(env, hold);
  return finish(env, hold);
}

async function pause(env, hold, { linkFailed = false } = {}) {
  const { root, run, journey: j } = env;
  // A second sign-in step needs a person. So does a browser that a fresh one-time link did not sign in: trying more links would not help.
  const needsHuman = hold.code === 'LOGIN_NEEDS_HUMAN' || linkFailed;
  run.step = run.context.checkpoint || 0;
  await closeSession(root, env.session);
  setJob(root, run.job, 'awaiting_login', { detail: { reason: hold.code, needs_human: needsHuman, human_cleared: null, paused_at: nowIso(), resume_from_step: run.step } });
  try { release(root, env.lease); } catch { /* ran out by itself */ }
  saveRun(root, run, { state: 'paused', outcome: 'PAUSED' });
  return result(run, j, {
    why: hold.message,
    next: needsHuman
      ? `A person finishes the sign-in (orgtomo journey login ${run.org}${run.persona ? ` --as ${run.persona}` : ''}) and confirms it (orgtomo human browser-signed-in ${run.job}). Then: orgtomo journey resume ${run.id}`
      : `orgtomo journey resume ${run.id}`,
  });
}

async function finish(env, hold) {
  const { root, run, journey: j } = env;
  const end = conclude(env, hold);
  const uncertain = Boolean(run.context.uncertain);
  if (end.outcome === 'HOLD') setJob(root, run.job, uncertain ? 'uncertain' : 'failed', { detail: { outcome: 'HOLD', code: end.hold?.code || 'HOLD', ...(uncertain ? { effect: run.context.uncertain } : {}) } });
  else setJob(root, run.job, 'done', { lease: env.lease, detail: { outcome: end.outcome, receipt: end.receipt } });
  await closeSession(root, env.session);
  try { release(root, env.lease); } catch { /* ran out by itself */ }
  saveRun(root, run, { state: end.outcome === 'HOLD' ? 'held' : 'done', outcome: end.outcome, receipt: end.receipt });
  return result(run, j, {
    reasons: end.reasons.length ? end.reasons : undefined, ...(end.hold ? { code: end.hold.code } : {}), evidence: end.receipt,
    readback: end.readback ? { subject: end.readback.subject, fields: end.readback.fields, masked: end.readback.masked, receipt: end.readback.receipt } : undefined,
    assertions: end.assertions.length ? end.assertions : undefined, related: end.related.length ? end.related : undefined,
    effects: run.context.effects.map(({ step, state, attempts, lost_response, look, effect }) => ({ step, effect, state, attempts, lost_response, look })),
    next: end.outcome === 'PASS' ? `Check what must be true against ${end.receipt}: orgtomo claim assert ${run.ticket} --subject ${end.readback.subject} --field <name> --op <operator> --evidence ${end.receipt}`
      : end.outcome === 'FAIL' ? 'The org does not hold what the journey expects. Report it as a failure; do not run the journey again hoping for another answer.'
        : uncertain ? `Look at the org and record what you find: orgtomo effects reconcile ${run.context.uncertain} --observed committed|absent --evidence <E###>` : 'Nothing was observed. Read the reason, fix what it names, and run the journey again.',
  });
}

/** Version of the active flow in the org, read through the engine's own channel. A file with the same name says nothing about which version runs. */
function checkRequirements(env) {
  const { root, cfg, run, journey: j, actor } = env;
  for (const r of j.requires || []) {
    const want = Number(fillValue(env.values, r.active_version));
    // The field names of this Tooling API query are the ones Orgtomo confirmed against a real sandbox (docs/VERIFICATION.md).
    const q = O.query(root, cfg, { org: run.org, soql: `SELECT Id, Definition.DeveloperName, VersionNumber, Status FROM Flow WHERE Definition.DeveloperName = '${r.flow}' ORDER BY VersionNumber DESC LIMIT 50`, key: run.ticket, tooling: true, actor });
    const active = (q.records || []).filter((x) => x.Status === 'Active');
    const have = active.length === 1 ? Number(active[0].VersionNumber) : null;
    if (have !== want) {
      throw new Hold('VERSION_MISMATCH', `Flow ${r.flow}: the journey expects version ${want} to be active in "${run.org}". ${have === null ? ((q.records || []).length ? 'No version is active there.' : 'The org returned no version of it.') : `Version ${have} is active there.`} The journey was not run: its result would say nothing about the expected version. A file with the same name is not proof of what runs (${q.evidence}).`, { flow: r.flow, expected: want, active: have, evidence: q.evidence });
    }
  }
}

/**
 * Run a journey in a checked browser session and read the saved state back.
 * @param {string} root
 * @param {object} cfg
 * @param {{journey: object|string, version?: number, org: string, persona?: string|null, key: string, actor?: string|null, params?: object, driver: object, sleep?: Function}} opts
 *   journey: the journey itself (it is pinned on first use) or the id of a pinned one
 * @returns {Promise<object>} outcome PASS, FAIL, HOLD or PAUSED, with the receipt of kind ui-journey
 */
export async function runJourney(root, cfg, { journey, version = null, org: orgName, persona = null, key, actor = null, params = {}, driver, sleep = null } = {}) {
  if (!key || !readTicket(root, key)) fail(`A journey run belongs to a ticket. No ticket ${key || '(none given)'}.`, 'NO_TICKET');
  if (actor === 'builder') fail('Whoever built the change does not run the journey that checks it. The Tester, the Reproducer, the Lead or a person does.', 'WRONG_ACTOR');
  const o = getOrg(cfg, orgName);
  if (isProduction(o)) fail('Orgtomo never opens production in a browser.', 'PRODUCTION');
  const pinned = typeof journey === 'string' ? getJourney(root, journey, version) || fail(`No journey "${journey}" is pinned in this workspace. Give the journey file once: orgtomo journey run <file> ...`, 'NO_JOURNEY') : registerJourney(root, journey, { by: actor });
  const j = pinned.body;
  const who = persona || j.persona || null;
  if (j.persona && who !== j.persona) fail(`Journey ${j.id} is written for the test user "${j.persona}". It is not run as "${who}".`, 'WRONG_PERSONA');
  const values = bindParams(j, params, cfg.safety);
  if (j.mutates) {
    if (!canWriteData(o)) fail(`Agents may not change data in "${orgName}" (role ${o.role}), so a journey that changes the org does not run there.`, 'NO_DATA_WRITE');
    const gate = emailGate(root, cfg, o);
    if (!gate.ok) fail(gate.reason, 'EMAIL_GATE');
  }
  // A run whose earlier twin left an action of unknown end must not start: that would be the blind second save.
  const twins = new Set(j.steps.filter((x) => x.effect).map((x) => logical(orgName, j.id, x.id, values)));
  const open = listEffects(root, { open: true }).filter((e) => twins.has(e.intent?.logical));
  if (open.length) fail(`An earlier run of ${j.id} with these values left an action whose end nobody knows (${open.map((e) => e.id).join(', ')}). Look at the org first: orgtomo effects reconcile <id> --observed committed|absent --evidence <E###>`, 'RECONCILE_FIRST');

  const s = browserDb(root);
  const id = newId('run', 6);
  const at = nowIso();
  const context = { params: values, events: [], session_events: [], effects: [], ui_checks: [], checkpoint: 0 };
  s.tx(() => s.run("INSERT INTO journey_runs (id, journey, version, ticket, org, persona, state, step, context, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'running', 0, ?, ?, ?)", id, j.id, j.version, key, orgName, who || '', JSON.stringify(context), at, at));
  const run = getRun(root, id);
  const lease = acquire(root, `journey-run:${id}`, { holder: id, ttlMs: journeySettings(cfg).leaseMs });
  const job = startJob(root, { ticket: key, kind: 'ui-journey', org: orgName, lease, detail: { run: id, journey: j.id, version: j.version, persona: who } });
  saveRun(root, run, { job: job.id });
  return start({ root, cfg, run, journey: j, pinned, actor, driver, lease, values: { ...values }, sleep }, { link: 'fresh' });
}

/** Open the session of a run and drive it. A failure to open is a pause (login) or a hold (everything else); never a click. */
async function start(env, { link, resuming = false }) {
  const { root, cfg, run } = env;
  const settings = journeySettings(cfg);
  env.sleep = env.sleep || ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  env.asyncPolls = 5;
  env.asyncWaitMs = Math.max(1, Number(cfg.safety?.browser?.journeys?.async_wait_seconds ?? 2)) * 1000;
  env.session = { closed: true, events: [] };
  let hold = null;
  try {
    checkRequirements(env);
    env.session = await openSession(root, cfg, { org: run.org, persona: run.persona, driver: env.driver, holder: run.id, mutable: env.journey.mutates === true, link, ttlMs: settings.leaseMs });
    run.context.scope = env.session.scope;
    run.context.identity = env.session.identity.id;
    run.context.org_id = env.session.expected.org_id;
    if (getJob(root, run.job).state !== 'running') setJob(root, run.job, 'running', { detail: { resumed_at: nowIso() } });
    saveRun(root, run, { state: 'running', outcome: null });
  } catch (e) {
    // Whatever goes wrong before the first step, the run is closed properly: a browser that does not start is a hold, not a run left open.
    hold = e.hold ? e : e instanceof OrgtomoError ? new Hold(e.code, e.message) : new Hold(e.code || 'DRIVER_ERROR', `The browser could not be started (${e.code || e.name}): ${safeText(e.message)}`);
  }
  if (!hold) return drive(env);
  if (resuming) return stayPaused(env, hold, { linkFailed: link === 'fresh' && hold.code === 'SESSION_EXPIRED' });
  if (PAUSE.includes(hold.code)) return pause(env, hold, { linkFailed: hold.code === 'SESSION_EXPIRED' });
  return finish(env, hold);
}

/** A resume whose session could not be opened and checked changes nothing: the run stays paused, and a sign-in confirmed by a person is used up. */
function stayPaused(env, hold, { linkFailed = false } = {}) {
  const { root, run, journey: j } = env;
  const needsHuman = hold.code === 'LOGIN_NEEDS_HUMAN' || linkFailed || getJob(root, run.job).detail.needs_human === true;
  setJob(root, run.job, 'awaiting_login', { detail: { last_refusal: { code: hold.code, at: nowIso() }, needs_human: needsHuman, human_cleared: null } });
  try { release(root, env.lease); } catch { /* ran out by itself */ }
  saveRun(root, run, { state: 'paused', outcome: 'PAUSED' });
  return result(run, j, { resumed: false, code: hold.code, why: hold.message, next: needsHuman ? `A person finishes the sign-in (orgtomo journey login ${run.org}${run.persona ? ` --as ${run.persona}` : ''}) and confirms it (orgtomo human browser-signed-in ${run.job}). Then: orgtomo journey resume ${run.id}` : `Fix what the reason names, then: orgtomo journey resume ${run.id}` });
}

/**
 * Continue a run that stopped before its end.
 *
 * A paused run (its login ran out): the identity of the browser is checked
 * before anything else; a browser that is signed in to another org or as
 * another user does not resume. A run that waits for a second sign-in step
 * resumes only after a person confirmed the sign-in.
 *
 * An interrupted run (its process died): it can be continued once its lease
 * ran out, so that two processes never drive one run. It starts again after
 * the last step that changed the org. A step that was cut off between the
 * click and its result is not clicked again: the engine looks at the org
 * first, exactly as after a lost answer.
 */
export async function resumeJourney(root, cfg, { run: runId, driver, actor = null, sleep = null } = {}) {
  const run = getRun(root, runId) || fail(`No journey run ${runId}.`, 'NO_RUN');
  if (!['paused', 'running'].includes(run.state)) fail(`Run ${run.id} is ${run.state}; only a paused or an interrupted run can be continued.`, 'NOT_PAUSED');
  if (actor === 'builder') fail('Whoever built the change does not run the journey that checks it.', 'WRONG_ACTOR');
  const interrupted = run.state === 'running';
  const job = getJob(root, run.job);
  if (interrupted) {
    const live = listLeases(root).find((l) => l.name === `journey-run:${run.id}` && l.live);
    if (live) fail(`Run ${run.id} is still running, or its process ended a short while ago: its lease runs until ${live.expires_at}. It can be continued after that.`, 'RUN_ACTIVE');
  } else {
    if (job.state !== 'awaiting_login') fail(`Job ${job.id} is ${job.state}; it does not wait for a login.`, 'NOT_PAUSED');
    if (job.detail.needs_human && !job.detail.human_cleared) fail(`Run ${run.id} waits for a person to finish the sign-in to "${run.org}". An agent cannot do that. The person runs: orgtomo journey login ${run.org}${run.persona ? ` --as ${run.persona}` : ''}  and then: orgtomo human browser-signed-in ${job.id}`, 'HUMAN_ONLY');
  }
  const pinned = getJourney(root, run.journey, run.version);
  const lease = acquire(root, `journey-run:${run.id}`, { holder: run.id, ttlMs: journeySettings(cfg).leaseMs });
  const env = { root, cfg, run, journey: pinned.body, pinned, actor, driver, lease, values: { ...run.context.params, ...(run.context.captured || {}) }, sleep };
  run.step = run.context.checkpoint || 0;
  if (interrupted) { run.context.interrupted = (run.context.interrupted || 0) + 1; return start(env, { link: 'fresh' }); }
  // A sign-in a person finished by hand is used as it is; otherwise a fresh one-time link is tried.
  return start(env, { link: job.detail.human_cleared ? 'none' : 'fresh', resuming: true });
}

/** A person says: I finished the sign-in for this paused job. Only then may it be resumed. */
export function markSignedIn(root, jobId, { source = 'terminal' } = {}) {
  const job = getJob(root, String(jobId || '')) || fail(`No job ${jobId}. See: orgtomo journey sessions`, 'NO_JOB');
  if (job.kind !== 'ui-journey' || job.state !== 'awaiting_login') fail(`Job ${job.id} does not wait for a login (it is ${job.state}).`, 'NOT_PAUSED');
  const out = setJob(root, job.id, 'awaiting_login', { detail: { human_cleared: { at: nowIso(), source } } });
  return { job: out.id, org: out.org, state: out.state, signed_in_confirmed_by: 'human', next: `orgtomo journey resume ${out.detail.run}` };
}

/** Jobs of journeys that wait for a login, with what each needs. */
export const pausedJobs = (root) => listJobs(root, { state: 'awaiting_login' }).filter((j) => j.kind === 'ui-journey').map((j) => ({ job: j.id, run: j.detail.run, journey: j.detail.journey, org: j.org, persona: j.detail.persona || null, ticket: j.ticket, reason: j.detail.reason, needs: j.detail.needs_human ? (j.detail.human_cleared ? 'resume (a person confirmed the sign-in)' : 'a person to finish the sign-in') : 'resume', paused_at: j.detail.paused_at }));

// ------------------------------------------------------------------ export

/**
 * Write the safe summary of a run to a local file. The filter runs before the
 * file is written: a cookie, a session address, a token, inbox content or a
 * picture nobody approved stops the export.
 * @param {{trace?: string, images?: string[]}} opts trace: a file with raw browser events (JSON list); images: picture files to name in the export
 */
export function exportRun(root, cfg, runId, { trace = null, images = [] } = {}) {
  const run = getRun(root, runId) || fail(`No journey run ${runId}.`, 'NO_RUN');
  if (!run.receipt) fail(`Run ${run.id} has no receipt yet (it is ${run.state}).`, 'NO_RECEIPT');
  const v = verifyReceipt(root, run.ticket, run.receipt);
  if (!v.ok) fail(`${run.receipt} cannot be exported: ${v.reason}.`, 'BAD_RECEIPT');
  const p = v.payload;
  const out = { kind: 'orgtomo-journey-export', exported_at: nowIso(), ticket: run.ticket, receipt: run.receipt, journey: p.journey, run: p.run, outcome: p.outcome, reasons: p.reasons, scope: p.scope, events: p.events, session_events: p.session_events, effects: p.effects, readback: p.readback || null, assertions: p.assertions, related: p.related };
  if (trace) {
    const raw = readJson(assertInside(root, String(trace), 'trace file'));
    out.trace_summary = summarizeTrace(Array.isArray(raw) ? raw : raw.events, { safety: cfg.safety });
  }
  if (images.length) out.images = images.map((f) => { const abs = assertInside(root, String(f), 'picture'); if (!exists(abs)) fail(`File not found: ${f}`, 'NOT_FOUND'); return { type: 'image', file: path.basename(abs), sha256: sha256File(abs) }; });
  assertExportable(out, { approvedImages: approvedImages(root) });
  const file = path.join(layout(root).ticketDir(run.ticket), 'exports', `journey-${run.id}.json`);
  writeText(file, JSON.stringify(out, null, 2) + '\n');
  return { exported: path.relative(root, file).split(path.sep).join('/'), receipt: run.receipt, outcome: p.outcome, images: (out.images || []).length, trace_events: out.trace_summary?.events.length };
}
