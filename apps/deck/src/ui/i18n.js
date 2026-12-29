// Same `{name}` rules as the web client (ADR-0025). This window has no plural messages yet.

/**
 * @param {Record<string, string>} messages
 */
export function createTranslator(messages) {
  /**
   * @param {string} key
   * @param {Record<string, string | number>} [params]
   */
  return function t(key, params = {}) {
    const message = messages[key];
    if (typeof message !== "string") return key;
    return message.replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole));
  };
}

/**
 * The languages Deck tries, most wanted first (ADR-0120): the account's own choice, then the system's languages.
 * @param {string | null | undefined} account the account language, null to follow the system
 * @param {readonly string[]} system
 * @returns {string[]}
 */
export function preferredLanguages(account, system) {
  return account ? [account, ...system] : [...system];
}

/**
 * The first language in `preferred` that Deck has a catalog for, English when none (ADR-0115). English ends the search,
 * so an English choice is never overridden by a later language.
 * @param {readonly string[]} preferred
 * @param {Record<string, unknown>} catalogs language code -> messages
 * @returns {string}
 */
export function languageFor(preferred, catalogs) {
  for (const tag of preferred) {
    const language = String(tag).toLowerCase().split(/[-_]/)[0] ?? "";
    if (language === "en") break;
    if (catalogs[language]) return language;
  }
  return "en";
}

/**
 * The catalog for the first supported language in `preferred` (the account's choice, then the system's languages; see
 * `preferredLanguages`), with English underneath for any key the other language lacks (ADR-0115, ADR-0120).
 * @param {readonly string[]} preferred
 * @param {{ en: Record<string, string> } & Record<string, Record<string, string>>} catalogs language code -> messages
 * @returns {Record<string, string>}
 */
export function messagesFor(preferred, catalogs) {
  const language = languageFor(preferred, catalogs);
  return language === "en" ? catalogs.en : { ...catalogs.en, ...catalogs[language] };
}
