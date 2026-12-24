// What every source adapter shares: how an id differs from a name, and how a
// refusal is worded.
//
// An adapter does not connect to anything. It says what a binding of its kind
// must hold, and it checks what a host's read tool (or a file of the owner)
// hands over against that binding.
import crypto from 'node:crypto';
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

/**
 * The public half of the key an exporting system signs its files with: Ed25519,
 * written as base64 of its DER (SPKI) form. In Node:
 *   publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
 * Only the public half is ever given to Orgtomo. With it the engine can check a
 * signature, and nobody who reads it can make one.
 */
export function publicKey(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const text = String(v).trim();
  let ok = false;
  try { ok = crypto.createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519'; } catch { ok = false; }
  if (!ok) fail('public_key must be an Ed25519 public key, written as base64 of its DER form. Give the public half only; the private half stays with the system that exports the files.', 'BAD_BINDING');
  return text;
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
