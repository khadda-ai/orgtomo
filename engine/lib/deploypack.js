// Deploy pack: everything a human needs to move one ticket to the next org
// with their own tool. Orgtomo never deploys to a target org itself.
//
// Since 0.4 a pack is made only from work that still stands: the approvals of
// the plan and the review are valid for the files as they are now, the build
// that was tested is the build that is packed, and the test run on record
// belongs to that build and that plan. The pack carries a manifest
// (manifest.json, MANIFEST.md): every file with its hash, the source commit,
// what must be reviewed by a person (deletions, flow activation, access for
// new components), the tests to run, and one digest over the deployable
// content. The same build gives the same digest.
import fs from 'node:fs';
import path from 'node:path';
import { layout, rel } from './paths.js';
import { org as getOrg, buildOrg, isProduction } from './config.js';
import { packageXml, parseRef } from './metadata.js';
import { spawnSync } from 'node:child_process';
import { loadTicket, markPackReady } from './ticket.js';
import { currentArtifact } from './claims.js';
import { approvalStanding, fileDigest } from './decisions.js';
import { manifestOf } from './qamatrix.js';
import { productionAccess } from './binding.js';
import { behaviourCheck } from './behavior.js';
import { exists, readJson, writeJson, writeText, readText, listFiles, fail, formatFrontmatter, nowIso, sha256, sha256File } from './util.js';

function apiVersion(root, cfg) {
  if (cfg.pipeline.api_version) return String(cfg.pipeline.api_version);
  const f = path.join(root, cfg.pipeline.source_dir || 'source', cfg.pipeline.build_org, 'sfdx-project.json');
  const v = exists(f) ? readJson(f).sourceApiVersion : null;
  return v || fail('No API version known. Set sourceApiVersion in the build org\'s sfdx-project.json or api_version in pipeline.yaml.', 'NO_API_VERSION');
}

const TOOL_STEPS = {
  'blue-canvas': (t) => [
    `In Blue Canvas, confirm that the ${t.build} org shows the components listed in CHECKLIST.md as changed.`,
    `Create a Deployment Request from ${t.build} to ${t.org}.`,
    'Select exactly the components in CHECKLIST.md. Nothing more, nothing less.',
    `Validate the request${t.tests.length ? ' with the tests listed below' : ''}.`,
    'Do the manual steps marked "before deploy", deploy, then do the steps marked "after deploy".',
  ],
  'change-set': (t) => [
    `Change sets travel over a deployment connection. Create the outbound change set in the org that holds this change and is connected to ${t.org}.`,
    'Add exactly the components in CHECKLIST.md. Review any dependency the wizard suggests against the list before adding it.',
    `Upload it to ${t.org}.`,
    `In ${t.org}: Inbound Change Sets, Validate${t.tests.length ? ' with "Run specified tests" and the tests listed below' : ''}, then Deploy.`,
    'Change sets cannot delete components. Deletions listed in CHECKLIST.md are done by hand.',
  ],
  'git-cli': (t) => [
    'Commit the contents of this folder\'s force-app/ to your repository the way your team does.',
    `Validate: \`sf project deploy validate --manifest package.xml --target-org ${t.alias}${t.tests.length ? ` --test-level RunSpecifiedTests ${t.tests.map((x) => `--tests ${x}`).join(' ')}` : ''}\``,
    `Deploy the validated job: \`sf project deploy quick --job-id <id from the validate step> --target-org ${t.alias}\``,
    'Run these commands from this folder; it contains a minimal sfdx-project.json.',
  ],
  generic: (t) => [
    `Move exactly the components in CHECKLIST.md to ${t.org} with your deployment tool.`,
    `Validate first${t.tests.length ? ', running the tests listed below' : ''}, then deploy.`,
  ],
};

