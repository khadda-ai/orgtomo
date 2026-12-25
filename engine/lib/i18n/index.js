// Words in more than one language, for the reader views and for the control
// panel. Three languages ship: English (complete, the base), Hindi and Hinglish.
//
//   LANGS                   the language ids
//   t(lang, key, vars)      the text for a key, with {name} values put in
//   tr(lang, key, vars)     the same, plus whether English had to stand in
//   missing(lang)           keys a language does not have (they fall back to English)
//
// Two rules hold in every language:
//   - a value put in for {name} is never changed: an id, an API name and a
//     number look exactly as they were given (numbers keep the digits 0-9)
//   - falling back to English is never silent: tr() says so
import en from './en.js';
import hi from './hi.js';
import hinglish from './hinglish.js';

export const FALLBACK = 'en';
export const LANGS = ['en', 'hi', 'hinglish'];
/** Names and language tags for a picker. `tag` is the BCP 47 tag for the lang attribute of a page. */
export const LANGUAGES = {
  en: { name: 'English', english: 'English', tag: 'en' },
  hi: { name: 'हिन्दी', english: 'Hindi', tag: 'hi' },
  hinglish: { name: 'Hinglish', english: 'Hinglish', tag: 'hi-Latn' },
};

const ALIASES = { en: 'en', english: 'en', 'en-us': 'en', 'en-gb': 'en', 'en-in': 'en', hi: 'hi', hindi: 'hi', 'hi-in': 'hi', 'हिन्दी': 'hi', 'हिंदी': 'hi', hinglish: 'hinglish', 'hi-latn': 'hinglish' };

/**
 * The language id for what a person wrote ("Hindi", "hi", "English").
 * @returns {{lang: string, known: boolean}} known false: not a language Orgtomo has; English is used
 */
export function resolveLang(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return Object.hasOwn(ALIASES, key) ? { lang: ALIASES[key], known: true } : { lang: FALLBACK, known: false };
}

const fill = (template, vars) => {
  const unfilled = [];
  const text = template.replace(/\{([a-z_]+)\}/g, (m, name) => {
    if (vars && Object.hasOwn(vars, name) && vars[name] !== undefined && vars[name] !== null) return String(vars[name]);
    unfilled.push(name);
    return m;
  });
  return { text, unfilled };
};

/**
 * Make a translator over a set of catalogues ({ en: {...}, hi: {...} }).
 * The shipped one is below; tests and the panel can make their own.
 */
export function createTranslator(catalogues, { fallback = FALLBACK } = {}) {
  const base = catalogues[fallback] || {};
  /**
   * @param {string} lang
   * @param {string} key
   * @param {Record<string, string|number>} [vars]
   * @returns {{text: string, lang: string, requested: string, fallback: boolean, missing: boolean, unfilled: string[]}}
   */
  const tr = (lang, key, vars) => {
    const own = Object.hasOwn(catalogues, lang) ? catalogues[lang] : null;
    const hit = own && Object.hasOwn(own, key);
    if (!hit && !Object.hasOwn(base, key)) return { text: `[[${key}]]`, lang: fallback, requested: lang, fallback: lang !== fallback, missing: true, unfilled: [] };
    const { text, unfilled } = fill(hit ? own[key] : base[key], vars);
    return { text, lang: hit ? lang : fallback, requested: lang, fallback: !hit && lang !== fallback, missing: false, unfilled };
  };
  return {
    tr,
    t: (lang, key, vars) => tr(lang, key, vars).text,
    has: (lang, key) => Object.hasOwn(catalogues, lang) && Object.hasOwn(catalogues[lang], key),
    keys: () => Object.keys(base).sort(),
    /** Keys of the base language that `lang` does not have. */
    missing: (lang) => (Object.hasOwn(catalogues, lang) ? Object.keys(base).filter((k) => !Object.hasOwn(catalogues[lang], k)).sort() : Object.keys(base).sort()),
    /** Keys of `lang` that the base language does not have (a typing mistake in a key). */
    extra: (lang) => (Object.hasOwn(catalogues, lang) ? Object.keys(catalogues[lang]).filter((k) => !Object.hasOwn(base, k)).sort() : []),
  };
}

const shipped = createTranslator({ en, hi, hinglish });
export const { t, tr, has, keys, missing, extra } = shipped;
export const CATALOGUES = { en, hi, hinglish };
