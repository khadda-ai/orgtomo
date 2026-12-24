// orgtomo scope status | receipts [org]
import { listBindings, scopeReceipts, productionAccess } from '../binding.js';
import { listLeases, lockService } from '../leases.js';
import { credentialIsolation } from '../sfcli.js';
import { projectOf } from '../scope.js';
import { hasStore } from '../store.js';
import { fail } from '../util.js';

/** @param {{root: string, cfg: object, sub: string, pos: string[]}} ctx */
export default function scope({ root, cfg, sub, pos }) {
  if (!sub || sub === 'status') {
    return {
      project: hasStore(root) ? projectOf(root).projectId : null,
      production_access: productionAccess(cfg),
      credentials: credentialIsolation(cfg),
      lock_service: lockService(),
      orgs: Object.entries(cfg.orgs.orgs || {}).map(([name, o]) => {
        const b = listBindings(root).filter((x) => x.org_name === name).at(-1);
        return { org: name, role: o.role, alias: o.alias, bound: b ? { binding: b.id, status: b.status, org_id: b.org_id, user: b.principal, is_sandbox: b.is_sandbox, auth_epoch: b.auth_epoch, checked_at: b.checked_at, reason: b.reason || undefined } : null };
      }),
      leases: listLeases(root),
      note: 'A binding shows which org and which user answered last. It lets Orgtomo show things; before a write, a run or a test the org is always asked again.',
    };
  }
  if (sub === 'receipts') return scopeReceipts(root, { org: pos[0] }).slice(-50);
  return fail('Use: orgtomo scope status | receipts [org]');
}
scope.summary = 'Which org and user each org name is bound to, how production and logins are set, and the last checks.';
