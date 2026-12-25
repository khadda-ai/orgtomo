// The delivery console of one ticket: everything a person needs to decide
// about a release, read from what the engine holds.
//
//   acceptance   every criterion with the engine's own checks and where it stands, per org
//   matrix       the cases this change needs: covered, set aside (and why), missing
//   replay       what the reproduction showed failing, and the same check after the build
//   behaviour    the changes of behaviour the built files carry
//   tests        what was run, with the receipt of each run
//   pack         the deploy pack and its manifest, and whether it is still the pack that was made
//   approvals    every decision of a person, with what exactly it was given for
//   receipts     what the engine observed, and whether each saved result is still intact
//   hold         why the ticket waits, who has to act, and the one action that is right now
//
// The view holds `seen`: the revision of the ticket and the digest of the
// output that waits. A decision sent from the panel carries both back, so a
// tab that shows an older state cannot decide about a newer one.
//
// Text from the ticket, a note or an org is passed on as plain strings. This
// module never builds markup from it.
import fs from 'node:fs';
import path from 'node:path';
import { layout } from '../paths.js';
import { loadConfig } from '../config.js';
import * as T from '../ticket.js';
import { listClaims, acceptanceStatus, freshness, currentArtifact } from '../claims.js';
import { matrixCoverage, manifestOf, manifestDelta } from '../qamatrix.js';
import { packDigest, packProblems } from '../deploypack.js';
import { listDecisions, approvalStanding, fileDigest, mayApprove, observedActor } from '../decisions.js';
import { repairStatus } from '../repair.js';
import { behaviourFacts } from '../behavior.js';
import { listEvidence, verifyReceipt } from '../evidence.js';
import { redactInside } from '../mask.js';
import { projectOf } from '../scope.js';
import { isDemo, DEMO_MARKER } from '../demo.js';
import { langOf } from './projects.js';
import { refFromPath } from '../metadata.js';
import { exists, readJson, readText, writeText, writeJson, listFiles, sha256File, nowIso } from '../util.js';

const quiet = (fn, fallback) => { try { return fn(); } catch (e) { return typeof fallback === 'function' ? fallback(e) : fallback; } };
const LINES_SHOWN = 40;

/**
 * The lines of each built file that are new, and the lines of the version before the ticket that are gone. The earlier
 * version is the backup the engine took before the first deploy. A file with no backup is said to have none; it is not
 * shown as "nothing changed". Long lists are cut, with the number of lines that were left out.
 */
function lineChanges(root, cfg, key, components) {
  const bdir = path.join(layout(root).ticketDir(key), 'backup', cfg.pipeline.build_org);
  const backups = exists(bdir) ? listFiles(bdir) : [];
  const out = [];
  for (const c of components || []) {
    const abs = path.resolve(root, c.path);
    if (!exists(abs) || fs.statSync(abs).isDirectory()) continue;
    const old = backups.find((f) => refFromPath(f) === c.ref && path.basename(f) === path.basename(abs));
    if (!old) { out.push({ ref: c.ref, file: c.path, base: 'none', added: [], removed: [], more_added: 0, more_removed: 0 }); continue; }
    const now = readText(abs).split('\n');
    const before = readText(path.join(bdir, old)).split('\n');
    const inOld = new Set(before.map((l) => l.trim()));
    const inNow = new Set(now.map((l) => l.trim()));
    const added = now.map((text, i) => ({ n: i + 1, text })).filter((l) => l.text.trim() && !inOld.has(l.text.trim()));
    const removed = before.map((text, i) => ({ n: i + 1, text })).filter((l) => l.text.trim() && !inNow.has(l.text.trim()));
    out.push({ ref: c.ref, file: c.path, base: 'backup', added: added.slice(0, LINES_SHOWN), removed: removed.slice(0, LINES_SHOWN), more_added: Math.max(0, added.length - LINES_SHOWN), more_removed: Math.max(0, removed.length - LINES_SHOWN) });
  }
  return out;
}

