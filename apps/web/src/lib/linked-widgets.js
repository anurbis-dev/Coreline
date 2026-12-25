// Linked widgets and the record context (ADR-0103), the web client's pure part: the selection in the address, what a
// change of selection clears, the link paths the editor offers, and the editor's "this record through" condition.
// The read bodies themselves are composed by the shared code (`linkedReadBody`), as the CLI composes them.

import { RECORD_CONTEXT, isContextValue, isSource, typesLookup, walkLinkPath } from "/shared/widgets.ts";

/**
 * @typedef {import("./overview.js").Widget} Widget
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {Record<string, unknown>} Selection
 */

/** The address parameter that holds a source's selection: `sel=<widget key>:<JSON value>`, one per source. */
export const SEL_PARAM = "sel";

/**
 * The field lookup the shared composition needs, over the reader's schema.
 * @param {Schema} schema
 */
export function fieldLookup(schema) {
  return typesLookup(/** @type {any} */ (schema.entityTypes));
}

/**
 * The keys of the widgets others follow (the page's sources).
 * @param {Widget[]} widgets
 * @returns {Set<string>}
 */
export function sourceKeys(widgets) {
  const keys = new Set(widgets.map((w) => w.key));
  return new Set(widgets.flatMap((w) => (w.follow && keys.has(w.follow.source) ? [w.follow.source] : [])));
}

/**
 * Whether a widget is a source on this page: another widget follows it, and it can be one (a grid, a one-grouping bar
 * or pie).
 * @param {Widget} w
 * @param {Widget[]} widgets
 */
export function isPageSource(w, widgets) {
  return isSource(/** @type {any} */ (w)) && widgets.some((x) => x.follow?.source === w.key);
}

/**
 * Every widget that follows a key, directly or down a chain.
 * @param {Widget[]} widgets
 * @param {string} key
 * @returns {string[]}
 */
export function downstream(widgets, key) {
  /** @type {string[]} */
  const out = [];
  const queue = [key];
  while (queue.length) {
    const at = /** @type {string} */ (queue.shift());
    for (const w of widgets) {
      if (w.follow?.source !== at || out.includes(w.key) || w.key === key) continue;
      out.push(w.key);
      queue.push(w.key);
    }
  }
  return out;
}

/**
 * The selection an address holds, for the page's sources only (a stale key or a value that is not JSON is ignored).
 * @param {string} search `location.search`
 * @param {Widget[]} widgets
 * @returns {Selection}
 */
export function parseSelection(search, widgets) {
  const sources = new Set(widgets.filter((w) => isPageSource(w, widgets)).map((w) => w.key));
  /** @type {Selection} */
  const out = {};
  for (const raw of new URLSearchParams(search).getAll(SEL_PARAM)) {
    const at = raw.indexOf(":");
    if (at < 1) continue;
    const key = raw.slice(0, at);
    if (!sources.has(key)) continue;
    try {
      out[key] = JSON.parse(raw.slice(at + 1));
    } catch {
      // Not a value this page wrote: no selection.
    }
  }
  return out;
}

/**
 * The address's query with the selection in it (other parameters kept, in their order).
 * @param {string} search `location.search`
 * @param {Selection} selection
 * @returns {string} `?…`, or "" when nothing is left
 */
export function withSelection(search, selection) {
  const q = new URLSearchParams(search);
  q.delete(SEL_PARAM);
  for (const [key, value] of Object.entries(selection)) if (value !== undefined) q.append(SEL_PARAM, `${key}:${JSON.stringify(value)}`);
  const s = q.toString();
  return s ? `?${s}` : "";
}

/**
 * The selection after choosing a value in a source: the same value again clears it; every widget following it (down a
 * chain) loses its own selection, which was made among records that no longer show.
 * @param {Selection} selection
 * @param {Widget[]} widgets
 * @param {string} key the source
 * @param {unknown} value
 * @returns {{ selection: Selection, changed: string[] }} the new selection and the widgets to read again
 */
export function choose(selection, widgets, key, value) {
  const same = key in selection && JSON.stringify(selection[key]) === JSON.stringify(value);
  /** @type {Selection} */
  const next = { ...selection };
  if (same || value === undefined) delete next[key];
  else next[key] = value;
  const below = downstream(widgets, key);
  for (const k of below) delete next[k];
  return { selection: next, changed: below };
}

/**
 * The link paths from one type to another that the editor offers, shortest first: the type itself (`""`), then one
 * link, then two (the second step through a single link only, as filters allow); links to several types are named
 * `field:type`.
 * @param {Schema} schema
 * @param {string} from
 * @param {string} to
 * @param {boolean} [multiLast] whether the last step may be a multi-link (a grid's rows; a chart's segment needs single links)
 * @returns {{ path: string, labels: string[] }[]}
 */
