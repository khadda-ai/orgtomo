// Hosts: the files written for each coding tool, the hook adapter and the MCP
// server. Every payload here is a fixture built from the vendor's documented
// shape. None of this proves that a real host behaves the same way.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, HERE } from './helpers.mjs';
import { loadConfig, validateConfig, setConfigValue } from '../engine/lib/config.js';
import { sync } from '../engine/lib/sync.js';
import { doctor } from '../engine/lib/doctor.js';
import { HOSTS, HOST_IDS, MARK, DOCS_ONLY, BASE_HOST_STATUS, enabledHosts, changeHosts, hostsStatus, hostAbove } from '../engine/lib/hosts/index.js';
import { HUMAN_ACTIONS } from '../engine/lib/human-actions.js';
import { BLOCK_START, BLOCK_END } from '../engine/lib/hosts/toml.js';
import { run, decide, patchCalls } from '../engine/lib/hosts/hook-adapter.js';
import { TOOLS, cliArgs, toolPage } from '../engine/lib/mcp-server.js';
import * as T from '../engine/lib/ticket.js';

const ws = makeWorkspace();
const { root } = ws;
test.after(() => cleanup(ws));
const CLI = path.join(HERE, '..', 'engine', 'cli.js');
const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;
const OTHERS = HOST_IDS.filter((h) => h !== 'claude-code');
const at = (...p) => path.join(root, ...p);
const read = (...p) => fs.readFileSync(at(...p), 'utf8');
const json = (...p) => JSON.parse(read(...p));
const has = (...p) => fs.existsSync(at(...p));
const count = (text, part) => text.split(part).length - 1;
const frontmatter = (text) => /^---\n([\s\S]*?)\n---\n/.exec(text)[1].split('\n').map((l) => l.slice(0, l.indexOf(':')));
const cli = (args, { input, cwd = root, env = {} } = {}) => spawnSync('node', [CLI, ...args], { encoding: 'utf8', cwd, input, env: { ...process.env, ORGTOMO_WORKSPACE: root, ...env } });

T.openTicket(root, ws.cfg, { key: 'HST-1' });
T.importTicket(root, ws.cfg, 'HST-1', { title: 'Hosts test ticket', type: 'feature', description: 'd', acceptance_criteria: [{ id: 'AC1', text: 'works' }], source: { tool: 'test', fetched_at: '2026-11-19T10:00:00Z' } });

test('config: hosts is a checked list, and a workspace without the key still works', () => {
  assert.deepEqual(loadConfig(root).features.hosts, ['claude-code'], 'the default');
  const file = at('orgtomo.config', 'features.yaml');
  const saved = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, 'lite_path: true\n'); // a workspace made before hosts existed
  const old = loadConfig(root);
  assert.deepEqual(old.features.hosts, ['claude-code']);
  assert.deepEqual(validateConfig(old).errors, []);
  assert.deepEqual(enabledHosts(old), ['claude-code']);
  fs.writeFileSync(file, saved);

  let c = loadConfig(root);
  c.features.hosts = ['claude-code', 'vim'];
  const errors = validateConfig(c).errors.join('\n');
  assert.match(errors, /unknown host "vim"/);
  for (const id of HOST_IDS) assert.ok(errors.includes(id), `the error lists ${id}`);
  c.features.hosts = 'codex';
  assert.match(validateConfig(c).errors.join('\n'), /hosts must be a list/);
  assert.throws(() => setConfigValue(root, 'features', 'hosts', ['claude-code', 'emacs']), /unknown host "emacs"[\s\S]*codex/);
  assert.deepEqual(loadConfig(root).features.hosts, ['claude-code'], 'a refused value is not saved');

  assert.deepEqual(changeHosts(c = loadConfig(root), 'add', 'codex'), ['claude-code', 'codex']);
  assert.throws(() => changeHosts(c, 'add', 'vim'), /Unknown host "vim". Valid ids: claude-code, codex, cursor, copilot, antigravity/);
  assert.throws(() => changeHosts(c, 'remove', 'claude-code'), /cannot be removed/);
  assert.deepEqual([HOSTS['claude-code'].tier, HOSTS.codex.tier, HOSTS.cursor.tier, HOSTS.copilot.tier], ['full', 'full', 'partial', 'partial']);
  assert.deepEqual(HOSTS.cursor.cli, ['cursor-agent', 'grok']);
});

test('sync with Claude Code only: AGENTS.md is short, CLAUDE.md imports it, nothing of other hosts appears', () => {
  sync(root, loadConfig(root));
  const agents = read('AGENTS.md');
  assert.ok(agents.includes(MARK));
  assert.ok(agents.split('\n').length < 120, `AGENTS.md has ${agents.split('\n').length} lines`);
  for (const part of ['orgtomo next <KEY>', 'Never call `sf` directly', 'Production is read-only', 'A human deploys', 'Every claim needs evidence', 'tomo-lead', 'builder', 'orgtomo-core-rules', 'vault/']) assert.ok(agents.includes(part), part);
  assert.ok(agents.includes('.claude/agents/<role>.md') && !agents.includes('.codex/'), 'only enabled hosts are named');
  const claude = read('CLAUDE.md');
  assert.ok(claude.startsWith('<!-- orgtomo -->') && claude.includes('@AGENTS.md') && claude.includes('orgtomo start'));
  assert.ok(claude.split('\n').length < 15);
  assert.deepEqual(Object.keys(json('.mcp.json').mcpServers).sort(), ['atlassian', 'playwright'], 'Claude Code calls the engine through Bash');
  for (const d of ['.agents', '.codex', '.cursor', '.github', '.orgtomo/hosts']) assert.ok(!has(d), `${d} is not written`);
});

