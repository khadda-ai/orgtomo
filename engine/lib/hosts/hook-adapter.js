// Hook adapter for hosts other than Claude Code: `orgtomo hook --host <id>`.
//
// It reads the host's own hook JSON on stdin, turns it into the shape the
// engine's guards understand, asks the same guards (hook.js: handle), and
// answers in the host's own format. It never rewrites tool input.
//
//   shell command      -> Bash  { command }
//   file write / edit  -> Write / Edit { file_path, content }
//   MCP tool           -> mcp__<server>__<tool>
//
// A hook is a seat belt. The engine refuses unsafe org actions in its own
// code whether or not a host calls this. So a guarded kind of call that we
// cannot read is allowed, with one line in .orgtomo/state/host-hook.log: our
// parsing bug must not stop the user's tool. A tool whose name we do not know
// is judged by what it carries: a command line is a shell call, a file path
// with new text is an edit. A tool that carries neither passes without a line.
//
// Payload shapes come from each vendor's documentation (docs/HOSTS.md names
// the pages). A field marked "guess" is not written down by the vendor.
import path from 'node:path';
import { findWorkspace, layout } from '../paths.js';
import { loadConfig } from '../config.js';
import { handle } from '../hook.js';
import { appendLine, nowIso } from '../util.js';
import { HOSTS, MCP_NAME } from './index.js';
import { useHookCode } from './contract.js';

const str = (v) => (typeof v === 'string' ? v : undefined);
/** An object from an object or from a JSON string (some hosts send tool arguments as text). */
const obj = (v) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const p = JSON.parse(v); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { return {}; } }
  return {};
};
const first = (o, keys) => keys.map((k) => str(o[k])).find((v) => v !== undefined);
// Documented: file_path (Codex, Claude names), Path (Antigravity). The others are guesses for Cursor and Copilot.
const PATH_KEYS = ['file_path', 'path', 'Path', 'filePath', 'target_file'];
const TEXT_KEYS = ['content', 'Content', 'Replacement', 'new_string', 'new_str', 'file_text', 'contents', 'text'];

const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh'];
const quoted = (word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);
/**
 * The command as one line of text. Some hosts send a list of words instead:
 * `<shell> -c <script>` is judged as the script it runs; any other list is
 * quoted word by word, so that the words stay the words the host will run.
 */
function commandLine(v) {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v) || !v.length || !v.every((x) => typeof x === 'string')) return undefined;
  const flag = v.findIndex((x, i) => i > 0 && /^-[a-z]*c$/.test(x));
  if (SHELLS.includes(path.basename(v[0])) && flag > 0 && v[flag + 1] !== undefined) return v[flag + 1];
  return v.map(quoted).join(' ');
}
/** A shell call. cwd: where this command runs, when the host says so. */
const shell = (command, cwd) => { const line = commandLine(command); return line !== undefined ? { tool_name: 'Bash', tool_input: { command: line }, ...(str(cwd) ? { cwd } : {}) } : null; };
const write = (tool, args) => {
  const file = first(args, PATH_KEYS);
  const text = TEXT_KEYS.map((k) => str(args[k])).filter(Boolean).join('\n');
  return file ? { tool_name: tool, tool_input: { file_path: file, ...(tool === 'Write' ? { content: text } : { new_string: text }) } } : null;
};
const mcp = (server, tool, args) => (server && tool ? { tool_name: `mcp__${server}__${tool}`, tool_input: obj(args) } : null);

/** A tool we have no name for that still carries a file path and new text is judged as an edit. */
const looksLikeWrite = (args) => (first(args, PATH_KEYS) && TEXT_KEYS.some((k) => str(args[k]) !== undefined) ? write('Edit', args) : null);

/** A tool we have no name for that still carries a command line is judged as a shell call. */
const COMMAND_KEYS = ['command', 'cmd', 'CommandLine', 'commandLine', 'script'];
const looksLikeShell = (args) => { const a = obj(args); const k = COMMAND_KEYS.find((x) => typeof a[x] === 'string' || Array.isArray(a[x])); return k ? shell(a[k]) : null; };

/** One guarded call, or a note that a guarded kind of call could not be read. */
const one = (base, call, why) => (call ? { ...base, calls: [call] } : { ...base, calls: [], unknown: why });
const none = (base) => ({ ...base, calls: [] });

/**
 * An MCP tool name in the engine's form, from the forms hosts use
 * (mcp__server__tool, mcp_server_tool, server-tool, server/tool).
 */
