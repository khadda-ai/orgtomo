// Meeting notes, read-only: Granola through the host's read tools, or files
// the owner drops into a folder of the workspace.
//
//   provider=granola   one workspace id, and optionally the folder ids that
//                      belong to this project (without folders: every note the
//                      read tool returns for that workspace)
//   provider=file      one folder inside this workspace
//
// The Granola adapter was not run against the real service; see docs/VERIFICATION.md.
import { fail } from '../../util.js';
import { assertInside } from '../../scope.js';
import { rel } from '../../paths.js';
import { needId, listOf, onlyKeys, checkScope, refuse } from './shared.js';

export default {
  kind: 'notes',
  title: 'Meeting notes (Granola or files)',
  needs: 'provider=granola workspace=<workspace id> [folders=<folder ids>]  |  provider=file folder=<folder in this workspace>',
  trust: 'host-read',
  scoped: false,
  binding(f, { root }) {
    onlyKeys(f, ['provider', 'workspace', 'folders', 'folder', 'label'], 'notes');
    if (f.provider === 'file') {
      const folder = String(f.folder ?? '').trim() || fail('Name the folder inside this workspace that holds the note files (folder=vault/meetings/inbox).', 'BAD_BINDING');
      return { provider: 'file', folder: rel(root, assertInside(root, folder, 'folder')) };
    }
    if (f.provider !== 'granola') fail('provider is "granola" or "file".', 'BAD_BINDING');
    const folders = listOf(f.folders).map((x) => needId(x, 'The notes folder'));
    return { provider: 'granola', workspace: needId(f.workspace, 'The notes workspace'), ...(folders.length ? { folders: [...new Set(folders)] } : {}) };
  },
  account: (b) => (b.provider === 'file' ? `file:${b.folder}` : `granola:${b.workspace}`),
  containers: (b) => (b.provider === 'file' ? [b.folder] : b.folders || []),
  checkBatch: (batch, b) => (b.provider === 'granola' && b.folders ? checkScope(batch, b.folders, { required: false, what: 'folders' }) : null),
  checkItem(item, b) {
    const bound = b.provider === 'file' ? [b.folder] : b.folders;
    if (bound && !bound.includes(item.container)) return refuse('OUT_OF_SCOPE', `Note ${item.id} is in folder "${item.container}", which this source is not bound to.`);
    return null;
  },
};
