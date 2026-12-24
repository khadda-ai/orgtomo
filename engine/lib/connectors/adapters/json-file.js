// A file or JSON import: anything the owner exported from a system that has
// no adapter of its own. A source is one named collection. A hand-over must be
// signed with a key the owner holds, or be brought in by the owner through the
// human door (orgtomo human import-file).
import { needId, onlyKeys, keyEnv, refuse } from './shared.js';

export default {
  kind: 'json-file',
  title: 'A file or JSON import',
  needs: 'collection=<an id you choose for this stream of files> [key_env=<NAME>]',
  trust: 'signed-or-owner',
  scoped: false,
  binding(f) {
    onlyKeys(f, ['collection', 'key_env', 'label'], 'json-file');
    const key = keyEnv(f.key_env);
    return { collection: needId(f.collection, 'The collection'), ...(key ? { key_env: key } : {}) };
  },
  account: (b) => b.collection,
  containers: (b) => [b.collection],
  checkBatch: () => null,
  checkItem: (item, b) => (item.container === b.collection ? null : refuse('OUT_OF_SCOPE', `Item ${item.id} names the collection "${item.container}", which this source is not bound to.`)),
};