function mcpName(tool, known) {
  const rest = tool.replace(/^mcp_{1,2}/, '');
  for (const s of [...known].sort((a, b) => b.length - a.length)) {
    for (const sep of ['__', '/', '-', '.', ':', '_']) if (rest.startsWith(s + sep)) return `mcp__${s}__${rest.slice(s.length + sep.length)}`;
  }
  if (tool.startsWith('mcp__')) return tool;
  return tool.startsWith('mcp_') ? `mcp__unlisted__${rest}` : null;
}

/** The files a Codex patch touches, with the text it adds. Also finds a patch inside a shell command. */
export function patchCalls(text) {
  const calls = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    const m = /^\s*\*\*\* (Add File|Update File|Delete File|Move to): (.+?)\s*$/.exec(line);
    if (m) { cur = { edit: m[1] === 'Update File', file: m[2], added: [] }; calls.push(cur); } else if (cur && line.startsWith('+')) cur.added.push(line.slice(1));
  }
  return calls.map((c) => ({ tool_name: c.edit ? 'Edit' : 'Write', tool_input: { file_path: c.file, ...(c.edit ? { new_string: c.added.join('\n') } : { content: c.added.join('\n') }) } }));
}

/**
 * Per host: the before-tool payload as { cwd, session, agent, calls, unknown? }.
 * calls is empty for tools that are not guarded (reads, searches) and for other events.
 */
const READERS = {
  // PreToolUse: hook_event_name, tool_name (Bash | apply_patch | mcp__server__tool), tool_input.command.
  codex(p) {
    const base = { cwd: str(p.cwd), session: str(p.session_id), agent: str(p.agent_type) };
    const tool = str(p.tool_name);
    if (!tool) return str(p.hook_event_name) ? none(base) : { ...base, calls: [], unknown: 'no hook_event_name and no tool_name' };
    if (p.hook_event_name && p.hook_event_name !== 'PreToolUse') return none(base);
    const ti = p.tool_input;
    const command = typeof ti === 'string' || Array.isArray(ti) ? ti : ti?.command;
    if (tool === 'Bash') return one(base, shell(command), 'Bash without tool_input.command');
    if (tool === 'apply_patch') { const calls = patchCalls(Array.isArray(command) ? command.join('\n') : str(command) || ''); return calls.length ? { ...base, calls } : { ...base, calls: [], unknown: 'apply_patch without a file header' }; }
    if (tool.startsWith('mcp__')) return { ...base, calls: [{ tool_name: tool, tool_input: obj(ti) }] };
    const other = command !== undefined ? shell(command) : null; // a shell tool under another name (exec_command, shell ...)
    return other ? { ...base, calls: [other] } : none(base);
  },
  // preToolUse: tool_name (Shell, Write, Delete, MCP:<tool> ...), tool_input. beforeMCPExecution: mcp_server_name, tool_name, tool_input as text.
  cursor(p) {
    const base = { cwd: str(p.cwd) || str(p.workspace_roots?.[0]), session: str(p.conversation_id), agent: str(p.subagent_type) };
    const event = str(p.hook_event_name) || (p.mcp_server_name ? 'beforeMCPExecution' : p.tool_name ? 'preToolUse' : typeof p.command === 'string' ? 'beforeShellExecution' : '');
    if (event === 'beforeShellExecution') return one(base, shell(p.command, p.cwd), 'beforeShellExecution without command');
    if (event === 'beforeMCPExecution') return one(base, mcp(str(p.mcp_server_name), str(p.tool_name), p.tool_input), 'beforeMCPExecution without mcp_server_name or tool_name');
    if (event !== 'preToolUse') return event ? none(base) : { ...base, calls: [], unknown: 'no hook_event_name and no known field' };
    const tool = str(p.tool_name) || '';
    const ti = obj(p.tool_input);
    if (tool === 'Shell') return one(base, shell(ti.command, ti.working_directory), 'Shell without tool_input.command');
    if (tool === 'Write' || tool === 'Edit') return one(base, write(tool, ti), `${tool} without a file path`); // field names: guess
    if (tool === 'Delete') return one(base, write('Write', { ...ti, content: '' }), 'Delete without a file path'); // field names: guess
    if (tool.startsWith('MCP:')) return none(base); // comes again as beforeMCPExecution, the event that names the server
    const other = looksLikeShell(ti) || looksLikeWrite(ti);
    return other ? { ...base, calls: [other] } : none(base); // reads and searches pass
  },
  // preToolUse: toolName (bash, powershell, create, edit ...), toolArgs as JSON text or object. No event name in the payload.
  copilot(p, known) {
    const base = { cwd: str(p.cwd), session: str(p.sessionId) || str(p.session_id), agent: str(p.agentType) || str(p.agent_type) };
    const tool = str(p.toolName) || str(p.tool_name);
    if (!tool) return { ...base, calls: [], unknown: 'no toolName' };
    if ('toolResult' in p || 'tool_result' in p || (p.hook_event_name && p.hook_event_name !== 'PreToolUse')) return none(base);
    const a = obj(p.toolArgs ?? p.tool_input);
    if (['bash', 'powershell', 'Bash'].includes(tool)) return one(base, shell(a.command), `${tool} without command`);
    if (['create', 'Write'].includes(tool)) return one(base, write('Write', a), `${tool} without a file path`); // field names: guess
    if (['edit', 'str_replace_editor', 'Edit', 'MultiEdit'].includes(tool)) return one(base, write('Edit', a), `${tool} without a file path`); // field names: guess
    if (tool === 'apply_patch') { const calls = patchCalls(first(a, ['patch', 'input', 'command']) || ''); return calls.length ? { ...base, calls } : one(base, write('Edit', a), 'apply_patch without a file'); }
    if (['web_fetch', 'WebFetch'].includes(tool)) return str(a.url) ? { ...base, calls: [{ tool_name: 'WebFetch', tool_input: { url: a.url } }] } : none(base); // url: guess
    const name = mcpName(tool, known); // how Copilot names MCP tools in this payload: guess
    if (name) return { ...base, calls: [{ tool_name: name, tool_input: a }] };
    const other = looksLikeShell(a) || looksLikeWrite(a);
    return other ? { ...base, calls: [other] } : none(base);
  },
  // PreToolUse: hookEventName, toolCall.name (run_command, write_file, edit_file, call_mcp_tool, mcp_<server>_<tool>), toolCall.args.
  antigravity(p, known) {
    const base = { cwd: str(p.cwd) || str(p.workspacePaths?.[0]), session: str(p.conversationId), agent: undefined };
    if (!str(p.hookEventName)) return { ...base, calls: [], unknown: 'no hookEventName' };
    if (p.hookEventName !== 'PreToolUse') return none(base);
    const tool = str(p.toolCall?.name);
    if (!tool) return { ...base, calls: [], unknown: 'PreToolUse without toolCall.name' };
    const a = obj(p.toolCall.args);
    if (tool === 'run_command') return one(base, shell(a.CommandLine), 'run_command without CommandLine');
    if (tool === 'write_file') return one(base, write('Write', a), 'write_file without Path');
    if (tool === 'edit_file') return one(base, write('Edit', a), 'edit_file without Path');
    if (tool === 'call_mcp_tool') return one(base, mcp(str(a.ServerName), str(a.ToolName), a.Arguments), 'call_mcp_tool without ServerName or ToolName');
    const name = tool.startsWith('mcp_') ? mcpName(tool, known) : null;
    if (name) return { ...base, calls: [{ tool_name: name, tool_input: a }] };
    const other = looksLikeShell(a) || looksLikeWrite(a);
    return other ? { ...base, calls: [other] } : none(base);
  },
};

