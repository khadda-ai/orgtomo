// What the org itself says about the local source tree, read through the
// Salesforce CLI. Everything here is a read of metadata, never of records.
// There are two parts, and they are switched separately:
//
// Normal discovery (on in the standard product; pipeline.yaml brain.flow_versions, or the older brain.witness):
//   flows         which version of each flow is active, and whether the latest
//                 version (the one a plain retrieve returns) is that active one
//   counts        how many unmanaged components of the main types the org holds
//   records       about how many records each object holds (the totals Setup shows; no record is read)
//
// The dependency witness (experimental, OFF unless pipeline.yaml brain.dependency_witness is true, or the caller
// asks for it by name):
//   dependencies  the org's own dependency rows (MetadataComponentDependency, a
//                 Beta API), mapped back to component names
// No dependency query is sent by "brain sync", by a snapshot refresh or by "brain witness" unless it is switched on.
//
// Facts measured on a real sandbox and built in here:
//   - one dependency query returns at most 2,000 rows and does not say so;
//   - a flow in that data is named by its label, and identified by a version Id;
//   - a custom field or object there has no "__c" and no object name; its Id has
//     to be looked up to get the API name.
import path from 'node:path';
import { org as getOrg } from '../config.js';
import { orgCall, recordCounts } from '../org.js';
import { readJson, writeJson, nowIso, fail } from '../util.js';
import { ownOrg } from '../paths.js';

const CAP = 2000;
const SOURCE_TYPES = ['ApexClass', 'ApexTrigger', 'Flow'];
const REF_TYPES = ['CustomField', 'CustomObject', 'ApexClass', 'ApexTrigger', 'Flow', 'CustomLabel'];
const OBJECT_SUFFIXES = ['__c', '__mdt', '__e', '__b', '__x'];
const id15 = (id) => String(id || '').slice(0, 15);
const withNs = (ns, name) => (ns ? `${ns}__${name}` : name);

export const witnessFile = (root, orgName) => path.join(root, '.orgtomo', 'graph', `${ownOrg(root, orgName)}.witness.json`);
export const readWitness = (root, orgName) => readJson(witnessFile(root, orgName), null);

/**
 * What the configuration switches on.
 *   discovery     ask the org which flow version is active, and for its counts. Default on.
 *                 brain.flow_versions decides; when it is not set, the older brain.witness (true or false) is read.
 *   dependencies  ask the org for its dependency rows (a Beta API). Default off; only brain.dependency_witness: true
 *                 switches it on. The older "brain.witness: true" never does.
 * @returns {{discovery: boolean, dependencies: boolean}}
 */
export function witnessSettings(cfg) {
  const b = cfg?.pipeline?.brain || {};
  const discovery = b.flow_versions !== undefined ? b.flow_versions !== false : b.witness !== false;
  return { discovery, dependencies: discovery && b.dependency_witness === true };
}

/**
 * Ask the org and store the answers next to the graph. Read-only.
 * The next graph build uses the file: links both witnesses agree on become "confirmed".
 * @param {{dependencies?: boolean}} opts  dependencies false: normal discovery only; no dependency query is sent.
 *   Calling this function without options is asking for the dependency witness by name, as in Orgtomo 0.3.
 */
