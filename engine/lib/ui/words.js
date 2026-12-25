// The words of the panel in the language of the project.
//
// The browser cannot read engine/lib/i18n, so the server hands it the whole
// catalogue of one language. A key the language does not have comes with the
// English text and is named in `english`: the panel marks such a text, so a
// fall-back to English is seen and never silent.
//
// Values that are put into a text (an id, an API name, a number) are put in by
// the panel as they are. No catalogue changes them.
import { LANGS, LANGUAGES, FALLBACK, resolveLang, tr as shippedTr, keys as shippedKeys } from '../i18n/index.js';

/**
 * @param {string} lang a language id, or what a person wrote for it
 * @param {{translator?: {tr: Function, keys: Function}}} [opts] translator: another set of catalogues (tests use it)
 * @returns {{lang: string, requested: string, known: boolean, tag: string, name: string, languages: object[], words: Record<string, string>, english: string[]}}
 */
export function panelWords(lang, { translator } = {}) {
  const want = resolveLang(lang);
  const tr = translator?.tr || shippedTr;
  const all = translator?.keys ? translator.keys() : shippedKeys();
  const words = {};
  const english = [];
  for (const key of all) {
    const r = tr(want.lang, key);
    words[key] = r.text;
    if (r.fallback) english.push(key);
  }
  return {
    lang: want.lang, requested: String(lang ?? ''), known: want.known, tag: LANGUAGES[want.lang].tag, name: LANGUAGES[want.lang].name,
    languages: LANGS.map((id) => ({ id, name: LANGUAGES[id].name, english: LANGUAGES[id].english, tag: LANGUAGES[id].tag })),
    fallback: FALLBACK, words, english: english.sort(),
  };
}
