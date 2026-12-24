#!/usr/bin/env node
// A stand-in for the Jest runner of a Salesforce DX project. It writes the
// result file Jest writes with --json --outputFile, from the "jest" section of
// the stand-in state file:
//   { tests: [{ file, name, status }], no_result: true }
// status: passed | failed | pending (pending = skipped). No test is really run.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const out = args[args.indexOf('--outputFile') + 1];
const state = process.env.FAKE_SF_STATE && fs.existsSync(process.env.FAKE_SF_STATE) ? JSON.parse(fs.readFileSync(process.env.FAKE_SF_STATE, 'utf8')) : {};
const j = state.jest || {};
if (j.no_result) process.exit(1);
const tests = j.tests || [{ file: 'force-app/main/default/lwc/casePanel/__tests__/casePanel.test.js', name: 'c-case-panel shows the reason of the case', status: 'passed' }];
const files = [...new Set(tests.map((t) => t.file))];
const count = (st) => tests.filter((t) => t.status === st).length;
fs.writeFileSync(out, JSON.stringify({
  numTotalTests: tests.length, numPassedTests: count('passed'), numFailedTests: count('failed'), numPendingTests: count('pending'),
  numTotalTestSuites: files.length, numFailedTestSuites: files.filter((f) => tests.some((t) => t.file === f && t.status === 'failed')).length, numRuntimeErrorTestSuites: 0,
  success: count('failed') === 0,
  testResults: files.map((f) => ({ name: path.join(process.cwd(), f), status: tests.some((t) => t.file === f && t.status === 'failed') ? 'failed' : 'passed', assertionResults: tests.filter((t) => t.file === f).map((t) => ({ fullName: t.name, title: t.name, status: t.status })) })),
}));
process.exit(count('failed') ? 1 : 0);
