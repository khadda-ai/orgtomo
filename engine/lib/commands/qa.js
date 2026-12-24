// orgtomo qa matrix | coverage | delta | jest
import path from 'node:path';
import { layout } from '../paths.js';
import { storeMatrix, matrixCoverage, probeCoverage, manifestOf, manifestDelta } from '../qamatrix.js';
import { loadTicket } from '../ticket.js';
import { buildOrg } from '../config.js';
import { readJson, fail } from '../util.js';
import { runJest } from '../localtests.js';

/** @param {{root: string, cfg: object, sub: string, pos: string[], opt: object, need: Function}} ctx */
export default function qa({ root, cfg, sub, pos, opt, need }) {
  const key = need(pos[0], 'ticket key');
  loadTicket(root, key);
  if (sub === 'jest') return runJest(root, cfg, { key, actor: opt.actor && opt.actor !== true ? String(opt.actor) : undefined, files: pos.slice(1) });
  const dir = layout(root).ticketDir(key);
  const b = buildOrg(cfg).name;
  if (sub === 'matrix') return storeMatrix(root, cfg, key);
  if (sub === 'coverage') {
    const org = opt.org && opt.org !== true ? String(opt.org) : b;
    const report = readJson(path.join(dir, org === b ? '05-qa.json' : `05-qa-${org}.json`), null) || fail(`There is no QA report for ${org} on ${key} yet.`, 'NOT_FOUND');
    const cov = matrixCoverage(root, cfg, key, report);
    return { ticket: key, org, verdict: report.verdict, rows: cov.rows, not_covered: cov.uncovered.map((r) => r.id), set_aside: cov.set_aside.map((r) => ({ row: r.id, reason: r.reason })), probes: probeCoverage(root, key, report, readJson(path.join(dir, '03-plan.json'), null), readJson(path.join(dir, '04-build.json'), null)?.components || []), problems: cov.problems };
  }
  if (sub === 'delta') {
    const org = need(pos[1], 'target org');
    const delta = manifestDelta(manifestOf(root, key, b), manifestOf(root, key, org));
    return { ticket: key, build_org: b, target_org: org, same_assurance: delta.length === 0, differences: delta };
  }
  return fail('Use: orgtomo qa matrix <KEY> | coverage <KEY> [--org <org>] | delta <KEY> <org> | jest <KEY> [test file ...]');
}
qa.summary = 'The test cases the engine derived for a ticket, what a QA report covers of them, the difference between two orgs, and a recorded run of the component (Jest) tests.';
