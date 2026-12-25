// Ticket runner. Interprets spec/stages.yaml: which stage a ticket is in, who
// works next, which gates decide, when a human must act, when to loop back
// and when to stop. The Lead agent asks `next` and follows the answer.
import fs from 'node:fs';
import path from 'node:path';
import { layout } from './paths.js';
import { loadSpec, loopMax, approvalStages, org as getOrg, isProduction, buildOrg } from './config.js';
import { runGates, collectProof } from './gates.js';
import { listEvidence, readEvidencePayload } from './evidence.js';
import { verifyReceipt } from './receipts.js';
import { DEMO_MARKER } from '../demo/sim-sf.mjs';
import { contextPack, packTerms } from './brain.js';
import { refreshPages } from './pages.js';
import { describeContract } from './schema.js';
import { observe } from './learning.js';
import { validateContract } from './schema.js';
import { redactInside } from './mask.js';
import { parseRef } from './metadata.js';
import { readTicket, readTickets, ticketExists, writeTicket } from './ticketstore.js';
import { openStore, readLayout } from './store.js';
import { productionAccess } from './binding.js';
import { invalidate, listClaims, currentArtifact, claimStands } from './claims.js';
import { decide, repairStatus, repairCap, repairsUsed, lineageOf, openLineage, FAILURE_KINDS } from './repair.js';
import { packDigest, packProblems } from './deploypack.js';
import { markInterrupted, listEffects } from './effects.js';
import { reconcileJobs } from './leases.js';
import { reconcileReceipts } from './receipts.js';
import { recordIntent, currentIntent } from './acceptance.js';
import { recordBase } from './behavior.js';
import { storeMatrix, writeManifest, manifestOf, manifestDelta } from './qamatrix.js';
import { recordDecision, endDecisions, fileDigest, mayApprove, observedActor, trustedHumanSource } from './decisions.js';
import { routeOf, stagesFor, nextStageId, reproModeFor, NEVER_LITE, ROUTES } from './routes.js';
import { recordChange } from './snapshot-inbox.js';
import { allow as budgetAllows } from './budget.js';
import { exists, readJson, writeJson, writeText, readText, appendLine, nowIso, fail, formatFrontmatter, listFiles, sha256, uniq } from './util.js';

const TICKET_KEY = /^[A-Z][A-Z0-9_]*-[0-9]+$/;

export const stagesOf = (root) => loadSpec(root, 'stages').stages;
const stageDef = (root, id) => stagesOf(root).find((s) => s.id === id) || fail(`Unknown stage "${id}".`);
const agentOn = (cfg, name) => cfg.agents.agents[name]?.enabled !== false;

export const loadTicket = (root, key) => readTicket(root, key) || fail(`No ticket ${key}. Open it with: orgtomo ticket open ${key}`, 'NO_TICKET');
export const listTickets = (root) => readTickets(root);
/** Load a ticket in order to change it. A workspace that is not on the current layout stops here, before any side effect. */
const forWrite = (root, key) => { openStore(root); return loadTicket(root, key); };
/** Save a ticket without an entry in its history (a counter, a flag). The revision check still applies. */
export const persist = (root, t) => writeTicket(root, t);
/** Tickets that are being worked on, with their current stage. */
export const activeStages = (root) => listTickets(root).filter((t) => t.status === 'running').map((t) => ({ key: t.key, stage: t.stage }));

function save(root, t, event) {
  if (event) t.history.push({ at: nowIso(), ...event });
  t.updated_at = nowIso();
  writeTicket(root, t, event ? { at: t.updated_at, ...event } : undefined);
  renderStatus(root, t);
  // Pages for the human follow the state: a stage that just passed gets its page, and the ticket story is written again.
  try { refreshPages(root, t); } catch (e) { if (process.env.ORGTOMO_DEBUG) process.stderr.write(`pages: ${e.stack || e}\n`); /* a page is a convenience; the contract is the record */ }
  return t;
}

function readContract(root, key, output) {
  const f = path.join(layout(root).ticketDir(key), `${output}.json`);
  if (!exists(f)) return null;
  try { return JSON.parse(readText(f)); } catch (e) { return { __invalid_json: e.message }; }
}

// ------------------------------------------------------------------ open

/** Create a ticket. The tracker content arrives with importTicket. */
export function openTicket(root, cfg, { key, lite = false }) {
  if (!TICKET_KEY.test(key || '')) fail(`"${key}" does not look like a ticket key (ABC-123).`);
  openStore(root, { create: true });
  if (ticketExists(root, key)) fail(`Ticket ${key} is already open. See: orgtomo status ${key}`);
  const t = { key, title: '', type: null, route: null, path: 'full', lite_requested: Boolean(lite), status: 'running', stage: 'open', loops: 0, stages: {}, await: null, handoff: null, created_at: nowIso(), history: [] };
  fs.mkdirSync(path.join(layout(root).ticketDir(key), 'work'), { recursive: true });
  return save(root, t, { event: 'opened' });
}

/**
 * Store the ticket as read from the tracker. The engine writes the files so
 * that real addresses and numbers are redacted before anything reaches the vault.
 */