test('sync writes the files of every enabled host, each with a marker', () => {
  const cfg = setConfigValue(root, 'features', 'hosts', HOST_IDS);
  const r = sync(root, cfg);
  assert.deepEqual(r.notes, []);
  for (const id of HOST_IDS) for (const f of HOSTS[id].files) assert.ok(has(f.path), `${id}: ${f.path}`);

  // Instructions.
  const agents = read('AGENTS.md');
  assert.ok(agents.split('\n').length < 120);
  for (const p of ['.codex/agents/<role>.toml', '.cursor/agents/<role>.md', '.github/agents/<role>.agent.md', '.agents/agents/<role>.md', '.orgtomo/hosts/roles/<role>.md']) assert.ok(agents.includes(p), p);

  // Skills in the open format: frontmatter is exactly name and description, the name is the folder, the body is untouched.
  const skills = fs.readdirSync(at('.agents', 'skills'));
  assert.deepEqual(skills.sort(), fs.readdirSync(at('.claude', 'skills')).sort());
  for (const name of skills) {
    const text = read('.agents', 'skills', name, 'SKILL.md');
    assert.deepEqual(frontmatter(text), ['name', 'description'], name);
    assert.ok(text.startsWith(`---\nname: ${name}\n`) && text.includes(MARK), name);
    const body = (t) => t.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/^<!-- Generated by "orgtomo sync"\. Change orgtomo\.config, not this file\. -->\n/, '');
    assert.equal(body(text), body(read('.claude', 'skills', name, 'SKILL.md')), `${name}: body unchanged`);
  }
  assert.ok(read('.claude', 'skills', 'orgtomo-build', 'SKILL.md').includes('user-invocable: false'), 'the Claude Code copy keeps its own fields');

  // Role files: same instructions everywhere, no Claude-only frontmatter.
  const plain = read('.orgtomo', 'hosts', 'roles', 'builder.md');
  assert.ok(plain.includes(MARK) && plain.includes('# You are the Builder') && plain.includes('actor: "builder"') && !plain.includes('{{'));
  for (const f of ['.cursor/agents/builder.md', '.github/agents/builder.agent.md', '.agents/agents/builder.md']) {
    const text = read(f);
    assert.deepEqual(frontmatter(text), ['name', 'description'], f);
    assert.ok(text.includes(MARK) && text.includes('# You are the Builder') && !/^(tools|model|effort|maxTurns):/m.test(text), f);
  }
  const toml = read('.codex', 'agents', 'tomo-lead.toml');
  assert.ok(toml.includes(MARK));
  assert.match(toml, /^name = "tomo_lead"\ndescription = ".+"\ndeveloper_instructions = """\n[\s\S]+\n"""\n$/m);
  assert.ok(toml.includes('# You are Tomo Lead'));
  assert.ok(!has('.codex', 'agents', 'notetaker.toml'), 'an agent that is off gets no role file');

  // The engine's MCP server, in each host's own file and shape.
  const started = (s) => s.command === process.execPath && s.args.at(-1) === 'mcp' && s.env.ORGTOMO_WORKSPACE === root;
  assert.ok(started(json('.cursor', 'mcp.json').mcpServers.orgtomo));
  assert.deepEqual(json('.cursor', 'mcp.json').mcpServers.atlassian, { url: 'https://mcp.atlassian.com/v2/mcp' });
  const agy = json('.agents', 'mcp_config.json').mcpServers;
  assert.ok(started(agy.orgtomo) && agy.orgtomo.timeoutSeconds === 600);
  assert.deepEqual(agy.atlassian, { serverUrl: 'https://mcp.atlassian.com/v2/mcp' });
  const shared = json('.mcp.json').mcpServers;
  assert.ok(started(shared.orgtomo) && shared.orgtomo.type === 'stdio' && shared.playwright.type === 'stdio' && shared.atlassian.type === 'http');
  const codex = read('.codex', 'config.toml');
  assert.ok(codex.startsWith(BLOCK_START) && codex.trimEnd().endsWith(BLOCK_END));
  for (const table of ['[mcp_servers.orgtomo]', '[mcp_servers.atlassian]', '[mcp_servers.playwright]']) assert.equal(count(codex, table), 1, table);
  assert.ok(codex.includes(`command = ${JSON.stringify(process.execPath)}`) && codex.includes('tool_timeout_sec = 600') && codex.includes('url = "https://mcp.atlassian.com/v2/mcp"'));

  // Hook wiring: one command per host.
  assert.deepEqual(json('.codex', 'hooks.json').hooks.PreToolUse, [{ matcher: 'Bash|apply_patch|mcp__.*', hooks: [{ type: 'command', command: 'orgtomo hook --host codex', timeout: 30, statusMessage: 'Orgtomo guard' }] }]);
  assert.ok(json('.codex', 'hooks.json').description.includes(MARK));
  assert.deepEqual(json('.cursor', 'hooks.json'), { version: 1, hooks: { preToolUse: [{ command: 'orgtomo hook --host cursor', timeout: 30 }], beforeMCPExecution: [{ command: 'orgtomo hook --host cursor', timeout: 30 }] } });
  assert.deepEqual(json('.github', 'hooks', 'orgtomo.json'), { version: 1, hooks: { preToolUse: [{ type: 'command', bash: 'orgtomo hook --host copilot', powershell: 'orgtomo hook --host copilot', timeoutSec: 30 }] } });
  assert.equal(json('.agents', 'hooks.json')['orgtomo-guard'].PreToolUse[0].hooks[0].command, 'orgtomo hook --host antigravity');

  assert.deepEqual(sync(root, cfg).written, [], 'a second sync writes nothing');
});

test('status and doctor say honestly what was tested', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-bin-'));
  for (const name of ['codex', 'grok']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
  const st = hostsStatus(root, loadConfig(root), { PATH: bin });
  const by = Object.fromEntries(st.hosts.map((h) => [h.id, h]));
  assert.deepEqual(st.hosts.map((h) => h.id), HOST_IDS);
  assert.deepEqual([by.codex.cli.found, by.cursor.cli.found, by.copilot.cli.found, by.antigravity.cli.found], ['codex', 'grok', null, null]);
  assert.equal(st.orgtomo_on_path, false);
  assert.equal(by['claude-code'].tested, BASE_HOST_STATUS);
  for (const id of OTHERS) {
    assert.equal(by[id].tested, DOCS_ONLY, id);
    assert.deepEqual(by[id].files.missing, [], id);
    assert.ok(by[id].limits.length && by[id].headless, id);
  }
  assert.match(DOCS_ONLY, /documentation.*fixture tests.*Not yet run on the real host/);
  // Claude Code: tested offline, and no sentence says that a session was run
  assert.match(BASE_HOST_STATUS, /generated and tested offline\. No real session is on record\..*docs\/VERIFICATION\.md/);
  assert.match(st.note, /^No host was run in a real session for this release\. Claude Code: /);
  assert.ok(st.note.includes(BASE_HOST_STATUS) && st.note.includes(DOCS_ONLY));
  assert.doesNotMatch(st.note, /Only Claude Code has been run/);
  fs.rmSync(bin, { recursive: true, force: true });

  const checks = doctor(root).checks;
  for (const id of OTHERS) assert.ok(checks.find((c) => c.id === `host:${id}`).message.includes(DOCS_ONLY), id);
  assert.ok(checks.find((c) => c.id === 'host:claude-code').message.includes(BASE_HOST_STATUS));
  fs.rmSync(at('.cursor', 'hooks.json'));
  assert.deepEqual(hostsStatus(root, loadConfig(root)).hosts.find((h) => h.id === 'cursor').files.missing, ['.cursor/hooks.json']);
  sync(root, loadConfig(root));

  const listed = JSON.parse(cli(['hosts']).stdout);
  assert.deepEqual(listed.enabled, HOST_IDS);
  const refused = cli(['hosts', 'add', 'codex']);
  assert.equal(refused.status, 2);
  assert.equal(JSON.parse(refused.stderr).code, 'HUMAN_ONLY', 'hosts are changed by the human');
});

