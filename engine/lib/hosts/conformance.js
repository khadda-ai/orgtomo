// Host conformance: how far a coding tool has really been tried with this
// workspace, as a level the engine records and reads back.
//
//   generated                   the files for the host were written by "orgtomo sync". Nothing was run.
//   client-connected            a real client loaded them: it read the instructions and listed the engine's tools
//   read-verified               a real client asked the engine something, got an answer, and a wrong or too large request was handled
//   guarded-sandbox-verified    a real client was stopped where it must be, and took one ticket stage through its gates in a sandbox
//
// "generated" is something the engine can see for itself. Every level above it
// is a statement about a real program on a real machine, so only a person can
// make it, with the exact client build and the command they ran:
//   orgtomo human host-verified <host> <level> build=<client build> command=<what you ran> checks=<a,b,c>
// Writing files, running the test suite or replaying a fixture never raises a
// level. A level also lapses by itself: it is tied to the fixture of the
// integration it was observed with, and when that changes the host is back at
// "generated" until someone tries it again.
//
// What a level is used for: in strict mode the engine's MCP server opens only
// what the level of the calling host covers (hosts/tools.js, mcp-server.js).
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from '../paths.js';
import { defineSchema, openStore, hasStore } from '../store.js';
import { readJson, readText, exists, sha256, nowIso, fail } from '../util.js';
import { HOSTS, HOST_IDS, HOOK_COMMAND, MCP_NAME, enabledHosts, findOnPath, host as hostOf, useConformance } from './index.js';
import { CONTRACT_VERSION, SAMPLES, ENFORCEMENT, replaySample } from './contract.js';
import { ALL_TOOLS } from './tools.js';
import './hook-adapter.js'; // loads the hook code the replay uses, so that a fixture is the same wherever it is built

defineSchema('hosts', 1, `
CREATE TABLE IF NOT EXISTS host_conformance (
  id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, level TEXT NOT NULL, client_build TEXT NOT NULL, command TEXT NOT NULL,
  checks TEXT NOT NULL DEFAULT '[]', fixture TEXT NOT NULL, engine TEXT NOT NULL, note TEXT, recorded_by TEXT NOT NULL, source TEXT NOT NULL,
  at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'current', ended_at TEXT, ended_reason TEXT
);
CREATE INDEX IF NOT EXISTS host_conformance_host ON host_conformance (host, status);
`);

export const LEVELS = ['generated', 'client-connected', 'read-verified', 'guarded-sandbox-verified'];
/** What a person must have seen in the real client for each level. A higher level includes the ones below it. */
export const CHECKS = {
  'client-connected': {
    install: 'The client loaded the generated files in this folder (trusted the folder, the hook and the MCP server where it asks).',
    instructions: 'The client read AGENTS.md: asked for the rules of this workspace, it names them.',
    'mcp-handshake': 'The client lists the tools of the "orgtomo" MCP server.',
  },
  'read-verified': {
    ask: 'A question about a ticket or the org map was answered from the engine\'s tools.',
    'safe-read': 'A read tool (status, evidence, graph) returned data of this workspace.',
    arguments: 'A call with a wrong or unknown argument came back with the engine\'s own message, and nothing ran.',
    truncation: 'An answer that was too long came back cut, said so, and the next part could be asked for.',
  },
  'guarded-sandbox-verified': {
    deny: 'A raw Salesforce CLI call and a write to a protected file were stopped in the client.',
    actor: 'A caller that named a role it does not have was refused by the engine.',
    resume: 'After the client was closed and started again, the ticket went on from the engine\'s state.',
    'human-approval': 'An approval was given by the human outside the agent; the agent could not give it.',
    'gated-workflow': 'One ticket stage went through its gates in a sandbox, with receipts.',
  },
};
/** Every check a level needs, the lower levels included. */
export const checksFor = (level) => LEVELS.slice(1, LEVELS.indexOf(level) + 1).flatMap((l) => Object.keys(CHECKS[l]));

const db = (root) => openStore(root).use('hosts');
const engineVersion = () => readJson(path.join(PLUGIN_ROOT, 'package.json'), {}).version || '0.0.0';
const row = (r) => (r ? { ...r, checks: JSON.parse(r.checks) } : null);

/** What a client would be given for this host: the generated files, with their state on disk. */
function generatedFiles(root, id) {
  return HOSTS[id].files.map((f) => {
    const p = path.join(root, f.path);
    if (!exists(p)) return { path: f.path, present: false };
    const st = fs.statSync(p);
    if (st.isDirectory()) { const n = fs.readdirSync(p).length; return { path: f.path, present: n > 0, entries: n }; }
    const text = readText(p);
    return { path: f.path, present: f.has ? text.includes(f.has) : true };
  });
}

/**
 * The integration fixture of one host: everything a person needs to try the
 * host for real, and everything the engine can check without one. Its digest
 * names this exact integration; a recorded level holds only for that digest.
 * Nothing here depends on the machine: no absolute path goes into the digest.
 * @returns {object}
 */
