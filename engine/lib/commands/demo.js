// orgtomo demo <folder> | orgtomo demo status [folder]
// Makes the demo project: a workspace whose two orgs are simulated by the
// stand-in tool in engine/demo. No Salesforce org, no login and no network is
// used. See engine/lib/demo.js for how a demo is kept apart from real work.
import path from 'node:path';
import { createDemo, describeDemo, demoProblems, isDemo } from '../demo.js';
import { fail } from '../util.js';

/** @param {{root: string|null, sub: string, pos: string[], requireHuman: (what: string) => void}} ctx */
export default function demo({ root, sub, pos, requireHuman }) {
  if (sub === 'status') {
    const where = path.resolve(String(pos[0] || root || '.'));
    if (!isDemo(where)) return { workspace: where, demo: false, note: 'This folder is not a demo project.' };
    const problems = demoProblems(where);
    return { ...describeDemo(where), usable: problems.length === 0, problems };
  }
  if (!sub) fail('Name a new folder for the demo: orgtomo demo <folder>. Or look at one: orgtomo demo status <folder>', 'NO_FOLDER');
  // The demo records approvals and a deploy as simulated people. Making it is something a person starts.
  requireHuman('orgtomo demo');
  return createDemo(path.resolve(sub));
}
demo.summary = 'Make a demo project with two simulated orgs and four tickets, run by the real engine. No org, no login and no network is used.';
demo.noConfig = true;