export function importTicket(root, cfg, key, data, { actor } = {}) {
  const t = forWrite(root, key);
  if (t.stage !== 'open') fail(`Ticket ${key} was already imported.`);
  const clean = JSON.parse(redactInside(JSON.stringify({ ...data, key }), cfg.safety));
  const errors = validateContract(clean, 'ticket');
  if (errors.length) fail(`The ticket data is not valid:\n- ${errors.join('\n- ')}`, 'BAD_CONTRACT');
  const dir = layout(root).ticketDir(key);
  writeJson(path.join(dir, '00-ticket.json'), clean);
  writeText(path.join(dir, '00-ticket.md'), `${formatFrontmatter({ type: 'ticket', ticket: key, kind: clean.type, source: clean.source.tool, fetched_at: clean.source.fetched_at })}# ${key}: ${clean.title}\n\n${clean.description}\n\n## Acceptance criteria (as written in the tracker)\n\n${clean.acceptance_criteria.map((a) => `- **${a.id}** ${a.text}`).join('\n') || '_None written. The Analyst derives them and marks them as derived._'}\n\n${clean.comments_summary ? `## Comments\n\n${clean.comments_summary}\n` : ''}`);
  t.title = clean.title;
  t.type = clean.type;
  // The route is decided here, from what the ticket is, and stays part of the ticket. Only a human changes it later.
  t.route = clean.type;
  t.reported_as = clean.reported_as || null;
  t.stages.open = { status: 'done', attempts: 1, by: actor || null, at: nowIso() };
  t.stage = nextStageId(root, t, 'open');
  return save(root, t, { event: 'imported', type: clean.type, route: t.route });
}

// ------------------------------------------------------------------ next

/** Has the ticket used every repair, in a stage where a resume would mean another build? Then a resume with a direction is refused. */
export function repairSpent(root, cfg, t) {
  const meter = repairStatus(root, cfg, t);
  return meter.used >= meter.cap && ['plan', 'build', 'test', 'review', 'handoff'].includes(t.stage);
}

/**
 * What should happen now. The Lead follows this literally.
 * @returns {object} instruction
 */
export function next(root, cfg, key) {
  const t = loadTicket(root, key);
  const base = { ticket: key, title: t.title, status: t.status, stage: t.stage, route: routeOf(t), path: t.path, loops: t.loops, loop_max: loopMax(cfg), repairs: { used: t.loops || 0, limit: repairCap(cfg) } };
  const dirRel = `vault/tickets/${key}`;
  if (t.status === 'done') return { ...base, do: [], say: 'This ticket is done.' };
  if (t.status === 'hold') return { ...base, do: [{ who: 'human', action: `/orgtomo:resume ${key}` }], say: 'On hold. Nothing runs until the human resumes it.' };
  if (t.status === 'blocked') {
    return { ...base, awaiting: 'blocked', do: [{ who: 'human', action: `/orgtomo:resume ${key} <what you fixed>` }], say: `Blocked: ${t.await?.reason || 'no reason recorded'} Nothing runs until the human resumes the ticket. Tell the human exactly this reason and stop. Do not retry and do not work around it.` };
  }
  if (t.status === 'escalated') {
    // Name only an action the engine will accept. After the last repair a resume with a direction is refused.
    if (repairSpent(root, cfg, t)) return { ...base, do: [{ who: 'human', action: `Take the ticket over yourself. Only if the requirement changed: /orgtomo:do new-line ${key} <what changed>` }], say: `Stopped: the ticket has used its ${repairCap(cfg)} repair(s). The team does not build again by itself. Read ${dirRel}/escalation.md to the human in full. Do not continue on your own.` };
    return { ...base, do: [{ who: 'human', action: `/orgtomo:resume ${key} <what to do differently>` }], say: `Stopped after ${t.loops} loop(s). Read ${dirRel}/escalation.md to the human in full. Do not continue on your own.` };
  }
  if (t.status === 'awaiting_human') {
    const a = t.await || {};
    const map = {
      approval: { action: `/orgtomo:approve ${key}  or  /orgtomo:reject ${key} <reason>`, say: `Stage "${a.stage}" passed its gates and waits for the human's approval. Summarise ${dirRel}/${a.stage ? stageDef(root, a.stage).output : ''}.md for the human, then stop.${unverifiedDocsNote(root, key, a.stage)}` },
      question: { action: `/orgtomo:answer ${key} <question id> <answer>`, say: `The Analyst has blocking questions. Ask the human exactly these, then stop: ${(a.details || []).join(' | ')}` },
      not_reproduced: { action: `/orgtomo:answer ${key} repro <more detail or decision>`, say: 'The bug could not be reproduced. Tell the human what was tried (02-repro.md) and ask for more detail. Do not plan a fix for something that was not reproduced.' },
      deploy: { action: `/orgtomo:deployed ${a.org} ${key}`, say: a.problem ? `The parity check on ${a.org} failed: ${a.problem}. Show the human the parity report; they fix the deploy and confirm again.` : `Deploy pack for ${a.org} is ready at ${dirRel}/07-deploy-pack/${a.org}/. The human deploys with their tool and then confirms. Orgtomo does not deploy to ${a.org}.` },
    };
    const m = map[a.kind] || { action: '', say: 'Waiting for the human.' };
    return { ...base, awaiting: a.kind, do: [{ who: 'human', action: m.action }], say: m.say };
  }
  if (t.status === 'running') {
    // Actions on an org that were cut off: nobody knows whether they happened. They are looked at before anything else is done.
    const open = listEffects(root, { ticket: key, open: true });
    if (open.length) return { ...base, awaiting: 'reconcile', do: open.map((e) => ({ who: 'lead', action: `Look at ${e.target} and find out whether this ${e.kind} happened (a read through an orgtomo org command with --ticket ${key}), then: orgtomo effects reconcile ${e.id} --observed committed|absent --evidence <E###>` })), say: `${open.length} action(s) on an org were started and their end is not known. Do not repeat them. Look first, record what you find, then ask again.` };
  }
  if (t.stage === 'open') {
    return {
      ...base,
      do: [{
        who: 'lead',
        action: `Read ${key} with your tracker tools, then pass the ticket contract as JSON on standard input, inside a quoted here-document so that quotes and backticks in the text stay plain text:\norgtomo ticket import ${key} --file - <<'ORGTOMO_TICKET'\n{ ...the ticket contract... }\nORGTOMO_TICKET`,
        contract: 'ticket',
        contract_shape: describeContract('ticket'),
      }],
      say: 'Import the ticket exactly as written. Do not add or interpret. Every required field of the contract must be present; "source" says which tool the ticket was read with and when.',
    };
  }
  if (t.stage === 'handoff') return { ...base, ...nextHandoff(root, cfg, t) };

  const def = stageDef(root, t.stage);
  const st = t.stages[t.stage] || { status: 'pending', attempts: 0 };
  const light = t.path === 'lite' && def.lite === 'light';
  if (st.status === 'awaiting_lead') {
    return { ...base, do: [{ who: 'lead', action: `Re-check one claim of ${def.output}.json yourself (run its proof again with an orgtomo org command), then: orgtomo verify ${key} ${t.stage} --claim <C#> --evidence <new E#> --result match|mismatch` }], say: 'Gates passed. Now verify: do not trust the report, check one fact against the org or the Brain.' };
  }
  const steps = [];
  if (t.stage === 'close') {
    if (agentOn(cfg, 'coach') && cfg.features.self_learning?.enabled !== false && !t.stages.close?.retro_done) {
      steps.push({ who: 'coach', action: 'spawn', outputs: [`${dirRel}/09-retro.md`, `${dirRel}/09-retro.json`], then: `orgtomo learn propose ${key}` });
    }
    if (agentOn(cfg, 'cartographer')) steps.push({ who: 'cartographer', action: 'spawn', note: `Refresh the Org Brain for what this ticket changed: orgtomo brain sync ${cfg.pipeline.brain_base}`, optional: true });
  }
  for (const b of def.before || []) {
    if (!agentOn(cfg, b)) continue;
    if (b !== 'baseline') continue;
    const state = baselineState(root, key);
    if (state.status === 'failed') {
      // A backup that could not be taken is a tool problem, not something another attempt by an agent can fix.
      return { ...base, do: [{ who: 'lead', action: `orgtomo block ${key} --reason "Backup failed for ${state.failed.join(', ')}. The Builder cannot start without a backup."` }], say: 'The Baseline could not back up every component. Block the ticket so the human sees why; do not spawn the Builder.' };
    }
    if (state.status !== 'ok') steps.push({ who: 'baseline', action: 'spawn', outputs: [`${dirRel}/00-baseline.md`, `${dirRel}/00-baseline.json`], then: `orgtomo baseline check ${key}` });
  }
  if (!agentOn(cfg, def.owner)) steps.push({ who: 'lead', action: `orgtomo submit ${key} ${t.stage}`, note: `${def.owner} is switched off; this stage is skipped.` });
  else {
    steps.push({
      who: def.owner, action: 'spawn', mode: light ? 'light' : 'full', attempt: (st.attempts || 0) + 1,
      inputs: inputsFor(root, key),
      outputs: [`${dirRel}/${def.output}.md`, `${dirRel}/${def.output}.json`], contract: def.contract,
      then: `orgtomo submit ${key} ${t.stage}`,
      redo: ['gates_failed', 'rejected'].includes(st.status) ? `Previous attempt failed. Give the agent ${dirRel}/verify-${t.stage}.md and have it fix exactly those points.` : undefined,
    });
  }
  // Work the result does not depend on is left out when the budget of the ticket is used up, and that is said. Nothing else is left out.
  const left = [];
  for (const s of steps.filter((x) => x.optional)) {
    const b = budgetAllows(root, cfg, key, { work: 'optional-step', optional: true });
    if (b.decision !== 'run') { steps.splice(steps.indexOf(s), 1); left.push({ who: s.who, why: b.message }); }
  }
  if (left.length) base.left_out_for_budget = left;
  return { ...base, mode: light ? 'light' : 'full', do: steps, say: `Stage "${t.stage}". Spawn the agents in this order, one at a time. Include the ticket key ${key} in every prompt.` };
}

function inputsFor(root, key) {
  const dir = layout(root).ticketDir(key);
  return listFiles(dir).filter((f) => /^(0\d-[a-z-]+\.(md|json)|updates\.md|context-pack\.md|verify-[a-z]+\.md)$/.test(f)).map((f) => `vault/tickets/${key}/${f}`);
}
/** Where the baseline of a ticket stands: missing, invalid, failed (a backup could not be taken) or ok. */
export function baselineState(root, key) {
  const c = readContract(root, key, '00-baseline');
  if (!c) return { status: 'missing' };
  if (c.__invalid_json || validateContract(c, 'baseline').length) return { status: 'invalid' };
  const failed = c.backups.filter((b) => b.status === 'failed').map((b) => b.ref);
  return failed.length ? { status: 'failed', failed } : { status: 'ok' };
}

/** Official-doc evidence cited by a stage whose quote the engine could not find on the page. */
export function unverifiedDocs(root, key, stageId) {
  if (!stageId) return [];
  const def = stagesOf(root).find((s) => s.id === stageId);
  const c = def?.output && readContract(root, key, def.output);
  if (!c || c.__invalid_json) return [];
  const ledger = listEvidence(root, key);
  const out = [];
  for (const id of new Set(collectProof(c))) {
    const e = ledger.find((x) => x.id === id);
    if (!e || e.kind !== 'doc') continue;
    let verified = e.meta?.quote_verified;
    let url = e.command;
    if (verified === undefined) { try { const p = readEvidencePayload(root, key, id).payload || {}; verified = p.quote_verified; url = p.url || url; } catch { /* payload missing */ } }
    if (verified !== true) out.push({ id, url });
  }
  return out;
}
const unverifiedDocsNote = (root, key, stageId) => {
  const list = unverifiedDocs(root, key, stageId);
  return list.length ? ` Tell the human that the engine could not confirm ${list.length} official-documentation quote(s) by fetching the page, and list the links so they can open them: ${list.map((d) => `${d.id} ${d.url}`).join(' ; ')}` : '';
};

// ------------------------------------------------------------------ submit

function ctxFor(root, cfg, t, def, output) {
  const dir = layout(root).ticketDir(t.key);
  return {
    root, cfg, key: t.key, ticket: t, def, output, dir,
    contract: readContract(root, t.key, output),
    evidence: listEvidence(root, t.key),
    read: (name) => { const c = readContract(root, t.key, name); return c && !c.__invalid_json ? c : null; },
  };
}

/**
 * Who may approve or reject: a person, through a channel of their own. One more case: in a demo project the demo decides as a
 * simulated person, and writes that into the note. The source "demo" counts nowhere else.
 */
const decisionSource = (root, source) => trustedHumanSource(source) || (source === 'demo' && (() => { try { return readLayout(root).demo?.marker === DEMO_MARKER; } catch { return false; } })());

/** Kinds of evidence that are not a look at the org, the source or the org map. */
const NOT_A_CHECK = ['human', 'doc', 'answer', 'scope', 'canary'];

/**
 * Files of earlier stages that are not the files that passed their checks, or that a person approved.
 * A gate reads earlier outputs (the plan, the reproduction, the build). They count only as they were when they were accepted.
 * @returns {object[]} one failing gate result, or none
 */
function changedInputs(root, t, before) {
  const dir = layout(root).ticketDir(t.key);
  const details = [];
  const look = (name, want, how, stage) => {
    const f = path.join(dir, `${name}.json`);
    const now = exists(f) ? fileDigest(f) : null;
    if (now !== want) details.push(`${name}.json ${now ? 'was changed' : 'is missing'} since ${how} (stage "${stage}"). What was accepted is not what is there now. Put the accepted file back, or let the stage be done again: orgtomo human reject ${t.key} <why> or a changed requirement`);
  };
  for (const def of stagesFor(root, t)) {
    if (def.id === before) break;
    const st = t.stages?.[def.id];
    if (!def.output || !st || st.status !== 'done') continue;
    const want = st.approved?.digest || st.checked_digest;
    if (want) look(def.output, want, st.approved?.digest ? 'a person approved it' : 'it passed its checks', def.id);
    for (const [name, digest] of Object.entries(st.with || {})) look(name, digest, 'the stage that used it passed its checks', def.id);
  }
  return details.length ? [{ id: 'stage-inputs', type: 'integrity', ok: false, details, why: 'A stage is judged against the plan, the reproduction and the build as they were accepted. A file that was changed or removed afterwards backs nothing.' }] : [];
}

function writeGateReport(root, t, stage, results, extra = '') {
  const lines = results.map((r) => `### ${r.ok ? 'PASS' : 'FAIL'}  ${r.id}  (${r.type})\n\n${r.why}\n${r.details.map((d) => `\n- ${d}`).join('')}\n`);
  writeText(path.join(layout(root).ticketDir(t.key), `verify-${stage}.md`), `${formatFrontmatter({ type: 'gate-report', ticket: t.key, stage, passed: results.every((r) => r.ok), at: nowIso(), attempt: t.stages[stage]?.attempts || 1 })}# Gate report: ${stage}\n\n${extra}${lines.join('\n')}`);
}

/**
 * An agent says its stage output is complete. The engine runs the gates.
 * @returns {{passed: boolean, failed?: object[], next: string}}
 */
export function submit(root, cfg, key, stageId, { actor } = {}) {
  const t = forWrite(root, key);
  if (t.status !== 'running') fail(`Ticket ${key} is ${t.status}. Nothing can be submitted now.`, 'NOT_RUNNING');
  if (t.stage !== stageId) fail(`Ticket ${key} is in stage "${t.stage}", not "${stageId}".`, 'WRONG_STAGE');
  if (stageId === 'handoff') return submitRetest(root, cfg, t, { actor });
  const def = stageDef(root, stageId);
  const off = !agentOn(cfg, def.owner);
  if (!off && actor && actor !== def.owner && actor !== 'human') fail(`Stage "${stageId}" is submitted by the ${def.owner}, not by "${actor}".`, 'WRONG_ACTOR');
  const st = (t.stages[stageId] ||= { status: 'pending', attempts: 0 });
  if (['awaiting_lead', 'awaiting_approval', 'done'].includes(st.status)) fail(`Stage "${stageId}" was already submitted and passed its gates.`);
  st.attempts = (st.attempts || 0) + 1;
  st.submitted_at = nowIso();
  if (off) { st.status = 'done'; st.skipped = `${def.owner} is off`; return finishStage(root, cfg, t, def); }

  // The gates are never skipped, made smaller or replaced because of a budget. When a limit is reached the ticket waits for a person.
  const budget = budgetAllows(root, cfg, key, { work: 'gate' });
  if (budget.decision === 'wait_for_human') return { passed: false, waiting_for_budget: true, reached: budget.reached, next: `Stop. ${budget.message}` };

  const ctx = ctxFor(root, cfg, t, def, def.output);
  if (ctx.contract?.__invalid_json) ctx.contract = null;
  const results = [...changedInputs(root, t, stageId), ...runGates(ctx, def.gates || [])];
  writeGateReport(root, t, stageId, results);
  const failed = results.filter((r) => !r.ok && !r.skipped);
  const needsHuman = failed.find((r) => r.needs_human);
  if (needsHuman && failed.every((r) => r.needs_human)) {
    st.status = 'awaiting_answer';
    st.attempts -= 1;
    t.status = 'awaiting_human';
    t.await = { kind: needsHuman.needs_human, stage: stageId, details: needsHuman.details, since: nowIso() };
    save(root, t, { event: 'needs_human', stage: stageId, kind: needsHuman.needs_human });
    return { passed: false, awaiting: needsHuman.needs_human, next: `Stop. Ask the human: ${needsHuman.details.join(' | ')}` };
  }
  if (failed.length) {
    st.status = 'gates_failed';
    for (const r of failed) {
      observe(root, { ticket: key, stage: stageId, agent: def.owner, kind: 'mistake', source: 'gate', signature: `gate:${r.id}`, fact: `Gate ${r.id} failed at ${stageId} (attempt ${st.attempts}): ${r.details.slice(0, 3).join('; ')}` });
    }
    const max = Number(cfg.pipeline.attempts?.max ?? 2);
    if (st.attempts >= max) {
      escalate(root, cfg, t, `Stage "${stageId}" failed its gates ${st.attempts} time(s): ${failed.map((r) => r.id).join(', ')}.`);
      return { passed: false, failed, escalated: true, next: `Stop. Read vault/tickets/${key}/escalation.md to the human.` };
    }
    save(root, t, { event: 'gates_failed', stage: stageId, gates: failed.map((r) => r.id) });
    return { passed: false, failed, next: `Gates failed. Fix exactly what vault/tickets/${key}/verify-${stageId}.md lists, then submit again (attempt ${st.attempts + 1} of ${max}).` };
  }
  if (stageId === 'test' && ctx.contract?.org) { try { writeManifest(root, cfg, key, ctx.contract, results); } catch { /* the manifest is a record for the comparison of orgs; the gates decided */ } }
  // What passed the gates is this exact file. An approval later is an approval of this digest.
  st.checked_digest = fileDigest(path.join(layout(root).ticketDir(key), `${def.output}.json`));
  // The build was judged with the baseline as it was then: later stages read the same baseline.
  if (stageId === 'build') { const base = path.join(layout(root).ticketDir(key), '00-baseline.json'); if (exists(base)) st.with = { '00-baseline': fileDigest(base) }; }
  if (st.attempts === 1) observe(root, { ticket: key, stage: stageId, agent: def.owner, kind: 'good', source: 'gate', signature: `first-pass:${stageId}`, fact: `All ${results.length} gates of ${stageId} passed on the first attempt.` });
  if (stageId === 'review') {
    for (const f of (ctx.contract.findings || []).filter((x) => x.severity !== 'minor')) {
      observe(root, { ticket: key, stage: 'review', agent: cfg.agents.agents[f.agent] ? f.agent : 'builder', kind: 'mistake', source: 'reviewer', signature: `review:${f.severity}`, fact: `Reviewer finding (${f.severity})${f.component ? ` on ${f.component}` : ''}: ${f.text}`, evidence: f.proof });
    }
  }
  const lite = t.path === 'lite';
  if (def.lead_verify && !(lite && stageId !== 'build')) {
    st.status = 'awaiting_lead';
    save(root, t, { event: 'gates_passed', stage: stageId });
    return { passed: true, next: `Gates passed. The Lead now re-checks one claim: orgtomo next ${key}` };
  }
  return afterVerified(root, cfg, t, def);
}

/** The Lead re-checked one claim against fresh evidence. */
export function leadVerify(root, cfg, key, stageId, { claim, evidence, result, note, actor } = {}) {
  const t = forWrite(root, key);
  const def = stageDef(root, stageId);
  const st = t.stages[stageId];
  if (t.stage !== stageId || st?.status !== 'awaiting_lead') fail(`Stage "${stageId}" of ${key} is not waiting for the Lead's check.`);
  if (actor && !['lead', 'human'].includes(actor)) fail('Only the Lead verifies a stage.', 'WRONG_ACTOR');
  if (!['match', 'mismatch'].includes(result)) fail('--result must be match or mismatch.');
  const contract = readContract(root, key, def.output);
  const claims = contract?.claims || [];
  if (claims.length && !claims.some((c) => c.id === claim)) fail(`Claim "${claim}" is not in ${def.output}.json. Claims: ${claims.map((c) => c.id).join(', ')}`);
  const e = listEvidence(root, key).find((x) => x.id === evidence);
  if (!e) fail(`Evidence ${evidence} is not in the ledger. Run the check with an orgtomo command so it is recorded.`);
  if (e.at < st.submitted_at) fail(`Evidence ${evidence} is older than the submission. The check must be done again, now.`);
  if (actor === 'lead' && e.actor !== 'lead') fail(`Evidence ${evidence} was produced by "${e.actor}". The Lead must run the check itself.`);
  // A check is something that ran, worked, and is still on record as it was.
  if (result === 'match') {
    if (e.ok === false) fail(`Evidence ${evidence} is a run that failed (${e.summary || e.kind}). A failed run shows nothing; run the check again.`, 'BAD_EVIDENCE');
    // What the Lead looked at: the org, the source, or the map of the org. A note, a page of documentation or a stored answer is not a look.
    if (NOT_A_CHECK.includes(e.kind)) fail(`Evidence ${evidence} is "${e.kind}" evidence. The Lead's check is something the Lead read or ran itself: a query, a record read, a test run, a retrieve, a look at the org map or at a file.`, 'BAD_EVIDENCE');
    const v = verifyReceipt(root, key, evidence);
    if (!v.ok) fail(`Evidence ${evidence} cannot stand behind the check: ${v.reason || 'its saved result does not verify'}. Run the check again.`, 'BAD_EVIDENCE');
  }
  st.lead_check = { claim, evidence, result, note: note || '', at: nowIso() };
  if (result === 'mismatch') {
    st.status = 'gates_failed';
    observe(root, { ticket: key, stage: stageId, agent: def.owner, kind: 'mistake', source: 'lead', signature: `lead:mismatch:${stageId}`, fact: `Lead re-checked claim ${claim} of ${stageId} and the org did not match the report. ${note || ''}`.trim(), evidence: [evidence] });
    appendLine(path.join(layout(root).ticketDir(key), `verify-${stageId}.md`), `\n## Lead check: MISMATCH\n\nClaim ${claim} did not hold against ${evidence}. ${note || ''}\n`);
    if (st.attempts >= Number(cfg.pipeline.attempts?.max ?? 2)) { escalate(root, cfg, t, `The Lead's check of "${stageId}" found a claim that does not match the org (claim ${claim}).`); return { ok: false, escalated: true }; }
    save(root, t, { event: 'lead_mismatch', stage: stageId, claim });
    return { ok: false, next: `Send the stage back to the ${def.owner} with the mismatch: orgtomo next ${key}` };
  }
  appendLine(path.join(layout(root).ticketDir(key), `verify-${stageId}.md`), `\n## Lead check: match\n\nClaim ${claim} re-checked against ${evidence}. ${note || ''}\n`);
  return { ok: true, ...afterVerified(root, cfg, t, def) };
}

function afterVerified(root, cfg, t, def) {
  const st = t.stages[def.id];
  if (approvalStages(cfg).includes(def.id) && !verdictFails(root, t, def)) {
    st.status = 'awaiting_approval';
    t.status = 'awaiting_human';
    t.await = { kind: 'approval', stage: def.id, digest: st.checked_digest || null, intent: t.intent?.digest || null, since: nowIso() };
    save(root, t, { event: 'awaiting_approval', stage: def.id, digest: st.checked_digest || null });
    return { passed: true, awaiting: 'approval', next: `Stop. Summarise the result for the human and ask for /orgtomo:approve ${t.key}` };
  }
  st.status = 'done';
  return finishStage(root, cfg, t, def);
}

function verdictFails(root, t, def) {
  if (!def.on_verdict) return false;
  const c = readContract(root, t.key, def.output);
  return c && c[def.on_verdict.field] === def.on_verdict.fail_value;
}

/** A stage is complete: loop back on a failing verdict, otherwise move on. */
function finishStage(root, cfg, t, def) {
  const key = t.key;
  if (verdictFails(root, t, def)) {
    const c = readContract(root, key, def.output);
    const reasons = (c.failures || c.findings || []).map((f) => f.why || f.text).slice(0, 5);
    const build = buildOrg(cfg).name;
    const cls = classifyFailure(root, t, def.id, c, c.org || build);
    const d = decide(root, cfg, { ticket: t, stage: def.id, target: build, kind: cls.kind, artifact: currentArtifact(root, key)?.id || null, result: sha256(JSON.stringify(c)), reason: reasons.join('; ') });
    t.loops = d.used; // the number shown is the number in the store
    t.repair = { used: d.used, limit: d.cap, last_failure: d.failure_key };
    if (d.decision === 'hold' || d.decision === 'blocked' || d.decision === 'retry') {
      // Not a failed expectation: nothing is charged, and nothing loops by itself.
      const why = `${def.id} reported a failure, and it is not counted as a failed expectation: ${FAILURE_KINDS[d.kind].text}. ${reasons.join('; ')}`.trim();
      if (d.decision === 'retry') {
        t.stages[def.id] = { ...t.stages[def.id], status: 'pending' };
        save(root, t, { event: 'infra_retry', stage: def.id, failure: d.failure_key });
        return { passed: true, verdict: 'fail', retry: true, repairs_used: d.used, next: `A tool or the network failed. No repair was used. Run the stage again: orgtomo next ${key}` };
      }
      // The stage is open again: when a person has settled the hold, the same agent hands in a new report. The attempts are kept.
      t.stages[def.id] = { ...t.stages[def.id], status: 'pending' };
      holdTicket(root, cfg, t, { kind: d.decision === 'blocked' ? 'infra' : d.hold, reason: why });
      return { passed: true, verdict: 'fail', hold: d.decision === 'blocked' ? 'infra' : d.hold, repairs_used: d.used, next: `Stop. No repair was used. Tell the human why the ticket waits: ${why}` };
    }
    const blamed = def.id === 'review' ? (c.findings || []).map((f) => f.agent).find(Boolean) || 'builder' : (c.failures || [])[0]?.suspected_stage === 'plan' ? 'planner' : 'builder';
    if (!d.replayed) observe(root, { ticket: key, stage: def.id, agent: blamed, kind: 'mistake', source: def.id === 'review' ? 'reviewer' : 'engine', signature: `loop:${def.id}`, fact: `${def.id} sent the ticket back to ${def.on_verdict.goto} (${d.decision === 'repair' ? `repair ${d.repair_n} of ${d.cap}` : 'no repair left'}): ${reasons.join('; ')}`, evidence: (c.failures || c.findings || []).flatMap((f) => f.proof || []).slice(0, 5) });
    if (d.decision === 'escalate') {
      escalate(root, cfg, t, `${def.id} failed and the ticket has used its ${d.cap} repair(s). There is no further build without a human decision.`);
      return { passed: true, verdict: 'fail', escalated: true, repairs_used: d.used, next: `Stop. Read vault/tickets/${key}/escalation.md to the human.` };
    }
    const ids = stagesFor(root, t).map((s) => s.id);
    const redo = ids.slice(ids.indexOf(def.on_verdict.goto), ids.indexOf(def.id) + 1);
    for (const id of redo) {
      if (t.stages[id]) t.stages[id] = { status: 'pending', attempts: 0, previous_rounds: (t.stages[id].previous_rounds || 0) + 1 };
    }
    endDecisions(root, key, { stages: redo, reason: `${def.id} failed; the work is done again (repair ${d.repair_n})` });
    t.stage = def.on_verdict.goto;
    if (!d.replayed) appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} loop ${d.repair_n}: back to ${def.on_verdict.goto}\n\n${def.id} did not pass. This is repair ${d.repair_n} of ${d.cap}. Reasons:\n${reasons.map((r) => `- ${r}`).join('\n')}\n\nThe previous outputs stay in place as reference; the ${def.on_verdict.goto} stage must address every reason above.\n`);
    save(root, t, { event: 'loop', from: def.id, to: def.on_verdict.goto, loop: d.repair_n, failure: d.failure_key });
    return { passed: true, verdict: 'fail', loop: d.repair_n, repairs_used: d.used, next: `Back to ${def.on_verdict.goto} (repair ${d.repair_n} of ${d.cap}): orgtomo next ${key}` };
  }
  if (def.id === 'understand') {
    const u0 = readContract(root, key, '01-understanding');
    if (u0 && !u0.__invalid_json) { const intent = recordIntent(root, key, u0); t.intent = { rev: intent.rev, digest: intent.digest }; }
    decidePath(root, cfg, t);
    // The first pack was built from the ticket text alone. Now the Analyst has named the components: rebuild it around them.
    try {
      const u = readContract(root, key, '01-understanding');
      contextPack(root, cfg, key, { terms: packTerms(readContract(root, key, '00-ticket') || {}), refs: (u?.affected || []).map((a) => a.component) });
    } catch { /* no Brain yet: the pack stays as it is */ }
  }
  t.stage = nextStageId(root, t, def.id);
  // Before the first file is edited: remember what the source looked like, so that the build can be compared with it.
  if (t.stage === 'build') { try { recordBase(root, cfg, key); } catch { /* no source folder yet: the build gate says so */ } }
  if (t.stage === 'build' || t.stage === 'test') { try { storeMatrix(root, cfg, key); } catch { /* derived again when the test gate runs */ } }
  if (t.stage === 'handoff') return enterHandoff(root, cfg, t);
  if (t.stage === 'done') {
    t.status = 'done';
    if (t.loops === 0) observe(root, { ticket: key, stage: 'done', agent: 'lead', kind: 'good', source: 'engine', signature: 'clean-ticket', fact: `Ticket ${key} finished with no loop back.` });
    save(root, t, { event: 'done' });
    return { passed: true, done: true, next: 'Ticket is done.' };
  }
  save(root, t, { event: 'stage_done', stage: def.id });
  return { passed: true, next: `orgtomo next ${key}` };
}

/**
 * What kind of failure does a failing test report describe? The engine decides
 * from what it verified itself, not from the wording of the report:
 * a failed expectation needs a check by the engine that says FAIL on this build
 * in this org, or a test run in the ledger that failed.
 */
function classifyFailure(root, t, stageId, c, orgName) {
  if (stageId === 'review') return { kind: 'review-changes', acceptance: [] };
  const byId = new Map(listEvidence(root, t.key).map((e) => [e.id, e]));
  const artifact = currentArtifact(root, t.key);
  const failedClaims = listClaims(root, t.key, { current: true }).filter((x) => x.outcome === 'FAIL' && x.scope.org === orgName && (!artifact || x.scope.artifact === artifact.id));
  const cited = [...(c.results || []).filter((r) => r.outcome === 'fail').flatMap((r) => r.proof || []), ...(c.regression || []).filter((r) => r.outcome === 'fail').map((r) => r.evidence), ...(c.repro_rerun?.outcome === 'still_failing' ? c.repro_rerun.proof || [] : [])];
  const failedRuns = cited.map((id) => byId.get(id)).filter((e) => e && e.org === orgName && e.kind === 'apex-test' && e.ok === false && (!artifact || artifact.org !== e.org || e.at > artifact.at));
  // The same check failed and passed on this build, with nothing changed in between: nobody knows which one is true.
  const passed = listClaims(root, t.key, { current: true }).filter((x) => x.outcome === 'PASS' && x.scope.org === orgName && (!artifact || x.scope.artifact === artifact.id) && claimStands(root, t.key, x).ok);
  const twin = (a) => passed.some((b) => b.subject === a.subject && (b.field || '') === (a.field || '') && b.operator === a.operator && JSON.stringify(b.expected) === JSON.stringify(a.expected));
  if (failedClaims.length && failedClaims.every(twin) && !failedRuns.length) return { kind: 'untrusted-assertion', acceptance: [], flaky: failedClaims.map((x) => x.id) };
  if (failedClaims.length || failedRuns.length) return { kind: 'failed-assertion', acceptance: uniq(failedClaims.map((x) => x.acceptance).filter(Boolean)) };
  const said = new Set((c.failures || []).map((x) => x.kind).filter(Boolean));
  if (said.size === 1 && said.has('missing-data')) return { kind: 'missing-data', acceptance: [] };
  if (said.size === 1 && said.has('access')) return { kind: 'denied-access', acceptance: [] };
  if (said.size === 1 && said.has('environment')) return { kind: 'transient', acceptance: [] };
  return { kind: 'untrusted-assertion', acceptance: [] };
}

/** Stop a ticket for a reason that is not a failed expectation. It waits for a human; nothing is charged. */
function holdTicket(root, cfg, t, { kind, reason }) {
  const text = redactInside(String(reason).trim(), cfg.safety);
  t.blocked = { status: 'running', await: null };
  t.status = 'blocked';
  t.await = { kind: 'blocked', block_kind: kind, stage: t.stage, reason: text, by: 'engine', since: nowIso() };
  appendLine(path.join(layout(root).ticketDir(t.key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} waiting at ${t.stage} (${kind})\n\n${text}\n`);
  save(root, t, { event: 'blocked', stage: t.stage, by: 'engine', block_kind: kind });
}

