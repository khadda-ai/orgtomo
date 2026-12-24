#!/usr/bin/env node
// The stand-in command-line tool of the Orgtomo demo. It answers the few
// Salesforce CLI commands the engine uses, from folders of invented metadata
// inside one demo project. It never opens a network connection, never reads a
// login and never starts another program.
//
// It works ONLY for a demo project:
//   - SF_ORGTOMO_DEMO_ROOT must name a folder whose .orgtomo/layout.json carries
//     the demo marker. Without it every command is refused.
//   - every org id it answers with is not a Salesforce id: it has hyphens and is
//     longer than 18 characters. The Salesforce CLI's own library says an id is
//     15 or 18 letters and digits (@salesforce/core, lib/util/sfdc.js,
//     validateSalesforceId). So an answer of this tool can never be taken for
//     the answer of a real org, and a real org can never answer with these ids.
//
// The JSON shapes follow the real CLI where the engine reads them: a query
// result has totalSize and records, "org list metadata" returns file
// properties, "project deploy report" returns a status the Metadata API knows.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEMO_MARKER = 'ORGTOMO-DEMO';
export const DEMO_ROOT_ENV = 'SF_ORGTOMO_DEMO_ROOT';

class Done extends Error {}
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const flags = (n) => args.flatMap((a, i) => (a === n ? [args[i + 1]] : []));
const has = (n) => args.includes(n);
const topic = args.filter((a) => !a.startsWith('-')).slice(0, 3).join(' ');
const answer = (result, status = 0, message, name) => { process.stdout.write(`${JSON.stringify({ status, result, message, ...(name ? { name } : {}) })}\n`); process.exitCode = status ? 1 : 0; throw new Done(); };
const refuse = (message, name = 'OrgtomoDemoOnly') => answer(null, 1, message, name);
const walk = (dir, rel = '') => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`])) : []);
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

/** Where each kind of component lives in a source-format folder. */
const FILE_TYPES = [
  ['classes/', 'ApexClass', /\.cls(-meta\.xml)?$/], ['triggers/', 'ApexTrigger', /\.trigger(-meta\.xml)?$/], ['flows/', 'Flow', /\.flow-meta\.xml$/],
  ['permissionsets/', 'PermissionSet', /\.permissionset-meta\.xml$/],
];
const OBJECT_PARTS = [['fields', 'CustomField', '.field-meta.xml'], ['validationRules', 'ValidationRule', '.validationRule-meta.xml']];
const TYPES = [...FILE_TYPES.map((t) => t[1]), 'CustomObject'];
/** The component a file of a simulated org belongs to. */
function componentOf(file) {
  const p = file.split('/');
  if (p[0] === 'objects' && p[1]) {
    if (p.length === 3 && p[2].endsWith('.object-meta.xml')) return { type: 'CustomObject', name: p[1], object: p[1] };
    for (const [folder, type, suffix] of OBJECT_PARTS) if (p[2] === folder && p[3]?.endsWith(suffix)) return { type, name: `${p[1]}.${p[3].slice(0, -suffix.length)}`, object: p[1] };
    return null;
  }
  for (const [folder, type, re] of FILE_TYPES) if (file.startsWith(folder) && re.test(file)) return { type, name: file.slice(folder.length).replace(re, '') };
  return null;
}
const refOf = (c) => `${c.type}:${c.name}`;
const digest = (text) => { let h = 2166136261; for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };

function main() {
  if (args[0] === '--version') { console.log('orgtomo-demo-sf/1 (simulation, not the Salesforce CLI)'); return; }
  const root = process.env[DEMO_ROOT_ENV];
  if (!root) refuse(`This is the stand-in tool of the Orgtomo demo. It answers only inside a demo project (${DEMO_ROOT_ENV} is not set).`);
  const layout = readJson(path.join(root, '.orgtomo', 'layout.json'), null);
  if (layout?.demo?.marker !== DEMO_MARKER) refuse('This is the stand-in tool of the Orgtomo demo. The folder it was pointed at is not a demo project, so nothing is answered.');
  const stateFile = path.join(root, '.orgtomo', 'demo', 'sim.json');
  const state = readJson(stateFile, null);
  if (!state || state.marker !== DEMO_MARKER) refuse('The demo project has no simulation state. Create the demo again: orgtomo demo <folder>');
  const save = () => { const tmp = `${stateFile}.tmp-${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(state, null, 2)); fs.renameSync(tmp, stateFile); };
  // No login and no browser, whatever is named: this comes before anything else is looked at.
  if (topic.startsWith('org login') || topic.startsWith('org open')) refuse('The demo has no login and no browser. Nothing is opened.');
  const alias = flag('--target-org');
  const org = state.orgs[alias];
  if (!org) answer(null, 1, `No authorization found for ${alias}. The demo knows only: ${Object.keys(state.orgs).join(', ')}.`, 'NamedOrgNotFoundError');
  const orgDir = path.join(root, '.orgtomo', 'demo', 'orgs', org.name);
  // A simulated login that ran out: the same message class the real CLI gives, so the engine reacts as it would.
  const expired = (state.expired_logins || []).includes(alias);
  const known = () => { const by = new Map(); for (const f of walk(orgDir)) { const c = componentOf(f); if (!c) continue; const k = refOf(c); by.set(k, { ...c, files: [...(by.get(k)?.files || []), f] }); } return by; };

  if (topic.startsWith('org display')) {
    if (expired) answer(null, 1, 'Unable to refresh session due to: Error authenticating with the refresh token due to: expired access/refresh token (simulated by the demo)');
    // No token of any kind is part of this answer: the simulation has none.
    answer({ id: org.id, username: org.username, instanceUrl: `https://${org.host}`, connectedStatus: 'Connected (simulated)', apiVersion: state.api_version, alias });
  }

  if (topic.startsWith('data query')) {
    const q = flag('--query') || '';
    if (expired) answer(null, 1, 'Unable to refresh session due to: Error authenticating with the refresh token due to: expired access/refresh token (simulated by the demo)');
    if (/FROM Organization/i.test(q)) answer({ totalSize: 1, done: true, records: [{ attributes: { type: 'Organization' }, Id: org.id, IsSandbox: true, OrganizationType: 'Orgtomo demo (simulated)', InstanceName: 'DEMO' }] });
    const model = state.flows?.[alias] || {};
    const latest = (f) => [...f.versions].sort((a, b) => b.number - a.number)[0];
    const activeOf = (f) => f.versions.find((v) => v.number === f.active) || null;
    if (/FROM FlowDefinitionView/i.test(q)) {
      const records = Object.entries(model).map(([name, f]) => ({ attributes: { type: 'FlowDefinitionView' }, ApiName: name, ActiveVersionId: activeOf(f)?.id || null, LatestVersionId: latest(f)?.id || null, IsActive: Boolean(activeOf(f)), NamespacePrefix: null }));
      answer({ totalSize: records.length, done: true, records });
    }
    const all = Object.entries(model).flatMap(([name, f]) => f.versions.map((v) => ({ ...v, name })));
    if (has('--use-tooling-api') && /FROM Flow WHERE Id IN/i.test(q)) {
      const records = all.filter((v) => q.includes(`'${v.id}'`)).map((v) => ({ attributes: { type: 'Flow' }, Id: v.id, VersionNumber: v.number, Status: v.status, LastModifiedDate: v.modified }));
      answer({ totalSize: records.length, done: true, records });
    }
    // The body of a version as data: the demo does not hand it out. The engine then says "the body is not known", which is true.
    if (has('--use-tooling-api') && /Metadata FROM Flow WHERE Id = /i.test(q)) answer({ totalSize: 0, done: true, records: [] });
    const flowName = /FROM Flow WHERE Definition\.DeveloperName = '([^']+)'/.exec(q)?.[1];
    if (flowName) {
      const rows = (model[flowName]?.versions || []).map((v) => ({ attributes: { type: 'Flow' }, Definition: { DeveloperName: flowName }, VersionNumber: v.number, Status: v.status })).sort((a, b) => b.VersionNumber - a.VersionNumber);
      answer({ totalSize: rows.length, done: true, records: rows });
    }
    if (/COUNT\(\)/i.test(q)) answer({ totalSize: 0, done: true, records: [] });
    // The cases of the simulated org. What a save left in a case is worked out from the automation that is in this
    // simulated org now: the class decides the follow-up reason, and the flow copies it into the owner note while a
    // version of it is active. So a deploy of a fix really changes what the next read returns.
    const fileOf = (rel) => { const f = path.join(orgDir, rel); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; };
    const saved = (id, rec) => {
      const onlyHigh = /Priority\s*==\s*'High'/.test(fileOf('classes/CaseFollowUpService.cls'));
      const reason = !onlyHigh || rec.Priority === 'High' ? 'Auto' : null;
      const flowRuns = Boolean(activeOf(model.Case_AfterSave_Notify_Owner || { versions: [] }));
      return { Id: id, ...rec, Follow_Up_Reason__c: reason, Owner_Note__c: flowRuns ? reason : null };
    };
    const cols = (/^\s*SELECT\s+(.+?)\s+FROM\s/i.exec(q)?.[1] || 'Id').split(',').map((c) => c.trim()).filter(Boolean);
    const shape = (row) => ({ attributes: { type: 'Case' }, ...Object.fromEntries(cols.map((c) => [c, row[c] ?? null])) });
    const cases = Object.entries(state.records || {}).map(([id, rec]) => saved(id, rec));
    const one = cases.find((c) => q.includes(`'${c.Id}'`));
    const rows = (one ? [one] : cases.slice(0, 5)).map(shape);
    answer({ totalSize: rows.length, done: true, records: rows });
  }

  if (topic.startsWith('org list metadata-types')) {
    answer({ metadataObjects: TYPES.map((xmlName) => ({ xmlName, directoryName: xmlName, inFolder: false, metaFile: false, childXmlNames: xmlName === 'CustomObject' ? OBJECT_PARTS.map((x) => x[1]) : [] })), organizationNamespace: '', partialSaveAllowed: true, testRequired: false });
  }
  if (topic.startsWith('org list metadata')) {
    const type = flag('--metadata-type');
    // What a simulated org does not hand out to the connected user (state.denied_types), with the error class of a real org.
    if ((state.denied_types?.[alias] || []).includes(type)) answer(null, 1, `INSUFFICIENT_ACCESS: insufficient access rights to list ${type} (simulated by the demo)`, 'INSUFFICIENT_ACCESS');
    const rows = [...known().values()].filter((c) => c.type === type).map((c) => {
      const body = c.files.map((f) => fs.readFileSync(path.join(orgDir, f), 'utf8')).join('\n');
      return { createdById: '005DEMO00000001AAA', createdByName: 'Demo Admin', createdDate: '2026-01-01T00:00:00.000Z', fileName: c.files[0], fullName: c.name, id: `0DM${String(digest(refOf(c))).padStart(12, '0')}AAA`,
        lastModifiedById: '005DEMO00000001AAA', lastModifiedByName: 'Demo Admin', lastModifiedDate: new Date(Date.UTC(2026, 0, 2) + (digest(body) % 8640000) * 1000).toISOString(), manageableState: 'unmanaged', namespacePrefix: '', type };
    });
    if (!rows.length) { process.stdout.write(`${JSON.stringify({ status: 0, warnings: [`No metadata found for type: ${type} in the simulated org ${alias}.`] })}\n`); throw new Done(); }
    answer(rows);
  }

  if (topic.startsWith('project retrieve start')) {
    const members = flags('--metadata');
    const wanted = (c) => members.some((m) => {
      const i = m.indexOf(':');
      const [type, name] = i < 0 ? [m, null] : [m.slice(0, i), m.slice(i + 1)];
      // a field or a rule comes with its object
      if (type === 'CustomObject') return Boolean(c.object) && (!name || c.object === name);
      if (type !== c.type) return false;
      return !name || name === c.name;
    });
    const dest = flag('--output-dir') ? path.resolve(flag('--output-dir')) : path.join(process.cwd(), 'force-app', 'main', 'default');
    const sent = [];
    for (const c of known().values()) {
      if (!wanted(c)) continue;
      for (const f of c.files) { const to = path.join(dest, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(orgDir, f), to); sent.push({ fullName: c.name, type: c.type, state: 'Created', filePath: f }); }
    }
    answer({ files: sent, status: 'Succeeded', success: true, done: true });
  }

  // ---- deploys: a dry run, then a job that ends in "Succeeded" and puts the files into the simulated org
  const deployFiles = () => flags('--source-dir').flatMap((src) => {
    const list = fs.statSync(src).isDirectory() ? walk(src).map((f) => path.join(src, f)) : [src, `${src}-meta.xml`].filter((f) => fs.existsSync(f));
    return list.map((f) => { const i = f.indexOf('/main/default/'); return [f, i >= 0 ? f.slice(i + '/main/default/'.length) : path.basename(f)]; });
  });
  if (topic.startsWith('project deploy report')) {
    const id = flag('--job-id');
    const job = (state.jobs ||= {})[id];
    if (!job) answer(null, 1, `No deploy job ${id} in the demo.`, 'InvalidJobId');
    if (!job.applied) {
      job.applied = true;
      for (const [from, inner] of job.files) {
        fs.mkdirSync(path.dirname(path.join(orgDir, inner)), { recursive: true });
        fs.copyFileSync(from, path.join(orgDir, inner));
        // a flow that is deployed becomes a new version; in the build org it is activated when its file says Active
        const flowName = /^flows\/(.+)\.flow-meta\.xml$/.exec(inner)?.[1];
        if (flowName) {
          const f = ((state.flows ||= {})[alias] ||= {})[flowName] ||= { versions: [], active: null };
          const n = Math.max(0, ...f.versions.map((v) => v.number)) + 1;
          const active = /<status>\s*Active\s*<\/status>/.test(fs.readFileSync(from, 'utf8'));
          if (active) for (const v of f.versions) if (v.status === 'Active') v.status = 'Obsolete';
          f.versions.push({ id: `301DMD${String(n).padStart(9, '0')}AAA`, number: n, status: active ? 'Active' : 'Draft', modified: new Date().toISOString().replace('Z', '+0000') });
          if (active) f.active = n;
        }
      }
      save();
    }
    answer({ id, status: 'Succeeded', done: true, success: true, checkOnly: false, numberComponentErrors: 0, numberComponentsDeployed: job.files.length, numberComponentsTotal: job.files.length, details: { componentFailures: [], componentSuccesses: [] }, files: [] });
  }
  if (topic.startsWith('project deploy start')) {
    if (org.role !== 'build') answer(null, 1, `The demo accepts deploys from the engine only in its build org. "${alias}" is deployed to by a person.`, 'OrgtomoDemoNotBuildOrg');
    const files = deployFiles();
    if (has('--async')) {
      const id = `0AfDEMO${String(Object.keys(state.jobs ||= {}).length + 1).padStart(8, '0')}AAA`;
      state.jobs[id] = { alias, files, applied: false };
      save();
      answer({ id, status: 'Queued', done: false, files: [] });
    }
    if (!has('--dry-run')) for (const [from, inner] of files) { fs.mkdirSync(path.dirname(path.join(orgDir, inner)), { recursive: true }); fs.copyFileSync(from, path.join(orgDir, inner)); }
    answer({ status: 'Succeeded', files: files.map(([, inner]) => ({ filePath: inner, state: 'Changed' })) });
  }

  if (topic.startsWith('apex run test')) {
    const failing = state.failing_tests || [];
    const tests = flags('--class-names').flatMap((c) => (state.test_methods?.[c] || []).map((m) => { const bad = failing.includes(c) || failing.includes(`${c}.${m}`); return { ApexClass: { Name: c }, MethodName: m, Outcome: bad ? 'Fail' : 'Pass', Message: bad ? 'Assertion Failed (simulated by the demo)' : null }; }));
    answer({ summary: { testRunCoverage: 'not measured by the demo' }, tests });
  }
  if (topic.startsWith('apex run')) {
    // The only anonymous Apex the engine sends by itself is the e-mail probe. A simulated org cannot send e-mail.
    answer({ success: true, compiled: true, logs: '12:00:00.1 (1)|USER_DEBUG|[3]|ERROR|ORGTOMO_CANARY:BLOCKED:System.NoAccessException' });
  }
  refuse(`The demo simulation does not answer "${topic}".`, 'OrgtomoDemoUnsupported');
}

// Run only as a program. Imported (for the two names above), it does nothing.
const here = fileURLToPath(import.meta.url);
const asProgram = (() => { try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(here); } catch { return false; } })();
if (asProgram) {
  try { main(); } catch (e) { if (!(e instanceof Done)) { process.stderr.write(`${e.stack || e}\n`); process.exitCode = 1; } }
}
