// orgtomo jobs list [--state <state>] | reconcile
import { listJobs, reconcileJobs, JOB_STATES } from '../leases.js';
import { fail } from '../util.js';

/** @param {{root: string, sub: string, opt: object}} ctx */
export default function jobs({ root, sub, opt }) {
  if (!sub || sub === 'list') {
    const state = opt.state && opt.state !== true ? String(opt.state) : undefined;
    if (state && !JOB_STATES.includes(state)) fail(`--state must be one of ${JOB_STATES.join(', ')}.`);
    return listJobs(root, { state, ticket: opt.ticket && opt.ticket !== true ? String(opt.ticket) : undefined });
  }
  if (sub === 'reconcile') return reconcileJobs(root);
  return fail('Use: orgtomo jobs list [--state <state>] [--ticket <KEY>] | reconcile');
}
jobs.summary = 'Work on an org that is running, waiting or uncertain; reconcile marks work whose process is gone.';
