// A stand-in for the part of the Playwright API that the real driver
// (engine/lib/browser/playwright-driver.js) uses. It is not a browser: it holds
// a small tree of elements and answers the calls the way the Playwright
// documentation says the real library does:
//
//   - getByRole(role, { name, exact, includeHidden }): the name matches as a
//     case-insensitive substring unless exact is true; hidden elements are
//     left out unless includeHidden is true; a locator is lazy and is looked
//     up again at every call
//   - an action on a locator that matches several elements throws a
//     "strict mode violation" before anything is done
//   - launchPersistentContext(userDataDir, options) returns the only context
//
// Every call is written to `calls`, so a test can say exactly what the driver
// asked the browser to do, and with which options.

/**
 * @param {{dom?: object[], cookies?: object[], userId?: string|null, landing?: (url: string) => string, passwordField?: boolean}} opts
 *   dom: elements { role, name, visible?, enabled?, value?, text?, focused?, onClick?, children? }
 *   landing: where a navigation ends (redirects), given the address that was asked for
 */
export function createPlaywrightApi({ dom = [], cookies = [], userId = null, landing = (u) => u, passwordField = false } = {}) {
  const calls = [];
  const state = { dom, cookies, userId, landing, passwordField, launches: [], closed: false };
  const note = (on, method, ...args) => calls.push({ on, method, args });
  const flat = (nodes, hiddenAbove = false) => nodes.flatMap((n) => { const hidden = hiddenAbove || n.visible === false; return [{ node: n, hidden }, ...flat(n.children || [], hidden)]; });
  const matches = (role, o) => ({ node, hidden }) => node.role === role && (o.includeHidden || !hidden)
    && (o.name === undefined || (o.exact ? String(node.name).trim() === o.name : String(node.name).toLowerCase().includes(String(o.name).toLowerCase())));

  const makeLocator = (find, text) => {
    const one = (method) => { const found = find(); if (found.length !== 1) throw new Error(`locator.${method}: Error: strict mode violation: ${text} resolved to ${found.length} elements`); return found[0].node; };
    const loc = {
      getByRole: (role, o = {}) => { note('locator', 'getByRole', role, o); return makeLocator(() => find().flatMap(({ node, hidden }) => flat(node.children || [], hidden)).filter(matches(role, o)), `${text} >> getByRole('${role}', ${JSON.stringify(o)})`); },
      count: async () => find().length,
      nth: (i) => makeLocator(() => find().slice(i, i + 1), `${text} >> nth=${i}`),
      first: () => makeLocator(() => find().slice(0, 1), `${text} >> nth=0`),
      waitFor: async (o) => { note('locator', 'waitFor', o); },
      isVisible: async () => { const f = find()[0]; return Boolean(f) && !f.hidden; },
      isEnabled: async () => find()[0]?.node.enabled !== false,
      click: async () => { const n = one('click'); note('locator', 'click', text); n.onClick?.(); },
      fill: async (v) => { const n = one('fill'); note('locator', 'fill', text, v); n.value = v; },
      selectOption: async (v) => { const n = one('selectOption'); note('locator', 'selectOption', text, v); n.value = v.label; },
      focus: async () => { const n = one('focus'); note('locator', 'focus', text); for (const x of flat(state.dom)) x.node.focused = false; n.focused = true; },
      evaluate: async () => one('evaluate').focused === true, // the driver's only locator.evaluate asks "has this element the focus?"
      inputValue: async () => { const n = one('inputValue'); if (n.value === undefined) throw new Error('locator.inputValue: Error: Node is not an <input>, <textarea> or <select> element'); return n.value; },
      textContent: async () => one('textContent').text ?? one('textContent').name,
    };
    return loc;
  };

  const makePage = (url) => {
    const listeners = {};
    const frame = { url: () => page.current };
    const page = {
      current: url,
      on: (event, fn) => { (listeners[event] ||= []).push(fn); return page; },
      mainFrame: () => frame,
      url: () => page.current,
      goto: async (u, o) => { note('page', 'goto', '(address not recorded)', o); page.current = u; for (const fn of listeners.framenavigated || []) fn(frame); const end = state.landing(u); if (end !== u) { page.current = end; for (const fn of listeners.framenavigated || []) fn(frame); } },
      waitForLoadState: async (s) => { note('page', 'waitForLoadState', s); },
      getByRole: (role, o = {}) => { note('page', 'getByRole', role, o); return makeLocator(() => flat(state.dom).filter(matches(role, o)), `getByRole('${role}', ${JSON.stringify(o)})`); },
      locator: (selector) => { note('page', 'locator', selector); return makeLocator(() => (selector === 'input[type="password"]' && state.passwordField ? [{ node: { role: 'textbox', name: 'Password' }, hidden: false }] : []), selector); },
      evaluate: async () => state.userId, // the driver's only page.evaluate asks the page for the id of the logged-in user
      keyboard: { press: async (k) => { note('keyboard', 'press', k); }, type: async (t) => { note('keyboard', 'type', t); } },
      screenshot: async (o) => { note('page', 'screenshot', o); },
    };
    return page;
  };

  const chromium = {
    launchPersistentContext: async (userDataDir, options = {}) => {
      note('chromium', 'launchPersistentContext', userDataDir, options);
      state.launches.push({ userDataDir, options });
      const listeners = {};
      const pages = [makePage('about:blank')];
      const context = {
        pages: () => pages,
        newPage: async () => { const p = makePage('about:blank'); pages.push(p); return p; },
        on: (event, fn) => { (listeners[event] ||= []).push(fn); return context; },
        cookies: async () => { note('context', 'cookies'); return state.cookies; },
        setDefaultTimeout: (ms) => { note('context', 'setDefaultTimeout', ms); },
        tracing: { start: async (o) => { note('tracing', 'start', o); }, stop: async (o) => { note('tracing', 'stop', o); } },
        waitForEvent: async (event, o) => { note('context', 'waitForEvent', event, o); },
        close: async () => { note('context', 'close'); state.closed = true; },
      };
      /** Test control: the page opens a new window. */
      state.openPopup = (url) => { const p = makePage(url); pages.push(p); for (const fn of listeners.page || []) fn(p); return p; };
      state.pages = pages;
      return context;
    },
  };
  return { chromium, calls, state };
}
