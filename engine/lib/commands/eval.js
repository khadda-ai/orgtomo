// orgtomo eval journeys | hosts | release | rank | grounding
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBenchmark, writeResult, RUNS } from '../evals/journeys.js';
import { hostLevels, useHostLevels } from '../evals/hosts.js';
import { conformance } from '../hosts/conformance.js';
import { runGrounding, loadSet, groundingRuns } from '../evals/grounding.js';
import { releaseBlockers } from '../evals/release.js';
import { rankWithHelp } from '../evals/providers.js';
import { layout } from '../paths.js';
import { assertInside } from '../scope.js';
import { exists, nowIso, fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));
// How far each coding tool was really tried is what a person recorded (orgtomo human host-verified). Generated files alone are no level.
useHostLevels((root, cfg) => conformance(root, cfg).map((c) => ({ host: c.host, level: c.level, evidence: c.verified })));
/**
 * A routes module and a provider module are code that this command runs. An agent's own commands are looked at by the
 * guards before they run; code loaded here would not be. So a person or a build script starts these, never an agent.
 */
function notForAgents(actor, what) {
  if (actor || process.env.CLAUDECODE || process.env.ORGTOMO_VIA) fail(`${what} runs code from a module of the workspace. A person or a build script starts it, in a terminal of their own. An agent does not.`, 'HUMAN_ONLY');
}

/** @param {{root: string, cfg: object, sub: string, pos: string[], opt: object, actor: string|null, need: Function, list: Function, readInput: Function}} ctx */
export default async function evalCommand({ root, cfg, sub, opt, actor, need, list, readInput }) {
  if (sub === 'journeys') {
    notForAgents(actor, 'orgtomo eval journeys');
    const file = need(text(opt.routes), '--routes <module that exports the routes>');
    const runs = opt.runs === undefined ? RUNS : Number(opt.runs);
    const result = await runBenchmark({ file, root, runs, seed: opt.seed === undefined ? 1 : Number(opt.seed), only: list(opt.route).length ? list(opt.route).map(String) : null });
    result.hosts = hostLevels(root, cfg);
    const out = assertInside(root, text(opt.out) || path.join(layout(root).state, 'evals', `journeys-${nowIso().replace(/[:.]/g, '-')}.json`), 'result file');
    writeResult(out, result);
    // A benchmark that is not a pass ends with an error code, so that a script cannot read it as green.
    if (result.verdict !== 'pass') process.exitCode = 1;
    return {
      verdict: result.verdict, reasons: result.reasons, summary: result.summary,
      routes: result.routes.map((r) => ({ id: r.id, situations: r.situations, ...r.summary })),
      hosts: result.hosts.hosts.map((h) => ({ host: h.host, level: h.level, verified: h.verified })),
      result_file: path.relative(root, out).split(path.sep).join('/'), note: 'The file holds every run, the ones that failed too.',
    };
  }
  if (sub === 'hosts') return hostLevels(root, cfg);
  if (sub === 'grounding') {
    if (opt.runs === true) return groundingRuns(root);
    const file = assertInside(root, need(text(opt.cases), '--cases <file with the labelled cases>'), 'cases file');
    if (!exists(file)) fail(`The cases file ${opt.cases} is not there.`, 'NOT_FOUND');
    const { set, lock } = loadSet(file);
    const r = runGrounding(root, cfg, { set, lock, org: need(text(opt.org), '--org <org>') });
    return opt.rows === true ? r : { ...r, rows: undefined, rows_note: 'Add --rows to see every case with every method.' };
  }
  if (sub === 'release') { const r = releaseBlockers(root); if (!r.ok) process.exitCode = 1; return r; }
  if (sub === 'rank') {
    const items = readInput();
    let provider = null;
    if (text(opt.provider)) {
      notForAgents(actor, 'orgtomo eval rank --provider');
      const abs = assertInside(root, text(opt.provider), 'provider module');
      if (!exists(abs)) fail(`The provider module ${opt.provider} is not there.`, 'NOT_FOUND');
      const mod = await import(pathToFileURL(abs).href);
      provider = mod.provider || mod.default || null;
    }
    return rankWithHelp(root, cfg, { items: Array.isArray(items) ? items : items?.items, question: text(opt.question) || '', provider, ticket: text(opt.ticket) || null, fallback: text(opt.fallback) || 'deterministic' });
  }
  return fail('Use: orgtomo eval grounding --cases <file> --org <org> [--rows] | grounding --runs | journeys --routes <module> [--runs n] [--seed n] [--route <id> ...] [--out <file>] | hosts | release | rank --file <candidates.json> [--provider <module>] [--ticket <KEY>] [--fallback pause]');
}
evalCommand.summary = 'Measure instead of assume: play journey routes several times and judge them (journeys), show how far each host was really tried (hosts), list what blocks a release (release), order candidates with or without a provider (rank).';