/** Per host: the JSON to print. null prints nothing (the host then follows its own permission flow). */
const ANSWERS = {
  codex: (deny, reason) => (deny ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } : null),
  cursor: (deny, reason) => (deny ? { permission: 'deny', user_message: reason, agent_message: reason } : { permission: 'allow' }),
  copilot: (deny, reason) => (deny ? { permissionDecision: 'deny', permissionDecisionReason: reason } : null),
  antigravity: (deny, reason) => (deny ? { decision: 'deny', reason } : { decision: 'allow' }),
};

/**
 * Roles to judge a call as. A host that names the agent gets that one role.
 * Most hosts do not say which role is working, so the call passes when any
 * role of the team may do it: the rules that hold for everyone (production,
 * protected files, test data, human-only commands) still apply; only "which
 * role" is not checked here. The engine checks it again at submit.
 */
function rolesFor(cfg, agent) {
  const raw = String(agent || '').replace(/^orgtomo:/, '').replace(/_/g, '-');
  const named = raw === 'tomo-lead' ? 'lead' : raw;
  const fileName = (n) => (n === 'lead' ? 'tomo-lead' : n);
  if (cfg.agents.agents[named]) return [fileName(named)];
  const team = Object.entries(cfg.agents.agents).filter(([, d]) => d.enabled !== false).map(([n]) => n);
  return [...team.filter((n) => n === 'builder'), ...team.filter((n) => n !== 'builder' && n !== 'lead'), ...team.filter((n) => n === 'lead')].map(fileName);
}

function log(root, host, why, payload) {
  if (!root) return;
  // Field names only. A payload can hold commands, file text and, on one host, the user's e-mail.
  const fields = payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 20).join(',') : '';
  try { appendLine(path.join(layout(root).state, 'host-hook.log'), `${nowIso()} ${host} allowed without a check: ${why}${fields ? ` (fields: ${fields})` : ''}`.slice(0, 400)); } catch { /* a log that cannot be written must not block the tool */ }
}