/** The lite path is decided by facts in the Analyst's contract, never by wish. */
function decidePath(root, cfg, t) {
  const u = readContract(root, t.key, '01-understanding');
  const lite = cfg.pipeline.lite || {};
  const affected = u?.affected || [];
  const why = [];
  if (!cfg.features.lite_path || lite.enabled === false) why.push('the lite path is switched off');
  if (routeOf(t) === 'bug') why.push('a bug is reproduced and fixed on the full path');
  if (u?.lite_candidate !== true) why.push('the Analyst did not mark it as a lite candidate');
  if (u?.risk !== 'low') why.push(`the risk is ${u?.risk || 'not stated'}`);
  if (!affected.length || affected.length > Number(lite.max_components ?? 3)) why.push(`${affected.length} component(s); the lite path takes 1 to ${Number(lite.max_components ?? 3)}`);
  for (const a of affected) {
    const type = parseRef(a.component).type;
    // Who may do what, what runs by itself, what the org talks to, and anything that is removed: always the full path.
    if (NEVER_LITE.includes(type)) why.push(`${a.component}: a change to ${type} decides access, automation or integration`);
    else if (a.change === 'remove') why.push(`${a.component}: something is removed`);
    else if (type === 'CustomField' || type === 'CustomObject') { if (!(lite.allowed_field_changes || []).includes(a.change)) why.push(`${a.component}: ${a.change ? `a "${a.change}" change` : 'a change whose kind is not stated'} is not one of ${(lite.allowed_field_changes || []).join(', ') || '(none)'}`); }
    else if (!(lite.allowed_types || []).includes(type)) why.push(`${a.component}: ${type} is not a lite type`);
  }
  const ok = why.length === 0;
  t.path = ok ? 'lite' : 'full';
  t.history.push({ at: nowIso(), event: 'path', path: t.path, why: ok ? 'low risk, small, and only changes the lite path allows' : why.join('; ') });
}

