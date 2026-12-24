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

import { KNOWLEDGE_ACTIONS } from './commands/knowledge-actions.js';

export const HUMAN_ACTIONS = {
  // sources, decisions from meeting notes, reader preferences, rules (commands/knowledge-actions.js)
  ...KNOWLEDGE_ACTIONS,
};
