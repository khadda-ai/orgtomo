// Org access layer. Every call to a Salesforce org made by the engine goes
// through here, so the org rules live in one place:
//   - production: read-only, masked, never written
//   - metadata is deployed by agents only to the build org, after a backup
//   - data is written only where allowed, after the data guard and e-mail gate
//   - every call first passes the preflight of binding.js: the org is the one this project is bound to,
//     and before a write, a run or a test the org itself is asked again, now. No cached answer authorises a write.
//   - a write holds the writer lock of the physical org, so two projects never write to one org at once
import fs from 'node:fs';
import path from 'node:path';
import { org as getOrg, isProduction, canWriteData, canWriteMetadata, buildOrg } from './config.js';
import { layout, rel } from './paths.js';
import { addEvidence, listEvidence, verifyReceipt } from './evidence.js';
import { maskRecords, redactInside, redactDeep } from './mask.js';
import { scanText, describeFindings } from './guards/data.js';
import { emailGate, recordCanary } from './canary.js';
import { exists, readJson, readText, writeText, listFiles, sha256File, now, fail, uniq, SOURCE_IGNORE } from './util.js';
import { newFindings } from './backups.js';
import { refFromPath, parseRef, sourceGlobsFor } from './metadata.js';
import { spawnSync } from 'node:child_process';
import { runSf as runCli, sfRunner, authHome, childEnv } from './sfcli.js';
import { preflight, confirmOrgChange, currentBinding, productionAccess, identify } from './binding.js';
import { productionGate } from './prodread.js';
import { withOrgWriter } from './leases.js';
import { readTickets, readTicket, writeTicket } from './ticketstore.js';
import { routeAllowsMutation } from './routes.js';

/** Run the Salesforce CLI and return its parsed JSON result (see sfcli.js). */
export const runSf = (args, opts) => runCli(args, opts);

/** The check every org call goes through. A production org is reachable only through the read service. */
function checkOrg(root, cfg, o, verb, { actor, key, surface } = {}) {
  const req = { org: o.name, verb, actor: actor || null, key: key || null, surface: surface || 'engine' };
  return isProduction(o) ? productionGate(root, cfg, req) : preflight(root, cfg, { ...req, run: sfRunner(root, cfg) });
}
/** A question is read-only: nothing is backed up, deployed or run for it. */
function notForQuestion(root, key, what) {
  const t = key ? readTicket(root, key) : null;
  if (t && !routeAllowsMutation(t)) fail(`Ticket ${key} is a question. A question reads and explains; it does not ${what}. If something has to change, a human opens a ticket for that (or moves this one: orgtomo human reroute ${key} bug|feature|config <why>).`, 'QUESTION_READ_ONLY');
}
/** Run the CLI for one org of this workspace, with that org's own login folder when logins are kept apart. */
const sf = (root, cfg, o, args, opts) => sfRunner(root, cfg)(args, o, opts);
/** What a receipt records about where and as whom something was observed. */
const scopeOf = (r) => ({ binding: r.binding, org_id: r.org_id, principal: r.principal, environment: r.environment, auth_epoch: r.auth_epoch, scope_receipt: r.id });

/**
 * One gated call for the parts of the engine that build their own CLI command
 * (the Brain retrieve, the org witness).
 * @param {'read'|'retrieve'} verb
 */
export function orgCall(root, cfg, orgName, verb, args, opts = {}) {
  const o = getOrg(cfg, orgName);
  checkOrg(root, cfg, o, verb, opts);
  return sf(root, cfg, o, args, { cwd: opts.cwd });
}

const view = (b) => (b ? { alias: b.alias, org_id: b.org_id, is_sandbox: b.is_sandbox, type: b.org_type, checked_at: b.checked_at } : undefined);

/**
 * Ask the org itself who it is and whether it is a sandbox. The answer is tied
 * to the org id and the user: an alias that starts answering as a different
 * org (a refreshed sandbox, or a login to another org under the same alias)
 * stops everything on that org until a human confirms the change.
 * A write to an org whose own answer is "not a sandbox" is refused whatever orgs.yaml says.
 */
