// Human actions of the knowledge parts: binding and revoking sources, taking
// in a file, adopting a decision from a meeting note, reader preferences, and
// decisions about rules. Each function gets (root, cfg, words, { source }) and
// is registered in ../human-actions.js. None of them can be reached by an agent.
import fs from 'node:fs';
import path from 'node:path';
import * as C from '../connectors/index.js';
import * as I from '../intent.js';
import { setPerson } from '../people.js';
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
  const { pos, rest } = parseWords(words, { source });
  return C.revokeSource(root, cfg, need(pos[0], 'the source id (src_...)'), { reason: rest(1), ...who(source) });
}
sourceRevoke.summary = 'Stop a source: nothing more is taken from it, and what came from it is removed.';
sourceRevoke.usage = '<source id> <reason>';

export function sourceRetention(root, cfg, words, { source } = {}) {
  const { pos, kv } = parseWords(words, { source });
  const id = need(pos[0], 'the source id (src_...)');
  if (pos[1] === 'ephemeral') return C.setRetention(root, cfg, id, { mode: 'ephemeral' }, who(source));
  return C.setRetention(root, cfg, id, kv.days === undefined ? { mode: pos[1] } : { mode: 'days', days: Number(kv.days) }, who(source));
}
sourceRetention.summary = 'Approve how long the text of a source may be kept: a number of days, or back to short-lived.';
sourceRetention.usage = '<source id> days=<n> | ephemeral';

export function sourceRemoveItem(root, cfg, words, { source } = {}) {
  const { pos, rest } = parseWords(words, { source });
  return C.removeItem(root, cfg, need(pos[0], 'the source id (src_...)'), need(pos[1], 'the item id'), { reason: rest(2), ...who(source) });
}
sourceRemoveItem.summary = 'Remove one imported item, its text and everything that was made from it.';
sourceRemoveItem.usage = '<source id> <item id> <reason>';

export function importFile(root, cfg, words, { source } = {}) {
  const { pos } = parseWords(words, { source });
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
  const { pos } = parseWords(words, { source });
  const id = need(pos[0], 'the proposal id (IP-...)');
  const final = pos[1] === 'final';
  return I.adopt(root, cfg, id, { ...who(source), final, note: pos.slice(final ? 2 : 1).join(' ') });
}
intentAdopt.summary = 'Adopt a proposed change of acceptance criteria or recipients. The affected work is planned again.';
intentAdopt.usage = '<IP-id> [final] [note]   ("final" when a tentative note has become a decision)';

export function intentDismiss(root, cfg, words, { source } = {}) {
  const { pos, rest } = parseWords(words, { source });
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

export const KNOWLEDGE_ACTIONS = {
  'source-bind': sourceBind,
  'source-revoke': sourceRevoke,
  'source-retention': sourceRetention,
  'source-remove-item': sourceRemoveItem,
  'import-file': importFile,
  'intent-adopt': intentAdopt,
  'intent-dismiss': intentDismiss,
  'person-prefs': personPrefs,
};
