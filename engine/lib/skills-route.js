// Routing: how a Salesforce operation an agent wants reaches an org.
//
// The Salesforce plugin says which of its skills owns a kind of work (a query,
// test data, anonymous Apex, a retrieve, a Flow). Orgtomo adds where that work
// is allowed to run: through the engine's org layer (org.js), which asks the
// org who it is, masks what comes back and writes a receipt. This module joins
// the two. For one request it answers:
//
//   run           go through this engine function (never a raw sf call)
//   unavailable   there is no supported way to do this here; the reason says why
//   refused       there is a way, and this request may not use it
//
// Three rules hold for every answer:
//   - The role comes from the engine (the hook stamps it, or the engine decides
//     whose turn it is). A caller's own word about who it is is not used here.
//   - A request that cannot go the supported way is never done another way: no
//     equivalent raw command, no other org, no other tool.
//   - Nothing here changes a setting, installs a plugin or switches telemetry on.
//
// Host hooks do not see what the engine starts under them: when an agent runs
// "orgtomo org query", the host sees that one command, not the sf call inside
// it. So the plugin's own skills-first hook never judges an engine call, and
// ownership is checked here instead.
import path from 'node:path';
import { layout } from './paths.js';
import { org as getOrg, isProduction, canWriteData, canWriteMetadata, buildOrg } from './config.js';
import * as O from './org.js';
import { checkBash } from './guards/policy.js';
import { sfDefaultOrg } from './guards/mcp.js';
import { inventory, skillOwners, loadReviewed, PLUGINS, FLOW_TOOL, HEADLESS_SERVER, isHeadlessTool } from './skills.js';
import { effectiveSettings } from './skills-settings.js';
import { getPath, fail, OrgtomoError } from './util.js';

const DEV = PLUGINS[0];
const QUALITY = PLUGINS[1];
export { FLOW_TOOL, HEADLESS_SERVER, isHeadlessTool };

/**
 * What can be asked for.
 *   skill    the plugin skill that owns it (the role must be mapped to it)
 *   broker   the function of org.js it runs through, with the verb the org check uses
 *   raw      the raw CLI call it replaces; shown so that the answer can say it is closed
 */
export const OPERATIONS = {
  'data.query': { plugin: DEV, skill: 'platform-soql-query', kind: 'read', broker: 'query', verb: 'read', command: 'orgtomo org query <org> "<SELECT ... LIMIT n>" --ticket <KEY>', raw: (a) => `sf data query --target-org ${a} --query "SELECT Id FROM Account LIMIT 1"` },
  'data.setup': { plugin: DEV, skill: 'platform-data-manage', kind: 'write', broker: 'apexRun', verb: 'apex-run', command: 'orgtomo org apex-run <org> --file <file> --ticket <KEY>', raw: (a) => `sf data import tree --target-org ${a} --plan data/plan.json` },
  'apex.anonymous': { plugin: DEV, skill: 'platform-apex-anonymous-run', kind: 'write', broker: 'apexRun', verb: 'apex-run', command: 'orgtomo org apex-run <org> --file <file> --ticket <KEY>', raw: (a) => `sf apex run --target-org ${a}` },
  'apex.test': { plugin: DEV, skill: 'platform-apex-test-run', kind: 'run', broker: 'apexTest', verb: 'test-run', command: 'orgtomo org test <org> --class <Class> --ticket <KEY>', raw: (a) => `sf apex run test --target-org ${a} --test-level RunAllTestsInOrg` },
  'metadata.retrieve': { plugin: DEV, skill: 'platform-metadata-retrieve', kind: 'read', broker: 'retrieve', verb: 'retrieve', command: 'orgtomo org retrieve <org> "<Type:Name>" --ticket <KEY>', raw: (a) => `sf project retrieve start --target-org ${a} --metadata "ApexClass:*"` },
  'metadata.deploy': { plugin: null, skill: null, kind: 'write', broker: 'deploy', verb: 'metadata-write', command: 'orgtomo org deploy <KEY> <paths...>', raw: (a) => `sf project deploy start --target-org ${a} --source-dir force-app`, note: 'Orgtomo deploys with its own command (backup first, build org only, build stage only). The plugin\'s deploy workflow is not used.' },
  'flow.generate': { plugin: DEV, skill: 'automation-flow-generate', kind: 'remote', tool: FLOW_TOOL, capability: 'flow.generate', command: 'the Builder calls the plugin\'s hosted Flow generator; the engine\'s guard checks each call' },
  'flow.remote': { plugin: DEV, skill: 'automation-flow-generate', kind: 'remote', server: HEADLESS_SERVER, supported: false, command: null },
  'code.scan': { plugin: QUALITY, skill: 'dx-code-analyzer-run', kind: 'local', command: 'sf code-analyzer run ... (local files only), then: orgtomo evidence file <KEY> --path <report> --kind analyzer' },
};

