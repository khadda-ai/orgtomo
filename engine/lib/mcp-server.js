// MCP server: gives any host the engine as tools. Started by `orgtomo mcp`.
//
// Transport: stdio, one JSON-RPC 2.0 message per line. Nothing but JSON-RPC is
// ever written to stdout.
//
// Two kinds of tools:
//   - Typed read tools (hosts/tools.js): one question each, checked arguments,
//     a structured answer of bounded size. They only read.
//   - The four tools of 0.3 (next, brain, org query, cli). Each runs the orgtomo
//     CLI itself (this Node, this cli.js), so there is one code path and the
//     engine's own refusals apply. Human-only commands are refused by the CLI
//     because the call carries an actor and has no terminal.
//
// Two modes (features.yaml: mcp.mode, or ORGTOMO_MCP_MODE=strict):
//   compatible   as in 0.3. A caller states its role ("actor"). Kept so that
//                clients set up for 0.3 go on working; the role then rests on
//                the caller's word.
//   strict       the caller decides nothing about itself. The engine works out
//                whose turn it is on the ticket and runs the call as that role.
//                The generic "cli" tool is cut down to a list of commands, and
//                on a host nobody has verified with its guards in a sandbox it
//                is read-only. There is no fallback from that: a command that
//                is not open is refused, not run some other way.
// The host a server works for comes from ORGTOMO_HOST, which "orgtomo sync"
// writes into the host's own MCP file. It is used only to look up how far that
// host was verified; a server that does not know its host is treated as the
// least verified one.
//
// Protocol: the handshake revisions ("initialize") are what hosts use today.
// The 2026-07-28 revision drops the handshake: the version rides on every
// request and "server/discover" is mandatory. That part is written from the
// specification text only and has not been run against a client of that
// revision.
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { PLUGIN_ROOT, findWorkspace } from './paths.js';
import { loadConfig, validateConfig } from './config.js';
import { readJson } from './util.js';
import { HOST_IDS, mcpMode } from './hosts/index.js';
import { hostAccess } from './hosts/conformance.js';
import { TYPED_TOOLS, isTypedTool, callTyped } from './hosts/tools.js';
import { next as nextStep, listTickets } from './ticket.js';

const CLI = path.join(PLUGIN_ROOT, 'engine', 'cli.js');
const HANDSHAKE = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const PER_REQUEST = ['2026-07-28'];
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_KEY = 'io.modelcontextprotocol/serverInfo';
/** Longest tool answer, in characters. A longer one is cut, with a note that says how to ask for less. */
const MAX_CHARS = Number(process.env.ORGTOMO_MCP_MAX_CHARS) || 60_000;
/** Commands only a human runs, and the server itself. Refused before anything is started. */
const REFUSED = ['setup', 'ui', 'start', 'human', 'mcp'];
/** The caller's role when it names none. No stage belongs to it, so role-bound commands refuse it. */
const NO_ROLE = 'agent';
const INSTRUCTIONS = 'Orgtomo engine. Ask orgtomo_next what to do on a ticket and do what it says. To read, use the typed tools (orgtomo_status, orgtomo_work_queue, orgtomo_evidence, orgtomo_claims, orgtomo_scope_health, orgtomo_graph, orgtomo_impact, orgtomo_ask): they take checked arguments and say when an answer was cut. Org access goes only through these tools. Production is read-only. Approvals and deploys belong to the human.';

const text = { type: 'string' };
const words = { type: 'array', items: text };
const ACTOR = { type: 'string', description: 'Your role (analyst, builder, tester ...). Evidence counts only for the role that produced it.' };
export const TOOLS = [
  { name: 'orgtomo_next', description: 'What to do next on a ticket. The engine decides the order of work: do what the answer says.', inputSchema: { type: 'object', properties: { ticket: { ...text, description: 'Ticket key, for example ABC-123' } }, required: ['ticket'] } },
  { name: 'orgtomo_brain', description: 'Read the org map. args are the words after "orgtomo brain": find, card, links, runs-on, impact, unknowns, search, fact, object, tests, status, drift, pack. Example: ["search", "dev", "Case"].', inputSchema: { type: 'object', properties: { args: words }, required: ['args'] } },
  { name: 'orgtomo_org_query', description: 'Read-only SOQL through the engine. The result is masked. With ticket it is recorded as evidence.', inputSchema: { type: 'object', properties: { org: { ...text, description: 'Org name from the configuration, for example dev' }, soql: text, tooling: { type: 'boolean', description: 'Use the Tooling API' }, ticket: text, actor: ACTOR }, required: ['org', 'soql'] } },
  { name: 'orgtomo_cli', description: 'Any other orgtomo command. args are the words after "orgtomo", for example ["status"] or ["submit", "ABC-123", "plan"]. Human-only commands are refused.', inputSchema: { type: 'object', properties: { args: words, actor: ACTOR }, required: ['args'] } },
];

