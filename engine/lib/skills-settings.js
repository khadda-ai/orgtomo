// Effective settings of the Salesforce plugin: what is really in force for
// this workspace, read from the files that decide it.
//
// Three things matter to Orgtomo and none of them may be guessed:
//   telemetry      is the plugin's usage telemetry off in this workspace?
//   Headless 360   would the plugin start its optional Headless 360 server?
//   skills first   how does the plugin treat a raw sf call it has a skill for?
// plus the tool scope: which tools of the plugin a role is granted.
//
// "In force" follows the host's own rules, not ours:
//   - Claude Code reads settings from four places. The highest that sets a key
//     wins: managed, project local, shared project, user.
//   - Answers to a plugin's own options (pluginConfigs) count only from the user
//     file and from managed settings. An entry in a project file is ignored by
//     Claude Code, so it is ignored here, and listed as ignored.
//   - How an option value is read depends on the plugin version. Version 2.8
//     starts Headless 360 for "enabled"; version 2.11 starts it only for the
//     boolean true. A value left over from an older version is not consent.
// Sources: code.claude.com/docs (settings, settings reference: pluginConfigs,
// plugins reference: userConfig), forcedotcom/sf-skills at the two reviewed
// commits (plugin.json, scripts/sf-headless-360-optin.js, scripts/sf_telemetry.py).
// Read 2026-12. Not observed in a live session; docs/VERIFICATION.md says so.
//
// This module only reads. Nothing here switches a setting on or off.
import os from 'node:os';
import path from 'node:path';
import { layout } from './paths.js';
import { grantedTools } from './guards/mcp.js';
import { matchGlob, exists, readText } from './util.js';
import { claudeHome, loadReviewed, PLUGINS, PINNED_MARKETPLACE } from './skills.js';

const sfHome = (env = process.env) => path.resolve(env.ORGTOMO_SF_HOME || path.join(os.homedir(), '.sf'));
/** Where an organisation's managed settings file sits (code.claude.com/docs: managed settings). */
const managedFile = (env = process.env) => env.ORGTOMO_CLAUDE_MANAGED || (process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json' : process.platform === 'win32' ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json' : '/etc/claude-code/managed-settings.json');

/** The settings files of Claude Code for this workspace, highest first. */
export function settingsFiles(root, { home = claudeHome(), managed = managedFile() } = {}) {
  return [
    { level: 'managed', file: managed },
    { level: 'local', file: path.join(layout(root).claude, 'settings.local.json') },
    { level: 'project', file: path.join(layout(root).claude, 'settings.json') },
    { level: 'user', file: path.join(home, 'settings.json') },
  ].map((f) => {
    if (!exists(f.file)) return { ...f, present: false, data: {} };
    try { const data = JSON.parse(readText(f.file)); return { ...f, present: true, valid: data && typeof data === 'object' && !Array.isArray(data), data: data && typeof data === 'object' ? data : {} }; } catch { return { ...f, present: true, valid: false, data: {} }; }
  });
}

/** The value of one environment variable from the settings files, and the level that sets it. */
function envOf(files, name) {
  for (const f of files) { const v = f.data.env?.[name]; if (v !== undefined) return { value: String(v), from: f.level }; }
  return { value: undefined, from: null };
}

/**
 * Would this plugin version start its Headless 360 server for this stored value?
 * @returns {boolean|'unknown'}
 */
export function headlessWouldStart(facts, value) {
  if (!facts?.headless_360) return 'unknown';
  const text = String(value === undefined || value === null ? facts.headless_360.default : value);
  return facts.headless_360.compare === 'exact text' ? facts.headless_360.on_values.includes(text) : facts.headless_360.on_values.includes(text.trim().toLowerCase());
}

/**
 * @param {string} root
 * @param {object} cfg
 * @param {{home?: string, managed?: string, inv?: object, reviewed?: object}} [opts] inv: the inventory, when the caller already has it
 * @returns {object} telemetry, headless_360, skills_first, tool_scope, each with the files it was read from
 */
