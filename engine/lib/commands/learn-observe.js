// orgtomo learn observe --agent <agent> --signature <kind of thing> --fact "<what happened>" [--ticket KEY] [--kind mistake|good|feedback]
import { observeReported } from '../learning.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));

/** @param {{root: string, cfg: object, opt: object, actor: string|null, need: Function}} ctx */
export default function learnObserve({ root, cfg, opt, actor, need }) {
  const rec = observeReported(root, cfg, { agent: need(text(opt.agent), '--agent <agent>'), signature: need(text(opt.signature), '--signature <kind of thing>'), fact: need(text(opt.fact), '--fact "<what happened>"'), ticket: text(opt.ticket), stage: text(opt.stage), kind: text(opt.kind), intent: text(opt.intent), root_cause: text(opt['root-cause']) }, { actor });
  return { ...rec, note: 'Kept as a report. It is not checked by the engine, so it never counts towards a lesson applying itself.' };
}
learnObserve.summary = 'Report something that happened. It is kept as an untrusted observation for the Coach and for people.';
