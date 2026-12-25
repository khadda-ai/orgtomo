// Which files are tests. One rule, used by the test runner and by the
// repository self-check, so that a test file can never exist without being run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEST_DIR = 'tests';
export const TEST_FILE = /\.test\.mjs$/;

/** Every file under tests/ (not in fixtures) whose name ends in .test.mjs, sorted. */
export function discoverTests(root = REPO) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (e.name !== 'fixtures' && e.name !== 'node_modules') walk(path.join(dir, e.name), `${rel}/${e.name}`); } else if (TEST_FILE.test(e.name)) out.push(`${rel}/${e.name}`);
    }
  };
  walk(path.join(root, TEST_DIR), TEST_DIR);
  return out.sort();
}

/** Files that look like tests and would NOT be run: a wrong extension, or a test that sits outside tests/. */
export function strayTests(root = REPO) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git'].includes(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (/\.(test|spec)\.[cm]?[jt]s$/.test(e.name) && !(r.startsWith(`${TEST_DIR}/`) && TEST_FILE.test(e.name) && !r.includes('/fixtures/'))) out.push(r);
    }
  };
  walk(root, '');
  return out.sort();
}
