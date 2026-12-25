// The recorded cost of one project, for the Today view of the control panel.
//
// It reads the usage records of the engine (engine/lib/usage.js): calls of the
// Salesforce CLI that were counted, browser time that was measured, and token
// numbers that a host reported. A number is given only when it was counted or
// reported. What nobody measured is left out as a number and shown as
// "not recorded"; nothing is ever read as zero.

import { hasStore } from '../store.js';
import { report, NOT_REPORTED } from '../usage.js';

/**
 * @param {string} root workspace folder of the project
 * @returns {{recorded: false} | {recorded: true, since: null, as_of: string|null, metrics: {id: string, value: number|null, unit: string}[], budget: null}}
 *   budget is null: a budget is a limit of one ticket, shown with that ticket, not a number of the project.
 */
export function recordedCost(root) {
  if (!hasStore(root)) return { recorded: false };
  const tickets = report(root).tickets;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  // The sum of what is known. When no ticket has a number for a metric, the metric has no number.
  const total = (pick) => { const known = tickets.map(pick).filter((v) => v !== null); return known.length ? known.reduce((a, b) => a + b, 0) : null; };
  const tokens = (side) => total((t) => (t.tokens?.[side] === NOT_REPORTED || !t.tokens?.[side] ? null : num(t.tokens[side].total)));
  const metrics = [
    { id: 'sf_calls', value: total((t) => num(t.salesforce_cli.calls)), unit: 'calls' },
    { id: 'sf_calls_failed', value: total((t) => num(t.salesforce_cli.failed)), unit: 'calls' },
    { id: 'browser_seconds', value: total((t) => num(t.browser.seconds)), unit: 's' },
    { id: 'tokens_in', value: tokens('in'), unit: 'tokens' },
    { id: 'tokens_out', value: tokens('out'), unit: 'tokens' },
  ];
  if (metrics.every((m) => m.value === null)) return { recorded: false };
  const last = tickets.flatMap((t) => t.rows.map((r) => r.last_at)).filter(Boolean).sort().at(-1) || null;
  return { recorded: true, since: null, as_of: last, metrics, budget: null };
}
