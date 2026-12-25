// Minimal proof: what is kept from a browser run, and what never is.
//
// Kept: a short list of structured events (which step, which control by role
// and name, how it ended, on which host), the read-back of the saved record,
// and the scope (which org, which user, which check).
//
// Never kept, never shown to a model, never exported: a cookie, a login link
// or any address that carries a session, a token, the content of an inbox, and
// pictures nobody approved. Raw browser output (screenshots, traces, network
// recordings, video) is off unless safety.yaml switches it on, and even then
// it stays in a local folder and is not part of a receipt or an export.
//
// The filter runs first. Whatever a driver hands over goes through
// summarizeTrace() before the engine stores it, checks it or prints it, and
// every receipt and export passes assertExportable() before it is written.
import { browserDb } from './identity.js';
import { describe } from './locator.js';
import { redactInside } from '../mask.js';
import { hasStore } from '../store.js';
import { nowIso, fail } from '../util.js';

export const ARTIFACT_KINDS = ['screenshots', 'trace', 'har', 'video'];
export const LOGIN_LINK = '[login link removed]';

/** Which raw browser output is switched on. Everything is off unless safety.yaml says true. */
export function artifactPolicy(cfg) {
  const a = cfg?.safety?.browser?.artifacts || {};
  return Object.fromEntries(ARTIFACT_KINDS.map((k) => [k, a[k] === true]));
}

const SESSION_PARAMS = ['sid', 'otp', 'sessionid', 'session_id', 'access_token', 'refresh_token', 'id_token', 'code', 'token'];
const LOGIN_PATH = /\/secur\/frontdoor\.jsp$|\/services\/oauth2\/|\/secur\/login/i;

/**
 * What may be kept of an address: the host and the path. The query string is
 * always dropped; the path of a login link is dropped too.
 * @returns {{host: string, origin: string, path: string, login: boolean}|null} null when the text is not an address
 */
export function safeLocation(url) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  const login = LOGIN_PATH.test(u.pathname) || [...u.searchParams.keys()].some((k) => SESSION_PARAMS.includes(k.toLowerCase()));
  return { host: u.hostname.toLowerCase(), origin: u.origin, path: login ? LOGIN_LINK : u.pathname, login };
}

/**
 * Text that came from a driver or a browser error, made safe to keep or show:
 * every address loses its query string, a login link loses its path too, and a
 * session value written as name=value is cut out.
 */