/** The commit the workspace is at, and what is not committed under the source folder. Null when the workspace is not a git repository. */
export function sourceCommit(root, cfg) {
  const git = (args) => { try { const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', shell: false, timeout: 15000 }); return r.status === 0 ? r.stdout.replace(/\s+$/, '') : null; } catch { return null; } };
  const commit = git(['rev-parse', 'HEAD']);
  if (!commit || git(['rev-parse', '--show-toplevel']) === null) return { commit: null, note: 'The workspace is not a git repository (or it has no commit yet), so there is no source commit to name. The file hashes identify the content.' };
  const src = cfg.pipeline.source_dir || 'source';
  const dirty = (git(['status', '--porcelain', '--', src]) || '').split('\n').filter(Boolean).map((l) => l.slice(3));
  return { commit, branch: git(['rev-parse', '--abbrev-ref', 'HEAD']), uncommitted: dirty, ...(dirty.length ? { note: `${dirty.length} file(s) under ${src}/ are not committed: the commit alone does not identify this pack. The file hashes do.` } : {}) };
}

/**
 * Why no pack may be made (or released) for this ticket now. An empty list means: the work still stands.
 * @returns {string[]}
 */
export function packProblems(root, cfg, key) {
  const t = loadTicket(root, key);
  const dir = layout(root).ticketDir(key);
  const problems = [];
  const file = (name) => path.join(dir, `${name}.json`);
  const need = (name, label) => { if (!exists(file(name))) { problems.push(`${label} (${name}.json) is missing`); return null; } return readJson(file(name)); };
  const plan = need('03-plan', 'the plan');
  const build = need('04-build', 'the build report');
  const qa = need('05-qa', 'the test report of the build org');
  const review = need('06-review', 'the review');
  if (qa && qa.verdict !== 'pass') problems.push('the test report of the build org does not say pass');
  if (review && review.verdict !== 'approve') problems.push('the review does not say approve');
  // An approval is valid for the text it was given for. A plan or a review that changed afterwards is not approved.
  for (const [stage, name] of [['plan', '03-plan'], ['review', '06-review']]) {
    if (!t.stages[stage]?.approved) continue; // no human approval was asked for at this stage
    const st = approvalStanding(root, cfg, key, stage, { digest: fileDigest(file(name)), intentDigest: t.intent?.digest });
    if (!st.ok) problems.push(`the approval of the ${stage} does not stand: ${st.why}`);
  }
  const art = currentArtifact(root, key);
  if (!art) { problems.push('no successful deploy to the build org is on record for this ticket'); return problems; }
  if (art.origin === 'v3') return problems; // work from before 0.4: its receipts carry no file hashes to compare
  if (build && build.deploy?.evidence !== art.id) problems.push(`the build report names ${build.deploy?.evidence || 'no deploy'}, and the last deploy to the build org is ${art.id}: the report belongs to another build`);
  const changed = (art.meta?.files || []).filter((x) => !exists(path.join(root, x.file)) || sha256File(path.join(root, x.file)) !== x.sha256).map((x) => x.file);
  if (changed.length) problems.push(`changed after the build was deployed and tested: ${changed.join(', ')}`);
  const m = manifestOf(root, key, buildOrg(cfg).name);
  if (!m) problems.push('no test run of the build org is on record');
  else {
    if (m.verdict !== 'pass') problems.push('the test run on record did not pass');
    if (m.artifact?.evidence !== art.id) problems.push(`the test run on record belongs to another build (${m.artifact?.evidence || 'none'}), the current build is ${art.id}`);
    if (plan && m.plan.digest !== fileDigest(file('03-plan'))) problems.push('the plan changed after the test run');
  }
  return problems;
}

/** One digest over what a pack deploys: its component files and its manifests. Texts for the human are not part of it. */
export function packDigest(packDir) {
  if (!exists(packDir)) return null;
  const files = listFiles(packDir, { ignore: [] }).filter((x) => x.startsWith('force-app/') || x === 'package.xml' || x === 'destructiveChanges.xml').sort();
  return sha256(files.map((x) => `${x}:${sha256File(path.join(packDir, x))}`).join('\n')).slice(0, 32);
}

const NS = /^([A-Za-z][A-Za-z0-9]{0,14})__[A-Za-z0-9_]+?(?:__c|__mdt|__e|__b|__x|__r|__kav)?$/;
/** The namespace prefix of a component name ("ns__Thing__c"), or null. A plain custom name ("Thing__c") has none. */
export function namespaceOf(name) {
  const last = String(name).split('.').pop();
  const m = NS.exec(last);
  return m && last.replace(/__(c|mdt|e|b|x|r|kav)$/, '').includes('__') ? m[1] : null;
}

/**
 * Build the pack for the current handoff target of a ticket.
 * @returns {{org: string, dir: string, components: number}}
 */
export function buildPack(root, cfg, key) {
  const t = loadTicket(root, key);
  if (t.stage !== 'handoff' || !t.handoff) fail(`Ticket ${key} is not in handoff. A deploy pack exists only after review is approved.`, 'WRONG_STAGE');
  const target = t.handoff.targets[t.handoff.index];
  const o = getOrg(cfg, target.org);
  const dir = layout(root).ticketDir(key);
  if (target.status === 'deployed' || target.status === 'parity_ok') fail(`The deploy to ${target.org} is already confirmed for ${key}. A new pack is made only after that deploy is set aside.`, 'WRONG_STAGE');
  // A retest that failed is not set aside by making the pack again. It ends through a confirmed failure (a repair), a difference of the org (a hold), or a person.
  if (target.status === 'failed') fail(`The retest in ${target.org} failed for ${key} (${(target.failure?.acceptance || []).join(', ') || 'see the report'}). A new pack does not undo that. Go on with: orgtomo next ${key}`, 'WRONG_STAGE');
  if (!['pending', 'pack_ready'].includes(target.status)) fail(`The target ${target.org} is "${target.status}" for ${key}. No pack is made now.`, 'WRONG_STAGE');
  const build = readJson(path.join(dir, '04-build.json'));
  const plan = { manual_steps: [], rollback: '', data_changes: [], ...readJson(path.join(dir, '03-plan.json'), {}) };
  const qa = readJson(path.join(dir, '05-qa.json'), { results: [] });
  // What goes into the pack is the build that was checked: no undeclared file, no change of behaviour nobody approved.
  const scope = behaviourCheck(root, cfg, key, { build, plan: readJson(path.join(dir, '03-plan.json'), null) });
  if (!scope.ok) fail(`No deploy pack is made for ${key}: the build no longer matches what was approved.\n- ${scope.problems.join('\n- ')}`, 'SCOPE_CHANGED');
  const stale = packProblems(root, cfg, key);
  if (stale.length) fail(`No deploy pack is made for ${key}: the work it would carry does not stand.\n- ${stale.join('\n- ')}`, 'PACK_BLOCKED');
  const out = path.join(dir, '07-deploy-pack', target.org);
  fs.rmSync(out, { recursive: true, force: true });

  const live = build.components.filter((c) => c.change !== 'delete');
  const gone = build.components.filter((c) => c.change === 'delete');
  const packed = new Map();
  for (const c of live) {
    const abs = path.resolve(root, c.path);
    const files = fs.statSync(abs).isDirectory() ? listFiles(abs).map((f) => path.join(abs, f)) : [abs, `${abs}-meta.xml`].filter(exists);
    for (const f of files) {
      const r = rel(root, f);
      const i = r.indexOf('/main/default/');
      const inner = i >= 0 ? r.slice(i + '/main/default/'.length) : r.split('/').slice(3).join('/');
      writeText(path.join(out, 'force-app', 'main', 'default', inner), readText(f));
      packed.set(c.ref, [...(packed.get(c.ref) || []), `force-app/main/default/${inner}`]);
    }
  }
  const version = apiVersion(root, cfg);
  writeText(path.join(out, 'package.xml'), packageXml(live.map((c) => c.ref), version));
  if (gone.length) writeText(path.join(out, 'destructiveChanges.xml'), packageXml(gone.map((c) => c.ref), version));
  writeJson(path.join(out, 'sfdx-project.json'), { packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: version });

  const tests = build.unit_tests_added || [];
  const info = { build: buildOrg(cfg).name, org: target.org, alias: o.alias, tests };
  const steps = (TOOL_STEPS[target.tool] || TOOL_STEPS.generic)(info);
  const manual = (when) => plan.manual_steps.filter((m) => m.when === when).map((m) => `- [ ] ${m.text}`).join('\n') || '_None._';
  writeText(path.join(out, 'INSTRUCTIONS.md'), `${formatFrontmatter({ type: 'deploy-instructions', ticket: key, org: target.org, tool: target.tool, at: nowIso() })}# Deploy ${key} to ${target.org} (${target.tool})\n\nYou deploy; Orgtomo does not touch ${target.org}${isProduction(o) ? ' (production: read-only for Orgtomo, always)' : ''}.\n\n## Steps\n\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n${steps.length + 1}. When the deploy is finished, type in Claude Code: \`/orgtomo:deployed ${target.org} ${key}\`. Orgtomo then compares ${target.org} with the build, read-only${target.retest ? ', and retests there' : ''}.\n\n## Tests to run with the deploy\n\n${tests.map((x) => `- ${x}`).join('\n') || '_No Apex tests were added by this ticket. Follow your org\'s rule for the test level._'}\n${isProduction(o) ? '\nProduction deploys that run specified tests need 75% coverage on each class and trigger in the deployment.\n' : ''}\n## Before you deploy\n\n- [ ] Take your tool's own backup or snapshot of the components in ${target.org}.\n- [ ] Read the manual steps in CHECKLIST.md.\n\n## If something goes wrong\n\n${plan.rollback || 'See the plan.'}\n\nThe versions that were in ${info.build} before this ticket are in \`vault/tickets/${key}/backup/${info.build}/\`.\n`);
  const flows = live.filter((c) => parseRef(c.ref).type === 'Flow').map((c) => parseRef(c.ref).name);
  const dataChanges = (plan.data_changes || []).filter((d) => !d.org || d.org === target.org);
  writeText(path.join(out, 'AFTER-DEPLOY.md'), `${formatFrontmatter({ type: 'deploy-after', ticket: key, org: target.org })}# ${key}: after the deploy to ${target.org}\n\nA deploy that succeeded says the files arrived. It does not say the org now behaves.\n\n## Check\n\n- [ ] Every component in CHECKLIST.md shows the new version in ${target.org}.\n${flows.length ? `- [ ] These flows are **active on the version you just deployed**. A flow can arrive inactive, or leave an older version active, depending on the org's settings: ${flows.map((f) => `\`${f}\``).join(', ')}\n` : ''}${gone.length ? `- [ ] Deletions: compare what is gone with the approved list in CHECKLIST.md, item by item. Nothing else was deleted.\n` : ''}- [ ] Type \`/orgtomo:deployed ${target.org} ${key}\`. Orgtomo then compares ${target.org} with the build, read-only, and tells you about any flow whose newest version is not active.\n`);
  if (dataChanges.length) {
    writeText(path.join(out, 'DATA-CHANGES.md'), `${formatFrontmatter({ type: 'deploy-data-changes', ticket: key, org: target.org, changes: dataChanges.length })}# ${key}: changes to existing records in ${target.org}\n\nOrgtomo never changes records in ${target.org}. Each change below is yours to run, and each needs all six parts before it runs. Write them as separate scripts: nobody edits a flag to turn a dry run into the real thing.\n\n${dataChanges.map((d, i) => `## ${i + 1}. ${d.what}\n\n**Records:** ${d.records}  \n**Can be undone:** ${d.reversible === false ? 'no. Decide with the owner of this data before running it.' : d.reversible === true ? 'yes' : 'not stated in the plan: find out first'}\n\n- [ ] Pre-check: a query that shows the records hold exactly the values this change expects. If they do not, stop.\n- [ ] Snapshot: the affected rows saved to a file before anything is written.\n- [ ] Dry run: reports what would change and writes nothing.\n- [ ] Commit: a separate script from the dry run.\n- [ ] Read-back: a query that proves the result.\n- [ ] Rollback: its own dry run and commit, restoring from the snapshot, with the same checks as the change.\n`).join('\n')}`);
  }
  writeText(path.join(out, 'CHECKLIST.md'), `${formatFrontmatter({ type: 'deploy-checklist', ticket: key, org: target.org })}# ${key}: what goes to ${target.org}\n\n## Components (${build.components.length})\n\n| | Type | Name | Change |\n|---|---|---|---|\n${build.components.map((c) => `| [ ] | ${parseRef(c.ref).type} | ${parseRef(c.ref).name} | ${c.change} |`).join('\n')}\n\n## Manual steps before deploy\n\n${manual('pre')}\n\n## Manual steps after deploy\n\n${manual('post')}\n${dataChanges.length ? `\n## Changes to existing records\n\n${dataChanges.length} change(s): see DATA-CHANGES.md. Orgtomo does not run them.\n` : ''}\nThen work through AFTER-DEPLOY.md.\n${gone.length ? `\n## Deletions\n\n${gone.map((c) => `- [ ] ${c.ref}`).join('\n')}\n\nSee destructiveChanges.xml. Delete only after the rest is deployed and verified.\n` : ''}\n## What was tested in ${info.build}\n\n${qa.results.map((r) => `- ${r.test}: ${r.outcome}`).join('\n') || '_See 05-qa.md._'}\n`);
  const manualProduction = isProduction(o) && productionAccess(cfg) === 'disconnected';
  if (manualProduction) {
    writeText(path.join(out, 'PRODUCTION-CHECKLIST.md'), `${formatFrontmatter({ type: 'production-checklist', ticket: key, org: target.org, production_access: 'disconnected' })}# ${key}: production checks you do by hand\n\nOrgtomo is not connected to ${target.org} and does not contact it: no login, no comparison, no query, no test. After your deploy, the state of ${target.org} is **not verified by Orgtomo**. This list is yours.\n\n## Before the deploy\n\n- [ ] The same build passed its tests in the org before this one\n- [ ] You know how to go back (see "Rollback" in INSTRUCTIONS.md)\n\n## After the deploy\n\n${build.components.map((c) => `- [ ] ${c.ref}: ${c.change === 'delete' ? 'is gone' : 'shows the new version'}`).join('\n')}\n${flows.map((n) => `- [ ] Flow ${n}: the version that is **Active** is the new one (a deploy can leave the old version active)`).join('\n')}${flows.length ? '\n' : ''}- [ ] The acceptance criteria of the ticket hold for one real case\n- [ ] Nothing was sent to customers that should not have been (e-mail, notifications)\n\n## Record\n\nConfirm the hand-over with \`/orgtomo:deployed ${target.org} ${key}\`. The ticket then shows "delivered to you; production not verified".\n`);
  }
  // ---- the manifest: what exactly is in this pack, where it comes from, and what a person has to look at
  const art = currentArtifact(root, key);
  const qam = manifestOf(root, key, info.build);
  const approvalOf = (stage) => (t.stages[stage]?.approved ? { by: t.stages[stage].approved.by || null, at: t.stages[stage].approved.at, decision: t.stages[stage].approved.decision || null, digest: t.stages[stage].approved.digest || null } : null);
  const describe = (c) => { const { type, name } = parseRef(c.ref); return { ref: c.ref, type, full_name: name, namespace: namespaceOf(name), change: c.change }; };
  const flowStatus = (c) => { const f = (packed.get(c.ref) || []).find((x) => x.endsWith('.flow-meta.xml')); return f ? /<status>\s*([A-Za-z]+)\s*<\/status>/.exec(readText(path.join(out, f)))?.[1] || null : null; };
  const ACCESS_TYPES = ['PermissionSet', 'PermissionSetGroup', 'Profile', 'MutingPermissionSet'];
  const NEEDS_ACCESS = ['CustomField', 'CustomObject', 'ApexClass', 'ApexPage', 'CustomTab', 'CustomApplication', 'CustomPermission'];
  const accessIn = live.filter((c) => ACCESS_TYPES.includes(parseRef(c.ref).type)).map((c) => c.ref);
  const created = live.filter((c) => c.change === 'new' && NEEDS_ACCESS.includes(parseRef(c.ref).type) && !/Test$/.test(parseRef(c.ref).name)).map((c) => c.ref);
  const regression = plan.regression_tests || [];
  const suite = [...new Set([...tests, ...regression])].sort();
  const all = cfg.pipeline.targets || [];
  const manifest = {
    schema: 1, ticket: key, org: target.org, tool: target.tool, built_at: nowIso(),
    pipeline: { build_org: info.build, targets: all.map((x) => x.org), step: t.handoff.index + 1, of: all.length, earlier: t.handoff.targets.slice(0, t.handoff.index).map((x) => ({ org: x.org, status: x.status })) },
    source: sourceCommit(root, cfg),
    requirement: t.intent ? { rev: t.intent.rev, digest: t.intent.digest } : null,
    plan: { digest: fileDigest(path.join(dir, '03-plan.json')), approval: approvalOf('plan') },
    review: { digest: fileDigest(path.join(dir, '06-review.json')), approval: approvalOf('review') },
    build: art ? { evidence: art.id, digest: art.meta?.digest || null, deployed_at: art.at, job: art.meta?.job_id || null } : null,
    tested: qam ? { org: qam.org, verdict: qam.verdict, at: qam.at, matrix: qam.matrix.digest, cases: qam.matrix.rows.length, set_aside: qam.omissions } : null,
    api_version: version,
    components: live.map((c) => ({ ...describe(c), files: (packed.get(c.ref) || []).sort().map((x) => ({ path: x, sha256: sha256File(path.join(out, x)) })) })),
    destructive: gone.map((c) => ({ ...describe(c), review: 'A person confirms this deletion against the approved plan before and after the deploy.' })),
    flows: live.filter((c) => parseRef(c.ref).type === 'Flow').map((c) => { const status = flowStatus(c); return { name: parseRef(c.ref).name, status_in_source: status, after_deploy: status === 'Active' ? 'the version that is active in the target must be this one' : 'this version is not meant to be active' }; }),
    access: { in_pack: accessIn, new_without_access: accessIn.length ? [] : created, ...(created.length && !accessIn.length ? { review: 'New components are in this pack and no permission set or profile is. Decide who gets access in the target, and how.' } : {}) },
    prerequisites: plan.prerequisites || [],
    manual_steps: plan.manual_steps, risks: plan.risks || [], rollback: plan.rollback || '',
    tests: { with_deploy: tests, regression, suite, suite_id: suite.length ? sha256(suite.join('\n')).slice(0, 12) : null },
    content_digest: packDigest(out),
  };
  writeJson(path.join(out, 'manifest.json'), manifest);
  const line = (x) => `| ${x.type} | ${x.full_name} | ${x.namespace || '-'} | ${x.change} | ${(x.files || []).map((y) => `\`${y.sha256.slice(0, 12)}\` ${y.path.split('/').pop()}`).join('<br>') || '-'} |`;
  writeText(path.join(out, 'MANIFEST.md'), `${formatFrontmatter({ type: 'deploy-manifest', ticket: key, org: target.org, content_digest: manifest.content_digest })}# ${key}: what this pack is

**Target:** ${target.org} (step ${manifest.pipeline.step} of ${manifest.pipeline.of}: ${[info.build, ...manifest.pipeline.targets].join(' -> ')})  
**Content digest:** \`${manifest.content_digest}\` (over the component files and package.xml; the same build gives the same digest)  
**Source commit:** ${manifest.source.commit ? `\`${manifest.source.commit}\`${manifest.source.branch ? ` on ${manifest.source.branch}` : ''}` : 'none'}${manifest.source.note ? `. ${manifest.source.note}` : ''}  
**Build:** ${manifest.build ? `${manifest.build.evidence}, deployed to ${info.build} at ${manifest.build.deployed_at}` : 'not recorded'}  
**Tested:** ${manifest.tested ? `${manifest.tested.verdict} in ${manifest.tested.org}, ${manifest.tested.cases} case(s)${manifest.tested.set_aside.length ? `, ${manifest.tested.set_aside.length} set aside (see below)` : ''}` : 'no test run on record (work from before 0.4)'}  
**Plan approved by:** ${manifest.plan.approval ? `${manifest.plan.approval.by || 'a human'} (${manifest.plan.approval.decision || 'recorded'})` : 'no approval was asked for'}  
**Review approved by:** ${manifest.review.approval ? `${manifest.review.approval.by || 'a human'} (${manifest.review.approval.decision || 'recorded'})` : 'no approval was asked for'}

## Components (${manifest.components.length})

| Type | Full name | Namespace | Change | Files (SHA-256, first 12) |
|---|---|---|---|---|
${manifest.components.map(line).join('\n') || '| - | - | - | - | - |'}

## A person looks at these

${[
    ...manifest.destructive.map((x) => `- [ ] **Deletion** of ${x.type} ${x.full_name}: confirm it against the approved plan, before and after the deploy.`),
    ...manifest.flows.map((x) => `- [ ] **Flow ${x.name}** (${x.status_in_source || 'status not read'} in the source): after the deploy, ${x.after_deploy}. Orgtomo reads the active version afterwards and waits if it is another one.`),
    ...(manifest.access.review ? [`- [ ] **Access**: ${manifest.access.review} New here: ${manifest.access.new_without_access.join(', ')}.`] : []),
    ...manifest.access.in_pack.map((x) => `- [ ] **Access** travels in this pack: ${x}. Check that it grants what the plan says and nothing more.`),
    ...manifest.prerequisites.map((x) => `- [ ] **Must already be in ${target.org}**: ${x.ref} (${x.why})`),
    ...manifest.tested?.set_aside?.map((x) => `- [ ] **Not tested**: ${x.row || x.test} (${x.kind || 'test'}): ${x.reason}`) || [],
  ].join('\n') || '_Nothing beyond the checklists._'}

## Tests

${suite.length ? `Suite \`${manifest.tests.suite_id}\`: ${suite.join(', ')}` : '_No Apex tests are named by this ticket._'}

## Rollback

${manifest.rollback || 'See the plan.'}
`);
  markPackReady(root, cfg, key, { digest: manifest.content_digest });
  return { org: target.org, tool: target.tool, dir: rel(root, out), components: build.components.length, content_digest: manifest.content_digest, source_commit: manifest.source.commit, ...(manualProduction ? { production: 'not connected: PRODUCTION-CHECKLIST.md is for the human; Orgtomo will not contact this org' } : {}), next: `Stop. Tell the human the pack is ready and that they confirm with /orgtomo:deployed ${target.org} ${key}` };
}
