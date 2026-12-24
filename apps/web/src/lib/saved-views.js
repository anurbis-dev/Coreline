// Saved views of an entity page (ADR-0021, plan point 10), the pure part: a page's state and layout as a view
// definition, and a definition back as the page's state and layout.
//
// The definition's own keys are what the server and other clients understand (rule 4): `filter` is the whole filter
// the view applies (advanced conditions and panel ticks compiled together), `sort`, `fields`, `columns` (linked
// columns), `groupBy`. `layout` is what only the web page reads: the advanced filter and the ticks apart (so the
// panel shows its ticks again), the panel sections, summaries, column order, widths and pins, formats, group
// levels, view mode and density. Personal things (the inspector, pane widths, collapsed groups, whether the panel is
// open) stay out of views.

import { countConditions, viewFilter } from "./grid-state.js";
import { THUMBNAIL_KEY } from "./thumbnails.js";
import { stepIdOf } from "./step-columns.js";
import { rollupFieldOf } from "./rollups.js";

/** A column key that is a field of the type: not a path, the thumbnail or a step column. @param {string} key */
const ownField = (key) => !key.includes(".") && key !== THUMBNAIL_KEY && stepIdOf(key) === null && rollupFieldOf(key) === null;

/**
 * @typedef {import("./page-config.js").PageConfig} PageConfig
 * @typedef {import("./grid-state.js").GridState} GridState
 * @typedef {{ filter?: unknown, sort?: { field: string, dir: "asc" | "desc" }[], fields?: string[], columns?: { key: string, path: string }[],
 *   groupBy?: string | { field: string, dir: "asc" | "desc" }[] | null, layout?: Record<string, unknown> }} ViewDefinition
 * @typedef {{ id: number, entityType: string, project: number | null, owner: { id: number, name: string }, shared: boolean,
 *   name: string, definition: ViewDefinition, version: number, updatedAt: string, editable: boolean, fits?: boolean }} SavedView
 *   `fits` false: the view's filter goes through fields hidden from the reader, who cannot use it
 */

/** The page config keys a view carries. */
export const LAYOUT_KEYS = /** @type {const} */ (["viewMode", "columns", "formats", "group", "cardFields", "density", "filterSections", "summaries", "stepFields", "board", "highlights"]);

/** The server's limits on a definition's shared keys (ADR-0021, ADR-0020); the layout keeps the rest. */
export const MAX_VIEW_SORT = 5;
export const MAX_VIEW_GROUPS = 3;
export const MAX_VIEW_LINKED = 20;

/**
 * A page's state and layout as a view definition. Only the shown columns are kept (with order, widths and pins): the
 * page offers the others hidden when it loads the view, and the layout stays small.
 * @param {PageConfig} config
 * @param {GridState} state
 * @param {(key: string) => boolean} isList whether a field holds several values (for the ticks' conditions)
 * @returns {ViewDefinition}
 */
export function toDefinition(config, state, isList) {
  // The search text is not part of a view; the project is the view's own.
  const filter = viewFilter({ ...state, q: "" }, null, undefined, isList);
  const shown = config.columns.filter((c) => c.visible);
  /** @type {Record<string, unknown>} */
  const layout = {};
  for (const key of LAYOUT_KEYS) layout[key] = structuredClone(config[key]);
  layout.columns = structuredClone(shown);
  if (state.filter && countConditions(state.filter) > 0) layout.filter = structuredClone(state.filter);
  if (state.facets && Object.keys(state.facets).length) layout.facets = structuredClone(state.facets);
  const sort = state.sort.map((s) => ({ field: s.field, dir: s.dir }));
  if (sort.length > MAX_VIEW_SORT) layout.sort = sort;
  return {
    ...(filter ? { filter } : {}),
    sort: sort.slice(0, MAX_VIEW_SORT),
    fields: shown.filter((c) => ownField(c.key)).map((c) => c.key),
    columns: shown
      .filter((c) => c.key.includes("."))
      .slice(0, MAX_VIEW_LINKED)
      .map((c) => ({ key: c.key, path: c.key })),
    groupBy: config.group.length ? config.group.slice(0, MAX_VIEW_GROUPS).map((g) => ({ field: g.field, dir: g.dir })) : null,
    layout,
  };
}

/**
 * A view definition as the page's stored config (to go through `normalizeConfig`, which drops what the schema no
 * longer has) and grid state. The layout is used where it agrees with the definition's shared keys; where another
 * client changed those (the CLI, a definition without a layout), the shared keys win: the shown fields in order, the
 * linked columns, the groups, the sort, and the whole filter as an advanced one.
 * @param {ViewDefinition} definition
 * @param {Partial<PageConfig>} current the page's config now: what the view does not say stays
 * @param {string} q the search text, kept
 * @param {(key: string) => boolean} isList whether a field holds several values
 * @returns {{ config: Record<string, unknown>, state: GridState }}
 */
