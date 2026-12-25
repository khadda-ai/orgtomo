// What only a person may do for browser journeys. Both actions are reached
// through /orgtomo:do <action> in Claude Code and orgtomo human <action> in a
// terminal; both doors are closed to agents (human-actions.js).
import { markSignedIn } from './runner.js';
import { approveImage } from './proof.js';
import { fail } from '../util.js';

/** "I finished the sign-in for this paused job." Without it a job that waits for a second sign-in step does not resume. */
export function browserSignedIn(root, cfg, words, { source = 'terminal' } = {}) {
  return markSignedIn(root, words[0] || fail(`Use: orgtomo human browser-signed-in ${browserSignedIn.usage}. The job ids are shown by: orgtomo journey sessions`, 'BAD_ARGS'), { source });
}
browserSignedIn.summary = 'Confirm that you finished the sign-in (for example a second step) for a paused journey job, so that it may resume.';
browserSignedIn.usage = '<job id>';

/** "This one picture may be named in an export." A picture is approved by its digest, one at a time. */
export function browserApproveImage(root, cfg, words, { source = 'terminal' } = {}) {
  return approveImage(root, words[0] || fail(`Use: orgtomo human browser-approve-image ${browserApproveImage.usage}`, 'BAD_ARGS'), { source, note: words.slice(1).join(' ') });
}
browserApproveImage.summary = 'Approve one picture, named by its sha256 digest, so that an export of a journey run may name it.';
browserApproveImage.usage = '<sha256 of the file> [note]';
