// Helpers of the workbench tests: a demo project made once per test file, a
// panel server on a free port, the screens of the workbench as plain nodes,
// and texts a ticket or a note could carry to try to become markup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHandler } from '../../../engine/lib/ui-server.js';
import { createDemo } from '../../../engine/lib/demo.js';
import { closeStore } from '../../../engine/lib/store.js';
import { panelWords } from '../../../engine/lib/ui/words.js';
import { makeWords } from '../../../engine/ui/words.js';
import { walk } from '../../../engine/ui/vnode.js';

const DEFAULT_TOKEN = 'workbench-test-token-0123';

let demo = null;
/** The demo project, made once. Calling this also points the process at the demo's own machine folder. */
export function theDemo() {
  if (!demo) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-demo-test-'));
    const home = path.join(base, '_home', '.orgtomo');
    process.env.ORGTOMO_HOME = home;
    process.env.ORGTOMO_CLAUDE_HOME = path.join(base, '_home', '.claude');
    process.env.ORGTOMO_SF_HOME = path.join(base, '_home', '.sf');
    const root = path.join(base, 'demo');
    const made = createDemo(root);
    demo = { base, home, root: fs.realpathSync(root), made, project: made.project };
  }
  process.env.ORGTOMO_HOME = demo.home;
  return demo;
}
export function dropDemo() {
  if (!demo) return;
  closeStore(demo.root);
  fs.rmSync(demo.base, { recursive: true, force: true });
  demo = null;
}

/**
 * Start the panel for a workspace on a free port.
 * @param {object} opts passed on to the handler; `token` sets the access token (the page reads a token of hex digits from its address)
 * @returns {Promise<{port: number, origin: string, call: Function, close: Function}>}
 *   call(path, { body, headers, token }) answers { status, json, type }. A request with a body is a POST with JSON.
 */
export async function serve(root, opts = {}) {
  const TOKEN = opts.token || DEFAULT_TOKEN;
  let handler = null;
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  handler = createHandler(root, TOKEN, port, opts);
  const origin = `http://127.0.0.1:${port}`;
  const call = async (p, { body, headers = {}, token = TOKEN, raw } = {}) => {
    const res = await fetch(`${origin}${p}`, { method: body !== undefined || raw !== undefined ? 'POST' : 'GET', headers: { ...(token === null ? {} : { 'x-orgtomo-token': token }), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null), type: res.headers.get('content-type'), csp: res.headers.get('content-security-policy') };
  };
  /** A request as the panel's own page sends it: with its origin. */
  const act = (pid, body, headers = {}) => call(`/api/p/${pid}/human`, { body, headers: { origin, ...headers } });
  return { port, origin, call, act, close: () => new Promise((r) => server.close(r)) };
}

/** The words of the panel in one language, as the browser gets them. */
export const wordsIn = (lang, opts) => makeWords(panelWords(lang, opts));

/** Texts that try to become something else than text. Each one carries the marker ZZTOP so that it can be found again. */
export const HOSTILE = {
  image: '<img src=x onerror=alert("ZZTOP")>',
  script: '<script>alert("ZZTOP")</script>',
  link: '[ZZTOP click here](https://evil.example/login)',
  url: 'https://evil.example/ZZTOP',
  scheme: 'javascript:alert("ZZTOP")',
  button: '<button onclick="ZZTOP()">Approve</button>',
};
export const MARK = 'ZZTOP';

/** Every attribute value of a tree, with the element and the attribute it sits on. */
export function attrsOf(tree) {
  const out = [];
  walk(tree, (n) => { for (const [k, val] of Object.entries(n.attrs || {})) out.push({ tag: n.tag, attr: k, value: k === 'on' ? JSON.stringify(val) : String(val) }); });
  return out;
}
/** Every piece of text of a tree, each with the element it sits in. */
export function textsOf(tree) {
  const out = [];
  walk(tree, (n) => { for (const k of n.kids || []) if (typeof k === 'string') out.push({ tag: n.tag, text: k }); });
  return out;
}
/** The text of every <code> element: ids, API names and other values that are never translated. */
export function codesOf(tree) {
  const out = [];
  walk(tree, (n) => { if (n.tag === 'code') out.push((n.kids || []).filter((k) => typeof k === 'string').join('')); });
  return out;
}
/** A storage that behaves like sessionStorage, for the page-state tests. */
export function fakeStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, val) => { m.set(k, String(val)); }, removeItem: (k) => { m.delete(k); }, key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; }, keys: () => [...m.keys()] };
}
