// orgtomo repair status <KEY>
import { repairStatus } from '../repair.js';
import { loadTicket } from '../ticket.js';
import { fail } from '../util.js';

/** @param {{root: string, cfg: object, sub: string, pos: string[], need: Function}} ctx */
export default function repair({ root, cfg, sub, pos, need }) {
  if (sub !== 'status') return fail('Use: orgtomo repair status <KEY>');
  const t = loadTicket(root, need(pos[0], 'ticket key'));
  const m = repairStatus(root, cfg, t);
  return { ...m, status: t.status, stage: t.stage, next_actor: t.status === 'escalated' ? 'human' : t.status === 'blocked' ? 'human' : m.left === 0 ? 'the team, with no repair left: the next failure stops the ticket' : 'the team' };
}
repair.summary = 'How many repairs a ticket used, the limit, and every decision the engine took about a failure.';
