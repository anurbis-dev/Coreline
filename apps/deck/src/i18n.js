// Same `{name}` rules as the web client (ADR-0025) and the desktop window. Deck has no plural messages yet.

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
