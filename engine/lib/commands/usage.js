// orgtomo usage report | record | budget | allow
import * as U from '../usage.js';
import { budgetStatus, allow } from '../budget.js';
import { fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));
/** A whole number from a flag, or undefined when the flag is not there. Anything else is refused: a number is never guessed. */
function whole(opt, name) {
  const v = opt[name];
  if (v === undefined) return undefined;
  if (v === true || !/^[0-9]+$/.test(String(v))) fail(`--${name} takes a whole number (got ${JSON.stringify(v === true ? '' : v)}). Nothing was stored.`, 'BAD_USAGE');
  return Number(v);
}

/** @param {{root: string, cfg: object, sub: string, pos: string[], opt: object, actor: string|null, need: Function}} ctx */
export default function usage({ root, cfg, sub, pos, opt, actor, need }) {
  if (!sub || sub === 'report') return U.report(root, { ticket: text(opt.ticket) || pos[0] });
  if (sub === 'record') {
    // A number an agent says about itself is not a report of the host. The host (its hook or its own tooling) or a person passes it on.
    if (actor) fail('Token numbers are passed on by the host or by a person who read them from the host. An agent does not report numbers about itself. Nothing was stored.', 'WRONG_ACTOR');
    return U.recordTokens(root, {
      ticket: need(text(opt.ticket), '--ticket <KEY>'), stage: text(opt.stage), agent: text(opt.agent), source: text(opt.source),
      in: whole(opt, 'tokens-in'), out: whole(opt, 'tokens-out'), cache_read: whole(opt, 'cache-read'), cache_write: whole(opt, 'cache-write'),
    });
  }
  if (sub === 'budget') return budgetStatus(root, cfg, need(pos[0] || text(opt.ticket), 'ticket key'));
  if (sub === 'allow') return allow(root, cfg, need(pos[0] || text(opt.ticket), 'ticket key'), { work: need(text(opt.work), '--work <name of the work>'), optional: Boolean(opt.optional) });
  return fail('Use: orgtomo usage report [--ticket <KEY>] | record --ticket <KEY> --source <name> [--stage <stage>] [--agent <agent>] [--tokens-in n] [--tokens-out n] [--cache-read n] [--cache-write n] | budget <KEY> | allow <KEY> --work <name> [--optional]');
}
usage.summary = 'What a ticket cost and how reliably the tools answered: CLI calls, failures, retries, browser time, human reviews, and tokens as a host reported them; the budget of a ticket.';