function escalate(root, cfg, t, reason) {
  const dir = layout(root).ticketDir(t.key);
  const reports = listFiles(dir).filter((f) => /^verify-.*\.md$/.test(f));
  const rounds = t.history.filter((h) => ['gates_failed', 'loop', 'lead_mismatch'].includes(h.event));
  writeText(path.join(dir, 'escalation.md'), `${formatFrontmatter({ type: 'escalation', ticket: t.key, stage: t.stage, loops: t.loops, at: nowIso() })}# ${t.key} stopped: a human decision is needed\n\n**Why it stopped:** ${reason}\n\n**Where:** stage "${t.stage}". Repairs used: ${t.loops} of ${repairCap(cfg)}.\n\n## What happened, in order\n\n${rounds.map((h) => `- ${h.at.slice(0, 16)} ${h.event}${h.stage ? ` at ${h.stage}` : ''}${h.gates ? `: ${h.gates.join(', ')}` : ''}${h.from ? `: ${h.from} -> ${h.to}` : ''}`).join('\n') || '- (no earlier failures recorded)'}\n\n## Read these\n\n${reports.map((f) => `- [[tickets/${t.key}/${f.replace(/\.md$/, '')}]]`).join('\n')}\n- [[tickets/${t.key}/updates]]\n\n## Your options\n\n${(t.loops || 0) >= repairCap(cfg) ? `- the ticket has used its ${repairCap(cfg)} repair(s): the team does not build again by itself. If the requirement changed, adopt the change and open a new line of work: \`orgtomo human new-line ${t.key} <what changed>\`\n` : `- \`/orgtomo:resume ${t.key} <direction>\` to give a direction and let the team try again from the plan (the repair count stays at ${t.loops || 0})\n`}- \`/orgtomo:hold ${t.key}\` to park the ticket\n- take the ticket over yourself\n`);
  t.status = 'escalated';
  t.await = { kind: 'escalation', reason, since: nowIso() };
  observe(root, { ticket: t.key, stage: t.stage, agent: 'lead', kind: 'mistake', source: 'engine', signature: `escalated:${t.stage}`, fact: `Ticket stopped at ${t.stage}: ${reason}` });
  save(root, t, { event: 'escalated', reason });
}

// ------------------------------------------------------------------ handoff

function enterHandoff(root, cfg, t) {
  t.handoff = { index: 0, targets: (cfg.pipeline.targets || []).map((x) => ({ org: x.org, tool: x.tool, retest: Boolean(x.retest) && !isProduction(getOrg(cfg, x.org)), status: 'pending' })) };
  if (!t.handoff.targets.length) { t.stage = 'close'; save(root, t, { event: 'no_targets' }); return { passed: true, next: `orgtomo next ${t.key}` }; }
  save(root, t, { event: 'handoff_started' });
  return { passed: true, next: `orgtomo handoff pack ${t.key}` };
}

function nextHandoff(root, cfg, t) {
  const target = t.handoff.targets[t.handoff.index];
  const key = t.key;
  if (target.status === 'pending') return { do: [{ who: 'lead', action: `orgtomo handoff pack ${key}` }], say: `Build the deploy pack for ${target.org}.` };
  if (target.status === 'deployed') return { do: [{ who: 'lead', action: `orgtomo handoff parity ${key}` }], say: `The human deployed to ${target.org}. Check that the org matches the build (read-only).` };
  if (target.status === 'failed') {
    const b = buildOrg(cfg).name;
    return { do: [{ who: 'reproducer', action: 'spawn', org: b, note: `The retest in ${target.org} failed for ${(target.failure?.acceptance || []).join(', ') || 'the ticket'}. Find out whether ${b} shows the same failure on the same build: observe there and assert the same expectation (orgtomo org read / orgtomo claim assert, --org ${b}). If the check says FAIL: orgtomo handoff confirm-failure ${key}. If ${b} behaves correctly: orgtomo handoff target-only ${key} --reason "<what is different in ${target.org}>". Change nothing in ${target.org} and write no fix.` }], say: `A failure in ${target.org} is repaired only when the build org shows it too. Otherwise it is a difference between the orgs, and no code is changed for it.` };
  }
  if (target.status === 'parity_ok') {
    return { do: [{ who: 'tester', action: 'spawn', org: target.org, outputs: [`vault/tickets/${key}/05-qa-${target.org}.md`, `vault/tickets/${key}/05-qa-${target.org}.json`], contract: 'qa', then: `orgtomo submit ${key} handoff` }], say: `Retest in ${target.org} with the same tests as 05-qa.` };
  }
  return { do: [], say: 'Waiting.' };
}

