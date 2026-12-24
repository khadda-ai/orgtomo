#!/usr/bin/env node
// The recorded baseline of the test suite, and a run that is compared with it.
//
//   node scripts/baseline.mjs            run the suite; label each failing test PRE_EXISTING or NEW
//   node scripts/baseline.mjs --record   run the suite and write tests/baseline.json
//
// The exit code is always the exit code of the suite. A failure that was
// already there before a change is labelled, never hidden.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO } from './tests-list.mjs';
import { classifyFailures } from './xref.mjs';

const file = path.join(REPO, 'tests', 'baseline.json');
const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'test.mjs'), '--test-reporter=tap'], { cwd: REPO, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const out = `${r.stdout || ''}`;
const num = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(out)?.[1] ?? NaN);
const failing = [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]).filter((n) => !/^tests\/.+\.test\.mjs$/.test(n));
const run = { command: 'npm test', exit: r.status, node: process.versions.node, tests: num('tests'), pass: num('pass'), fail: num('fail'), failing: failing.map((name) => ({ name })) };

if (process.argv.includes('--record')) {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(file, JSON.stringify({ recorded_at_commit: head, scope: 'every tests/**/*.test.mjs file, offline, stand-in Salesforce CLI', ...run }, null, 2) + '\n');
  process.stdout.write(`recorded: ${run.pass} of ${run.tests} pass, exit ${run.exit}\n`);
} else {
  const baseline = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  for (const f of classifyFailures(failing, baseline)) process.stdout.write(`${f.label}  ${f.name}\n`);
  process.stdout.write(`this run: ${run.pass} of ${run.tests} pass, exit ${run.exit}. baseline (${baseline?.recorded_at_commit?.slice(0, 7) || 'none'}): ${baseline ? `${baseline.pass} of ${baseline.tests} pass, exit ${baseline.exit}` : 'not recorded'}\n`);
}
process.exit(r.status ?? 1);
