// Optional help from a provider: putting candidates in a better order.
//
// The engine can order a list by itself, with a fixed rule (highest score
// first, then by id). A provider (a model, a search service) may know a better
// order. That help is optional work. So the rules are:
//
//   - a provider that is switched off, that fails or that takes too long is not
//     waited for and not imitated: the caller gets the fixed order, or, when it
//     asked for that, a pause
//   - a provider answer is used only when it is the same items in another
//     order. An answer that adds an item, drops one or names one twice is thrown
//     away, because the engine did not compute it and cannot stand behind it
//   - when the budget of the ticket has no room for optional work, the provider
//     is not asked
//   - the result always says which way was really used. It never says
//     "provider" for an order the provider did not give
//
// A provider is an object: { name, enabled, rank(items, question) }. rank
// returns the ids in the order it suggests (a list, or a promise of one).
import { allow } from '../budget.js';
import { fail } from '../util.js';

const NAME = /^[a-z][a-z0-9._-]{0,39}$/;

/** The fixed order: highest score first; items with the same score by id. The same input always gives the same output. */
export function deterministicOrder(items) {
  return [...items].sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0) || String(a.id).localeCompare(String(b.id)));
}

/** Wait for a provider, but not for ever. The timer keeps the process alive until it fires or the provider answered, so a silent provider cannot end the program without a result. */
async function within(ms, work) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`no answer within ${ms} ms`), { code: 'PROVIDER_TIMEOUT' })), ms); });
  try { return await Promise.race([work(), late]); } finally { clearTimeout(timer); }
}

/**
 * Order candidates, with the help of a provider when that is possible.
 * @param {string|null} root workspace (needed only for the budget check)
 * @param {object|null} cfg
 * @param {{items: {id: string, score?: number}[], question?: string, provider?: object|null, ticket?: string|null, fallback?: 'deterministic'|'pause', timeoutMs?: number}} req
 * @returns {Promise<{method: string, items: object[]|null, provider: {name: string|null, state: string, why?: string}, say?: string}>}
 *   method: "provider:<name>", "deterministic" or "paused". items is null only when paused.
 */
export async function rankWithHelp(root, cfg, { items, question = '', provider = null, ticket = null, fallback = 'deterministic', timeoutMs = 20_000 } = {}) {
  if (!Array.isArray(items) || items.some((x) => !x || typeof x.id !== 'string' || !x.id)) fail('Give the candidates as a list of objects, each with an id.', 'BAD_ITEMS');
  const ids = items.map((x) => x.id);
  if (new Set(ids).size !== ids.length) fail('Two candidates have the same id. Give every candidate its own id.', 'BAD_ITEMS');
  if (!['deterministic', 'pause'].includes(fallback)) fail('fallback is "deterministic" or "pause".', 'BAD_FALLBACK');
  const name = provider && NAME.test(String(provider.name || '')) ? provider.name : null;
  const without = (state, why) => (fallback === 'pause'
    ? { method: 'paused', items: null, provider: { name, state, why }, say: `The order was not computed: ${why}. Nothing is reported. Ask again when the provider can be used, or ask for the fixed order.` }
    : { method: 'deterministic', items: deterministicOrder(items), provider: { name, state, why } });

  if (!provider) return without('none', 'no provider is set up');
  if (!name) return without('bad provider', 'the provider has no usable name');
  if (provider.enabled === false) return without('off', `the provider "${name}" is switched off`);
  if (typeof provider.rank !== 'function') return without('bad provider', `the provider "${name}" has no rank function`);
  if (ticket) {
    const b = allow(root, cfg, ticket, { work: 'rerank', optional: true });
    if (b.decision !== 'run') return without('not asked', b.message);
  }
  let answer;
  try { answer = await within(timeoutMs, async () => provider.rank(items.map((x) => ({ ...x })), String(question))); } catch (e) {
    return without('failed', `the provider "${name}" did not answer (${e.code || e.name || 'error'})`);
  }
  // Only a reordering of the same items counts as an answer.
  const order = Array.isArray(answer) ? answer.map((x) => (x && typeof x === 'object' ? x.id : x)) : null;
  const same = order && order.length === ids.length && new Set(order).size === ids.length && order.every((id) => ids.includes(id));
  if (!same) return without('bad answer', `the provider "${name}" did not return the same candidates in another order`);
  const byId = new Map(items.map((x) => [x.id, x]));
  return { method: `provider:${name}`, items: order.map((id) => byId.get(id)), provider: { name, state: 'used' } };
}
