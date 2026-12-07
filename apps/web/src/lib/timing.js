// A development measure of how soon the first page shows its rows after a page load (ADR-0057): from the browser's
// store or from the network. Read it with `performance.getEntriesByName("coreline:first-rows")` or in the console's
// verbose level.

let marked = false;

/**
 * Marks the first time rows with their records are drawn after this page load; later calls do nothing.
 * @param {"cache" | "network"} source where the rows came from
 * @param {boolean} complete whether the records of the first rows were there (placeholders do not count)
 */
export function markFirstRows(source, complete) {
  if (marked || !complete || typeof performance === "undefined") return;
  marked = true;
  try {
    performance.mark("coreline:first-rows", { detail: { source } });
  } catch {
    // Older browsers without mark details: the log line below is enough.
  }
  console.debug(`[coreline] first rows from ${source} after ${Math.round(performance.now())} ms`);
}
