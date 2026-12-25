// The "Ask" box of the panel: one read-only question about the selected
// project, answered with facts, their sources and what is not known.
//
// This file is the mount point: it hands the question to the question service
// (engine/lib/answers.js, the same one `orgtomo ask` uses) and passes its
// answer on. A question only reads. The shape of the answer:
//
//   { status: 'ANSWERED' | 'PARTIAL' | 'UNKNOWN' | 'CONFLICT' | 'NEEDS_SCOPE' | 'REFUSED',
//     question, scope: { project, org },
//     facts: [{ text, kind, sources: [{ type, ref, at, by }], confidence }],   (a fact may also carry id and state; the panel shows both)
//     gaps: [string], candidates: [{ ref, why }], next: { cursor } | null, cost: {...} }
//
// The panel shows the status, every fact with its sources, the gaps and a
// "more" control when next is set. It never shows an answer without its status.

import { projectIdOf } from './projects.js';
import { ask } from '../answers.js';
import { loadConfig } from '../config.js';
import { OrgtomoError } from '../util.js';

/** The states an answer can have. */
export const ASK_STATUSES = ['ANSWERED', 'PARTIAL', 'UNKNOWN', 'CONFLICT', 'NEEDS_SCOPE', 'REFUSED'];

/**
 * Answer GET /api/ask for one project.
 * @param {string} root workspace folder of the project the question is about
 * @param {URL} url the request address; `q` is the question, `org` an org of the project, `cursor` the "more" pointer
 * @returns {[number, object]} HTTP status and body
 */
export function askHandler(root, url) {
  const question = String(url.searchParams.get('q') || '').slice(0, 2000);
  const org = url.searchParams.get('org') || null;
  const cursor = url.searchParams.get('cursor') || null;
  const scope = { project: projectIdOf(root), org };
  if (!question.trim() && !cursor) return [400, { error: 'Type a question first. Nothing was asked and nothing was read.', code: 'NO_QUESTION', question, scope }];
  try {
    // the person at the panel asks: answers and their "more" pointers are kept apart from those of an agent
    const answer = ask(root, loadConfig(root), { question, ...(org ? { org } : {}), ...(cursor ? { cursor } : {}), user: 'ui' });
    return [200, { ...answer, scope: { project: scope.project, org: answer.scope?.org || org } }];
  } catch (e) {
    // a question the service refuses for a stated reason (an org this project does not have, a pointer that is too old) is an answer for the person, not a crash
    if (e instanceof OrgtomoError) return [422, { error: e.message, code: e.code || 'ASK_FAILED', question, scope }];
    throw e;
  }
}
