// A grid's search, filter and sort, kept in the address so a filtered grid can be shared as a link (ADR-0026).

/**
 * @typedef {{ field: string, dir: "asc" | "desc" }} SortKey
 * @typedef {{ q: string, filter: any, sort: SortKey[] }} GridState
 */

/**
 * @param {string} search location.search
 * @returns {GridState}
 */
export function readGridState(search) {
  const params = new URLSearchParams(search);
  let filter = null;
  const f = params.get("f");
  if (f) {
    try {
      filter = JSON.parse(f);
    } catch {
      filter = null;
    }
  }
  /** @type {SortKey[]} */
  const sort = (params.get("sort") ?? "")
    .split(",")
    .filter(Boolean)
    .map((s) => (s.startsWith("-") ? { field: s.slice(1), dir: "desc" } : { field: s, dir: "asc" }));
  return { q: params.get("q") ?? "", filter, sort };
}

/**
 * @param {GridState} state
 * @returns {string} the query string, with "?" when not empty
 */
export function writeGridState(state) {
  const params = new URLSearchParams();
  if (state.q.trim()) params.set("q", state.q);
  if (state.filter && countConditions(state.filter) > 0) params.set("f", JSON.stringify(state.filter));
  if (state.sort.length) params.set("sort", state.sort.map((s) => (s.dir === "desc" ? `-${s.field}` : s.field)).join(","));
  const text = params.toString();
  return text ? `?${text}` : "";
}

/**
 * The filter sent to the server: the project, the user's filter, and the search text, all required.
 * @param {GridState} state
 * @param {number | null} projectId
 */
export function viewFilter(state, projectId) {
  const parts = [];
  if (projectId !== null) parts.push({ field: "project", op: "is", value: { type: "project", id: projectId } });
  if (state.filter && countConditions(state.filter) > 0) parts.push(state.filter);
  if (state.q.trim()) parts.push({ search: state.q.trim() });
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : { and: parts };
}

/**
 * Number of conditions in a filter tree.
 * @param {any} filter
 * @returns {number}
 */
export function countConditions(filter) {
  if (!filter || typeof filter !== "object") return 0;
  if (Array.isArray(filter.and)) return filter.and.reduce((/** @type {number} */ n, /** @type {any} */ f) => n + countConditions(f), 0);
  if (Array.isArray(filter.or)) return filter.or.reduce((/** @type {number} */ n, /** @type {any} */ f) => n + countConditions(f), 0);
  if (filter.not) return countConditions(filter.not);
  return 1;
}

/**
 * Clicking a column header: ascending, then descending, then no sort.
 * @param {SortKey[]} sort
 * @param {string} field
 * @returns {SortKey[]}
 */
export function nextSort(sort, field) {
  const current = sort[0]?.field === field ? sort[0].dir : null;
  if (current === null) return [{ field, dir: "asc" }];
  if (current === "asc") return [{ field, dir: "desc" }];
  return [];
}
