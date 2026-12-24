// Looking for secrets in files: a session cookie, a login link, an address
// that carries a session, an access token, a private key.
//
// Two ways of looking, used together:
//   by shape      text that looks like one of the things above
//   by value      a value the caller knows to be secret in this run (the id of
//                 a session the stand-in org gave out, the code of a one-time
//                 link). This finds a leak whatever it is wrapped in.
//
// A finding says where and of which kind. It never holds the value itself, so
// a report about leaks cannot leak.
import fs from 'node:fs';
import path from 'node:path';
import { exists } from '../util.js';

/** kind, pattern. Read from a file as bytes, so the rules also see text inside a database file. */
export const LEAK_RULES = [
  ['cookie', /(^|[;\s"'])(sid|sid_Client|csssid|sfdc_lv2)=[^;\s"']{8,}/i],
  ['cookie', /\b(set-cookie|cookie)\s*:\s*[^\s"',;]{8,}/i],
  ['login-link', /frontdoor\.jsp\?/i],
  ['login-link', /\/services\/oauth2\/singleaccess/i],
  ['session-address', /[?&](sid|otp|sessionId|session_id|access_token|refresh_token|id_token)=[^&\s"']+/i],
  ['secret', /\b00D[A-Za-z0-9]{12,15}![A-Za-z0-9._]{20,}/],
  ['secret', /\bBearer\s+[A-Za-z0-9._!-]{20,}/],
  ['secret', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
export const LEAK_KINDS = ['cookie', 'login-link', 'session-address', 'secret', 'known-secret'];

/**
 * The kinds of secret a text holds.
 * @param {string} text
 * @param {{secrets?: string[]}} opts secrets: values known to be secret (looked for as they are)
 * @returns {string[]} kinds, each once; empty when nothing was found
 */
export function leaksIn(text, { secrets = [] } = {}) {
  const t = String(text ?? '');
  const out = new Set();
  for (const [kind, re] of LEAK_RULES) if (re.test(t)) out.add(kind);
  for (const s of secrets) if (typeof s === 'string' && s.length >= 6 && t.includes(s)) { out.add('known-secret'); break; }
  return [...out];
}

/**
 * Look through every file of a folder.
 * @param {string} dir
 * @param {{since?: number|null, skip?: string[], secrets?: string[], maxBytes?: number}} opts
 *   since: only files changed at or after this time (milliseconds); skip: paths inside dir that are not looked at
 * @returns {{dir: string, files: number, not_read: string[], hits: {file: string, kind: string}[]}}
 */
export function scanFolder(dir, { since = null, skip = [], secrets = [], maxBytes = 64 * 1024 * 1024 } = {}) {
  const out = { dir, files: 0, not_read: [], hits: [] };
  if (!exists(dir)) return out;
  const skipped = skip.map((s) => path.resolve(dir, s));
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (skipped.some((s) => p === s || p.startsWith(s + path.sep))) continue;
      if (e.isSymbolicLink()) continue; // a link is not something the run wrote here
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.isFile()) continue;
      const rel = path.relative(dir, p).split(path.sep).join('/');
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      // One second of slack: some file systems keep times in whole seconds.
      if (since !== null && st.mtimeMs < since - 1000) continue;
      if (st.size > maxBytes) { out.not_read.push(rel); continue; }
      out.files += 1;
      for (const kind of leaksIn(fs.readFileSync(p, 'latin1'), { secrets })) out.hits.push({ file: rel, kind });
    }
  };
  walk(dir);
  return out;
}