/** The one action a person can take on the ticket now, or the reason there is none. */
function actionOf(cfg, t, actor) {
  const a = t.await || {};
  if (t.status === 'done') return { verb: null, why: 'done' };
  if (t.status === 'running') return { verb: null, why: 'team_works' };
  if (t.status === 'hold') return { verb: 'resume', needs_note: false };
  if (t.status === 'blocked') return { verb: 'resume', needs_note: true, block_kind: a.block_kind || null };
  if (t.status === 'escalated') return { verb: 'resume', needs_note: true, direction: true };
  if (a.kind === 'approval') return mayApprove(cfg, a.stage, actor) ? { verb: 'approve', other: 'reject', stage: a.stage } : { verb: null, why: 'not_approver', stage: a.stage };
  if (a.kind === 'deploy') return { verb: 'deployed', org: a.org, again: Boolean(a.block_kind === 'parity_hold' || a.problem), owner: a.owner || null };
  return { verb: 'answer', needs_note: true };
}

/** Why the ticket waits, in the engine's own fields. Null while it does not wait. */
function holdOf(t) {
  if (!['awaiting_human', 'blocked', 'escalated', 'hold'].includes(t.status)) return null;
  const a = t.await || {};
  const target = t.handoff?.targets?.[t.handoff.index] || null;
  const ph = target?.parity_hold || null;
  return {
    status: t.status, waits_for: a.kind || (t.status === 'hold' ? 'resume' : null), block_kind: a.block_kind || null, stage: a.stage || t.stage, org: a.org || null,
    owner: a.owner || ph?.owner || null, reason: a.reason || a.problem || '', problems: ph?.problems || (a.problem ? [a.problem] : []), details: a.details || [],
    since: a.since || t.updated_at || null, evidence: ph?.evidence || null, by: a.by || null,
    // a hold is not a failed expectation: nothing is rebuilt and no repair is used for it
    uses_repair: false,
  };
}

function checkRow(c, isFresh) {
  return { id: c.id, acceptance: c.acceptance || null, org: c.scope?.org || null, subject: c.subject, field: c.field || null, operator: c.operator, expected: c.expected, actual: c.actual === undefined ? null : c.actual, has_actual: c.actual !== undefined,
    outcome: c.outcome, status: c.status, current: c.status === 'current' && isFresh(c), receipt: c.receipt, at: c.created_at, by: c.asserted_by || null, persona: c.scope?.persona || null, reasons: c.reasons || [], revoked_reason: c.revoked_reason || null };
}

/** The red checks of the reproduction, each with the same check made again later. A check that was not made again is a visible gap. */
function replayOf(repro, claims) {
  if (!repro) return { mode: null, state: 'no_repro', pairs: [] };
  if (repro.mode !== 'bug') return { mode: repro.mode || 'feature', state: 'not_applicable', before_state: repro.before_state?.text || '', pairs: [] };
  if (repro.reproduced !== true) return { mode: 'bug', state: 'not_reproduced', reason: repro.could_not_reproduce_reason || '', pairs: [] };
  const byId = new Map(claims.map((c) => [c.id, c]));
  const red = (repro.checks || []).map((id) => byId.get(id)).filter(Boolean);
  const done = new Set();
  const pairs = [];
  for (const r of red) {
    const k = `${r.org} ${r.subject} ${r.field} ${r.operator} ${JSON.stringify(r.expected)}`;
    if (done.has(k)) continue;
    done.add(k);
    const same = claims.filter((c) => c.org === r.org && c.subject === r.subject && c.field === r.field && c.operator === r.operator && JSON.stringify(c.expected) === JSON.stringify(r.expected));
    const before = same.filter((c) => (repro.checks || []).includes(c.id));
    const later = same.filter((c) => !(repro.checks || []).includes(c.id) && c.at > before.at(-1).at).at(-1) || null;
    pairs.push({ subject: r.subject, field: r.field, operator: r.operator, expected: r.expected, org: r.org, before: before.map((c) => ({ id: c.id, outcome: c.outcome, actual: c.actual, at: c.at, receipt: c.receipt })), after: later ? { id: later.id, outcome: later.outcome, actual: later.actual, at: later.at, receipt: later.receipt, current: later.current } : null });
  }
  const state = !pairs.length ? 'no_checks' : pairs.every((p) => p.after?.outcome === 'PASS') ? 'red_then_green' : pairs.some((p) => p.after?.outcome === 'FAIL') ? 'still_red' : 'not_checked_again';
  return { mode: 'bug', state, root_cause: repro.root_cause?.text || '', pairs };
}

