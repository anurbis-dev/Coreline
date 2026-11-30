// The app's translator: loads the chosen language once at startup, then `t()` is synchronous.

import { DEFAULT_LANGUAGE, createTranslator, pickLanguage } from "./i18n.js";

/** @typedef {import("./i18n.js").Messages} Messages */
/** @typedef {import("./i18n.js").Params} Params */

/** @type {((key: string, params?: Params) => string) & { optional?: (key: string, params?: Params) => string | null }} */
let translate = (key) => key;

/**
 * @param {string} language
 * @returns {Promise<Messages>}
 */
async function load(language) {
  const res = await fetch(new URL(`../locales/${language}.json`, import.meta.url));
  if (!res.ok) throw new Error(`cannot load translations for ${language}`);
  return /** @type {Messages} */ (await res.json());
}

/** Loads translations for the browser's preferred language. Call before rendering. */
export async function initI18n() {
  const language = pickLanguage(navigator.languages ?? [navigator.language]);
  const fallback = await load(DEFAULT_LANGUAGE);
  const messages = language === DEFAULT_LANGUAGE ? fallback : await load(language).catch(() => fallback);
  translate = createTranslator(language, messages, fallback, (key) => console.warn(`missing translation: ${key}`));
  document.documentElement.lang = language;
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
