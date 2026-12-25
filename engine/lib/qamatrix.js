// The test matrix: which cases a change has to be tested with, derived by the
// engine from what the ticket is, and checked against what was really run.
//
// A Tester who tests the happy path and writes "pass" has tested one case. The
// matrix says which cases this change needs, and why:
//
//   positive    the behaviour that was asked for
//   negative    the neighbouring case that must NOT get the new behaviour
//   boundary    the edge of a limit, a date, an empty or missing value
//   denied      a user who may not do or see it
//   repeat      the same record saved again: no second effect
//   rollback    a failure half-way leaves nothing half-done
//   bulk        200 records in one save, not all alike
//   preserved   each thing the ticket said must not change
//
// The rows come from the acceptance criteria, what is out of scope, the kinds
// of component that change, the effects of the plan, the users involved and
// the risk. A row counts as covered only by a check the engine itself made on
// this build (a claim that says PASS), one check per row. A row can be set
// aside with a reason; that is written down and shown to the Reviewer. The
// positive row of a criterion cannot be set aside.
//
// The engine also names the kinds of probe a change needs (requiredProbes): a
// flow needs a look at a saved record, not only a unit test; a component that
// saves needs the real page, not only Jest; a callout needs its failure case.
import path from 'node:path';
import { layout } from './paths.js';
import { parseRef } from './metadata.js';
import { currentIntent } from './acceptance.js';
import { listClaims, freshness, currentArtifact, claimStands } from './claims.js';
import { listReceipts, verifyReceipt } from './receipts.js';
import { readTicket } from './ticketstore.js';
import { fileDigest } from './decisions.js';
import { readJson, writeJson, nowIso, sha256, uniq } from './util.js';

export const CASE_KINDS = ['positive', 'negative', 'boundary', 'denied', 'repeat', 'rollback', 'bulk', 'preserved'];
const AUTOMATION = ['ApexClass', 'ApexTrigger', 'Flow', 'Workflow', 'ApprovalProcess', 'AssignmentRules', 'EscalationRules'];
const ACCESS = ['PermissionSet', 'PermissionSetGroup', 'MutingPermissionSet', 'Profile', 'SharingRules', 'Role'];
const EDGE = /\b(\d+|at least|at most|more than|less than|fewer than|up to|between|before|after|older|newer|overdue|within|empty|blank|null|missing|none|zero|first|last|maximum|minimum|limit|time ?zone|midnight|today)\b/i;
const WHO = /\b(user|users|agent|agents|rep|manager|profile|permission|access|visible|see|sees|hidden|allowed|may not|cannot|only .* can)\b/i;

const matrixFile = (root, key) => path.join(layout(root).ticketDir(key), 'qa-matrix.json');
const read = (root, key, name) => readJson(path.join(layout(root).ticketDir(key), `${name}.json`), null);

/**
 * Derive the matrix of a ticket from its requirement, its plan and what it changes.
 * @returns {{ticket: string, risk: string, rows: {id: string, acceptance: string|null, kind: string, why: string, persona?: string}[], digest: string}}
 */