/**
 * May this role use this skill of a Salesforce plugin?
 * Skills that are not from the two plugins are not judged here (null).
 * @param {object} cfg
 * @param {string} role an Orgtomo role name, as the engine knows it
 * @param {string} name "platform-soql-query" or "salesforce-development:platform-soql-query"
 * @returns {{decision: 'allow'|'deny', skill: string, plugin: string, reason?: string}|null}
 */
export function skillDispatch(cfg, role, name, reviewed = loadReviewed()) {
  const text = String(name || '');
  const colon = text.lastIndexOf(':');
  const ns = colon > 0 ? text.slice(0, colon) : null;
  const skill = colon > 0 ? text.slice(colon + 1) : text;
  const known = reviewed.skills[skill];
  if (ns ? !PLUGINS.includes(ns) : !known) return null;
  const plugin = ns || known.plugin;
  if (!known || known.plugin !== plugin) return { decision: 'deny', skill, plugin, reason: `"${skill}" is not a reviewed skill of ${plugin}. Orgtomo does not take over a skill it has not reviewed.` };
  const mine = cfg.capabilities?.sf_skills?.[role] || [];
  if (mine.includes(skill)) return { decision: 'allow', skill, plugin };
  const owners = Object.entries(cfg.capabilities?.sf_skills || {}).filter(([, list]) => list.includes(skill)).map(([r]) => r);
  return { decision: 'deny', skill, plugin, reason: owners.length ? `"${skill}" belongs to the ${owners.join(' and the ')}. You are "${role}". Hand the work to that role.` : `"${skill}" is not given to any role (capabilities.yaml: sf_skills). A human adds it there if the team needs it.` };
}

const refuse = (base, code, reason) => ({ ...base, outcome: 'refused', code, reasons: [reason] });
const unavailable = (base, code, reasons) => ({ ...base, outcome: 'unavailable', code, reasons: [].concat(reasons) });

/**
 * Decide how one request goes. Nothing is contacted and nothing is changed.
 * @param {string} root
 * @param {object} cfg
 * @param {{operation: string, org?: string, role: string, target?: string, write?: boolean}} req
 *   org: an org name from orgs.yaml. target: an alias the caller's own tool would use, when it names one.
 * @param {{inv?: object, settings?: object, home?: string, activeStages?: object[], env?: object}} [ctx]
 * @returns {object} outcome run | unavailable | refused, with the owner, the way and the reasons
 */