const version = () => readJson(path.join(PLUGIN_ROOT, 'package.json'), {}).version || '0.0.0';
const isText = (v) => typeof v === 'string' && v.length > 0;
const isWords = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');
const bad = (message) => ({ error: message });

/** CLI words for a tool call, or { error } when the arguments are not usable. */
export function cliArgs(name, a = {}) {
  if (name === 'orgtomo_next') return isText(a.ticket) ? { args: ['next', a.ticket] } : bad('orgtomo_next needs "ticket": the ticket key.');
  if (name === 'orgtomo_brain') return isWords(a.args) ? { args: ['brain', ...a.args] } : bad('orgtomo_brain needs "args": a list of words, for example ["search", "dev", "Case"].');
  if (name === 'orgtomo_org_query') {
    if (!isText(a.org) || !isText(a.soql)) return bad('orgtomo_org_query needs "org" and "soql".');
    return { args: ['org', 'query', a.org, a.soql, ...(isText(a.ticket) ? [`--ticket=${a.ticket}`] : []), ...(a.tooling === true ? ['--tooling'] : [])] };
  }
  if (name === 'orgtomo_cli') {
    if (!isWords(a.args)) return bad('orgtomo_cli needs "args": a list of words, for example ["status"].');
    if (REFUSED.includes(a.args[0])) return bad(`"orgtomo ${a.args[0]}" is not available through this server. It is a human action or an interactive command: the human runs it in a terminal.`);
    return { args: a.args };
  }
  return null;
}

// ------------------------------------------------------------------ strict mode

/** Commands that only read. `true`: every form of the command; a list: these sub-commands (undefined = no sub-command). */
const READS = {
  version: true, help: true, status: true, next: true, doctor: true,
  contract: ['show'], evidence: ['list', 'show'], claim: [undefined, 'list', 'show', 'status'], jobs: [undefined, 'list'], effects: [undefined, 'list', 'show'],
  brain: ['find', 'card', 'links', 'neighbors', 'runs-on', 'impact', 'unknowns', 'map', 'graph-tests', 'status', 'search', 'fact', 'object', 'tests', 'drift'],
  hosts: [undefined, 'list', 'conformance', 'fixture'], skills: [undefined, 'inventory', 'owners', 'settings', 'route', 'controls', 'candidate'],
  models: [undefined, 'list', 'catalogue'], people: ['list', 'show', 'brief'], meetings: ['plan', 'list', 'pending'], learn: ['list', 'patterns', 'observations'],
  discover: [undefined, 'status', 'next'], browser: [undefined, 'status'], migrate: [undefined, 'status', 'plan'],
  org: ['info', 'query', 'verify'], config: ['show'], obsidian: [undefined, 'status'],
};
/** Commands of the ticket workflow that change something. Open in strict mode only on a host verified with its guards in a sandbox. */
const WORKFLOW = {
  submit: true, verify: true, block: true, story: true, baseline: true, ticket: ['open', 'import'], evidence: ['brain', 'doc', 'file'],
  org: ['retrieve', 'backup', 'deploy', 'apex-run', 'test', 'canary', 'read'], brain: ['build', 'retrieve', 'sync', 'pack', 'witness', 'xray', 'health'],
  claim: ['assert'], effects: ['reconcile', 'interrupted'], jobs: ['reconcile'], handoff: ['pack', 'parity'], learn: ['propose'], people: ['propose'],
  meetings: ['ingest'], discover: ['run', 'check'], browser: ['login'], skills: ['run'],
};
const inTable = (table, [cmd, sub]) => table[cmd] === true || (Array.isArray(table[cmd]) && table[cmd].includes(sub && !String(sub).startsWith('--') ? sub : undefined));
/**
 * "read", "workflow", or "closed" (a human action, configuration, or a command this list does not know).
 * A reading command that is told to contact every org, or to read a folder the caller names, is not a plain read.
 */