function packOf(root, cfg, key, t, dir) {
  return (t.handoff?.targets || []).map((x) => {
    const packDir = path.join(dir, '07-deploy-pack', x.org);
    const manifest = readJson(path.join(packDir, 'manifest.json'), null);
    const now = exists(packDir) ? packDigest(packDir) : null;
    return {
      org: x.org, tool: x.tool, status: x.status, made: Boolean(manifest), path: manifest ? `vault/tickets/${key}/07-deploy-pack/${x.org}/` : null,
      digest: x.pack?.digest || manifest?.content_digest || null, digest_now: now,
      intact: !x.pack?.digest ? null : now === x.pack.digest,
      manifest: manifest ? { content_digest: manifest.content_digest, built_at: manifest.built_at, api_version: manifest.api_version, source: manifest.source, components: manifest.components, destructive: manifest.destructive, flows: manifest.flows, access: manifest.access, prerequisites: manifest.prerequisites, manual_steps: manifest.manual_steps, tests: manifest.tests, tested: manifest.tested, plan: manifest.plan, review: manifest.review, build: manifest.build, rollback: manifest.rollback } : null,
      deploys: (x.deploys || []).map((d) => ({ by: d.by, at: d.at, source: d.source, reference: d.reference, pack: d.pack, decision: d.decision })),
      parity: x.parity || null, parity_hold: x.parity_hold || null, target_only: x.target_only || [], qa_delta: x.qa_delta || null,
    };
  });
}

/**
 * @param {string} root workspace folder of the project
 * @param {string} key ticket key
 * @returns {object} the view model of the delivery console
 */
