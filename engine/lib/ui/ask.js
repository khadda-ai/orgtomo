// The "Ask" box of the panel: one read-only question about the selected
// project, answered with facts, their sources and what is not known.
//
// This file is the mount point. The question service is not part of this
// build, so the route answers "not available" with a code the panel shows as
// such. Whoever plugs the service in replaces the body of askHandler and keeps
// the shape of the answer:
//
//   { status: 'ANSWERED' | 'PARTIAL' | 'UNKNOWN' | 'CONFLICT' | 'NEEDS_SCOPE' | 'REFUSED',
//     question, scope: { project, org },
//     facts: [{ text, kind, sources: [{ type, ref, at, by }], confidence }],   (a fact may also carry id and state; the panel shows both)
//     gaps: [string], candidates: [{ ref, why }], next: { cursor } | null, cost: {...} }
//
// The panel shows the status, every fact with its sources, the gaps and a
// "more" control when next is set. It never shows an answer without its status.

import { projectIdOf } from './projects.js';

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
  return [501, { error: 'The question service is not part of this build of Orgtomo. Nothing was asked and nothing was read.', code: 'ASK_NOT_AVAILABLE', question, scope: { project: projectIdOf(root), org: url.searchParams.get('org') || null } }];
}