export function route(root, cfg, req, ctx = {}) {
  const op = OPERATIONS[req?.operation] || fail(`Unknown operation "${req?.operation}". Known: ${Object.keys(OPERATIONS).join(', ')}.`, 'UNKNOWN_OPERATION');
  const role = String(req.role || '');
  const inv = ctx.inv || inventory(root, cfg, { home: ctx.home, verifyText: false });
  const owner = op.skill ? skillOwners(root, cfg, inv).find((s) => s.skill === op.skill) || { skill: op.skill, plugin: op.plugin, roles: [], usable: false, why: 'No role is mapped to this skill.' } : null;
  const base = {
    operation: req.operation, kind: op.kind, role,
    owner: owner ? { plugin: owner.plugin, skill: owner.skill, version: owner.version, pin: owner.pin, roles: owner.roles, skill_usable: owner.usable, ...(owner.usable ? {} : { skill_note: owner.why }) } : { plugin: null, skill: null, note: op.note },
    raw_fallback: false,
  };
  if (!cfg.agents?.agents?.[role]) return refuse(base, 'UNKNOWN_ROLE', `"${role || '(no role)'}" is not a role of this team. The engine knows who is working from the host's hook or from whose turn it is; a caller does not pick a role.`);
  // ---- ownership: work that writes to an org, runs code there or calls a remote service needs the role that owns the skill.
  // A read is open to every role through the engine; the skill is advice there, and the answer says whose it is.
  const mine = !owner || owner.roles.includes(role);
  base.ownership = !owner ? 'engine' : mine ? 'owner' : ['write', 'remote'].includes(op.kind) ? 'refused' : 'advisory';
  if (base.ownership === 'refused') return refuse(base, 'WRONG_OWNER', owner.roles.length ? `${req.operation} belongs to ${owner.skill}, which is given to the ${owner.roles.join(' and the ')}. You are "${role}".` : `${owner.skill} is given to no role in this workspace (capabilities.yaml: sf_skills).`);
  if (!owner && req.operation === 'metadata.deploy' && role !== 'builder') return refuse(base, 'WRONG_OWNER', 'Only the Builder deploys to the build org.');

  // ---- the remote Flow route of the plugin: not supported, whatever is switched on elsewhere
  if (req.operation === 'flow.remote') {
    const s = ctx.settings || effectiveSettings(root, cfg, { home: ctx.home, inv });
    return unavailable({ ...base, server: HEADLESS_SERVER, settings: { headless_360: s.headless_360 } }, 'ROUTE_NOT_SUPPORTED', [
      'Orgtomo 0.4 does not support the plugin\'s Headless 360 route. It would send the request and org details to a remote service and could write to an org without passing the engine\'s org check, its receipts or its build-org rule.',
      `The Headless 360 tools are on the never list for every role, so a call to them is denied. In the plugin itself: ${s.headless_360.why}`,
      cfg.features?.sf_skills?.flow_generator === true ? 'Supported instead: the hosted Flow generator against the build org (operation flow.generate), or editing the Flow in source and deploying it with "orgtomo org deploy".' : 'Supported instead: editing the Flow in source and deploying it with "orgtomo org deploy". The hosted Flow generator is switched off (features.yaml: sf_skills.flow_generator).',
    ]);
  }

  // ---- the org: named, configured, and the right kind for the work
  if (op.kind !== 'local') {
    if (!req.org) return refuse(base, 'NO_ORG', 'Name the org (a name from orgs.yaml). Orgtomo never falls back to a default org.');
    let o;
    if (typeof req.org !== 'string' || !Object.hasOwn(cfg.orgs?.orgs || {}, req.org)) return refuse(base, 'UNKNOWN_ORG', `"${String(req.org).slice(0, 60)}" is not an org of this workspace. Known orgs: ${Object.keys(cfg.orgs?.orgs || {}).join(', ') || '(none)'}.`);
    try { o = getOrg(cfg, req.org); } catch (e) { return refuse(base, e.code || 'UNKNOWN_ORG', e.message); }
    base.org = { name: o.name, alias: o.alias, role: o.role };
    base.raw = { command: op.raw ? op.raw(o.alias) : null };
    if (op.raw) { const r = checkBash(base.raw.command, { cfg, root, agent: role, activeStages: ctx.activeStages || [] }); base.raw.orgtomo_guard = r.decision; if (r.reason) base.raw.reason = r.reason; }
    if (req.target && req.target !== o.alias && req.target !== o.name) return refuse(base, 'DIFFERENT_TARGET', `The request is for "${o.name}" (${o.alias}) and also names "${req.target}". One request has one org. Nothing was run, and nothing is run against the other one instead.`);
    // A default org in the environment that names another org is a second target too. Orgtomo never sets one, and never follows one.
    const ambient = (ctx.env || process.env).SF_TARGET_ORG || (ctx.env || process.env).SFDX_DEFAULTUSERNAME;
    if (ambient && ambient !== o.alias) return refuse(base, 'DIFFERENT_TARGET', `The environment names "${ambient}" as the default org (SF_TARGET_ORG), and the request is for "${o.name}" (${o.alias}). Orgtomo does not guess which one is meant. A human removes the variable.`);
    if (isProduction(o) && op.kind !== 'read') return refuse(base, 'PRODUCTION', `"${o.name}" is production. Orgtomo never writes to production, never runs anything there and never opens it in a browser.`);
    if (op.kind === 'write' && op.verb === 'apex-run' && !canWriteData(o)) return refuse(base, 'NO_DATA_WRITE', `Agents may not write data or run Apex in "${o.name}" (role ${o.role}). Test data is set up only in a sandbox that orgs.yaml opens for it.`);
    if (op.verb === 'metadata-write' && !canWriteMetadata(o)) return refuse(base, 'NOT_BUILD_ORG', `"${o.name}" does not accept metadata from agents. Only the build org does; other orgs are deployed by a human.`);
    if (op.kind === 'remote') {
      // The hosted generator works on the plugin's own default org. It is usable only when that is provably the build org.
      if (getPath(cfg.features, 'sf_skills.flow_generator') !== true) return unavailable(base, 'FEATURE_OFF', 'The hosted Flow generator is switched off (features.yaml: sf_skills.flow_generator). Edit the Flow in source and deploy it with "orgtomo org deploy".');
      const p = inv.plugins[DEV];
      if (p.state === 'absent') return unavailable(base, 'PLUGIN_ABSENT', [p.reasons[0], p.fix, 'Orgtomo does not install a plugin for you, and it does not reach the generator another way.']);
      if (!inv.qualified) return unavailable(base, 'PLUGIN_NOT_QUALIFIED', [inv.pair === 'candidate' ? `The installed plugins are the candidate pair (${p.version}). It is not qualified, so the routes that depend on the plugin stay closed. See: orgtomo skills candidate` : p.reasons[0] || inv.problems[0] || 'The installed plugins are not the pinned pair.', 'See: orgtomo skills inventory']);
      const build = buildOrg(cfg);
      if (o.name !== build.name) return refuse(base, 'NOT_BUILD_ORG', `The hosted Flow generator runs only against the build org ("${build.name}"). "${o.name}" gets its Flows through a deploy pack.`);
      const have = sfDefaultOrg(root, cfg);
      if (have !== build.alias) return refuse({ ...base, default_org: have }, 'DIFFERENT_TARGET', `The generator would use the project default org, which is "${have ?? 'not set'}", not "${build.alias}". Orgtomo does not change it and does not run the generator against another org. A human sets it once: sf config set target-org ${build.alias}`);
      return { ...base, outcome: 'run', via: 'plugin tool', tool: op.tool, checked_by: 'the MCP guard, on every call', default_org: have };
    }
  }
  if (op.kind === 'local') return { ...base, outcome: 'run', via: 'local command', command: op.command, note: 'The scan reads local files. Its report counts only after the engine recorded it as evidence; a scanner that failed is not a clean scan.' };
  return { ...base, outcome: 'run', via: 'broker', broker: `org.${op.broker}`, verb: op.verb, command: op.command, note: 'The org is asked who it is before the call. A refusal there is final: nothing is tried another way.' };
}