export function deliveryView(root, key) {
  const cfg = loadConfig(root);
  const t = T.loadTicket(root, key);
  const dir = layout(root).ticketDir(key);
  const read = (name) => quiet(() => readJson(path.join(dir, `${name}.json`), null), null);
  const ticket = read('00-ticket');
  const u = read('01-understanding');
  const repro = read('02-repro');
  const plan = read('03-plan');
  const build = read('04-build');
  const qa = read('05-qa');
  const buildOrg = cfg.pipeline.build_org;
  const orgs = [buildOrg, ...(t.handoff?.targets || []).map((x) => x.org)].filter((o, i, all) => all.indexOf(o) === i);
  const actor = observedActor();
  const demo = isDemo(root);

  const isFresh = freshness(root, key);
  const claims = listClaims(root, key).map((c) => checkRow(c, isFresh));
  const criteria = (u?.acceptance_criteria || ticket?.acceptance_criteria || []).map((a) => ({ id: a.id, text: String(a.text || ''), source: a.source || 'ticket' }));
  const standing = Object.fromEntries(orgs.map((o) => [o, quiet(() => acceptanceStatus(root, key, { org: o }), [])]));
  const acceptance = criteria.map((a) => ({
    ...a,
    by_org: orgs.map((o) => { const s = standing[o].find((x) => x.id === a.id); return { org: o, outcome: s?.outcome || 'NONE', checks: s?.claims || [], earlier: s?.earlier || [], revoked: s?.revoked || [] }; }),
    checks: claims.filter((c) => c.acceptance === a.id),
  }));

  const coverageOf = (report) => quiet(() => { const c = matrixCoverage(root, cfg, key, report); return { org: report.org, digest: c.digest, risk: c.risk, rows: c.rows, problems: c.problems, counts: { rows: c.rows.length, covered: c.rows.filter((r) => r.status === 'covered').length, set_aside: c.set_aside.length, missing: c.rows.filter((r) => r.status === 'missing').length, failed: c.rows.filter((r) => r.status === 'failed').length } }; }, (e) => ({ org: report.org, error: String(e.message || e).slice(0, 300), rows: [], problems: [], counts: null }));
  const reports = [qa, ...(t.handoff?.targets || []).map((x) => read(`05-qa-${x.org}`))].filter(Boolean);
  const matrix = reports.map(coverageOf);
  const manifests = orgs.map((o) => manifestOf(root, key, o)).filter(Boolean);
  const same_assurance = manifests.length > 1 ? manifests.slice(1).map((m) => ({ build_org: manifests[0].org, org: m.org, delta: manifestDelta(manifests[0], m) })) : [];

  const art = currentArtifact(root, key);
  const changedSince = art ? (art.meta?.files || []).filter((x) => !exists(path.join(root, x.file)) || sha256File(path.join(root, x.file)) !== x.sha256).map((x) => x.file) : [];
  const behaviour = !build ? { state: 'no_build', facts: [] } : quiet(() => ({ state: 'compared', facts: behaviourFacts(root, cfg, key, build.components).map((f) => ({ id: f.id, ref: f.ref, part: f.part, change: f.change, kind: f.kind, detail: f.detail, sensitive: f.sensitive })), components: build.components.map((c) => ({ ref: c.ref, path: c.path, change: c.change })), effects: plan?.effects || [], files: (art?.meta?.files || []).map((x) => ({ file: x.file, sha256: x.sha256 })), build: art ? { receipt: art.id, digest: art.meta?.digest || null, at: art.at } : null, changed_since_build: changedSince, lines: lineChanges(root, cfg, key, build.components) }), (e) => ({ state: 'inaccessible', reason: String(e.message || e).slice(0, 300), facts: [] }));

  const receipts = listEvidence(root, key).map((e) => { const v = quiet(() => verifyReceipt(root, key, e.id), { ok: false, reason: 'could not be checked' }); return { id: e.id, kind: e.kind, org: e.org || null, actor: e.actor, at: e.at, ok: e.ok, summary: e.summary, intact: v.ok, problem: v.ok ? null : v.reason, org_id: e.scope?.org_id || null }; });
  const tests = {
    baseline: (read('00-baseline')?.tests || []).map((x) => ({ name: x.name, outcome: x.outcome, receipt: x.evidence || null })),
    runs: reports.map((r) => ({ org: r.org, verdict: r.verdict, results: (r.results || []).map((x) => ({ test: x.test, covers: x.covers || [], outcome: x.outcome, proof: x.proof || [], checks: x.checks || [], description: (plan?.tests || []).find((p) => p.id === x.test)?.description || '' })), regression: (r.regression || []).map((x) => ({ name: x.name, outcome: x.outcome, receipt: x.evidence || null })), rerun: r.repro_rerun?.outcome || null, failures: (r.failures || []).map((f) => ({ test: f.test, why: f.why, kind: f.kind || null })) })),
    planned: (plan?.tests || []).map((p) => ({ id: p.id, kind: p.kind, covers: p.covers || [], description: p.description || '' })),
  };

  // what a person typed as a note can hold an address or a number: it is shown redacted, like every text the engine writes out
  const clean = (text) => redactInside(String(text ?? ''), cfg.safety);
  const decisions = listDecisions(root, key).map((d) => ({ id: d.id, verb: d.verb, stage: d.stage, target: d.target, actor: d.actor, source: d.source, at: d.at, note: clean(d.note), digest: d.digest, status: d.status, ended_reason: d.ended_reason ? clean(d.ended_reason) : null, requirement_rev: d.intent_rev ?? null, ticket_rev: d.ticket_rev ?? null }));
  const approvals = ['plan', 'review'].filter((s) => t.stages?.[s]?.approved).map((s) => { const file = path.join(dir, `${s === 'plan' ? '03-plan' : '06-review'}.json`); const st = quiet(() => approvalStanding(root, cfg, key, s, { digest: fileDigest(file), intentDigest: t.intent?.digest }), { ok: false, why: 'could not be checked' }); return { stage: s, stands: st.ok, why: st.why || null, by: t.stages[s].approved.by || null, at: t.stages[s].approved.at, decision: t.stages[s].approved.decision || null }; });

  const repairs = quiet(() => { const r = repairStatus(root, cfg, t); return { used: r.used, limit: r.cap, left: r.left, list: r.repairs.map((x) => ({ n: x.n, stage: x.stage, target: x.target, kind: x.kind, reason: x.reason, at: x.at })) }; }, { used: t.loops || 0, limit: null, left: null, list: [] });
  const next = quiet(() => T.next(root, cfg, key), null);

  return {
    project: { id: projectOf(root).projectId, label: String(cfg.orgs.company || ''), demo, lang: langOf(cfg), actor },
    ticket: { key: t.key, title: t.title || '', type: t.type, route: t.route || t.type, status: t.status, stage: t.stage, path: t.path, rev: t.rev, requirement_rev: t.requirement_rev || 1, updated_at: t.updated_at || null, one_line: u?.one_line || u?.summary_plain || '' },
    seen: { rev: t.rev, digest: t.await?.digest || null, pack: t.handoff?.targets?.[t.handoff.index]?.pack?.digest || null },
    hold: holdOf(t),
    action: actionOf(cfg, t, actor),
    team_next: next ? (next.do || []).filter((x) => x.who !== 'human').map((x) => ({ who: x.who, action: String(x.action || '') })) : [],
    delivery: T.deliveryOf(cfg, t),
    acceptance, checks_without_criterion: claims.filter((c) => !c.acceptance),
    matrix, same_assurance,
    replay: replayOf(repro, claims),
    behaviour, tests,
    pack: packOf(root, cfg, key, t, dir), pack_problems: t.stage === 'handoff' ? quiet(() => packProblems(root, cfg, key), []) : [],
    approvals, decisions, receipts, repairs,
    agents: Object.keys(cfg.agents.agents || {}),
    loaded_at: nowIso(),
  };
}

