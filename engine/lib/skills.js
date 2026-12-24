// Salesforce skills inventory: which of the two Salesforce plugins are really
// installed for this workspace, whether they are the reviewed ones, and which
// plugin and skill owns each thing an agent may ask for.
//
// Orgtomo builds on two plugins of forcedotcom/sf-skills and pins them to one
// commit (sf-skills.lock). A pin in a file says what should be installed. This
// module reads what is installed: the host's install record, each plugin's own
// manifest and every SKILL.md, and compares them with the facts that were
// reviewed (spec/sf-skills/reviewed.json).
//
// It only reads. It never installs, updates, enables or edits a plugin, it
// never loads or runs a file of a plugin, and it starts no process. A plugin
// that is missing or is not the reviewed one is reported; putting that right is
// a human step.
//
//   installed      the manifest, the version, the commit and the text of every skill are the reviewed ones
//   absent         no install of that plugin is in force for this workspace
//   incompatible   something is installed that is not the reviewed plugin (the reasons say what)
//
// Sources: the layout of a plugin and of the install record are Claude Code's
// (code.claude.com/docs: plugins reference, settings reference; read 2026-12).
// Other hosts keep no record Orgtomo knows, so there a plugin folder has to be
// named by the caller and anything else is "absent", never guessed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PLUGIN_ROOT, SPEC_DIR } from './paths.js';
import { loadDefault } from './config.js';
import { canonical } from './scope.js';
import { exists, readJson, readText, fail } from './util.js';

export const PLUGINS = ['salesforce-development', 'salesforce-code-quality'];
/** The marketplace whose entries carry the pinned commit (.claude-plugin/marketplace.json). */
export const PINNED_MARKETPLACE = 'orgtomo';
export const LICENSE = 'Apache-2.0';
/** The plugin's hosted Flow generator, as Claude Code names the tool. */
export const FLOW_TOOL = `mcp__plugin_${PLUGINS[0]}_salesforce-metadata-experts__execute_metadata_action`;
export const HEADLESS_SERVER = 'salesforce-headless-360';
/** A tool of the plugin's Headless 360 server, however a host spells the name. */
export const isHeadlessTool = (tool) => /salesforce[-_]headless[-_]360/i.test(String(tool));
/** A tool of one of the two Salesforce plugins' own MCP servers. */
export const isPluginTool = (tool) => new RegExp(`^mcp__plugin_(${PLUGINS.join('|')})_`).test(String(tool));

/** Where Claude Code keeps its own files. Tests point this at a folder of their own. */
export const claudeHome = (env = process.env) => path.resolve(env.ORGTOMO_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));

/** The reviewed facts shipped with this release. */
export const loadReviewed = () => readJson(path.join(SPEC_DIR, 'sf-skills', 'reviewed.json'));

/** The id git gives a file with this content. It lets a local file be compared with a reviewed one without keeping a copy of the text. */
export const gitBlobId = (buf) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');

/**
 * The pin as the two pin files state it, and whether they agree with each other and with the reviewed facts.
 * @returns {{sha: string, plugins: Record<string, {path: string, version: string}>, problems: string[]}}
 */
