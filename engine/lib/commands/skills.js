// orgtomo skills inventory | owners | settings | route | run | controls | candidate
import { inventory, skillOwners, PLUGINS } from '../skills.js';
import { effectiveSettings } from '../skills-settings.js';
import { route, run, OPERATIONS } from '../skills-route.js';
import { runControl, runControls } from '../skills-controls.js';
import { candidateReport } from '../skills-candidate.js';
import { activeStages } from '../ticket.js';
import { fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));

/** --plugin-dir salesforce-development=<folder>: a plugin folder named by the caller, for a host that keeps no install record. */
function pluginDirs(list) {
  const out = {};
  for (const item of list) {
    const at = String(item).indexOf('=');
    const name = at > 0 ? String(item).slice(0, at) : '';
    if (!PLUGINS.includes(name)) fail(`--plugin-dir takes <plugin>=<folder>, where the plugin is one of: ${PLUGINS.join(', ')}.`);
    out[name] = String(item).slice(at + 1);
  }
  return out;
}

/** @param {{root: string, cfg: object, sub: string, pos: string[], opt: object, actor: string|null, need: Function, list: Function}} ctx */
export default function skills({ root, cfg, sub, pos, opt, actor, need, list }) {
  const opts = { pluginDirs: pluginDirs(list(opt['plugin-dir'])), verifyText: !opt.quick };
  if (!sub || sub === 'inventory') return inventory(root, cfg, opts);
  if (sub === 'owners') return skillOwners(root, cfg, inventory(root, cfg, opts));
  if (sub === 'settings') return effectiveSettings(root, cfg, { inv: inventory(root, cfg, { ...opts, verifyText: false }) });
  if (sub === 'candidate') return candidateReport(root, cfg);
  if (sub === 'controls') return pos[0] ? runControl(root, cfg, pos[0]) : runControls(root, cfg);
  if (sub === 'route' || sub === 'run') {
    const operation = need(pos[0], `operation (${Object.keys(OPERATIONS).join(', ')})`);
    // The role is the one the engine knows (the hook stamps it). A person may ask what a role would get; a caller that has a role cannot take another.
    const asked = text(opt.role);
    if (actor && asked && asked !== actor) fail(`The role comes from the engine, not from the command. You are "${actor}".`, 'WRONG_ACTOR');
    const role = actor || asked;
    const req = { operation, org: pos[1], role, target: text(opt.target), key: text(opt.ticket), soql: text(opt.query), tooling: Boolean(opt.tooling), file: text(opt.file), refs: list(opt.ref), classes: list(opt.class), tests: list(opt.test) };
    if (sub === 'route') return route(root, cfg, { ...req, role: role || need(undefined, '--role <role> (as a person, say which role you ask for)') }, { activeStages: activeStages(root) });
    if (!actor) fail('"orgtomo skills run" is for the agent whose role the engine knows. As a person, use the orgtomo org commands; to see what a role would get: orgtomo skills route <operation> <org> --role <role>', 'NO_ACTOR');
    return run(root, cfg, req, { activeStages: activeStages(root) });
  }
  return fail('Use: orgtomo skills inventory | owners | settings | route <operation> [org] --role <role> | run <operation> <org> ... | controls [skill] | candidate');
}
skills.summary = 'The Salesforce plugins as they are installed, who owns each skill, the settings in force, how a request is routed, and the candidate report.';
