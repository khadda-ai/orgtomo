// Gate implementations. A gate receives the stage context and returns
// { ok, details[], needs_human? }. Gates never trust prose: they read the
// contract JSON, the evidence ledger, the source files and the Org Brain index.
import fs from 'node:fs';
import path from 'node:path';
import { validateContract } from './schema.js';
import { scanText, describeFindings } from './guards/data.js';
import { exists, readText, readJson, listFiles, sha256File, matchGlob, SOURCE_IGNORE } from './util.js';
import { parseRef, refFromPath } from './metadata.js';
import { parseXml, kids, val } from './xml.js';
import { buildOrg, isProduction, org as getOrg, loadSpec, sameModel } from './config.js';
import { listObservations } from './learning.js';
import { newFindings } from './backups.js';
import { testsFor } from './brain.js';
import { layout } from './paths.js';
import { verifyReceipt } from './receipts.js';
import { listClaims, acceptanceStatus, freshness, receiptFreshness, claimStands } from './claims.js';
import { routeOf, reproModeFor } from './routes.js';
import { behaviourCheck } from './behavior.js';
import { checkConventions } from './conventions.js';
import { platformChecks, planPlatformProblems } from './sfchecks.js';
import { matrixCoverage, probeCoverage } from './qamatrix.js';
import { ruleGate } from './learning.js';
import { criteriaGate } from './intent.js';

const pass = (details = []) => ({ ok: true, details });
const failG = (details, extra = {}) => ({ ok: false, details: [].concat(details), ...extra });

const HEDGES = /\b(probably|presumably|maybe|perhaps|might be|may be|should be fine|i (think|assume|guess|believe|suspect)|seems? to|appears? to|not sure|as far as i know|most likely|likely|i did not check|unverified|assum(e|ed|ing|ption))\b/i;

/** Every string in a contract that sits under a key named proof / evidence / docs. */
export function collectProof(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => collectProof(n, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (['proof', 'docs'].includes(k) && Array.isArray(v)) out.push(...v);
      else if (k === 'evidence' && typeof v === 'string') out.push(v);
      else collectProof(v, out);
    }
  }
  return out;
}
const texts = (node, out = []) => {
  if (typeof node === 'string') out.push(node);
  else if (Array.isArray(node)) node.forEach((n) => texts(n, out));
  else if (node && typeof node === 'object') Object.values(node).forEach((n) => texts(n, out));
  return out;
};
const ev = (ctx, id) => ctx.evidence.find((e) => e.id === id);
const brainIndex = (ctx, orgName) => readJson(path.join(layout(ctx.root).orgVault(orgName), '_index.json'), null);

/** Lines of a file that are new compared with its backup (all lines when there is none). */
function changedLines(ctx, comp) {
  const abs = path.resolve(ctx.root, comp.path);
  if (!exists(abs) || fs.statSync(abs).isDirectory()) return [];
  const lines = readText(abs).split('\n');
  const bdir = path.join(ctx.dir, 'backup', buildOrg(ctx.cfg).name);
  const old = exists(bdir) ? listFiles(bdir).find((f) => refFromPath(f) === comp.ref && path.basename(f) === path.basename(abs)) : null;
  if (comp.change === 'new' || !old) return lines.map((text, i) => ({ n: i + 1, text }));
  const before = new Set(readText(path.join(bdir, old)).split('\n').map((l) => l.trim()));
  return lines.map((text, i) => ({ n: i + 1, text })).filter((l) => !before.has(l.text.trim()));
}
/** The version of a component file from before the ticket (its backup), or null when the component is new. */
const beforeOf = (ctx) => (comp, file) => { if (comp.change === 'new') return null; const b = backupFile(ctx, comp, path.basename(file)); return b ? readText(b) : null; };
const filesOf = (ctx, comp) => {
  const abs = path.resolve(ctx.root, comp.path);
  if (!exists(abs)) return [];
  return fs.statSync(abs).isDirectory() ? listFiles(abs).map((f) => path.join(abs, f)) : [abs];
};
const backupFile = (ctx, comp, name) => {
  const bdir = path.join(ctx.dir, 'backup', buildOrg(ctx.cfg).name);
  const f = exists(bdir) ? listFiles(bdir).find((x) => refFromPath(x) === comp.ref && path.basename(x) === name) : null;
  return f ? path.join(bdir, f) : null;
};

