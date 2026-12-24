// What every source adapter shares: how an id differs from a name, and how a
// refusal is worded.
//
// An adapter does not connect to anything. It says what a binding of its kind
// must hold, and it checks what a host's read tool (or a file of the owner)
// hands over against that binding.
import { fail } from '../../util.js';

/** An id as a service shows it: letters, digits and . _ : - only. A name with spaces, a slash or a # is not one. */
const OPAQUE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
export const isId = (v) => typeof v === 'string' && OPAQUE.test(v);

/**
 * Take an id or stop. `shape` narrows it where a service documents the form of its ids.
 * @param {unknown} v
 * @param {string} what words for the message ("the Slack channel")
 * @param {RegExp} [shape]
 * @param {string} [hint] where to find the id
 */
export function needId(v, what, shape, hint = '') {
  if (!isId(v) || (shape && !shape.test(v))) fail(`${what} must be given by its id, not by its name ("${String(v ?? '').slice(0, 60)}" is not an id). A name is never a link to an account.${hint ? ` ${hint}` : ''}`, 'NOT_AN_ID');
  return v;
}

/** A list written as an array or as "a,b,c". */
export const listOf = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);

/** A list of ids with at least one entry. */
export function needIds(v, what, shape, hint) {
  const all = listOf(v);
  if (!all.length) fail(`Name at least one of: ${what}. A source is bound to named places, never to everything the account can see.`, 'BAD_BINDING');
  return [...new Set(all.map((x) => needId(x, what, shape, hint)))];
}

/** Stop when a binding holds a setting this kind of source does not have. */
export function onlyKeys(fields, allowed, kind) {
  const extra = Object.keys(fields).filter((k) => !allowed.includes(k) && fields[k] !== undefined);
  if (extra.length) fail(`A ${kind} source has no setting "${extra[0]}". It takes: ${allowed.join(', ')}.`, 'BAD_BINDING');
}

/** The name of an environment variable that holds a signing key (the key itself is never stored). */
export function keyEnv(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(String(v))) fail('key_env is the NAME of an environment variable that holds the signing key (capital letters, digits and _). The key itself is never written into Orgtomo.', 'BAD_BINDING');
  return String(v);
}

export const refuse = (code, why) => ({ refuse: code, why });

/** The containers a hand-over says it read, or null when it does not say. */
export const scopeOf = (batch) => (Array.isArray(batch.scope?.containers) && batch.scope.containers.length ? batch.scope.containers : null);

/** Every container a hand-over read must be one the source is bound to. */
export function checkScope(batch, bound, { required, what }) {
  const said = scopeOf(batch);
  if (!said) return required ? refuse('UNSCOPED_READ', `This hand-over does not say which ${what} it read (scope.containers). A read of everything the account can see is never accepted.`) : null;
  const outside = said.filter((c) => !bound.includes(c));
  return outside.length ? refuse('SCOPE_NOT_BOUND', `The read covered ${what} this source is not bound to: ${outside.slice(0, 5).join(', ')}.`) : null;
}

/** An item must sit in a container the source is bound to. */
export const inBound = (item, bound, what) => (bound.includes(item.container) ? null : refuse('OUT_OF_SCOPE', `Item ${item.id} is in ${what} "${item.container}", which this source is not bound to.`));