export function commandClass(args) {
  if (args.some((w) => /^--plugin-dir(=|$)/.test(String(w)))) return 'closed';
  if (args[0] === 'doctor' && args.includes('--orgs')) return 'workflow';
  return inTable(READS, args) ? 'read' : inTable(WORKFLOW, args) ? 'workflow' : 'closed';
}

const TICKET = /^[A-Za-z][A-Za-z0-9_]*-[0-9]+$/;
/** Every word of a command that looks like a ticket key, wherever it stands (the command line reads a key in any position). */
const ticketWords = (args) => [...new Set(args.map((w) => String(w).replace(/^--ticket=/, '')).filter((w) => TICKET.test(w)))];

/**
 * Strict mode: is this command open, and as which role does it run? The role is
 * the engine's answer to "whose turn is it on this ticket", never the caller's word.
 * @returns {{actor: string}|{error: string}}
 */
export function strictGate(ctx, args, stated) {
  const refuse = (error, code) => ({ error: JSON.stringify({ error, code }) });
  if (!ctx.root || !ctx.cfg) return refuse('The workspace or its configuration cannot be read, so nothing is open in strict mode. A human runs: orgtomo doctor', 'BAD_CONFIG');
  const kind = commandClass(args);
  const sub = [READS[args[0]], WORKFLOW[args[0]]].some((t) => Array.isArray(t) && t.includes(args[1])) ? ` ${args[1]}` : '';
  const shown = `orgtomo ${args[0]}${sub}`;
  if (kind === 'closed') return refuse(`"${shown}" is not open through this server in strict mode. It is a human action, a configuration change or a command outside the ticket workflow. A human runs it in a terminal.`, 'HUMAN_ONLY');
  if (kind === 'workflow' && ctx.access !== 'workflow') return refuse(`"${shown}" changes something, and this server is read-only for this host. ${ctx.why || ''} Nothing was run, and nothing is run another way. A human does this step, or verifies the host first: orgtomo hosts conformance`.replace(/\s+/g, ' '), 'READ_ONLY_HOST');
  // One call is about one ticket, and the ticket is one that exists, spelled as it is. Otherwise the role of one ticket could be used on another.
  const words = ticketWords(args);
  const known = new Set(listTickets(ctx.root).map((t) => t.key));
  const opening = args[0] === 'ticket' && args[1] === 'open';
  const recorded = kind === 'workflow' || args.some((w) => /^--ticket(=|$)/.test(String(w)));
  if (words.length > 1) return refuse(`This call names more than one ticket (${words.join(', ')}). One call is about one ticket.`, 'MIXED_TICKETS');
  if (words.length && !known.has(words[0]) && !opening && recorded) return refuse(`There is no ticket ${words[0]} in this workspace (keys are spelled exactly as they were opened).`, 'NO_TICKET');
  const key = words.length && known.has(words[0]) ? words[0] : null;
  let due = [];
  if (key) { try { due = [...new Set((nextStep(ctx.root, ctx.cfg, key).do || []).map((s) => s.who).filter((w) => w && w !== 'human'))]; } catch { due = []; } }
  if (opening && !key) due = ['lead']; // a new ticket is opened by the Lead
  const said = stated === undefined || stated === null || stated === '' ? null : String(stated) === 'tomo-lead' ? 'lead' : String(stated);
  if (said === 'human') return refuse(`"actor" must be one of your team's roles. Got "${stated}".`, 'WRONG_ACTOR');
  if (said && due.includes(said)) return { actor: said };
  // A role the engine did not name is not taken from the caller. For a read it does not matter who asks; for anything recorded or changed it does.
  if (said && recorded) return refuse(`In strict mode the engine decides the role, not the caller. ${key ? `On ${key} it is now the turn of: ${due.join(', ') || 'the human'}.` : 'This call names no ticket, so no role is due.'} The role "${said}" was not taken.`, 'WRONG_ACTOR');
  if (recorded && !due.length) return refuse(key ? `On ${key} it is the human's turn. No agent role may change it or add to its record now.` : `"${shown}" needs a ticket whose turn it is.`, 'WRONG_ACTOR');
  return { actor: due[0] || NO_ROLE };
}

