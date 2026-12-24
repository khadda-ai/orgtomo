// Host files: turns one set of roles, skills and MCP servers into the files
// each enabled host reads. Called by sync(). The facts per host are in
// hosts/index.js; what has and has not been tested is in docs/HOSTS.md.
//
// Rules for every file written here:
//   - text files carry the marker and are replaced only when they carry it
//   - JSON files are shared with the user: only our own entries are replaced
//   - nothing is written outside the workspace
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from '../paths.js';
import { orgNames, org as getOrg } from '../config.js';
import { exists, readText, writeText, listFiles } from '../util.js';
import { MARK, HOOK_COMMAND, MCP_NAME, HOSTS, BASE_HOST, enabledHosts } from './index.js';
import { tomlTable, tomlString, tomlText, setBlock, withoutBlock, blockBroken } from './toml.js';

const NOTE = `<!-- ${MARK}. Change orgtomo.config, not this file. -->`;
const HOOKS_NOTE = `${MARK}. Orgtomo guard before a tool runs. It is a seat belt; the engine has its own checks.`;
const FALLBACK_AGENTS_MD = '.orgtomo/hosts/AGENTS.orgtomo.md';
const TOOL_TIMEOUT_SEC = 600; // deploys and test runs take longer than a host's default tool timeout

/**
 * How a host starts the engine's own MCP server. Absolute paths on purpose: a
 * host started from the desktop does not always have your shell's PATH.
 */
export const engineServer = (root) => ({ command: process.execPath, args: [path.join(PLUGIN_ROOT, 'engine', 'cli.js'), 'mcp'], env: { ORGTOMO_WORKSPACE: root } });

// ------------------------------------------------------------------ shared text

