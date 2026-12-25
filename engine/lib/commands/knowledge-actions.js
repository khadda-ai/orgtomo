// Human actions of the knowledge parts: binding and revoking sources, taking
// in a file, adopting a decision from a meeting note, reader preferences, and
// decisions about rules. Each function gets (root, cfg, words, { source }) and
// is registered in ../human-actions.js. None of them can be reached by an agent.
import fs from 'node:fs';
import path from 'node:path';
import * as C from '../connectors/index.js';
import * as I from '../intent.js';
import { setPerson } from '../people.js';
import * as L from '../learning.js';
import { sync } from '../sync.js';
import { loadConfig } from '../config.js';
import { assertInside } from '../scope.js';
import { sha256, fail } from '../util.js';
import { parseWords } from './words.js';

const need = (v, what) => (v === undefined || v === '' ? fail(`Missing ${what}.`, 'MISSING') : v);
const who = (source) => ({ by: 'human', source });

// ------------------------------------------------------------------ sources

export function sourceBind(root, cfg, words, { source } = {}) {
  const { pos, kv } = parseWords(words, { source });
  const kind = need(pos[0], `the kind of source (${Object.keys(C.describeAdapters()).join(', ')})`);
  return C.bindSource(root, cfg, kind, kv, who(source));
}
sourceBind.summary = 'Bind one outside source to this project by ids (never by a name).';
sourceBind.usage = '<kind> <what the kind needs> [label="words for people"]   (see: orgtomo connectors kinds)';

export function sourceRevoke(root, cfg, words, { source } = {}) {
  const { pos, rest } = parseWords(words, { source, keys: [] });
  return C.revokeSource(root, cfg, need(pos[0], 'the source id (src_...)'), { reason: rest(1), ...who(source) });
}
sourceRevoke.summary = 'Stop a source: nothing more is taken from it, and what came from it is removed.';
sourceRevoke.usage = '<source id> <reason>';

export function sourceRetention(root, cfg, words, { source } = {}) {
  const { pos, kv } = parseWords(words, { source, keys: ['days'] });
  const id = need(pos[0], 'the source id (src_...)');
  if (pos[1] === 'ephemeral') return C.setRetention(root, cfg, id, { mode: 'ephemeral' }, who(source));
  return C.setRetention(root, cfg, id, kv.days === undefined ? { mode: pos[1] } : { mode: 'days', days: Number(kv.days) }, who(source));
}
sourceRetention.summary = 'Approve how long the text of a source may be kept: a number of days, or back to short-lived.';
sourceRetention.usage = '<source id> days=<n> | ephemeral';

export function sourceRemoveItem(root, cfg, words, { source } = {}) {
  const { pos, rest } = parseWords(words, { source, keys: [] });
  return C.removeItem(root, cfg, need(pos[0], 'the source id (src_...)'), need(pos[1], 'the item id'), { reason: rest(2), ...who(source) });
}
sourceRemoveItem.summary = 'Remove one imported item, its text and everything that was made from it.';
sourceRemoveItem.usage = '<source id> <item id> <reason>';

export function importFile(root, cfg, words, { source } = {}) {
  const { pos } = parseWords(words, { source, keys: [] });
  const id = need(pos[0], 'the source id (src_...)');
  const file = assertInside(root, need(pos[1], 'the file (a path inside this workspace)'), 'file');
  if (!fs.existsSync(file)) fail(`File not found: ${path.relative(root, file)}`, 'NOT_FOUND');
  const raw = fs.readFileSync(file);
  let batch;
  try { batch = JSON.parse(raw.toString('utf8')); } catch (e) { fail(`${path.relative(root, file)} is not valid JSON: ${e.message}`, 'BAD_JSON'); }
  if (batch?.source !== id) fail(`The file is a hand-over for source "${String(batch?.source).slice(0, 40)}", not for ${id}. Nothing was stored.`, 'WRONG_SOURCE');
  return C.importBatch(root, cfg, batch, { actor: 'human', ownerImported: true, fileDigest: sha256(raw) });
}
importFile.summary = 'Bring a hand-over file into a source yourself (for files and trackers that have no read tool).';
importFile.usage = '<source id> <file inside this workspace>';