// a backslash first, then the bar: otherwise a value that ends in a backslash would un-escape the bar after it and break the row
export const cell = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const showValue = (v) => (v === null || v === undefined ? '(empty)' : typeof v === 'string' ? v : JSON.stringify(v));

/**
 * Write the console of a ticket into the vault as a file a person can read or send on: console.md and console.json.
 * Addresses and numbers that the safety rules do not allow are redacted the way every other output of the engine is.
 * A demo project says DEMO at the top of both.
 * @returns {{ticket: string, files: string[], redacted: boolean, demo: boolean}}
 */
export function writeProjection(root, key) {
  const cfg = loadConfig(root);
  const v = deliveryView(root, key);
  const clean = (text) => redactInside(String(text), cfg.safety);
  const mark = v.project.demo ? `> **DEMO.** This is a demo project (${DEMO_MARKER}). Its orgs are simulated. Nothing below is evidence about a real org.\n\n` : '';
  const lines = [
    '---', 'type: delivery-console', `ticket: ${key}`, `status: ${v.ticket.status}`, `stage: ${v.ticket.stage}`, `ticket_rev: ${v.ticket.rev}`, `written_at: ${v.loaded_at}`, ...(v.project.demo ? ['demo: true'] : []), '---',
    `# ${v.project.demo ? 'DEMO · ' : ''}${key}: delivery console`, '', mark + (v.ticket.title ? `**${cell(v.ticket.title)}**` : ''), '',
    '## Where it stands', '',
    v.hold ? `It waits (${v.hold.status}${v.hold.block_kind ? `, ${v.hold.block_kind}` : ''})${v.hold.org ? ` for ${v.hold.org}` : ''}. ${v.hold.owner ? `Owner: ${cell(v.hold.owner)}. ` : ''}${cell(v.hold.reason)}` : `Status: ${v.ticket.status}, stage ${v.ticket.stage}.`,
    '', ...v.delivery.map((d) => `- ${d.org}: ${d.state}. Checked by Orgtomo: ${d.checked_by_orgtomo}.${d.handed_over ? ` Handed over by ${cell(d.handed_over.by)} at ${d.handed_over.at}.` : ''}`),
    '', '## Acceptance criteria', '', '| Id | Criterion | Org | State | Checks |', '|---|---|---|---|---|',
    ...v.acceptance.flatMap((a) => a.by_org.map((o) => `| ${a.id} | ${cell(a.text)} | ${o.org} | ${o.outcome} | ${o.checks.join(' ') || '-'} |`)),
    '', '## Test matrix', '',
    ...v.matrix.flatMap((m) => [`### ${m.org}`, '', '| Case | Kind | Criterion | State | Check or reason |', '|---|---|---|---|---|', ...m.rows.map((r) => `| ${r.id} | ${r.kind} | ${r.acceptance || '-'} | ${r.status} | ${cell(r.check || r.reason || r.note || '')} |`), '']),
    '## Reproduction, before and after', '',
    ...(v.replay.pairs.length ? ['| Record | Field | Expected | Before | After |', '|---|---|---|---|---|', ...v.replay.pairs.map((p) => `| ${p.subject} | ${p.field} | ${cell(showValue(p.expected))} | ${p.before.map((b) => `${b.outcome} (${cell(showValue(b.actual))}, ${b.id})`).join(', ')} | ${p.after ? `${p.after.outcome} (${cell(showValue(p.after.actual))}, ${p.after.id})` : 'not checked again'} |`)] : [`_${v.replay.state.replace(/_/g, ' ')}_`]),
    '', '## Changes of behaviour', '', ...(v.behaviour.facts.length ? v.behaviour.facts.map((f) => `- ${f.ref} ${f.part} ${f.change} ${f.kind}${f.detail ? `: ${cell(f.detail)}` : ''}${f.sensitive ? ' (sensitive)' : ''}`) : ['_None recorded._']),
    ...v.behaviour.facts.length || !(v.behaviour.lines || []).length ? [] : [''],
    ...(v.behaviour.lines || []).flatMap((l) => [`### ${l.ref}`, '', ...(l.base === 'none' ? ['_No earlier version to compare with._'] : [...l.removed.map((x) => `- gone, line ${x.n}: \`${x.text.trim()}\``), ...l.added.map((x) => `- new, line ${x.n}: \`${x.text.trim()}\``), ...(l.more_added + l.more_removed ? [`- ${l.more_added + l.more_removed} more line(s) are not listed here`] : [])]), '']),
    '', '## Deploy pack', '', ...(v.pack.length ? v.pack.map((p) => `- ${p.org} (${p.tool}): ${p.made ? `digest ${p.digest}, ${p.intact === false ? 'CHANGED since it was made' : 'as made'}` : 'not made yet'}; status ${p.status}`) : ['_No pack yet._']),
    '', '## Decisions of people', '', '| Id | What | Stage | Who | Where | When | State | Note |', '|---|---|---|---|---|---|---|---|', ...v.decisions.map((d) => `| ${d.id} | ${d.verb} | ${d.stage || '-'} | ${cell(d.actor)} | ${d.source} | ${d.at} | ${d.status} | ${cell(d.note)} |`),
    '', '## Receipts', '', '| Id | Kind | Org | By | When | Result | Intact |', '|---|---|---|---|---|---|---|', ...v.receipts.map((e) => `| ${e.id} | ${e.kind} | ${e.org || '-'} | ${e.actor} | ${e.at} | ${e.ok ? 'ok' : 'failed'}: ${cell(e.summary)} | ${e.intact ? 'yes' : `no: ${cell(e.problem)}`} |`), '',
  ];
  const md = clean(lines.join('\n'));
  const json = JSON.parse(clean(JSON.stringify({ ...(v.project.demo ? { DEMO: `${DEMO_MARKER}: simulated orgs, not evidence about a real org` } : {}), ...v })));
  const dir = layout(root).ticketDir(key);
  fs.mkdirSync(dir, { recursive: true });
  writeText(path.join(dir, 'console.md'), md);
  writeJson(path.join(dir, 'console.json'), json);
  return { ticket: key, files: [`vault/tickets/${key}/console.md`, `vault/tickets/${key}/console.json`], redacted: md !== lines.join('\n'), demo: v.project.demo };
}
