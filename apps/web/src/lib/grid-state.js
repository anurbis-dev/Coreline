// A grid's search, filter, quick filters and sort, kept in the address so a filtered grid can be shared as a link (ADR-0026).

import { isTreeKey, parseTree, treeCondition } from "/shared/filter/tree.ts";
import { rangeCondition } from "./filter-panel.js";

/**
 * @typedef {{ field: string, dir: "asc" | "desc" }} SortKey
 * @typedef {{ q: string, filter: any, facets?: Record<string, unknown[]>, sort: SortKey[], view?: number }} GridState
 *   `view`: the saved view the page was opened from (ADR-0021), kept while the page is changed from it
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
  const view = Number(params.get("v"));
  return { q: params.get("q") ?? "", filter: parseJson(params.get("f")), ...(Object.keys(facets).length ? { facets } : {}), sort, ...(Number.isInteger(view) && view > 0 ? { view } : {}) };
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
  if (state.view) params.set("v", String(state.view));
  if (state.q.trim()) params.set("q", state.q);
  if (state.filter && countConditions(state.filter) > 0) params.set("f", JSON.stringify(state.filter));
  const facets = cleanFacets(state.facets);
  if (Object.keys(facets).length) params.set("fc", JSON.stringify(facets));
  if (state.sort.length) params.set("sort", state.sort.map((s) => (s.dir === "desc" ? `-${s.field}` : s.field)).join(","));
  const text = params.toString();
  return text ? `?${text}` : "";
}

/**
 * A section's ticks as a condition of the filter language (ADR-0048): any of the chosen values, OR-ed. Plain values
 * match with `in` (`contains_any` on a multi-value field), checkboxes with `is`, null means "no value", and the
 * values of date, number and text sections (presets, ranges, search text) are conditions of their own.
 * @param {string} field a field or a path through single links
 * @param {unknown[]} values
 * @param {boolean} [list] the field holds several values
 */
export function facetCondition(field, values, list = false) {
  // A tree's ticks are nodes, each the records under it (ADR-0094); a key that no longer reads as a tree filters nothing.
  if (isTreeKey(field)) {
    const tree = parseTree(field);
    return tree ? treeCondition(tree, values) : null;
  }
  const parts = [];
  /** @type {unknown[]} */
  const plain = [];
  for (const v of values) {
    const range = rangeCondition(field, v);
    if (range) parts.push(range);
    else if (v !== null && (typeof v !== "object" || "id" in /** @type {object} */ (v))) plain.push(v);
  }
  // A checkbox takes "is" (ADR-0048: "is", or an "or" of both values).
  if (plain.length && plain.every((v) => typeof v === "boolean")) parts.unshift(...[...new Set(plain)].map((v) => ({ field, op: "is", value: v })));
  else if (plain.length) parts.unshift({ field, op: list ? "contains_any" : "in", value: plain });
  if (values.includes(null)) parts.push({ field, op: "is_null" });
  // Nothing understood (a damaged shared link): no condition, rather than an empty "or" that matches nothing.
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : { or: parts };
}

/**
 * The filter sent to the server: the project, the user's filter, the quick filters, and the search text, all required.
 * @param {GridState} state
 * @param {number | null} projectId
 * @param {unknown} [extra] a condition the page always adds
 * @param {(key: string) => boolean} [isList] whether a section's field holds several values
 */
export function viewFilter(state, projectId, extra, isList) {
  const parts = [];
  if (projectId !== null) parts.push({ field: "project", op: "is", value: { type: "project", id: projectId } });
  if (extra) parts.push(extra);
  if (state.filter && countConditions(state.filter) > 0) parts.push(state.filter);
  for (const [field, values] of Object.entries(cleanFacets(state.facets))) {
    const condition = facetCondition(field, values, isList?.(field) ?? false);
    if (condition) parts.push(condition);
  }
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