/** Called by the deploy pack builder once the pack exists. */
export function markPackReady(root, cfg, key, { digest = null } = {}) {
  const t = forWrite(root, key);
  const target = t.handoff?.targets[t.handoff.index] || fail(`Ticket ${key} is not in handoff.`);
  if (!['pending', 'pack_ready'].includes(target.status)) fail(`The target ${target.org} is "${target.status}" for ${key}. A pack is marked ready only before a deploy was confirmed there.`, 'WRONG_STAGE');
  target.status = 'pack_ready';
  target.pack = { digest, at: nowIso() };
  delete target.parity_hold;
  t.status = 'awaiting_human';
  t.await = { kind: 'deploy', org: target.org, since: nowIso() };
  return save(root, t, { event: 'pack_ready', org: target.org });
}

/** Record the result of a parity check on the current target. */
export function recordParity(root, cfg, key, result) {
  const t = forWrite(root, key);
  const target = t.handoff?.targets[t.handoff.index] || fail(`Ticket ${key} is not in handoff.`);
  if (target.status !== 'deployed') fail(`The human has not confirmed the deploy to ${target.org} yet.`);
  if (!result.ok) {
    t.status = 'awaiting_human';
    t.await = { kind: 'deploy', org: target.org, problem: result.rows.filter((r) => !['same', 'gone', 'check_manually'].includes(r.status)).map((r) => `${r.ref} ${r.status === 'still_present' ? 'is still there (planned as deleted)' : r.status}`).join(', '), since: nowIso() };
    target.status = 'pack_ready';
    observe(root, { ticket: key, stage: 'handoff', agent: 'lead', kind: 'mistake', source: 'engine', signature: `parity:${target.tool}`, fact: `After the human deploy, ${target.org} did not match the build: ${t.await.problem}`, evidence: [result.evidence] });
    save(root, t, { event: 'parity_failed', org: target.org });
    return { ok: false, next: `Stop. Show the human the differences; they redeploy and run /orgtomo:deployed ${target.org} ${key} again.` };
  }
  if (result.holds?.length) {
    // The files match and the org is not ready: the wrong version of a flow is active, or something that must be there is missing.
    // Nothing is wrong with the build, so no repair is used. The person who deployed corrects the target and confirms again.
    const owner = target.deploy?.by || null;
    const problems = result.holds.map((h) => h.problem);
    target.status = 'pack_ready';
    target.parity_hold = { at: nowIso(), evidence: result.evidence, problems, owner };
    t.status = 'awaiting_human';
    t.await = { kind: 'deploy', org: target.org, block_kind: 'parity_hold', owner, problem: problems.join('; '), since: nowIso() };
    appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} waiting: ${target.org} is not ready (parity hold)\n\nThe components in ${target.org} match the build, and the org still does not run it:\n${problems.map((p) => `- ${p}`).join('\n')}\n\nOwner: ${owner || 'the person who deployed'}. Nothing is rebuilt and no repair is used. After the correction in ${target.org}: /orgtomo:deployed ${target.org} ${key}\n`);
    save(root, t, { event: 'parity_hold', org: target.org, owner });
    return { ok: false, hold: 'PARITY_HOLD', owner, problems, repairs_used: repairsUsed(root, key), next: `Stop. No repair is used and nothing is rebuilt. Tell ${owner || 'the person who deployed'} what to correct in ${target.org}; they confirm again with /orgtomo:deployed ${target.org} ${key}.` };
  }
  delete target.parity_hold;
  target.parity = result.evidence;
  const tell = result.warnings?.length ? ` Tell the human first: ${result.warnings.join(' ')}` : '';
  if (target.retest) { target.status = 'parity_ok'; save(root, t, { event: 'parity_ok', org: target.org }); return { ok: true, next: `orgtomo next ${key}${tell}` }; }
  const moved = advanceTarget(root, cfg, t);
  return { ok: true, ...moved, next: `${moved.next}${tell}` };
}

/**
 * Where the change went, target by target, with three things kept apart: that a human said they deployed it,
 * what Orgtomo itself checked in that org afterwards, and whether a person confirmed that it works there.
 * @returns {{org: string, production: boolean, state: string, handed_over: object|null, checked_by_orgtomo: string, confirmed_by_a_person: object|null}[]}
 */
export function deliveryOf(cfg, t) {
  return (t.handoff?.targets || []).map((x) => {
    const production = isProduction(getOrg(cfg, x.org));
    const checked = x.status === 'handed_off' ? 'nothing: this org is not connected to Orgtomo'
      : ['verified', 'parity_ok'].includes(x.status) && x.parity ? (x.retest && x.status === 'verified' ? 'the components were compared with the build, and the change was retested there' : 'the components were compared with the build (read-only); the behaviour was not tested there')
        : 'not yet';
    return { org: x.org, production, state: x.status, handed_over: x.deploy ? { by: x.deploy.by, at: x.deploy.at, reference: x.deploy.reference, pack: x.deploy.pack } : null, checked_by_orgtomo: checked, confirmed_by_a_person: x.business_verified || null };
  });
}

function advanceTarget(root, cfg, t, status = 'verified') {
  t.handoff.targets[t.handoff.index].status = status;
  t.handoff.index += 1;
  if (t.handoff.index >= t.handoff.targets.length) { t.stage = 'close'; save(root, t, { event: 'handoff_done' }); return { next: `orgtomo next ${t.key}` }; }
  save(root, t, { event: 'target_verified' });
  return { next: `orgtomo handoff pack ${t.key}` };
}

function submitRetest(root, cfg, t, { actor }) {
  const target = t.handoff.targets[t.handoff.index];
  if (target.status !== 'parity_ok') fail(`Nothing to submit for ${target.org} now.`);
  if (actor && !['tester', 'human'].includes(actor)) fail('The retest is submitted by the Tester.', 'WRONG_ACTOR');
  const budget = budgetAllows(root, cfg, t.key, { work: 'gate' });
  if (budget.decision === 'wait_for_human') return { passed: false, waiting_for_budget: true, reached: budget.reached, next: `Stop. ${budget.message}` };
  const def = { id: 'handoff', contract: 'qa', output: `05-qa-${target.org}` };
  const ctx = ctxFor(root, cfg, t, def, def.output);
  if (ctx.contract?.__invalid_json) ctx.contract = null;
  // The same assurance as in the build org: the gates of the test stage, applied to the report of the target org.
  const testGates = stagesOf(root).find((s) => s.id === 'test')?.gates || ['contract', 'evidence', 'assertion-referee', 'claim-proof', 'data-safe'];
  const results = [...changedInputs(root, t, 'handoff'), ...runGates(ctx, testGates)];
  const wrongOrg = ctx.contract && ctx.contract.org !== target.org ? [{ id: 'org', type: 'org-check', ok: false, details: [`the retest must run in ${target.org}, the contract says ${ctx.contract.org}`], why: 'Retest runs in the target org.' }] : [];
  // Both runs must belong to the same plan, the same build and the same requirement, and the run here must not have left out what the build org ran.
  const link = [];
  if (ctx.contract && !results.some((r) => !r.ok) && !wrongOrg.length) {
    const mine = writeManifest(root, cfg, t.key, ctx.contract, results);
    const delta = manifestDelta(manifestOf(root, t.key, buildOrg(cfg).name), mine);
    target.qa_delta = delta;
    if (ctx.contract.verdict === 'pass' && delta.length) link.push({ id: 'same-assurance', type: 'diff', ok: false, details: delta, why: `The test run in ${target.org} gives the same assurance as the one in ${buildOrg(cfg).name}: same plan, same build, same cases, same tests.` });
  }
  const all = [...results, ...wrongOrg, ...link];
  writeGateReport(root, t, `handoff-${target.org}`, all);
  const failed = all.filter((r) => !r.ok);
  if (failed.length) {
    // The same limit as in every other stage: a report that keeps failing its checks is not handed in without end.
    target.attempts = (target.attempts || 0) + 1;
    const max = Number(cfg.pipeline.attempts?.max ?? 2);
    if (target.attempts >= max) {
      escalate(root, cfg, t, `The retest report for ${target.org} failed its gates ${target.attempts} time(s): ${failed.map((r) => r.id).join(', ')}.`);
      return { passed: false, failed, escalated: true, attempts: target.attempts, next: `Stop. Read vault/tickets/${t.key}/escalation.md to the human.` };
    }
    save(root, t, { event: 'gates_failed', stage: `handoff-${target.org}`, gates: failed.map((r) => r.id) });
    return { passed: false, failed, attempts: target.attempts, next: `Fix what verify-handoff-${target.org}.md lists and submit again (attempt ${target.attempts + 1} of ${max}).` };
  }
  if (ctx.contract.verdict !== 'pass') {
    const c = ctx.contract;
    const cls = classifyFailure(root, t, 'handoff', c, target.org);
    const reasons = (c.failures || []).map((x) => x.why).slice(0, 5);
    const artifact = currentArtifact(root, t.key)?.id || null;
    if (cls.kind !== 'failed-assertion') {
      const d = decide(root, cfg, { ticket: t, stage: 'handoff', target: target.org, kind: cls.kind, artifact, result: sha256(JSON.stringify(c)), reason: reasons.join('; ') });
      if (d.decision === 'retry') { save(root, t, { event: 'infra_retry', stage: `handoff-${target.org}`, failure: d.failure_key }); return { passed: true, verdict: 'fail', retry: true, repairs_used: d.used, next: `A tool or the network failed. No repair was used. Run the retest in ${target.org} again.` }; }
      const kind = d.decision === 'blocked' ? 'infra' : d.hold;
      const why = `The retest in ${target.org} reported a failure, and it is not counted as a failed expectation: ${FAILURE_KINDS[d.kind].text}. ${reasons.join('; ')}`.trim();
      holdTicket(root, cfg, t, { kind, reason: why });
      return { passed: true, verdict: 'fail', hold: kind, repairs_used: d.used, next: `Stop. No repair was used. Tell the human why the ticket waits: ${why}` };
    }
    // A verified failed expectation in the target. Before a repair is spent it must be seen in the build org too.
    target.status = 'failed';
    target.failure = { at: nowIso(), acceptance: cls.acceptance, artifact, result: sha256(JSON.stringify(c)), reasons };
    save(root, t, { event: 'target_failed', org: target.org, acceptance: cls.acceptance });
    return { passed: true, verdict: 'fail', target_failed: target.org, repairs_used: t.loops || 0, next: `orgtomo next ${t.key}` };
  }
  return { passed: true, ...advanceTarget(root, cfg, t) };
}

/**
 * The failure seen in a target org also shows in the build org, on the same
 * build. Now it is a confirmed defect: one repair is used (or the ticket stops
 * when none is left), the work goes back to the plan in the build org, and the
 * hand-over starts again later with a new pack and a new human deploy.
 * Nothing is changed in the target org.
 */
export function confirmTargetFailure(root, cfg, key, { actor } = {}) {
  const t = forWrite(root, key);
  const target = t.handoff?.targets?.[t.handoff.index];
  if (t.stage !== 'handoff' || target?.status !== 'failed') fail(`Ticket ${key} has no failed retest waiting to be confirmed.`, 'WRONG_STAGE');
  if (actor && !['reproducer', 'tester', 'lead', 'human'].includes(actor)) fail('The failure is confirmed by the Reproducer, the Tester or the Lead.', 'WRONG_ACTOR');
  const b = buildOrg(cfg).name;
  const f = target.failure;
  const seen = listClaims(root, key, { current: true }).filter((c) => c.outcome === 'FAIL' && c.scope.org === b && (c.scope.artifact || null) === (f.artifact || null) && c.created_at > f.at && (!f.acceptance.length || f.acceptance.includes(c.acceptance)));
  if (!seen.length) fail(`No check in ${b} on this build says FAIL for ${f.acceptance.join(', ') || 'the failing expectation'} since the retest failed. A failure that only ${target.org} shows is not repaired by changing code. If ${b} behaves correctly, record that: orgtomo handoff target-only ${key} --reason "<what is different in ${target.org}>"`, 'NOT_CONFIRMED');
  const d = decide(root, cfg, { ticket: t, stage: 'handoff', target: target.org, kind: 'target-regression', artifact: f.artifact, result: f.result, reason: f.reasons.join('; ') || `the retest in ${target.org} failed` });
  t.loops = d.used;
  t.repair = { used: d.used, limit: d.cap, last_failure: d.failure_key };
  if (d.decision === 'escalate') {
    escalate(root, cfg, t, `The retest in ${target.org} failed, the failure is confirmed in ${b}, and the ticket has used its ${d.cap} repair(s). There is no further build without a human decision. The change is still in ${target.org}.`);
    return { confirmed: seen.map((c) => c.id), escalated: true, repairs_used: d.used, next: `Stop. Read vault/tickets/${key}/escalation.md to the human.` };
  }
  // The build that failed backs nothing any more; the next one is checked from the start.
  if (f.artifact) invalidate(root, { kind: 'artifact', id: f.artifact, ticket: key, reason: `The build failed in ${target.org} and is being repaired (repair ${d.repair_n}).`, complete: true });
  const ids = stagesFor(root, t).map((s) => s.id);
  const redo = ids.slice(ids.indexOf('plan'), ids.indexOf('handoff'));
  for (const id of redo) if (t.stages[id]) t.stages[id] = { status: 'pending', attempts: 0, previous_rounds: (t.stages[id].previous_rounds || 0) + 1 };
  endDecisions(root, key, { stages: redo, reason: `the build failed in ${target.org}; the work is done again (repair ${d.repair_n})` });
  t.previous_handoffs = [...(t.previous_handoffs || []), { ...t.handoff, ended: nowIso(), why: `failed in ${target.org}` }];
  t.handoff = null;
  t.stage = 'plan';
  appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} loop ${d.repair_n}: back to plan after a failure in ${target.org}\n\nThe retest in ${target.org} failed and ${b} shows the same failure (${seen.map((c) => c.id).join(', ')}). This is repair ${d.repair_n} of ${d.cap}. Reasons:\n${f.reasons.map((r) => `- ${r}`).join('\n')}\n\nThe fix is built in ${b}. After review a new deploy pack is made, and a human deploys it again. Nothing is changed in ${target.org} by the team.\n`);
  save(root, t, { event: 'loop', from: `handoff-${target.org}`, to: 'plan', loop: d.repair_n, failure: d.failure_key });
  return { confirmed: seen.map((c) => c.id), loop: d.repair_n, repairs_used: d.used, next: `Back to plan (repair ${d.repair_n} of ${d.cap}): orgtomo next ${key}` };
}

