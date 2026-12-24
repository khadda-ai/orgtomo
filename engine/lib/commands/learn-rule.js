// orgtomo learn rule propose | list | show | backtest | hits
import * as L from '../learning.js';
import { fail } from '../util.js';

const HUMAN = { approve: 'rule-approve', reject: 'rule-reject', rollback: 'rule-rollback', 'false-positive': 'rule-false-positive', export: 'policy-export', adopt: 'policy-adopt' };

/** @param {{root: string, cfg: object, sub: string, pos: string[], actor: string|null, need: Function, readInput: Function}} ctx */
export default function learnRule({ root, cfg, sub, pos, actor, need, readInput }) {
  if (sub === 'propose') {
    if (actor && !['coach', 'human'].includes(actor)) fail('Rules are proposed by the Coach.', 'WRONG_ACTOR');
    return L.proposeRule(root, cfg, readInput(), { by: actor || 'terminal' });
  }
  if (!sub || sub === 'list') return L.listRules(root).map((r) => ({ id: r.id, kind: r.scope === 'policy' ? 'policy' : 'project rule', agent: r.agent, stage: r.stage, status: r.status, in_force: r.in_force, intent: r.intent, root_cause: r.root_cause, owner: r.owner, statement: (r.versions.find((v) => v.version === r.in_force) || r.versions.at(-1)).statement, waiting: r.versions.some((v) => v.status === 'proposed') }));
  if (sub === 'show') return L.getRule(root, need(pos[0], 'rule id (RL-...)')) || fail(`No rule ${pos[0]}.`, 'NO_RULE');
  if (sub === 'backtest') return L.backtestRule(root, cfg, need(pos[0], 'rule id (RL-...)'));
  if (sub === 'hits') return L.ruleHits(root, need(pos[0], 'rule id (RL-...)'));
  if (Object.hasOwn(HUMAN, sub)) fail(`Only a person decides on a rule. A person types: orgtomo human ${HUMAN[sub]} ...  (or /orgtomo:do ${HUMAN[sub]} ... in Claude Code).`, 'HUMAN_ONLY');
  return fail('Use: orgtomo learn rule propose --file <rule.json> | list | show <RL-id> | backtest <RL-id> | hits <RL-id>');
}
learnRule.summary = 'Rules the engine checks by itself: propose one with samples, see how it did on passing and failing cases, list them and their holds.';
