// orgtomo meetings propose --file <proposal.json>
import { propose } from '../intent.js';

/** @param {{root: string, cfg: object, actor: string|null, readInput: Function}} ctx */
export default function meetingsPropose({ root, cfg, actor, readInput }) {
  return propose(root, cfg, readInput(), { actor: actor || 'terminal' });
}
meetingsPropose.summary = 'Turn what a note says about a ticket into a proposal: a link and a before/after difference of the acceptance criteria. Nothing changes until the owner adopts it.';
