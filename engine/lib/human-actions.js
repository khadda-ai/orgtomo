// Human actions added since 0.4. Each one is something only a person may do
// (adopt a changed requirement, confirm a deploy reference, approve a rule).
//
// One action, two doors, both closed to agents:
//   in Claude Code    /orgtomo:do <action> <arguments>     (recorded by the hook when the human types it)
//   in a terminal     orgtomo human <action> <arguments>
//
// An action function gets (root, cfg, words, { source }) and returns what to
// show. It must check its own arguments and fail with a readable message.
//   fn.summary   one line for the help and the repository self-check
//   fn.usage     the arguments, as text

import { human } from './ticket.js';
import { fail } from './util.js';

const KEY = /^[A-Z][A-Z0-9_]*-[0-9]+$/;
const keyOf = (words) => words.find((w) => KEY.test(w)) || fail('Name the ticket (ABC-123).');
const restOf = (words, skip = []) => words.filter((w) => !KEY.test(w) && !skip.includes(w)).join(' ');

/** orgtomo human reroute <KEY> <question|bug|feature|config> <why> */
function reroute(root, cfg, words, { source }) {
  const key = keyOf(words);
  const route = words.find((w) => ['question', 'bug', 'feature', 'config'].includes(w));
  return human.reroute(root, cfg, key, { route, note: restOf(words, [route]), source });
}
reroute.summary = 'Move a ticket to another route (question, bug, feature, config). The work starts again; earlier approvals and checks do not carry over.';
reroute.usage = '<KEY> <question|bug|feature|config> <why>';

/** orgtomo human new-line <KEY> <what changed in the requirement> */
function newLine(root, cfg, words, { source }) {
  return human.newLine(root, cfg, keyOf(words), { note: restOf(words), source });
}
newLine.summary = 'Open a new line of work on a ticket after an adopted change of its requirement. The repair count of the new line starts at zero; the old line stays on record.';
newLine.usage = '<KEY> <what changed in the requirement>';

export const HUMAN_ACTIONS = {
  reroute,
  'new-line': newLine,
};
