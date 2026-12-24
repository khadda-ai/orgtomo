// Builds a stand-in plugin install for the skills inventory tests: a Claude Code
// home folder with an install record and the two Salesforce plugin folders.
//
// What is real: the plugin names, versions, paths, the licence name, the commit
// ids and the skill names, all taken from spec/sf-skills/reviewed.json.
// What is not: the text. Every SKILL.md here is one stand-in line, and the
// manifests hold only the fields the engine reads. So the file identities of a
// built install are its own; build() returns the reviewed facts with those
// identities filled in, which is what a test passes to the inventory.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReviewed, gitBlobId } from '../../../engine/lib/skills.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STATES = JSON.parse(fs.readFileSync(path.join(HERE, 'states.json'), 'utf8')).states;
const PLUGINS = ['salesforce-development', 'salesforce-code-quality'];
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return gitBlobId(Buffer.from(text)); };

/**
 * @param {string} home the Claude Code home folder to fill (plugins/installed_plugins.json and plugins/cache/...)
 * @param {string} root the workspace the install is for
 * @param {string|object} state a name from states.json, or { pair, elsewhere?, change?, marketplace?, scope?, commit?, only? }
 *   change[plugin]: { pair?, version?, license?, dependencies?, drop_skills?, add_skills?, edit_skills?, no_manifest?, name? }
 * @returns {{home: string, reviewed: object, dirs: Record<string, string>}}
 */
export function build(home, root, state) {
  const s = typeof state === 'string' ? STATES[state] : state;
  const reviewed = loadReviewed();
  const market = s.marketplace || 'orgtomo';
  const record = {};
  const dirs = {};
  for (const name of (s.only || PLUGINS)) {
    const ch = s.change?.[name] || {};
    const pair = ch.pair || s.pair;
    const facts = reviewed.pairs[pair].plugins[name];
    const version = ch.version || facts.version;
    const dir = path.join(home, 'plugins', 'cache', market, name, version);
    dirs[name] = dir;
    const skills = Object.entries(reviewed.skills).filter(([, x]) => x.plugin === name && x[pair]).map(([n]) => n).filter((n) => !(ch.drop_skills || []).includes(n));
    for (const skill of skills) reviewed.skills[skill][pair] = write(path.join(dir, 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\n---\nStand-in text for a test of ${name} ${facts.version}. Not the upstream skill.\n`);
    for (const skill of ch.edit_skills || []) fs.appendFileSync(path.join(dir, 'skills', skill, 'SKILL.md'), '\nA line somebody added after the install.\n');
    for (const skill of ch.add_skills || []) write(path.join(dir, 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\n---\nA skill nobody reviewed.\n`);
    if (!ch.no_manifest) {
      const manifest = { name: ch.name || name, version, license: ch.license || facts.license, dependencies: ch.dependencies || [], skills: './skills/', ...(facts.headless_360 ? { userConfig: { headless_360_enabled: { type: facts.headless_360.type, title: 'Headless 360 MCP server', description: 'stand-in', default: facts.headless_360.default } } } : {}) };
      const id = write(path.join(dir, '.claude-plugin', 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      if (!ch.version && !ch.license && !ch.dependencies && !ch.name) facts.manifest_blob = id;
    }
    if (facts.mcp_servers.length) facts.mcp_blob = write(path.join(dir, '.mcp.json'), `${JSON.stringify({ mcpServers: Object.fromEntries(facts.mcp_servers.map((n) => [n, { type: 'stdio', command: 'node', args: ['stand-in.js', n] }])) }, null, 2)}\n`);
    for (const f of facts.license_files || []) write(path.join(dir, f), `Stand-in for the ${f} file of ${name}.\n`);
    record[`${name}@${market}`] = [{ scope: s.scope || 'project', projectPath: s.elsewhere ? path.join(path.dirname(root), 'another-project') : root, installPath: dir, version, installedAt: '2026-12-01T10:00:00.000Z', lastUpdated: '2026-12-01T10:00:00.000Z', ...(s.commit === null ? {} : { gitCommitSha: s.commit || reviewed.pairs[pair].sha }) }];
  }
  fs.mkdirSync(path.join(home, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, 'plugins', 'installed_plugins.json'), `${JSON.stringify({ version: 2, plugins: record }, null, 2)}\n`);
  return { home, reviewed, dirs };
}
