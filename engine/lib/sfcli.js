// The one place that starts the Salesforce CLI.
//
// The child process gets a small, named environment, not a copy of ours: no
// API keys of other services, no tokens that happen to be exported in the
// shell. With safety.yaml credentials.isolation "per-org" every org of a
// project also has its own CLI login folder, so the login for the build
// sandbox and the login for the test sandbox are different files, and a
// process working on one cannot use the other.
import fs from 'node:fs';
import { timed } from './usage.js';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { orgtomoHome, projectOf } from './scope.js';
import { hasStore } from './store.js';
import { fail } from './util.js';

const PASS = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TZ', 'TERM', 'TMPDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_OPTIONS', 'NODE_PATH', 'NVM_DIR', 'NVM_BIN', 'FORCE_COLOR', 'NO_COLOR']);
const PASS_PREFIX = /^(LC_|XDG_|SF_|SFDX_|FAKE_SF_|ORGTOMO_OFFLINE)/;
/** Names that carry a credential even though their prefix is allowed. */
const SECRET = /(TOKEN|SECRET|PASSWORD|PASSWD|AUTH_URL|CLIENT_SECRET|JWT|PRIVATE_KEY|API_KEY|ACCESS_KEY|SESSION)/i;

/** The environment a Salesforce CLI child process gets. */
export function childEnv(source = process.env, { home } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(source)) if ((PASS.has(k) || PASS_PREFIX.test(k)) && !SECRET.test(k)) env[k] = v;
  env.SF_DISABLE_TELEMETRY = 'true';
  env.SFDX_AUTO_DEPLOY = '';
  if (home) { env.HOME = home; env.USERPROFILE = home; }
  return env;
}

export const credentialIsolation = (cfg) => (cfg?.safety?.credentials?.isolation === 'per-org' ? 'per-org' : 'shared');

/** The CLI login folder of one org of one project (per-org isolation only). */
export function authHome(root, cfg, orgName) {
  if (credentialIsolation(cfg) !== 'per-org' || !hasStore(root)) return null;
  const dir = path.join(orgtomoHome(), 'auth', projectOf(root).projectId, orgName);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Run the Salesforce CLI and return its parsed JSON result.
 * @param {string[]} args
 * @param {{cwd?: string, home?: string|null}} opts home: the login folder to use instead of the user's own
 */
export function runSf(args, { cwd, home } = {}) {
  const bin = process.env.ORGTOMO_SF_BIN || 'sf';
  const res = spawnSync(bin, [...args, '--json'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: childEnv(process.env, { home }) });
  if (res.error) fail(`Could not run the Salesforce CLI ("${bin}"): ${res.error.message}. Is it installed and on PATH?`, 'NO_SF');
  let json;
  try { json = JSON.parse(res.stdout); } catch { json = null; }
  if (!json) return { ok: false, status: res.status ?? 1, message: (res.stderr || res.stdout || '').trim().slice(0, 2000), result: null };
  return { ok: json.status === 0 && res.status === 0, status: json.status, message: json.message || '', name: json.name, result: json.result ?? null };
}

/** A runner bound to one workspace: it picks the login folder of the org it is asked about. */
// every call is counted (how many, how long, how many failed or were repeated), never what was asked
export const sfRunner = (root, cfg) => (args, o, opts = {}) => timed(root, () => runSf(args, { ...opts, home: o ? authHome(root, cfg, o.name) : null }), { args });