/** What this server serves: the workspace, its mode, the host that started it and what that host may do. */
export function serverContext(env = process.env) {
  const root = findWorkspace();
  let cfg = null;
  let problem;
  let raw = null;
  if (root) { try { raw = loadConfig(root); const { errors } = validateConfig(raw); if (errors.length) problem = `The configuration of this workspace is not valid: ${errors[0]}`; else cfg = raw; } catch (e) { problem = e.message; } }
  // The mode is read from the configuration as it is written, also when another part of it is not valid. When it cannot be read at all, strict.
  const mode = root && !raw ? 'strict' : mcpMode(raw, env);
  const host = HOST_IDS.includes(env.ORGTOMO_HOST) ? env.ORGTOMO_HOST : null;
  let a = { access: 'compatible', level: 'generated' };
  if (mode === 'strict') { try { a = root && cfg ? hostAccess(root, cfg, host, mode) : { access: 'read-only', level: 'generated', why: 'The workspace cannot be read.' }; } catch (e) { a = { access: 'read-only', level: 'generated', why: `The level of this host could not be read (${e.message}).` }; } }
  return { root, cfg, problem, mode, host, ...a };
}

/** The tools as tools/list shows them. Strict: everything on one page. Compatible: the four tools of 0.3 first, the typed tools on the next page. */
export function toolPage(mode, cursor) {
  if (mode === 'strict') return cursor === undefined ? { tools: [...TYPED_TOOLS, ...TOOLS.map((t) => (t.name === 'orgtomo_cli' ? { ...t, description: `${t.description} Strict mode: only commands of the ticket workflow, as the role the engine decides; read-only on a host that was not verified with its guards.` } : t))] } : null;
  if (cursor === undefined) return { tools: TOOLS, nextCursor: 'typed' };
  return cursor === 'typed' ? { tools: TYPED_TOOLS } : null;
}

/** The role a call runs as, or { error }. "human" is never accepted from a tool call. */
function actorOf(a = {}) {
  if (a.actor === undefined || a.actor === null || a.actor === '') return { actor: NO_ROLE };
  const name = String(a.actor) === 'tomo-lead' ? 'lead' : String(a.actor);
  let known = null;
  try { const root = findWorkspace(); if (root) known = Object.keys(loadConfig(root).agents.agents || {}); } catch { /* the command itself will report the configuration problem */ }
  if (name === 'human' || !/^[a-z][a-z0-9-]*$/.test(name) || (known && !known.includes(name))) return bad(`"actor" must be one of your team's roles${known ? `: ${known.join(', ')}` : ''}. Got "${a.actor}".`);
  return { actor: name };
}

/** The command that runs now, with the id of the request that started it. Tool calls run one at a time. */
let running = null;
let currentId = null;

/** Stop a command and everything it started under it (the Salesforce CLI, for one). */
function stop(child) {
  try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM'); else child.kill(); } catch { try { child.kill(); } catch { /* already gone */ } }
}

/** Run the CLI once, as the head of its own process group. Output beyond the limit is counted, not kept. */
function runCli(args, actor) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ORGTOMO_ACTOR: actor, ORGTOMO_VIA: 'mcp' }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    running = { id: currentId, child };
    let out = '';
    let err = '';
    let total = 0;
    child.stdout.setEncoding('utf8').on('data', (d) => { total += d.length; if (out.length < MAX_CHARS) out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { if (err.length < MAX_CHARS) err += d; });
    const timer = setTimeout(() => stop(child), Number(process.env.ORGTOMO_MCP_TIMEOUT_MS) || 900_000);
    const done = (r) => { clearTimeout(timer); if (running?.child === child) running = null; resolve(r); };
    child.on('error', (e) => done({ code: 1, out: '', err: `The orgtomo command could not be started: ${e.message}`, total: 0 }));
    child.on('close', (code, signal) => done({ code: code ?? 1, out, err: signal ? `${err}\nThe command was stopped (${signal}). It ran too long, was cancelled, or was ended from outside.` : err, total }));
  });
}

