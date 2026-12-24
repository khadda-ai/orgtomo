// orgtomo connectors kinds | sources | import | items | context | purge | policy
import * as C from '../connectors/index.js';
import { fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));
const HUMAN = { bind: 'source-bind', revoke: 'source-revoke', retention: 'source-retention', remove: 'source-remove-item' };

/** @param {{root: string, cfg: object, sub: string, pos: string[], opt: object, actor: string|null, need: Function, readInput: Function, requireHuman: Function}} ctx */
export default function connectors({ root, cfg, sub, pos, opt, actor, need, readInput, requireHuman }) {
  if (sub === 'kinds') return C.describeAdapters();
  if (sub === 'policy') return C.policy();
  if (!sub || sub === 'sources') return C.listSources(root);
  if (sub === 'import') return C.importBatch(root, cfg, readInput(), { actor: actor || 'terminal' });
  if (sub === 'items') return C.listItems(root, { source: text(opt.source), ticket: text(opt.ticket), all: Boolean(opt.all) });
  if (sub === 'context') {
    // An item only some people may see is never shown to an agent. A viewer id an agent typed proves nothing, so only a person at a terminal can name one.
    if (opt.viewer !== undefined) requireHuman('orgtomo connectors context --viewer');
    return C.contextFor(root, cfg, { ticket: need(pos[0], 'ticket key'), viewer: text(opt.viewer) || null });
  }
  if (sub === 'purge') return C.purgeExpired(root);
  if (Object.hasOwn(HUMAN, sub)) fail(`This is a human action. A person types: orgtomo human ${HUMAN[sub]} ...  (or /orgtomo:do ${HUMAN[sub]} ... in Claude Code).`, 'HUMAN_ONLY');
  return fail('Use: orgtomo connectors kinds | sources | import --file <hand-over.json> | items [--source <id>] [--ticket <KEY>] [--all] | context <KEY> [--viewer <id>] | purge | policy');
}
connectors.summary = 'Source adapters (read-only): the bound sources, taking a hand-over, and what outside sources hold about a ticket.';
