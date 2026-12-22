// MCP server: gives any host the engine as four tools. Started by `orgtomo mcp`.
//
// Transport: stdio, one JSON-RPC 2.0 message per line. Nothing but JSON-RPC is
// ever written to stdout.
//
// Every tool runs the orgtomo CLI itself (this Node, this cli.js), so there is
// exactly one code path and the engine's own refusals apply. Human-only
// commands are refused by the CLI because the call carries an actor and has no
// terminal.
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
import { loadConfig } from './config.js';
import { readJson } from './util.js';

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
const INSTRUCTIONS = 'Orgtomo engine. Ask orgtomo_next what to do on a ticket and do what it says. Org access goes only through these tools. Production is read-only. Approvals and deploys belong to the human.';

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
  const cmd = cliArgs(name, a);
  if (!cmd) return say(`Unknown tool: ${name}`, true);
  if (cmd.error) return say(cmd.error, true);
  const who = actorOf(a);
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
    case 'tools/list': return ok({ tools: TOOLS }, true);
    case 'tools/call': {
      if (!TOOLS.some((t) => t.name === params?.name)) return rpcError(id, -32602, `Unknown tool: ${params?.name}`);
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