export function readPin(reviewed = loadReviewed(), dir = PLUGIN_ROOT) {
  const lock = readJson(path.join(dir, 'sf-skills.lock'));
  const market = readJson(path.join(dir, '.claude-plugin', 'marketplace.json'));
  const problems = [];
  if (!/^[0-9a-f]{40}$/.test(String(lock.sha || ''))) problems.push('sf-skills.lock does not name a full commit. A branch or a tag can move; only a commit id is a pin.');
  for (const name of PLUGINS) {
    const want = lock.plugins?.[name];
    const entry = (market.plugins || []).find((p) => p.name === name);
    if (!want) { problems.push(`sf-skills.lock does not list ${name}.`); continue; }
    if (!entry) { problems.push(`.claude-plugin/marketplace.json does not list ${name}.`); continue; }
    const src = entry.source || {};
    if (src.sha !== lock.sha) problems.push(`${name}: the marketplace entry is pinned to ${src.sha || 'no commit'}, sf-skills.lock says ${lock.sha}. Both files move together or not at all.`);
    if (entry.version !== want.version) problems.push(`${name}: the marketplace entry says version ${entry.version}, sf-skills.lock says ${want.version}.`);
    if (src.path !== want.path) problems.push(`${name}: the marketplace entry points at ${src.path}, sf-skills.lock at ${want.path}.`);
    const facts = reviewed.pairs.pinned.plugins[name];
    if (facts && (facts.version !== want.version || reviewed.pairs.pinned.sha !== lock.sha)) problems.push(`${name}: the pin (${want.version} at ${String(lock.sha).slice(0, 8)}) is not the pair that was reviewed as pinned (${facts.version} at ${reviewed.pairs.pinned.sha.slice(0, 8)}).`);
  }
  if (lock.license !== LICENSE) problems.push(`sf-skills.lock names the licence ${lock.license}; the reviewed licence is ${LICENSE}.`);
  return { sha: lock.sha, repository: lock.repository, license: lock.license, verified: lock.verified, plugins: lock.plugins || {}, problems };
}

/**
 * Installs the host recorded that are in force for this workspace: installed
 * for every folder (user, managed), or for this folder (project, local).
 * @returns {{plugin: string, marketplace: string, scope: string, installPath: string, version: string, commit: string|null}[]}
 */
export function installRecords(root, { home = claudeHome() } = {}) {
  const file = path.join(home, 'plugins', 'installed_plugins.json');
  if (!exists(file)) return [];
  let all;
  try { all = readJson(file).plugins || {}; } catch { return fail(`${file} cannot be read as JSON, so Orgtomo cannot tell which plugins are installed. Nothing was assumed.`, 'BAD_INSTALL_RECORD'); }
  const here = canonical(root);
  const out = [];
  for (const [id, entries] of Object.entries(all)) {
    const at = id.lastIndexOf('@');
    const plugin = at > 0 ? id.slice(0, at) : id;
    if (!PLUGINS.includes(plugin)) continue;
    for (const e of Array.isArray(entries) ? entries : []) {
      const everywhere = e.scope === 'user' || e.scope === 'managed';
      if (!everywhere && !(e.projectPath && canonical(e.projectPath) === here)) continue;
      out.push({ plugin, marketplace: at > 0 ? id.slice(at + 1) : '', scope: String(e.scope || 'unknown'), installPath: String(e.installPath || ''), version: String(e.version || ''), commit: e.gitCommitSha ? String(e.gitCommitSha) : null });
    }
  }
  return out;
}

const skillDirs = (dir) => (exists(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && exists(path.join(dir, e.name, 'SKILL.md'))).map((e) => e.name).sort() : []);

/**
 * What one plugin folder holds, compared with the reviewed facts.
 * @param {string} dir the plugin folder (it holds .claude-plugin/plugin.json and skills/)
 * @param {string} name the plugin it is supposed to be
 * @param {{reviewed?: object, record?: object, used?: string[], verifyText?: boolean}} opts used: skills the role mapping needs
 */
