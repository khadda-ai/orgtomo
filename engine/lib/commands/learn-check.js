// orgtomo learn check <KEY> <stage>
import { checkRules } from '../learning.js';
import { loadTicket } from '../ticket.js';

/** @param {{root: string, cfg: object, sub: string, pos: string[], need: Function}} ctx */
export default function learnCheck({ root, cfg, sub, pos, need }) {
  const key = need(sub, 'ticket key');
  loadTicket(root, key);
  const r = checkRules(root, cfg, key, need(pos[0], 'stage (understand, repro, plan, build, test, review)'));
  return { ...r, next: r.ok ? 'No approved rule holds this stage. This is not proof of anything in the org; the gates still decide.' : 'An approved rule found the omission it was made for. Add what is missing to the stage result, then check again.' };
}
learnCheck.summary = 'Check a stage result against the approved rules of this project before it is submitted.';
