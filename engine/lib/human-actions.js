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
import { recordConformance, withdrawConformance } from './hosts/conformance.js';

/** Words like `build=codex-cli 1.2.3 command=codex exec --json checks=a,b` as an object. A value runs up to the next key and may hold spaces. */
function namedValues(words, keys) {
  const text = words.join(' ');
  const marks = [...text.matchAll(new RegExp(`(?:^|\\s)(${keys.join('|')})=`, 'g'))];
  const out = {};
  marks.forEach((m, i) => { out[m[1]] = text.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : text.length).trim().replace(/^(["'])(.*)\1$/, '$2'); });
  return out;
}

/** orgtomo human host-verified <host> <level> build=... command=... checks=a,b [note=...]   |   <host> withdraw [reason] */
function hostVerified(root, cfg, words, { source } = {}) {
  const [host, level, ...rest] = words;
  if (level === 'withdraw') return withdrawConformance(root, cfg, String(host || ''), { reason: rest.join(' ') });
  const v = namedValues(rest, ['build', 'command', 'checks', 'note']);
  return recordConformance(root, cfg, { host, level, build: v.build, command: v.command, checks: String(v.checks || '').split(/[,\s]+/).filter(Boolean), note: v.note, source });
}
hostVerified.summary = 'Record how far a coding tool was really tried in this workspace, with the client build and the command you ran.';
hostVerified.usage = '<host> <level> build=<client build> command=<what you ran> checks=<a,b,c> [note=<text>]   |   <host> withdraw [reason]';

export const HUMAN_ACTIONS = {
  'host-verified': hostVerified,
};