test('hosts, doctor and eval hosts give one answer about every host: the level, and whether a real run is on record', () => {
  // Sentences that say a host was run for real. "Not yet run on the real host" and "no real run recorded" say the opposite.
  const realRunClaims = (text) => String(text).split(/(?<=[.;])\s+/).filter((x) => /\breal (host|client|session|run)\b/i.test(x) && !/\b(no|not|never|nothing|nobody)\b/i.test(x) && !/recorded by a person/i.test(x));
  // the reader of sentences finds a claim when there is one (these two were printed by 0.3)
  assert.equal(realRunClaims('Claude Code: tier full; generated files are in place. Run on the real host. In this workspace: "generated" (no real run recorded here).').length, 1);
  assert.equal(realRunClaims(`Only Claude Code has been run on the real host. Every other host: ${DOCS_ONLY}`).length, 1);
  assert.deepEqual(realRunClaims(DOCS_ONLY), []);

  const three = () => ({ hosts: JSON.parse(cli(['hosts']).stdout), doctor: JSON.parse(cli(['doctor']).stdout), evals: JSON.parse(cli(['eval', 'hosts']).stdout) });
  const compare = (a, want) => {
    assert.deepEqual(a.evals.hosts.map((e) => e.host), HOST_IDS);
    for (const id of HOST_IDS) {
      const e = a.evals.hosts.find((x) => x.host === id);
      const h = a.hosts.hosts.find((x) => x.id === id);
      const d = a.doctor.checks.find((c) => c.id === `host:${id}`).message;
      assert.deepEqual([e.level, e.verified], want[id], id);
      // one level
      assert.equal(h.conformance.level, e.level, `${id}: hosts and eval hosts name the same level`);
      assert.ok(d.includes(`In this workspace: "${e.level}"`), `${id}: doctor names the same level: ${d}`);
      // one answer to "is a real run on record"
      assert.equal(Boolean(h.conformance.verified), e.verified, id);
      assert.equal(/recorded by a person/.test(d), e.verified, `${id}: ${d}`);
      assert.equal(/no real run recorded here/.test(d), !e.verified, `${id}: ${d}`);
      // and where none is on record, no sentence of any of the three says that there was one
      if (!e.verified) for (const text of [h.tested, d, e.note]) assert.deepEqual(realRunClaims(text), [], `${id}: ${text}`);
    }
    if (!a.evals.verified.length) assert.deepEqual(realRunClaims(a.hosts.note), [], a.hosts.note);
  };
  // nothing recorded: every host is "generated", Claude Code included
  compare(three(), Object.fromEntries(HOST_IDS.map((id) => [id, ['generated', false]])));
  // a person records what they saw for one host: all three move together, and only for that host
  const cfg = loadConfig(root);
  HUMAN_ACTIONS['host-verified'](root, cfg, ['codex', 'client-connected', 'build=codex-cli 1.2.3', 'command=codex', 'checks=install,instructions,mcp-handshake'], { source: 'terminal' });
  try {
    compare(three(), { ...Object.fromEntries(HOST_IDS.map((id) => [id, ['generated', false]])), codex: ['client-connected', true] });
  } finally { HUMAN_ACTIONS['host-verified'](root, cfg, ['codex', 'withdraw', 'the', 'check', 'of', 'this', 'test', 'is', 'over'], { source: 'terminal' }); }
  compare(three(), Object.fromEntries(HOST_IDS.map((id) => [id, ['generated', false]])));
});

test('sync replaces only what is its own', () => {
  const cfg = loadConfig(root);
  // Codex: the marked block is replaced, not repeated; the rest of the file stays.
  const file = at('.codex', 'config.toml');
  const mine = '# my own settings\nmodel = "some-model"\n\n[profiles.fast]\nmodel_reasoning_effort = "low"\n\n';
  fs.writeFileSync(file, mine + fs.readFileSync(file, 'utf8').replace('tool_timeout_sec = 600', 'tool_timeout_sec = 1') + '\n[mcp_servers.mine]\ncommand = "my-server"\n');
  assert.ok(sync(root, cfg).written.includes('.codex/config.toml'));
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.startsWith(mine) && text.endsWith('[mcp_servers.mine]\ncommand = "my-server"\n'), 'foreign content survives');
  assert.deepEqual([count(text, BLOCK_START), count(text, BLOCK_END), count(text, '[mcp_servers.orgtomo]')], [1, 1, 1]);
  assert.ok(text.includes('tool_timeout_sec = 600') && !text.includes('tool_timeout_sec = 1\n'));
  assert.deepEqual(sync(root, cfg).written, []);
  // A server the user defined under the same name is the user's.
  fs.writeFileSync(file, `[mcp_servers.playwright]\ncommand = "my-playwright"\n\n${text}`);
  const r = sync(root, cfg);
  assert.match(r.notes.join('\n'), /already defines the MCP server "playwright"/);
  assert.equal(count(fs.readFileSync(file, 'utf8'), '[mcp_servers.playwright]'), 1);

  // A text file the user wrote (no marker) is never overwritten.
  fs.writeFileSync(at('.cursor', 'agents', 'builder.md'), '# my own builder notes\n');
  fs.writeFileSync(at('AGENTS.md'), '# Our team rules\n');
  const kept = sync(root, cfg);
  assert.equal(read('.cursor', 'agents', 'builder.md'), '# my own builder notes\n');
  assert.equal(read('AGENTS.md'), '# Our team rules\n');
  assert.match(kept.notes.join('\n'), /\.cursor\/agents\/builder\.md exists and was not generated by Orgtomo/);
  assert.match(kept.notes.join('\n'), /AGENTS\.md exists and was not generated by Orgtomo/);
  assert.ok(read('.orgtomo', 'hosts', 'AGENTS.orgtomo.md').includes('Golden rules'), 'the rules are still written, next to it');
  assert.ok(read('CLAUDE.md').includes('@.orgtomo/hosts/AGENTS.orgtomo.md'));
  fs.rmSync(at('AGENTS.md'));
  fs.rmSync(at('.cursor', 'agents', 'builder.md'));
  sync(root, cfg);
  assert.ok(read('AGENTS.md').includes(MARK) && !has('.orgtomo', 'hosts', 'AGENTS.orgtomo.md') && read('CLAUDE.md').includes('@AGENTS.md'));
  assert.ok(read('.cursor', 'agents', 'builder.md').includes(MARK));

  // A marker line that lost its partner: the file is left alone, with a note.
  const whole = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, whole.replace(`${BLOCK_END}\n`, ''));
  const broken = sync(root, cfg);
  assert.match(broken.notes.join('\n'), /marker lines of the Orgtomo block are not one pair/);
  assert.equal(fs.readFileSync(file, 'utf8'), whole.replace(`${BLOCK_END}\n`, ''), 'nothing was added or cut');
  fs.writeFileSync(file, whole);

  // JSON files are shared: the user's hooks and servers stay, ours appear once.
  const cursor = json('.cursor', 'hooks.json');
  cursor.hooks.afterFileEdit = [{ command: '.cursor/hooks/format.sh' }];
  cursor.hooks.preToolUse.unshift({ command: '.cursor/hooks/mine.sh', matcher: 'Shell' });
  fs.writeFileSync(at('.cursor', 'hooks.json'), JSON.stringify(cursor));
  fs.writeFileSync(at('.agents', 'hooks.json'), JSON.stringify({ 'my-linter': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] }, ...json('.agents', 'hooks.json') }));
  const servers = json('.cursor', 'mcp.json');
  servers.mcpServers['my-db'] = { command: 'my-db-server' };
  servers.mcpServers.granola = { url: 'https://my-own.example.com/mcp' }; // one of our names, not generated now
  servers.mcpServers.playwright = { command: 'npx', args: ['my-own-playwright'] }; // one of our names, the user's own entry
  fs.writeFileSync(at('.cursor', 'mcp.json'), JSON.stringify(servers));
  assert.match(sync(root, cfg).notes.join('\n'), /\.cursor\/mcp\.json already defines the MCP server "playwright" in its own way/);
  sync(root, cfg);
  assert.deepEqual([json('.cursor', 'mcp.json').mcpServers.granola, json('.cursor', 'mcp.json').mcpServers.playwright], [{ url: 'https://my-own.example.com/mcp' }, { command: 'npx', args: ['my-own-playwright'] }]);
  assert.ok(json('.cursor', 'mcp.json').mcpServers.orgtomo && json('.cursor', 'mcp.json').mcpServers.atlassian);
  const after = json('.cursor', 'hooks.json').hooks;
  assert.deepEqual(after.afterFileEdit, [{ command: '.cursor/hooks/format.sh' }]);
  assert.deepEqual(after.preToolUse, [{ command: '.cursor/hooks/mine.sh', matcher: 'Shell' }, { command: 'orgtomo hook --host cursor', timeout: 30 }]);
  assert.deepEqual(Object.keys(json('.agents', 'hooks.json')).sort(), ['my-linter', 'orgtomo-guard']);
  assert.deepEqual(json('.cursor', 'mcp.json').mcpServers['my-db'], { command: 'my-db-server' });
});

