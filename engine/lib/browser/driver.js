// The driver contract: what the engine needs from a browser, and nothing more.
//
// A driver is the part that really talks to a browser. The engine decides what
// is done and whether it is allowed; the driver only does what it is told and
// reports what it sees. A driver never decides which org or user it is, what
// may be clicked, or whether something passed.
//
//   driver.open({ profileDir, headless, timeoutMs, artifacts, artifactsDir, hosts }) -> handle
//     Start a browser on exactly this profile folder (never another one).
//
//   handle.goto(url)              open an address. It can be a one-time login link: never log it.
//   handle.drain()                raw events since the last call: [{ type: 'navigation'|'popup', url }]
//                                 (every address the browser went to, redirects and new windows included)
//   handle.pages()                [{ url }] for every open window; the main one first
//   handle.signedIn()             'yes' | 'login' | 'challenge' | 'unknown'
//   handle.whoami(page)           { user_id, org_id? }: what the page itself says about the logged-in user
//   handle.sessionHosts()         the hosts that hold a session cookie in this profile (never the values)
//   handle.resolve(locator, { expect })
//                                 { items: [{ visible, enabled }], hidden, generation?, scope_problem? }
//                                 wait until the page settled, then report every match of role, name and scope
//   handle.act(locator, action, { value, generation })
//                                 click | fill | select | focus on the ONE control the locator matches now.
//                                 Throw { code: 'STALE' | 'NOT_ONE' | 'NOT_ACTIONABLE' } when nothing was sent
//                                 to the page. Any other error means: nobody knows whether it was sent.
//   handle.press(key)             a key for the control that has the focus
//   handle.type(text)             text for the control that has the focus
//   handle.isFocused(locator)     true when the one matching control has the focus
//   handle.read(locator)          { value, text } of the one matching control
//   handle.close()
//
// Two drivers exist: the Playwright driver (playwright-driver.js, for a
// Playwright and a Chrome the user installed themselves) and the stand-in used
// by the offline tests. safety.yaml (browser.journeys.driver) can name another
// module that exports createDriver({ root, cfg }).
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { journeySettings } from './session.js';
import { exists, fail } from '../util.js';

export const HANDLE_METHODS = ['goto', 'drain', 'pages', 'signedIn', 'whoami', 'sessionHosts', 'resolve', 'act', 'press', 'type', 'isFocused', 'read', 'close'];

/** Refuse a driver that does not offer the whole contract (checked on a handle the first time one is opened). */
export function assertHandle(handle, name = 'the driver') {
  const missing = HANDLE_METHODS.filter((m) => typeof handle?.[m] !== 'function');
  if (missing.length) fail(`${name} does not implement the browser driver contract (missing: ${missing.join(', ')}).`, 'BAD_DRIVER');
  return handle;
}

/**
 * The driver this workspace is set up to use.
 * @returns {Promise<{name: string, open: Function}>}
 */
export async function loadDriver(root, cfg) {
  const { driver } = journeySettings(cfg);
  if (cfg.safety?.browser?.provider === 'none') fail('The browser is switched off for this workspace (safety.yaml: browser.provider is "none").', 'NO_BROWSER');
  if (driver === 'playwright') {
    const { createPlaywrightDriver } = await import('./playwright-driver.js');
    return createPlaywrightDriver({ root, cfg });
  }
  const file = path.resolve(root, String(driver));
  if (!exists(file)) fail(`safety.yaml names a browser driver that is not there: ${driver}. Use "playwright" or the path of a module that exports createDriver.`, 'BAD_DRIVER');
  const mod = await import(pathToFileURL(file).href);
  const make = mod.createDriver || mod.default;
  if (typeof make !== 'function') fail(`${driver} does not export createDriver({ root, cfg }).`, 'BAD_DRIVER');
  const made = await make({ root, cfg });
  if (typeof made?.open !== 'function') fail(`${driver}: createDriver did not return a driver with open().`, 'BAD_DRIVER');
  return made;
}
