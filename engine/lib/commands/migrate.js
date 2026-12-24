// orgtomo migrate plan | apply | status | rollback
import * as M from '../migrate.js';
import { fail } from '../util.js';

/** @param {{root: string, sub: string, requireHuman: (what: string) => void}} ctx */
export default function migrate({ root, sub, requireHuman }) {
  if (!sub || sub === 'status') return M.status(root);
  if (sub === 'plan') return M.plan(root);
  if (sub === 'apply') { requireHuman('orgtomo migrate apply'); return M.apply(root); }
  if (sub === 'rollback') { requireHuman('orgtomo migrate rollback'); return M.rollback(root); }
  return fail('Use: orgtomo migrate plan | apply | status | rollback');
}
// The plan must be readable when the configuration is broken: that is one of the things it reports.
migrate.noConfig = true;
migrate.summary = 'Upgrade a workspace made by an older Orgtomo (plan, apply, status, rollback).';
