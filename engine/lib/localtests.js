// Tests that run on this machine, not in an org: the Jest tests of Lightning
// web components. The engine starts the run itself and stores what the test
// runner reported, so "the Jest tests pass" is a receipt and not a sentence.
//
// A Jest run exercises a component alone, with the server calls replaced by
// stand-ins. It can show that the component renders and reacts; it cannot
// show what a save does in Lightning. That is why a component change also
// needs a journey on the real page (see qamatrix.js).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { addEvidence } from './evidence.js';
import { buildOrg } from './config.js';
import { childEnv } from './sfcli.js';
import { readJson, fail } from './util.js';

/** The standard script of a Salesforce DX project; what follows the second "--" goes to Jest itself. */
export const JEST_DEFAULT = ['npm', 'run', 'test:unit', '--', '--', '--json', '--outputFile', '{out}'];

/** The command that runs the component tests: pipeline.yaml local_tests.jest, a list of words with {out} for the result file. */
export function jestCommand(cfg) {
  const c = cfg.pipeline?.local_tests?.jest;
  return Array.isArray(c) && c.length ? c.map(String) : JEST_DEFAULT;
}

/**
 * Run the component tests of the build org's source folder and store the result as a receipt.
 * @param {string} root
 * @param {object} cfg
 * @param {{key?: string, actor?: string, files?: string[]}} o files: test files or name patterns, passed to Jest
 * @returns {{ok: boolean, org: string, summary: {ran: number, passed: number, failed: number}, methods: {name: string, outcome: string, file: string}[], evidence?: string, problem?: string}}
 */
export function runJest(root, cfg, { key, actor, files = [] } = {}) {
  const org = buildOrg(cfg).name;
  const cwd = path.join(root, cfg.pipeline.source_dir || 'source', org);
  if (!fs.existsSync(cwd)) fail(`There is no source folder for ${org} (${path.relative(root, cwd)}).`, 'NOT_FOUND');
  const cmd = jestCommand(cfg);
  if (!cmd.some((w) => w.includes('{out}'))) fail('local_tests.jest in pipeline.yaml must name the result file as {out} (for Jest: --json --outputFile {out}).', 'BAD_CONFIG');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-jest-'));
  const out = path.join(tmp, 'result.json');
  const words = [...cmd.map((w) => w.replaceAll('{out}', out)), ...files.map(String)];
  let res = null;
  let run;
  try {
    // no shell, and the same small environment the Salesforce CLI gets: a test run needs no token of this machine
    run = spawnSync(words[0], words.slice(1), { cwd, shell: false, encoding: 'utf8', env: { ...childEnv(process.env), CI: 'true' }, timeout: Number(cfg.pipeline?.local_tests?.timeout_seconds || 600) * 1000, maxBuffer: 64 * 1024 * 1024 });
    res = readJson(out, null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  // the runner reports absolute paths, and the temp folder of a machine can be reached under two names
  const real = fs.realpathSync(cwd);
  const rel = (n) => { const abs = String(n || ''); return abs.startsWith(real + path.sep) ? path.relative(real, abs) : abs.startsWith(cwd + path.sep) ? path.relative(cwd, abs) : path.basename(abs); };
  const methods = (res?.testResults || []).flatMap((f) => (f.assertionResults || []).map((a) => ({ name: a.fullName || a.title, outcome: a.status === 'passed' ? 'pass' : a.status === 'failed' ? 'fail' : 'skipped', file: rel(f.name) })));
  const failed = methods.filter((m) => m.outcome === 'fail').length;
  const skipped = methods.filter((m) => m.outcome === 'skipped').length;
  const passed = methods.filter((m) => m.outcome === 'pass').length;
  // A run counts only when the runner wrote its result, at least one test ran, none failed and no suite failed to start.
  const ok = Boolean(res) && passed > 0 && failed === 0 && Number(res.numFailedTestSuites || 0) === 0 && Number(res.numRuntimeErrorTestSuites || 0) === 0;
  const problem = res ? (ok ? undefined : passed === 0 && !failed ? 'no test ran' : `${failed} test(s) failed`) : run.error?.code === 'ETIMEDOUT' ? 'the test run did not finish in time' : `the test runner wrote no result (${run.error?.code || `exit ${run.status}`})`;
  const result = { ok, org, local: true, summary: { ran: methods.length, passed, failed, skipped }, methods, ...(problem ? { problem } : {}) };
  if (key) result.evidence = addEvidence(root, key, { kind: 'jest', org, actor, ok, command: `jest ${files.join(' ')}`.trim(), summary: `${passed}/${methods.length} component test(s) passed on this machine (source of ${org})${skipped ? `, ${skipped} skipped` : ''}`, payload: result }).id;
  return result;
}