export const GATES = {
  contract(ctx) {
    if (!ctx.contract) return failG(`${ctx.output}.json is missing. Write the contract file next to ${ctx.output}.md.`);
    const errors = validateContract(ctx.contract, ctx.def.contract);
    if (ctx.contract.key && ctx.contract.key !== ctx.key) errors.push(`key is "${ctx.contract.key}" but this ticket is ${ctx.key}`);
    const md = path.join(ctx.dir, `${ctx.output}.md`);
    if (!exists(md) || readText(md).trim().length < 80) errors.push(`${ctx.output}.md is missing or too short to be useful to a human`);
    return errors.length ? failG(errors) : pass();
  },

  evidence(ctx) {
    const problems = [];
    for (const id of new Set(collectProof(ctx.contract))) {
      if (!ev(ctx, id)) { problems.push(`${id} is cited but is not in the evidence ledger`); continue; }
      // The entry must still be the one that was recorded: its saved result present and unchanged.
      const v = verifyReceipt(ctx.root, ctx.key, id);
      if (!v.ok) problems.push(`${id} cannot be used as proof: ${v.reason}`);
    }
    // A report that says "it failed" has to cite the run that failed. Only a report that says "it works" may not rest on a failed run.
    const reportsFailure = ['fail', 'changes'].includes(ctx.contract.verdict);
    for (const c of ctx.contract.claims || []) {
      const bad = c.proof.map((id) => ev(ctx, id)).filter((e) => e && e.ok === false);
      if (bad.length && !reportsFailure) problems.push(`claim ${c.id} cites failed evidence ${bad.map((e) => e.id).join(', ')}`);
    }
    for (const c of ctx.contract.claims || []) {
      const proofs = c.proof.map((id) => ev(ctx, id)).filter(Boolean);
      // A query that found nothing proves nothing until the same kind of query is shown to find something.
      const empty = proofs.filter((e) => e.kind === 'soql' && rowsOf(e) === 0);
      if (empty.length && !proofs.some((e) => e.kind === 'soql' && rowsOf(e) > 0 && empty.some((z) => z.org === e.org))) {
        problems.push(`claim ${c.id} rests on a query that returned no rows (${empty.map((e) => e.id).join(', ')}). Add a control to its proof: a query on the same org that does return rows, so that the zero is not just a filter that matches nothing.`);
      }
      if (c.basis === 'inferred' && !(c.confirm_by || '').trim()) problems.push(`claim ${c.id} is marked inferred: say in confirm_by what would confirm it`);
      if (c.basis === 'carried' && !(c.source || '').trim()) problems.push(`claim ${c.id} is marked carried: say in source where the figure or statement comes from`);
      if (c.basis === 'measured' && ctx.def.owner && !proofs.some((e) => e.actor === ctx.def.owner)) problems.push(`claim ${c.id} is marked measured, but none of its proof was produced by the ${ctx.def.owner} in this ticket. Measure it yourself or mark it carried.`);
    }
    for (const t of texts(ctx.contract)) {
      const m = HEDGES.exec(t);
      if (m) problems.push(`guessing language ("${m[0]}") in: "${t.slice(Math.max(0, m.index - 30), m.index + 40).trim()}". State only what the evidence shows, or raise an open question.`);
    }
    const notes = [`${new Set(collectProof(ctx.contract)).size} evidence reference(s) verified`];
    const carried = (ctx.contract.claims || []).filter((c) => c.basis === 'carried').map((c) => c.id);
    if (carried.length) notes.push(`carried forward, not re-measured: ${carried.join(', ')}`);
    const loose = [...new Set(collectProof(ctx.contract))].map((id) => ev(ctx, id)).filter((e) => e && e.kind === 'doc' && e.meta?.quote_verified !== true);
    if (loose.length) {
      const text = `${loose.length} official-documentation quote(s) could not be confirmed by fetching the page (${loose.map((e) => e.id).join(', ')}); a human should open the links`;
      if (ctx.cfg.safety.docs?.require_verified === true) problems.push(text);
      else notes.push(text);
    }
    return problems.length ? failG(problems) : pass(notes);
  },

  intakeCheck(ctx) {
    if (ctx.ticket.type === 'question') return pass(['not required for a question']);
    const i = ctx.contract.intake;
    if (!i) return failG('intake is missing. Check the ticket against the system before trusting it: restate it, confirm every name it uses, and test the one assumption it rests on (see the intake skill).');
    const problems = [];
    if (!i.identifiers.length) problems.push('intake.identifiers is empty: list every field, value, flow, class or setting the ticket names, each with proof');
    for (const id of i.identifiers) {
      if (!id.proof.length) problems.push(`identifier "${id.name}": no proof`);
      else for (const e of id.proof) if (!ev(ctx, e)) problems.push(`identifier "${id.name}": ${e} is not in the evidence ledger`);
      if (!Object.keys(id.orgs || {}).length) problems.push(`identifier "${id.name}": say in which org(s) it was checked and what was found`);
    }
    const a = i.key_assumption;
    if (a.held !== 'not_tested' && !(a.proof || []).length) problems.push('key_assumption: name the evidence that tested it');
    if (a.held === 'not_tested' && !(ctx.contract.open_questions || []).length) problems.push('key_assumption was not tested and no open question asks about it');
    if (a.held === false && !(i.recommendation || '').trim()) problems.push('the key assumption does not hold: say in intake.recommendation what should be done instead');
    if (i.size && Number(i.size.count) === 0 && !(i.size.control || []).length) problems.push('intake.size.count is 0: add a control query that returns rows, so that the zero means something');
    return problems.length ? failG(problems) : pass([`${i.identifiers.length} identifier(s) confirmed`]);
  },

  selfReview(ctx) {
    const r = ctx.contract.self_review;
    if (!r) return failG('self_review is missing. Before handing over, try to break your own result and record what you checked (see the self-review skill).');
    const problems = [];
    if ((r.elsewhere || '').trim().length < 15) problems.push('self_review.elsewhere: say where else you looked for the same pattern and what you found');
    if ((r.intent || '').trim().length < 15) problems.push("self_review.intent: say whether today's behaviour is deliberate, and what shows it");
    if (!Array.isArray(r.withdrawn)) problems.push('self_review.withdrawn: list what you dropped while checking (an empty list is allowed, but say so on purpose)');
    return problems.length ? failG(problems) : pass(r.withdrawn?.length ? [`${r.withdrawn.length} statement(s) withdrawn during self-review`] : []);
  },

  answerGrounded(ctx) {
    const c = ctx.contract;
    const problems = [];
    const RUNS = ['soql', 'record-read', 'apex-test', 'ui-journey', 'apex-run', 'flow-version', 'deploy-job'];
    c.facts.forEach((f, i) => {
      const proofs = (f.proof || []).map((id) => ev(ctx, id)).filter(Boolean);
      const n = `fact ${i + 1} (${f.kind})`;
      if (['configuration', 'observed-run', 'candidate'].includes(f.kind) && !proofs.length) problems.push(`${n} has no proof. Only a suggestion or an unknown may stand without one`);
      if (f.kind === 'observed-run' && proofs.length && !proofs.some((e) => RUNS.includes(e.kind))) problems.push(`${n} is called an observed run, but none of its proof observed a run (${proofs.map((e) => e.kind).join(', ')}). Reading metadata shows what may run, not what ran`);
      if (f.kind === 'configuration' && !f.anchor && !f.component) problems.push(`${n}: name the component or the place it rests on`);
    });
    const changed = ctx.evidence.filter((e) => ['deploy', 'apex-run', 'backup', 'deploy-job'].includes(e.kind));
    if (changed.length) problems.push(`a question changes nothing, but the ledger of this ticket holds ${changed.map((e) => `${e.id} (${e.kind})`).join(', ')}`);
    if (!c.facts.some((f) => f.kind !== 'suggestion' && f.kind !== 'unknown')) problems.push('the answer holds no fact with proof, only suggestions or unknowns. Say plainly that the question could not be answered, and ask what would be needed');
    return problems.length ? failG(problems) : pass([`${c.facts.length} fact(s); ${c.blind_spots.length} blind spot(s) named`]);
  },

  noBlockingQuestions(ctx) {
    const open = (ctx.contract.open_questions || []).filter((q) => q.blocking && !q.answer);
    if (!open.length) return pass();
    return failG(open.map((q) => `${q.id}: ${q.text}`), { needs_human: 'question' });
  },

  reproProof(ctx) {
    const c = ctx.contract;
    const exec = ['soql', 'apex-run', 'apex-test', 'browser', 'record-read', 'ui-journey'];
    const kindsOf = (ids) => ids.map((id) => ev(ctx, id)).filter(Boolean);
    // The route decides what this stage has to show. The agent does not pick the easier one.
    const want = reproModeFor(ctx.ticket);
    if (c.mode !== want) {
      return failG(want === 'bug'
        ? `This is a bug ticket: the failure has to be reproduced (mode "bug"). Recording how the org behaves today (mode "${c.mode}") does not replace that.`
        : `This is a ${routeOf(ctx.ticket)} ticket: record how the org behaves today (mode "feature"). No failure is to be shown here, and none may be made up.`);
    }
    if (c.mode === 'bug') {
      if (c.reproduced !== true) {
        return failG([`The bug was not reproduced${c.could_not_reproduce_reason ? `: ${c.could_not_reproduce_reason}` : ''}. Work does not continue on an assumption.`], { needs_human: 'not_reproduced' });
      }
      const problems = [];
      for (const s of c.steps) {
        const es = kindsOf(s.proof);
        if (!es.some((e) => exec.includes(e.kind))) problems.push(`step ${s.n} has no execution proof (needs one of: ${exec.join(', ')}). Reading code is not a reproduction.`);
      }
      const all = c.steps.flatMap((s) => kindsOf(s.proof));
      if (!all.some((e) => exec.includes(e.kind) && e.org && !isProduction(getOrg(ctx.cfg, e.org)))) problems.push('no step was executed in a non-production org');
      // The symptom: the expected behaviour, asserted, and the engine's check says FAIL.
      const byId = new Map(listClaims(ctx.root, ctx.key).map((x) => [x.id, x]));
      const who = ctx.ticket.reported_as || (c.actor && !/^admin/i.test(c.actor) ? c.actor : null);
      const failing = [];
      const criteria = new Set([...(ctx.read('01-understanding')?.acceptance_criteria || []), ...(ctx.read('00-ticket')?.acceptance_criteria || [])].map((a) => a.id));
      if (!(c.checks || []).length) problems.push('no failing check: observe the symptom, assert the EXPECTED behaviour (orgtomo claim assert ...), and name the claim under "checks". The engine must answer FAIL for a bug to count as reproduced');
      for (const id of c.checks || []) {
        const cl = byId.get(id);
        if (!cl) { problems.push(`${id} is not a claim the engine checked`); continue; }
        if (cl.status !== 'current') { problems.push(`${id} was withdrawn or replaced; observe and assert again`); continue; }
        // A failing check about something else is not this bug. The check names the criterion of this ticket that it shows failing;
        // the same check has to pass on the build later, so a check that has nothing to do with the fix never turns the ticket green.
        if (!cl.acceptance || !criteria.has(cl.acceptance)) { problems.push(`${id} is not tied to an acceptance criterion of this ticket (${[...criteria].join(', ') || 'none recorded'}). A failing check about something else does not reproduce this bug: assert the expected behaviour of the criterion (orgtomo claim assert ${ctx.key} --ac <AC id> ...)`); continue; }
        if (cl.outcome === 'PASS') problems.push(`${id} says PASS: the expected behaviour holds there, so this does not reproduce the bug`);
        else if (cl.outcome === 'HOLD') problems.push(`${id} could not be checked: ${cl.reasons[0]}`);
        else if (cl.scope.org && isProduction(getOrg(ctx.cfg, cl.scope.org))) problems.push(`${id} was observed in production`);
        else if (who && cl.scope.persona !== who) problems.push(`${id} was observed ${cl.scope.persona ? `as "${cl.scope.persona}"` : 'with the administrator login'}. The ticket is about "${who}": reproduce it as that user (a login of an administrator sees and may do more)`);
        else failing.push(cl);
      }
      // Seen twice: one odd reading is not a bug.
      const repeats = new Map();
      for (const cl of failing) { const k = `${cl.subject} ${cl.field || ''}`; repeats.set(k, new Set([...(repeats.get(k) || []), cl.receipt])); }
      if (failing.length && ![...repeats.values()].some((set) => set.size >= 2)) problems.push('the failure was observed once. Read the same thing again (a fresh read, a new receipt) and assert again, so that it is shown to persist');
      // The cause is a statement of its own. Reading source can suggest it; only something that ran can confirm it.
      if (!c.root_cause) problems.push('root_cause is missing: say what causes the failure, or say plainly that it is not confirmed yet (confirmed: false, confirm_by: what would show it)');
      else if (c.root_cause.confirmed === false) { if (!(c.root_cause.confirm_by || '').trim()) problems.push('root_cause is marked as not confirmed: say in confirm_by what would confirm it'); } else if (!kindsOf(c.root_cause.proof).some((e) => exec.includes(e.kind))) problems.push('root_cause rests on reading source or documentation only. That shows where the cause may be, not that it is the cause. Add proof from something that ran, or mark it confirmed: false');
      return problems.length ? failG(problems) : pass([`${failing.length} failing check(s) by the engine${who ? `, observed as ${who}` : ''}`, ...(c.root_cause?.confirmed === false ? ['the cause is not confirmed yet: the plan must contain the step that confirms it'] : [])]);
    }
    const es = kindsOf(c.before_state.proof);
    return es.some((e) => ['soql', 'brain', 'retrieve', 'browser', 'describe', 'apex-run', 'record-read', 'ui-journey'].includes(e.kind)) ? pass() : failG('before_state needs proof from the org or the Org Brain.');
  },

  dataSafe(ctx) {
    const files = [`${ctx.output}.md`, `${ctx.output}.json`].map((f) => path.join(ctx.dir, f)).filter(exists);
    // Component files are compared with their backup: text that was already in the org is not this ticket's data.
    const source = new Set();
    for (const c of ctx.contract?.components || []) for (const f of filesOf(ctx, c)) { files.push(f); source.add(f); }
    const work = path.join(ctx.dir, 'work');
    if (exists(work)) files.push(...listFiles(work).map((f) => path.join(work, f)));
    const problems = [];
    for (const f of files) {
      if (fs.statSync(f).size > 2_000_000 || /\.(png|jpe?g|gif|pdf|zip)$/i.test(f)) continue;
      const hits = source.has(f) ? newFindings(ctx.root, ctx.cfg, ctx.key, f) : scanText(readText(f), ctx.cfg.safety);
      if (hits.length) problems.push(`${path.relative(ctx.root, f)}: ${describeFindings(hits)}`);
    }
    return problems.length ? failG(problems) : pass([`${files.length} file(s) scanned`]);
  },

  planGrounding(ctx) {
    const b = buildOrg(ctx.cfg).name;
    const index = brainIndex(ctx, b) || brainIndex(ctx, ctx.cfg.pipeline.brain_base);
    if (!index) return failG(`No Org Brain index found for "${b}" or "${ctx.cfg.pipeline.brain_base}". Build it first: orgtomo brain build ${ctx.cfg.pipeline.brain_base}`);
    const problems = [];
    for (const c of ctx.contract.components) {
      const known = Boolean(index.components[c.ref]);
      const proven = (c.proof || []).map((id) => ev(ctx, id)).some((e) => e && e.ok && ['retrieve', 'soql', 'describe', 'brain', 'backup'].includes(e.kind));
      if (c.change !== 'new' && !known && !proven) problems.push(`${c.ref} is to be ${c.change === 'modify' ? 'modified' : 'deleted'} but is not in the Org Brain and has no org proof. Does it exist? Is the name exact?`);
      if (c.change === 'new' && known) problems.push(`${c.ref} is marked new but already exists (${index.components[c.ref].path}).`);
    }
    for (const id of ctx.contract.docs || []) { const e = ev(ctx, id); if (e && e.kind !== 'doc') problems.push(`${id} is listed under docs but is ${e.kind} evidence`); }
    const unordered = ctx.contract.components.map((c) => c.ref).filter((r) => !ctx.contract.order.includes(r));
    if (unordered.length) problems.push(`order does not include: ${unordered.join(', ')}`);
    // Regression: the plan names the existing tests to run before and after, so nobody has to guess later.
    const touched = ctx.contract.components.filter((c) => c.change !== 'new').map((c) => c.ref);
    const related = testsFor(ctx.root, ctx.cfg, index.org, touched).tests;
    const listed = ctx.contract.regression_tests || [];
    if (related.length && !listed.length && !(ctx.contract.regression_note || '').trim()) {
      problems.push(`${related.length} existing test class(es) touch what this plan changes (orgtomo brain tests ${index.org} ${touched.map((t) => `"${t}"`).join(' ')}). List the ones to run before and after the change in regression_tests, or say in regression_note why none is needed.`);
    }
    for (const t of listed) if (!index.components[`ApexClass:${t}`]) problems.push(`regression_tests: ${t} is not an Apex class in the Org Brain of ${index.org}`);
    return problems.length ? failG(problems) : pass(listed.length ? [`${listed.length} regression test class(es) named (${related.length} related in the Brain)`] : []);
  },

  planCoverage(ctx) {
    const u = ctx.read('01-understanding');
    if (!u) return failG('01-understanding.json not found.');
    const acs = u.acceptance_criteria.map((a) => a.id);
    const covered = new Set(ctx.contract.tests.flatMap((t) => t.covers));
    const problems = acs.filter((a) => !covered.has(a)).map((a) => `${a} is not covered by any planned test`);
    for (const c of covered) if (!acs.includes(c)) problems.push(`a test covers ${c}, which is not an acceptance criterion`);
    return problems.length ? failG(problems) : pass();
  },

  namingPlan(ctx) {
    const problems = ctx.contract.components.filter((c) => c.change === 'new').map((c) => nameProblem(ctx.cfg, c.ref)).filter(Boolean);
    return problems.length ? failG(problems) : pass();
  },

  scopeCheck(ctx) {
    const plan = ctx.read('03-plan');
    if (!plan) return failG('03-plan.json not found.');
    const planned = new Set(plan.components.map((c) => c.ref));
    const built = new Set(ctx.contract.components.map((c) => c.ref));
    const declared = new Set(ctx.contract.deviations.map((d) => d.ref));
    const problems = [];
    for (const r of built) if (!planned.has(r) && !declared.has(r)) problems.push(`${r} was built but is not in the plan and not declared as a deviation`);
    for (const r of planned) if (!built.has(r) && !declared.has(r)) problems.push(`${r} is in the plan but was not built and not declared as a deviation`);
    for (const c of ctx.contract.components) {
      if (c.change !== 'delete' && !exists(path.resolve(ctx.root, c.path))) problems.push(`${c.ref}: path ${c.path} does not exist`);
      else if (c.change !== 'delete' && refFromPath(c.path) && refFromPath(c.path) !== c.ref && !filesOf(ctx, c).some((f) => refFromPath(f) === c.ref)) problems.push(`${c.ref}: path ${c.path} belongs to ${refFromPath(c.path)}`);
    }
    return problems.length ? failG(problems) : pass(declared.size ? [`${declared.size} declared deviation(s) for the Lead to read`] : []);
  },

  behaviorScope(ctx) {
    const r = behaviourCheck(ctx.root, ctx.cfg, ctx.key, { build: ctx.contract, plan: ctx.read('03-plan') });
    const notes = [`${r.facts.length} change(s) of behaviour read from the files`];
    if (r.accepted.length) notes.push(`accepted by a human: ${r.accepted.join(', ')}`);
    return r.ok ? pass(notes) : failG(r.problems);
  },

  conventionsCheck(ctx) {
    const tests = ctx.evidence.filter((e) => e.kind === 'apex-test').flatMap((e) => { try { return readJson(path.join(ctx.dir, 'evidence', `${e.id}.json`)).payload?.methods || []; } catch { return []; } });
    const r = checkConventions(ctx.root, ctx.cfg, { components: ctx.contract.components, before: beforeOf(ctx), testResults: tests });
    if (!r.rules) return pass(['no positive rules are set in conventions.yaml']);
    const notes = [`${r.rules} rule(s), ${r.checked} file check(s)`, ...r.excused.map((e) => `${e.ref} is excused from ${e.rule} until ${e.expires}: ${e.reason}`), ...r.expired.map((e) => `the exception of ${e.ref} from ${e.rule} ended on ${e.expired}`)];
    return r.problems.length ? failG([...new Set(r.problems.map((p) => `${p.ref}${p.line ? ` line ${p.line}` : ''}: ${p.rule}. ${p.text}`))]) : pass(notes);
  },

  platformChecks(ctx) {
    const plan = ctx.read('03-plan');
    const r = platformChecks(ctx.root, { components: ctx.contract.components, before: beforeOf(ctx), effects: plan?.effects || [] });
    const review = r.findings.filter((x) => x.severity === 'review');
    // What the Reviewer has to answer is kept next to the build.
    fs.writeFileSync(path.join(ctx.dir, 'platform-findings.json'), JSON.stringify({ versions: r.versions, findings: r.findings }, null, 2) + '\n');
    const block = r.findings.filter((x) => x.severity === 'block');
    const v = Object.entries(r.versions).map(([ref, n]) => `${ref} API ${n ?? 'unknown'}`);
    return block.length ? failG(block.map((x) => `${x.ref}${x.line ? ` line ${x.line}` : ''}: ${x.rule}. ${x.text}`)) : pass([...(v.length ? [v.join('; ')] : []), ...(review.length ? [`${review.length} point(s) for the Reviewer: ${review.map((x) => x.id).join(', ')}`] : [])]);
  },

  planPlatform(ctx) {
    const problems = planPlatformProblems(ctx.contract);
    const repro = ctx.read('02-repro');
    if (repro?.root_cause?.confirmed === false && String(ctx.contract.confirms_cause || '').trim().length < 15) problems.push('the cause of the bug is not confirmed yet: say in confirms_cause which step of this plan confirms it, before the fix is built on it');
    return problems.length ? failG(problems) : pass();
  },

  /** An approved rule of this project (learned from repeated, recorded mistakes) finds the omission it was made for. */
  lessonRules(ctx) {
    // the retest in a target org is a test report: the rules of the test stage apply to it
    const r = ruleGate(ctx.def.id === 'handoff' ? { ...ctx, def: { ...ctx.def, id: 'test' } } : ctx);
    return r.ok ? pass(r.details) : failG(r.details);
  },

  /** The criteria this stage works from are worded as the decisions a person adopted. */
  adoptedCriteria(ctx) {
    const r = criteriaGate(ctx);
    return r.ok ? pass() : failG(r.details);
  },

  reviewFindings(ctx) {
    // Worked out again from the build, not read from the file next to it: a file can be changed or removed.
    const build = ctx.read('04-build');
    if (!build) return failG('04-build.json not found, so the points the engine left for the Reviewer cannot be worked out.');
    const plan = ctx.read('03-plan');
    const open = platformChecks(ctx.root, { components: build.components, before: beforeOf(ctx), effects: plan?.effects || [] }).findings.filter((x) => x.severity === 'review');
    if (!open.length) return pass(['the engine left no point for the Reviewer']);
    const said = new Map((ctx.contract.engine_findings || []).map((x) => [x.id, x]));
    const problems = open.filter((x) => !said.has(x.id)).map((x) => `${x.id}: the engine found this and the review does not answer it (engine_findings: fixed, accepted or not-applicable, with a note). ${x.text}`);
    return problems.length ? failG(problems) : pass([`${open.length} point(s) of the engine answered`]);
  },

  backupCheck(ctx) {
    const backups = ctx.evidence.filter((e) => e.kind === 'backup');
    const refs = new Set(backups.flatMap((e) => e.meta.refs || []));
    const problems = ctx.contract.components.filter((c) => c.change !== 'new' && !refs.has(c.ref)).map((c) => `${c.ref} was changed without a recorded backup`);
    const deployEv = ev(ctx, ctx.contract.deploy.evidence);
    if (deployEv) for (const b of backups) if (b.at > deployEv.at && (b.meta.refs || []).some((r) => ctx.contract.components.some((c) => c.ref === r && c.change !== 'new'))) problems.push(`backup ${b.id} was taken after the deploy ${deployEv.id}; it holds the changed version, not the original`);
    return problems.length ? failG(problems) : pass();
  },

  namingLint(ctx) {
    const problems = [];
    const rules = ctx.cfg.conventions.naming || {};
    for (const c of ctx.contract.components) {
      if (c.change === 'new') { const p = nameProblem(ctx.cfg, c.ref); if (p) problems.push(p); }
      const { type } = parseRef(c.ref);
      if (type === 'Flow' && c.change !== 'delete' && rules.flow_element) {
        const file = filesOf(ctx, c).find((f) => f.endsWith('.flow-meta.xml'));
        if (!file) continue;
        const old = backupFile(ctx, c, path.basename(file));
        const oldNames = new Set(old ? flowElements(readText(old)).map((e) => e.name) : []);
        for (const e of flowElements(readText(file))) {
          const pattern = rules.flow_element[e.kind];
          if (pattern && !oldNames.has(e.name) && !new RegExp(pattern).test(e.name)) problems.push(`${c.ref}: ${e.kind} element "${e.name}" does not match ${pattern}`);
        }
      }
    }
    return problems.length ? failG(problems) : pass();
  },

  commentLint(ctx) {
    const rules = ctx.cfg.conventions.comments || {};
    const problems = [];
    for (const c of ctx.contract.components) {
      if (c.change === 'delete') continue;
      const { type } = parseRef(c.ref);
      for (const file of filesOf(ctx, c)) {
        if (/\.(cls|trigger)$/.test(file)) {
          const text = readText(file);
          if (c.change === 'new' && rules.class_header_required) {
            const header = /^\s*\/\*\*[\s\S]*?\*\//.exec(text)?.[0] || '';
            for (const tag of rules.class_header_tags || []) if (!header.includes(tag)) problems.push(`${c.ref}: header comment is missing ${tag}`);
          }
          if (c.change === 'modify' && rules.change_line_required && rules.change_line) {
            const re = changeLineRegex(rules.change_line, ctx.key);
            if (!changedLines(ctx, c).some((l) => re.test(l.text))) problems.push(`${c.ref}: no change line for ${ctx.key} (expected the form: ${rules.change_line})`);
          }
        }
        if (type === 'Flow' && file.endsWith('.flow-meta.xml') && rules.flow_description_required) {
          if (!(val(parseXml(readText(file)), 'description') || '').trim()) problems.push(`${c.ref}: the Flow has no description`);
        }
      }
    }
    return problems.length ? failG(problems) : pass();
  },

  formatLint(ctx) {
    const f = ctx.cfg.conventions.format || {};
    const problems = [];
    for (const c of ctx.contract.components) {
      if (c.change === 'delete') continue;
      for (const file of filesOf(ctx, c).filter((x) => /\.(cls|trigger)$/.test(x))) {
        const lines = changedLines(ctx, { ...c, path: file });
        const long = f.max_line ? lines.filter((l) => l.text.length > f.max_line) : [];
        if (long.length) problems.push(`${c.ref}: ${long.length} line(s) longer than ${f.max_line} (first: line ${long[0].n})`);
        if (f.indent_style === 'space' && lines.some((l) => /^\t/.test(l.text))) problems.push(`${c.ref}: tab indentation found; this org uses ${f.indent} spaces`);
        if (f.indent_style === 'tab' && lines.some((l) => /^ {2,}\S/.test(l.text))) problems.push(`${c.ref}: space indentation found; this org uses tabs`);
        if (c.change === 'new' && f.indent_style === 'space' && f.indent) {
          const off = lines.find((l) => { const m = /^( +)\S/.exec(l.text); return m && !/^\s*\*/.test(l.text) && m[1].length % f.indent !== 0; });
          if (off) problems.push(`${c.ref}: line ${off.n} is not indented in steps of ${f.indent}`);
        }
        if (c.change === 'new' && file.endsWith('.cls') && f.sharing_default) {
          const text = readText(file);
          const isTest = /@isTest/i.test(text);
          if (!isTest && /\bclass\s+\w+/.test(text) && !/\b(with sharing|without sharing|inherited sharing)\b/.test(text) && !/\b(interface|enum)\s+\w+/.test(text.split('{')[0])) problems.push(`${c.ref}: no sharing declaration (default here is "${f.sharing_default}")`);
        }
      }
    }
    return problems.length ? failG(problems) : pass();
  },

  forbiddenLint(ctx) {
    const problems = [];
    const declared = new Set((ctx.contract.deviations || []).map((d) => d.ref));
    for (const c of ctx.contract.components) {
      if (c.change === 'delete') continue;
      for (const file of filesOf(ctx, c)) {
        const name = path.basename(file);
        for (const rule of ctx.cfg.conventions.forbidden || []) {
          if (!String(rule.files || '*').split(',').some((g) => matchGlob(g.trim(), name))) continue;
          if (rule.except && String(rule.except).split(',').some((g) => matchGlob(g.trim(), name))) continue;
          if (rule.id === 'without-sharing' && declared.has(c.ref)) continue;
          const re = new RegExp(rule.pattern);
          const hit = changedLines(ctx, { ...c, path: file }).find((l) => re.test(l.text) && !/^\s*(\/\/|\*)/.test(l.text));
          if (hit) problems.push(`${c.ref} line ${hit.n}: ${rule.id}. ${rule.why}`);
        }
      }
    }
    return problems.length ? failG(problems) : pass();
  },

  deployCheck(ctx) {
    const e = ev(ctx, ctx.contract.deploy.evidence);
    const b = buildOrg(ctx.cfg).name;
    if (!e || e.kind !== 'deploy') return failG(`${ctx.contract.deploy.evidence} is not deploy evidence. Deploy with: orgtomo org deploy ${ctx.key} <paths>`);
    const problems = [];
    if (!e.ok) problems.push(`deploy ${e.id} failed`);
    if (e.meta.check_only) problems.push(`deploy ${e.id} was check-only; the change is not in ${b}`);
    if (e.org !== b) problems.push(`deploy ${e.id} went to ${e.org}, not the build org ${b}`);
    const deployed = new Map((e.meta.files || []).map((f) => [f.file, f.sha256]));
    for (const c of ctx.contract.components.filter((x) => x.change !== 'delete')) {
      if (!(e.meta.refs || []).includes(c.ref)) problems.push(`${c.ref} was not part of deploy ${e.id}`);
      for (const file of filesOf(ctx, c)) {
        const r = path.relative(ctx.root, file).split(path.sep).join('/');
        if (deployed.has(r) && deployed.get(r) !== sha256File(file)) problems.push(`${r} changed after deploy ${e.id}; deploy again so the org matches the files`);
      }
    }
    return problems.length ? failG(problems) : pass();
  },

  assertionReferee(ctx) {
    const u = ctx.read('01-understanding');
    if (!u) return failG('01-understanding.json not found.');
    const c = ctx.contract;
    const problems = [];
    const bad = c.results.filter((r) => r.outcome !== 'pass');
    if (c.verdict === 'pass') {
      if (bad.length) problems.push(`verdict is pass but ${bad.length} result(s) are not pass: ${bad.map((r) => r.test).join(', ')}`);
      for (const a of u.acceptance_criteria) if (!c.results.some((r) => r.covers.includes(a.id) && r.outcome === 'pass')) problems.push(`${a.id} has no passing result`);
      if (c.failures.length) problems.push('verdict is pass but failures are listed');
    } else {
      if (!c.failures.length) problems.push('verdict is fail but no failure is described');
      if (!bad.length && c.repro_rerun.outcome !== 'still_failing' && !c.regression.some((r) => r.outcome === 'fail')) problems.push('verdict is fail but every result passed');
    }
    for (const r of c.results) {
      for (const id of r.proof) {
        const e = ev(ctx, id);
        if (e && r.outcome === 'pass' && e.ok === false) problems.push(`${r.test} is marked pass but its proof ${id} records a failure`);
        if (e && e.org && c.org && e.org !== c.org) problems.push(`${r.test}: proof ${id} is from ${e.org}, not ${c.org}`);
      }
    }
    return problems.length ? failG(problems) : pass();
  },

  claimProof(ctx) {
    const u = ctx.read('01-understanding');
    if (!u) return failG('01-understanding.json not found.');
    const c = ctx.contract;
    const problems = [];
    const claims = listClaims(ctx.root, ctx.key);
    const byId = new Map(claims.map((x) => [x.id, x]));
    const status = acceptanceStatus(ctx.root, ctx.key, { org: c.org });
    const isFresh = freshness(ctx.root, ctx.key);
    for (const r of c.results) {
      for (const id of r.checks || []) {
        const cl = byId.get(id);
        if (!cl) { problems.push(`${r.test}: ${id} is not a claim the engine checked`); continue; }
        if (cl.status !== 'current') problems.push(`${r.test}: ${id} was withdrawn (${cl.revoked_reason || cl.status}). Observe and assert again`);
        else if (!isFresh(cl)) problems.push(`${r.test}: ${id} was checked on an earlier build or before the last deploy. Observe and assert again on what is in ${c.org} now`);
        if (cl.scope.org && c.org && cl.scope.org !== c.org) problems.push(`${r.test}: ${id} was observed in ${cl.scope.org}, this run is in ${c.org}`);
        if (cl.acceptance && !r.covers.includes(cl.acceptance)) problems.push(`${r.test}: ${id} is about ${cl.acceptance}, which this result does not cover`);
        if (r.outcome === 'pass' && cl.status === 'current' && cl.outcome !== 'PASS') problems.push(`${r.test} is marked pass, but the engine's check ${id} says ${cl.outcome}${cl.reasons.length ? `: ${cl.reasons[0]}` : ` (expected ${JSON.stringify(cl.expected)}, the org holds ${JSON.stringify(cl.actual)})`}`);
        // A check counts while the result it was made on is still on record as it was. This also covers a check that belongs to no criterion.
        if (cl.status === 'current' && cl.outcome === 'PASS') { const st = claimStands(ctx.root, ctx.key, cl); if (!st.ok) problems.push(`${r.test}: ${id} no longer counts: ${st.why}`); }
      }
    }
    if (c.verdict === 'pass') {
      for (const a of status) {
        const cited = c.results.filter((r) => r.covers.includes(a.id)).flatMap((r) => r.checks || []);
        if (a.outcome === 'NONE') problems.push(`${a.id} has no check by the engine in ${c.org}. Observe the result (orgtomo org read, a test run, a journey with a read-back) and assert it: orgtomo claim assert ${ctx.key} --ac ${a.id} ...`);
        else if (a.outcome === 'FAIL') problems.push(`${a.id}: the engine's check failed (${a.claims.filter((id) => byId.get(id).outcome === 'FAIL').join(', ')}), so the verdict cannot be pass`);
        else if (a.outcome === 'HOLD') problems.push(`${a.id}: the engine could not accept the proof (${[...a.claims.filter((id) => byId.get(id).outcome === 'HOLD').map((id) => `${id}: ${byId.get(id).reasons[0]}`), ...(a.not_standing || []).map((x) => `${x.id}: ${x.why}`)].join('; ')})`);
        else if (!cited.some((id) => a.claims.includes(id))) problems.push(`${a.id}: no result names its check in "checks" (${a.claims.join(', ')})`);
      }
      // A failing check that belongs to no single criterion (a bulk case, something that had to stay as it was) stands too, named in the report or not.
      for (const x of claims.filter((y) => y.status === 'current' && y.outcome === 'FAIL' && !y.acceptance && isFresh(y) && (!c.org || y.scope.org === c.org))) problems.push(`${x.id}: the engine's check of ${x.subject}${x.field ? `.${x.field}` : ''} failed on this build (expected ${JSON.stringify(x.expected)}, the org holds ${JSON.stringify(x.actual)}), so the verdict cannot be pass. A failing check stands, also when the report does not name it`);
    }
    const n = status.filter((a) => a.outcome === 'PASS').length;
    return problems.length ? failG(problems) : pass([`${n} of ${status.length} acceptance criteria checked by the engine against ${c.org}`]);
  },

  qaMatrix(ctx) {
    const c = ctx.contract;
    const cov = matrixCoverage(ctx.root, ctx.cfg, ctx.key, c);
    const probes = probeCoverage(ctx.root, ctx.key, c, ctx.read('03-plan'), ctx.read('04-build')?.components || []);
    // What is covered, what is not and what was set aside is kept for the Reviewer, whatever the verdict.
    fs.writeFileSync(path.join(ctx.dir, `qa-coverage-${c.org}.json`), JSON.stringify({ org: c.org, matrix: cov.digest, rows: cov.rows, probes }, null, 2) + '\n');
    const problems = [...cov.problems];
    if (c.verdict === 'pass') {
      for (const r of cov.uncovered) problems.push(`${r.id} (${r.acceptance ? `${r.acceptance}, ` : ''}${r.kind}): ${r.why}. Not covered: ${r.note}`);
      for (const p of probes.filter((x) => !x.ok)) problems.push(`probe "${p.probe}": ${p.why}. Missing: ${p.satisfied_by}`);
    }
    const covered = cov.rows.filter((r) => r.status === 'covered').length;
    return problems.length ? failG(problems) : pass([`${covered} of ${cov.rows.length} case(s) of the matrix covered by a check of the engine in ${c.org}`, ...cov.set_aside.map((r) => `${r.id} (${r.kind}) was set aside: ${r.reason}`)]);
  },

  falseGreen(ctx) {
    const c = ctx.contract;
    if (c.verdict !== 'pass') return pass(['the report does not claim a pass']);
    const problems = [];
    const claims = listClaims(ctx.root, ctx.key);
    const isFresh = freshness(ctx.root, ctx.key);
    const live = claims.filter((x) => x.status === 'current' && isFresh(x) && (!c.org || x.scope.org === c.org));
    const stands = (x) => claimStands(ctx.root, ctx.key, x).ok;
    // 1. Red before green: what the reproduction showed failing is looked at again, the same way, and passes now.
    const repro = ctx.read('02-repro');
    const b = buildOrg(ctx.cfg).name;
    const isBug = reproModeFor(ctx.ticket) === 'bug';
    if (isBug && (!repro || repro.mode !== 'bug')) problems.push('this is a bug ticket and 02-repro.json is missing or is not a reproduction any more: what showed the bug cannot be looked at again');
    // In a target org: an expectation that failed there earlier (before the deploy or the change a person made) is checked again, and passes now.
    if (c.org && c.org !== b) {
      const earlier = claims.filter((x) => x.outcome === 'FAIL' && x.scope.org === c.org && !isFresh(x));
      const sameWish = (red) => (x) => x.acceptance === red.acceptance && (x.field || '') === (red.field || '') && x.operator === red.operator && JSON.stringify(x.expected) === JSON.stringify(red.expected) && (x.scope.want?.persona || null) === (red.scope.want?.persona || null);
      const told = new Set();
      for (const red of earlier) {
        const k = [red.acceptance, red.field, red.operator, JSON.stringify(red.expected)].join('|');
        if (told.has(k) || live.some((x) => sameWish(red)(x) && x.outcome === 'PASS' && stands(x))) continue;
        told.add(k);
        problems.push(`${red.id} failed in ${c.org} earlier (${red.acceptance || 'no criterion'}: ${red.field || red.subject} was ${JSON.stringify(red.actual)}, expected ${JSON.stringify(red.expected)}). The same expectation was not checked again in ${c.org} since. Observe and assert it again: only then is it known that this failure is gone`);
      }
    }
    if (isBug && repro?.mode === 'bug' && c.org === b) {
      const byId = new Map(claims.map((x) => [x.id, x]));
      for (const id of repro.checks || []) {
        const red = byId.get(id);
        if (!red || red.outcome !== 'FAIL') continue;
        const same = (x) => x.subject === red.subject && (x.field || '') === (red.field || '') && x.operator === red.operator && JSON.stringify(x.expected) === JSON.stringify(red.expected) && (x.scope.want?.persona || null) === (red.scope.want?.persona || null);
        if (!live.some((x) => same(x) && x.outcome === 'PASS' && stands(x))) problems.push(`${id} showed the bug (${red.subject}${red.field ? `.${red.field}` : ''} was ${JSON.stringify(red.actual)}, expected ${JSON.stringify(red.expected)}). The same check was not made again on this build. Read the same record again and assert the same expectation: only then is it known that this red turned green`);
      }
    }
    // 2. A result that failed and then passed on the same build, with nothing changed in between.
    const groups = new Map();
    for (const x of live) { const k = [x.acceptance, x.subject, x.field, x.operator, JSON.stringify(x.expected), x.scope.want?.persona].join('|'); groups.set(k, [...(groups.get(k) || []), x]); }
    for (const g of groups.values()) if (g.some((x) => x.outcome === 'FAIL') && g.some((x) => x.outcome === 'PASS')) problems.push(`${g.map((x) => `${x.id} ${x.outcome}`).join(', ')}: the same check failed and passed on the same build. That is not a pass. A human looks at it (orgtomo human settle-flake ${ctx.key} <claim id> <why>), or the cause is found`);
    // 3. A planned test with no result, and a result that did not run.
    const plan = ctx.read('03-plan');
    const have = new Set(c.results.map((r) => r.test));
    for (const t of plan?.tests || []) if (!have.has(t.id)) problems.push(`the planned test ${t.id} (${t.kind}) has no result in this report. A test that was left out is said so (outcome "blocked", with the reason), never dropped`);
    for (const r of c.results.filter((x) => x.outcome === 'blocked')) problems.push(`${r.test} did not run (${r.notes || 'blocked'}): a report with a test that did not run is not a pass`);
    // 4. A test run that is cited as passing and returned no method (a timeout, a queued run).
    for (const id of new Set(c.results.filter((r) => r.outcome === 'pass').flatMap((r) => r.proof))) {
      const e = ev(ctx, id);
      if (e?.kind === 'apex-test' && /^0\/0 /.test(e.summary || '')) problems.push(`${id} is a test run that returned no result (it timed out or is still queued). It proves nothing`);
    }
    return problems.length ? failG(problems) : pass();
  },

  rerun(ctx) {
    const repro = ctx.read('02-repro');
    const c = ctx.contract;
    // Whether this is a bug is decided by the route of the ticket. A missing file does not make it another kind of ticket.
    if (reproModeFor(ctx.ticket) !== 'bug') return pass(['not a bug ticket']);
    if (!repro || repro.mode !== 'bug') return failG('this is a bug ticket and 02-repro.json is missing or is not a reproduction any more. Without it nobody can say that the bug is gone.');
    const problems = [];
    if (c.repro_rerun.outcome === 'not_applicable') problems.push('this is a bug ticket: the reproduction must be executed again after the build');
    const build = ctx.read('04-build');
    const deployEv = build && ev(ctx, build.deploy.evidence);
    const proofs = c.repro_rerun.proof.map((id) => ev(ctx, id)).filter(Boolean);
    if (!proofs.length) problems.push('repro_rerun has no proof');
    if (deployEv && proofs.some((e) => e.at <= deployEv.at)) problems.push('repro_rerun proof is older than the deploy; run the scenario again on the new build');
    if (c.repro_rerun.outcome === 'still_failing' && c.verdict !== 'fail') problems.push('the bug still reproduces, so the verdict must be fail');
    return problems.length ? failG(problems) : pass();
  },

  noRegression(ctx) {
    const base = ctx.read('00-baseline');
    if (!base) {
      return ctx.cfg.agents.agents.baseline?.enabled === false ? pass(['skipped: Baseline agent is off']) : failG('00-baseline.json not found, so regression cannot be judged.');
    }
    // What the report writes about a regression test is not what counts. The engine's own test runs are:
    // in the org this report is about, after the build that is in that org now.
    const org = ctx.contract.org || buildOrg(ctx.cfg).name;
    const fresh = receiptFreshness(ctx.root, ctx.key);
    const runs = ctx.evidence.filter((e) => e.kind === 'apex-test' && e.org === org && fresh(e));
    const methodsOf = (e) => { const v = verifyReceipt(ctx.root, ctx.key, e.id); return v.ok ? v.payload?.methods || [] : []; };
    const latest = new Map();
    const held = new Map();
    for (const e of runs) for (const m of methodsOf(e)) { latest.set(m.name, { outcome: m.outcome, id: e.id }); held.set(`${e.id} ${m.name}`, m.outcome); }
    const said = new Map(ctx.contract.regression.map((r) => [r.name, r]));
    const problems = [];
    for (const t of base.tests.filter((x) => x.outcome === 'pass')) {
      const r = said.get(t.name);
      const run = latest.get(t.name);
      if (!r) { problems.push(`${t.name} passed before the change and was not run again`); continue; }
      if (!run) { problems.push(`${t.name} passed before the change. No test run of the engine on ${org} since the build that is there now holds it, so it was not run again. Run it: orgtomo org test ${org} --test ${t.name} --ticket ${ctx.key}`); continue; }
      if (r.evidence && !held.has(`${r.evidence} ${t.name}`)) problems.push(`${t.name}: the report names ${r.evidence}, and that is not a test run on ${org} since the current build that holds this test. The run that holds it is ${run.id}`);
      if (run.outcome !== 'pass' && r.outcome === 'pass') problems.push(`${t.name}: the report says pass, the engine's own run ${run.id} says ${run.outcome}`);
      else if (run.outcome !== 'pass' && ctx.contract.verdict === 'pass') problems.push(`${t.name} passed before the change and fails now (${run.id}), but the verdict is pass`);
    }
    return problems.length ? failG(problems) : pass();
  },

  testQuality(ctx) {
    const build = ctx.read('04-build');
    const plan = ctx.read('03-plan');
    if (!build) return failG('04-build.json not found.');
    const problems = [];
    const src = path.join(ctx.root, ctx.cfg.pipeline.source_dir || 'source', buildOrg(ctx.cfg).name);
    const all = exists(src) ? listFiles(src, { ignore: SOURCE_IGNORE }) : [];
    for (const name of build.unit_tests_added) {
      const f = all.find((x) => x.endsWith(`/classes/${name}.cls`));
      if (!f) { problems.push(`test class ${name} not found in source`); continue; }
      const text = readText(path.join(src, f));
      if (!/@isTest/i.test(text)) problems.push(`${name}: not annotated @IsTest`);
      if (!/\bAssert\.\w+\(|System\.assert(Equals|NotEquals)?\(/.test(text)) problems.push(`${name}: no assertions`);
      if (/SeeAllData\s*=\s*true/i.test(text)) problems.push(`${name}: uses SeeAllData=true`);
    }
    const automation = (plan?.components || []).some((c) => ['ApexTrigger', 'ApexClass', 'Flow'].includes(parseRef(c.ref).type) && c.change !== 'delete');
    if (automation && ctx.contract.verdict === 'pass') {
      if (!ctx.contract.bulk.tested || ctx.contract.bulk.records < 200) problems.push('automation changed: a bulk test with at least 200 records is required');
      else if (!(ctx.contract.bulk.proof || []).length) problems.push('bulk test has no proof');
    }
    return problems.length ? failG(problems) : pass();
  },

  reviewRubric(ctx) {
    const rubric = loadSpec(ctx.root, 'review-rubric').items;
    const required = rubric.filter((i) => ctx.ticket.path !== 'lite' || i.core);
    const c = ctx.contract;
    const problems = [];
    for (const item of required) {
      const a = c.rubric.find((r) => r.id === item.id);
      if (!a) problems.push(`rubric item ${item.id} is not answered`);
      else if (a.result !== 'na' && !(a.proof || []).length && !(a.note || '').trim()) problems.push(`rubric item ${item.id} has neither proof nor a note`);
    }
    const failed = c.rubric.filter((r) => r.result === 'fail');
    const serious = c.findings.filter((f) => f.severity !== 'minor');
    if (c.verdict === 'approve' && (failed.length || serious.length)) problems.push(`verdict is approve but there are ${failed.length} failed rubric item(s) and ${serious.length} blocker/major finding(s)`);
    if (c.verdict === 'changes' && !failed.length && !c.findings.length) problems.push('verdict is changes but nothing is reported as wrong');
    return problems.length ? failG(problems) : pass();
  },

  reviewerIndependence(ctx) {
    const a = ctx.cfg.agents;
    if (!a.rules?.reviewer_differs_from_builder) return pass(['rule is off']);
    return !sameModel(a.agents.reviewer.model, a.agents.builder.model) ? pass() : failG(`Reviewer ("${a.agents.reviewer.model}") and Builder ("${a.agents.builder.model}") run on the same model.`);
  },

  commsSafe(ctx) {
    const hits = scanText(JSON.stringify(ctx.contract), ctx.cfg.safety);
    const problems = hits.length ? [describeFindings(hits)] : [];
    if (ctx.contract.never_posted !== true) problems.push('drafts must be marked never_posted: true');
    return problems.length ? failG(problems) : pass();
  },

  lessonsEvidence(ctx) {
    const known = new Set(listObservations(ctx.root).map((o) => o.id));
    const cited = [...ctx.contract.went_well, ...ctx.contract.went_wrong, ...ctx.contract.lessons].flatMap((x) => x.observations);
    const problems = cited.filter((id) => !known.has(id)).map((id) => `${id} is not a recorded observation`);
    return problems.length ? failG(problems) : pass();
  },
};

/** Rows a query evidence item returned (older entries carry it only in the summary). */
const rowsOf = (e) => (typeof e.meta?.total === 'number' ? e.meta.total : Number(/^(\d+) row/.exec(e.summary || '')?.[1] ?? NaN));

/** Turn the change-line template from conventions.yaml into a RegExp for one ticket. */
export function changeLineRegex(template, key) {
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const map = { '{date}': '\\d{4}-\\d{2}-\\d{2}', '{ticket}': esc(key), '{author}': '.+?', '{what}': '.+' };
  return new RegExp(template.split(/(\{date\}|\{ticket\}|\{author\}|\{what\})/).map((part) => map[part] ?? esc(part)).join(''));
}

/** Name of a new component against conventions.yaml; returns a problem string or null. */
export function nameProblem(cfg, ref) {
  const n = cfg.conventions.naming || {};
  const { type, name } = parseRef(ref);
  const leaf = name.split('.').pop();
  const rule = {
    ApexClass: /Test$/.test(leaf) ? n.apex_test : n.apex_class,
    ApexTrigger: n.apex_trigger,
    Flow: n.flow,
    CustomField: n.custom_field,
    CustomObject: /__(mdt|e|x|b)$/.test(leaf) ? null : n.custom_object,
    LightningComponentBundle: n.lwc,
  }[type];
  if (!rule) return null;
  return new RegExp(rule).test(leaf) ? null : `${ref}: name "${leaf}" does not match the ${type} rule ${rule}`;
}

/** Named elements of a Flow file with their element kind. */
export function flowElements(xml) {
  const root = parseXml(xml);
  const kinds = ['decisions', 'recordLookups', 'recordUpdates', 'recordCreates', 'recordDeletes', 'assignments', 'loops', 'actionCalls', 'subflows', 'screens'];
  return kinds.flatMap((kind) => kids(root, kind).map((el) => ({ kind, name: val(el, 'name') }))).filter((e) => e.name);
}

/**
 * Run the gates of a stage.
 * @returns {{id: string, type: string, ok: boolean, details: string[], needs_human?: string, why: string}[]}
 */
export function runGates(ctx, gateIds) {
  const catalogue = loadSpec(ctx.root, 'gates').gates;
  const results = [];
  let contractOk = true;
  for (const id of gateIds) {
    const g = catalogue[id];
    if (!g || !GATES[g.impl]) { results.push({ id, type: g?.type || '?', ok: false, details: [`gate "${id}" is not defined`], why: '' }); continue; }
    if (!contractOk) { results.push({ id, type: g.type, ok: false, details: ['not run: the contract is invalid'], why: g.why, skipped: true }); continue; }
    let r;
    try { r = GATES[g.impl](ctx); } catch (e) { r = { ok: false, details: [`gate crashed: ${e.message}`] }; }
    if (id === 'contract' && !r.ok) contractOk = false;
    results.push({ id, type: g.type, why: g.why, ...r });
  }
  return results;
}
