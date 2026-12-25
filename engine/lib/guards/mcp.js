// MCP guard: an agent may call an MCP tool only when a capability grants it.
// Also holds the browser fence and the rule that trackers are read-only.
import path from 'node:path';
import { matchGlob, exists, readJson, getPath } from '../util.js';
import { orgNames, org, isProduction, buildOrg } from '../config.js';
import { scanText, describeFindings } from './data.js';
import { inventory, isHeadlessTool, isPluginTool } from '../skills.js';

const deny = (reason) => ({ decision: 'deny', reason });
const ALLOW = { decision: 'allow' };

const CHROME = 'mcp__claude-in-chrome__';
/**
 * The Claude in Chrome tools an agent may use, by name. Everything else of that server is closed: page scripts
 * (a script can send the tab anywhere, past the fence), uploads, the password manager, the network log, a switch
 * to another browser, and any tool this list does not know yet.
 */
const CHROME_TOOLS = new Set(['navigate', 'read_page', 'find', 'get_page_text', 'computer', 'form_input', 'tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'read_console_messages', 'resize_window', 'browser_batch']);
/** The text a Claude in Chrome call types into the page, or null. */
const chromeTyped = (short, input) => (short === 'form_input' ? input?.value : short === 'computer' && ['type', 'key'].includes(input?.action) ? input?.text : null);
const escapeRe = (w) => String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Tools an agent holds through its capabilities (patterns allowed). */
export function grantedTools(cfg, agent) {
  const caps = cfg.capabilities;
  const grant = caps.grants?.[agent];
  if (!grant) return [];
  const tools = [];
  for (const capName of grant.capabilities || []) {
    const cap = caps.capabilities?.[capName];
    if (!cap) continue;
    if (cap.feature && getPath(cfg.features, cap.feature) !== true) continue;
    if (capName === 'meetings.read' && !cfg.features.meetings?.enabled) continue;
    tools.push(...(cap.tools || []));
    if (capName === 'meetings.read' && cfg.features.meetings?.store_transcripts) tools.push(...(cap.transcript_tools || []));
  }
  return tools;
}
const neverTools = (cfg) => Object.values(cfg.capabilities.capabilities || {}).flatMap((c) => c.never || []);

/** Hosts an agent's browser may open: the non-production orgs' domains. */
export function allowedBrowserHosts(cfg) {
  const hosts = [];
  for (const name of orgNames(cfg)) {
    const o = org(cfg, name);
    if (!o.host || isProduction(o)) continue;
    const h = String(o.host).replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
    hosts.push(h);
    const stem = h.replace(/\.(my\.salesforce\.com|lightning\.force\.com|my\.salesforce-setup\.com|my\.site\.com)$/, '');
    if (stem !== h) hosts.push(`${stem}.my.salesforce.com`, `${stem}.lightning.force.com`, `${stem}.my.salesforce-setup.com`, `${stem}.my.site.com`);
  }
  return [...new Set(hosts)];
}
/** The configured sandbox a host belongs to, or null. */
export function orgForHost(cfg, host) {
  const h = String(host).toLowerCase();
  for (const name of orgNames(cfg)) {
    const o = org(cfg, name);
    if (!o.host || isProduction(o)) continue;
    const base = String(o.host).replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
    const stem = base.replace(/\.(my\.salesforce\.com|lightning\.force\.com|my\.salesforce-setup\.com|my\.site\.com)$/, '');
    if (h === base || (stem !== base && [`${stem}.my.salesforce.com`, `${stem}.lightning.force.com`, `${stem}.my.salesforce-setup.com`, `${stem}.my.site.com`].includes(h))) return name;
  }
  return null;
}
export function productionHosts(cfg) {
  return orgNames(cfg).map((n) => org(cfg, n)).filter((o) => isProduction(o) && o.host)
    .map((o) => String(o.host).replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase().replace(/\.(my\.salesforce\.com|lightning\.force\.com)$/, ''));
}

/** @param {string} url */
export function checkBrowserUrl(url, cfg) {
  if (/^about:blank$/i.test(url)) return ALLOW;
  let u;
  try { u = new URL(url); } catch { return deny(`Not a valid URL: ${url}`); }
  if (u.protocol !== 'https:') return deny('The browser opens https pages of your configured sandboxes only.');
  const host = u.hostname.toLowerCase();
  if (productionHosts(cfg).some((stem) => host === stem || host.startsWith(`${stem}.`))) return deny('Production is never opened in the agent browser.');
  if (!allowedBrowserHosts(cfg).includes(host)) {
    return deny(`"${host}" is not a configured sandbox host. Add the org's My Domain host to orgs.yaml (host:) if this is one of your sandboxes.`);
  }
  const target = u.pathname + u.search;
  const blocked = (cfg.safety.browser?.deny_path_patterns || []).find((g) => matchGlob(g, u.pathname) || matchGlob(g, target));
  if (blocked) return deny(`This page is on the browser deny list (${blocked}).`);
  return ALLOW;
}

/** The project-level default org of the sf CLI, if it can be read. */
export function sfDefaultOrg(root, cfg) {
  for (const dir of [root, path.join(root, cfg.pipeline.source_dir || 'source', cfg.pipeline.build_org)]) {
    const f = path.join(dir, '.sf', 'config.json');
    if (exists(f)) { const v = readJson(f, {})['target-org']; if (v) return v; }
  }
  return null;
}

/**
 * @param {string} tool full tool name, e.g. mcp__playwright__browser_navigate
 * @param {object} input tool input
 * @param {{cfg: object, root: string, agent: string, guardsOff?: boolean}} ctx
 */
export function checkMcp(tool, input, ctx) {
  const { cfg, agent, root } = ctx;
  const short = tool.split('__').pop();
  // Rules that hold even with guards off: browser fence against production.
  // Both browsers are fenced: Playwright's browser_navigate and the navigate tool of Claude in Chrome.
  const navigates = /browser_navigate$/.test(short) || (tool.startsWith(CHROME) && short === 'navigate');
  if (navigates && input?.url && !/^(back|forward)$/i.test(input.url)) {
    const r = checkBrowserUrl(/^[a-z][a-z0-9+.-]*:/i.test(input.url) ? input.url : `https://${input.url}`, cfg);
    if (r.decision === 'deny') return r;
  }
  // One batch of Claude in Chrome is several calls: each one is judged as if it came alone.
  if (tool === `${CHROME}browser_batch`) {
    if (!Array.isArray(input?.actions)) return deny('A batch of browser actions must be a list of calls, so that each one can be judged.');
    for (const a of input.actions) {
      const name = String(a?.name || '').replace(/^mcp__claude-in-chrome__/, '');
      if (name === 'browser_batch') return deny('A batch inside a batch is not judged; send the calls in one list.');
      const r = checkMcp(`${CHROME}${name}`, a?.input || {}, ctx);
      if (r.decision === 'deny') return deny(`In the batch, "${name}": ${r.reason}`);
    }
  }
  // An address typed into the page (the address bar, a field) is a way to go there too.
  const typed = tool.startsWith(CHROME) ? chromeTyped(short, input) : null;
  if (typeof typed === 'string' && productionHosts(cfg).some((stem) => new RegExp(`(^|[^a-z0-9-])${escapeRe(stem)}\\.(my\\.salesforce\\.com|lightning\\.force\\.com|my\\.salesforce-setup\\.com|my\\.site\\.com)`, 'i').test(typed))) {
    return deny('Production is never opened in the agent browser (its address is in the text to type).');
  }
  // The plugin's Headless 360 server works on an org Orgtomo cannot name or check. Its write tool stays closed even with guards off.
  if (isHeadlessTool(tool) && (!ctx.guardsOff || short === 'dispatch')) {
    return deny('The Headless 360 route of the Salesforce plugin is not supported by Orgtomo. It would send the request to a remote service and could change an org without the engine\'s org check or a receipt. For a Flow, use the hosted Flow generator on the build org or edit the Flow in source. See: orgtomo skills route flow.remote');
  }
  if (ctx.guardsOff) return ALLOW;
  if (neverTools(cfg).some((g) => matchGlob(g, tool))) return deny(`"${short}" is on the never list: it is not granted to any agent.`);
  if (tool.startsWith(CHROME)) {
    if (!cfg.safety.browser?.claude_in_chrome) return deny('Claude in Chrome is off. It is opt-in (safety.yaml), runs only in a separate Chrome profile, and its results are never evidence.');
    if (!['reproducer', 'tester'].includes(agent)) return deny('Only the Reproducer and the Tester may use Claude in Chrome.');
    if (!CHROME_TOOLS.has(short)) return deny(`"${short}" is not on the list of Claude in Chrome tools an agent may use. Page scripts, uploads, the password manager, the network log and a switch to another browser are never granted, and a tool the guard does not know is closed until it is listed.`);
    // What is typed into a page is data that leaves the workspace: the same guard as for the other browser.
    if (typeof typed === 'string') {
      const findings = scanText(typed, cfg.safety);
      if (findings.length) return deny(`Data guard: ${describeFindings(findings)}`);
    }
    return ALLOW;
  }
  const granted = grantedTools(cfg, agent);
  if (!granted.some((g) => matchGlob(g, tool))) {
    return deny(`"${tool}" is not granted to "${agent}". Tools come from capabilities.yaml; a tool that no capability lists is denied. Trackers are read-only: comments are drafted, never posted.`);
  }
  // A tool of a Salesforce plugin runs only when the installed plugins are the reviewed, pinned pair.
  if (isPluginTool(tool)) {
    const why = pluginProblem(root, cfg);
    if (why) return deny(why);
  }
  if (/execute_metadata_action$/.test(short)) {
    const want = buildOrg(cfg).alias;
    const have = sfDefaultOrg(root, cfg);
    if (have !== want) return deny(`The Flow generator runs only against the build org. The project default org is "${have ?? 'not set'}", expected "${want}". The human sets it once with: sf config set target-org ${want}`);
  }
  if (/browser_(type|fill_form|select_option|press_key)$/.test(short)) {
    const findings = scanText(JSON.stringify(input || {}), cfg.safety);
    if (findings.length) return deny(`Data guard: ${describeFindings(findings)}`);
  }
  return ALLOW;
}

/**
 * A reason when the installed Salesforce plugins are not the qualified pair, else null.
 * "Absent" is not a reason here: a plugin that is not installed has no tool to call.
 */
function pluginProblem(root, cfg) {
  let inv;
  try { inv = inventory(root, cfg, { verifyText: false }); } catch (e) { return `The installed Salesforce plugins could not be checked (${e.message}). Their tools stay closed until they can.`; }
  const bad = Object.values(inv.plugins).find((p) => p.state === 'incompatible');
  if (bad) return `The installed ${bad.plugin} is not the reviewed plugin: ${bad.reasons[0]} Its tools stay closed. See: orgtomo skills inventory`;
  if (inv.pair === 'candidate') return 'The installed Salesforce plugins are the candidate pair, which is not qualified yet. Their tools stay closed until it is, or until the pinned pair is installed again. See: orgtomo skills candidate';
  if (inv.problems.length && Object.values(inv.plugins).some((p) => p.state === 'installed')) return `${inv.problems[0]} The plugins' tools stay closed. See: orgtomo skills inventory`;
  return null;
}

/** WebFetch is limited to official documentation hosts. */
export function checkWebFetch(url, cfg) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return deny(`Not a valid URL: ${url}`); }
  const ok = (cfg.safety.official_doc_hosts || []).some((h) => host === h || host.endsWith(`.${h}`));
  return ok ? ALLOW : deny(`"${host}" is not an accepted documentation source. Accepted hosts are listed in safety.yaml (official_doc_hosts).`);
}
