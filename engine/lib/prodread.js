// The production read service: the only door to a production org.
//
// Production is not connected unless safety.yaml opens this door on purpose:
//   production.access: disconnected   (default) nothing contacts production
//                      read-parity    after a human deploy, compare metadata with the build (read-only)
//                      masked-read    also bounded SELECT queries, always masked
// Whatever the setting, nothing here can write, run code, start a test or open
// a browser: those requests are refused before the org is contacted. Every
// contact is written to .orgtomo/state/production-reads.jsonl.
import path from 'node:path';
import { layout } from './paths.js';
import { preflight, productionAccess } from './binding.js';
import { sfRunner } from './sfcli.js';
import { appendLine, nowIso } from './util.js';

const READS = ['identify', 'read', 'retrieve', 'parity-read'];

/**
 * Authorise one read of production. Throws PRODUCTION or PRODUCTION_DISCONNECTED when it is not allowed.
 * @param {{org: string, verb: string, actor?: string, key?: string, surface?: string, why?: string}} req
 */
export function productionGate(root, cfg, req) {
  const receipt = preflight(root, cfg, { ...req, run: sfRunner(root, cfg), service: READS.includes(req.verb) ? 'production-read' : null });
  appendLine(path.join(layout(root).state, 'production-reads.jsonl'), JSON.stringify({ at: nowIso(), org: req.org, verb: req.verb, actor: req.actor || null, ticket: req.key || null, access: productionAccess(cfg), scope_receipt: receipt.id, why: req.why || null }));
  return receipt;
}
export { productionAccess };