// ------------------------------------------------------------------ decisions from notes

export function intentAdopt(root, cfg, words, { source } = {}) {
  const { pos } = parseWords(words, { source, keys: [] });
  const id = need(pos[0], 'the proposal id (IP-...)');
  // One word that no remark starts with by accident: "final wording is still open" is a remark, not a decision.
  const final = pos[1] === I.FINAL_WORD;
  return I.adopt(root, cfg, id, { ...who(source), final, note: pos.slice(final ? 2 : 1).join(' ') });
}
intentAdopt.summary = 'Adopt a proposed change of acceptance criteria or recipients. The affected work is planned again.';
intentAdopt.usage = '<IP-id> [final-decision] [note]   ("final-decision" when a tentative note has become a decision)';

export function intentDismiss(root, cfg, words, { source } = {}) {
  const { pos, rest } = parseWords(words, { source, keys: [] });
  return I.dismiss(root, cfg, need(pos[0], 'the proposal id (IP-...)'), { ...who(source), note: rest(1) });
}
intentDismiss.summary = 'Dismiss a proposed change, with the reason.';
intentDismiss.usage = '<IP-id> <reason>';

// ------------------------------------------------------------------ reader preferences

const PREF_WORDS = { role: 'view_role', language: 'language', detail: 'detail_level', glossary: 'glossary' };

export function personPrefs(root, cfg, words, { source } = {}) {
  const { pos, kv } = parseWords(words, { source });
  const name = need(pos.join(' ').trim(), 'the name of the person');
  const unknown = Object.keys(kv).filter((k) => !Object.hasOwn(PREF_WORDS, k));
  if (unknown.length) fail(`"${unknown[0]}" is not a reader preference. Use: ${Object.keys(PREF_WORDS).join(', ')}.`, 'BAD_PREFERENCE');
  if (!Object.keys(kv).length) fail('Give at least one of: role=<ba|developer|qa|lead|manager> language=<en|hi|hinglish> detail=<short|medium|detailed> glossary="word=>their word;..."', 'MISSING');
  return setPerson(root, cfg, name, Object.fromEntries(Object.entries(kv).map(([k, v]) => [PREF_WORDS[k], v])), { source: 'human' });
}
personPrefs.summary = 'Set how results are shown to one person: the role they read as, language, detail and their own words for things.';
personPrefs.usage = '<Name> [role=ba|developer|qa|lead|manager] [language=en|hi|hinglish] [detail=short|medium|detailed] [glossary="word=>their word;..."]';

// ------------------------------------------------------------------ rules and policy

/** The lessons skill of each agent shows the rules in force, so it is written again after a decision. A problem here is reported by doctor, not by the decision. */
const refresh = (root) => { try { sync(root, loadConfig(root)); } catch { /* reported by doctor */ } };
const FLAGS = ['shadow', 'enforce', 'anyway'];
function decide(root, cfg, words, source, admin) {
  const { pos } = parseWords(words, { source, keys: [] });
  const id = need(pos[0], 'the rule id (RL-...)');
  const flags = new Set();
  let version;
  let i = 1;
  // After the id: the version the person read (v2), then shadow, enforce or anyway in any order. Everything after that is the remark.
  for (; i < pos.length; i += 1) {
    const w = pos[i].toLowerCase();
    if (/^v[0-9]+$/.test(w) && version === undefined) version = Number(w.slice(1));
    else if (FLAGS.includes(w)) flags.add(w);
    else break;
  }
  const out = L.approveRule(root, cfg, id, { ...who(source), admin, version, mode: flags.has('shadow') ? 'shadow' : flags.has('enforce') ? 'enforce' : undefined, anyway: flags.has('anyway'), note: pos.slice(i).join(' ') });
  refresh(root);
  return out;
}