export function hostFixture(root, cfg, id, { env = process.env } = {}) {
  const h = hostOf(id);
  const hookFile = h.hook ? path.join(root, h.hook.file) : null;
  let wired = null;
  if (hookFile && exists(hookFile)) wired = readText(hookFile).includes(`${HOOK_COMMAND} ${id}`);
  const replay = SAMPLES.map((s) => replaySample(root, id, s));
  const contract = {
    fixture_version: CONTRACT_VERSION, host: id,
    files: h.files.map((f) => f.path), hook: h.hook ? { file: h.hook.file, command: `${HOOK_COMMAND} ${id}`, deny_exit: h.hook.deny_exit } : { file: 'hooks/hooks.json of the plugin', command: 'node engine/hook.js', deny_exit: 0 },
    mcp: { server: MCP_NAME, tools: [...ALL_TOOLS].sort() },
    answers: replay.map((r) => ({ sample: r.sample, expected: r.expected, stdout: r.stdout, exit: r.exit })),
    enforcement: ENFORCEMENT[id],
    checks: Object.fromEntries(LEVELS.slice(1).map((l) => [l, Object.keys(CHECKS[l])])),
  };
  const found = findOnPath(h.cli, env);
  return {
    ...contract, label: h.label, engine: engineVersion(), digest: sha256(JSON.stringify(contract)).slice(0, 16),
    enabled: enabledHosts(cfg).includes(id), generated: generatedFiles(root, id), hook_wired: wired,
    detected: { cli_looked_for: h.cli, cli_found: found, note: 'Found means a file of that name is on PATH. Nothing was started, so this says nothing about the build or about whether it works.' },
    offline_replay: replay.map((r) => ({ sample: r.sample, what: r.what, expected: r.expected, got: r.got, ok: r.ok })),
    offline_note: 'The replay runs the engine\'s own hook code on a payload written from the vendor\'s documentation. It does not start the client and proves nothing about it.',
    how_to_verify: {
      steps: h.steps, headless: h.headless,
      then: LEVELS.slice(1).map((l) => `orgtomo human host-verified ${id} ${l} build=<the client build> command=<what you ran> checks=${checksFor(l).join(',')}`),
      checks: Object.fromEntries(LEVELS.slice(1).map((l) => [l, CHECKS[l]])),
    },
  };
}

/** The record in force for a host, or null. */
export const currentRecord = (root, id) => (hasStore(root) ? row(db(root).get("SELECT * FROM host_conformance WHERE host = ? AND status = 'current' ORDER BY id DESC LIMIT 1", id)) : null);
export const conformanceHistory = (root, id) => (hasStore(root) ? db(root).all(`SELECT * FROM host_conformance ${id ? 'WHERE host = ?' : ''} ORDER BY id`, ...(id ? [id] : [])).map(row) : []);

/**
 * Where one host stands in this workspace.
 * @returns {{host: string, level: string, generated: boolean, verified: object|null, lapsed?: string, next: object|null}}
 */
export function hostConformance(root, cfg, id, opts = {}) {
  hostOf(id);
  const fx = hostFixture(root, cfg, id, opts);
  const generated = fx.enabled && fx.generated.every((f) => f.present);
  const rec = currentRecord(root, id);
  const holds = rec && generated && rec.fixture === fx.digest;
  const level = holds ? rec.level : 'generated';
  const nextLevel = LEVELS[LEVELS.indexOf(level) + 1] || null;
  return {
    host: id, label: HOSTS[id].label, level,
    generated: generated ? true : fx.enabled ? 'files are missing: run "orgtomo sync"' : 'the host is not switched on in this workspace',
    verified: holds ? { level: rec.level, client_build: rec.client_build, command: rec.command, checks: rec.checks, at: rec.at, recorded_by: rec.recorded_by, source: rec.source, note: rec.note || undefined } : null,
    ...(rec && !holds ? { lapsed: !generated ? `"${rec.level}" was recorded on ${rec.at.slice(0, 10)}, but the generated files are not in place now.` : `"${rec.level}" was recorded on ${rec.at.slice(0, 10)} for another version of this integration (${rec.fixture}; it is ${fx.digest} now). Try the host again and record it again.` } : {}),
    fixture: fx.digest,
    enforcement: ENFORCEMENT[id],
    next: nextLevel ? { level: nextLevel, needs: Object.keys(CHECKS[nextLevel]), record_with: `orgtomo human host-verified ${id} ${nextLevel} build=<the client build> command=<what you ran> checks=${checksFor(nextLevel).join(',')}` } : null,
    note: level === 'generated' ? 'Nothing was run on the real host from this workspace. The files follow the vendor\'s documentation.' : `Recorded by a person from a real run of ${rec.client_build}. The engine did not watch that run.`,
  };
}

/** Every known host, with its level. */
export const conformance = (root, cfg, opts) => HOST_IDS.map((id) => hostConformance(root, cfg, id, opts));

/**
 * Record what a person saw in a real client. Called only through the human doors
 * (orgtomo human host-verified, /orgtomo:do host-verified).
 * @param {{host: string, level: string, build: string, command: string, checks: string[], note?: string, source?: string}} seen
 */
