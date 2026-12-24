// orgtomo ask "<question>" [--org <org>] [--ticket <KEY>] [--limit n] [--cursor <id>] [--live] [--save]
// orgtomo ask accept <answer id> | orgtomo ask stats
//
// A read-only question about one org of this project, answered with facts that
// have a source. See engine/lib/answers.js and docs/ANSWERS.md.
import { ask, acceptAnswer, answerStats, saveAnswer } from '../answers.js';
import { allow } from '../budget.js';
import { loadTicket } from '../ticket.js';
import { fail } from '../util.js';

/** @param {{root: string, cfg: object, sub: string, pos: string[], opt: object, need: Function}} ctx */
export default function askCommand({ root, cfg, sub, pos, opt, need }) {
  if (sub === 'accept') return acceptAnswer(root, need(pos[0], 'answer id'));
  if (sub === 'stats') return answerStats(root);
  const text = [sub, ...pos].filter((w) => w !== undefined && w !== true).join(' ').trim();
  const cursor = opt.cursor && opt.cursor !== true ? String(opt.cursor) : null;
  if (!text && !cursor) return fail('Use: orgtomo ask "<question>" [--org <org>] [--limit n] [--cursor <id>] [--live] [--save] | ask accept <answer id> | ask stats');
  // asked for a ticket: work that only makes the answer nicer is left out when the budget of that ticket is used up
  const key = opt.ticket && opt.ticket !== true ? String(opt.ticket) : null;
  if (key) loadTicket(root, key);
  const allowOptional = key ? ({ work }) => { const b = allow(root, cfg, key, { work: 'answer-extras', optional: true }); return { ok: b.decision === 'run', why: `${work}: ${b.message}` }; } : undefined;
  const a = ask(root, cfg, { question: text, org: opt.org && opt.org !== true ? String(opt.org) : null, limit: opt.limit && opt.limit !== true ? Number(opt.limit) : undefined, cursor, live: opt.live === true, ...(allowOptional ? { allowOptional } : {}) });
  return opt.save === true ? { ...a, saved: saveAnswer(root, a) } : a;
}
askCommand.summary = 'Ask a read-only question about one org of the project. The answer holds facts with their sources, what it cannot show, and a cursor when it was cut.';
