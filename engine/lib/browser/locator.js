// Semantic locators: how a journey names a control on a page.
//
// A control is named the way a person or a screen reader finds it: by its role
// ("button"), its accessible name ("Save") and where it sits ("inside the
// dialog Edit Case"). An element id, a CSS path or "the third button" is never
// accepted: those change every time the page is drawn again.
//
// The rule for every action is exactly one match:
//   one visible, enabled match   act on it
//   no match                     hold (the page is not what the journey expects)
//   two or more matches          hold (nobody can say which one is meant)
//   a hidden or disabled match   hold (a person could not use it either)
// A hold happens before the action. The engine never picks "the first one".
import { fail } from '../util.js';

export const ROLES = ['alert', 'alertdialog', 'article', 'button', 'cell', 'checkbox', 'combobox', 'dialog', 'form', 'grid', 'group', 'heading', 'link', 'list', 'listbox', 'listitem', 'main', 'menu', 'menuitem',
  'navigation', 'option', 'radio', 'radiogroup', 'region', 'row', 'searchbox', 'spinbutton', 'status', 'switch', 'tab', 'table', 'tabpanel', 'textbox', 'toolbar'];
export const MAX_SCOPE_DEPTH = 3;

/** A hold: the journey stops before the action, with a reason a person can act on. */
export class Hold extends Error {
  constructor(code, message, detail = {}) { super(message); this.code = code; this.hold = true; this.detail = detail; }
}

/** "button Save in dialog Edit Case": the words used in messages and in the stored summary. */
export function describe(locator) {
  if (!locator) return '(nothing)';
  const self = `${locator.role}${locator.name !== undefined ? ` "${locator.name}"` : ''}`;
  return locator.scope ? `${self} in ${describe(locator.scope)}` : self;
}

/**
 * Check the shape of a locator. Returns a list of problems (empty: fine).
 * @param {object} locator
 * @param {{target?: boolean}} opts target: the locator names the control an action is taken on, so it needs a name
 */
export function locatorProblems(locator, { target = true, at = 'locator' } = {}) {
  const out = [];
  let depth = 0;
  for (let l = locator, p = at; l; l = l.scope, p = `${p}.scope`, depth += 1) {
    if (typeof l !== 'object' || Array.isArray(l)) { out.push(`${p}: must be an object with a role and a name`); break; }
    for (const k of Object.keys(l)) if (!['role', 'name', 'exact', 'scope'].includes(k)) out.push(`${p}.${k}: not allowed. A control is named by role, name and scope only (no ids, no CSS, no positions)`);
    if (!ROLES.includes(l.role)) out.push(`${p}.role: must be one of the known roles (got ${JSON.stringify(l.role)})`);
    if (l.name !== undefined && (typeof l.name !== 'string' || !l.name.trim())) out.push(`${p}.name: must be text`);
    if (l.exact !== undefined && typeof l.exact !== 'boolean') out.push(`${p}.exact: must be true or false`);
    if (depth === 0 && target && l.name === undefined) out.push(`${p}.name: the control an action is taken on needs its accessible name`);
  }
  if (depth > MAX_SCOPE_DEPTH + 1) out.push(`${at}: at most ${MAX_SCOPE_DEPTH} levels of scope`);
  return out;
}

/** Fill {placeholders} in the names of a locator. */
export function bindLocator(locator, fill) {
  if (!locator) return locator;
  return { ...locator, ...(locator.name !== undefined ? { name: fill(locator.name) } : {}), ...(locator.scope ? { scope: bindLocator(locator.scope, fill) } : {}) };
}

/**
 * Apply the exactly-one rule through a driver.
 * @param {object} handle an open driver session
 * @param {object} locator
 * @returns {Promise<{generation: unknown}>} the page drawing the match was found in (drivers that have one)
 * @throws {Hold} LOCATOR_NOT_FOUND, LOCATOR_AMBIGUOUS, LOCATOR_HIDDEN, LOCATOR_DISABLED, SCOPE_AMBIGUOUS
 */
export async function resolveOne(handle, locator, { what = 'the action' } = {}) {
  const r = await handle.resolve(locator);
  const where = describe(locator);
  if (r.scope_problem && r.scope_problem.count === 0) throw new Hold('LOCATOR_NOT_FOUND', `The page has no ${describe(r.scope_problem.scope)}, so ${where} is not there. Nothing was done.`, { locator });
  if (r.scope_problem) throw new Hold('SCOPE_AMBIGUOUS', `The page has ${r.scope_problem.count} of ${describe(r.scope_problem.scope)}, so ${where} does not name one place. Nothing was done.`, { locator, count: r.scope_problem.count });
  const visible = (r.items || []).filter((i) => i.visible);
  if (visible.length > 1) throw new Hold('LOCATOR_AMBIGUOUS', `${visible.length} controls match ${where}. They cannot be told apart, so ${what} was not taken. Name the place more exactly (scope).`, { locator, count: visible.length });
  if (visible.length === 0) {
    if ((r.hidden || 0) > 0 || (r.items || []).length > 0) throw new Hold('LOCATOR_HIDDEN', `${where} is on the page but hidden. A hidden control is never used. Nothing was done.`, { locator });
    throw new Hold('LOCATOR_NOT_FOUND', `Nothing on the page matches ${where}. Nothing was done.`, { locator });
  }
  if (visible[0].enabled === false) throw new Hold('LOCATOR_DISABLED', `${where} is disabled. Nothing was done.`, { locator });
  return { generation: r.generation ?? null, item: visible[0] };
}

/** How many visible controls match (for "visible", "gone" and "absent" checks). Hidden ones are reported apart. */
export async function countVisible(handle, locator) {
  const r = await handle.resolve(locator);
  if (r.scope_problem) return { visible: 0, hidden: 0, scope_missing: r.scope_problem.count === 0, scope_ambiguous: r.scope_problem.count > 1 };
  return { visible: (r.items || []).filter((i) => i.visible).length, hidden: (r.hidden || 0) + (r.items || []).filter((i) => !i.visible).length };
}

/**
 * Is a new locator at least as exact as the old one? Used when a locator is
 * repaired: the role stays, a scope is never dropped, exact matching is never
 * switched off.
 * @returns {string[]} reasons why it is weaker (empty: acceptable)
 */
export function weakerThan(next, prev, at = 'locator') {
  const out = [];
  if (!next || !prev) { if (prev && !next) out.push(`${at}: was removed`); return out; }
  if (next.role !== prev.role) out.push(`${at}: the role changed from ${prev.role} to ${next.role}`);
  if (prev.exact !== false && next.exact === false) out.push(`${at}: exact matching was switched off`);
  if (prev.name !== undefined && next.name === undefined) out.push(`${at}: the name was removed`);
  if (prev.scope && !next.scope) out.push(`${at}: the scope was removed`);
  if (prev.scope && next.scope) out.push(...weakerThan(next.scope, prev.scope, `${at}.scope`));
  return out;
}

export const requireLocator = (l, what) => (l ? l : fail(`${what} needs a locator.`, 'BAD_JOURNEY'));
