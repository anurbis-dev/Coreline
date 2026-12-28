// Translation layer (ADR-0025). Strings live in src/locales/<language>.json; English is the fallback.

/** @typedef {string | { [form: string]: string }} Message */
/** @typedef {{ [key: string]: Message }} Messages */
/** @typedef {{ [name: string]: string | number }} Params */

export const DEFAULT_LANGUAGE = "en";
/** Languages that have a translation file, English first (ADR-0115); the same list as `UI_LANGUAGES` in the shared package. */
export const LANGUAGES = ["en", "ru"];

/**
 * The first preferred language with a translation file, matching "en-GB" to "en".
 * @param {readonly string[]} preferred
 * @param {readonly string[]} [available]
 */
export function pickLanguage(preferred, available = LANGUAGES) {
  for (const tag of preferred) {
    const lower = tag.toLowerCase();
    if (available.includes(lower)) return lower;
    const base = lower.split("-")[0] ?? "";
    if (available.includes(base)) return base;
  }
  return DEFAULT_LANGUAGE;
}

/**
 * The language to show (ADR-0115): the user's stored choice when it has a file, otherwise the browser's.
 * @param {string | null | undefined} chosen
 * @param {readonly string[]} preferred
 * @param {readonly string[]} [available]
 */
export function resolveLanguage(chosen, preferred, available = LANGUAGES) {
  return chosen && available.includes(chosen) ? chosen : pickLanguage(preferred, available);
}

/**
 * The locale for dates, numbers and relative times in `language` (ADR-0115): the first preferred browser tag of that
 * language, so its regional formats are kept ("en-GB" dates for English in Britain, "ru-RU" for Russian), else the
 * language itself.
 * @param {string} language
 * @param {readonly string[]} preferred
 */
export function localeFor(language, preferred) {
  for (const tag of preferred) {
    if ((tag.toLowerCase().split("-")[0] ?? "") !== language) continue;
    try {
      return Intl.getCanonicalLocales(tag)[0] ?? language;
    } catch {
      // A malformed tag from the browser: try the next one.
    }
  }
  return language;
}

/**
 * A translator over one language's messages, falling back to English ones.
 * Messages interpolate `{name}`; a message object picks a plural form by `params.count` (Intl.PluralRules).
 * A missing key returns the key itself and reports it once through `onMissing`.
 * @param {string} language
 * @param {Messages} messages
 * @param {Messages} [fallback]
 * @param {(key: string) => void} [onMissing]
 */
export function createTranslator(language, messages, fallback = {}, onMissing = () => {}) {
  const plurals = new Intl.PluralRules(language);
  const reported = new Set();
  /**
   * @param {string} key
   * @param {Params} [params]
   * @returns {string}
   */
  function t(key, params = {}) {
    let message = messages[key] ?? fallback[key];
    if (message === undefined) {
      if (!reported.has(key)) {
        reported.add(key);
        onMissing(key);
      }
      return key;
    }
    if (typeof message !== "string") {
      const count = Number(params.count ?? 0);
      message = message[plurals.select(count)] ?? message.other ?? "";
    }
    return message.replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole));
  }
  /**
   * The message when this language or the fallback has the key, else null (nothing reported): for strings that have
   * a default of their own elsewhere (Sight's labels, ADR-0038).
   * @param {string} key
   * @param {Params} [params]
   * @returns {string | null}
   */
  t.optional = (key, params = {}) => (key in messages || key in fallback ? t(key, params) : null);
  return t;
}