export function fromDefinition(definition, current, q, isList) {
  const raw = definition.layout;
  const layout = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  /** @type {Record<string, unknown>} */
  const config = { ...current };
  for (const key of LAYOUT_KEYS) if (layout[key] !== undefined) config[key] = structuredClone(layout[key]);

  // Filter: the layout's parts when they compile to the definition's filter.
  const facets = layout.facets && typeof layout.facets === "object" && !Array.isArray(layout.facets) ? /** @type {Record<string, unknown[]>} */ (structuredClone(layout.facets)) : {};
  const partsFilter = viewFilter({ q: "", filter: layout.filter ?? null, facets, sort: [] }, null, undefined, isList);
  const filterAgrees = (layout.filter !== undefined || Object.keys(facets).length > 0) && stable(partsFilter ?? null) === stable(definition.filter ?? null);
  /** @type {GridState} */
  const state = filterAgrees
    ? { q, filter: layout.filter ? structuredClone(layout.filter) : null, ...(Object.keys(facets).length ? { facets } : {}), sort: [] }
    : { q, filter: definition.filter ? structuredClone(definition.filter) : null, sort: [] };

  // Sort: the layout's longer list when it begins with the definition's.
  const sort = cleanSort(definition.sort);
  const longer = cleanSort(layout.sort);
  state.sort = longer.length > sort.length && stable(longer.slice(0, sort.length)) === stable(sort) ? longer : sort;

  // Columns: the layout's when it shows the definition's fields and linked columns.
  const columns = /** @type {import("./page-config.js").ColumnConfig[]} */ (Array.isArray(current.columns) ? current.columns : []);
  const fields = Array.isArray(definition.fields) ? definition.fields : [];
  // Linked columns by path; other column kinds (summaries, steps) are not the page's columns.
  const linked = Array.isArray(definition.columns) ? definition.columns.map((c) => c?.path).filter((p) => typeof p === "string") : [];
  const layoutShown = Array.isArray(layout.columns) ? /** @type {{ key?: unknown }[]} */ (layout.columns).map((c) => c?.key).filter(/** @returns {k is string} */ (k) => typeof k === "string" && k !== THUMBNAIL_KEY) : null;
  // In order, both ways: the own fields as the definition lists them, the linked columns up to the server's limit.
  const columnsAgree =
    layoutShown !== null &&
    stable(layoutShown.filter(ownField)) === stable(fields) &&
    stable(layoutShown.filter((k) => k.includes(".")).slice(0, MAX_VIEW_LINKED)) === stable(linked);
  if (!columnsAgree) {
    const shown = [...fields, ...linked];
    const byKey = new Map(columns.map((c) => [c.key, c]));
    const thumbnail = byKey.get(THUMBNAIL_KEY);
    config.columns = [
      // The view does not know the thumbnail column: it stays as it is.
      ...(thumbnail ? [thumbnail] : []),
      ...shown.map((key) => ({ key, width: byKey.get(key)?.width ?? 130, pinned: byKey.get(key)?.pinned ?? false, visible: true })),
      ...columns.filter((c) => !shown.includes(c.key) && c.key !== THUMBNAIL_KEY).map((c) => ({ ...c, visible: false, pinned: false })),
    ];
  }

  // Groups: the layout's levels when they begin with the definition's.
  const group = definition.groupBy;
  const levels = typeof group === "string" ? [{ field: group, dir: "asc" }] : Array.isArray(group) ? group.map((g) => ({ field: g.field, dir: g.dir === "desc" ? "desc" : "asc" })) : [];
  const layoutGroup = Array.isArray(layout.group) ? /** @type {{ field: string, dir: string }[]} */ (layout.group) : null;
  const groupsAgree = layoutGroup !== null && stable(layoutGroup.slice(0, MAX_VIEW_GROUPS).map((g) => ({ field: g?.field, dir: g?.dir === "desc" ? "desc" : "asc" }))) === stable(levels);
  if (!groupsAgree) config.group = levels;
  return { config, state };
}

/** @param {unknown} raw @returns {GridState["sort"]} */
function cleanSort(raw) {
  return Array.isArray(raw) ? raw.filter((s) => s && typeof s.field === "string").map((s) => ({ field: s.field, dir: s.dir === "desc" ? "desc" : "asc" })) : [];
}

/**
 * Whether the page differs from a view (the view's name is marked as changed then).
 * @param {ViewDefinition} saved
 * @param {ViewDefinition} now
 */
export function viewChanged(saved, now) {
  return stable(saved) !== stable(now);
}

/** JSON with object keys sorted, so key order does not count as a change. @param {unknown} value @returns {string} */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const o = /** @type {Record<string, unknown>} */ (value);
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