/** Result of tools/call: the CLI's stdout as text, or its stderr with isError. */
export async function callTool(name, a) {
  const say = (t, isError = false) => ({ content: [{ type: 'text', text: t }], isError });
  const ctx = serverContext();
  if (isTypedTool(name)) return callTyped(name, a, ctx);
  const cmd = cliArgs(name, a);
  if (!cmd) return say(`Unknown tool: ${name}`, true);
  if (cmd.error) return say(cmd.error, true);
  const who = ctx.mode === 'strict' ? strictGate(ctx, cmd.args, a?.actor) : actorOf(a);
  if (who.error) return say(who.error, true);
  const r = await runCli(cmd.args, who.actor);
  if (r.code !== 0) return say((r.err.trim() || r.out.trim() || `orgtomo ${cmd.args[0]} failed with exit code ${r.code}.`).slice(0, MAX_CHARS), true);
  if (r.total > MAX_CHARS) return say(`${r.out.slice(0, MAX_CHARS)}\n\n[Orgtomo: the output was cut at ${MAX_CHARS} of ${r.total} characters. Ask a narrower question: name one component, add a filter or a LIMIT, or read the file in the vault.]`);
  return say(r.out.trim() || '(no output)');
}

const info = () => ({ name: 'orgtomo', version: version() });
const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });

/**
 * Answer one JSON-RPC message.
 * @returns {Promise<object|null>} the reply, or null when none is due (notifications)
 */
export async function answer(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return rpcError(null, -32600, 'Invalid request');
  if (typeof msg.method !== 'string') return 'result' in msg || 'error' in msg ? null : rpcError(msg.id ?? null, -32600, 'Invalid request');
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return null; // a notification: notifications/initialized, notifications/cancelled ...
  const asked = params?._meta?.[VERSION_KEY];
  const modern = asked !== undefined || method === 'server/discover';
  if (asked !== undefined && ![...PER_REQUEST, ...HANDSHAKE].includes(asked)) return rpcError(id, -32022, 'Unsupported protocol version', { supported: [...PER_REQUEST, ...HANDSHAKE], requested: asked });
  // Results of the 2026-07-28 revision carry a result type and the server's identity; the older ones do not.
  const ok = (result, cache) => ({ jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result, ...(cache ? { ttlMs: 3_600_000, cacheScope: 'public' } : {}), _meta: { [SERVER_KEY]: info() } } : result });
  switch (method) {
    case 'initialize': return { jsonrpc: '2.0', id, result: { protocolVersion: HANDSHAKE.includes(params?.protocolVersion) ? params.protocolVersion : HANDSHAKE[0], capabilities: { tools: {} }, serverInfo: info(), instructions: INSTRUCTIONS } };
    case 'server/discover': return ok({ supportedVersions: [...PER_REQUEST, ...HANDSHAKE], capabilities: { tools: {} }, instructions: INSTRUCTIONS }, true);
    case 'ping': return ok({});
    case 'tools/list': {
      const page = toolPage(serverContext().mode, params?.cursor);
      return page ? ok(page, true) : rpcError(id, -32602, `Unknown cursor: ${params?.cursor}`);
    }
    case 'tools/call': {
      if (!TOOLS.some((t) => t.name === params?.name) && !isTypedTool(params?.name)) return rpcError(id, -32602, `Unknown tool: ${params?.name}`);
      return ok(await callTool(params.name, params.arguments || {}));
    }
    default: return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/**
 * Serve until stdin closes. Tool calls run one after another, because two
 * engine commands at once could write the same ticket. Everything else is
 * answered at once, also while a tool call runs. A cancelled call is stopped
 * and gets no reply.
 */
export function serve({ input = process.stdin, output = process.stdout } = {}) {
  const send = (reply) => { if (reply) output.write(`${JSON.stringify(reply)}\n`); };
  const cancelled = new Set();
  let queue = Promise.resolve();
  const end = () => { if (running) stop(running.child); };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => { end(); process.exit(0); });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send(rpcError(null, -32700, 'Parse error')); }
    if (msg?.method === 'notifications/cancelled') {
      const id = msg.params?.requestId;
      if (id === undefined || id === null) return undefined;
      cancelled.add(id);
      if (running?.id === id) stop(running.child);
      return undefined;
    }
    const reply = (r) => { if (!cancelled.delete(msg?.id)) send(r); };
    const work = () => answer(msg).then(reply, (e) => reply(rpcError(msg?.id ?? null, -32603, `Internal error: ${e.message}`)));
    if (msg?.method !== 'tools/call') return work();
    queue = queue.then(() => { if (cancelled.delete(msg.id)) return undefined; currentId = msg.id; return work(); });
    return undefined;
  });
  // When stdin closes, calls that were already sent still finish: an engine command is not cut off half way.
  return new Promise((resolve) => rl.on('close', () => queue.then(resolve)));
}