/**
 * The failure shows only in the target org. That is a difference between the
 * orgs (configuration, data, an outside service), not a defect of the build.
 * The ticket waits for a human; no repair is used and no code is changed.
 */
export const TARGET_ONLY_KINDS = { parity_drift: 'the configuration of the org differs', missing_fixture: 'the data the test needs is not there', infra: 'a system the org depends on could not be reached' };
export function targetOnlyFailure(root, cfg, key, { reason, actor, kind = 'parity_drift' } = {}) {
  const t = forWrite(root, key);
  const target = t.handoff?.targets?.[t.handoff.index];
  if (t.stage !== 'handoff' || target?.status !== 'failed') fail(`Ticket ${key} has no failed retest waiting.`, 'WRONG_STAGE');
  if (!String(reason || '').trim() || String(reason).trim().length < 15) fail(`Say what is different in ${target.org}, with what you observed.`);
  if (!Object.hasOwn(TARGET_ONLY_KINDS, kind)) fail(`--kind must be one of ${Object.keys(TARGET_ONLY_KINDS).join(', ')}.`);
  const d = decide(root, cfg, { ticket: t, stage: 'handoff', target: target.org, kind: 'target-drift', artifact: target.failure.artifact, result: target.failure.result, reason });
  target.status = 'parity_ok'; // after the difference is removed by a human, the retest runs again
  target.target_only = [...(target.target_only || []), { at: nowIso(), kind, reason: redactInside(String(reason).trim(), cfg.safety), by: actor || null }];
  holdTicket(root, cfg, t, { kind, reason: `The failure shows in ${target.org} and not in ${buildOrg(cfg).name} (${TARGET_ONLY_KINDS[kind]}): ${String(reason).trim()} No code is changed for this. A human removes the difference in ${target.org} (or decides otherwise), then the retest runs again.` });
  return { target_only: target.org, hold: kind, repairs_used: d.used, next: 'Stop. Tell the human what is different. No repair was used.' };
}

// ------------------------------------------------------------------ changed requirement

/**
 * The requirement changed and its owner adopted the change. Work that rested
 * on the old text is no longer valid: the engine's checks of the changed
 * criteria are withdrawn, approvals given for the old plan do not carry over,
 * and the ticket goes back to the plan stage (or stays where it is if it has
 * not reached the plan yet). Done work is kept as reference; nothing is deleted.
 * Human only: the caller records who adopted the change.
 * @param {{acceptance?: string[], reason: string, by?: string, source?: string}} change
 */
export function requirementChanged(root, cfg, key, { acceptance = [], changes = null, reason, by = 'human', source = 'terminal', complete = false } = {}) {
  const t = forWrite(root, key);
  if (!String(reason || '').trim()) fail('Say what changed in the requirement.');
  if (t.status === 'done') fail(`Ticket ${key} is done. A changed requirement after the end is a new ticket.`, 'TICKET_DONE');
  if (routeOf(t) === 'question') fail(`Ticket ${key} is a question. It has no requirement to change; ask the new question as a new ticket.`, 'QUESTION_READ_ONLY');
  const text = redactInside(String(reason).trim(), cfg.safety);
  const ids = stagesFor(root, t).map((s) => s.id);
  const dir = layout(root).ticketDir(key);
  // With the new wording in hand the engine writes it into the understanding itself and records a new revision; the work then
  // restarts at the plan. Without it, the Analyst has to work the change in: the work restarts at the understanding.
  const set = changes?.set || [];
  const remove = changes?.remove || [];
  const u = readContract(root, key, '01-understanding');
  const hasText = Boolean(u && !u.__invalid_json && (set.length || remove.length));
  const affected = uniq([...acceptance, ...set.map((x) => x.id), ...remove]);
  if (hasText) {
    for (const x of set) if (!/^AC[0-9]+$/.test(String(x.id)) || String(x.text || '').trim().length < 3) fail('Each changed criterion needs an id (AC1, AC2 ...) and its new text.', 'BAD_CHANGE');
    const byId = new Map(u.acceptance_criteria.map((a) => [a.id, a]));
    // where the wording comes from: a decision in a meeting note says so; anything else is the engine's own record of an adopted change
    for (const x of set) byId.set(x.id, { id: x.id, text: redactInside(String(x.text).trim(), cfg.safety), source: x.source === 'meeting' ? 'meeting' : 'derived' });
    for (const id of remove) byId.delete(id);
    u.acceptance_criteria = [...byId.values()];
    writeJson(path.join(dir, '01-understanding.json'), u);
    const intent = recordIntent(root, key, u, { source: `adopted change by ${by}` });
    t.intent = { rev: intent.rev, digest: intent.digest };
  }
  // complete: the caller holds the whole change as an adopted, recorded decision (for example who receives a message), so there is
  // nothing left for the Analyst to work in and the work restarts at the plan, also when no criterion text changed.
  const back = hasText || (complete && u && !u.__invalid_json) ? 'plan' : 'understand';
  const from = ids.indexOf(back);
  const at = ids.indexOf(t.stage);
  const withdrawn = [];
  for (const ac of affected.length ? affected : [null]) {
    // Named criteria: exactly the checks of those criteria. No names: nobody knows the reach, so every check of the ticket.
    const r = invalidate(root, { kind: 'intent', id: ac ? `${key}:${ac}` : key, ticket: key, reason: `The requirement changed: ${text}`, complete: Boolean(ac), area: ac ? undefined : '' });
    withdrawn.push(...r.revoked.map((c) => c.id));
  }
  const reset = [];
  if (at >= from && from >= 0) {
    for (const id of ids.slice(from)) if (t.stages[id]) { t.stages[id] = { status: 'pending', attempts: 0, previous_rounds: (t.stages[id].previous_rounds || 0) + 1, invalidated_by: 'requirement change' }; reset.push(id); }
    t.stage = back;
    if (t.handoff) t.previous_handoffs = [...(t.previous_handoffs || []), { ...t.handoff, ended: nowIso(), why: 'the requirement changed' }];
    t.handoff = null;
  }
  endDecisions(root, key, { stages: reset, reason: 'the requirement changed' });
  t.status = 'running';
  t.await = null;
  t.requirement_rev = (t.requirement_rev || 1) + 1;
  recordDecision(root, { ticket: key, verb: 'requirement-changed', stage: t.stage, intent_rev: t.intent?.rev, intent_digest: t.intent?.digest, ticket_rev: t.rev, actor: by, source, note: text });
  approvalLog(root, { key, verb: 'requirement-changed', stage: t.stage, note: text, source, by });
  appendLine(path.join(dir, 'updates.md'), `\n## ${nowIso().slice(0, 16)} the requirement changed (revision ${t.requirement_rev})\n\n${text}\n\n${affected.length ? `Acceptance criteria affected: ${affected.join(', ')}.\n\n` : ''}Earlier approvals were given for the old text and do not carry over. ${withdrawn.length ? `Checks withdrawn: ${[...new Set(withdrawn)].join(', ')}.` : ''}\n`);
  save(root, t, { event: 'requirement_changed', revision: t.requirement_rev, acceptance: affected, reset });
  return { ticket: key, requirement_rev: t.requirement_rev, intent: t.intent || null, stage: t.stage, stages_reset: reset, checks_withdrawn: [...new Set(withdrawn)], next: `orgtomo next ${key}` };
}

// ------------------------------------------------------------------ blocked

/**
 * Stop a ticket because something outside the team's control is broken: a
 * tool, a login, an org that does not answer. Blocked is not a failure of an
 * agent; it does not count as an attempt and nothing pushes the team on.
 */
export const BLOCK_KINDS = ['infra', 'missing_fixture', 'parity_drift', 'customer_decision', 'acceptance_change', 'confirmed_defect', 'needs_evidence'];
/** Read the kind of a block from its reason when nobody named it. Tool and login trouble is "infra". */
const guessBlockKind = (text) => (/login|log in|expired|refresh token|session|mfa|verification code|unreachable|did not answer|timeout|timed out|network|cli|not installed/i.test(text) ? 'infra'
  : /test data|fixture|record .* (missing|not found)|no such record|seed/i.test(text) ? 'missing_fixture'
    : /differs|different version|not active|parity|drift/i.test(text) ? 'parity_drift'
      : /decide|decision|which of|product owner|business/i.test(text) ? 'customer_decision'
        : /acceptance|requirement changed|scope changed/i.test(text) ? 'acceptance_change' : 'infra');