export function deriveMatrix(root, cfg, key) {
  const t = readTicket(root, key);
  const u = read(root, key, '01-understanding') || {};
  const plan = read(root, key, '03-plan') || {};
  const intent = currentIntent(root, key) || { acceptance: u.acceptance_criteria || [], non_goals: u.non_goals || [], examples: u.examples || [] };
  const comps = (plan.components || (u.affected || []).map((a) => ({ ref: a.component, change: a.change || 'modify' }))).filter((c) => !/Test$/.test(parseRef(c.ref).name));
  const types = uniq(comps.map((c) => parseRef(c.ref).type));
  const effects = (plan.effects || []).map((e) => e.kind);
  const risk = t?.path === 'lite' ? 'low' : u.risk || 'medium';
  const automation = types.some((x) => AUTOMATION.includes(x));
  const access = types.some((x) => ACCESS.includes(x)) || effects.some((e) => ['grant', 'access-removal', 'elevated-access'].includes(e));
  const personas = uniq([t?.reported_as, ...Object.keys(cfg.orgs?.orgs?.[cfg.pipeline.build_org]?.personas || {})].filter(Boolean));
  const outside = effects.some((e) => ['email', 'notification', 'callout', 'async', 'platform-event'].includes(e));
  const undo = effects.some((e) => ['record-delete', 'transaction', 'callout'].includes(e)) || (plan.data_changes || []).length > 0;
  const rows = [];
  const add = (acceptance, kind, why, extra = {}) => rows.push({ id: `M${rows.length + 1}`, acceptance, kind, why, ...extra });
  for (const a of intent.acceptance || []) {
    const text = `${a.text} ${(intent.examples || []).filter((e) => !e.covers || e.covers.includes(a.id)).map((e) => `${e.given || ''} ${e.when || ''} ${e.then || ''}`).join(' ')}`;
    add(a.id, 'positive', 'the behaviour that was asked for');
    if (risk === 'low' && !automation && !access) continue; // a narrow change on the lite path: the asked behaviour, and nothing else moved (below)
    if (automation || types.includes('ValidationRule') || risk === 'high') add(a.id, 'negative', automation ? 'automation changes: the neighbouring case must not get the new behaviour' : 'a rule changes: the case it must not catch');
    if (EDGE.test(text) || types.includes('ValidationRule') || risk === 'high') add(a.id, 'boundary', EDGE.test(text) ? `the criterion names an edge ("${EDGE.exec(text)[0]}")` : 'a rule or a high-risk change: the edge of its condition');
    if (access || t?.reported_as || WHO.test(a.text)) add(a.id, 'denied', access ? 'access changes: a user without the right must still be refused' : t?.reported_as ? `the ticket is about "${t.reported_as}": another kind of user must not be affected` : 'the criterion is about who may do it', personas.length ? { persona: personas[0] } : {});
    if (automation || outside) add(a.id, 'repeat', outside ? 'the change sends or starts something: saving the same record again must not do it twice' : 'automation changes: saving the same record again has no second effect');
    if (undo || risk === 'high') add(a.id, 'rollback', undo ? 'the change deletes, calls out or handles partial failure: a failure half-way leaves nothing half-done' : 'a high-risk change: a failure half-way leaves nothing half-done');
  }
  if (automation) add(null, 'bulk', '200 records in one save that are not all alike');
  for (const [i, g] of (intent.non_goals || []).entries()) add(null, 'preserved', `out of scope, so it must not change: ${g}`, { non_goal: i + 1 });
  const body = { ticket: key, risk, route: t?.route || t?.type || null, intent: { rev: intent.rev ?? null, digest: intent.digest ?? null }, basis: { types, effects: uniq(effects), personas, automation, access }, rows };
  return { ...body, digest: sha256(JSON.stringify(body)).slice(0, 24) };
}

/** Derive the matrix and keep it with the ticket (the Tester and the Reviewer read this file). */
export function storeMatrix(root, cfg, key) {
  const m = { ...deriveMatrix(root, cfg, key), derived_at: nowIso() };
  const have = readJson(matrixFile(root, key), null);
  if (have?.digest === m.digest) return have;
  writeJson(matrixFile(root, key), m);
  return m;
}
export const matrixOf = (root, cfg, key) => readJson(matrixFile(root, key), null) || deriveMatrix(root, cfg, key);

/**
 * Compare the matrix with what a QA report maps onto it.
 * @param {object} qa the QA contract (org, results, matrix: [{row, check?, status?, reason?}])
 * @returns {{rows: object[], uncovered: object[], set_aside: object[], problems: string[]}}
 */
