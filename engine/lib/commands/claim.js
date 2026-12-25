// orgtomo claim assert | list | show | status
//   assert <KEY> --ac <id> --subject <record id | Test.method | Type:Name> [--field <name>] --op <operator> [--expected <JSON>] --evidence <E###>
//   a count:  --subject query:<Object> [--where "<filter of the query>"] --op count_equals|count_gte --expected <n> --evidence <E###> [--control <E###>]
import { assertClaim, listClaims, getClaim, acceptanceStatus, claimStands, OPERATORS } from '../claims.js';
import { loadTicket } from '../ticket.js';
import { fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));
/** --expected takes JSON ("null", "\"Auto\"", "3", "true"); text that is not JSON is taken as a string. Left out, the engine refuses every operator that compares with a value. */
const parseExpected = (v) => { if (v === undefined || v === true) return undefined; try { return JSON.parse(v); } catch { return String(v); } };

/** @param {{root: string, sub: string, pos: string[], opt: object, actor: string|null, need: Function, list: Function}} ctx */
export default function claim({ root, sub, pos, opt, actor, need, list }) {
  const key = need(pos[0], 'ticket key');
  loadTicket(root, key);
  if (sub === 'assert') {
    if (actor && !['tester', 'reproducer', 'lead', 'reviewer', 'human'].includes(actor)) fail('A claim is asserted by the Tester, the Reproducer, the Lead, the Reviewer or a human. Whoever built the change does not check it.', 'WRONG_ACTOR');
    const c = assertClaim(root, key, {
      acceptance: text(opt.ac), subject: need(text(opt.subject), '--subject <record id, test name or component>'), field: text(opt.field),
      operator: need(text(opt.op), `--op <${OPERATORS.join('|')}>`), expected: parseExpected(opt.expected), receipt: need(text(opt.evidence), '--evidence <E###>'),
      org: text(opt.org), persona: text(opt.persona), critical: opt['not-critical'] ? false : true, depends_on: list(opt['depends-on']),
      // a count: the filter of the query that was counted, and the query that shows a zero is real
      where: text(opt.where), control: text(opt.control),
    }, { actor });
    return {
      claim: c.id, outcome: c.outcome, acceptance: c.acceptance, expected: c.expected, actual: c.actual, tool_succeeded: c.tool_ok, reasons: c.reasons.length ? c.reasons : undefined,
      next: c.outcome === 'PASS' ? `Name ${c.id} under "checks" of the result that covers ${c.acceptance || 'it'}.` : c.outcome === 'FAIL' ? 'The org does not hold the expected value. Report it as a failure; do not look for another receipt that agrees.' : 'This receipt cannot stand behind the claim. Read the reasons, observe again the right way, and assert again.',
    };
  }
  // A current pass is shown with the state of its receipt: a pass that lost it is listed as it was stored, and said not to count.
  const lost = (c) => { if (c.status !== 'current' || c.outcome !== 'PASS') return undefined; const st = claimStands(root, key, c); return st.ok ? undefined : st.why; };
  if (!sub || sub === 'list') return listClaims(root, key, { acceptance: text(opt.ac), current: Boolean(opt.current) }).map((c) => { const { id, acceptance, subject, field, operator, expected, actual, receipt, outcome, status, reasons, scope } = c; return { id, acceptance, subject, field, operator, expected, actual, receipt, control: scope.control || undefined, outcome, status, no_longer_counts: lost(c), org: scope.org, persona: scope.persona, observer: scope.observer, reasons: reasons.length ? reasons : undefined }; });
  if (sub === 'show') { const c = getClaim(root, key, need(pos[1], 'claim id (CL-n)')) || fail(`No claim ${pos[1]} on ${key}.`, 'NO_CLAIM'); const why = lost(c); return why ? { ...c, no_longer_counts: why } : c; }
  if (sub === 'status') return acceptanceStatus(root, key, { org: text(opt.org) });
  return fail('Use: orgtomo claim assert|list|show|status <KEY> ...');
}
claim.summary = 'Check a statement about the org against a receipt; the engine reads the actual value itself.';
