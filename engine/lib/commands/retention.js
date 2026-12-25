// orgtomo retention plan | apply | history | receipt
import * as R from '../retention.js';
import { fail } from '../util.js';

/** @param {{root: string, cfg: object, sub: string, pos: string[], need: Function}} ctx */
export default function retention({ root, cfg, sub, pos, need }) {
  if (!sub || sub === 'plan') return R.plan(root, cfg);
  // The command never removes anything. Removing is a human action, for the exact plan the person looked at.
  if (sub === 'apply') { const p = R.plan(root, cfg); return { applied: false, plan: p, say: p.remove.length ? `Nothing was removed. Removing is done by a person, for exactly this plan: orgtomo human retention-apply ${p.digest}  (in Claude Code: /orgtomo:do retention-apply ${p.digest})` : 'Nothing to remove.' }; }
  if (sub === 'history') return R.history(root);
  if (sub === 'receipt') return (({ ok, reason, removed_by_retention }) => ({ ticket: pos[0], evidence: pos[1], can_back_a_claim: ok, ...(reason ? { reason } : {}), ...(removed_by_retention ? { removed_by_retention } : {}) }))(R.receiptStanding(root, need(pos[0], 'ticket key'), need(pos[1], 'evidence id (E###)')));
  return fail('Use: orgtomo retention plan | apply | history | receipt <KEY> <E###>');
}
retention.summary = 'What would be removed after the retention time (plan), and what was removed before. Removing itself is a human action.';