export function verifyOrg(root, cfg, orgName, { accept = false } = {}) {
  const o = getOrg(cfg, orgName);
  if (accept) return view(confirmOrgChange(root, cfg, orgName, { run: sfRunner(root, cfg) }));
  checkOrg(root, cfg, o, 'identify');
  return view(currentBinding(root, orgName));
}
/** The last answer of the org, also while the org is suspended. */
export const orgVerified = (root, orgName) => view(currentBinding(root, orgName));
/** The stored answer, only while it is recent enough to show a read view (safety.verify_org_max_age_minutes, default 12 hours). It never authorises a write. */
export function orgVerifiedFresh(root, cfg, orgName) {
  const b = currentBinding(root, orgName);
  const maxAge = Number(cfg.safety.verify_org_max_age_minutes ?? 720) * 60_000;
  return b && b.status === 'active' && now() - new Date(b.checked_at) <= maxAge ? view(b) : null;
}

/** Read-only SOQL. Results are masked before they are returned or stored. */
export function query(root, cfg, { org: orgName, soql, key, tooling = false, actor }) {
  const o = getOrg(cfg, orgName);
  const q = String(soql || '').trim();
  if (!/^select\s/i.test(q) || /;/.test(q)) fail('Only a single SELECT statement is allowed.', 'NOT_SELECT');
  if (!/\blimit\s+\d+/i.test(q) && !/\bcount\s*\(/i.test(q)) fail('Add a LIMIT (reads are bounded on purpose).', 'NO_LIMIT');
  const receipt = checkOrg(root, cfg, o, 'read', { actor, key });
  const args = ['data', 'query', '--target-org', o.alias, '--query', q];
  if (tooling) args.push('--use-tooling-api');
  const r = sf(root, cfg, o, args);
  if (!r.ok) fail(`Query failed on "${orgName}": ${r.message}`, 'SF_ERROR');
  const mask = isProduction(o) || cfg.safety.mask?.mask_sandbox_reads !== false;
  // Tooling rows describe metadata, so field names say nothing about what a value is: redact by value.
  const raw = (r.result.records || []).map(({ attributes, ...rest }) => rest);
  const records = !mask ? raw : tooling ? redactDeep(raw, cfg.safety) : maskRecords(r.result.records, cfg.safety);
  const out = { org: orgName, total: r.result.totalSize, masked: mask, records };
  if (key) out.evidence = addEvidence(root, key, { kind: 'soql', org: orgName, actor, command: q, summary: `${out.total} row(s) from ${orgName}`, payload: out, meta: { tooling, total: Number(out.total) || 0 }, scope: scopeOf(receipt) }).id;
  return out;
}

/** Sanitised org facts. Never returns a token. */
export function info(root, cfg, orgName) {
  const o = getOrg(cfg, orgName);
  const v = verifyOrg(root, cfg, orgName);
  return { name: orgName, alias: o.alias, role: o.role, is_sandbox: v.is_sandbox, type: v.type, org_id: v.org_id, host: o.host || null };
}

/** Folder inside the sfdx project where a retrieve lands first. */
export const RETRIEVE_STAGING = '.orgtomo-tmp';

/**
 * Retrieve metadata (read-only) into a folder. refs: ["ApexClass:Foo", ...]
 *
 * The Salesforce CLI refuses an output folder outside the sfdx project and
 * one inside a package directory. So the retrieve goes to a staging folder at
 * the project root, and the files are then copied to where they are wanted.
 */
export function retrieve(root, cfg, { org: orgName, refs, outDir, key, actor, kind = 'retrieve', verb = 'retrieve' }) {
  const o = getOrg(cfg, orgName);
  if (!refs?.length) fail('Nothing to retrieve.');
  const receipt = checkOrg(root, cfg, o, verb, { actor, key });
  const projectDir = sfdxProjectDir(root, cfg);
  const stagingRoot = path.join(projectDir, RETRIEVE_STAGING);
  const staging = path.join(stagingRoot, `${now().getTime()}-${process.pid}`);
  fs.mkdirSync(staging, { recursive: true });
  let r;
  try {
    // The folder is given relative to the project, never as an absolute path: when the workspace sits behind a
    // symbolic link, the CLI sees its own real path and would judge an absolute path to be outside the project.
    const args = ['project', 'retrieve', 'start', '--target-org', o.alias, '--output-dir', path.relative(projectDir, staging)];
    for (const ref of refs) args.push('--metadata', ref);
    r = sf(root, cfg, o, args, { cwd: projectDir });
    if (r.ok) { fs.mkdirSync(outDir, { recursive: true }); fs.cpSync(staging, outDir, { recursive: true }); }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    if (exists(stagingRoot) && !fs.readdirSync(stagingRoot).length) fs.rmdirSync(stagingRoot);
  }
  if (!r.ok) fail(`Retrieve from "${orgName}" failed: ${r.message}`, 'SF_ERROR');
  const files = listFiles(outDir).map((f) => ({ file: f, sha256: sha256File(path.join(outDir, f)) }));
  const found = uniq(files.map((f) => refFromPath(f.file)).filter(Boolean));
  const out = { org: orgName, requested: refs, found, missing: refs.filter((x) => !found.includes(x)), dir: rel(root, outDir), files };
  if (key) out.evidence = addEvidence(root, key, { kind, org: orgName, actor, command: `retrieve ${refs.join(' ')}`, summary: `${found.length}/${refs.length} component(s) retrieved from ${orgName}`, payload: out, scope: scopeOf(receipt) }).id;
  return out;
}

/** Folder that holds sfdx-project.json for the build org source. */
export function sfdxProjectDir(root, cfg) {
  const dir = path.join(root, cfg.pipeline.source_dir || 'source', cfg.pipeline.build_org);
  return exists(path.join(dir, 'sfdx-project.json')) ? dir : root;
}

/** Back up the current org version of components before they are changed. */
export function backup(root, cfg, { key, refs, actor }) {
  notForQuestion(root, key, 'prepare a change');
  const o = buildOrg(cfg);
  const outDir = path.join(layout(root).ticketDir(key), 'backup', o.name);
  const done = new Set(listEvidence(root, key).filter((e) => e.kind === 'backup').flatMap((e) => e.meta.refs || []));
  const todo = refs.filter((r) => !done.has(r));
  if (!todo.length) return { org: o.name, backed_up: [], new: [], note: 'All components already have a backup.' };
  const r = retrieve(root, cfg, { org: o.name, refs: todo, outDir, key: null });
  const ev = addEvidence(root, key, {
    kind: 'backup', org: o.name, actor, command: `backup ${todo.join(' ')}`,
    summary: `Backup of ${r.found.length} existing component(s); ${r.missing.length} do not exist yet`,
    payload: r, meta: { refs: todo, found: r.found, missing: r.missing },
  });
  return { org: o.name, backed_up: r.found, new: r.missing, evidence: ev.id, dir: r.dir };
}

/** Deploy to the build org. Refuses without a backup of every existing component. */
export function deploy(root, cfg, { key, paths, checkOnly = false, tests = [], actor, ticket }) {
  const o = buildOrg(cfg);
  if (!canWriteMetadata(o)) fail(`"${o.name}" does not accept metadata from agents.`, 'NOT_BUILD_ORG');
  notForQuestion(root, key, 'deploy');
  const receipt = checkOrg(root, cfg, o, 'metadata-write', { actor, key });
  if (!ticket || ticket.stage !== 'build') fail('Deploys to the build org happen only while the ticket is in the build stage.', 'WRONG_STAGE');
  if (o.shared === true) {
    // Others write to this org from places Orgtomo's lock cannot see. Builds are then never run side by side here.
    const others = readTickets(root).filter((x) => x.key !== key && x.stage === 'build' && x.status === 'running' && (x.stages?.build?.deploys || 0) > 0).map((x) => x.key);
    if (others.length) fail(`"${o.name}" is shared with writers outside this machine (orgs.yaml: shared: true), so builds run one at a time. ${others.join(', ')} is building there now. Finish or hold it first.`, 'SHARED_ORG_SERIAL');
  }
  if (!paths?.length) fail('Give the source paths to deploy.');
  const srcRoot = path.join(cfg.pipeline.source_dir || 'source', o.name);
  const files = [];
  for (const p of paths) {
    const abs = path.resolve(root, p);
    const r = rel(root, abs);
    if (!r.startsWith(srcRoot + '/') && r !== srcRoot) fail(`Only files under ${srcRoot}/ can be deployed (got ${p}).`);
    if (!exists(abs)) fail(`Path not found: ${p}`);
    if (fs.statSync(abs).isDirectory()) files.push(...listFiles(abs).map((f) => `${r}/${f}`)); else files.push(r);
  }
  const refs = uniq(files.map((f) => refFromPath(f)).filter(Boolean));
  const backedUp = new Set(listEvidence(root, key).filter((e) => e.kind === 'backup').flatMap((e) => e.meta.refs || []));
  const missing = refs.filter((r) => !backedUp.has(r));
  if (missing.length) fail(`Backup first. No backup recorded for: ${missing.join(', ')}. Run: orgtomo org backup ${key} ${missing.map((m) => `"${m}"`).join(' ')}`, 'NO_BACKUP');
  // Addresses that were already in the backed-up version are the product's own text; only new ones stop the deploy.
  const dataHits = files.flatMap((f) => newFindings(root, cfg, key, path.join(root, f)));
  if (dataHits.length) fail(`Data guard: ${describeFindings(dataHits)}`, 'DATA_GUARD');

  const args = ['project', 'deploy', 'start', '--target-org', o.alias, '--wait', '30'];
  for (const p of paths) args.push('--source-dir', path.resolve(root, p));
  if (checkOnly) args.push('--dry-run');
  if (tests.length) { args.push('--test-level', 'RunSpecifiedTests'); for (const t of tests) args.push('--tests', t); }
  const r = withOrgWriter(root, receipt.org_id, () => sf(root, cfg, o, args, { cwd: sfdxProjectDir(root, cfg) }));
  const failures = (r.result?.details?.componentFailures || r.result?.files?.filter?.((f) => f.state === 'Failed') || []).map((f) => ({ name: f.fullName, type: f.componentType || f.type, problem: f.problem || f.error }));
  const ev = addEvidence(root, key, {
    kind: 'deploy', org: o.name, actor, ok: r.ok, command: `deploy ${paths.join(' ')}${checkOnly ? ' (check only)' : ''}`,
    summary: r.ok ? `${checkOnly ? 'Check-only deploy' : 'Deploy'} of ${refs.length} component(s) to ${o.name} succeeded` : `Deploy to ${o.name} failed: ${failures.length} failure(s)`,
    payload: { refs, failures, message: r.message, status: r.result?.status, tests },
    meta: { check_only: checkOnly, refs, files: files.map((f) => ({ file: f, sha256: sha256File(path.join(root, f)) })) },
    scope: scopeOf(receipt),
  });
  if (!checkOnly) { const t = readTicket(root, key); if (t) { ((t.stages ||= {}).build ||= { status: 'pending', attempts: 0 }).deploys = (t.stages.build.deploys || 0) + 1; writeTicket(root, t); } }
  return { ok: r.ok, org: o.name, check_only: checkOnly, components: refs, failures, message: r.ok ? undefined : r.message, evidence: ev.id };
}

/** Run anonymous Apex from a file in an org where test data is allowed. */
export function apexRun(root, cfg, { org: orgName, file, key, actor }) {
  const o = getOrg(cfg, orgName);
  if (!canWriteData(o)) fail(`Agents may not run Apex in "${orgName}" (role ${o.role}).`, 'NO_DATA_WRITE');
  notForQuestion(root, key, 'run code or create data');
  const receipt = checkOrg(root, cfg, o, 'apex-run', { actor, key });
  const abs = path.resolve(root, file);
  if (!exists(abs)) fail(`File not found: ${file}`);
  const code = readText(abs);
  const hits = scanText(code, cfg.safety);
  if (hits.length) fail(`Data guard: ${describeFindings(hits)}`, 'DATA_GUARD');
  const gate = emailGate(root, cfg, o);
  if (!gate.ok) fail(gate.reason, 'EMAIL_GATE');
  const r = withOrgWriter(root, receipt.org_id, () => sf(root, cfg, o, ['apex', 'run', '--target-org', o.alias, '--file', abs]));
  const res = r.result || {};
  const debug = redactInside(String(res.logs || '').split('\n').filter((l) => /USER_DEBUG|EXCEPTION_THROWN|FATAL_ERROR|DML_BEGIN|SOQL_EXECUTE_BEGIN/.test(l)).slice(0, 400).join('\n'), cfg.safety);
  const ok = r.ok && res.success !== false && res.compiled !== false;
  const out = { ok, org: orgName, compiled: res.compiled, success: res.success, problem: res.compileProblem || res.exceptionMessage || (r.ok ? null : r.message), debug };
  if (key) out.evidence = addEvidence(root, key, { kind: 'apex-run', org: orgName, actor, ok, command: `apex run ${rel(root, abs)}`, summary: ok ? `Anonymous Apex ran on ${orgName}` : `Anonymous Apex failed on ${orgName}`, payload: { ...out, code_sha256: sha256File(abs) }, scope: scopeOf(receipt) }).id;
  return out;
}

/** Run Apex tests and record per-method outcomes. */
export function apexTest(root, cfg, { org: orgName, classes = [], tests = [], key, actor }) {
  const o = getOrg(cfg, orgName);
  if (isProduction(o)) fail('Tests are never started in production by Orgtomo.', 'PRODUCTION');
  if (!classes.length && !tests.length) fail('Name the test classes (--class) or methods (--test). Running every test in the org is a human decision.');
  const args = ['apex', 'run', 'test', '--target-org', o.alias, '--result-format', 'json', '--code-coverage', '--wait', '30'];
  for (const c of classes) args.push('--class-names', c);
  for (const t of tests) args.push('--tests', t);
  const receipt = checkOrg(root, cfg, o, 'test-run', { actor, key });
  const r = sf(root, cfg, o, args);
  const res = r.result || {};
  const methods = (res.tests || []).map((t) => ({ name: `${t.ApexClass?.Name || t.apexClass?.name || ''}.${t.MethodName || t.methodName}`, outcome: /pass/i.test(t.Outcome || t.outcome) ? 'pass' : 'fail', message: redactInside(t.Message || t.message || '', cfg.safety) || undefined }));
  const ok = methods.length > 0 && methods.every((m) => m.outcome === 'pass');
  const out = { ok, org: orgName, summary: { ran: methods.length, passed: methods.filter((m) => m.outcome === 'pass').length, failed: methods.filter((m) => m.outcome === 'fail').length, coverage: res.summary?.testRunCoverage ?? null }, methods, problem: methods.length ? undefined : r.message };
  if (key) out.evidence = addEvidence(root, key, { kind: 'apex-test', org: orgName, actor, ok, command: `apex test ${[...classes, ...tests].join(' ')}`, summary: `${out.summary.passed}/${out.summary.ran} test method(s) passed on ${orgName}`, payload: out, scope: scopeOf(receipt) }).id;
  return out;
}

/** Probe whether the org can send e-mail right now. */
export function canary(root, cfg, orgName) {
  const o = getOrg(cfg, orgName);
  if (isProduction(o)) fail('The canary is never run in production.', 'PRODUCTION');
  const file = path.join(layout(root).state, 'tmp', 'canary.apex');
  writeText(file, [
    '// Orgtomo e-mail canary. Changes nothing: it only asks whether single e-mail could be sent.',
    'try { Messaging.reserveSingleEmailCapacity(1); System.debug(LoggingLevel.ERROR, \'ORGTOMO_CANARY:ENABLED\'); }',
    'catch (Exception e) { System.debug(LoggingLevel.ERROR, \'ORGTOMO_CANARY:BLOCKED:\' + e.getTypeName()); }',
  ].join('\n') + '\n');
  checkOrg(root, cfg, o, 'test-run');
  const r = sf(root, cfg, o, ['apex', 'run', '--target-org', o.alias, '--file', file]);
  const logs = String(r.result?.logs || '');
  const status = /ORGTOMO_CANARY:BLOCKED/.test(logs) ? 'blocked' : /ORGTOMO_CANARY:ENABLED/.test(logs) ? 'enabled' : 'unknown';
  return { org: orgName, ...recordCanary(root, orgName, status, 'probe', status === 'unknown' ? (r.message || 'no canary marker in the log').slice(0, 300) : '') };
}

/**
 * A one-time login link for a sandbox, made from the CLI's own session.
 * Only the engine calls this, and only for the browser guard: the link is a
 * live credential for about a minute, so it is never printed, stored or
 * recorded as evidence. Production never gets one.
 */
export function browserLoginUrl(root, cfg, orgName, startPath = '') {
  const o = getOrg(cfg, orgName);
  if (isProduction(o)) fail('Orgtomo never opens production in the agent browser.', 'PRODUCTION');
  checkOrg(root, cfg, o, 'browser'); // the org itself must say now that it is the sandbox this project is bound to
  const args = ['org', 'open', '--target-org', o.alias, '--url-only'];
  if (startPath) args.push('--path', startPath);
  const r = sf(root, cfg, o, args);
  const url = r.result?.url;
  if (!r.ok || !url) fail(`Could not get a login link for "${orgName}": ${r.message || 'the CLI returned no URL'}`, 'SF_ERROR');
  return url;
}

/** Approximate record counts per object (the numbers Setup shows under Storage Usage). No record is read. */
export function recordCounts(root, cfg, orgName, objects = []) {
  const o = getOrg(cfg, orgName);
  const args = ['org', 'list', 'sobject', 'record-counts', '--target-org', o.alias];
  for (const name of objects) args.push('--sobject', name);
  checkOrg(root, cfg, o, 'read');
  const r = sf(root, cfg, o, args);
  if (!r.ok) fail(`Could not read record counts from "${orgName}": ${r.message}`, 'SF_ERROR');
  return Object.fromEntries((Array.isArray(r.result) ? r.result : []).map((x) => [x.name, Number(x.count) || 0]));
}

/** Compare components in a target org with the built source. Read-only. */
export function parity(root, cfg, { key, org: orgName, components, actor }) {
  const o = getOrg(cfg, orgName);
  const outDir = path.join(layout(root).state, 'tmp', 'parity', key, orgName);
  fs.rmSync(outDir, { recursive: true, force: true });
  const live = components.filter((c) => c.change !== 'delete');
  const receipt = checkOrg(root, cfg, o, 'parity-read', { actor, key });
  const r = live.length ? retrieve(root, cfg, { org: o.name, refs: live.map((c) => c.ref), outDir, key: null, verb: 'parity-read' }) : { found: [], files: [] };
  const rows = [];
  for (const c of components) {
    if (c.change === 'delete') { rows.push({ ref: c.ref, status: 'check_manually', note: 'Deletion: confirm in the org that it is gone.' }); continue; }
    if (!r.found.includes(c.ref)) { rows.push({ ref: c.ref, status: 'missing', note: `Not found in ${orgName}.` }); continue; }
    const { name } = parseRef(c.ref);
    const mine = sourceFilesOf(root, c.path);
    const theirs = r.files.filter((f) => refFromPath(f.file) === c.ref);
    const diffs = [];
    for (const m of mine) {
      const t = theirs.find((x) => path.basename(x.file) === path.basename(m.file));
      if (!t) diffs.push(`${path.basename(m.file)}: not in ${orgName}`);
      else if (normalise(readText(path.join(root, m.file))) !== normalise(readText(path.join(outDir, t.file)))) diffs.push(`${path.basename(m.file)}: content differs`);
    }
    rows.push({ ref: c.ref, status: diffs.length ? 'different' : 'same', note: diffs.join('; ') || undefined, name });
  }
  const ok = rows.every((x) => x.status === 'same' || x.status === 'check_manually');
  // A retrieve returns the newest version of a flow, which is not always the one that runs. Ask which one is active.
  const warnings = [];
  for (const c of live.filter((x) => parseRef(x.ref).type === 'Flow' && /^[A-Za-z0-9_]+$/.test(parseRef(x.ref).name))) {
    const { name } = parseRef(c.ref);
    const q = sf(root, cfg, o, ['data', 'query', '--target-org', o.alias, '--use-tooling-api', '--query', `SELECT Definition.DeveloperName, VersionNumber, Status FROM Flow WHERE Definition.DeveloperName = '${name}' ORDER BY VersionNumber DESC LIMIT 1`]);
    const newest = q.ok ? q.result?.records?.[0] : null;
    if (newest?.Status && newest.Status !== 'Active') warnings.push(`Flow ${name}: the newest version in ${orgName} (v${newest.VersionNumber}) is ${newest.Status}, not Active. The change does not run there until that version is activated.`);
  }
  const ev = addEvidence(root, key, { kind: 'parity', org: orgName, actor, ok, command: `parity ${orgName}`, summary: ok ? `${orgName} matches the build for ${rows.length} component(s)${warnings.length ? `; ${warnings.length} flow(s) not active` : ''}` : `${orgName} differs from the build`, payload: { rows, warnings }, scope: scopeOf(receipt) });
  return { ok, org: orgName, rows, warnings, evidence: ev.id };
}

/**
 * Put the backed-up versions back into the build org (human action).
 * Components the ticket created are not deleted; they are listed for the human.
 */
export function restore(root, cfg, { key, source = 'terminal' }) {
  const o = buildOrg(cfg);
  const receipt = checkOrg(root, cfg, o, 'metadata-write', { actor: 'human', key });
  const bdir = path.join(layout(root).ticketDir(key), 'backup', o.name);
  if (!exists(bdir)) fail(`Ticket ${key} has no backup for ${o.name}.`, 'NO_BACKUP');
  const srcRoot = path.join(root, cfg.pipeline.source_dir || 'source', o.name);
  const srcFiles = listFiles(srcRoot, { ignore: SOURCE_IGNORE });
  const restored = [];
  const unplaced = [];
  for (const f of listFiles(bdir)) {
    const ref = refFromPath(f);
    const target = ref && srcFiles.find((x) => refFromPath(x) === ref && path.basename(x) === path.basename(f));
    if (!target) { unplaced.push(f); continue; }
    fs.copyFileSync(path.join(bdir, f), path.join(srcRoot, target));
    restored.push(path.join(srcRoot, target));
  }
  if (!restored.length) fail('None of the backed-up files could be matched to a source file.', 'NO_MATCH');
  const args = ['project', 'deploy', 'start', '--target-org', o.alias, '--wait', '30'];
  for (const p of restored.filter((x) => !x.endsWith('-meta.xml') || !restored.includes(x.replace(/-meta\.xml$/, '')))) args.push('--source-dir', p);
  const r = withOrgWriter(root, receipt.org_id, () => sf(root, cfg, o, args, { cwd: sfdxProjectDir(root, cfg) }));
  const refs = uniq(restored.map((x) => refFromPath(rel(root, x))));
  const build = readJson(path.join(layout(root).ticketDir(key), '04-build.json'), { components: [] });
  const created = build.components.filter((c) => c.change === 'new').map((c) => c.ref);
  const ev = addEvidence(root, key, { kind: 'deploy', org: o.name, actor: 'human', ok: r.ok, command: `restore ${refs.join(' ')}`, summary: r.ok ? `Restored ${refs.length} component(s) in ${o.name} from the backup` : `Restore to ${o.name} failed`, payload: { refs, message: r.message, unplaced, created }, meta: { restore: true, refs, source }, scope: scopeOf(receipt) });
  return { ok: r.ok, org: o.name, restored: refs, not_matched: unplaced, created_by_ticket_still_in_org: created, message: r.ok ? undefined : r.message, evidence: ev.id };
}

const normalise = (s) => s.replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').trim();
function sourceFilesOf(root, p) {
  const abs = path.resolve(root, p);
  if (!exists(abs)) return [];
  if (fs.statSync(abs).isDirectory()) return listFiles(abs).map((f) => ({ file: `${rel(root, abs)}/${f}` }));
  const meta = `${abs}-meta.xml`;
  return [{ file: rel(root, abs) }, ...(exists(meta) ? [{ file: rel(root, meta) }] : [])];
}
export { sourceGlobsFor };

/**
 * Log in to one org in the login folder of this project and org (human
 * action, per-org logins only). The browser window that opens belongs to the
 * human; Orgtomo sees neither the password nor the token.
 */
export function login(root, cfg, orgName) {
  const o = getOrg(cfg, orgName);
  if (isProduction(o) && productionAccess(cfg) === 'disconnected') fail(`"${orgName}" is production and production is not connected. Orgtomo keeps no login for it.`, 'PRODUCTION_DISCONNECTED');
  const home = authHome(root, cfg, orgName);
  if (!home) fail('Logins are shared with your own user profile (safety.yaml: credentials.isolation: shared). Log in as usual: sf org login web --alias <alias>. To keep the logins of this project apart, set credentials.isolation: per-org first.', 'SHARED_LOGINS');
  const args = ['org', 'login', 'web', '--alias', o.alias, ...(o.host ? ['--instance-url', `https://${o.host}`] : [])];
  const r = spawnSync(process.env.ORGTOMO_SF_BIN || 'sf', args, { stdio: 'inherit', env: childEnv(process.env, { home }) });
  if (r.error) fail(`Could not run the Salesforce CLI: ${r.error.message}`, 'NO_SF');
  return { org: orgName, alias: o.alias, logged_in: r.status === 0, login_folder: 'kept apart for this project and org', next: r.status === 0 ? `orgtomo org verify ${orgName}` : 'The login did not finish. Run the command again.' };
}

const IDENT = /^[A-Za-z][A-Za-z0-9_]*$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*){0,4}$/;