export function matrixCoverage(root, cfg, key, qa) {
  const m = deriveMatrix(root, cfg, key);
  const claims = new Map(listClaims(root, key).map((c) => [c.id, c]));
  const isFresh = freshness(root, key);
  const said = new Map((qa.matrix || []).map((x) => [x.row, x]));
  const problems = [];
  const used = new Map();
  const rows = m.rows.map((r) => {
    const s = said.get(r.id);
    if (!s) return { ...r, status: 'missing', note: 'the report says nothing about this case' };
    if (s.status === 'not-applicable') {
      if (r.kind === 'positive') { problems.push(`${r.id} (${r.acceptance}, positive): the asked behaviour itself cannot be set aside`); return { ...r, status: 'missing', note: 'a positive case cannot be set aside' }; }
      if (String(s.reason || '').trim().length < 20) { problems.push(`${r.id} (${r.kind}): to set a required case aside, say why in a full sentence (reason)`); return { ...r, status: 'missing', note: 'set aside without a reason' }; }
      return { ...r, status: 'set-aside', reason: s.reason.trim() };
    }
    const c = claims.get(s.check);
    if (!c) return { ...r, status: 'missing', note: `${s.check || 'no check'} is not a check the engine made` };
    if (c.status !== 'current' || !isFresh(c)) return { ...r, status: 'missing', note: `${c.id} was made on an earlier build or was withdrawn` };
    if (qa.org && c.scope.org !== qa.org) return { ...r, status: 'missing', note: `${c.id} was observed in ${c.scope.org}, not in ${qa.org}` };
    if (c.outcome !== 'PASS') return { ...r, status: c.outcome === 'FAIL' ? 'failed' : 'missing', check: c.id, note: c.outcome === 'FAIL' ? `the engine's check ${c.id} says FAIL` : `${c.id}: ${c.reasons[0]}` };
    { const st = claimStands(root, key, c); if (!st.ok) return { ...r, status: 'missing', check: c.id, note: `${c.id} no longer counts: ${st.why}` }; }
    if (r.acceptance && c.acceptance && c.acceptance !== r.acceptance) return { ...r, status: 'missing', note: `${c.id} checks ${c.acceptance}, this case belongs to ${r.acceptance}` };
    if (r.kind === 'denied' && !c.scope.persona) return { ...r, status: 'missing', note: `${c.id} was observed with the administrator login. A case about a user who is refused has to be observed as such a user` };
    if (used.has(c.id)) return { ...r, status: 'missing', note: `${c.id} already stands for ${used.get(c.id)}. One check shows one case` };
    used.set(c.id, r.id);
    return { ...r, status: 'covered', check: c.id };
  });
  for (const x of qa.matrix || []) if (!m.rows.some((r) => r.id === x.row)) problems.push(`${x.row} is not a row of the matrix of this ticket (rows: ${m.rows.map((r) => r.id).join(', ')})`);
  return { digest: m.digest, risk: m.risk, rows, uncovered: rows.filter((r) => r.status === 'missing' || r.status === 'failed'), set_aside: rows.filter((r) => r.status === 'set-aside'), problems };
}

// ------------------------------------------------------------------ the right kind of probe for the kind of change

/** Evidence that observes what an org saved or ran, by how close it is to a real save. */
const STATE = ['record-read', 'ui-journey', 'soql'];

/**
 * Which kinds of probe a build needs, from the kinds of component it changes and the effects of the plan.
 * @returns {{probe: string, why: string, satisfied_by: string}[]}
 */
export function requiredProbes(components, effects = []) {
  const types = uniq(components.filter((c) => c.change !== 'delete' && !/Test$/.test(parseRef(c.ref).name)).map((c) => parseRef(c.ref).type));
  const fx = new Set(effects.map((e) => e.kind || e));
  const out = [];
  const add = (probe, why, satisfied_by) => out.push({ probe, why, satisfied_by });
  if (types.some((x) => ['ApexClass', 'ApexTrigger'].includes(x))) add('apex', 'Apex changes: a test run of the code by itself', 'a recorded Apex test run that passed');
  if (types.some((x) => ['ApexTrigger', 'Flow'].includes(x))) add('saved-record', 'a trigger or a flow changes: what a real save leaves in the record. A unit test of a class does not run the flow', 'a check on a record read, a query or a journey with a read-back');
  if (types.includes('ValidationRule')) add('saved-record', 'a validation rule changes: a save that is let through and a save that is refused', 'a check on a record read, a query or a journey with a read-back');
  if (types.includes('LightningComponentBundle')) { add('jest', 'a component changes: its own tests', 'a recorded Jest run that passed'); add('page', 'a component changes: the real page. Jest runs the component alone; it cannot show what a save in Lightning does', 'a journey in the browser with a read-back'); }
  if (types.some((x) => ['PermissionSet', 'PermissionSetGroup', 'Profile', 'MutingPermissionSet'].includes(x)) || fx.has('grant') || fx.has('access-removal')) add('as-user', 'access changes: the same thing done as a user who has the right and as one who has not', 'a check observed as a named test user');
  if (fx.has('callout')) add('callout-failure', 'the change calls another system: what happens when that system does not answer or refuses', 'a passing check or test that names the failure case (kind: callout)');
  if (fx.has('async')) add('async-done', 'the change starts work that runs later: that work was seen to finish, not only to start', 'a passing check or test of the finished work (kind: async)');
  return out.filter((p, i) => out.findIndex((x) => x.probe === p.probe) === i);
}