export function followPaths(schema, from, to, multiLast = true) {
  const types = new Map(schema.entityTypes.map((t) => [t.key, t]));
  /** @type {{ path: string, labels: string[] }[]} */
  const out = from === to ? [{ path: "", labels: [] }] : [];
  /** @param {string} type @returns {{ step: string, to: string, multi: boolean, label: string }[]} */
  const links = (type) =>
    (types.get(type)?.fields ?? []).flatMap((f) => {
      if (f.computed || f.enabled === false || (f.type !== "entity" && f.type !== "multi_entity")) return [];
      const targets = f.targets ?? [];
      return targets.filter((x) => types.has(x)).map((x) => ({ step: targets.length > 1 ? `${f.key}:${x}` : f.key, to: x, multi: f.type === "multi_entity", label: f.label ?? f.key }));
    });
  for (const a of links(from)) {
    if (a.to === to && (multiLast || !a.multi)) out.push({ path: a.step, labels: [a.label] });
    if (a.multi) continue;
    for (const b of links(a.to)) if (b.to === to && (multiLast || !b.multi)) out.push({ path: `${a.step}.${b.step}`, labels: [a.label, b.label] });
  }
  // Every path offered is one the server accepts (the same walk).
  const lookup = fieldLookup(schema);
  return out.filter((p) => {
    const end = walkLinkPath(lookup, from, p.path);
    return end.ok && end.to === to;
  });
}

/**
 * The widgets a widget may follow: sources of the page that can be (not itself, nothing that would close a cycle).
 * @param {Widget[]} widgets the page's widgets, the edited one replaced by its new state
 * @param {string} key the edited widget's key
 * @returns {Widget[]}
 */
export function followCandidates(widgets, key) {
  const below = new Set([key, ...downstream(widgets, key)]);
  return widgets.filter((w) => !below.has(w.key) && isSource(/** @type {any} */ (w)));
}

/** @param {unknown} c */
const isContextCondition = (c) => {
  if (c === null || typeof c !== "object" || Array.isArray(c)) return false;
  const o = /** @type {Record<string, unknown>} */ (c);
  return typeof o.field === "string" && (o.op === "is" || o.op === "contains") && isContextValue(o.value) && Object.keys(o).length === 3;
};

/**
 * Splits the editor's "this record through" condition off a filter: a top-level `path is { context: record }` (or
 * `contains` through a multi-link), alone or in the top `and`. Other placeholders (made through the API) stay in the rest.
 * @param {unknown} filter
 * @returns {{ path: string | null, rest: unknown }}
 */
export function splitContext(filter) {
  const pathOf = (/** @type {any} */ c) => (c.field === "id" ? "" : String(c.field));
  if (isContextCondition(filter)) return { path: pathOf(filter), rest: null };
  const list = filter !== null && typeof filter === "object" && Array.isArray(/** @type {any} */ (filter).and) ? /** @type {unknown[]} */ (/** @type {any} */ (filter).and) : null;
  if (!list || Object.keys(/** @type {object} */ (filter)).length !== 1) return { path: null, rest: filter };
  const at = list.findIndex(isContextCondition);
  if (at < 0) return { path: null, rest: filter };
  const others = list.filter((_, i) => i !== at);
  return { path: pathOf(list[at]), rest: others.length === 0 ? null : others.length === 1 ? others[0] : { and: others } };
}

/**
 * The filter with the "this record through" condition joined in (`path` null: none). `""` compares the record itself.
 * @param {unknown} rest
 * @param {string | null} path
 * @param {boolean} [multi] whether the path ends in a multi-link (`contains`)
 * @returns {unknown}
 */
export function joinContext(rest, path, multi = false) {
  if (path === null) return rest ?? null;
  const cond = { field: path === "" ? "id" : stripHint(path), op: multi ? "contains" : "is", value: { ...RECORD_CONTEXT } };
  if (rest === null || rest === undefined) return cond;
  const list = typeof rest === "object" && Array.isArray(/** @type {any} */ (rest).and) && Object.keys(/** @type {object} */ (rest)).length === 1 ? /** @type {unknown[]} */ (/** @type {any} */ (rest).and) : [rest];
  return { and: [...list, cond] };
}

/**
 * A link path as a condition's field: the last step's type hint dropped (the record's own type says it).
 * @param {string} path
 */
export function stripHint(path) {
  const steps = path.split(".");
  steps[steps.length - 1] = (steps[steps.length - 1] ?? "").split(":")[0] ?? "";
  return steps.join(".");
}