/**
 * Read one record and store what it holds as a structured observation: the
 * record, the fields that were asked for, their values, who read it and as
 * which user. Claims are checked against this, not against a sentence.
 *
 * persona: read as a named test user of this org (orgs.yaml: personas). The
 * user's own login must answer from the same org; what that user is not
 * allowed to see comes back as "not readable", never as a guessed value.
 * before: the id of an earlier read of the same record, so that "changed" and
 * "unchanged" can be checked.
 */
export function observeRecord(root, cfg, { org: orgName, object, id, fields = [], key, actor, persona = null, before = null }) {
  const o = getOrg(cfg, orgName);
  if (!IDENT.test(String(object || ''))) fail('Name the object by its API name.', 'BAD_READ');
  if (!/^[a-zA-Z0-9]{15,18}$/.test(String(id || ''))) fail('Name the record by its 15 or 18 character id.', 'BAD_READ');
  if (!fields.length || !fields.every((f) => FIELD.test(f))) fail('Name the fields to read by their API names.', 'BAD_READ');
  if (!key) fail('A record observation belongs to a ticket (--ticket).', 'BAD_READ');
  const receipt = checkOrg(root, cfg, o, 'read', { actor, key });
  let reader = o;
  let as = null;
  if (persona) {
    const p = o.personas?.[persona];
    if (!p?.alias) fail(`"${orgName}" has no test user called "${persona}" (orgs.yaml: personas). Without it nothing can be observed as that user.`, 'NO_PERSONA');
    reader = { ...o, alias: p.alias };
    const who = identify(sfRunner(root, cfg), reader);
    const bound = currentBinding(root, orgName);
    if (!bound || who.org_id !== bound.org_id) fail(`The login of "${persona}" (${p.alias}) answers from another org than "${orgName}". Nothing was read.`, 'PERSONA_ORG_MISMATCH');
    as = { name: persona, principal: who.principal };
  }
  const cols = [...new Set(['Id', ...fields])];
  const q = `SELECT ${cols.join(', ')} FROM ${object} WHERE Id = '${id}' LIMIT 1`;
  const r = sf(root, cfg, reader, ['data', 'query', '--target-org', reader.alias, '--query', q]);
  // A field or object the reading user may not see makes the query fail. That is an observation too: "not readable as this user".
  const denied = !r.ok && /INVALID_FIELD|No such column|INVALID_TYPE|sObject type .* is not supported|insufficient access/i.test(r.message || '');
  if (!r.ok && !denied) fail(`Read failed on "${orgName}": ${r.message}`, 'SF_ERROR');
  const raw = r.ok ? (r.result?.records || [])[0] : null;
  const shown = raw ? (isProduction(o) || cfg.safety.mask?.mask_sandbox_reads !== false ? maskRecords([raw], cfg.safety)[0] : (({ attributes, ...rest }) => rest)(raw)) : null;
  const values = {};
  const masked = [];
  for (const f of fields) {
    if (!raw) continue;
    const rawValue = getDeep(raw, f);
    const shownValue = getDeep(shown, f);
    values[f] = shownValue === undefined ? null : shownValue;
    if (JSON.stringify(rawValue ?? null) !== JSON.stringify(values[f])) masked.push(f);
  }
  let prior;
  if (before) {
    const b = verifyReceipt(root, key, before);
    if (!b.ok || b.receipt.kind !== 'record-read' || b.payload?.subject !== id) fail(`${before} is not an earlier read of ${id}.`, 'BAD_READ');
    prior = b.payload.fields;
  }
  const payload = { subject: id, object, found: Boolean(raw), readable: !denied, fields: values, masked, ...(prior ? { before: prior, before_receipt: before } : {}), ...(denied ? { not_readable: String(r.message).slice(0, 300) } : {}) };
  const ev = addEvidence(root, key, {
    kind: 'record-read', org: orgName, actor, ok: !denied, command: q,
    summary: denied ? `${object} ${id} is not readable${as ? ` as ${as.name}` : ''} on ${orgName}` : raw ? `${fields.length} field(s) of ${object} ${id} read${as ? ` as ${as.name}` : ''} on ${orgName}` : `${object} ${id} not found on ${orgName}`,
    payload, meta: { object, subject: id, persona: as?.name || null, found: Boolean(raw) }, scope: { ...scopeOf(receipt), ...(as ? { persona: as } : {}) },
  });
  return { ...payload, org: orgName, persona: as?.name || null, evidence: ev.id };
}
const getDeep = (obj, dotted) => dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