/**
 * Which required probes the evidence of a QA report really holds.
 * @returns {{probe: string, why: string, ok: boolean, note: string}[]}
 */
export function probeCoverage(root, key, qa, plan, components) {
  const receipts = new Map(listReceipts(root, key).map((e) => [e.id, e]));
  const isFresh = freshness(root, key);
  // only what the report itself names counts: a check that exists on the ticket and is not part of this report shows nothing for it
  const named = new Set([...(qa.results || []).flatMap((r) => r.checks || []), ...(qa.matrix || []).map((x) => x.check).filter(Boolean)]);
  const claims = listClaims(root, key, { current: true }).filter((c) => named.has(c.id) && c.outcome === 'PASS' && isFresh(c) && (!qa.org || c.scope.org === qa.org) && claimStands(root, key, c).ok);
  const passing = (qa.results || []).filter((r) => r.outcome === 'pass');
  const kindOf = new Map((plan?.tests || []).map((t) => [t.id, t.kind]));
  const cited = uniq([...passing.flatMap((r) => r.proof || []), ...claims.map((c) => c.receipt)]).map((id) => receipts.get(id)).filter((e) => e && e.ok && (!qa.org || e.org === qa.org));
  const has = (kinds) => claims.some((c) => kinds.includes(c.scope.kind));
  const artifact = currentArtifact(root, key);
  return requiredProbes(components, plan?.effects || []).map((p) => {
    let ok = false;
    if (p.probe === 'apex') ok = cited.some((e) => e.kind === 'apex-test');
    if (p.probe === 'saved-record') ok = has(STATE);
    // the component tests run on this machine, on the source: one passing run after the current build stands for every org
    let lacking = '';
    if (p.probe === 'jest') {
      // Every changed component needs its own tests in a run since the build: one that passed, and none that was skipped or failed.
      // A run in which another component's test passed says nothing about this one.
      const bundles = uniq(components.filter((c) => c.change !== 'delete' && parseRef(c.ref).type === 'LightningComponentBundle').map((c) => parseRef(c.ref).name));
      const runs = [...receipts.values()].filter((e) => e.kind === 'jest' && e.ok && (!artifact || e.at > artifact.at)).map((e) => { const v = verifyReceipt(root, key, e.id); return v.ok ? v.payload?.methods || [] : []; });
      const of = (ms, name) => ms.filter((m) => new RegExp(`(^|[\\\\/])lwc[\\\\/]${name}[\\\\/]`).test(String(m.file || '')));
      const without = bundles.filter((name) => !runs.some((ms) => { const mine = of(ms, name); return mine.some((m) => m.outcome === 'pass') && mine.every((m) => m.outcome === 'pass'); }));
      ok = bundles.length ? without.length === 0 : runs.length > 0;
      if (without.length) lacking = ` No run since the build holds a passing test of ${without.join(', ')} with none of its tests skipped`;
    }
    if (p.probe === 'page') ok = has(['ui-journey']);
    if (p.probe === 'as-user') ok = claims.some((c) => c.scope.persona);
    if (p.probe === 'callout-failure') ok = passing.some((r) => kindOf.get(r.test) === 'callout' && (r.checks || []).length > 0);
    if (p.probe === 'async-done') ok = passing.some((r) => kindOf.get(r.test) === 'async' && (r.checks || []).length > 0);
    return { ...p, ok, note: ok ? 'present' : `missing: ${p.satisfied_by}.${lacking}`.replace(/\.$/, '') };
  });
}

// ------------------------------------------------------------------ what was run, written down for the comparison of two orgs

