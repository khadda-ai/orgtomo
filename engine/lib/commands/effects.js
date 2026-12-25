// orgtomo effects list | show | reconcile
import { listEffects, getEffect, reconcile, markInterrupted, lookStanding } from '../effects.js';
import { fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));

/** @param {{root: string, sub: string, pos: string[], opt: object, actor: string|null, need: Function}} ctx */
export default function effects({ root, sub, pos, opt, actor, need }) {
  if (!sub || sub === 'list') return listEffects(root, { ticket: text(opt.ticket), open: Boolean(opt.open) }).map(({ id, ticket, kind, target, state, attempts, evidence, updated_at }) => ({ id, ticket, kind, target, state, attempts, evidence, updated_at }));
  if (sub === 'show') return getEffect(root, need(pos[0], 'effect id')) || fail(`No effect ${pos[0]}.`, 'NO_EFFECT');
  if (sub === 'interrupted') return markInterrupted(root, { ticket: text(opt.ticket) });
  if (sub === 'reconcile') {
    if (actor === 'builder') fail('Whoever started the action does not decide how it ended. The Lead, the Tester or a human looks at the target and records it.', 'WRONG_ACTOR');
    const e = getEffect(root, need(pos[0], 'effect id')) || fail(`No effect ${pos[0]}.`, 'NO_EFFECT');
    const evidence = need(text(opt.evidence), '--evidence <E###>');
    const observed = need(text(opt.observed), '--observed committed|absent');
    // The receipt has to be a look at the org of the action, made after it. Any other receipt settles nothing, and nothing is repeated on it.
    if (['intended', 'uncertain'].includes(e.state)) { const look = lookStanding(root, e, evidence); if (!look.ok) fail(`${look.why}.`, 'BAD_RECONCILE'); }
    return reconcile(root, e.id, { observed, evidence });
  }
  return fail('Use: orgtomo effects list [--ticket <KEY>] [--open] | show <id> | interrupted | reconcile <id> --observed committed|absent --evidence <E###>');
}
effects.summary = 'Actions on an org: which were started, how they ended, and which need a look before anything is repeated.';