/**
 * Judge one hook payload.
 * @param {string} host host id
 * @param {object} payload parsed hook JSON of that host
 * @param {{cwd?: string}} opts cwd: where the hook process runs
 * @returns {{deny: boolean, reason?: string, unknown?: string}}
 */
export function decide(host, payload, { cwd = process.cwd() } = {}) {
  const read = (known) => { try { return READERS[host](payload, known); } catch (e) { return { calls: [], unknown: `payload could not be read (${e.message})` }; } };
  let n = read([]);
  const root = [n.cwd, cwd].filter(Boolean).map((d) => findWorkspace(d)).find(Boolean) || null;
  if (!root) return { deny: false }; // not an Orgtomo workspace: stay out of the way
  let cfg = null;
  let broken = null;
  try { cfg = loadConfig(root); } catch (e) { broken = e; }
  // Read again with the configured MCP server names: some hosts glue server and tool name together.
  if (cfg) n = read([...Object.keys(cfg.capabilities.mcp_servers || {}), MCP_NAME]);
  if (n.unknown) { log(root, host, n.unknown, payload); return { deny: false, unknown: n.unknown }; }
  if (!n.calls.length) return { deny: false };
  try {
    if (!cfg) throw broken;
    const within = (dir) => { const r = path.relative(root, path.resolve(dir)); return !r.startsWith('..') && !path.isAbsolute(r); };
    // A patch can also arrive inside a shell command (apply_patch <<EOF ...): its files are judged like any other write.
    const calls = n.calls.flatMap((c) => (c.tool_name === 'Bash' ? [c, ...patchCalls(c.tool_input.command).map((p) => ({ ...p, cwd: c.cwd }))] : [c]));
    for (const { cwd: own, ...call } of calls) {
      // The engine's own MCP server applies every rule itself, in the CLI behind it.
      if (call.tool_name.startsWith(`mcp__${MCP_NAME}__`)) continue;
      // Where this tool runs. A relative file path means "relative to that folder", not to the workspace root.
      const from = own || n.cwd || root;
      const input = typeof call.tool_input.file_path === 'string' ? { ...call.tool_input, file_path: path.resolve(from, call.tool_input.file_path) } : call.tool_input;
      let denied = null;
      for (const role of rolesFor(cfg, n.agent)) {
        const out = handle({ hook_event_name: 'PreToolUse', cwd: within(from) ? from : root, session_id: n.session || '', agent_type: role, tool_name: call.tool_name, tool_input: input }, { rewrite: false });
        const verdict = out?.hookSpecificOutput;
        if (verdict?.permissionDecision !== 'deny') { denied = null; break; }
        denied ??= { deny: true, reason: verdict.permissionDecisionReason || 'Denied by the Orgtomo guard.' };
      }
      if (denied) return denied;
    }
    return { deny: false };
  } catch (e) {
    // The guards themselves fail closed, as they do in Claude Code.
    return { deny: true, reason: `Orgtomo guard: internal error, denied to be safe (${e.message})` };
  }
}

/**
 * One hook call from raw stdin text to what the process prints and its exit code.
 * Deny: the host's JSON on stdout, the reason on stderr, and the host's deny exit code.
 */
export function run(host, raw, opts = {}) {
  const spec = HOSTS[host]?.hook;
  const cwd = opts.cwd || process.cwd();
  if (!spec || !READERS[host]) { log(findWorkspace(cwd), String(host), 'unknown host id'); return { stdout: '', stderr: '', code: 0 }; }
  const print = (deny, reason) => { const a = ANSWERS[host](deny, reason); return a ? JSON.stringify(a) : ''; };
  let payload;
  try { payload = JSON.parse(raw || ''); } catch { payload = undefined; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { log(findWorkspace(cwd), host, 'stdin was not a JSON object'); return { stdout: print(false), stderr: '', code: 0 }; }
  const d = decide(host, payload, { cwd });
  return d.deny ? { stdout: print(true, d.reason), stderr: d.reason, code: spec.deny_exit } : { stdout: print(false), stderr: '', code: 0 };
}

/** Read stdin, judge, answer. Used by `orgtomo hook --host <id>`. */
export async function main(host) {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let r;
  try { r = run(String(host), raw); } catch { r = { stdout: '', stderr: '', code: 0 }; }
  if (r.stdout) process.stdout.write(`${r.stdout}\n`);
  if (r.stderr) process.stderr.write(`${r.stderr}\n`);
  process.exitCode = r.code;
}

// The fixture of a host replays sample payloads through this code (hosts/contract.js).
useHookCode({ run, handle });