export function block(root, cfg, key, { reason, actor = null, source = 'agent', kind = null } = {}) {
  const t = forWrite(root, key);
  if (!String(reason || '').trim() || String(reason).trim().length < 15) fail('Give the reason: what failed, with the exact message, and what would fix it.');
  if (['done', 'blocked'].includes(t.status)) fail(`Ticket ${key} is ${t.status}.`);
  if (kind && !BLOCK_KINDS.includes(kind)) fail(`--kind must be one of ${BLOCK_KINDS.join(', ')}.`);
  const text = redactInside(String(reason).trim(), cfg.safety);
  const blockKind = kind || guessBlockKind(text);
  t.blocked = { status: t.status, await: t.await };
  t.status = 'blocked';
  t.await = { kind: 'blocked', block_kind: blockKind, stage: t.stage, reason: text, by: actor || source, since: nowIso() };
  appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} blocked at ${t.stage} (${blockKind})\n\n${text}\n`);
  observe(root, { ticket: key, stage: t.stage, agent: 'lead', kind: 'feedback', source: 'engine', signature: `blocked:${t.stage}`, fact: `Ticket blocked at ${t.stage}: ${text}` });
  save(root, t, { event: 'blocked', stage: t.stage, by: actor || source, block_kind: blockKind });
  return { blocked: true, kind: blockKind, reason: text, next: `Stop. Tell the human the reason. They continue with /orgtomo:resume ${key} <what they fixed>.` };
}

/**
 * Count failures of an engine command that are not the agent's doing (the CLI
 * broke, the org did not answer). The second one in a row blocks the ticket.
 */
export function noteToolFailure(root, cfg, key, label, error) {
  const t = forWrite(root, key);
  if (t.status !== 'running') return null;
  const n = ((t.tool_failures ||= {})[label] || 0) + 1;
  t.tool_failures[label] = n;
  writeTicket(root, t);
  if (n < 2) return null;
  return block(root, cfg, key, { reason: `"${label}" failed ${n} times in a row: ${String(error.message || error).slice(0, 400)}`, source: 'engine' });
}
export function noteToolSuccess(root, key, label) {
  const t = readTicket(root, key);
  if (t?.tool_failures?.[label]) { delete t.tool_failures[label]; writeTicket(root, t); }
}

// ------------------------------------------------------------------ human

function approvalLog(root, rec) {
  appendLine(path.join(layout(root).state, 'approvals.jsonl'), JSON.stringify({ at: nowIso(), ...rec }));
}

export const human = {
  approve(root, cfg, key, { note = '', source = 'terminal', digest = null } = {}) {
    if (!decisionSource(root, source)) fail(`An approval is given by a human: in a terminal of their own, in the UI, or with /orgtomo:approve. "${source}" is none of these, so nothing is recorded.`, 'HUMAN_ONLY');
    const t = forWrite(root, key);
    if (t.status !== 'awaiting_human' || t.await?.kind !== 'approval') fail(`Nothing on ${key} is waiting for approval (status: ${t.status}${t.await ? `, waiting for: ${t.await.kind}` : ''}).`);
    const def = stageDef(root, t.await.stage);
    const st = t.stages[def.id];
    const actor = observedActor();
    if (!mayApprove(cfg, def.id, actor)) fail(`"${actor}" is not on the list of people who approve "${def.id}" (pipeline.yaml: approvers). Nothing was approved.`, 'NOT_APPROVER');
    // A page or a prompt that shows an older output cannot approve a newer one.
    if (digest && t.await.digest && digest !== t.await.digest) fail(`You are looking at an older version of "${def.id}" of ${key}. Nothing was approved. Open it again and approve what is there now.`, 'STALE_APPROVAL');
    const now = fileDigest(path.join(layout(root).ticketDir(key), `${def.output}.json`));
    if (st.checked_digest && now !== st.checked_digest) {
      // The file is not the one the gates saw. It goes back to its author; the human approves nothing that was not checked.
      t.stages[def.id] = { ...st, status: 'pending', changed_after_check: true };
      t.status = 'running';
      t.await = null;
      appendLine(path.join(layout(root).ticketDir(key), `verify-${def.id}.md`), `\n## Not approved: the output changed after its gates passed\n\n${def.output}.json is no longer the file that was checked. The ${def.owner} submits it again.\n`);
      observe(root, { ticket: key, stage: def.id, agent: def.owner, kind: 'mistake', source: 'engine', signature: `changed-after-check:${def.id}`, fact: `${def.output}.json of ${key} was changed after its gates passed and before the human approved it.` });
      save(root, t, { event: 'changed_after_check', stage: def.id });
      return { approved: null, refused: 'changed_after_check', next: `${def.output}.json changed after its gates passed. Nothing was approved. The ${def.owner} submits the stage again: orgtomo next ${key}` };
    }
    const d = recordDecision(root, { ticket: key, verb: 'approve', stage: def.id, digest: now, intent_rev: t.intent?.rev, intent_digest: t.intent?.digest, ticket_rev: t.rev, actor, source, note });
    st.status = 'done';
    st.approved = { at: nowIso(), note, source, by: actor, digest: now, decision: d.id };
    t.status = 'running';
    t.await = null;
    approvalLog(root, { key, verb: 'approve', stage: def.id, note, source, by: actor, digest: now, decision: d.id });
    t.history.push({ at: nowIso(), event: 'approved', stage: def.id, source, digest: now });
    return { approved: def.id, decision: d.id, ...finishStage(root, cfg, t, def) };
  },
  reject(root, cfg, key, { note = '', source = 'terminal' } = {}) {
    if (!decisionSource(root, source)) fail(`A rejection is given by a human: in a terminal of their own, in the UI, or with /orgtomo:reject. "${source}" is none of these, so nothing is recorded.`, 'HUMAN_ONLY');
    const t = forWrite(root, key);
    if (t.status !== 'awaiting_human' || t.await?.kind !== 'approval') fail(`Nothing on ${key} is waiting for approval.`);
    if (!note.trim()) fail('Say why you reject it, so the team can fix exactly that.');
    const def = stageDef(root, t.await.stage);
    t.stages[def.id] = { ...t.stages[def.id], status: 'rejected', attempts: 0 };
    t.status = 'running';
    t.await = null;
    recordDecision(root, { ticket: key, verb: 'reject', stage: def.id, digest: t.await?.digest || null, intent_rev: t.intent?.rev, intent_digest: t.intent?.digest, ticket_rev: t.rev, source, note });
    approvalLog(root, { key, verb: 'reject', stage: def.id, note, source });
    observe(root, { ticket: key, stage: def.id, agent: def.owner, kind: 'mistake', source: 'human', signature: `human:reject:${def.id}`, fact: `The human rejected ${def.id}: ${note}` });
    appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} human rejected ${def.id}\n\n${note}\n`);
    appendLine(path.join(layout(root).ticketDir(key), `verify-${def.id}.md`), `\n## Human: REJECTED\n\n${note}\n`);
    save(root, t, { event: 'rejected', stage: def.id });
    return { rejected: def.id, next: `orgtomo next ${key}` };
  },
  hold(root, cfg, key, { note = '' } = {}) {
    const t = forWrite(root, key);
    if (['done', 'hold'].includes(t.status)) fail(`Ticket ${key} is ${t.status}.`);
    t.held = { status: t.status, await: t.await };
    t.status = 'hold';
    save(root, t, { event: 'hold', note });
    return { hold: true };
  },
  resume(root, cfg, key, { note = '', source = 'terminal' } = {}) {
    const t = forWrite(root, key);
    if (t.status === 'hold') {
      t.status = t.held?.status || 'running'; t.await = t.held?.await || null; delete t.held;
      save(root, t, { event: 'resumed' });
      return { resumed: true, next: `orgtomo next ${key}` };
    }
    if (t.status === 'blocked') {
      // What was running when the ticket stopped may have been cut off. Before work goes on, the engine marks every action, job and
      // receipt that nobody saw finish; "next" then asks for a look at the org before anything is repeated.
      const cut = { effects: markInterrupted(root, { ticket: key }).uncertain, jobs: reconcileJobs(root).uncertain, receipts: reconcileReceipts(root).voided };
      // When the block was about the state of an org (a difference between orgs, missing test data), a human has changed that org
      // in the meantime. What was observed there before says nothing about now: checks start fresh from this moment.
      if (['parity_drift', 'missing_fixture'].includes(t.await?.block_kind)) {
        const org = t.stage === 'handoff' ? t.handoff?.targets?.[t.handoff.index]?.org : buildOrg(cfg).name;
        if (org) t.fresh_after = { ...(t.fresh_after || {}), [org]: nowIso() };
      }
      t.history.push({ at: nowIso(), event: 'reconciled', ...cut });
      t.status = t.blocked?.status || 'running'; t.await = t.blocked?.await || null; delete t.blocked; delete t.tool_failures;
      // A person looked and acted. The stage that is open gets its attempts again; the repair count of the ticket is never touched here.
      const open = t.stages?.[t.stage];
      if (open && ['pending', 'gates_failed'].includes(open.status)) t.stages[t.stage] = { ...open, attempts: 0 };
      approvalLog(root, { key, verb: 'unblock', stage: t.stage, note, source });
      if (note.trim()) appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} unblocked by the human\n\n${redactInside(note, cfg.safety)}\n`);
      save(root, t, { event: 'unblocked' });
      return { resumed: true, next: `orgtomo next ${key}` };
    }
    if (t.status !== 'escalated') fail(`Ticket ${key} is ${t.status}; there is nothing to resume.`);
    if (!note.trim()) fail('Give a direction: what should the team do differently?');
    // The count is the ticket's, not the attempt's: a resume never resets it, and no direction buys another build beyond the limit.
    if (repairSpent(root, cfg, t)) fail(`Ticket ${key} has used its ${repairCap(cfg)} repair(s). The team does not build again by itself. Take the ticket over, or, if the requirement changed, adopt the change and open a new line of work: orgtomo human new-line ${key} <what changed>`, 'REPAIR_LIMIT');
    approvalLog(root, { key, verb: 'resume', stage: t.stage, note, source });
    observe(root, { ticket: key, stage: t.stage, agent: 'lead', kind: 'feedback', source: 'human', signature: 'human:direction', fact: `After the stop the human directed: ${note}` });
    appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} human direction after the stop\n\n${note}\n`);
    if (t.stage !== 'handoff') {
      const back = ['build', 'test', 'review'].includes(t.stage) ? 'plan' : t.stage;
      const ids = stagesFor(root, t).map((s) => s.id);
      for (const id of ids.slice(ids.indexOf(back))) if (t.stages[id]) t.stages[id] = { status: 'pending', attempts: 0 };
      t.stage = back;
    }
    t.status = 'running'; t.await = null;
    save(root, t, { event: 'resumed_with_direction', repairs_used: t.loops || 0 });
    return { resumed: true, next: `orgtomo next ${key}` };
  },
  answer(root, cfg, key, { id = '', note = '', source = 'terminal' } = {}) {
    const t = forWrite(root, key);
    if (t.status !== 'awaiting_human' || !['question', 'not_reproduced'].includes(t.await?.kind)) fail(`Ticket ${key} is not waiting for an answer.`);
    if (!note.trim()) fail('The answer is empty.');
    appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} human answer${id ? ` to ${id}` : ''}\n\n${redactInside(note, cfg.safety)}\n`);
    approvalLog(root, { key, verb: 'answer', stage: t.await.stage, note: id, source });
    t.stages[t.await.stage].status = 'pending';
    t.status = 'running'; t.await = null;
    save(root, t, { event: 'answered', id });
    return { answered: true, next: `orgtomo next ${key}` };
  },
  /**
   * A human says: I deployed the pack to this org. Only a human can say it (their own terminal, the UI, a command they typed),
   * only for the pack that was made, and only while the work that pack carries still stands.
   * reference: what identifies the deploy in the human's own tool (a request number, a change set name, a job id).
   */
  deployed(root, cfg, key, { org, source = 'terminal', reference = '' } = {}) {
    const t = forWrite(root, key);
    if (!trustedHumanSource(source)) fail(`A deploy is confirmed by a human: in a terminal of their own, in the UI, or with /orgtomo:deployed. "${source}" is none of these, so nothing is recorded.`, 'HUMAN_ONLY');
    if (t.status !== 'awaiting_human' || t.await?.kind !== 'deploy') fail(`Ticket ${key} is not waiting for a deploy.`);
    if (org !== t.await.org) fail(`Ticket ${key} is waiting for the deploy to "${t.await.org}", not "${org}".`);
    const target = t.handoff.targets[t.handoff.index];
    if (target.pack?.digest) {
      const packDir = path.join(layout(root).ticketDir(key), '07-deploy-pack', org);
      const now = packDigest(packDir);
      if (now !== target.pack.digest) fail(`The deploy pack for ${org} is not the one that was made (${now ? 'its content changed' : 'it is gone'}). Nothing is recorded. Make it again: orgtomo handoff pack ${key}`, 'PACK_CHANGED');
      const stale = packProblems(root, cfg, key);
      if (stale.length) fail(`The work this pack carries does not stand any more, so the deploy is not recorded:\n- ${stale.join('\n- ')}`, 'STALE_APPROVAL');
    }
    const by = observedActor();
    target.status = 'deployed';
    target.deployed_at = nowIso();
    t.status = 'running'; t.await = null;
    const d = recordDecision(root, { ticket: key, verb: 'deployed', stage: 'handoff', target: org, digest: target.pack?.digest || null, intent_rev: t.intent?.rev, intent_digest: t.intent?.digest, ticket_rev: t.rev, source, note: redactInside(String(reference || ''), cfg.safety) });
    target.deploy = { by, at: target.deployed_at, source, reference: redactInside(String(reference || '').trim(), cfg.safety) || null, pack: target.pack?.digest || null, decision: d.id, artifact: currentArtifact(root, key)?.id || null };
    // What Orgtomo knew about these components in that org is older than the org now, whoever is right about the deploy.
    const packed = readContract(root, key, '04-build')?.components?.map((c) => c.ref).filter((r) => /^[A-Za-z]+:.+/.test(r)) || [];
    const noted = ((event) => { try { return recordChange(root, cfg, org, event); } catch (e) { return { error: e.message }; } })({ id: `human-deploy:${d.id}`, kind: 'human_confirmed', refs: packed, source, payload: { ticket: key, decision: d.id, pack: target.pack?.digest || null } });
    target.deploy.change_event = noted.id || null;
    if (noted.error) target.deploy.change_event_problem = noted.error;
    target.deploys = [...(target.deploys || []), target.deploy];
    approvalLog(root, { key, verb: 'deployed', org, source });
    if (isProduction(getOrg(cfg, org)) && productionAccess(cfg) === 'disconnected') {
      // Production is not connected: nothing is compared and nothing is contacted. The hand-over is recorded; whether production works is the human's own check.
      target.production_verified = false;
      t.history.push({ at: nowIso(), event: 'handed_off', org, note: 'production is not connected; delivered to the human, not verified by Orgtomo' });
      return { deployed: org, handed_off: true, production_verified: false, ...advanceTarget(root, cfg, t, 'handed_off'), say: `Recorded. Orgtomo did not contact ${org}. Work through PRODUCTION-CHECKLIST.md in the deploy pack yourself.` };
    }
    save(root, t, { event: 'deployed', org });
    return { deployed: org, next: `orgtomo handoff parity ${key}` };
  },
  /** A person says: I looked at it in this org and it works. Recorded apart from the hand-over; Orgtomo did not look. */
  confirmDelivery(root, cfg, key, { org, note = '', source = 'terminal' } = {}) {
    const t = forWrite(root, key);
    if (!trustedHumanSource(source)) fail(`That the change works in an org is confirmed by a human. "${source}" is not a human's own channel, so nothing is recorded.`, 'HUMAN_ONLY');
    const target = (t.handoff?.targets || []).find((x) => x.org === org) || fail(`Ticket ${key} has no target "${org}".`);
    if (!target.deploy) fail(`No deploy to ${org} is on record for ${key}. Confirm the deploy first (/orgtomo:deployed ${org} ${key}).`);
    if (!String(note).trim() || String(note).trim().length < 15) fail('Say what you looked at, in a sentence: which case, which screen, what you saw.');
    const d = recordDecision(root, { ticket: key, verb: 'delivery-confirmed', stage: 'handoff', target: org, digest: target.deploy.pack || null, ticket_rev: t.rev, source, note: redactInside(note, cfg.safety) });
    target.business_verified = { by: observedActor(), at: nowIso(), note: redactInside(String(note).trim(), cfg.safety), decision: d.id };
    save(root, t, { event: 'delivery_confirmed', org });
    return { ticket: key, org, confirmed_by: target.business_verified.by, note: 'Recorded as your own check. Orgtomo did not look at the org for this.' };
  },
  reroute(root, cfg, key, { route, note = '', source = 'terminal' } = {}) {
    const t = forWrite(root, key);
    if (!ROUTES.includes(route)) fail(`The route must be one of ${ROUTES.join(', ')}.`);
    if (!note.trim() || note.trim().length < 10) fail('Say why the ticket is something else than it was imported as.');
    if (t.status === 'done') fail(`Ticket ${key} is done.`);
    if (route === routeOf(t)) fail(`Ticket ${key} is already on the ${route} route.`);
    const was = routeOf(t);
    const first = route === 'question' ? nextStageId(root, { ...t, route }, 'open') : 'understand';
    const ids = stagesFor(root, { ...t, route }).map((s) => s.id);
    endDecisions(root, key, { stages: Object.keys(t.stages), reason: `the ticket was moved from the ${was} route to the ${route} route` });
    invalidate(root, { kind: 'intent', id: key, ticket: key, reason: `The ticket was moved from the ${was} route to the ${route} route.`, complete: false, area: '' });
    for (const id of Object.keys(t.stages)) if (id !== 'open' && (ids.includes(id) || t.stages[id])) t.stages[id] = { status: 'pending', attempts: 0, invalidated_by: 'route change' };
    t.route = route; t.type = route; t.stage = first; t.status = 'running'; t.await = null; t.handoff = null; t.path = 'full';
    recordDecision(root, { ticket: key, verb: 'reroute', stage: first, ticket_rev: t.rev, source, note: `${was} -> ${route}: ${note}` });
    approvalLog(root, { key, verb: 'reroute', stage: first, note: `${was} -> ${route}: ${redactInside(note, cfg.safety)}`, source });
    appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} route changed by a human: ${was} to ${route}\n\n${redactInside(note, cfg.safety)}\n\nThe work starts again at "${first}". Earlier approvals and checks do not carry over.\n`);
    save(root, t, { event: 'rerouted', from: was, to: route });
    return { ticket: key, route, was, stage: first, next: `orgtomo next ${key}` };
  },
  newLine(root, cfg, key, { note = '', source = 'terminal' } = {}) {
    const t = forWrite(root, key);
    if (t.status === 'done') fail(`Ticket ${key} is done.`);
    const line = openLineage(root, t, { reason: note, by: source });
    t.lineage = line.lineage;
    t.loops = 0;
    t.repair = { used: 0, limit: repairCap(cfg) };
    approvalLog(root, { key, verb: 'new-line', stage: t.stage, note: redactInside(note, cfg.safety), source });
    appendLine(path.join(layout(root).ticketDir(key), 'updates.md'), `\n## ${nowIso().slice(0, 16)} a new line of work (${line.lineage})\n\nOpened by a human after the requirement changed (revision ${line.requirement_rev}): ${redactInside(note, cfg.safety)}\n\nThe line before (${line.previous}) and its repairs stay on record.\n`);
    if (t.status === 'escalated') { const ids = stagesFor(root, t).map((s) => s.id); for (const id of ids.slice(ids.indexOf('plan'))) if (t.stages[id]) t.stages[id] = { status: 'pending', attempts: 0 }; t.stage = 'plan'; t.handoff = null; t.status = 'running'; t.await = null; }
    save(root, t, { event: 'new_line', lineage: line.lineage, previous: line.previous });
    return { ticket: key, lineage: line.lineage, previous: line.previous, repairs: { used: 0, limit: repairCap(cfg) }, next: `orgtomo next ${key}` };
  },
  feedback(root, cfg, key, { kind, agent, note = '' } = {}) {
    if (!['good', 'bad'].includes(kind)) fail('Feedback is "good" or "bad", then the agent, then what you saw.');
    if (!cfg.agents.agents[agent]) fail(`Unknown agent "${agent}". Agents: ${Object.keys(cfg.agents.agents).join(', ')}`);
    if (!note.trim()) fail('Say what was good or bad.');
    const t = key ? loadTicket(root, key) : null;
    return observe(root, { ticket: key || null, stage: t?.stage, agent, kind: kind === 'good' ? 'good' : 'mistake', source: 'human', signature: `human:feedback:${kind}`, fact: `Human feedback (${kind}) for ${agent}: ${redactInside(note, cfg.safety)}` });
  },
};

