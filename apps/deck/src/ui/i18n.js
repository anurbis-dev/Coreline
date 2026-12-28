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
 * The catalog for the first supported language in `preferred` (system languages, most wanted first), with English
 * underneath for any key the other language lacks (ADR-0115). Deck has no account preference yet: it follows the system.
 * @param {readonly string[]} preferred
 * @param {{ en: Record<string, string> } & Record<string, Record<string, string>>} catalogs language code -> messages
 * @returns {Record<string, string>}
 */
export function messagesFor(preferred, catalogs) {
  for (const tag of preferred) {
    const language = String(tag).toLowerCase().split(/[-_]/)[0] ?? "";
    if (language === "en") break;
    const messages = catalogs[language];
    if (messages) return { ...catalogs.en, ...messages };
  }
  return catalogs.en;
}
