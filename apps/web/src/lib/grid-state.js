// A grid's search, filter, quick filters and sort, kept in the address so a filtered grid can be shared as a link (ADR-0026).

/**
 * @typedef {{ field: string, dir: "asc" | "desc" }} SortKey
 * @typedef {{ q: string, filter: any, facets?: Record<string, unknown[]>, sort: SortKey[] }} GridState
 */

/**
 * @param {string} search location.search
 * @returns {GridState}
 */
export function readGridState(search) {
  const params = new URLSearchParams(search);
  /** @type {SortKey[]} */
  const sort = (params.get("sort") ?? "")
    .split(",")
    .filter(Boolean)
    .map((s) => (s.startsWith("-") ? { field: s.slice(1), dir: "desc" } : { field: s, dir: "asc" }));
  const facets = cleanFacets(parseJson(params.get("fc")));
  return { q: params.get("q") ?? "", filter: parseJson(params.get("f")), ...(Object.keys(facets).length ? { facets } : {}), sort };
}

/** @param {string | null} text */
function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Keeps only non-empty value lists.
 * @param {unknown} raw
 * @returns {Record<string, unknown[]>}
 */
function cleanFacets(raw) {
  /** @type {Record<string, unknown[]>} */
  const out = {};
  if (raw && typeof raw === "object") {
    for (const [field, values] of Object.entries(raw)) if (Array.isArray(values) && values.length) out[field] = values;
  }
  return out;
}

/**
 * @param {GridState} state
 * @returns {string} the query string, with "?" when not empty
 */
export function writeGridState(state) {
  const params = new URLSearchParams();
  if (state.q.trim()) params.set("q", state.q);
  if (state.filter && countConditions(state.filter) > 0) params.set("f", JSON.stringify(state.filter));
  const facets = cleanFacets(state.facets);
  if (Object.keys(facets).length) params.set("fc", JSON.stringify(facets));
  if (state.sort.length) params.set("sort", state.sort.map((s) => (s.dir === "desc" ? `-${s.field}` : s.field)).join(","));
  const text = params.toString();
  return text ? `?${text}` : "";
}

/**
 * Quick filters as a condition of the filter language: any of the chosen values; null means "no value".
 * @param {string} field
 * @param {unknown[]} values
 */
export function facetCondition(field, values) {
  const present = values.filter((v) => v !== null);
  const parts = [];
  // A checkbox takes "is" (ADR-0045 of the filter-language branch: "is", or an "or" of both values).
  if (present.length && present.every((v) => typeof v === "boolean")) parts.push(...[...new Set(present)].map((v) => ({ field, op: "is", value: v })));
  else if (present.length) parts.push({ field, op: "in", value: present });
  if (present.length !== values.length) parts.push({ field, op: "is_null" });
  return parts.length === 1 ? parts[0] : { or: parts };
}

/**
 * The filter sent to the server: the project, the user's filter, the quick filters, and the search text, all required.
 * @param {GridState} state
 * @param {number | null} projectId
 * @param {unknown} [extra] a condition the page always adds
 */
export function viewFilter(state, projectId, extra) {
  const parts = [];
  if (projectId !== null) parts.push({ field: "project", op: "is", value: { type: "project", id: projectId } });
  if (extra) parts.push(extra);
  if (state.filter && countConditions(state.filter) > 0) parts.push(state.filter);
  for (const [field, values] of Object.entries(cleanFacets(state.facets))) parts.push(facetCondition(field, values));
  if (state.q.trim()) parts.push({ search: state.q.trim() });
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : { and: parts };
}

/**
 * The state with every filter cleared (ticks and advanced conditions); the search text and the sort stay.
 * @param {GridState} state
 * @returns {GridState}
 */
export function clearedFilters(state) {
  const { facets: _facets, ...rest } = state;
  return { ...rest, filter: null };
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