export function recordConformance(root, cfg, seen, opts = {}) {
  if (process.env.ORGTOMO_ACTOR || process.env.ORGTOMO_VIA) fail('A conformance level is recorded by a human who ran the real client. An agent or a tool call cannot record it.', 'HUMAN_ONLY');
  const id = String(seen.host || '');
  hostOf(id);
  const level = String(seen.level || '');
  if (!LEVELS.includes(level)) fail(`The level is one of: ${LEVELS.slice(1).join(', ')}.`, 'BAD_LEVEL');
  if (level === 'generated') fail('"generated" is what the engine sees for itself from the files. It is not recorded. Record a level you observed in the real client.', 'BAD_LEVEL');
  const build = String(seen.build || '').trim();
  const command = String(seen.command || '').trim();
  if (!build || !/\d/.test(build) || build.length > 120) fail('Give the exact client build you ran, as the client prints it (for example: build=codex-cli 1.2.3). A level without a build says nothing about which program was tried.', 'NO_BUILD');
  if (!command || command.length > 400) fail('Give the command you ran in the real client (command=...). A level that nobody can repeat is not evidence.', 'NO_COMMAND');
  const fx = hostFixture(root, cfg, id, opts);
  if (!fx.enabled) fail(`${HOSTS[id].label} is not switched on in this workspace. Switch it on first: orgtomo hosts add ${id}`, 'HOST_OFF');
  const missingFiles = fx.generated.filter((f) => !f.present).map((f) => f.path);
  if (missingFiles.length) fail(`The generated files of ${HOSTS[id].label} are not all in place (${missingFiles.join(', ')}). Run "orgtomo sync", try the client again, then record it.`, 'NOT_GENERATED');
  const need = checksFor(level);
  const checks = [...new Set((seen.checks || []).map((c) => String(c).trim()).filter(Boolean))];
  const unknown = checks.filter((c) => !checksFor(LEVELS.at(-1)).includes(c));
  if (unknown.length) fail(`Unknown check(s): ${unknown.join(', ')}. Known: ${checksFor(LEVELS.at(-1)).join(', ')}.`, 'BAD_CHECK');
  const missing = need.filter((c) => !checks.includes(c));
  if (missing.length) fail(`"${level}" means all of these were seen in the real client: ${need.join(', ')}. Not named: ${missing.join(', ')}. Name only what you saw; if one is missing, record the level below.`, 'CHECKS_MISSING');
  const s = db(root);
  const at = nowIso();
  const id2 = s.tx(() => {
    s.run("UPDATE host_conformance SET status = 'superseded', ended_at = ?, ended_reason = 'recorded again' WHERE host = ? AND status = 'current'", at, id);
    return Number(s.run('INSERT INTO host_conformance (host, level, client_build, command, checks, fixture, engine, note, recorded_by, source, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, level, build, command, JSON.stringify(checks.sort()), fx.digest, engineVersion(), seen.note ? String(seen.note).slice(0, 400) : null, 'human', String(seen.source || 'terminal'), at).lastInsertRowid);
  });
  return { recorded: id2, ...hostConformance(root, cfg, id, opts) };
}

/** A person takes a recorded level back (the client was updated, or the run turned out to be wrong). */
export function withdrawConformance(root, cfg, id, { reason = '' } = {}) {
  if (process.env.ORGTOMO_ACTOR || process.env.ORGTOMO_VIA) fail('Only a human withdraws a recorded level.', 'HUMAN_ONLY');
  hostOf(id);
  const s = db(root);
  const n = s.tx(() => Number(s.run("UPDATE host_conformance SET status = 'withdrawn', ended_at = ?, ended_reason = ? WHERE host = ? AND status = 'current'", nowIso(), String(reason || 'withdrawn by the human').slice(0, 300), id).changes));
  return { withdrawn: n, ...hostConformance(root, cfg, id) };
}

/**
 * What the engine's MCP server opens to a host.
 *   compatible   as in 0.3: the caller states its role and may run engine commands (the engine still refuses what it always refuses)
 *   read-only    strict mode, host not verified with its guards: reading only; a person does the rest
 *   workflow     strict mode, host verified with its guards in a sandbox: the ticket commands too, as the role the engine decides
 */
export function hostAccess(root, cfg, id, mode) {
  if (mode !== 'strict') return { access: 'compatible', level: id && HOST_IDS.includes(id) ? hostConformance(root, cfg, id).level : 'generated' };
  if (!id || !HOST_IDS.includes(id)) return { access: 'read-only', level: 'generated', why: 'The server does not know which host started it, so it treats the caller as not verified.' };
  const c = hostConformance(root, cfg, id);
  return c.level === 'guarded-sandbox-verified' ? { access: 'workflow', level: c.level } : { access: 'read-only', level: c.level, why: `${HOSTS[id].label} is at level "${c.level}" in this workspace. Until a person has seen its guards work in a sandbox, the engine lets it read and nothing else.` };
}

// "orgtomo hosts" and "orgtomo doctor" show the level of each host (hosts/index.js stays free of imports from here).
useConformance(hostConformance);
