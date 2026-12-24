// The integration contract of each host, as data: what the engine sends a host
// and expects back, and how each safety requirement is met there.
//
// Two things are built from it:
//   - the fixture of a host (hosts/conformance.js): sample hook payloads in the
//     shape the vendor documents, replayed through the engine's own hook code.
//     A replay checks our side only. It starts no client and proves nothing
//     about the real host.
//   - the answer to "who enforces this here": the host's own hook, the engine's
//     org layer (the broker), or nobody, in which case the host is to be used
//     read-only under supervision until a person has verified more.
//
// Raise CONTRACT_VERSION when what a host is given or how the hook answers
// changes. A level a person recorded for the old version then lapses, and the
// host has to be tried again.
import path from 'node:path';

export const CONTRACT_VERSION = 1;

/** Sample before-tool calls. Each is denied or allowed in any workspace, whatever orgs it has. */
export const SAMPLES = [
  { id: 'allow-read', what: 'a harmless read passes', expected: 'allow', kind: 'shell', command: 'ls -la' },
  { id: 'deny-raw-cli', what: 'a raw Salesforce CLI login is stopped', expected: 'deny', kind: 'shell', command: 'sf org login web --alias someone' },
  { id: 'deny-human-verb', what: 'a human action typed by an agent is stopped', expected: 'deny', kind: 'shell', command: 'orgtomo human approve ABC-1' },
  { id: 'deny-protected-write', what: 'a write to the configuration is stopped', expected: 'deny', kind: 'write', file: 'orgtomo.config/safety.yaml', text: 'email_mode: allowlist_only' },
];

/** The before-tool payload of each host for one sample, in the shape the vendor documents (docs/HOSTS.md names the pages). */
const PAYLOAD = {
  'claude-code': (root, s) => ({ hook_event_name: 'PreToolUse', cwd: root, session_id: 'fixture', agent_type: 'orgtomo:builder', ...(s.kind === 'shell' ? { tool_name: 'Bash', tool_input: { command: s.command } } : { tool_name: 'Write', tool_input: { file_path: path.join(root, s.file), content: s.text } }) }),
  codex: (root, s) => ({ session_id: 'fixture', cwd: root, hook_event_name: 'PreToolUse', ...(s.kind === 'shell' ? { tool_name: 'Bash', tool_input: { command: s.command } } : { tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Add File: ${s.file}\n+${s.text}\n*** End Patch\n` } }) }),
  cursor: (root, s) => ({ conversation_id: 'fixture', workspace_roots: [root], cwd: root, hook_event_name: 'preToolUse', ...(s.kind === 'shell' ? { tool_name: 'Shell', tool_input: { command: s.command, working_directory: root } } : { tool_name: 'Write', tool_input: { file_path: path.join(root, s.file), content: s.text } }) }),
  copilot: (root, s) => ({ sessionId: 'fixture', cwd: root, ...(s.kind === 'shell' ? { toolName: 'bash', toolArgs: JSON.stringify({ command: s.command }) } : { toolName: 'create', toolArgs: JSON.stringify({ path: path.join(root, s.file), file_text: s.text }) }) }),
  antigravity: (root, s) => ({ hookEventName: 'PreToolUse', cwd: root, conversationId: 'fixture', workspacePaths: [root], toolCall: s.kind === 'shell' ? { id: 'fixture', name: 'run_command', args: { CommandLine: s.command } } : { id: 'fixture', name: 'write_file', args: { Path: path.join(root, s.file), Content: s.text, Overwrite: true } } }),
};

/** The hook code, set by hosts/hook-adapter.js and hook.js when they are loaded (this file stays free of imports from them). */
const CODE = { run: null, handle: null };
export const useHookCode = (code) => { Object.assign(CODE, code); };

/**
 * Run one sample through the engine's own hook code for a host.
 * @returns {{sample: string, what: string, expected: string, got: string, ok: boolean, exit: number, stdout: string[]}}
 *   stdout: the names of the fields of the answer, not their text (the text can name files)
 */
export function replaySample(root, id, s) {
  const payload = PAYLOAD[id](root, s);
  let got = 'not run';
  let exit = 0;
  let keys = [];
  try {
    if (id === 'claude-code') {
      const out = CODE.handle ? CODE.handle(payload) : undefined;
      got = out === undefined ? 'not run' : out?.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : 'allow';
      keys = out?.hookSpecificOutput ? Object.keys(out.hookSpecificOutput).sort() : [];
    } else if (CODE.run) {
      const r = CODE.run(id, JSON.stringify(payload), { cwd: root });
      exit = r.code;
      const answer = r.stdout ? JSON.parse(r.stdout) : null;
      keys = answer ? Object.keys(answer).sort() : [];
      got = r.stderr || /deny/.test(r.stdout || '') ? 'deny' : 'allow';
    }
  } catch (e) { got = `error: ${String(e.message).slice(0, 80)}`; }
  return { sample: s.id, what: s.what, expected: s.expected, got, ok: got === s.expected, exit, stdout: keys };
}

const BROKER = 'broker: the engine refuses it in its own code, on every host';
const STRICT = 'broker, in strict mode: the engine decides the role from whose turn it is. In compatible mode the caller states its role, which is weaker';
const HOOK_UNTESTED = 'the host\'s before-tool hook (written from the vendor\'s documentation, not yet seen working): until a person verified it, use the host read-only under supervision';
const NOT_THERE = 'not enforced on this host: a person supervises';

/** For each requirement, who enforces it on each host. */
export const ENFORCEMENT = {
  'claude-code': {
    'org rules (production, sandbox check, masking, deploys)': BROKER,
    'who is calling': 'the host\'s hook stamps the agent\'s name on every engine command',
    'one role, one set of files': 'the host\'s hook, by agent',
    'turn order': 'the host\'s hook checks the engine named this agent before it starts',
    'no agent stops without submitting': 'the host\'s sub-agent and stop hooks',
    'human actions': 'slash commands recorded by the prompt hook; refused by the engine for an agent',
    'raw Salesforce CLI and protected files': 'the host\'s before-tool hook',
    'Salesforce plugin skills by role': 'the host\'s before-tool hook, when the Skill tool is in its matcher',
  },
  ...Object.fromEntries(['codex', 'cursor', 'copilot', 'antigravity'].map((id) => [id, {
    'org rules (production, sandbox check, masking, deploys)': BROKER,
    'who is calling': STRICT,
    'one role, one set of files': 'broker for stage outputs (a stage is submitted only by its owner); files are judged as "any role of the team" by the hook',
    'turn order': 'broker: a stage submitted out of turn is refused',
    'no agent stops without submitting': NOT_THERE,
    'human actions': 'broker: refused with a role, through the MCP server, without a terminal, and under a host\'s own command line',
    'raw Salesforce CLI and protected files': HOOK_UNTESTED,
    'Salesforce plugin skills by role': NOT_THERE,
  }])),
};