export function inspectPlugin(dir, name, { reviewed = loadReviewed(), record = null, used = [], verifyText = true } = {}) {
  const reasons = [];
  const out = { plugin: name, state: 'incompatible', pair: null, version: null, path: dir, scope: record?.scope || 'named folder', marketplace: record?.marketplace ?? null, commit: record?.commit || null, license: null, skills: { found: 0, missing: [], not_reviewed: [], edited: [] }, mcp_servers: [], lacks: [], reasons };
  if (!dir || !exists(dir)) { reasons.push('The install record points at a folder that is not there.'); return out; }
  const manifestFile = path.join(dir, '.claude-plugin', 'plugin.json');
  const found = skillDirs(path.join(dir, 'skills'));
  out.skills.found = found.length;
  if (!exists(manifestFile)) {
    // A folder of skills without a manifest: the text may be right, but nothing says which version it is, and hooks, commands and language servers are not there.
    out.lacks = ['manifest (version and licence)', 'hooks', 'commands', 'language servers', 'MCP servers'];
    reasons.push(found.length ? `This is a bare folder of ${found.length} skill(s) with no plugin manifest. Its version cannot be checked, and hooks, commands and language servers do not come with it.` : 'There is no plugin manifest (.claude-plugin/plugin.json) and no skill in this folder.');
    return out;
  }
  let m;
  try { m = JSON.parse(readText(manifestFile)); } catch { reasons.push('The plugin manifest is not valid JSON.'); return out; }
  out.version = typeof m.version === 'string' ? m.version : null;
  out.license = typeof m.license === 'string' ? m.license : null;
  if (m.name !== name) reasons.push(`The manifest names the plugin "${m.name}", not "${name}".`);
  const pair = Object.entries(reviewed.pairs).find(([, p]) => p.plugins[name]?.version === out.version)?.[0] || null;
  out.pair = pair;
  if (!pair) { reasons.push(`Version ${out.version || '(none)'} is neither the pinned ${reviewed.pairs.pinned.plugins[name].version} nor the reviewed candidate ${reviewed.pairs.candidate.plugins[name].version}. Nobody reviewed it for Orgtomo.`); return out; }
  const facts = reviewed.pairs[pair].plugins[name];
  if (out.license !== LICENSE) reasons.push(`The manifest names the licence "${out.license}"; the reviewed licence is ${LICENSE}.`);
  if (Array.isArray(m.dependencies) ? m.dependencies.length : m.dependencies) reasons.push(`The manifest asks for other plugins (${JSON.stringify(m.dependencies).slice(0, 120)}). The reviewed plugin has no dependency; Orgtomo does not follow one it has not reviewed.`);
  if (record) {
    if (record.version && record.version !== out.version) reasons.push(`The install record says version ${record.version}, the manifest says ${out.version}.`);
    if (record.commit && record.commit !== reviewed.pairs[pair].sha) reasons.push(`The install record names commit ${record.commit.slice(0, 8)}; version ${out.version} was reviewed at ${reviewed.pairs[pair].sha.slice(0, 8)}.`);
    if (record.marketplace !== PINNED_MARKETPLACE) reasons.push(`It was installed from the marketplace "${record.marketplace}". Only the "${PINNED_MARKETPLACE}" marketplace pins it to a commit; any other source can move without a review.`);
  }
  const want = Object.entries(reviewed.skills).filter(([, s]) => s.plugin === name && s[pair]).map(([n]) => n);
  out.skills.missing = want.filter((s) => !found.includes(s));
  out.skills.not_reviewed = found.filter((s) => !want.includes(s));
  const neededGone = out.skills.missing.filter((s) => used.includes(s));
  if (neededGone.length) reasons.push(`Skill(s) the role mapping uses are not in the plugin folder: ${neededGone.join(', ')}.`);
  else if (out.skills.missing.length) reasons.push(`${out.skills.missing.length} reviewed skill(s) are not in the plugin folder: ${out.skills.missing.slice(0, 6).join(', ')}.`);
  if (out.skills.not_reviewed.length) reasons.push(`Skill(s) nobody reviewed sit in the plugin folder: ${out.skills.not_reviewed.slice(0, 6).join(', ')}. Orgtomo does not take over a skill it has not reviewed.`);
  if (verifyText) {
    const differs = (file, id) => exists(file) && gitBlobId(fs.readFileSync(file)) !== id;
    out.skills.edited = found.filter((s) => want.includes(s) && differs(path.join(dir, 'skills', s, 'SKILL.md'), reviewed.skills[s][pair]));
    if (out.skills.edited.length) reasons.push(`The text of ${out.skills.edited.length} skill(s) is not the reviewed text (changed after install, or another revision): ${out.skills.edited.slice(0, 6).join(', ')}${out.skills.edited.length > 6 ? ' ...' : ''}.`);
    if (differs(manifestFile, facts.manifest_blob)) reasons.push('The plugin manifest (which also holds the plugin\'s hooks) is not the reviewed one.');
    if (facts.mcp_blob && differs(path.join(dir, '.mcp.json'), facts.mcp_blob)) reasons.push('The plugin\'s MCP server file (.mcp.json) is not the reviewed one.');
  }
  const mcpFile = path.join(dir, '.mcp.json');
  if (exists(mcpFile)) { try { out.mcp_servers = Object.keys(JSON.parse(readText(mcpFile)).mcpServers || {}).sort(); } catch { reasons.push('The plugin\'s MCP server file (.mcp.json) is not valid JSON.'); } }
  out.license_files = (facts.license_files || []).filter((f) => exists(path.join(dir, f)));
  out.pin_proof = record?.commit ? 'the commit in the install record' : verifyText ? 'the text of every skill and of the manifest' : 'the version number only';
  if (!reasons.length) out.state = 'installed';
  return out;
}

