// Slack, read-only. A source is one workspace (team id) and a list of channel
// ids. Messages of other channels, of channels the account is not a member of,
// and direct messages are refused.
//
// Id forms follow Slack's own documentation of object ids (team ids start with
// T, channel ids with C or G). This adapter was not run against the real
// service; see docs/VERIFICATION.md.
import { needId, needIds, onlyKeys, checkScope, inBound, refuse } from './shared.js';

const TEAM = /^T[A-Z0-9]{2,}$/;
const CHANNEL = /^[CG][A-Z0-9]{2,}$/;

export default {
  kind: 'slack',
  title: 'Slack channels (read-only)',
  needs: 'team=<team id, T...> channels=<channel ids, C... or G...>',
  trust: 'host-read',
  scoped: true,
  binding(f) {
    onlyKeys(f, ['team', 'channels', 'label'], 'slack');
    return {
      team: needId(f.team, 'The Slack workspace', TEAM, 'The team id starts with T; it is in the workspace URL and in the answer of the host\'s read tools.'),
      channels: needIds(f.channels, 'the Slack channel ids', CHANNEL, 'A channel id starts with C or G; open the channel details to copy it.'),
    };
  },
  account: (b) => b.team,
  containers: (b) => b.channels,
  checkBatch: (batch, b) => checkScope(batch, b.channels, { required: true, what: 'channels' }),
  checkItem(item, b) {
    const type = String(item.fields?.channel_type || '').toLowerCase();
    if (['im', 'mpim', 'dm'].includes(type)) return refuse('HIDDEN_CHANNEL', `Item ${item.id} is a direct message. Direct messages are never a project source.`);
    const out = inBound(item, b.channels, 'channel');
    if (out) return out;
    if (item.acl.member === false) return refuse('HIDDEN_CHANNEL', `Item ${item.id} is from a channel the bound account is not a member of. A hidden channel is never read.`);
    return null;
  },
};
