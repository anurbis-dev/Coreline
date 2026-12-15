// Search on the admin panel's lists (plan A7), the pure part: the words of a query, and whether a row's text has them.

/**
 * The words of a query, lowercased; empty for a blank query.
 * @param {string} query
 */
export function queryWords(query) {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Whether a row's text has every word of the query (anywhere, in any order).
 * @param {string} text
 * @param {string[]} words
 */
export function rowMatches(text, words) {
  if (words.length === 0) return true;
  const hay = text.toLowerCase();
  return words.every((w) => hay.includes(w));
}