/** Skills every role of this workspace is pointed at (capabilities.yaml: sf_skills), as a flat list. */
export const mappedSkills = (cfg) => [...new Set(Object.values(cfg.capabilities?.sf_skills || {}).flat())].sort();

/**
 * What the workspace changed on purpose. It is reported and left exactly as it is.
 * @returns {{mapping: object[], own_skills: object[]}}
 */
export function workspaceOverrides(root, cfg, reviewed = loadReviewed()) {
  const shipped = loadDefault('capabilities').sf_skills || {};
  const mine = cfg.capabilities?.sf_skills || {};
  const mapping = [];
  for (const role of [...new Set([...Object.keys(shipped), ...Object.keys(mine)])].sort()) {
    const a = shipped[role] || [];
    const b = mine[role] || [];
    const added = b.filter((s) => !a.includes(s));
    const removed = a.filter((s) => !b.includes(s));
    if (added.length || removed.length) mapping.push({ role, added, removed, unknown: added.filter((s) => !reviewed.skills[s]) });
  }
  // A skill of the workspace that carries the name of a plugin skill. Plugin skills are called with the plugin name in front, so both exist side by side.
  const own_skills = [];
  for (const dir of ['.claude/skills', '.agents/skills']) {
    for (const name of skillDirs(path.join(root, dir))) {
      if (!reviewed.skills[name]) continue;
      const text = readText(path.join(root, dir, name, 'SKILL.md'));
      if (!text.includes('Generated by "orgtomo sync"')) own_skills.push({ name, path: `${dir}/${name}/SKILL.md`, note: 'Your own skill with the name of a plugin skill. It is kept as it is and is never replaced by the plugin\'s.' });
    }
  }
  return { mapping, own_skills };
}

const HOW_TO_INSTALL = (name) => `A human installs it for this folder: claude plugin install ${name}@${PINNED_MARKETPLACE} --scope project`;

/**
 * The reviewed inventory of this workspace.
 * @param {string} root
 * @param {object} cfg
 * @param {{home?: string, pluginDirs?: Record<string,string>, reviewed?: object, verifyText?: boolean}} [opts]
 *   pluginDirs: a plugin folder named by the caller (hosts that keep no install record)
 * @returns {{pin: object, pair: string|null, qualified: boolean, plugins: Record<string, object>, overrides: object, problems: string[], installs_nothing: true}}
 */
