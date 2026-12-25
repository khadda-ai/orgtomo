// The words of the workbench in the language of the project.
//
// The server hands over one catalogue: every key with its text in the chosen
// language, and the list of keys that had to be taken from English. A text
// from that list is shown with a visible mark and with lang="en", so a
// fall-back to English is seen and heard, never silent.
//
// A value that is put into a text (an id, an API name, a number) is put in as
// it is. This file never changes, translates or reformats it.
//
// No import of the browser: screens and tests use this the same way.
import { v } from './vnode.js';

/** The mark next to a text that is shown in English although another language was chosen. It is the same in every language. */
export const ENGLISH_MARK = '[EN]';

const fill = (template, vars) => String(template).replace(/\{([a-z_]+)\}/g, (m, name) => (vars && vars[name] !== undefined && vars[name] !== null ? String(vars[name]) : m));

/**
 * @param {{lang: string, tag: string, name?: string, words: Record<string, string>, english?: string[], languages?: object[]}} catalogue the answer of /api/p/<project>/words
 * @returns {{lang: string, tag: string, t: (key: string, vars?: object) => string, tx: (key: string, vars?: object) => (string|object), isEnglish: (key: string) => boolean, shownInEnglish: () => string[], languages: object[]}}
 */
export function makeWords(catalogue) {
  const c = catalogue || {};
  const words = c.words || {};
  const lang = c.lang || 'en';
  const english = new Set(lang === 'en' ? [] : c.english || []);
  const shown = new Set();
  const known = (key) => Object.prototype.hasOwnProperty.call(words, key);
  const isEnglish = (key) => english.has(key) || (!known(key) && lang !== 'en');
  /** The text of a key. A key nobody wrote a text for shows as [[key]], so that it is found. */
  const t = (key, vars) => { if (isEnglish(key)) shown.add(key); return known(key) ? fill(words[key], vars) : `[[${key}]]`; };
  /** The text of a key for a place on the screen: plain text, or a marked piece when it is shown in English. */
  const tx = (key, vars) => (isEnglish(key) ? v('span', { lang: 'en', class: 'en-fallback' }, t(key, vars), ' ', v('small', { class: 'en-mark' }, ENGLISH_MARK)) : t(key, vars));
  return { lang, tag: c.tag || 'en', name: c.name || lang, t, tx, isEnglish, shownInEnglish: () => [...shown].sort(), languages: c.languages || [] };
}