/**
 * The manifest of one QA run: which plan and build it belongs to, what was run, what was covered and what was left out.
 * Written when a QA report passes its gates, once per org.
 */
export function writeManifest(root, cfg, key, qa, gateResults) {
  const dir = layout(root).ticketDir(key);
  const t = readTicket(root, key);
  const cov = matrixCoverage(root, cfg, key, qa);
  const build = read(root, key, '04-build');
  const artifact = currentArtifact(root, key);
  const receipts = new Map(listReceipts(root, key).map((e) => [e.id, e]));
  const tests = uniq((qa.regression || []).map((r) => `${r.name}:${r.outcome}`)).sort();
  const m = {
    ticket: key, org: qa.org, at: nowIso(), verdict: qa.verdict,
    plan: { digest: fileDigest(path.join(dir, '03-plan.json')), approved: t?.stages?.plan?.approved?.digest || null },
    intent: t?.intent || null,
    artifact: artifact ? { evidence: artifact.id, digest: artifact.meta?.digest || null, files: (artifact.meta?.files || []).length } : null,
    deployed_at: (t?.handoff?.targets || []).find((x) => x.org === qa.org)?.deployed_at || null,
    gates: gateResults.map((g) => ({ id: g.id, ok: g.ok })),
    matrix: { digest: cov.digest, rows: cov.rows.map(({ id, acceptance, kind, status, check, reason }) => ({ id, acceptance, kind, status, check: check || null, reason: reason || null })) },
    probes: probeCoverage(root, key, qa, read(root, key, '03-plan'), build?.components || []).map(({ probe, ok }) => ({ probe, ok })),
    tests,
    results: (qa.results || []).map((r) => ({ test: r.test, outcome: r.outcome, checks: r.checks || [] })),
    omissions: [...cov.set_aside.map((r) => ({ row: r.id, kind: r.kind, reason: r.reason })), ...(qa.results || []).filter((r) => r.outcome === 'blocked').map((r) => ({ test: r.test, reason: r.notes || 'blocked' }))],
    evidence_from: uniq([...(qa.results || []).flatMap((r) => r.proof || [])].map((id) => receipts.get(id)?.org).filter(Boolean)),
  };
  writeJson(path.join(dir, `qa-manifest-${qa.org}.json`), m);
  return m;
}
export const manifestOf = (root, key, org) => readJson(path.join(layout(root).ticketDir(key), `qa-manifest-${org}.json`), null);

/** What differs between the QA run in the build org and the one in a target org. An empty list means: the same assurance. */
export function manifestDelta(a, b) {
  const out = [];
  if (!a || !b) return [`there is no recorded QA run for ${!a ? 'the build org' : 'the target org'}`];
  if (a.plan.digest !== b.plan.digest) out.push('the two runs belong to different versions of the plan');
  if ((a.artifact?.digest || null) !== (b.artifact?.digest || null)) out.push('the two runs belong to different builds');
  if ((a.intent?.digest || null) !== (b.intent?.digest || null)) out.push('the two runs belong to different versions of the requirement');
  const rows = new Map(b.matrix.rows.map((r) => [r.id, r]));
  for (const r of a.matrix.rows) { const x = rows.get(r.id); if (!x) out.push(`${r.id} (${r.kind}) is not in the run of ${b.org}`); else if (x.status !== r.status) out.push(`${r.id} (${r.kind}): ${r.status} in ${a.org}, ${x.status} in ${b.org}`); }
  const probes = new Map(b.probes.map((p) => [p.probe, p.ok]));
  for (const p of a.probes) if (p.ok && !probes.get(p.probe)) out.push(`the probe "${p.probe}" was done in ${a.org} and not in ${b.org}`);
  const ran = new Set(b.tests.map((x) => x.split(':')[0]));
  for (const x of a.tests) { const [name] = x.split(':'); if (!ran.has(name)) out.push(`the test ${name} ran in ${a.org} and not in ${b.org}`); }
  const gates = new Map(b.gates.map((g) => [g.id, g.ok]));
  for (const g of a.gates) if (!gates.has(g.id)) out.push(`the gate ${g.id} was applied in ${a.org} and not in ${b.org}`);
  return out;
}
