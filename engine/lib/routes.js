// Routes: the path a ticket takes through the stages, decided by what it is.
//
//   question   read, check, explain, finish. Nothing is planned, built or deployed.
//   bug        the failure must be reproduced with an executable assertion before anything is planned
//   feature    the behaviour of today is recorded as a baseline; no failure is made up
//   config     like a feature; a narrow low-risk change may take the lite path
//
// The route is set when the ticket is imported and is part of the ticket's
// durable state. Only a human changes it afterwards (orgtomo human reroute).
//
// A stage in stages.yaml may name the routes it belongs to (routes: [question]).
// A stage without that key belongs to every route except "question". A stage
// machine that has no stage for questions at all (an older or a custom file)
// sends a question through "understand" only.
import { loadSpec } from './config.js';
import { fail } from './util.js';

export const ROUTES = ['question', 'bug', 'feature', 'config'];
const ALWAYS = ['open', 'done'];

/** The route of a ticket. Tickets from before routes existed take the route of their type. */
export const routeOf = (t) => (ROUTES.includes(t.route) ? t.route : ROUTES.includes(t.type) ? t.type : 'bug');

/** The stages of a route, in order. */
export function stagesForRoute(root, route) {
  const all = loadSpec(root, 'stages').stages;
  const hasQuestionStage = all.some((s) => (s.routes || []).includes('question'));
  return all.filter((s) => {
    if (ALWAYS.includes(s.id) || s.kind === 'terminal') return true;
    if (Array.isArray(s.routes)) return s.routes.includes(route);
    if (route === 'question') return !hasQuestionStage && s.id === 'understand';
    return true;
  });
}
export const stagesFor = (root, t) => stagesForRoute(root, routeOf(t));

/** The stage that follows `id` on the ticket's route. */
export function nextStageId(root, t, id) {
  const ids = stagesFor(root, t).map((s) => s.id);
  const i = ids.indexOf(id);
  if (i < 0) fail(`Stage "${id}" is not on the ${routeOf(t)} route.`, 'WRONG_STAGE');
  return ids[i + 1] || 'done';
}

/** May work on this ticket change an org (deploy, run Apex, create data)? A question never does. */
export const routeAllowsMutation = (t) => routeOf(t) !== 'question';

/** What the reproduction stage must show on this route: a failure (bug) or the behaviour of today (feature, config). */
export const reproModeFor = (t) => (routeOf(t) === 'bug' ? 'bug' : 'feature');

// Component types that never take the lite path, whatever the risk estimate says:
// who may do what, what runs by itself, and what the org talks to.
export const NEVER_LITE = ['PermissionSet', 'PermissionSetGroup', 'MutingPermissionSet', 'Profile', 'SharingRules', 'Role', 'Queue', 'Group',
  'Flow', 'ApexClass', 'ApexTrigger', 'Workflow', 'ApprovalProcess', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules', 'ValidationRule', 'DuplicateRule',
  'NamedCredential', 'ExternalCredential', 'RemoteSiteSetting', 'ConnectedApp', 'ExternalDataSource', 'CspTrustedSite', 'InstalledPackage'];
