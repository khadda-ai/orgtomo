// The real browser driver: Playwright with Google Chrome (stable channel).
//
// Orgtomo does not ship Playwright or a browser and never installs them. The
// user installs both; this file loads Playwright by dynamic import only when a
// journey is run. It implements the driver contract of driver.js and nothing
// else: the engine decides, this file acts and reports.
//
// NOT RUN AGAINST A REAL BROWSER OR A REAL ORG in this build. It is written
// against the documented Playwright API and covered by contract tests with a
// stand-in of that API (tests/fixtures/browser/playwright-api.mjs). See
// docs/VERIFICATION.md.
//
// Playwright API used (checked against the type definitions of
// playwright-core 1.67, types/types.d.ts):
//   chromium.launchPersistentContext(userDataDir, { channel: 'chrome', headless, acceptDownloads, recordHar, recordVideo })
//     "Browsers do not allow launching multiple instances with the same User Data Directory", and the
//     default Chrome profile cannot be automated: one more reason for a dedicated folder per identity.
//   context.pages(), context.newPage(), context.on('page'), context.cookies(), context.setDefaultTimeout(),
//   context.tracing.start()/stop(), context.close()
//   page.goto(), page.url(), page.mainFrame(), page.on('framenavigated'), page.waitForLoadState(),
//   page.getByRole(role, { name, exact, includeHidden }), page.locator(), page.evaluate(), page.keyboard.press()/type()
//   locator.getByRole(), count(), nth(), first(), waitFor({ state }), isVisible(), isEnabled(), click(), fill(),
//   selectOption({ label }), focus(), evaluate(), inputValue(), textContent()
//   A locator is strict: an action on a locator that matches several elements throws before anything is sent.
//
// Salesforce facts used here, and how sure they are:
//   - the session cookie is called "sid" (developer.salesforce.com, Secure Coding Guide, platform security FAQ)
//   - the logged-in user is read from the page with $A.get('$SObjectType.CurrentUser.Id').
//     NOT VERIFIED: the official reference could not be opened while this was written, and it was not
//     tried on an org. When the page gives no user id the engine holds; it never assumes a user.
//   - a page under /_ui/identity/ is taken for a second sign-in step. NOT VERIFIED. When it is not
//     recognised, the browser simply counts as "not signed in", and a sign-in that a fresh one-time
//     link cannot finish is handed to a person anyway.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { journeySettings } from './session.js';
import { fail } from '../util.js';

const coded = (code, message) => Object.assign(new Error(message), { code });
const HOW = 'Orgtomo does not install it. Install Playwright and Google Chrome yourself (for example "npm install playwright" in the workspace folder), or set browser.journeys.playwright_module in safety.yaml to the folder or file where your Playwright is.';

/**
 * Load the user's own Playwright. Looked for: the place safety.yaml names, then
 * "playwright" and "playwright-core" as seen from the workspace folder.
 * @returns {Promise<object>} the Playwright module (it has .chromium)
 */
export async function loadPlaywright(root, cfg) {
  const configured = journeySettings(cfg).playwrightModule;
  let file = null;
  if (configured) {
    const abs = path.resolve(root, String(configured));
    if (!fs.existsSync(abs)) fail(`Playwright was not found at ${configured} (safety.yaml: browser.journeys.playwright_module). ${HOW}`, 'NO_PLAYWRIGHT');
    file = fs.statSync(abs).isDirectory() ? createRequire(path.join(abs, 'package.json')).resolve(abs) : abs;
  } else {
    const req = createRequire(path.join(root, 'package.json'));
    for (const name of ['playwright', 'playwright-core']) { try { file = req.resolve(name); break; } catch { /* try the next name */ } }
    if (!file) fail(`Playwright is not installed where this workspace can find it. ${HOW}`, 'NO_PLAYWRIGHT');
  }
  let mod;
  try { mod = await import(pathToFileURL(file).href); } catch (e) { return fail(`Playwright could not be loaded from ${configured || 'the workspace'}: ${String(e.message).slice(0, 200)}. ${HOW}`, 'NO_PLAYWRIGHT'); }
  const pw = mod.chromium ? mod : mod.default;
  if (!pw?.chromium?.launchPersistentContext) fail(`What was loaded from ${configured || 'the workspace'} is not Playwright (no chromium.launchPersistentContext). ${HOW}`, 'NO_PLAYWRIGHT');
  return pw;
}

