// Another tracker, read-only, through its export: versioned JSON in the
// import shape. A source is one system, one site of it and a list of project
// ids. Because no read tool of a known host stands behind it, a hand-over must
// be signed by the system that exports it (the owner gives its public key to the
// binding), or be brought in by the owner.
import { fail } from '../../util.js';
import { needId, needIds, onlyKeys, publicKey, checkScope, inBound } from './shared.js';

export default {
  kind: 'tracker',
  title: 'Another tracker (read-only export)',
  needs: 'system=<short name> site=<site id> projects=<project ids> [public_key=<base64>]',
  trust: 'signed-or-owner',
  scoped: false,
  binding(f) {
    onlyKeys(f, ['system', 'site', 'projects', 'public_key', 'label'], 'tracker');
    const system = String(f.system ?? '').trim();
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(system)) fail('system is a short name of the tracker in small letters, for example "boards".', 'BAD_BINDING');
    const key = publicKey(f.public_key);
    return { system, site: needId(f.site, 'The tracker site'), projects: needIds(f.projects, 'the tracker project ids'), ...(key ? { public_key: key } : {}) };
  },
  account: (b) => `${b.system}:${b.site}`,
  containers: (b) => b.projects,
  checkBatch: (batch, b) => checkScope(batch, b.projects, { required: false, what: 'projects' }),
  checkItem: (item, b) => inBound(item, b.projects, 'project'),
  tickets: (item) => (/^[A-Z][A-Z0-9_]*-[0-9]+$/.test(String(item.id)) ? [String(item.id)] : []),
};
