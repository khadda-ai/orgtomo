#!/usr/bin/env node
// A stand-in for the Salesforce CLI used by the offline tests. It keeps each
// "org" as a folder of source-format metadata and answers the few commands the
// engine uses with the same JSON shape as the real CLI. It also enforces the
// rules of the real CLI that the engine has to respect, with the same error
// names, so that a test fails here before a ticket fails on a real org.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('@salesforce/cli/0.0.0 fake'); process.exit(0); }
const state = JSON.parse(fs.readFileSync(process.env.FAKE_SF_STATE, 'utf8'));
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const flags = (n) => args.flatMap((a, i) => (a === n ? [args[i + 1]] : []));
const alias = flag('--target-org');
const orgDir = state.orgs[alias];
// Answer and stop. The answer can be large (thousands of rows), and process.exit() right after a write to a pipe can cut it
// short, so the script stops by unwinding and lets Node end by itself once the output is flushed.
class Done extends Error {}
process.on('uncaughtException', (e) => { if (!(e instanceof Done)) { console.error(e); process.exitCode = 1; } });
const journal = (outcome) => fs.appendFileSync(`${process.env.FAKE_SF_STATE}.journal`, `${JSON.stringify({ adapter: 'sf', scope: { org: alias || null, home: (process.env.HOME || '').split(/[\\/]/).slice(-3).join('/'), secrets: Object.keys(process.env).filter((k) => /TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY/i.test(k)).sort(), tooling: args.includes('--use-tooling-api'), check_only: args.includes('--dry-run'), async: args.includes('--async') }, op: args.slice(0, Math.max(0, args.findIndex((a) => a.startsWith('-')) >>> 0)).join(' '), outcome })}\n`);
const out = (result, status = 0, message, name) => { journal(status ? `error:${name || 'failed'}` : 'ok'); process.stdout.write(`${JSON.stringify({ status, result, message, ...(name ? { name } : {}) })}\n`); process.exitCode = status ? 1 : 0; throw new Done(); };
/** Nearest folder at or above `dir` that holds sfdx-project.json, like the real CLI resolves its project. */
const projectOf = (dir) => { for (let d = path.resolve(dir); ; d = path.dirname(d)) { if (fs.existsSync(path.join(d, 'sfdx-project.json'))) return d; if (path.dirname(d) === d) return null; } };
const walk = (d, rel = '') => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`])) : []);
const log = (line) => fs.appendFileSync(process.env.FAKE_SF_STATE + '.log', `${args.join(' ')}${line ? ` # ${line}` : ''}\n`);
log('');
const topic = args.filter((a) => !a.startsWith('-')).slice(0, 3).join(' ');
if (!orgDir) out(null, 1, `No authorization found for ${alias}`, 'NamedOrgNotFoundError');
{
  // A fault is used up call by call; the counters live next to the state so they survive across processes.
  const file = `${process.env.FAKE_SF_STATE}.faults.json`;
  const used = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const i = (state.faults || []).findIndex((x, n) => topic.startsWith(x.op) && (!x.org || x.org === alias) && ((used[n] ||= { seen: 0, fired: 0 }), true) && (used[n].seen += 1) > (x.skip || 0) && used[n].fired < (x.times ?? 1));
  if (i >= 0) used[i].fired += 1;
  fs.writeFileSync(file, JSON.stringify(used));
  if (i >= 0) out(null, 1, state.faults[i].message || 'simulated failure', state.faults[i].name || 'SimulatedFault');
}

if (topic.startsWith('data query')) {
  const q = flag('--query');
  if (state.unreachable?.includes(alias)) out(null, 1, 'Unable to refresh session due to: Error authenticating with the refresh token due to: inactive organization');
  // A test user who may not see a field gets the same answer a real org gives for a field without access.
  const hidden = (state.personas?.[alias]?.hidden || []).find((f) => new RegExp(`\\b${f}\\b`).test(q));
  if (hidden) out(null, 1, `No such column '${hidden}' on entity '${/FROM\s+(\w+)/i.exec(q)?.[1] || 'sObject'}'. If you are attempting to use a custom field, be sure to append the '__c' after the custom field name.`, 'INVALID_FIELD');
  if (/FROM Organization/i.test(q)) out({ totalSize: 1, records: [{ attributes: { type: 'Organization' }, Id: state.org_ids?.[alias] || '00D000000000001AAA', IsSandbox: !state.production.includes(alias), OrganizationType: 'Enterprise Edition', InstanceName: 'FAKE1' }] });
  const hit = Object.entries(state.queries || {}).find(([k]) => q.includes(k));
  // The versions of a flow: state.flow_versions[alias][name] when a test sets them, else one version with the status the file in the org has.
  const flowName = /FROM Flow WHERE Definition\.DeveloperName = '([^']+)'/.exec(q)?.[1];
  if (flowName && !hit) {
    if (state.flow_unreadable?.includes(alias)) out(null, 1, "sObject type 'Flow' is not supported.", 'INVALID_TYPE');
    const file = path.join(orgDir, 'flows', `${flowName}.flow-meta.xml`);
    const set = state.flow_versions?.[alias]?.[flowName];
    const versions = set || (fs.existsSync(file) ? [{ VersionNumber: 1, Status: /<status>\s*([A-Za-z]+)\s*<\/status>/.exec(fs.readFileSync(file, 'utf8'))?.[1] || 'Active' }] : []);
    const rows = versions.map((v) => ({ attributes: { type: 'Flow' }, Definition: { DeveloperName: flowName }, ...v })).sort((a, b) => b.VersionNumber - a.VersionNumber);
    out({ totalSize: rows.length, records: rows });
  }
  const records = hit ? hit[1] : [{ attributes: { type: 'Case' }, Id: '500000000000001AAA', Subject: 'Printer issue', SuppliedEmail: 'real.person@client.org', Status: 'New' }];
  out({ totalSize: records.length, records });
}
if (topic.startsWith('project retrieve start')) {
  const refs = flags('--metadata');
  const project = projectOf(process.cwd());
  if (flag('--output-dir')) {
    const target = path.resolve(flag('--output-dir'));
    if (project) {
      // The two rules of "sf project retrieve start --output-dir" in the real CLI.
      const dirs = (JSON.parse(fs.readFileSync(path.join(project, 'sfdx-project.json'), 'utf8')).packageDirectories || []).map((d) => path.resolve(project, d.path));
      if (dirs.some((d) => target === d || target.startsWith(d + path.sep))) out(null, 1, `The retrieve target directory [${flag('--output-dir')}] overlaps one of your package directories. Specify a different retrieve target directory and try again.`, 'RetrieveTargetDirOverlapsPackageError');
      if (path.relative(project, target).startsWith('..')) out(null, 1, `The output directory must be inside the current project. The path relative you provided ${flag('--output-dir')} is outside the project root.`, 'OutputDirOutsideProjectError');
    }
  }
  const dest = flag('--output-dir') ? path.resolve(flag('--output-dir')) : path.join(process.cwd(), 'force-app', 'main', 'default');
  const match = (file) => refs.some((r) => {
    const [type, name] = r.split(':');
    const folder = { ApexClass: 'classes/', ApexTrigger: 'triggers/', Flow: 'flows/', LightningComponentBundle: 'lwc/', PermissionSet: 'permissionsets/', CustomObject: 'objects/', CustomField: 'objects/', ValidationRule: 'objects/', CustomLabels: 'labels/' }[type];
    if (!folder || !file.startsWith(folder)) return false;
    if (!name) return type !== 'CustomField' && type !== 'ValidationRule';
    if (type === 'CustomField') { const [o, f] = name.split('.'); return file === `objects/${o}/fields/${f}.field-meta.xml`; }
    if (type === 'ValidationRule') { const [o, f] = name.split('.'); return file === `objects/${o}/validationRules/${f}.validationRule-meta.xml`; }
    if (type === 'CustomObject') return file.startsWith(`objects/${name}/`);
    return file.startsWith(`${folder}${name}.`) || file.startsWith(`${folder}${name}/`);
  });
  const files = walk(orgDir).filter(match);
  for (const f of files) { fs.mkdirSync(path.dirname(path.join(dest, f)), { recursive: true }); fs.copyFileSync(path.join(orgDir, f), path.join(dest, f)); }
  out({ files: files.map((f) => ({ filePath: f, state: 'Created' })) });
}
// ---- deploy jobs: "project deploy start --async" gives a job id; "project deploy report" walks through the planned statuses
const jobsFile = `${process.env.FAKE_SF_STATE}.jobs.json`;
const readJobs = () => (fs.existsSync(jobsFile) ? JSON.parse(fs.readFileSync(jobsFile, 'utf8')) : {});
const deployFiles = () => flags('--source-dir').flatMap((src) => {
  const list = fs.statSync(src).isDirectory() ? walk(src).map((f) => path.join(src, f)) : [src, `${src}-meta.xml`].filter((f) => fs.existsSync(f));
  return list.map((f) => { const i = f.indexOf('/main/default/'); return [f, i >= 0 ? f.slice(i + '/main/default/'.length) : path.relative(src, f)]; });
});
if (topic.startsWith('project deploy report')) {
  const jobs = readJobs();
  const id = flag('--job-id');
  const j = jobs[id];
  if (!j) out(null, 1, `No deploy job ${id}`, 'InvalidJobId');
  if ((state.deploy_report_silent || 0) > (j.silent || 0)) { j.silent = (j.silent || 0) + 1; fs.writeFileSync(jobsFile, JSON.stringify(jobs)); out(null, 1, 'ETIMEDOUT: the org did not answer', 'RequestTimeout'); }
  const status = j.statuses[Math.min(j.polls, j.statuses.length - 1)];
  j.polls += 1;
  if ((status === 'Succeeded' || status === 'SucceededPartial') && !j.applied) {
    j.applied = true;
    const list = status === 'SucceededPartial' ? j.files.slice(0, 1) : j.files;
    for (const [from, inner] of list) { fs.mkdirSync(path.dirname(path.join(orgDir, inner)), { recursive: true }); fs.copyFileSync(from, path.join(orgDir, inner)); if (state.readback_differs && !inner.endsWith('-meta.xml')) fs.appendFileSync(path.join(orgDir, inner), '\n// changed in the org after the deploy\n'); }
  }
  fs.writeFileSync(jobsFile, JSON.stringify(jobs));
  const done = ['Succeeded', 'SucceededPartial', 'Failed', 'Canceled', 'FinalizingFailed', 'FinalizingDeployFailed'].includes(status);
  const failed = ['Failed', 'SucceededPartial'].includes(status) ? [{ fullName: 'CaseService', componentType: 'ApexClass', problem: 'Variable does not exist: foo' }] : [];
  out({ id, status, done, success: status === 'Succeeded', checkOnly: false, numberComponentErrors: failed.length, numberComponentsDeployed: status === 'Succeeded' ? j.files.length : 0, numberComponentsTotal: j.files.length, details: { componentFailures: failed, componentSuccesses: [] }, files: [] }, status === 'Failed' ? 1 : 0, status === 'Failed' ? 'Deploy failed.' : undefined);
}
if (topic.startsWith('project deploy start') && args.includes('--async')) {
  const jobs = readJobs();
  const id = `0Af${String(Object.keys(jobs).length + 1).padStart(12, '0')}AAA`;
  jobs[id] = { alias, files: deployFiles(), statuses: state.deploy_job_statuses || ['InProgress', 'Succeeded'], polls: 0 };
  fs.writeFileSync(jobsFile, JSON.stringify(jobs));
  out({ id, status: 'Queued', done: false, files: [] });
}
if (topic.startsWith('project deploy start')) {
  if (state.deploy_fails) out({ status: 'Failed', details: { componentFailures: [{ fullName: 'CaseService', componentType: 'ApexClass', problem: 'Variable does not exist: foo' }] } }, 1, 'Deploy failed.');
  const copied = [];
  for (const src of flags('--source-dir')) {
    const list = fs.statSync(src).isDirectory() ? walk(src).map((f) => path.join(src, f)) : [src, `${src}-meta.xml`].filter((f) => fs.existsSync(f));
    for (const f of list) {
      const i = f.indexOf('/main/default/');
      const inner = i >= 0 ? f.slice(i + '/main/default/'.length) : path.relative(src, f);
      if (!args.includes('--dry-run')) { fs.mkdirSync(path.dirname(path.join(orgDir, inner)), { recursive: true }); fs.copyFileSync(f, path.join(orgDir, inner)); }
      copied.push(inner);
    }
  }
  out({ status: 'Succeeded', files: copied.map((f) => ({ filePath: f, state: 'Changed' })) });
}
// ---- browser journeys (0.4): a login link that works once, on the host the test gave this org.
// Same answer shape as the real CLI: { url, orgId, username } (plugin-org, lib/commands/org/open.js).
if (topic.startsWith('org open') && state.browser?.hosts?.[alias]) {
  if (!args.includes('--url-only')) out(null, 1, 'fake sf: only --url-only is supported');
  const file = `${process.env.FAKE_SF_STATE}.links.json`;
  const links = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const otp = `OTP${Object.keys(links).length + 1}X${alias.replace(/[^a-z0-9]/gi, '')}`;
  const username = state.usernames?.[alias] || `${alias}@example.test`;
  links[otp] = { alias, username, used: false };
  fs.writeFileSync(file, JSON.stringify(links));
  out({ url: `https://${state.browser.hosts[alias]}/secur/frontdoor.jsp?otp=${otp}&startURL=${encodeURIComponent(flag('--path') || '/lightning/page/home')}`, orgId: state.org_ids?.[alias] || '00D000000000001AAA', username });
}
// ---- end of the browser journeys block
if (topic.startsWith('org open')) {
  if (!args.includes('--url-only')) out(null, 1, 'fake sf: only --url-only is supported');
  out({ url: `https://${alias}.sandbox.my.salesforce.com/secur/frontdoor.jsp?otp=ONE-TIME&startURL=${encodeURIComponent(flag('--path') || '/')}`, orgId: '00D000000000001AAA', username: `${alias}@example.test` });
}
if (topic.startsWith('org display')) {
  if (state.unreachable?.includes(alias)) out(null, 1, 'Unable to refresh session due to: Error authenticating with the refresh token due to: inactive organization');
  out({ id: state.org_ids?.[alias] || '00D000000000001AAA', username: state.usernames?.[alias] || `${alias}@example.test`, accessToken: 'FAKE-ACCESS-TOKEN-MUST-NEVER-BE-STORED', instanceUrl: `https://${alias}.sandbox.my.salesforce.com`, clientId: 'PlatformCLI', connectedStatus: 'Connected', apiVersion: state.api_version || '67.0', alias });
}
if (topic.startsWith('org list sobject')) out(state.record_counts || [{ name: 'Account', count: 7 }, { name: 'Case', count: 42 }]);
if (topic.startsWith('config set')) {
  if (!projectOf(process.cwd())) out(null, 1, `${process.cwd()} does not contain a valid Salesforce DX project.`, 'InvalidProjectWorkspaceError');
  out({ successes: [{ name: 'target-org', value: args.at(-1) }], failures: [] });
}
if (topic.startsWith('apex run test')) {
  const classes = flags('--class-names');
  const failing = (c, m) => (state.failing_tests || []).includes(c) || (state.failing_tests || []).includes(`${c}.${m}`);
  const tests = state.test_timeout ? [] : classes.flatMap((c) => (state.test_methods?.[c] || ['appliesEscalationInBulk']).map((m) => ({ ApexClass: { Name: c }, MethodName: m, Outcome: failing(c, m) ? 'Fail' : 'Pass', Message: failing(c, m) ? 'Assertion Failed' : null })));
  out({ summary: { testRunCoverage: '91%' }, tests });
}
if (topic.startsWith('apex run')) {
  const code = fs.readFileSync(flag('--file'), 'utf8');
  const logs = /reserveSingleEmailCapacity/.test(code)
    ? (state.email_enabled ? '12:00:00.1 (1)|USER_DEBUG|[2]|ERROR|ORGTOMO_CANARY:ENABLED' : '12:00:00.1 (1)|USER_DEBUG|[3]|ERROR|ORGTOMO_CANARY:BLOCKED:System.NoAccessException')
    : '12:00:00.1 (1)|USER_DEBUG|[1]|DEBUG|ran ok';
  out({ success: true, compiled: true, logs });
}
out(null, 1, `fake sf: unsupported command: ${args.join(' ')}`);