// ------------------------------------------------------------------ status

function renderStatus(root, t) {
  const stages = stagesFor(root, t).filter((s) => !['done'].includes(s.id));
  const rows = stages.map((s) => {
    const st = t.stages[s.id];
    const mark = t.stage === s.id && t.status !== 'done' ? 'now' : st?.status === 'done' ? 'done' : '';
    return `| ${s.id} | ${s.owner || 'human'} | ${st?.status || ''} | ${st?.attempts || ''} | ${mark} |`;
  });
  const hand = t.handoff ? `\n## Handoff\n\n| Org | Tool | Status |\n|---|---|---|\n${t.handoff.targets.map((x) => `| ${x.org} | ${x.tool} | ${x.status} |`).join('\n')}\n` : '';
  writeText(path.join(layout(root).ticketDir(t.key), 'status.md'), `${formatFrontmatter({ type: 'ticket-status', ticket: t.key, title: t.title, kind: t.type, status: t.status, stage: t.stage, path: t.path, loops: t.loops, waiting_for: t.await?.kind, updated: t.updated_at })}# ${t.key} ${t.title}\n\n**Status:** ${t.status}${t.await ? ` (waiting for: ${t.await.kind})` : ''}  \n**Stage:** ${t.stage}  \n**Route:** ${routeOf(t)}  \n**Path:** ${t.path}  \n**Loops:** ${t.loops}\n\n| Stage | Owner | State | Attempts | |\n|---|---|---|---|---|\n${rows.join('\n')}\n${hand}\n## Timeline\n\n${t.history.slice(-40).map((h) => `- ${h.at.slice(0, 16).replace('T', ' ')} ${h.event}${h.stage ? ` (${h.stage})` : ''}${h.org ? ` (${h.org})` : ''}`).join('\n')}\n`);
}

/** Compact status for the CLI, the UI and the session banner. */
export function summary(t) {
  return { key: t.key, title: t.title, type: t.type, route: routeOf(t), lineage: lineageOf(t), status: t.status, stage: t.stage, path: t.path, block_kind: t.status === 'blocked' ? t.await?.block_kind || null : null, loops: t.loops, waiting_for: t.await?.kind || null, waiting_detail: t.await?.org || t.await?.stage || null, blocked_reason: t.status === 'blocked' ? t.await?.reason || null : null, updated_at: t.updated_at };
}
export { buildOrg };
