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

import { org as getOrg } from './config.js';
import { recordChange, settleChange } from './snapshot-inbox.js';
import { fail } from './util.js';

/**
 * A person says: this was changed in the org (a deploy by hand, a flow version that was activated).
 * The engine does not take the person's word for what the org holds now. It marks the named components as possibly
 * out of date at once; the next snapshot refresh reads them again.
 */
function changed(root, cfg, words, { source }) {
  const orgName = words.find((w) => cfg.orgs.orgs?.[w]) || fail('Name the org: changed <org> <Type:Name> ... [what was done]', 'BAD_EVENT');
  const refs = words.filter((w) => /^[A-Za-z]+:.+/.test(w));
  const note = words.filter((w) => w !== orgName && !refs.includes(w)).join(' ');
  const r = recordChange(root, cfg, getOrg(cfg, orgName).name, { kind: 'human_confirmed', refs, source, payload: note ? { note } : {} });
  return { ...r, next: `orgtomo snapshot refresh ${orgName}` };
}
changed.summary = 'Say that something was changed in an org by hand. The named components are marked as possibly out of date until the org is read again.';
changed.usage = '<org> [<Type:Name> ...] [what was done]';

/**
 * A person says: I looked at this, it is in order now. That closes a mark on something no snapshot can read
 * (a persona, for example). A mark on a component the snapshot reads is not closed this way.
 */
function checked(root, cfg, words, { source }) {
  const orgName = words.find((w) => cfg.orgs.orgs?.[w]) || fail('Name the org: checked <org> <Type:Name> ... [what was found]', 'BAD_EVENT');
  const refs = words.filter((w) => w === '*' || /^[A-Za-z]+:.+/.test(w));
  const note = words.filter((w) => w !== orgName && !refs.includes(w)).join(' ');
  return settleChange(root, cfg, getOrg(cfg, orgName).name, { refs, by: source || 'a person', note });
}
checked.summary = 'Say that something was looked at and is in order, where reading the org cannot answer: a persona, a component the org did not hand out when it was asked again, or (with *) the whole org after a new snapshot. Its mark is closed. A component the snapshot holds keeps its mark until the org is read again.';
checked.usage = '<org> <Type:Name | *> ... [what was found]';

export const HUMAN_ACTIONS = {
  changed,
  checked,
};
