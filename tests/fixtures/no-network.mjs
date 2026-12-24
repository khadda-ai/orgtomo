// Loaded before every test process (see scripts/test.mjs). Offline means
// offline: a test that reaches for the network or for a real command-line tool
// fails at that line, instead of passing by luck on one machine.
//
//   - sockets and fetch: only this machine (127.0.0.1, ::1, localhost) and local pipes
//   - child processes: the real Salesforce CLI, GitHub CLI, curl, ssh and friends are refused;
//     the stand-in Salesforce CLI (ORGTOMO_SF_BIN) is the only "sf" a test may run
//   - ORGTOMO_HOME: never the developer's own folder
import net from 'node:net';
import dns from 'node:dns';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const LOCAL = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1', '0.0.0.0', '::']);
const REAL_TOOLS = new Set(['sf', 'sfdx', 'gh', 'curl', 'wget', 'ssh', 'scp', 'nc', 'telnet', 'npx', 'claude', 'codex', 'cursor-agent']);
const journal = process.env.ORGTOMO_OFFLINE_JOURNAL;
const note = (line) => { if (journal) { try { fs.appendFileSync(journal, `${line}\n`); } catch { /* the denial itself is what matters */ } } };
const deny = (what) => {
  note(`DENIED ${what}`);
  const e = new Error(`Offline test: ${what} is not allowed. Tests use the stand-in tools in tests/fixtures and never leave this machine.`);
  e.code = 'ORGTOMO_OFFLINE';
  return e;
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const o = first && typeof first === 'object' ? first : { port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined };
  if (!o.path) {
    const host = String(o.host || 'localhost').toLowerCase();
    if (!LOCAL.has(host)) throw deny(`a connection to ${host}:${o.port}`);
  }
  return connect.apply(this, args);
};

const lookup = dns.lookup;
dns.lookup = function (hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  if (!LOCAL.has(String(hostname).toLowerCase())) { const e = deny(`a name lookup for ${hostname}`); if (typeof cb === 'function') return process.nextTick(cb, e); throw e; }
  return lookup.call(dns, hostname, options, callback);
};

const realFetch = globalThis.fetch;
if (realFetch) {
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!LOCAL.has(url.hostname.replace(/^\[|\]$/g, '').toLowerCase())) throw deny(`a request to ${url.hostname}`);
    return realFetch(input, init);
  };
}

const allowedSf = () => (process.env.ORGTOMO_SF_BIN ? path.resolve(process.env.ORGTOMO_SF_BIN) : null);
const checkCommand = (command) => {
  const text = String(command || '');
  const name = path.basename(text.trim().split(/\s+/)[0] || '');
  if (!REAL_TOOLS.has(name)) return;
  if ((name === 'sf' || name === 'sfdx') && allowedSf() && path.resolve(text) === allowedSf()) return;
  throw deny(`running the real "${name}" command`);
};
for (const fn of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const real = childProcess[fn];
  childProcess[fn] = function (command, ...rest) { checkCommand(command); return real.call(childProcess, command, ...rest); };
}
syncBuiltinESMExports();

if (!process.env.ORGTOMO_HOME) process.env.ORGTOMO_HOME = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-home-')), '.orgtomo');
process.env.ORGTOMO_OFFLINE = '1';
// The engine waits between two status requests of a deploy job. The stand-in answers at once, so tests do not wait.
if (process.env.ORGTOMO_POLL_MS === undefined) process.env.ORGTOMO_POLL_MS = '0';
