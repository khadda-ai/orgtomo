// orgtomo views fact | render | all | check | draft | langs
import * as V from '../views.js';
import { LANGS, LANGUAGES, missing } from '../i18n/index.js';
import { fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));

/** @param {{root: string, cfg: object, sub: string, pos: string[], opt: object, need: Function, readInput: Function}} ctx */
export default function views({ root, cfg, sub, pos, opt, need, readInput }) {
  if (sub === 'langs') return { languages: LANGS.map((id) => ({ id, ...LANGUAGES[id], missing: missing(id).length })), note: 'A word a language does not have is shown in English, and the answer says so.' };
  if (!['fact', 'render', 'all', 'check', 'draft'].includes(sub)) return fail('Use: orgtomo views fact <KEY> | render <KEY> (--for "<Name>" | --role <role>) [--lang en|hi|hinglish] [--detail short|medium|detailed] | all <KEY> | check <KEY> (--for|--role) --draft <file> | draft <KEY> (--for|--role) [--draft <file>] [--channel tracker|chat|email] | langs');
  const key = need(pos[0], 'ticket key');
  // The result comes from the ticket's own records, or from a file in the same shape (--file / --json).
  const fact = opt.file !== undefined || opt.json !== undefined ? readInput() : V.factFor(root, cfg, key);
  if (fact?.ticket !== key) fail(`The result is about "${String(fact?.ticket).slice(0, 40)}", not about ${key}.`, 'WRONG_TICKET');
  const how = { lang: text(opt.lang), detail: text(opt.detail), role: text(opt.role) };
  const person = text(opt.for);
  const one = () => (person ? V.renderFor(root, cfg, fact, person, how) : V.render(fact, { role: need(how.role, 'the reader: --for "<Name>" or --role <role>'), lang: how.lang || 'en', detail: how.detail || 'medium' }));
  if (sub === 'fact') return fact;
  if (sub === 'all') return { ticket: key, views: V.renderAll(fact, { lang: how.lang || 'en', detail: how.detail || 'medium' }) };
  if (sub === 'render') return one();
  if (sub === 'check') { const v = one(); return { role: v.role, lang: v.lang, detail: v.detail, ...V.checkDraft(fact, v, V.readDraftFile(root, need(text(opt.draft), '--draft <file inside this workspace>'))) }; }
  return V.writeDraft(root, cfg, fact, { person, role: how.role, lang: how.lang, detail: how.detail, file: text(opt.draft), channel: text(opt.channel) || 'chat' });
}
views.summary = 'One result of a ticket as each reader needs it (business example, developer path, QA steps, risk note, decision draft), in English, Hindi or Hinglish. Drafts stay local.';