export function effectiveSettings(root, cfg, { home = claudeHome(), managed = managedFile(), inv = null, reviewed = loadReviewed() } = {}) {
  const files = settingsFiles(root, { home, managed });
  const broken = files.filter((f) => f.present && !f.valid).map((f) => f.level);
  const want = cfg.features?.sf_skills || {};

  // ---- telemetry: off when either switch is set to anything in the session environment, or when the machine-wide consent says off
  const off = ['SF_DISABLE_TELEMETRY', 'DO_NOT_TRACK'].map((n) => ({ name: n, ...envOf(files, n) })).filter((e) => e.value !== undefined && e.value !== '');
  let consent = 'on (the plugin\'s default; no consent file)';
  const consentFile = path.join(sfHome(), 'telemetry', 'telemetry-config.json');
  if (exists(consentFile)) { try { consent = JSON.parse(readText(consentFile)).enabled === false ? 'off' : 'on'; } catch { consent = 'unknown (the consent file cannot be read)'; } }
  const telemetry = {
    effective: broken.length ? 'unknown' : off.length || consent === 'off' ? 'off' : consent.startsWith('unknown') ? 'unknown' : 'on',
    switched_off_by: off.map((e) => `${e.name} in the ${e.from} settings`),
    machine_consent: consent,
    orgtomo_setting: want.telemetry === true ? 'allowed (features.yaml: sf_skills.telemetry)' : 'off',
  };
  if (want.telemetry !== true && telemetry.effective !== 'off') telemetry.drift = 'features.yaml says telemetry is off, but nothing in force switches it off in this workspace. Run "orgtomo sync" to write the two switches back into .claude/settings.json. Nothing was changed by this check.';

  // ---- skills first: the environment variable wins over the plugin option; anything else is "enforce"
  const pluginId = `${PLUGINS[0]}@${PINNED_MARKETPLACE}`;
  const options = (f) => f.data.pluginConfigs?.[pluginId]?.options;
  const counted = files.filter((f) => ['managed', 'user'].includes(f.level));
  const optionOf = (name) => { for (const f of counted) { const v = options(f)?.[name]; if (v !== undefined) return { value: v, from: f.level }; } return { value: undefined, from: null }; };
  const sfEnv = envOf(files, 'SF_PLUGIN_SKILLS_FIRST');
  const sfOpt = optionOf('skills_first');
  const MODES = ['enforce', 'advisory', 'off'];
  const skills_first = sfEnv.value !== undefined
    ? { effective: MODES.includes(sfEnv.value) ? sfEnv.value : 'enforce', from: `SF_PLUGIN_SKILLS_FIRST in the ${sfEnv.from} settings` }
    : sfOpt.value !== undefined ? { effective: MODES.includes(sfOpt.value) ? sfOpt.value : 'enforce', from: `the plugin option in the ${sfOpt.from} settings` } : { effective: 'enforce', from: 'the plugin\'s default' };
  skills_first.orgtomo_setting = want.skills_first || 'enforce';
  if (skills_first.effective !== skills_first.orgtomo_setting) skills_first.drift = `features.yaml says "${skills_first.orgtomo_setting}", in force is "${skills_first.effective}". Orgtomo's own guards do not depend on this setting, and this check changed nothing.`;

  // ---- Headless 360: the stored answer, read the way the installed plugin version reads it
  const stored = optionOf('headless_360_enabled');
  const ignored = files.filter((f) => ['local', 'project'].includes(f.level) && options(f)?.headless_360_enabled !== undefined).map((f) => ({ level: f.level, value: options(f).headless_360_enabled, why: 'Claude Code ignores plugin options in a project file.' }));
  const pair = inv?.plugins?.[PLUGINS[0]]?.pair || null;
  const facts = pair ? reviewed.pairs[pair].plugins[PLUGINS[0]] : null;
  const starts = inv?.plugins?.[PLUGINS[0]]?.state === 'absent' ? false : facts ? headlessWouldStart(facts, stored.value) : 'unknown';
  const legacy = facts?.headless_360.type === 'boolean' && typeof stored.value === 'string' && stored.value !== 'true';
  const headless_360 = {
    stored: stored.value === undefined ? '(nothing stored)' : stored.value, stored_in: stored.from, ignored,
    plugin_version: inv?.plugins?.[PLUGINS[0]]?.version || null,
    plugin_would_start_its_server: starts,
    why: inv?.plugins?.[PLUGINS[0]]?.state === 'absent' ? 'The plugin is not installed for this workspace, so its server does not exist here.' : !facts ? 'The installed plugin is not a reviewed version, so Orgtomo cannot say how it reads this value.' : legacy ? `"${stored.value}" is a value of an older plugin version. Version ${facts.version} starts the server only for the boolean true, so this is not consent.` : starts === true ? `Version ${facts.version} starts the server for this value.` : `Version ${facts.version} does not start the server for this value.`,
    orgtomo_route: 'not supported',
    note: 'Whatever the plugin does, Orgtomo grants none of the Headless 360 tools to any role (capabilities.yaml: flow.remote, never list).',
  };

  // ---- tool scope: what each role is granted from the plugin's MCP servers
  const isPlugin = (t) => /^mcp__plugin_salesforce-/.test(t);
  const never = Object.values(cfg.capabilities?.capabilities || {}).flatMap((c) => c.never || []).filter(isPlugin);
  const roles = {};
  for (const role of Object.keys(cfg.capabilities?.grants || {})) {
    const tools = grantedTools(cfg, role).filter(isPlugin).filter((t) => !never.some((n) => matchGlob(n, t)));
    if (tools.length) roles[role] = tools;
  }
  const enabled = {};
  for (const name of PLUGINS) {
    const id = `${name}@${PINNED_MARKETPLACE}`;
    const hit = files.find((f) => f.data.enabledPlugins && id in f.data.enabledPlugins);
    enabled[id] = hit ? { value: hit.data.enabledPlugins[id] === true, from: hit.level } : { value: 'not set in any file', from: null };
  }
  return {
    files: files.map((f) => ({ level: f.level, present: f.present, ...(f.present ? { readable: f.valid } : {}) })),
    ...(broken.length ? { problem: `The ${broken.join(' and ')} settings file cannot be read as JSON. What is in force is not known, so nothing is assumed to be off.` } : {}),
    telemetry, skills_first, headless_360,
    tool_scope: { by_role: roles, never, flow_generator: want.flow_generator === true ? 'on (build org only)' : 'off', plugins_enabled: enabled },
    not_read: ['Settings an organisation delivers from the claude.ai console or through MDM.', 'The launch environment of Codex, Cursor, Copilot and Antigravity. On those hosts the plugin reads its own environment variables; Orgtomo cannot see them.'],
    changes_nothing: true,
  };
}