export function inventory(root, cfg, { home = claudeHome(), pluginDirs = {}, reviewed = loadReviewed(), verifyText = true } = {}) {
  const pin = readPin(reviewed);
  const used = mappedSkills(cfg);
  const records = installRecords(root, { home });
  const plugins = {};
  for (const name of PLUGINS) {
    const mine = records.filter((r) => r.plugin === name);
    if (pluginDirs[name]) plugins[name] = inspectPlugin(path.resolve(pluginDirs[name]), name, { reviewed, used, verifyText });
    else if (!mine.length) plugins[name] = { plugin: name, state: 'absent', pair: null, version: null, path: null, skills: { found: 0, missing: [], not_reviewed: [], edited: [] }, reasons: [`No install of ${name} is in force for this workspace.`], fix: HOW_TO_INSTALL(name) };
    else {
      const seen = mine.map((r) => inspectPlugin(r.installPath, name, { reviewed, record: r, used, verifyText }));
      plugins[name] = seen[0];
      // Two installs in force for one folder: which one the host loads is the host's choice, so neither is taken as "the" plugin.
      if (seen.length > 1) plugins[name] = { ...seen.find((s) => s.state === 'installed') || seen[0], state: 'incompatible', reasons: [`${seen.length} installs of ${name} are in force here (${mine.map((r) => `${r.version} from "${r.marketplace}", ${r.scope}`).join('; ')}). Remove all but the pinned one.`] };
    }
  }
  const pairs = [...new Set(PLUGINS.map((n) => plugins[n].pair).filter(Boolean))];
  const problems = [...pin.problems];
  if (pairs.length > 1) {
    for (const n of PLUGINS) if (plugins[n].state === 'installed') { plugins[n].state = 'incompatible'; plugins[n].reasons.push(`The two plugins are from different reviews (${PLUGINS.map((x) => `${x} ${plugins[x].version}`).join(', ')}). They are reviewed and moved as one pair.`); }
    problems.push('The two Salesforce plugins are not one reviewed pair.');
  }
  const pair = pairs.length === 1 ? pairs[0] : null;
  const allInstalled = PLUGINS.every((n) => plugins[n].state === 'installed');
  const qualified = allInstalled && pair === 'pinned' && !pin.problems.length;
  if (allInstalled && pair === 'candidate') problems.push(`The installed pair is the reviewed candidate (${PLUGINS.map((n) => plugins[n].version).join(' and ')}), not the pin. The candidate is not qualified: ${reviewed.pairs.candidate.needs.join('; ')}. Until then the routes that depend on the plugins stay closed. See: orgtomo skills candidate`);
  for (const n of PLUGINS) if (plugins[n].state === 'incompatible' && !plugins[n].fix) plugins[n].fix = `Remove it and install the pinned one. ${HOW_TO_INSTALL(n)}`;
  return {
    pin: { repository: pin.repository, sha: pin.sha, license: pin.license, verified: pin.verified, plugins: pin.plugins },
    pair, qualified, plugins, overrides: workspaceOverrides(root, cfg, reviewed), problems,
    note: 'This is a read of what is installed. Orgtomo installs, updates and enables nothing; a human does that.',
    installs_nothing: true,
  };
}

/**
 * Who owns each skill of the role mapping: plugin, version, pin, path, licence, and whether it is there.
 * @returns {{skill: string, roles: string[], plugin: string|null, state: string, version: string|null, pin: string|null, path: string|null, license: string|null, text: string, usable: boolean, why?: string}[]}
 */
export function skillOwners(root, cfg, inv = inventory(root, cfg), reviewed = loadReviewed()) {
  const roles = cfg.capabilities?.sf_skills || {};
  return mappedSkills(cfg).map((skill) => {
    const who = Object.keys(roles).filter((r) => roles[r].includes(skill)).sort();
    const known = reviewed.skills[skill];
    if (!known) return { skill, roles: who, plugin: null, state: 'unknown', version: null, pin: null, path: null, license: null, text: 'not reviewed', usable: false, why: 'This name is in your capabilities.yaml and in neither reviewed plugin. It is kept in the mapping and has no owner.' };
    const p = inv.plugins[known.plugin];
    const there = p.state !== 'absent' && !p.skills.missing.includes(skill);
    const edited = p.skills.edited?.includes(skill);
    const usable = inv.qualified && there && !edited;
    return {
      skill, roles: who, plugin: known.plugin, state: p.state, version: p.version, pin: p.pair ? reviewed.pairs[p.pair].sha : null,
      path: p.path && there ? path.join(p.path, 'skills', skill, 'SKILL.md') : null, license: p.license,
      text: !there ? 'missing' : edited ? 'not the reviewed text' : p.pair && known[p.pair] ? (known.pinned === known.candidate ? 'reviewed (same at both commits)' : `reviewed (${p.pair})`) : 'not reviewed',
      usable,
      ...(usable ? {} : { why: p.state === 'absent' ? p.reasons[0] : !there ? 'The plugin is installed without this skill.' : !inv.qualified ? (inv.pair === 'candidate' ? 'The candidate pair is not qualified.' : p.reasons[0] || inv.problems[0] || 'The installed pair is not the qualified one.') : 'The text was changed.' }),
    };
  });
}