export function collectWitness(root, cfg, orgName, { dependencies: wantDependencies = true } = {}) {
  const o = getOrg(cfg, orgName);
  const notes = [];
  let answers = 0;
  const ask = (soql, { tooling = false, what }) => {
    const args = ['data', 'query', '--target-org', o.alias, '--query', soql];
    if (tooling) args.push('--use-tooling-api');
    let r;
    try { r = orgCall(root, cfg, orgName, 'read', args); } catch (e) { r = { ok: false, message: e.message }; }
    if (!r.ok) { notes.push(`${what}: the org did not answer (${String(r.message).slice(0, 160)}).`); return null; }
    answers += 1;
    return { rows: r.result?.records || [], total: Number(r.result?.totalSize) || 0 };
  };

  // ---- flows: the active version, and whether the latest version is the active one
  const fv = ask('SELECT ApiName, ActiveVersionId, LatestVersionId, IsActive, NamespacePrefix FROM FlowDefinitionView', { what: 'Flow versions' });
  const versionToFlow = new Map();
  const flows = [];
  for (const r of fv?.rows || []) {
    if (!r.ApiName) continue;
    const name = r.ApiName;
    flows.push({ api_name: name, active: Boolean(r.ActiveVersionId), latest_is_active: Boolean(r.ActiveVersionId) && r.ActiveVersionId === r.LatestVersionId, managed: Boolean(r.NamespacePrefix) });
    for (const v of [r.ActiveVersionId, r.LatestVersionId]) if (v) versionToFlow.set(id15(v), name);
  }

  // ---- dependency rows, per kind of source component
  const fields = 'MetadataComponentId, MetadataComponentName, MetadataComponentType, RefMetadataComponentId, RefMetadataComponentName, RefMetadataComponentType';
  const rows = [];
  const complete = [];
  const capped = [];
  let dependenciesAnswered = false;
  for (const type of wantDependencies ? SOURCE_TYPES : []) {
    const all = ask(`SELECT ${fields} FROM MetadataComponentDependency WHERE MetadataComponentType = '${type}'`, { tooling: true, what: `Dependencies of ${type}` });
    if (!all) continue;
    dependenciesAnswered = true;
    if (all.rows.length < CAP) { rows.push(...all.rows); complete.push(type); continue; }
    // the org cut the answer at 2,000 rows: ask again per kind of target
    let cut = false;
    for (const ref of REF_TYPES) {
      const part = ask(`SELECT ${fields} FROM MetadataComponentDependency WHERE MetadataComponentType = '${type}' AND RefMetadataComponentType = '${ref}'`, { tooling: true, what: `Dependencies of ${type} on ${ref}` });
      if (!part) continue;
      rows.push(...part.rows);
      if (part.rows.length >= CAP) { cut = true; capped.push(`${type} -> ${ref}`); }
    }
    notes.push(`Dependencies of ${type}: the org returns at most ${CAP} rows per query, so they were read per kind of target${cut ? ' and some lists are still cut' : ''}. Standard objects cannot be asked for separately and are missing for this type.`);
  }

  // Nothing answered at all: there is no second witness. Say so instead of storing an empty one.
  if (!answers) fail(`"${orgName}" did not answer any question, so there is no second witness. ${notes[0] || ''}`.trim(), 'ORG_UNREACHABLE');

  // ---- names: fields and objects are identified by Id in that data
  const objects = new Map();
  // only the dependency rows need these names: without them the two questions are not asked
  const co = wantDependencies ? ask('SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject', { tooling: true, what: 'Custom object names' }) : null;
  for (const r of co?.rows || []) if (r.Id && r.DeveloperName) objects.set(id15(r.Id), withNs(r.NamespacePrefix, r.DeveloperName));
  const fieldIds = [...new Set(rows.filter((r) => r.RefMetadataComponentType === 'CustomField' && r.RefMetadataComponentId).map((r) => r.RefMetadataComponentId))];
  const fieldsById = new Map();
  for (let i = 0; i < fieldIds.length; i += 150) {
    const part = ask(`SELECT Id, DeveloperName, TableEnumOrId, NamespacePrefix FROM CustomField WHERE Id IN (${fieldIds.slice(i, i + 150).map((x) => `'${String(x).replace(/[^A-Za-z0-9]/g, '')}'`).join(',')})`, { tooling: true, what: 'Custom field names' });
    for (const r of part?.rows || []) if (r.Id && r.DeveloperName) fieldsById.set(id15(r.Id), r);
  }

  const skipped = {};
  const dependencies = [];
  const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
  for (const r of rows) {
    if (!r.MetadataComponentType || !r.RefMetadataComponentType) { skip('not a dependency row'); continue; }
    const src = r.MetadataComponentType === 'Flow' ? (versionToFlow.has(id15(r.MetadataComponentId)) ? `Flow:${versionToFlow.get(id15(r.MetadataComponentId))}` : null) : `${r.MetadataComponentType}:${r.MetadataComponentName}`;
    if (!src) { skip('flow version that is neither active nor latest'); continue; }
    let dst = null;
    let alt;
    const t = r.RefMetadataComponentType;
    if (t === 'CustomField') {
      const f = fieldsById.get(id15(r.RefMetadataComponentId));
      if (f) {
        const table = String(f.TableEnumOrId || '');
        const isId = /^[A-Za-z0-9]{15,18}$/.test(table) && table.startsWith('01');
        const base = isId ? objects.get(id15(table)) : table;
        if (base) { const fname = `${withNs(f.NamespacePrefix, f.DeveloperName)}__c`; dst = `CustomField:${isId ? `${base}__c` : base}.${fname}`; if (isId) alt = OBJECT_SUFFIXES.map((s) => `CustomField:${base}${s}.${fname}`); }
      }
    } else if (t === 'CustomObject') {
      const base = objects.get(id15(r.RefMetadataComponentId)) || r.RefMetadataComponentName;
      if (base) { dst = `CustomObject:${base}__c`; alt = OBJECT_SUFFIXES.map((s) => `CustomObject:${base}${s}`); }
      // that data gives the name without its ending; "__c" is the common one and is only an assumption until the graph finds the object
    } else if (t === 'StandardEntity') dst = `CustomObject:${r.RefMetadataComponentName}`;
    else if (t === 'ApexClass' || t === 'ApexTrigger' || t === 'CustomLabel') dst = `${t}:${r.RefMetadataComponentName}`;
    else if (t === 'Flow') dst = versionToFlow.has(id15(r.RefMetadataComponentId)) ? `Flow:${versionToFlow.get(id15(r.RefMetadataComponentId))}` : null;
    if (!dst) { skip(`target of type ${t} not mapped`); continue; }
    dependencies.push(alt ? { src, dst, alt } : { src, dst });
  }

  // ---- how many unmanaged components the org holds, to compare with what was retrieved
  const counts = {};
  const countOf = (type, soql, tooling = true) => { const r = ask(soql, { tooling, what: `Count of ${type}` }); if (r) counts[type] = r.total; };
  countOf('ApexClass', 'SELECT COUNT() FROM ApexClass WHERE NamespacePrefix = null');
  countOf('ApexTrigger', 'SELECT COUNT() FROM ApexTrigger WHERE NamespacePrefix = null');
  countOf('ValidationRule', 'SELECT COUNT() FROM ValidationRule WHERE NamespacePrefix = null');
  countOf('Layout', 'SELECT COUNT() FROM Layout WHERE NamespacePrefix = null');
  countOf('FlexiPage', 'SELECT COUNT() FROM FlexiPage WHERE NamespacePrefix = null');
  if (fv) counts.Flow = flows.filter((f) => !f.managed).length;

  // ---- about how many records each object holds: says whether an object is in real use
  let records = null;
  try { records = recordCounts(root, cfg, orgName); } catch (e) { notes.push(`Record totals: the org did not answer (${String(e.message).slice(0, 160)}).`); }

  const asked = { flows: fv !== null, dependencies: dependenciesAnswered, counts: Object.keys(counts).length > 0, records: records !== null };
  if (!wantDependencies) notes.push('The dependency witness is switched off (experimental). Switch it on with brain.dependency_witness: true in pipeline.yaml.');
  const out = { org: orgName, collected_at: nowIso(), asked, dependency_witness: wantDependencies ? 'asked' : 'off', flows, dependencies, dependency_types: complete, capped, counts, records, skipped, notes };
  writeJson(witnessFile(root, orgName), out);
  return {
    org: orgName, answered: asked, dependency_witness: wantDependencies ? 'asked' : 'off', flows: flows.length, flows_active: flows.filter((f) => f.active).length, flows_where_latest_is_not_active: flows.filter((f) => f.active && !f.latest_is_active).length,
    dependencies: dependencies.length, complete_for: complete, cut_at_2000: capped, counts, objects_with_record_totals: records ? Object.keys(records).length : 0, skipped, notes,
    next: wantDependencies ? `orgtomo brain build ${orgName}   (the build now marks links both witnesses agree on as "confirmed")` : `orgtomo brain build ${orgName}   (the build now knows which flow version is active)`,
  };
}

/** Normal discovery only: flow versions, counts and record totals. Never a dependency query. */
export const collectDiscovery = (root, cfg, orgName) => collectWitness(root, cfg, orgName, { dependencies: false });