/** A skill in the open Agent Skills format: the frontmatter is exactly name and description. */
export function cleanSkill({ name, description, body }) {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n${body.includes(MARK) ? '' : `${NOTE}\n`}${body}`;
}

/** What a role must know when it does not run in Claude Code. Kept to one short block. */
const hostNote = (r) => `> **Outside Claude Code.** Your playbooks are skills. Read these before you start: ${r.skills.map((s) => `\`${s}\``).join(', ')} (\`.agents/skills/<name>/SKILL.md\`). Reach the engine through the \`${MCP_NAME}\` MCP tools and pass \`actor: "${r.role}"\`: evidence counts only for the role that produced it. Where this text says to spawn an agent, hand the work to that role. A \`/orgtomo:<verb>\` command is typed by the human as \`orgtomo human <verb> <KEY>\` in a terminal.\n\n`;

const mdRole = (r) => `---\nname: ${r.name}\ndescription: ${JSON.stringify(r.description)}\n---\n${NOTE}\n${hostNote(r)}${r.body}`;
const plainRole = (r) => `${NOTE}\n${hostNote(r)}${r.body}`;
const codexRole = (r) => `# ${MARK} from agents-src/${r.role}.md and orgtomo.config. Do not edit.\nname = ${tomlString(r.name.replace(/-/g, '_'))}\ndescription = ${tomlString(r.description)}\ndeveloper_instructions = ${tomlText(hostNote(r) + r.body)}\n`;

/** A role description as one table line: no "Name: " in front, no "Use at ..." hint, about 160 characters. */
function oneLine(description) {
  const text = String(description).replace(/^[A-Z][A-Za-z ]*: /, '');
  let out = '';
  for (const s of (text.match(/[^.]+\.(\s|$)/g) || [text]).filter((x) => !/^\s*Use /.test(x))) { if (out && (out + s).length > 160) break; out += s; }
  out = (out || text).trim();
  return out.charAt(0).toUpperCase() + out.slice(1);
}

/**
 * AGENTS.md: a short table of contents, not a manual. Long context files cost
 * tokens on every turn, so details stay in role files and skills.
 */
export function renderAgentsMd(cfg, { roles, skills, hosts }) {
  const others = hosts.filter((h) => h !== BASE_HOST);
  const orgs = orgNames(cfg).map((n) => { const o = getOrg(cfg, n); return `${n} (${o.role}${o.role === 'production' ? ', read-only' : ''})`; }).join(' · ');
  const playbooks = skills.map((s) => s.name).filter((n) => !/^(org|lessons)-/.test(n));
  const style = skills.map((s) => s.name).filter((n) => n.startsWith('org-'));
  const roleFiles = [...hosts.map((h) => `\`${HOSTS[h].gets.roles}\` (${HOSTS[h].label.replace(/ \(.*\)$/, '')})`), ...(others.length ? ['plain copy `.orgtomo/hosts/roles/<role>.md`'] : [])];
  const skillDirs = [...new Set(hosts.map((h) => HOSTS[h].gets.skills))].map((d) => `\`${d}\``);
  return `${NOTE}
# Orgtomo workspace

Orgtomo is a team of AI agent roles plus an engine, the \`orgtomo\` command.
It takes a Salesforce ticket from understanding to a verified deploy pack.
The engine holds the rules. The roles do the work and prove every claim.

## Golden rules

1. **The engine decides the order of work.** Run \`orgtomo next <KEY>\` and do what it says. Never choose the next step yourself.
2. **Never call \`sf\` directly.** Org access goes only through \`orgtomo\`. The engine masks data, checks the org and records evidence.
3. **Production is read-only.** Nothing is ever written there.
4. **A human deploys.** Agents build and test in the build org only. Every other org gets a deploy pack.
5. **Every claim needs evidence.** The engine creates evidence when it runs something for you. Cite its id (\`E001\`). If you did not check it, you do not know it.
6. **Human actions are not yours.** Approve, reject, answer and "deployed" belong to the human: \`/orgtomo:<verb>\` in Claude Code, \`orgtomo human <verb> <KEY>\` in a terminal, or the control panel.
7. **A broken tool stops the work.** Do not retry in a loop and do not work around it: \`orgtomo block <KEY> --reason "<the exact message>"\`.
8. **Do not edit** \`orgtomo.config/\`, \`.orgtomo/\`, evidence, backups, or the generated agent, skill, hook and MCP files.

## How to call the engine

- Shell: \`orgtomo <command>\`. The list is in \`orgtomo help\`.
- MCP server \`${MCP_NAME}\`, when your tool lists it: \`orgtomo_next\` says what to do. To read, use the typed tools \`orgtomo_status\`, \`orgtomo_work_queue\`, \`orgtomo_evidence\`, \`orgtomo_claims\`, \`orgtomo_scope_health\`, \`orgtomo_graph\`, \`orgtomo_impact\`, \`orgtomo_ask\`. For the rest: \`orgtomo_org_query\`, \`orgtomo_brain\`, \`orgtomo_cli\`; pass your role as \`actor\` there. The engine may decide the role itself and refuse another one.

## Orgs

${orgs || '(none configured yet)'}

## Roles

One role works at a time: the one the engine names.

| Role | Job |
|---|---|
${roles.map((r) => `| ${r.name} | ${oneLine(r.description)} |`).join('\n')}

Full instructions for a role: ${roleFiles.join(' · ')}.
Read the file of your role before you start.

## Skills

Playbooks, loaded when needed. Folder: ${skillDirs.join(' or ')}. Start with \`orgtomo-core-rules\`.

- Playbooks: ${playbooks.join(', ')}
- Style of this org: ${style.join(', ')}
- Lessons from earlier tickets: \`lessons-<role>\`

## Where knowledge lives

- \`vault/orgs/<org>/\`: the org map (Org Brain). Ask it with \`orgtomo brain ...\`.
- \`vault/tickets/<KEY>/\`: one folder per ticket. Stage outputs, gate reports (\`verify-*.md\`), evidence, deploy pack.
- \`vault/learning/\`, \`vault/people/\`, \`vault/meetings/\`: lessons, reader profiles, meeting notes.
- \`orgtomo.config/\`: the configuration. Agents read it and never change it.
`;
}

// ------------------------------------------------------------------ MCP servers per host

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
/** The engine's own server is told which host it works for. It uses that only to look up how far the host was verified (hosts/conformance.js). */
export const forHost = (id, s, name) => (name === MCP_NAME && s.env ? { ...s.env, ORGTOMO_HOST: id } : s.env);
const cursorServer = (s, name) => (s.command ? clean({ command: s.command, args: s.args, env: forHost('cursor', s, name) }) : clean({ url: s.url, headers: s.headers }));
const antigravityServer = (s, name) => (s.command ? clean({ command: s.command, args: s.args, env: forHost('antigravity', s, name), timeoutSeconds: name === MCP_NAME ? TOOL_TIMEOUT_SEC : undefined }) : clean({ serverUrl: s.url, headers: s.headers }));
const codexServer = (s, name) => (s.command ? clean({ command: s.command, args: s.args, env: forHost('codex', s, name), tool_timeout_sec: name === MCP_NAME ? TOOL_TIMEOUT_SEC : undefined }) : clean({ url: s.url, http_headers: s.headers }));

/**
 * True when TOML text defines the MCP server `name` itself, in any of the ways TOML allows:
 * a `[mcp_servers.name]` table, a dotted key `mcp_servers.name.x = ...`, or a key under `[mcp_servers]`.
 */
function definesServer(text, name) {
  const key = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const q = `(?:"${key}"|'${key}'|${key})`; // bare, or in either kind of quotes
  if (new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${q}\\s*[\\].]`, 'm').test(text)) return true;
  if (new RegExp(`^\\s*mcp_servers\\s*\\.\\s*${q}\\s*[.=]`, 'm').test(text)) return true;
  if (new RegExp(`^\\s*mcp_servers\\s*=\\s*\\{[^\\n]*${q}\\s*=`, 'm').test(text)) return true;
  // Keys under a plain [mcp_servers] table: from that header to the next header.
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^\s*\[\s*mcp_servers\s*\]\s*(#.*)?$/.test(l));
  if (start < 0) return false;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^\s*\[/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).some((l) => new RegExp(`^\\s*${q}\\s*[.=]`).test(l));
}

/** `[mcp_servers.<name>]` tables for the Codex block. A name the user already defined is left to the user. */
function codexMcpLines(servers, text, notes) {
  const own = withoutBlock(text);
  const lines = [];
  for (const [name, s] of Object.entries(servers)) {
    if (definesServer(own, name)) { notes.push(`.codex/config.toml already defines the MCP server "${name}" outside the Orgtomo block. Yours was kept; Orgtomo did not add its own.`); continue; }
    if (lines.length) lines.push('');
    lines.push(tomlTable(`mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name)}`, codexServer(s, name)));
  }
  return lines;
}

/**
 * Merge our servers into a `{ mcpServers: {} }` file the user may also edit.
 * An entry is ours when it is the engine's server, when it is exactly what we
 * would write now, or when it points into .orgtomo (the browser folders we
 * add). Every other entry is the user's, also under one of our names: it is
 * kept and `kept` is told. Host off: a file without the engine's server was
 * never written by us and is left alone (undefined).
 */
function mcpDoc(doc, servers, shape, on, kept) {
  const mine = Object.fromEntries(Object.entries(servers).map(([k, s]) => [k, shape(s, k)]));
  const have = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers) ? doc.mcpServers : {};
  if (!on && !(MCP_NAME in have)) return undefined;
  const isOurs = (k, v) => k === MCP_NAME || (k in mine && (JSON.stringify(v) === JSON.stringify(mine[k]) || JSON.stringify(v).includes('.orgtomo')));
  const all = Object.fromEntries(Object.entries(have).filter(([k, v]) => !isOurs(k, v)));
  if (on) for (const [k, v] of Object.entries(mine)) { if (k in all) kept(k); else all[k] = v; }
  const out = { ...doc, mcpServers: all };
  return Object.keys(all).length || Object.keys(out).length > 1 ? out : null;
}

// ------------------------------------------------------------------ hook wiring per host
// Each file calls one command: `orgtomo hook --host <id>`. Shapes follow the vendor pages named in docs/HOSTS.md.

const ours = (command) => typeof command === 'string' && command.startsWith(HOOK_COMMAND);
const hookCommand = (id) => `${HOOK_COMMAND} ${id}`;

function codexHooks(doc, on) {
  const hooks = {};
  for (const [event, groups] of Object.entries(doc.hooks || {})) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; } // not a shape we know: the user's, untouched
    const kept = groups.map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !ours(h?.command)) } : g)).filter((g) => !Array.isArray(g?.hooks) || g.hooks.length);
    if (kept.length) hooks[event] = kept;
  }
  const out = on && !doc.description ? { description: HOOKS_NOTE, ...doc, hooks } : { ...doc, hooks };
  if (on) {
    hooks.PreToolUse = [...(hooks.PreToolUse || []), { matcher: 'Bash|apply_patch|mcp__.*', hooks: [{ type: 'command', command: hookCommand('codex'), timeout: 30, statusMessage: 'Orgtomo guard' }] }];
  } else if (out.description === HOOKS_NOTE) delete out.description;
  return Object.keys(hooks).length || Object.keys(out).length > 1 ? out : null;
}

function cursorHooks(doc, on) {
  const hooks = {};
  for (const [event, list] of Object.entries(doc.hooks || {})) {
    if (!Array.isArray(list)) { hooks[event] = list; continue; } // not a shape we know: the user's, untouched
    const kept = list.filter((h) => !ours(h?.command));
    if (kept.length) hooks[event] = kept;
  }
  // No matcher on preToolUse: a write tool with a name we do not know must not slip past. MCP calls
  // arrive a second time as beforeMCPExecution, the only event that names the server.
  if (on) for (const event of ['preToolUse', 'beforeMCPExecution']) hooks[event] = [...(hooks[event] || []), { command: hookCommand('cursor'), timeout: 30 }];
  const out = { version: 1, ...doc, hooks };
  return Object.keys(hooks).length || Object.keys(doc).some((k) => k !== 'version' && k !== 'hooks') ? out : null;
}

const copilotHooks = () => ({ version: 1, hooks: { preToolUse: [{ type: 'command', bash: hookCommand('copilot'), powershell: hookCommand('copilot'), timeoutSec: 30 }] } });

const ANTIGRAVITY_HOOK = 'orgtomo-guard';
function antigravityHooks(doc, on) {
  const out = { ...doc };
  delete out[ANTIGRAVITY_HOOK];
  if (on) out[ANTIGRAVITY_HOOK] = { PreToolUse: [{ matcher: 'run_command|write_file|edit_file|call_mcp_tool|mcp_.*', hooks: [{ type: 'command', command: hookCommand('antigravity'), timeout: 30 }] }] };
  return Object.keys(out).length ? out : null;
}

// ------------------------------------------------------------------ sync

/**
 * Write the files of every enabled host and take back the ones of hosts that
 * are switched off. Idempotent.
 * @param {string} root workspace root
 * @param {object} cfg configuration
 * @param {{roles: object[], skills: object[], assets: [string, string][], servers: object, written: string[], removed: string[], notes: string[]}} kit
 *   roles, skills and MCP servers as sync() built them, plus its result lists
 * @returns {{instructions: string}} workspace-relative path of the shared instruction file
 */
export function syncHosts(root, cfg, kit) {
  const { roles, skills, assets = [], servers, written, removed, notes } = kit;
  const hosts = enabledHosts(cfg);
  const on = (id) => hosts.includes(id);
  const others = hosts.filter((h) => h !== BASE_HOST);
  const at = (...parts) => path.join(root, ...parts);
  const relp = (file) => path.relative(root, file).split(path.sep).join('/');
  const isOurs = (file) => exists(file) && fs.statSync(file).isFile() && readText(file).includes(MARK);

  /** Write a generated text file. A file that exists without the marker belongs to the user. */
  const isDir = (file) => exists(file) && fs.statSync(file).isDirectory();
  const putMarked = (file, text, { quiet = false } = {}) => {
    if (isDir(file)) { if (!quiet) notes.push(`${relp(file)} is a folder, so the file of that name could not be written.`); return false; }
    if (exists(file)) {
      const cur = readText(file);
      if (cur === text) return true;
      if (!cur.includes(MARK)) { if (!quiet) notes.push(`${relp(file)} exists and was not generated by Orgtomo. It was left alone.`); return false; }
    }
    writeText(file, text);
    written.push(relp(file));
    return true;
  };
  const drop = (file) => { fs.rmSync(file); removed.push(relp(file)); for (let d = path.dirname(file); d.startsWith(root + path.sep) && !fs.readdirSync(d).length; d = path.dirname(d)) fs.rmdirSync(d); };
  /** Remove generated files under dir that are no longer wanted. */
  const prune = (dir, want) => { for (const f of listFiles(dir)) if (!want.has(f) && isOurs(path.join(dir, f))) drop(path.join(dir, f)); };
  /** One generated file per role in dir; `list` empty takes them all back. */
  const roleFiles = (dir, list, make) => {
    const want = new Set();
    for (const r of list) { const [name, text] = make(r); want.add(name); putMarked(path.join(dir, name), text); }
    prune(dir, want);
  };
  /**
   * Change a JSON file the user may also edit. `create` false: only touch a file that exists.
   * `change` returns the new content, null for "nothing is left", or undefined for "leave it alone".
   */
  const editJson = (file, create, change) => {
    if (isDir(file)) { if (create) notes.push(`${relp(file)} is a folder, so the file of that name could not be written.`); return; }
    if (!exists(file) && !create) return;
    const raw = exists(file) ? readText(file) : '';
    let doc = {};
    if (raw) { try { doc = JSON.parse(raw); } catch { if (create || raw.includes(HOOK_COMMAND)) notes.push(`${relp(file)} is not valid JSON. It was left alone. Fix it and run "orgtomo sync" again.`); return; } }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) { if (create) notes.push(`${relp(file)} does not hold a JSON object. It was left alone.`); return; }
    const next = change(doc, raw);
    if (next === undefined) return;
    if (next === null) { if (exists(file)) drop(file); return; }
    if (exists(file) && JSON.stringify(next) === JSON.stringify(doc)) return;
    writeText(file, `${JSON.stringify(next, null, 2)}\n`);
    written.push(relp(file));
  };

  // Instructions every host reads.
  const agentsMd = renderAgentsMd(cfg, { roles, skills, hosts });
  let instructions = 'AGENTS.md';
  if (putMarked(at('AGENTS.md'), agentsMd, { quiet: true })) { if (isOurs(at(FALLBACK_AGENTS_MD))) drop(at(FALLBACK_AGENTS_MD)); } else {
    instructions = FALLBACK_AGENTS_MD;
    putMarked(at(FALLBACK_AGENTS_MD), agentsMd);
    notes.push(`AGENTS.md exists and was not generated by Orgtomo. It was left alone. The Orgtomo rules are in ${FALLBACK_AGENTS_MD}: add one line to your AGENTS.md that tells agents to read that file.`);
  }

  // Skills in the open format, and a plain copy of every role, for all hosts that are not Claude Code.
  const skillsDir = at('.agents', 'skills');
  const wantSkills = new Set();
  for (const s of others.length ? skills : []) {
    wantSkills.add(`${s.name}/SKILL.md`);
    if (!putMarked(path.join(skillsDir, s.name, 'SKILL.md'), cleanSkill(s))) continue;
    for (const [f, text] of assets.filter(([f]) => f.startsWith(`${s.name}/`))) { if (!exists(path.join(skillsDir, f)) || readText(path.join(skillsDir, f)) !== text) { writeText(path.join(skillsDir, f), text); written.push(relp(path.join(skillsDir, f))); } }
  }
  prune(skillsDir, wantSkills);
  roleFiles(at('.orgtomo', 'hosts', 'roles'), others.length ? roles : [], (r) => [`${r.name}.md`, plainRole(r)]);

  /** MCP files: a server of the user's under one of our names stays the user's. */
  const mcpFile = (file, id, shape) => editJson(file, on(id), (doc) => mcpDoc(doc, servers, shape, on(id), (name) => notes.push(`${relp(file)} already defines the MCP server "${name}" in its own way. Yours was kept; Orgtomo did not add its own.`)));

  // Codex: TOML agents, MCP tables inside one marked block, hooks.json.
  roleFiles(at('.codex', 'agents'), on('codex') ? roles : [], (r) => [`${r.name}.toml`, codexRole(r)]);
  const codexToml = at('.codex', 'config.toml');
  if (isDir(codexToml)) { if (on('codex')) notes.push('.codex/config.toml is a folder, so the file of that name could not be written.'); } else if (on('codex') || exists(codexToml)) {
    const cur = exists(codexToml) ? readText(codexToml) : '';
    if (blockBroken(cur)) notes.push('.codex/config.toml: the two marker lines of the Orgtomo block are not one pair any more (a line is missing or doubled). The file was left alone. Delete the leftover marker lines and run "orgtomo sync" again.');
    else {
      const next = setBlock(cur, on('codex') ? codexMcpLines(servers, cur, notes) : []);
      if (next !== cur) { if (next) { writeText(codexToml, next); written.push(relp(codexToml)); } else drop(codexToml); }
    }
  }
  /** Hook files: when the host is off, a file without our command is not ours to touch. */
  const hookFile = (file, id, change, events = []) => editJson(file, on(id), (doc, raw) => {
    if (!on(id) && !raw.includes(HOOK_COMMAND)) return undefined;
    const odd = events.length && doc.hooks !== undefined && (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks) || events.some((e) => doc.hooks[e] !== undefined && !Array.isArray(doc.hooks[e])));
    if (odd) { notes.push(`${relp(file)} has a "hooks" part in a shape Orgtomo does not know. It was left alone, so ${HOSTS[id].label} has no Orgtomo hook.`); return undefined; }
    return change(doc, on(id));
  });
  hookFile(at('.codex', 'hooks.json'), 'codex', codexHooks, ['PreToolUse']);

  // Cursor (Agents Window): Markdown agents, mcp.json, hooks.json version 1.
  roleFiles(at('.cursor', 'agents'), on('cursor') ? roles : [], (r) => [`${r.name}.md`, mdRole(r)]);
  mcpFile(at('.cursor', 'mcp.json'), 'cursor', cursorServer);
  hookFile(at('.cursor', 'hooks.json'), 'cursor', cursorHooks, ['preToolUse', 'beforeMCPExecution']);

  // Copilot: agent profiles and its own hook file. Its MCP servers are in .mcp.json, which sync() writes.
  roleFiles(at('.github', 'agents'), on('copilot') ? roles : [], (r) => [`${r.name}.agent.md`, mdRole(r)]);
  const copilotFile = at('.github', 'hooks', 'orgtomo.json');
  const copilotOurs = exists(copilotFile) && readText(copilotFile).includes(HOOK_COMMAND);
  if (on('copilot')) {
    const text = `${JSON.stringify(copilotHooks(), null, 2)}\n`;
    if (exists(copilotFile) && !copilotOurs) notes.push(`${relp(copilotFile)} exists and was not generated by Orgtomo. It was left alone, so Copilot has no Orgtomo hook.`);
    else if (!exists(copilotFile) || readText(copilotFile) !== text) { writeText(copilotFile, text); written.push(relp(copilotFile)); }
  } else if (copilotOurs) drop(copilotFile);

  // Antigravity: everything lives in .agents/.
  roleFiles(at('.agents', 'agents'), on('antigravity') ? roles : [], (r) => [`${r.name}.md`, mdRole(r)]);
  mcpFile(at('.agents', 'mcp_config.json'), 'antigravity', antigravityServer);
  hookFile(at('.agents', 'hooks.json'), 'antigravity', antigravityHooks);

  return { instructions };
}