export function ruleApprove(root, cfg, words, { source } = {}) { return decide(root, cfg, words, source, false); }
ruleApprove.summary = 'Approve a rule the engine checks. It is tried on its samples and on the project first.';
ruleApprove.usage = '<RL-id> [v<n>] [shadow|enforce] [anyway] [note]   (v<n>: the version you read; shadow: watch only; anyway: approve although it would have stopped a stage that passed)';

export function ruleReject(root, cfg, words, { source } = {}) {
  const { pos, rest } = parseWords(words, { source, keys: [] });
  return L.rejectRule(root, cfg, need(pos[0], 'the rule id (RL-...)'), { ...who(source), note: rest(1) });
}
ruleReject.summary = 'Reject the proposed version of a rule, with the reason.';
ruleReject.usage = '<RL-id> <reason>';

export function ruleRollback(root, cfg, words, { source } = {}) {
  const { pos, rest } = parseWords(words, { source, keys: [] });
  const out = L.rollbackRule(root, cfg, need(pos[0], 'the rule id (RL-...)'), { ...who(source), note: rest(1) });
  refresh(root);
  return out;
}
ruleRollback.summary = 'Take back the version of a rule that is in force. The version before it applies again; other rules are not touched.';
ruleRollback.usage = '<RL-id> <reason>';

export function ruleFalsePositive(root, cfg, words, { source } = {}) {
  const { pos, rest } = parseWords(words, { source, keys: [] });
  const out = L.markFalsePositive(root, cfg, need(pos[0], 'the number of the hold (orgtomo learn rule hits <RL-id>)'), { ...who(source), note: rest(1) });
  if (out.rolled_back) refresh(root);
  return out;
}
ruleFalsePositive.summary = 'Say that a hold of a rule was wrong. At the limit the version is taken back.';
ruleFalsePositive.usage = '<hold number> <reason>';

export function policyApprove(root, cfg, words, { source } = {}) { return decide(root, cfg, words, source, true); }
policyApprove.summary = 'The separate decision for a policy (a rule meant for more than this project).';
policyApprove.usage = '<RL-id> [v<n>] [shadow|enforce] [anyway] [note]';

export function policyExport(root, cfg, words, { source } = {}) {
  const { pos } = parseWords(words, { source, keys: [] });
  return L.exportPolicy(root, cfg, need(pos[0], 'the rule id (RL-...)'));
}
policyExport.summary = 'Write an approved policy to a file with nothing identifying in it. A person carries the file; nothing is sent.';
policyExport.usage = '<RL-id>';

export function policyAdopt(root, cfg, words, { source } = {}) {
  const { pos, kv } = parseWords(words, { source, keys: ['owner'] });
  return L.adoptPolicy(root, cfg, need(pos[0], 'the policy file (a path inside this workspace)'), { owner: kv.owner, by: 'human' });
}
policyAdopt.summary = 'Take a policy file into this project as a proposal. It is in force only after the policy decision here.';
policyAdopt.usage = '<file inside this workspace> owner=<who owns it here>';

export function preference(root, cfg, words, { source } = {}) {
  const { pos, kv } = parseWords(words, { source, keys: ['owner'] });
  const out = L.statePreference(root, cfg, { agent: need(pos[0], 'the agent'), text: pos.slice(1).join(' '), owner: kv.owner });
  refresh(root);
  return out;
}
preference.summary = 'State a private preference for how an agent works for you. Advice only: never a policy, never about safety.';
preference.usage = '<agent> owner=<your name> <the preference, one sentence>';

export const KNOWLEDGE_ACTIONS = {
  'source-bind': sourceBind,
  'source-revoke': sourceRevoke,
  'source-retention': sourceRetention,
  'source-remove-item': sourceRemoveItem,
  'import-file': importFile,
  'intent-adopt': intentAdopt,
  'intent-dismiss': intentDismiss,
  'person-prefs': personPrefs,
  'rule-approve': ruleApprove,
  'rule-reject': ruleReject,
  'rule-rollback': ruleRollback,
  'rule-false-positive': ruleFalsePositive,
  'policy-approve': policyApprove,
  'policy-export': policyExport,
  'policy-adopt': policyAdopt,
  preference,
};