export function safeText(text, max = 300) {
  return String(text ?? '')
    .replace(/https?:\/\/[^\s"'<>)]+/g, (u) => { const l = safeLocation(u); return l ? `${l.origin}${l.login ? ` ${LOGIN_LINK}` : l.path}` : '[address removed]'; })
    .replace(/\b(sid|sid_Client|otp|access_token|refresh_token|sessionId)=[^\s;&"']+/gi, '$1 [removed]')
    .slice(0, max);
}

// ------------------------------------------------------------------ the export gate

const COOKIE_KEY = /^(cookie|cookies|set-cookie|cookiejar|storagestate|storage_state)$/i;
const INBOX_KEY = /^(inbox|mailbox|mail|mail_body|email_body|message_body|verification_code|one_time_code)$/i;
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const RAW_FILE = /(\.(webm|mp4|har)|trace\.zip|\.trace)$/i;
const RAW_TYPES = ['screenshot', 'image', 'video', 'trace', 'har', 'snapshot-image'];
const TEXT_RULES = [
  ['cookie', /(^|[;\s"'])(sid|sid_Client|csssid|sfdc_lv2)=[^;\s"']{8,}/i],
  ['cookie', /\b(set-cookie|cookie)\s*:\s*\S+/i],
  ['session-url', /frontdoor\.jsp\?/i],
  ['session-url', /\/services\/oauth2\/singleaccess/i],
  ['session-url', /[?&](sid|otp|sessionId|session_id|access_token|refresh_token|id_token)=[^&\s"']+/i],
  ['token', /\b00D[A-Za-z0-9]{12,15}![A-Za-z0-9._]{20,}/],
  ['token', /\bBearer\s+[A-Za-z0-9._!-]{20,}/],
  ['inbox', /\b(verification|security|one[- ]time)\s+code\b[^\n]{0,40}\b\d{5,8}\b/i],
  ['image', /data:image\/[a-z+.-]+;base64,/i],
  ['image', /\b(iVBORw0KGgo|\/9j\/4AAQ)[A-Za-z0-9+/=]{40,}/],
];

/**
 * Look for things that must not leave the engine. Returns where each was
 * found and of which kind; never the value itself.
 * @param {unknown} value anything that is about to be stored, printed or exported
 * @param {{approvedImages?: string[]}} opts digests (sha256) of pictures a person approved
 * @returns {{kind: 'cookie'|'session-url'|'token'|'inbox'|'image'|'raw-artifact', at: string}[]}
 */
export function findBlocked(value, { approvedImages = [] } = {}) {
  const out = [];
  const approved = new Set(approvedImages.map((d) => String(d).toLowerCase()));
  const walk = (v, at) => {
    if (typeof v === 'string') {
      for (const [kind, re] of TEXT_RULES) if (re.test(v)) { out.push({ kind, at }); return; }
      if (RAW_FILE.test(v)) out.push({ kind: 'raw-artifact', at });
      else if (IMAGE_FILE.test(v)) out.push({ kind: 'image', at });
      return;
    }
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${at}[${i}]`)); return; }
    if (!v || typeof v !== 'object') return;
    const type = String(v.type || v.kind || '').toLowerCase();
    if (RAW_TYPES.includes(type)) {
      // A picture can be named in an export only by its digest, and only when a person approved that digest.
      const ok = type === 'image' && typeof v.sha256 === 'string' && approved.has(v.sha256.toLowerCase()) && v.data === undefined;
      if (!ok) out.push({ kind: ['trace', 'har', 'video'].includes(type) ? 'raw-artifact' : 'image', at });
      return;
    }
    if (['email', 'inbox', 'mail'].includes(type)) { out.push({ kind: 'inbox', at }); return; }
    for (const [k, x] of Object.entries(v)) {
      const here = at ? `${at}.${k}` : k;
      // A count ("cookies: 2 removed") is not content; text, a list or an object under such a name is.
      const empty = x === null || x === undefined || x === '' || typeof x === 'number' || typeof x === 'boolean' || (Array.isArray(x) && !x.length);
      if (COOKIE_KEY.test(k) && !empty) out.push({ kind: 'cookie', at: here });
      else if (INBOX_KEY.test(k) && !empty) out.push({ kind: 'inbox', at: here });
      else walk(x, here);
    }
  };
  walk(value, '');
  return out;
}

/**
 * Refuse to store, print or export something that holds a cookie, a session
 * address, a token, inbox content or a picture nobody approved.
 */
export function assertExportable(value, opts = {}) {
  const hits = findBlocked(value, opts);
  if (hits.length) {
    const kinds = [...new Set(hits.map((h) => h.kind))];
    fail(`Not stored and not exported: it holds ${kinds.join(', ')} (${hits.slice(0, 5).map((h) => h.at || 'the text').join(', ')}${hits.length > 5 ? ` and ${hits.length - 5} more` : ''}). Only the safe summary of a browser run leaves the engine.`, 'EXPORT_BLOCKED');
  }
  return value;
}

// ------------------------------------------------------------------ the safe summary

/**
 * Turn raw browser events (what a trace or a driver log holds) into the short,
 * safe list that may be kept. Cookies, headers, bodies, console text, pictures
 * and inbox content are counted and dropped; an address keeps its host and
 * path only; a login link keeps its host only.
 * @param {object[]} events raw events: { type: 'navigation'|'popup'|'request'|'response'|'action'|'console'|'screenshot'|..., ... }
 * @param {{safety?: object}} opts safety: the data rules used to mask typed values
 * @returns {{events: object[], hosts: string[], removed: Record<string, number>}}
 */
export function summarizeTrace(events, { safety = {} } = {}) {
  const removed = { login_links: 0, query_strings: 0, cookies: 0, headers: 0, bodies: 0, console: 0, images: 0, inbox: 0, requests: 0, other: 0 };
  const hosts = new Set();
  const out = [];
  for (const e of Array.isArray(events) ? events : []) {
    const type = String(e?.type || '').toLowerCase();
    if (e && typeof e === 'object') {
      if (e.headers) { removed.headers += 1; if (Object.keys(e.headers).some((k) => COOKIE_KEY.test(k))) removed.cookies += 1; }
      if (e.cookies || e.cookie) removed.cookies += 1;
      if (e.body !== undefined || e.postData !== undefined) removed.bodies += 1;
    }
    if (type === 'navigation' || type === 'popup' || type === 'redirect') {
      const loc = safeLocation(e.url);
      if (!loc) { removed.other += 1; continue; }
      if (loc.login) removed.login_links += 1;
      else if (/\?/.test(String(e.url))) removed.query_strings += 1;
      hosts.add(loc.host);
      out.push({ type: type === 'navigation' ? 'navigate' : type, host: loc.host, path: loc.path, ...(loc.login ? { note: 'a one-time login link was used; its address is not kept' } : {}) });
    } else if (type === 'action') {
      const target = e.locator ? describe(e.locator) : e.role ? describe({ role: e.role, name: e.name, scope: e.scope }) : null;
      out.push({ type: 'action', action: String(e.action || ''), ...(target ? { target } : {}), ...(typeof e.value === 'string' ? { value: redactInside(e.value, safety) } : {}), ...(e.outcome ? { outcome: String(e.outcome) } : {}) });
    } else if (type === 'request' || type === 'response') {
      removed.requests += 1;
      const loc = safeLocation(e.url);
      if (loc) hosts.add(loc.host);
    } else if (type === 'console' || type === 'log') removed.console += 1;
    else if (RAW_TYPES.includes(type)) removed.images += 1;
    else if (['email', 'inbox', 'mail'].includes(type)) removed.inbox += 1;
    else if (type === 'cookie' || type === 'cookies' || type === 'storage') removed.cookies += 1;
    else removed.other += 1;
  }
  return { events: out, hosts: [...hosts].sort(), removed };
}

/** One event of a run, in the form that is kept. A typed value is masked by the data rules; nothing else of the page is stored. */
export function safeEvent(e, safety = {}) {
  const out = { seq: e.seq, at: e.at, type: e.type };
  for (const k of ['step', 'action', 'outcome', 'code', 'reason', 'host', 'path', 'note', 'key', 'attempt', 'state', 'evidence']) if (e[k] !== undefined && e[k] !== null) out[k] = e[k];
  if (e.locator) out.target = describe(e.locator);
  if (typeof e.value === 'string') out.value = redactInside(e.value, safety);
  return out;
}

// ------------------------------------------------------------------ approved pictures

/** A person approves one picture, named by its digest, for export. */
export function approveImage(root, digest, { source = 'terminal', note = '' } = {}) {
  const d = String(digest || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(d)) fail('Name the picture by its full sha256 digest (64 characters).', 'BAD_DIGEST');
  const s = browserDb(root);
  s.tx(() => s.run('INSERT INTO browser_image_approvals (digest, approved_at, source, note) VALUES (?, ?, ?, ?) ON CONFLICT (digest) DO UPDATE SET approved_at = excluded.approved_at, source = excluded.source, note = excluded.note', d, nowIso(), source, String(note).slice(0, 200)));
  return { approved: d, by: 'human', source };
}
export const approvedImages = (root) => (hasStore(root) ? browserDb(root).all('SELECT digest FROM browser_image_approvals ORDER BY digest').map((r) => r.digest) : []);
