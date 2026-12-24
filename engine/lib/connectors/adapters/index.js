// The source adapters, by kind. Each one is a description and a set of
// checks; none of them opens a connection.
//
//   kind        the name used in commands
//   title       words for people
//   needs       what a binding of this kind must hold
//   trust       "host-read": a read tool of the host hands the items over
//               "signed-or-owner": a hand-over must be signed, or brought in by the owner
//   scoped      true: every hand-over must say which containers it read
//   binding(fields, {root})   check and tidy the fields of a binding, or stop
//   account(binding)          the account a hand-over must name
//   containers(binding)       the places the source is bound to
//   checkBatch(batch, binding), checkItem(item, binding)   null, or { refuse: CODE, why }
//   prepare(item, binding)    optional: reduce an item to what may be kept
//   tickets(item)             optional: ticket keys the item stands for
import jira from './jira.js';
import jsonFile from './json-file.js';
import tracker from './tracker.js';
import notes from './notes.js';
import gmail from './gmail.js';
import slack from './slack.js';
import { fail } from '../../util.js';

export const ADAPTERS = { jira, 'json-file': jsonFile, tracker, notes, gmail, slack };

export const adapter = (kind) => (Object.hasOwn(ADAPTERS, kind) ? ADAPTERS[kind] : fail(`Unknown kind of source "${kind}". Kinds: ${Object.keys(ADAPTERS).join(', ')}.`, 'UNKNOWN_KIND'));

/** What each kind is and what its binding needs, for help and for the panel. */
export const describeAdapters = () => Object.fromEntries(Object.entries(ADAPTERS).map(([k, a]) => [k, { title: a.title, needs: a.needs, hand_over: a.trust === 'signed-or-owner' ? 'signed, or brought in by the owner' : 'from a read tool of the host', says_what_it_read: a.scoped }]));
