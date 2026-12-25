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
import { hasStore, readLayout } from './store.js';
import { fileURLToPath } from 'node:url';
import { DEMO_MARKER, DEMO_ROOT_ENV } from '../demo/sim-sf.mjs';
import { fail } from './util.js';
import { safeText, findBlocked } from './browser/proof.js';
import { scanText, maskAddress } from './guards/data.js';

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

// What a failed call says goes a long way: into the error an agent reads, the reason a ticket is blocked with, the
// learning log, the pages of the vault and the answers of the MCP server. So it is cleaned here, once, before it
// leaves this file. The work is done by what the engine already has: safeText() (browser/proof.js) for links and for
// session values written as name=value, scanText() and maskAddress() (guards/data.js) for user names that are
// addresses, and findBlocked() (browser/proof.js) as the last check. Three shapes that those do not take out by
// themselves are named here, and nowhere else.
/** A session id as the org hands it out: the org id, "!", then the secret part. */
const SESSION_ID = /\b00D[A-Za-z0-9]{12,15}![A-Za-z0-9._-]{8,}/g;
/** "Bearer <value>" and "OAuth <value>" of an Authorization header. */
const BEARER = /\b(Bearer|OAuth)\s+[A-Za-z0-9._!~+/=-]{8,}/g;
/** A secret written with its name: accessToken: "...", refresh token = ..., client_secret=..., password: ... (as JSON, as a header, or in a sentence). */
const NAMED = /\b(access[_ -]?token|refresh[_ -]?token|id[_ -]?token|session[_ -]?id|client[_ -]?secret|sfdx[_ -]?auth[_ -]?url|password|passwd|sid|otp)\b(["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi;
/** The login address the CLI can print for an org. It starts with the scheme "force" and holds the client, its secret and the refresh token before the host. */
const AUTH_URL = /\bforce:\/\/[^\s"'<>]+/g;
const REMOVED = '[removed]';

/**
 * The text of a CLI message, made safe to keep, show and hand on. Values are taken out; the words stay, so a person
 * (and the engine, which reads words such as "expired" in a message) can still see what failed.
 *   - a session id, a bearer value, an access or refresh token, a password, a one-time code: removed
 *   - a link: its query string is dropped; of a login link only the host stays
 *   - a user name in the shape of an address: masked (j***.d***@c***.com)
 * A text that still looks like a session value after that is not handed on at all.
 * @param {unknown} text
 * @param {number} [max] the most characters to keep
 * @returns {string}
 */
export function safeCliText(text, max = 4000) {
  if (text === undefined || text === null || text === '') return '';
  let out = String(text).replace(AUTH_URL, '[login link removed]').replace(SESSION_ID, REMOVED);
  out = safeText(out, Infinity).replace(BEARER, `$1 ${REMOVED}`).replace(NAMED, `$1$2${REMOVED}`);
  for (const f of scanText(out, {})) if (f.type === 'email') out = out.split(f.value).join(maskAddress(f.value));
  if (findBlocked(out).some((b) => ['cookie', 'session-url', 'token'].includes(b.kind))) return 'The CLI gave a message that holds what looks like a session value. The message is not kept or shown. Run the command yourself to read it.';
  return out.slice(0, max);
}

/**
 * Run the Salesforce CLI and return its parsed JSON result.
 * @param {string[]} args
 * @param {{cwd?: string, home?: string|null}} opts home: the login folder to use instead of the user's own
 */
/** The stand-in that answers for the two orgs of a demo project. It has no login, no browser and no network. */
const SIMULATOR = fileURLToPath(new URL('../demo/sim-sf.mjs', import.meta.url));
const samePath = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; } };
const isDemoRoot = (root) => { try { return readLayout(root).demo?.marker === DEMO_MARKER; } catch { return false; } };

/**
 * Which program is the Salesforce CLI for this workspace.
 * A demo project always gets the simulator, whatever the environment says: a demo never meets a real org.
 * Every other workspace never gets it: a real project is never answered by a simulation.
 * @param {string|null} root workspace folder, or null when the call belongs to no workspace
 * @returns {{bin: string, env: object}}
 */
export function cliFor(root) {
  const set = process.env.ORGTOMO_SF_BIN || null;
  if (root && isDemoRoot(root)) return { bin: SIMULATOR, env: { [DEMO_ROOT_ENV]: fs.realpathSync(root) } };
  if (set && samePath(set, SIMULATOR)) fail('The simulator of the demo stands for the Salesforce CLI only inside a demo project, and this workspace is not one. Nothing was run.', 'NOT_A_DEMO');
  return { bin: set || 'sf', env: {} };
}

export function runSf(args, { cwd, home, bin = process.env.ORGTOMO_SF_BIN || 'sf', env = {} } = {}) {
  const res = spawnSync(bin, [...args, '--json'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...childEnv(process.env, { home }), ...env } });
  if (res.error) fail(`Could not run the Salesforce CLI ("${bin}"): ${res.error.message}. Is it installed and on PATH?`, 'NO_SF');
  let json;
  try { json = JSON.parse(res.stdout); } catch { json = null; }
  // the message is cleaned before it leaves this function: see safeCliText
  if (!json) return { ok: false, status: res.status ?? 1, message: safeCliText((res.stderr || res.stdout || '').trim(), 2000), result: null };
  return { ok: json.status === 0 && res.status === 0, status: json.status, message: safeCliText(json.message), name: typeof json.name === 'string' ? safeCliText(json.name, 200) : json.name, result: json.result ?? null };
}

/** A runner bound to one workspace: it picks the login folder of the org it is asked about. */
// every call is counted (how many, how long, how many failed or were repeated), never what was asked
export const sfRunner = (root, cfg) => (args, o, opts = {}) => timed(root, () => runSf(args, { ...opts, ...cliFor(root), home: o ? authHome(root, cfg, o.name) : null }), { args });