/** Build the Playwright locator for a semantic locator: role, accessible name, and the containers it sits in. */
function build(page, locator, { includeHidden = false } = {}) {
  const base = locator.scope ? build(page, locator.scope) : page;
  return base.getByRole(locator.role, { ...(locator.name !== undefined ? { name: locator.name, exact: locator.exact !== false } : {}), ...(includeHidden ? { includeHidden: true } : {}) });
}
async function visibleCount(loc) {
  const n = await loc.count();
  let shown = 0;
  for (let i = 0; i < n; i += 1) if (await loc.nth(i).isVisible()) shown += 1;
  return shown;
}

/**
 * @param {{root: string, cfg: object, playwright?: object}} opts playwright: an already loaded Playwright (tests pass a stand-in)
 * @returns {{name: string, open: Function, humanLogin: Function}}
 */
export function createPlaywrightDriver({ root, cfg, playwright = null }) {
  const launch = async (profileDir, { headless, artifacts = {}, artifactsDir = null }) => {
    const pw = playwright || await loadPlaywright(root, cfg);
    // Raw browser output is off unless safety.yaml switched it on. Nothing is recorded by default.
    const options = { channel: 'chrome', headless: headless !== false, acceptDownloads: false };
    const raw = Object.entries(artifacts).some(([, on]) => on === true);
    if (raw) fs.mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
    if (artifacts.har === true) options.recordHar = { path: path.join(artifactsDir, 'network.har') };
    if (artifacts.video === true) options.recordVideo = { dir: path.join(artifactsDir, 'video') };
    return pw.chromium.launchPersistentContext(profileDir, options);
  };

  return {
    name: 'playwright',
    /** Fail now, with what to do about it, when Playwright is not installed. */
    async ready() { if (!playwright) await loadPlaywright(root, cfg); return true; },
    async open({ profileDir, headless = true, timeoutMs = 30_000, artifacts = {}, artifactsDir = null, hosts = [] }) {
      const context = await launch(profileDir, { headless, artifacts, artifactsDir });
      context.setDefaultTimeout(timeoutMs);
      if (artifacts.trace === true) await context.tracing.start({ screenshots: true, snapshots: true });
      const events = [];
      const watch = (p) => p.on('framenavigated', (frame) => { if (frame === p.mainFrame()) events.push({ type: 'navigation', url: frame.url() }); });
      const first = context.pages()[0] || await context.newPage();
      watch(first);
      context.on('page', (p) => { events.push({ type: 'popup', url: p.url() }); watch(p); });
      const main = () => context.pages()[0] || first;
      const settleMs = Math.min(timeoutMs, 5_000);
      /** Give late content a bounded time to arrive (or to go away) before the page is judged. */
      const settle = (loc, expect) => loc.first().waitFor({ state: expect === 'none' ? 'hidden' : 'visible', timeout: settleMs }).catch(() => {});
      const userOf = (p) => p.evaluate(() => { try { const a = window.$A; const id = a && typeof a.get === 'function' ? a.get('$SObjectType.CurrentUser.Id') : null; return typeof id === 'string' && id ? id : null; } catch { return null; } }).catch(() => null);

      return {
        async goto(url) {
          await main().goto(url, { waitUntil: 'domcontentloaded' });
          await main().waitForLoadState('load').catch(() => {});
        },
        async drain() { return events.splice(0); },
        async pages() { return context.pages().map((p) => ({ url: p.url() })); },
        async signedIn() {
          const p = main();
          let u;
          try { u = new URL(p.url()); } catch { return 'unknown'; }
          if (hosts.length && !hosts.includes(u.hostname.toLowerCase())) return 'unknown';
          if (u.pathname.startsWith('/_ui/identity/')) return 'challenge';
          if (await p.locator('input[type="password"]').count() > 0) return 'login';
          return (await userOf(p)) ? 'yes' : 'unknown';
        },
        async whoami(i = 0) { const p = context.pages()[i]; return { user_id: p ? await userOf(p) : null, org_id: null }; },
        async sessionHosts() { return [...new Set((await context.cookies()).filter((c) => c.name === 'sid').map((c) => String(c.domain).replace(/^\./, '').toLowerCase()))]; },
        async resolve(locator, { expect = 'some' } = {}) {
          const page = main();
          const chain = [];
          for (let l = locator.scope; l; l = l.scope) chain.unshift(l);
          for (const scope of chain) {
            const place = build(page, scope);
            await settle(place, 'some');
            const count = await visibleCount(place);
            if (count !== 1) return { items: [], hidden: 0, generation: null, scope_problem: { scope, count } };
          }
          const loc = build(page, locator);
          await settle(loc, expect);
          const n = await loc.count();
          const items = [];
          for (let i = 0; i < n; i += 1) items.push({ visible: await loc.nth(i).isVisible(), enabled: await loc.nth(i).isEnabled() });
          const all = await build(page, locator, { includeHidden: true }).count();
          return { items, hidden: Math.max(0, all - n), generation: null };
        },
        async act(locator, action, { value } = {}) {
          const loc = build(main(), locator);
          // Counted again at the moment of the action: the page may have changed since the engine looked.
          const n = await loc.count();
          if (n !== 1) throw coded('NOT_ONE', `${n} controls match at the moment of the action`);
          if (!(await loc.isVisible()) || !(await loc.isEnabled())) throw coded('NOT_ACTIONABLE', 'the control is hidden or disabled at the moment of the action');
          try {
            if (action === 'click') await loc.click();
            else if (action === 'fill') await loc.fill(String(value ?? ''));
            else if (action === 'select') await loc.selectOption({ label: String(value) }); // a native select only; a Lightning picklist is a combobox: click it, then click the option
            else if (action === 'focus') await loc.focus();
            else throw coded('NOT_ACTIONABLE', `unknown action ${action}`);
          } catch (e) {
            // Playwright refuses an action on several matches before it sends anything. Every other error leaves the end unknown.
            if (/strict mode violation/i.test(String(e.message))) throw coded('NOT_ONE', 'several controls match at the moment of the action');
            throw e;
          }
        },
        async press(key) { await main().keyboard.press(key); },
        async type(text) { await main().keyboard.type(String(text)); },
        async isFocused(locator) {
          const loc = build(main(), locator);
          if (await loc.count() !== 1) return false;
          // The focus can sit inside nested shadow roots (Lightning web components): follow it down.
          return loc.evaluate((el) => { let a = document.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement; return a === el; });
        },
        async read(locator) {
          const loc = build(main(), locator);
          if (await loc.count() !== 1) throw coded('NOT_ONE', 'not exactly one control to read');
          return { value: await loc.inputValue().catch(() => null), text: await loc.textContent() };
        },
        async close() {
          try {
            if (artifacts.screenshots === true) await main().screenshot({ path: path.join(artifactsDir, 'last-page.png') });
            if (artifacts.trace === true) await context.tracing.stop({ path: path.join(artifactsDir, 'trace.zip') });
          } finally { await context.close(); }
        },
      };
    },
    /**
     * Open the dedicated profile in a visible window so that a person can finish a sign-in
     * (a second step, a new-browser check). Returns when the person closes the window.
     */
    async humanLogin({ profileDir, url }) {
      const context = await launch(profileDir, { headless: false });
      const page = context.pages()[0] || await context.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await context.waitForEvent('close', { timeout: 0 });
      return { closed: true };
    },
  };
}
