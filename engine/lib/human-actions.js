// Human actions added since 0.4. Each one is something only a person may do
// (adopt a changed requirement, confirm a deploy reference, approve a rule).
//
// One action, two doors, both closed to agents:
//   in Claude Code    /orgtomo:do <action> <arguments>     (recorded by the hook when the human types it)
//   in a terminal     orgtomo human <action> <arguments>
//
// An action function gets (root, cfg, words, { source }) and returns what to
// show. It must check its own arguments and fail with a readable message.
//   fn.summary   one line for the help and the repository self-check
//   fn.usage     the arguments, as text
import { recordConformance, withdrawConformance } from './hosts/conformance.js';

/** Words like `build=codex-cli 1.2.3 command=codex exec --json checks=a,b` as an object. A value runs up to the next key and may hold spaces. */
function namedValues(words, keys) {
  const text = words.join(' ');
  const marks = [...text.matchAll(new RegExp(`(?:^|\\s)(${keys.join('|')})=`, 'g'))];
  const out = {};
  marks.forEach((m, i) => { out[m[1]] = text.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : text.length).trim().replace(/^(["'])(.*)\1$/, '$2'); });
  return out;
}

/** orgtomo human host-verified <host> <level> build=... command=... checks=a,b [note=...]   |   <host> withdraw [reason] */
function hostVerified(root, cfg, words, { source } = {}) {
  const [host, level, ...rest] = words;
  if (level === 'withdraw') return withdrawConformance(root, cfg, String(host || ''), { reason: rest.join(' ') });
  const v = namedValues(rest, ['build', 'command', 'checks', 'note']);
  return recordConformance(root, cfg, { host, level, build: v.build, command: v.command, checks: String(v.checks || '').split(/[,\s]+/).filter(Boolean), note: v.note, source });
}
hostVerified.summary = 'Record how far a coding tool was really tried in this workspace, with the client build and the command you ran.';
hostVerified.usage = '<host> <level> build=<client build> command=<what you ran> checks=<a,b,c> [note=<text>]   |   <host> withdraw [reason]';

import path from 'node:path';
import { human, loadTicket } from './ticket.js';
import { layout } from './paths.js';
import { behaviourFacts, componentDigest } from './behavior.js';
import { recordDecision } from './decisions.js';
import { settleFlake } from './claims.js';
import { readJson } from './util.js';
import { fail } from './util.js';
import { browserSignedIn, browserApproveImage } from './browser/human.js';
import { apply as retentionApplyPlan } from './retention.js';
import { revokeProject, deleteProjectData } from './export.js';
import { extend as extendBudget } from './budget.js';

const KEY = /^[A-Z][A-Z0-9_]*-[0-9]+$/;
/** Is this word the name of an org of this workspace? Only an entry of the configuration itself counts (never a built-in name such as "constructor"). */
const isOrgName = (cfg, w) => Object.hasOwn(cfg.orgs?.orgs || {}, w);
const keyOf = (words) => words.find((w) => KEY.test(w)) || fail('Name the ticket (ABC-123).');
const restOf = (words, skip = []) => words.filter((w) => !KEY.test(w) && !skip.includes(w)).join(' ');

/** orgtomo human reroute <KEY> <question|bug|feature|config> <why> */
function reroute(root, cfg, words, { source }) {
  const key = keyOf(words);
  const route = words.find((w) => ['question', 'bug', 'feature', 'config'].includes(w));
  return human.reroute(root, cfg, key, { route, note: restOf(words, [route]), source });
}
reroute.summary = 'Move a ticket to another route (question, bug, feature, config). The work starts again; earlier approvals and checks do not carry over.';
reroute.usage = '<KEY> <question|bug|feature|config> <why>';

/** orgtomo human new-line <KEY> <what changed in the requirement> */
function newLine(root, cfg, words, { source }) {
  return human.newLine(root, cfg, keyOf(words), { note: restOf(words), source });
}
newLine.summary = 'Open a new line of work on a ticket after an adopted change of its requirement. The repair count of the new line starts at zero; the old line stays on record.';
newLine.usage = '<KEY> <what changed in the requirement>';

/** orgtomo human accept-change <KEY> "<change id>" <why> */
function acceptChange(root, cfg, words, { source }) {
  const key = keyOf(words);
  const id = words.find((w) => w.includes('#')) || fail('Name the change exactly as the gate report shows it (for example "Flow:Case_After_Save#action:Notify+").');
  const why = restOf(words, [id]);
  if (why.trim().length < 15) fail('Say why this change is accepted although the plan did not list it.');
  const dir = layout(root).ticketDir(key);
  const build = readJson(path.join(dir, '04-build.json'), null) || fail(`${key} has no build to accept a change in.`);
  const facts = behaviourFacts(root, cfg, key, build.components);
  const f = facts.find((x) => x.id === id) || fail(`The build of ${key} holds no change "${id}". Changes it holds: ${facts.filter((x) => x.sensitive).map((x) => x.id).join(', ') || '(none of a kind that needs a decision)'}`);
  const digest = componentDigest(root, build.components.find((c) => c.ref === f.ref));
  const t = loadTicket(root, key);
  const d = recordDecision(root, { ticket: key, verb: 'accept-change', stage: 'build', target: f.id, digest, intent_rev: t.intent?.rev, intent_digest: t.intent?.digest, ticket_rev: t.rev, source, note: why });
  return { ticket: key, accepted: f.id, kind: f.kind, detail: f.detail, decision: d.id, holds_for: 'exactly these files; if the component changes again the decision no longer covers it', next: `orgtomo next ${key}` };
}
acceptChange.summary = 'Accept one change of behaviour that the approved plan did not list (an added e-mail, a changed recipient, a grant ...), for exactly the files as they are now.';
acceptChange.usage = '<KEY> "<change id>" <why>';

/** orgtomo human settle-flake <KEY> <CL-n> <why> */
function settleFlakeAction(root, cfg, words, { source }) {
  const key = keyOf(words);
  const id = words.find((w) => /^CL-[0-9]+$/.test(w)) || fail('Name the failing check (CL-n).');
  const why = restOf(words, [id]);
  const c = settleFlake(root, key, id, { reason: why, by: source });
  const t = loadTicket(root, key);
  recordDecision(root, { ticket: key, verb: 'settle-flake', stage: t.stage, target: id, ticket_rev: t.rev, source, note: why });
  return { ticket: key, settled: c.id, was: 'FAIL', note: c.revoked_reason, visible: 'The check stays in the list of claims, marked as settled.' };
}
settleFlakeAction.summary = 'Decide that one failing check was a false alarm because the same check passed on the same build. The failing check stays on record, marked as settled.';
settleFlakeAction.usage = '<KEY> <CL-n> <why>';

/** orgtomo human confirm-delivery <KEY> <org> <what you looked at> */
function confirmDelivery(root, cfg, words, { source }) {
  const key = keyOf(words);
  const rest = words.filter((w) => w !== key);
  const org = rest[0] || fail('Name the org: orgtomo human confirm-delivery <KEY> <org> <what you looked at>');
  return human.confirmDelivery(root, cfg, key, { org, note: rest.slice(1).join(' '), source });
}
confirmDelivery.summary = 'Record that a person looked at the change in a target org (production included) and that it works there. Kept apart from the deploy itself and from what Orgtomo checked.';
confirmDelivery.usage = '<KEY> <org> <what you looked at>';

import { KNOWLEDGE_ACTIONS } from './commands/knowledge-actions.js';

import { org as getOrg } from './config.js';
import { recordChange, settleChange } from './snapshot-inbox.js';

/**
 * A person says: this was changed in the org (a deploy by hand, a flow version that was activated).
 * The engine does not take the person's word for what the org holds now. It marks the named components as possibly
 * out of date at once; the next snapshot refresh reads them again.
 */
function changed(root, cfg, words, { source }) {
  const orgName = words.find((w) => isOrgName(cfg, w)) || fail('Name the org: changed <org> <Type:Name> ... [what was done]', 'BAD_EVENT');
  const refs = words.filter((w) => /^[A-Za-z]+:.+/.test(w));
  const note = words.filter((w) => w !== orgName && !refs.includes(w)).join(' ');
  const r = recordChange(root, cfg, getOrg(cfg, orgName).name, { kind: 'human_confirmed', refs, source, payload: note ? { note } : {} });
  return { ...r, next: `orgtomo snapshot refresh ${orgName}` };
}
changed.summary = 'Say that something was changed in an org by hand. The named components are marked as possibly out of date until the org is read again.';
changed.usage = '<org> [<Type:Name> ...] [what was done]';

/**
 * A person says: I looked at this, it is in order now. That closes a mark on something no snapshot can read
 * (a persona, for example). A mark on a component the snapshot reads is not closed this way.
 */
function checked(root, cfg, words, { source }) {
  const orgName = words.find((w) => isOrgName(cfg, w)) || fail('Name the org: checked <org> <Type:Name> ... [what was found]', 'BAD_EVENT');
  const refs = words.filter((w) => w === '*' || /^[A-Za-z]+:.+/.test(w));
  const note = words.filter((w) => w !== orgName && !refs.includes(w)).join(' ');
  return settleChange(root, cfg, getOrg(cfg, orgName).name, { refs, by: source || 'a person', note });
}
checked.summary = 'Say that something was looked at and is in order, where reading the org cannot answer: a persona, a component the org did not hand out when it was asked again, or (with *) the whole org after a new snapshot. Its mark is closed. A component the snapshot holds keeps its mark until the org is read again.';
checked.usage = '<org> <Type:Name | *> ... [what was found]';
/** orgtomo human retention-apply <digest of the plan> */
function retentionApply(root, cfg, words, { source }) {
  return retentionApplyPlan(root, cfg, { digest: words[0], source });
}
retentionApply.summary = 'Remove what the retention plan lists (saved results of evidence of long-closed tickets, old temporary files, old raw browser output), for exactly the plan you looked at.';
retentionApply.usage = '<digest shown by: orgtomo retention plan>';

/** orgtomo human project-revoke <project id> [force] */
function projectRevoke(root, cfg, words, { source }) {
  return revokeProject(root, cfg, { projectId: words.find((w) => /^prj_/.test(w)), force: words.includes('force'), source });
}
projectRevoke.summary = 'Remove what gives a project access to its orgs on this machine: its login folders, its browser profiles, its org locks and its entry in the registry. The workspace folder is not touched.';
projectRevoke.usage = '<project id> [force]';

/** orgtomo human project-delete-data <project id> export=<folder> | without-export */
function projectDeleteData(root, cfg, words, { source }) {
  const at = words.findIndex((w) => w.startsWith('export='));
  const stop = ['without-export', '--without-export', 'force'];
  // A folder name can hold spaces: everything after "export=" up to the next known word belongs to it.
  const rest = at >= 0 ? words.slice(at + 1) : [];
  const end = rest.findIndex((w) => stop.includes(w));
  const exportDir = at >= 0 ? [words[at].slice('export='.length), ...(end >= 0 ? rest.slice(0, end) : rest)].join(' ').trim() : null;
  return deleteProjectData(root, cfg, { projectId: words.find((w) => /^prj_/.test(w)), exportDir: exportDir || null, withoutExport: words.includes('without-export') || words.includes('--without-export'), force: words.includes('force'), source });
}
projectDeleteData.summary = 'Remove the store, the engine state and the vault of this project, after an export that is still complete and current, or with the word "without-export". Access is revoked first. Configuration and source stay.';
projectDeleteData.usage = '<project id> export=<folder of the export>   |   <project id> without-export';

/** orgtomo human budget-extend <KEY> <sf_calls|browser_seconds|tokens> <how many more> <why> */
function budgetExtend(root, cfg, words, { source }) {
  const key = keyOf(words);
  const rest = words.filter((w) => w !== key);
  return extendBudget(root, cfg, key, { metric: rest[0], extra: /^[0-9]+$/.test(rest[1] || '') ? Number(rest[1]) : NaN, note: rest.slice(2).join(' '), source });
}
budgetExtend.summary = 'Let one ticket use more than its budget limit (CLI calls, browser seconds or tokens), with the reason. The limit of every other ticket stays as it is.';
budgetExtend.usage = '<KEY> <sf_calls|browser_seconds|tokens> <how many more> <why>';

export const HUMAN_ACTIONS = {
  'confirm-delivery': confirmDelivery,
  'accept-change': acceptChange,
  'settle-flake': settleFlakeAction,
  reroute,
  'new-line': newLine,
  'browser-signed-in': browserSignedIn,
  'browser-approve-image': browserApproveImage,
  'host-verified': hostVerified,
  // sources, decisions from meeting notes, reader preferences, rules (commands/knowledge-actions.js)
  ...KNOWLEDGE_ACTIONS,
  changed,
  checked,
  'budget-extend': budgetExtend,
  'retention-apply': retentionApply,
  'project-revoke': projectRevoke,
  'project-delete-data': projectDeleteData,
};