// ------------------------------------------------------------------ hook adapter

const PROD_DELETE = 'sf data delete record --sobject Account --record-id 001000000000001AAA --target-org t-prod';
/** One before-tool payload per host and kind, in the shape the vendor documents. */
const PAYLOADS = {
  codex: (() => {
    const base = { session_id: 's-1', transcript_path: null, cwd: root, hook_event_name: 'PreToolUse', model: 'test-model', permission_mode: 'default', turn_id: 't-1', tool_use_id: 'u-1' };
    return {
      shell: (command) => ({ ...base, tool_name: 'Bash', tool_input: { command } }),
      write: (file, content) => ({ ...base, tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Add File: ${file}\n${content.split('\n').map((l) => `+${l}`).join('\n')}\n*** End Patch\n` } }),
      mcp: (server, tool, args) => ({ ...base, tool_name: `mcp__${server}__${tool}`, tool_input: args }),
    };
  })(),
  cursor: (() => {
    const base = { conversation_id: 'c-1', generation_id: 'g-1', model: 'test-model', cursor_version: '3.0.0', workspace_roots: [root], user_email: 'ACCOUNT-ADDRESS-VALUE', transcript_path: null };
    return {
      shell: (command) => ({ ...base, hook_event_name: 'preToolUse', tool_name: 'Shell', tool_input: { command, working_directory: root }, tool_use_id: 'u-1', cwd: root }),
      write: (file, content) => ({ ...base, hook_event_name: 'preToolUse', tool_name: 'Write', tool_input: { file_path: file, content }, tool_use_id: 'u-2', cwd: root }),
      mcp: (server, tool, args) => ({ ...base, hook_event_name: 'beforeMCPExecution', tool_name: tool, tool_input: JSON.stringify(args), mcp_server_name: server, command: 'node server.js' }),
    };
  })(),
  copilot: (() => {
    const base = { sessionId: 's-1', timestamp: 1704614400000, cwd: root };
    return {
      shell: (command) => ({ ...base, toolName: 'bash', toolArgs: JSON.stringify({ command }) }),
      write: (file, content) => ({ ...base, toolName: 'create', toolArgs: JSON.stringify({ path: file, file_text: content }) }),
      mcp: (server, tool, args) => ({ ...base, toolName: `${server}-${tool}`, toolArgs: args }),
    };
  })(),
  antigravity: (() => {
    const base = { stepIdx: 19, hookEventName: 'PreToolUse', cwd: root, conversationId: 'ec33ebf9-0cba-4100-8142-c61503f6c587', workspacePaths: [root], modelName: 'test-model' };
    return {
      shell: (command) => ({ ...base, toolCall: { id: 'toolu_01', name: 'run_command', args: { CommandLine: command, WaitMsBeforeAsync: 5000 } } }),
      write: (file, content) => ({ ...base, toolCall: { id: 'toolu_02', name: 'write_file', args: { Path: file, Content: content, Overwrite: true } } }),
      mcp: (server, tool, args) => ({ ...base, toolCall: { id: 'toolu_03', name: 'call_mcp_tool', args: { ServerName: server, ToolName: tool, Arguments: args } } }),
    };
  })(),
};
/** What each host must read on stdout for a deny and for an allow. */
const DENIED = {
  codex: (o) => o.hookSpecificOutput.hookEventName === 'PreToolUse' && o.hookSpecificOutput.permissionDecision === 'deny' && o.hookSpecificOutput.permissionDecisionReason,
  cursor: (o) => o.permission === 'deny' && o.agent_message && o.user_message,
  copilot: (o) => o.permissionDecision === 'deny' && o.permissionDecisionReason,
  antigravity: (o) => o.decision === 'deny' && o.reason,
};
const ALLOWED = { codex: '', cursor: '{"permission":"allow"}', copilot: '', antigravity: '{"decision":"allow"}' };

test('hook adapter: one command per host, allow and deny in the host\'s own format', () => {
  assert.deepEqual(OTHERS.map((id) => HOSTS[id].hook.deny_exit), [2, 2, 2, 0], 'exit 2 where the vendor documents it; Antigravity documents JSON only');
  for (const id of OTHERS) {
    const hook = (payload) => cli(['hook', '--host', id], { input: JSON.stringify(payload) });
    const deny = hook(PAYLOADS[id].shell(PROD_DELETE));
    assert.equal(deny.status, HOSTS[id].hook.deny_exit, `${id}: exit code of a deny`);
    const reason = DENIED[id](JSON.parse(deny.stdout));
    assert.match(String(reason), /production/, `${id}: the answer carries the reason`);
    assert.match(deny.stderr, /production/, `${id}: the reason is on stderr too`);
    assert.equal(deny.stdout.trim().split('\n').length, 1, `${id}: one JSON line`);

    const allow = hook(PAYLOADS[id].shell('ls -la'));
    assert.equal(allow.status, 0, `${id}: allow`);
    assert.equal(allow.stdout.trim(), ALLOWED[id], `${id}: allow output`);
    assert.equal(allow.stderr, '');
  }
});

test('hook adapter: a shell tool under a name the adapter does not know is still judged', () => {
  const PROD_DEPLOY = 'sf project deploy start --target-org t-prod';
  const renamed = {
    codex: (c) => ({ ...PAYLOADS.codex.shell(c), tool_name: 'exec_command' }),
    cursor: (c) => ({ ...PAYLOADS.cursor.shell(c), tool_name: 'Terminal' }),
    copilot: (c) => ({ ...PAYLOADS.copilot.shell(c), toolName: 'run_in_terminal' }),
    antigravity: (c) => { const p = PAYLOADS.antigravity.shell(c); return { ...p, toolCall: { ...p.toolCall, name: 'shell', args: { command: c } } }; },
  };
  for (const id of OTHERS) {
    assert.equal(decide(id, renamed[id](PROD_DEPLOY), { cwd: root }).deny, true, `${id}: a production deploy is denied whatever the tool is called`);
    assert.equal(decide(id, renamed[id]('ls -la'), { cwd: root }).deny, false, `${id}: a harmless command still passes`);
  }
});

test('hook adapter: the same guards on every host, and tool input is never rewritten', () => {
  for (const id of OTHERS) {
    const P = PAYLOADS[id];
    const denied = (payload, re, what) => { const d = decide(id, payload, { cwd: root }); assert.equal(d.deny, true, `${id}: ${what}`); assert.match(d.reason, re, `${id}: ${what}`); };
    const allowed = (payload, what) => assert.deepEqual(decide(id, payload, { cwd: root }), { deny: false }, `${id}: ${what}`);
    denied(P.shell(PROD_DELETE), /production/, 'raw sf against production');
    denied(P.shell('sf org login web'), /human step/, 'login');
    denied(P.shell('orgtomo human approve HST-1'), /human action/, 'a human verb');
    denied(P.shell('orgtomo hosts add codex'), /human action/, 'changing hosts');
    denied(P.shell('ORGTOMO_ACTOR=builder orgtomo submit HST-1 build'), /set by the engine/, 'a made-up identity');
    denied(P.write(at('orgtomo.config', 'safety.yaml'), 'email_mode: allowlist_only'), /protected/, 'configuration');
    denied(P.write(at('.codex', 'hooks.json'), '{}'), /protected/, 'a host hook file');
    denied(P.shell('node -e "require(\'fs\').rmSync(\'.cursor/hooks.json\')"'), /written only by the engine or the human/, 'a host hook file, through a script');
    denied(P.write(at('AGENTS.md'), '# new rules'), /protected/, 'the shared instructions');
    denied(P.mcp('atlassian', 'addCommentToJiraIssue', { body: 'hi' }), /not granted|read-only/, 'a tracker write');
    allowed(P.shell('ls -la'), 'a read');
    allowed(P.write(at('vault', 'tickets', 'HST-1', 'work', 'notes.md'), 'a note'), 'a work file in the ticket folder');
    allowed(P.mcp('atlassian', 'getJiraIssue', { issueIdOrKey: 'HST-1' }), 'a tracker read');
    allowed(P.mcp('orgtomo', 'orgtomo_next', { ticket: 'HST-1' }), 'the engine\'s own MCP server');
    const next = run(id, JSON.stringify(P.shell('orgtomo next HST-1')), { cwd: root });
    assert.deepEqual([next.code, next.stdout, next.stderr], [0, ALLOWED[id], ''], `${id}: an engine command passes and nothing is rewritten`);
    assert.ok(!next.stdout.includes('ORGTOMO_ACTOR'));
  }
});

test('hook adapter: details of single hosts', () => {
  // Codex: a patch names its files; every file is judged.
  const patch = '*** Begin Patch\n*** Update File: vault/tickets/HST-1/work/a.md\n@@\n-old\n+new\n*** Delete File: orgtomo.config/orgs.yaml\n*** End Patch\n';
  assert.deepEqual(patchCalls(patch).map((c) => [c.tool_name, c.tool_input.file_path]), [['Edit', 'vault/tickets/HST-1/work/a.md'], ['Write', 'orgtomo.config/orgs.yaml']]);
  const codex = { session_id: 's', cwd: root, hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch } };
  assert.match(decide('codex', codex, { cwd: root }).reason, /orgtomo\.config\/orgs\.yaml.*protected/);
  assert.deepEqual(decide('codex', { ...codex, hook_event_name: 'PostToolUse' }, { cwd: root }), { deny: false }, 'other events pass');
  assert.deepEqual(decide('codex', { ...codex, tool_name: 'update_plan', tool_input: {} }, { cwd: root }), { deny: false }, 'tools that are not guarded pass');
  // A command sent as a list of words keeps its words: a shell that runs a script is judged by the script.
  const words = (command) => ({ ...codex, tool_name: 'Bash', tool_input: { command } });
  assert.match(decide('codex', words(['bash', '-lc', PROD_DELETE]), { cwd: root }).reason, /production/);
  assert.match(decide('codex', words(PROD_DELETE.split(' ')), { cwd: root }).reason, /production/);
  assert.match(decide('codex', words(['env', 'bash', '-c', 'rm -rf vault']), { cwd: root }).reason, /Recursive delete/);
  assert.deepEqual(decide('codex', words(['ls', '-la', 'my folder']), { cwd: root }), { deny: false });
  // A relative path means "from the folder the tool runs in", on every host.
  assert.match(decide('codex', { ...codex, cwd: at('orgtomo.config'), tool_input: { command: '*** Begin Patch\n*** Update File: safety.yaml\n@@\n-a\n+b\n*** End Patch\n' } }, { cwd: root }).reason, /protected/);
  assert.match(decide('copilot', { sessionId: 's', cwd: at('.codex'), toolName: 'create', toolArgs: { path: 'hooks.json', file_text: '{}' } }, { cwd: root }).reason, /protected/);
  assert.equal(decide('cursor', { hook_event_name: 'preToolUse', tool_name: 'Shell', tool_input: { command: 'echo x > safety.yaml', working_directory: at('orgtomo.config') }, cwd: root }, { cwd: root }).deny, true);
  assert.equal(decide('antigravity', { hookEventName: 'PreToolUse', cwd: at('orgtomo.config'), toolCall: { name: 'write_file', args: { Path: 'orgs.yaml', Content: 'x' } } }, { cwd: root }).deny, true);
  // A patch that comes through the shell is read like a patch.
  assert.match(decide('codex', words("apply_patch <<'EOF'\n*** Begin Patch\n  *** Update File: orgtomo.config/safety.yaml\n@@\n-a\n+b\n*** End Patch\nEOF"), { cwd: root }).reason, /protected/);
  // A folder that holds a host's hook file cannot be moved away or deleted in one piece, in any letter case.
  for (const command of ['rm -rf .cursor', 'mv .agents .agents.off', 'find .codex -delete', 'rm -rf .github']) assert.equal(decide('codex', words(command), { cwd: root }).deny, true, command);
  assert.equal(decide('codex', PAYLOADS.codex.write(at('.Codex', 'hooks.json'), '{}'), { cwd: root }).deny, true);
  assert.deepEqual(decide('codex', words('ls -la .cursor .agents'), { cwd: root }), { deny: false }, 'reading them is fine');
  // A host that names the agent is judged as that one role: the Lead writes nothing.
  const leadWrite = { ...PAYLOADS.codex.write(at('vault', 'tickets', 'HST-1', 'work', 'x.md'), 'x'), agent_type: 'tomo-lead' };
  assert.match(decide('codex', leadWrite, { cwd: root }).reason, /The Lead does not write files/);
  // Cursor: the shell event of its own, and an MCP call seen without a server name.
  assert.equal(decide('cursor', { hook_event_name: 'beforeShellExecution', command: PROD_DELETE, cwd: root, sandbox: false }, { cwd: root }).deny, true);
  assert.deepEqual(decide('cursor', { hook_event_name: 'preToolUse', tool_name: 'MCP:addCommentToJiraIssue', tool_input: {}, cwd: root }, { cwd: root }), { deny: false }, 'judged at beforeMCPExecution, where the server is named');
  // A write tool under a name we do not know is still seen as a write; a read is not.
  assert.equal(decide('cursor', { hook_event_name: 'preToolUse', tool_name: 'SomeNewEditTool', tool_input: { path: 'orgtomo.config/orgs.yaml', new_string: 'x' }, cwd: root }, { cwd: root }).deny, true);
  assert.deepEqual(decide('cursor', { hook_event_name: 'preToolUse', tool_name: 'Read', tool_input: { path: 'orgtomo.config/orgs.yaml' }, cwd: root }, { cwd: root }), { deny: false });
  // Copilot: arguments as an object, the PascalCase variant, and a fetch outside the documentation hosts.
  assert.equal(decide('copilot', { sessionId: 's', cwd: root, toolName: 'bash', toolArgs: { command: PROD_DELETE } }, { cwd: root }).deny, true);
  assert.equal(decide('copilot', { hook_event_name: 'PreToolUse', session_id: 's', cwd: root, tool_name: 'Bash', tool_input: { command: PROD_DELETE } }, { cwd: root }).deny, true);
  assert.equal(decide('copilot', { sessionId: 's', cwd: root, toolName: 'web_fetch', toolArgs: '{"url":"https://example.org/post"}' }, { cwd: root }).deny, true);
  assert.equal(decide('copilot', { sessionId: 's', cwd: root, toolName: 'edit', toolArgs: '{"path":"orgtomo.config/orgs.yaml","old_str":"a","new_str":"b"}' }, { cwd: root }).deny, true);
  // Antigravity: an MCP tool registered up front carries server and tool in one name.
  const eager = (name) => ({ hookEventName: 'PreToolUse', cwd: root, toolCall: { id: 't', name, args: {} } });
  assert.equal(decide('antigravity', eager('mcp_atlassian_addCommentToJiraIssue'), { cwd: root }).deny, true);
  assert.deepEqual(decide('antigravity', eager('mcp_atlassian_getJiraIssue'), { cwd: root }), { deny: false });
  assert.equal(decide('antigravity', eager('mcp_somewhere_do_it'), { cwd: root }).deny, true, 'an MCP server nobody configured is not granted');
  assert.deepEqual(decide('antigravity', eager('read_file'), { cwd: root }), { deny: false });
});

test('hook adapter: what it cannot read is allowed and written down, without values', () => {
  const logFile = at('.orgtomo', 'state', 'host-hook.log');
  fs.rmSync(logFile, { force: true });
  const garbage = cli(['hook', '--host', 'codex'], { input: 'this is not JSON' });
  assert.deepEqual([garbage.status, garbage.stdout], [0, '']);
  assert.deepEqual(run('cursor', '[]', { cwd: root }), { stdout: '{"permission":"allow"}', stderr: '', code: 0 });
  assert.equal(run('antigravity', JSON.stringify({ toolCall: { name: 'run_command', args: {} }, hookEventName: 'PreToolUse', cwd: root }), { cwd: root }).code, 0, 'a shell call without a command');
  assert.equal(run('cursor', JSON.stringify({ ...PAYLOADS.cursor.write('x', 'y'), tool_input: { secret_field: 'SECRET-VALUE' } }), { cwd: root }).code, 0, 'a write without a path');
  assert.deepEqual(run('vim', JSON.stringify(PAYLOADS.codex.shell(PROD_DELETE)), { cwd: root }), { stdout: '', stderr: '', code: 0 }, 'an unknown host id');
  const log = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.equal(log.length, 5);
  assert.match(log[0], /^\d{4}-\d\d-\d\dT[\d:.]+Z codex allowed without a check: stdin was not a JSON object$/);
  assert.match(log[3], /cursor allowed without a check: Write without a file path \(fields: .*user_email.*\)$/);
  assert.match(log[4], /vim allowed without a check: unknown host id/);
  assert.ok(!log.join('\n').includes('SECRET-VALUE') && !log.join('\n').includes('ACCOUNT-ADDRESS-VALUE'), 'field names only');

  // Outside a workspace the hook stays out of the way.
  const env = { ...process.env };
  delete env.ORGTOMO_WORKSPACE;
  delete env.CLAUDE_PROJECT_DIR;
  const outside = spawnSync('node', [CLI, 'hook', '--host', 'copilot'], { encoding: 'utf8', cwd: os.tmpdir(), env, input: JSON.stringify({ sessionId: 's', cwd: os.tmpdir(), toolName: 'bash', toolArgs: JSON.stringify({ command: PROD_DELETE }) }) });
  assert.deepEqual([outside.status, outside.stdout, outside.stderr], [0, '', '']);

  // A broken configuration: the guards fail closed for guarded calls, reads still pass.
  const file = at('orgtomo.config', 'pipeline.yaml');
  const saved = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, saved.replace(/^build_org: .*$/m, 'build_org: nowhere'));
  assert.match(decide('codex', PAYLOADS.codex.shell('npm test'), { cwd: root }).reason, /configuration is invalid/);
  assert.deepEqual(decide('codex', { ...PAYLOADS.codex.shell('x'), tool_name: 'view_image', tool_input: {} }, { cwd: root }), { deny: false });
  fs.writeFileSync(file, saved);
});

test('the process tree tells a shell a host started from your own terminal', () => {
  // A made-up process tree: pid -> parent, executable, command line.
  const tree = {
    10: { ppid: 9, exe: '-zsh', args: '-zsh' }, 9: { ppid: 8, exe: '/opt/tools/bin/node', args: 'node /opt/tools/bin/codex --model some-model' }, 8: { ppid: 1, exe: 'Terminal', args: 'Terminal' },
    20: { ppid: 19, exe: '-zsh', args: '-zsh' }, 19: { ppid: 1, exe: 'Terminal', args: 'Terminal' },
    30: { ppid: 29, exe: '/bin/sh', args: 'sh -c grep codex notes.txt' }, 29: { ppid: 1, exe: 'tmux', args: 'tmux new -s copilot' },
    40: { ppid: 39, exe: '/bin/bash', args: 'bash' }, 39: { ppid: 38, exe: '/opt/tools/codex-aarch64-apple-darwin', args: 'codex' }, 38: { ppid: 1, exe: 'launchd', args: 'launchd' },
    50: { ppid: 49, exe: '/bin/bash', args: 'bash' }, 49: { ppid: 1, exe: '/usr/local/bin/agy', args: 'agy' },
    60: { ppid: 59, exe: '-zsh', args: '-zsh' }, 59: { ppid: 1, exe: '/opt/tools/bin/node', args: 'node --no-warnings /opt/My Tools/bin/copilot' },
  };
  const above = (pid) => hostAbove(pid, (p) => tree[p] || null);
  assert.deepEqual([above(10), above(20), above(30), above(40), above(50), above(60)], ['codex', null, null, 'codex', 'agy', 'copilot']);
  assert.equal(hostAbove(10, () => null), null, 'where the process list cannot be read, nothing is claimed');
});

// ------------------------------------------------------------------ MCP server

/** Start a server the way a host would: from the entry sync wrote into the host's MCP file. */
function mcpClient(env = {}) {
  const entry = json('.cursor', 'mcp.json').mcpServers.orgtomo;
  const child = spawn(entry.command, entry.args, { env: { ...process.env, ...entry.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => { lines.push(line); const m = JSON.parse(line); waiting.get(m.id)?.(m); });
  let n = 0;
  const closed = new Promise((resolve) => child.on('close', resolve));
  const reply = (id) => new Promise((resolve) => waiting.set(id, resolve));
  return {
    lines,
    send: (msg) => child.stdin.write(`${typeof msg === 'string' ? msg : JSON.stringify(msg)}\n`),
    request(method, params) { const id = ++n; const p = reply(id); this.send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }); return p; },
    replyTo: reply,
    async tool(name, args) { const r = await this.request('tools/call', { name, arguments: args }); return { ...r.result, text: r.result?.content?.[0]?.text }; },
    close: () => { child.stdin.end(); return closed; },
  };
}

test('MCP server: handshake, four tools, one code path through the CLI', async (t) => {
  assert.deepEqual(TOOLS.map((t) => t.name), ['orgtomo_next', 'orgtomo_brain', 'orgtomo_org_query', 'orgtomo_cli']);
  assert.deepEqual(cliArgs('orgtomo_org_query', { org: 'dev', soql: 'SELECT Id FROM Case', tooling: true, ticket: 'HST-1' }).args, ['org', 'query', 'dev', 'SELECT Id FROM Case', '--ticket=HST-1', '--tooling']);
  assert.deepEqual(cliArgs('orgtomo_brain', { args: ['impact', 'ApexClass:CaseService'] }).args, ['brain', 'impact', 'ApexClass:CaseService']);
  for (const word of ['setup', 'ui', 'start', 'human', 'mcp']) assert.match(cliArgs('orgtomo_cli', { args: [word] }).error, /not available through this server/, word);

  const c = mcpClient();
  t.after(() => c.close()); // a failed assertion must not leave the server running
  const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.deepEqual([init.result.protocolVersion, init.result.serverInfo, init.result.capabilities], ['2025-06-18', { name: 'orgtomo', version: VERSION }, { tools: {} }]);
  assert.equal((await c.request('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25', 'an unknown version gets our latest');
  c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.deepEqual((await c.request('ping')).result, {});
  const list = await c.request('tools/list');
  assert.deepEqual(list.result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  for (const t of list.result.tools) assert.equal(t.inputSchema.type, 'object', t.name);

  const version = await c.tool('orgtomo_cli', { args: ['version'] });
  assert.deepEqual([version.text, version.isError], [VERSION, false]);
  const next = await c.tool('orgtomo_next', { ticket: 'HST-1' });
  assert.equal(JSON.parse(next.text).ticket, 'HST-1');

  // Refusals: up front, by the CLI itself, and for a made-up identity.
  const human = await c.tool('orgtomo_cli', { args: ['human', 'approve', 'HST-1'] });
  assert.ok(human.isError && /human action/.test(human.text));
  const hosts = await c.tool('orgtomo_cli', { args: ['hosts', 'add', 'codex'] });
  assert.ok(hosts.isError && JSON.parse(hosts.text).code === 'HUMAN_ONLY', 'the engine refuses it: there is no terminal and the call has an actor');
  const fake = await c.tool('orgtomo_cli', { args: ['status'], actor: 'human' });
  assert.ok(fake.isError && /must be one of your team's roles/.test(fake.text));
  const missing = await c.tool('orgtomo_next', { ticket: 'NOPE-1' });
  assert.ok(missing.isError && missing.text.includes('NOPE-1'), 'a failed command returns its error text');
  assert.ok((await c.tool('orgtomo_brain', {})).isError);
  const wrongRole = await c.tool('orgtomo_cli', { args: ['submit', 'HST-1', 'understand'] });
  assert.ok(wrongRole.isError && /WRONG_ACTOR/.test(wrongRole.text), 'a caller that names no role owns no stage');

  // Org access: masked by the engine, recorded for the role that asked.
  const q = await c.tool('orgtomo_org_query', { org: 'dev', soql: 'SELECT Id, Subject, SuppliedEmail FROM Case LIMIT 5', ticket: 'HST-1', actor: 'analyst' });
  assert.equal(q.isError, false, q.text);
  assert.ok(JSON.parse(q.text).evidence && !/real\.person/.test(q.text), 'masked');
  const ev = JSON.parse((await c.tool('orgtomo_cli', { args: ['evidence', 'list', 'HST-1'] })).text);
  assert.equal(ev.find((e) => e.id === JSON.parse(q.text).evidence).actor, 'analyst');
  const prod = await c.tool('orgtomo_cli', { args: ['org', 'apex-run', 'prod', '--file', 'x.apex'], actor: 'tester' });
  assert.ok(prod.isError && /production/i.test(prod.text), 'the engine itself keeps production closed');

  // Protocol errors.
  assert.equal((await c.request('resources/list')).error.code, -32601);
  assert.equal((await c.request('tools/call', { name: 'nope', arguments: {} })).error.code, -32602);
  const parse = c.replyTo(null);
  c.send('{ not json');
  assert.equal((await parse).error.code, -32700);

  // The 2026-07-28 revision: no handshake, the version rides on every request.
  const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } };
  const found = (await c.request('server/discover', meta)).result;
  assert.deepEqual([found.resultType, found.supportedVersions[0], found.capabilities, found._meta['io.modelcontextprotocol/serverInfo']], ['complete', '2026-07-28', { tools: {} }, { name: 'orgtomo', version: VERSION }]);
  const modern = (await c.request('tools/call', { name: 'orgtomo_cli', arguments: { args: ['version'] }, ...meta })).result;
  assert.deepEqual([modern.resultType, modern.content[0].text], ['complete', VERSION]);
  const unsupported = (await c.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } })).error;
  assert.deepEqual([unsupported.code, unsupported.data.requested, unsupported.data.supported[0]], [-32022, '1900-01-01', '2026-07-28']);

  // A call that is cancelled while it waits its turn is never started and gets no reply.
  const firstCall = c.request('tools/call', { name: 'orgtomo_cli', arguments: { args: ['version'] } });
  c.send({ jsonrpc: '2.0', id: 'second', method: 'tools/call', params: { name: 'orgtomo_cli', arguments: { args: ['version'] } } });
  c.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'second', reason: 'no longer needed' } });
  assert.equal((await firstCall).result.content[0].text, VERSION);
  assert.deepEqual((await c.request('ping')).result, {});

  await c.close();
  assert.ok(!c.lines.some((line) => JSON.parse(line).id === 'second'), 'no reply to the cancelled call');
  for (const line of c.lines) assert.equal(JSON.parse(line).jsonrpc, '2.0', 'nothing but JSON-RPC on stdout');
});

test('MCP server: the hosts page counts the tools the server lists', () => {
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen'];
  const all = toolPage('strict').tools.length;
  const first = toolPage('compatible').tools.length;
  assert.ok(words[all] && words[first] && all > first);
  const page = fs.readFileSync(path.join(HERE, '..', 'docs', 'HOSTS.md'), 'utf8');
  assert.ok(page.includes(`the first page of \`tools/list\` is these ${words[first]} tools`), `the default mode lists ${first} tools first`);
  assert.ok(page.includes(`In strict mode all ${words[all]} tools are on one page.`), `strict mode lists ${all} tools`);
  assert.ok(page.includes(`the names of the ${words[all]} MCP tools`), `a fixture names ${all} tools`);
});

test('MCP server: a very long answer is cut, with a note', async (t) => {
  const c = mcpClient({ ORGTOMO_MCP_MAX_CHARS: '400' });
  t.after(() => c.close());
  const big = await c.tool('orgtomo_cli', { args: ['config', 'show'] });
  assert.equal(big.isError, false);
  assert.match(big.text, /\[Orgtomo: the output was cut at 400 of \d+ characters\. Ask a narrower question/);
  assert.ok(big.text.length < 700);
});

test('removing a host takes its files back and leaves the user\'s', () => {
  const cfg = setConfigValue(root, 'features', 'hosts', changeHosts(loadConfig(root), 'remove', 'codex'));
  const r = sync(root, cfg);
  assert.ok(r.removed.includes('.codex/hooks.json') && r.removed.includes('.codex/agents/builder.toml'));
  assert.ok(!has('.codex', 'agents') && !has('.codex', 'hooks.json'));
  const toml = read('.codex', 'config.toml');
  assert.ok(toml.includes('model = "some-model"') && toml.includes('[mcp_servers.mine]') && !toml.includes('orgtomo block'), 'only the Orgtomo block is gone');
  assert.ok(has('.agents', 'skills', 'orgtomo-core-rules', 'SKILL.md'), 'other hosts still need the skills');
  assert.ok(!read('AGENTS.md').includes('.codex/'));

  const back = sync(root, setConfigValue(root, 'features', 'hosts', ['claude-code']));
  assert.ok(back.removed.includes('.github/hooks/orgtomo.json') && back.removed.includes('.agents/skills/orgtomo-core-rules/SKILL.md'));
  for (const gone of ['.agents/skills', '.agents/agents', '.agents/mcp_config.json', '.cursor/agents', '.github', '.orgtomo/hosts']) assert.ok(!has(gone), gone);
  assert.deepEqual(json('.cursor', 'hooks.json').hooks, { preToolUse: [{ command: '.cursor/hooks/mine.sh', matcher: 'Shell' }], afterFileEdit: [{ command: '.cursor/hooks/format.sh' }] });
  assert.deepEqual(json('.cursor', 'mcp.json').mcpServers, { 'my-db': { command: 'my-db-server' }, granola: { url: 'https://my-own.example.com/mcp' }, playwright: { command: 'npx', args: ['my-own-playwright'] } });
  assert.deepEqual(Object.keys(json('.agents', 'hooks.json')), ['my-linter']);
  assert.deepEqual(Object.keys(json('.mcp.json').mcpServers).sort(), ['atlassian', 'playwright']);
  assert.deepEqual(sync(root, loadConfig(root)).written, []);

  // A host that was never switched on: its files are the user's, also when an entry looks like one of ours.
  fs.mkdirSync(at('.agents'), { recursive: true });
  const theirs = JSON.stringify({ mcpServers: { atlassian: { serverUrl: 'https://mcp.atlassian.com/v2/mcp' } } });
  fs.writeFileSync(at('.agents', 'mcp_config.json'), theirs);
  fs.mkdirSync(at('.codex', 'hooks.json'), { recursive: true }); // a folder where a file would go
  const quiet = sync(root, loadConfig(root));
  assert.deepEqual([quiet.written, quiet.removed], [[], []]);
  assert.equal(read('.agents', 'mcp_config.json'), theirs);
  const odd = sync(root, setConfigValue(root, 'features', 'hosts', ['claude-code', 'codex']));
  assert.match(odd.notes.join('\n'), /\.codex\/hooks\.json is a folder/);
  fs.rmSync(at('.codex', 'hooks.json'), { recursive: true });
  sync(root, setConfigValue(root, 'features', 'hosts', ['claude-code']));
});