/**
 * Carry out a request through the engine's org layer. Only what route() answers
 * with "run, via broker" is run; everything else comes back as it is.
 * @param {{operation: string, org?: string, role: string, key?: string, soql?: string, tooling?: boolean, file?: string, refs?: string[], classes?: string[], tests?: string[], target?: string}} req
 * @returns {object} the route, plus `result` when something ran, or outcome "refused" with the org layer's own code
 */
export function run(root, cfg, req, ctx = {}) {
  const r = route(root, cfg, req, ctx);
  if (r.outcome !== 'run' || r.via !== 'broker') return r;
  const a = { org: req.org, key: req.key || null, actor: req.role };
  try {
    let result;
    if (req.operation === 'data.query') result = O.query(root, cfg, { ...a, soql: req.soql, tooling: req.tooling === true });
    else if (req.operation === 'data.setup' || req.operation === 'apex.anonymous') result = O.apexRun(root, cfg, { ...a, file: req.file || fail('Give the file that holds the Apex (--file). It is checked before it runs.', 'NO_FILE') });
    else if (req.operation === 'apex.test') result = O.apexTest(root, cfg, { ...a, classes: req.classes || [], tests: req.tests || [] });
    else if (req.operation === 'metadata.retrieve') result = O.retrieve(root, cfg, { ...a, refs: req.refs || [], outDir: path.join(layout(root).state, 'tmp', 'retrieve', String(req.org), String(Date.now())) });
    else return { ...r, outcome: 'run', note: `Run it with: ${r.command}` };
    return { ...r, result };
  } catch (e) {
    if (!(e instanceof OrgtomoError)) throw e;
    // The org layer said no (another org answered, the org is suspended, no canary, production ...). That is the answer.
    return { ...r, outcome: 'refused', code: e.code, reasons: [e.message, 'Nothing was run another way.'] };
  }
}

/**
 * Several hook sets judged the same call (the plugin's and Orgtomo's). The call
 * runs only when none of them denied it, in whatever order they ran.
 * @param {{from: string, decision: 'allow'|'deny'|'none', reason?: string}[]} verdicts
 */
export function combineVerdicts(verdicts) {
  const denied = verdicts.filter((v) => v.decision === 'deny');
  return denied.length ? { decision: 'deny', by: denied.map((v) => v.from), reason: denied.map((v) => `${v.from}: ${v.reason || 'denied'}`).join(' | ') } : { decision: 'allow', by: [] };
}
