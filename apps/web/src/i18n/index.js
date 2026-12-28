// The app's translator: loads the chosen language once at startup, then `t()` is synchronous.
// The language is the signed-in user's choice (stored on the server, ADR-0115) or the browser's. This browser keeps
// the last signed-in user's choice so the first paint is already in that language; when the server's answer differs,
// the page reloads once (texts are drawn once, so a language change is an honest reload, not a partial redraw).

import { DEFAULT_LANGUAGE, LANGUAGES, createTranslator, localeFor, resolveLanguage } from "./i18n.js";

/** @typedef {import("./i18n.js").Messages} Messages */
/** @typedef {import("./i18n.js").Params} Params */

/** The last signed-in user's choice in this browser: a language code, or "" for "the browser's language". */
const STORED = "coreline-language";

/** @type {((key: string, params?: Params) => string) & { optional?: (key: string, params?: Params) => string | null }} */
let translate = (key) => key;
let active = DEFAULT_LANGUAGE;
let activeLocale = DEFAULT_LANGUAGE;

/** @returns {readonly string[]} */
function preferred() {
  return typeof navigator === "undefined" ? [] : (navigator.languages ?? [navigator.language]);
}

/** @returns {string | null} */
function readStored() {
  try {
    return globalThis.localStorage?.getItem(STORED) ?? null;
  } catch {
    return null;
  }
}

/**
 * @param {string} value
 * @returns {boolean} whether it was stored (a private window may refuse)
 */
function writeStored(value) {
  try {
    globalThis.localStorage?.setItem(STORED, value);
    return globalThis.localStorage?.getItem(STORED) === value;
  } catch {
    return false;
  }
}

/**
 * @param {string} language
 * @returns {Promise<Messages>}
 */
async function load(language) {
  const res = await fetch(new URL(`../locales/${language}.json`, import.meta.url));
  if (!res.ok) throw new Error(`cannot load translations for ${language}`);
  return /** @type {Messages} */ (await res.json());
}

/** Loads translations for the stored choice or the browser's preferred language. Call before rendering. */
export async function initI18n() {
  const language = resolveLanguage(readStored(), preferred());
  const fallback = await load(DEFAULT_LANGUAGE);
  const messages = language === DEFAULT_LANGUAGE ? fallback : await load(language).catch(() => fallback);
  const shown = messages === fallback ? DEFAULT_LANGUAGE : language;
  translate = createTranslator(shown, messages, fallback, (key) => console.warn(`missing translation: ${key}`));
  active = shown;
  activeLocale = localeFor(shown, preferred());
  document.documentElement.lang = shown;
}

/** The language the page is drawn in. */
export function currentLanguage() {
  return active;
}

/** Languages the user can choose from. */
export function availableLanguages() {
  return LANGUAGES;
}

/**
 * The user's choice as this browser knows it: a language code, or null for "the browser's language".
 * @returns {string | null}
 */
export function chosenLanguage() {
  const stored = readStored();
  return stored && LANGUAGES.includes(stored) ? stored : null;
}

/**
 * The locale for Intl formatters and `toLocaleString` (ADR-0115): dates, numbers and relative times follow the
 * interface language, with the browser's regional variant of it when it has one.
 */
export function locale() {
  return activeLocale;
}

/** @type {{ locale: string, collator: Intl.Collator } | null} */
let sorting = null;

/**
 * A numeric, case-insensitive collator in the interface's locale, made once per locale. Ask for it when sorting, not at
 * import time: modules are imported before the language is known.
 * @returns {Intl.Collator}
 */
export function collator() {
  if (sorting?.locale !== activeLocale) sorting = { locale: activeLocale, collator: new Intl.Collator(activeLocale, { numeric: true, sensitivity: "base" }) };
  return sorting.collator;
}

/**
 * Takes the signed-in user's stored choice (from `/auth/me` or after a change). Returns true when the page must be
 * reloaded to show another language; it is then already reloading. Nothing reloads when this browser cannot keep the
 * choice, so a refused storage never loops.
 * @param {string | null | undefined} language
 */
export function adoptLanguage(language) {
  const value = language && LANGUAGES.includes(language) ? language : "";
  if ((readStored() ?? "") === value) return false;
  if (!writeStored(value)) return false;
  if (resolveLanguage(value, preferred()) === active) return false;
  location.reload();
  return true;
}

/**
 * @param {string} key
 * @param {Params} [params]
 */
export function t(key, params) {
  return translate(key, params);
}

/**
 * A translation when the catalog has the key, else null: for texts with a default of their own (Sight's labels).
 * @param {string} key
 * @param {Params} [params]
 */
export function tOptional(key, params) {
  return translate.optional?.(key, params) ?? null;
}
