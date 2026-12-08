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

/**
 * @typedef {import("./page-config.js").PageConfig} PageConfig
 * @typedef {import("./grid-state.js").GridState} GridState
 * @typedef {{ filter?: unknown, sort?: { field: string, dir: "asc" | "desc" }[], fields?: string[], columns?: { key: string, path: string }[],
 *   groupBy?: string | { field: string, dir: "asc" | "desc" }[] | null, layout?: Record<string, unknown> }} ViewDefinition
 * @typedef {{ id: number, entityType: string, project: number | null, owner: { id: number, name: string }, shared: boolean,
 *   name: string, definition: ViewDefinition, version: number, updatedAt: string, editable: boolean }} SavedView
 */

/** The page config keys a view carries. */
export const LAYOUT_KEYS = /** @type {const} */ (["viewMode", "columns", "formats", "group", "cardFields", "density", "filterSections", "summaries"]);

/**
 * A page's state and layout as a view definition.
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
  if (state.filter && countConditions(state.filter) > 0) layout.filter = structuredClone(state.filter);
  if (state.facets && Object.keys(state.facets).length) layout.facets = structuredClone(state.facets);
  return {
    ...(filter ? { filter } : {}),
    sort: state.sort.map((s) => ({ field: s.field, dir: s.dir })),
    fields: shown.filter((c) => !c.key.includes(".") && c.key !== THUMBNAIL_KEY).map((c) => c.key),
    columns: shown.filter((c) => c.key.includes(".")).map((c) => ({ key: c.key, path: c.key })),
    groupBy: config.group.length ? config.group.map((g) => ({ field: g.field, dir: g.dir })) : null,
    layout,
  };
}

/**
 * A view definition as the page's stored config (to go through `normalizeConfig`, which drops what the schema no
 * longer has) and grid state. A definition without `layout` (saved by another client, or before it) gives the shown
 * fields in order, the linked columns, the group and the whole filter as an advanced one.
 * @param {ViewDefinition} definition
 * @param {Partial<PageConfig>} current the page's config now: what the view does not say stays
 * @param {string} q the search text, kept
 * @returns {{ config: Record<string, unknown>, state: GridState }}
 */
export function fromDefinition(definition, current, q) {
  const layout = definition.layout && typeof definition.layout === "object" && !Array.isArray(definition.layout) ? definition.layout : null;
  /** @type {Record<string, unknown>} */
  const config = { ...current };
  const sort = Array.isArray(definition.sort) ? definition.sort.filter((s) => s && typeof s.field === "string").map((s) => ({ field: s.field, dir: s.dir === "desc" ? "desc" : "asc" })) : [];
  if (layout) {
    for (const key of LAYOUT_KEYS) if (layout[key] !== undefined) config[key] = structuredClone(layout[key]);
    const facets = layout.facets && typeof layout.facets === "object" ? /** @type {Record<string, unknown[]>} */ (structuredClone(layout.facets)) : undefined;
    return {
      config,
      state: { q, filter: layout.filter ? structuredClone(layout.filter) : null, ...(facets && Object.keys(facets).length ? { facets } : {}), sort: /** @type {GridState["sort"]} */ (sort) },
    };
  }
  // Only the shared keys: shown columns in the view's order, then the rest hidden.
  const shown = [...(Array.isArray(definition.fields) ? definition.fields : []), ...(Array.isArray(definition.columns) ? definition.columns.map((c) => c.path) : [])];
  const columns = /** @type {import("./page-config.js").ColumnConfig[]} */ (Array.isArray(current.columns) ? current.columns : []);
  const byKey = new Map(columns.map((c) => [c.key, c]));
  const thumbnail = byKey.get(THUMBNAIL_KEY);
  config.columns = [
    // The view does not know the thumbnail column: it stays as it is.
    ...(thumbnail ? [thumbnail] : []),
    ...shown.map((key) => ({ key, width: byKey.get(key)?.width ?? 130, pinned: byKey.get(key)?.pinned ?? false, visible: true })),
    ...columns.filter((c) => !shown.includes(c.key) && c.key !== THUMBNAIL_KEY).map((c) => ({ ...c, visible: false, pinned: false })),
  ];
  const group = definition.groupBy;
  config.group = typeof group === "string" ? [{ field: group, dir: "asc" }] : Array.isArray(group) ? group : [];
  return { config, state: { q, filter: definition.filter ?? null, sort: /** @type {GridState["sort"]} */ (sort) } };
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
