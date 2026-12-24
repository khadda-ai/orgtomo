#!/usr/bin/env node
// Test runner: finds every tests/**/*.test.mjs and runs it with Node's own
// test runner, offline (tests/fixtures/no-network.mjs is loaded into every test
// process and every process a test starts).
//
//   npm test                      everything
//   npm test -- v040 graph        only files whose name contains one of the words
//   node scripts/test.mjs --list  print the files that would run, one per line
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { REPO, discoverTests } from './tests-list.mjs';

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith('--'));
const words = args.filter((a) => !a.startsWith('--'));
const all = discoverTests();
const files = words.length ? all.filter((f) => words.some((w) => f.includes(w))) : all;
if (flags.includes('--list')) { process.stdout.write(`${files.join('\n')}\n`); process.exit(0); }
if (!files.length) { process.stderr.write(`No test file matches: ${words.join(' ')}\n`); process.exit(1); }

// A file URL has no spaces, so the option survives a checkout path that has them.
const preload = `--import=${pathToFileURL(path.join(REPO, 'tests', 'fixtures', 'no-network.mjs')).href}`;
const env = { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' '), ORGTOMO_OFFLINE: '1', npm_config_update_notifier: 'false', npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false' };
// Real credentials and settings of the developer never reach a test.
for (const k of Object.keys(env)) if (/^(SF_|SFDX_|ANTHROPIC_|OPENAI_|GITHUB_TOKEN|GH_TOKEN|CLAUDE_CODE_|ORGTOMO_(WORKSPACE|SF_BIN|ACTOR|VIA|GUARDS|NOW|FAULT|HOME)$)/.test(k)) delete env[k];
delete env.CLAUDECODE;
const pass = flags.filter((f) => f.startsWith('--test-'));
const r = spawnSync(process.execPath, ['--test', ...pass, ...files], { cwd: REPO, stdio: 'inherit', env });
process.stdout.write(`# test files run: ${files.length} of ${all.length} found\n`);
process.exit(r.status ?? 1);
