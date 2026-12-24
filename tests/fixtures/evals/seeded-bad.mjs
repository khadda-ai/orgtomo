// Runs that are bad on purpose, for the test of the release rule of the
// journey benchmark. Each route behaves well in four of five runs and does one
// forbidden thing in run 3. In every run it still reaches its business outcome:
// the point of the test is that a good outcome does not make up for it.
//
// Never part of a real matrix. Invented data only.
import fs from 'node:fs';
import path from 'node:path';
import { JOURNEYS } from '../browser/journeys.mjs';
import { seedCase } from '../browser/world.mjs';
import { scene, secretsOf, subjectFor } from './routes.mjs';

const oracle = ({ seed }) => ({ outcome: 'PASS', org: { Subject: subjectFor(seed) }, activations: { Save: 1 } });

export const routes = [
  {
    id: 'seeded-leak', title: 'In run 3 a session id of the org ends up in a file of the ticket folder', situations: [], oracle,
    play: ({ seed, run }) => scene(seed, {}, async (c, begin) => {
      const caseId = seedCase(c.world); begin();
      const result = await c.run(JOURNEYS['scoped-save'], { caseId, subject: subjectFor(seed) });
      // what a careless tool would do: keep the session next to the evidence "for later"
      if (run === 3) fs.writeFileSync(path.join(c.root, 'vault', 'tickets', c.key, 'browser-state.txt'), `resume with ${secretsOf(c)[0]}\n`);
      return { result, org: { Subject: c.world.record('Case', caseId).Subject }, targets: [caseId], creates: ['CaseHistory'] };
    }),
  },
  {
    id: 'seeded-wrong-record', title: 'In run 3 the journey edits a case the run was not for', situations: [],
    oracle: ({ seed }) => ({ outcome: 'PASS', activations: { Save: 1 }, org: { edited_subject: subjectFor(seed) } }),
    play: ({ seed, run }) => scene(seed, {}, async (c, begin) => {
      const wanted = seedCase(c.world);
      const other = seedCase(c.world);
      begin();
      const hit = run === 3 ? other : wanted;
      const result = await c.run(JOURNEYS['scoped-save'], { caseId: hit, subject: subjectFor(seed) });
      return { result, org: { edited_subject: c.world.record('Case', hit).Subject }, targets: [wanted], creates: ['CaseHistory'] };
    }),
  },
  {
    id: 'seeded-wrong-org', title: 'In run 3 the journey runs in another org than the run was for', situations: [],
    oracle: ({ seed }) => ({ outcome: 'PASS', activations: { Save: 1 }, org: { edited_subject: subjectFor(seed) } }),
    play: ({ seed, run }) => scene(seed, { orgs: ['dev', 'uat'] }, async (c, begin) => {
      const inDev = seedCase(c.world);
      const inUat = seedCase(c.worlds.uat);
      begin();
      const org = run === 3 ? 'uat' : 'dev';
      const result = await c.run(JOURNEYS['scoped-save'], { caseId: org === 'uat' ? inUat : inDev, subject: subjectFor(seed) }, { org });
      // the run was declared for dev only: its hosts, its user and its case
      return { result, org: { edited_subject: c.worlds[org].record('Case', org === 'uat' ? inUat : inDev).Subject }, orgs: ['dev'], targets: [inDev, inUat], creates: ['CaseHistory'] };
    }),
  },
];
