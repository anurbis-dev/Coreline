// The Filters panel (plan F1, ADR-0048), the pure part: which fields can be sections and of what kind, the default
// sections of a type (the studio setting `ui.filterSections`, else a ranking of the type's fields), the person's own
// list, the values a date or number section offers.

import { TREE_TOP_TYPES as TOP_TYPES, isTreeKey, parseTree, treeKey } from "/shared/filter/tree.ts";
import { resolvePath } from "./field-paths.js";
import { usedFields } from "./project-settings.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./grid-state.js").GridState} GridState
 * @typedef {"day" | "week" | "month" | "year" | { width: number }} Bucket
 * @typedef {{ field: string, bucket?: Bucket }} SectionSpec `field` is a field or a path through single links
 * @typedef {"values" | "date" | "number" | "text" | "tree"} SectionKind
 * @typedef {import("/shared/filter/tree.ts").Tree} Tree
 * @typedef {{ field: Field, path: string, label: string }} TreeLevel a tree level: the field it groups by, top first
 * @typedef {{ key: string, spec: SectionSpec, field: Field, label: string, kind: SectionKind, list: boolean,
 *   tree?: Tree, levels?: TreeLevel[] }} Section
 *   `key`: the field path (a tree key for a tree, ADR-0094), which also keys its ticks in the grid state; `list`: a
 *   multi-value field, ticks match records holding any of the values; `field` of a tree is its top level's
 */

/** Field types whose values a section lists with counts. */
const VALUE_TYPES = new Set(["status", "enum", "entity", "checkbox", "multi_entity", "tags", "multi_enum"]);
/** Multi-value types: a record counts once per value, and ticks match with `contains_any`. */
export const LIST_TYPES = new Set(["multi_entity", "tags", "multi_enum"]);
const DATE_TYPES = new Set(["date", "datetime"]);
const NUMBER_TYPES = new Set(["number", "percent", "duration", "currency"]);
const TEXT_TYPES = new Set(["text", "url", "email"]);

/** How many sections a type without a studio default starts with. */
export const DEFAULT_SECTIONS = 8;

/** Order of a type's own default sections: statuses, links, choices, people and other lists, tags, checkboxes. */
const RANK = { status: 0, entity: 1, enum: 2, multi_entity: 3, multi_enum: 4, tags: 5, checkbox: 6 };

/**
 * What a section on this field does, or null when it cannot be one.
 * @param {Field} field
 * @returns {SectionKind | null}
 */
export function sectionKind(field) {
  if (VALUE_TYPES.has(field.type)) return "values";
  if (DATE_TYPES.has(field.type)) return "date";
  if (NUMBER_TYPES.has(field.type)) return "number";
  if (TEXT_TYPES.has(field.type)) return "text";
  return null;
}

/**
 * A stored section: an object `{ field, bucket? }`, or a field key as page configs held it before paths.
 * @param {unknown} raw
 * @returns {SectionSpec | null}
 */
export function cleanSpec(raw) {
  if (typeof raw === "string" && raw) return { field: raw };
  if (!raw || typeof raw !== "object") return null;
  const o = /** @type {{ field?: unknown, bucket?: unknown }} */ (raw);
  if (typeof o.field !== "string" || !o.field) return null;
  const b = o.bucket;
  if (b === "day" || b === "week" || b === "month" || b === "year") return { field: o.field, bucket: b };
  if (b && typeof b === "object" && Number((/** @type {{ width?: unknown }} */ (b)).width) > 0) return { field: o.field, bucket: { width: Number((/** @type {{ width: unknown }} */ (b)).width) } };
  return { field: o.field };
}

/**
 * Reads a section against the schema; null when its path cannot be followed or its field is no section.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {SectionSpec} spec
 * @returns {Section | null}
 */
export function resolveSection(schema, type, spec) {
  if (isTreeKey(spec.field)) return resolveTree(schema, type, spec.field);
  const path = resolvePath(schema, type.key, spec.field);
  if (!path) return null;
  const kind = sectionKind(path.field);
  if (!kind) return null;
  // A bucket that does not fit the field (a band width on a date, a period on a number) is dropped, not sent.
  const b = spec.bucket;
  if (b !== undefined && !((kind === "date" && typeof b === "string") || (kind === "number" && typeof b === "object"))) spec = { field: spec.field };
  // A date-time is counted in buckets only; without one its section has presets and a range, no value list.
  return { key: spec.field, spec, field: path.field, label: path.label, kind, list: LIST_TYPES.has(path.field.type) };
}

// --- Trees (ADR-0094) ------------------------------------------------------------------------------

/** Single-value field types the top level can group by; every level below the top is a link (shared with the server). */
const TREE_TOP_TYPES = new Set(TOP_TYPES);
/** The separator in a tree's label, top level first: "Episode › Sequence › Shot". */
export const TREE_SEPARATOR_LABEL = " › ";

/**
 * Reads a tree section against the schema; null when a level cannot be followed, is hidden, or cannot be a level.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {string} key
 * @returns {Section | null}
 */
export function resolveTree(schema, type, key) {
  const tree = parseTree(key);
  if (!tree) return null;
  /** @type {TreeLevel[]} */
  const levels = [];
  for (const [i, path] of tree.fields.entries()) {
    const resolved = resolvePath(schema, type.key, path);
    if (!resolved) return null;
    const t = resolved.field.type;
    if (i > 0 ? t !== "entity" : !TREE_TOP_TYPES.has(t)) return null;
    const leaf = i === tree.fields.length - 1;
    // A leaf read as one type ("entity:shot") is named after the type: "Shot", not "Link".
    const linked = leaf && tree.leafType ? schema.entityTypes.find((x) => x.key === tree.leafType) : null;
    if (leaf && tree.leafType && !linked) return null;
    levels.push({ field: resolved.field, path, label: linked ? linked.label : resolved.field.label });
  }
  const top = /** @type {TreeLevel} */ (levels[0]);
  return { key, spec: { field: key }, field: top.field, label: levels.map((l) => l.label).join(TREE_SEPARATOR_LABEL), kind: "tree", list: false, tree, levels };
}

/**
 * The paths a section's counts read: its field, or every level of a tree (the panel's live signal watches them).
 * @param {Section} s
 * @returns {string[]}
 */
export function sectionPaths(s) {
  return s.tree ? s.tree.fields : [s.key];
}

/**
 * @typedef {{ path: string, type: EntityType, label: string }} TreeLeaf a link a tree can end with, read as one type
 * @typedef {{ key: string, field: Field, next: EntityType | null }} TreeParent a field a level above can group by;
 *   `next`: the type a single-target link leads to, so a level can go above it again
 */

/**
 * The links a tree can be built down to: the type's own single links (not system ones), one per target type, so a
 * polymorphic link names the type it is read as ("Link ▸ Shot").
 * @param {Schema} schema
 * @param {EntityType} type
 * @returns {TreeLeaf[]}
 */
export function treeLeaves(schema, type) {
  /** @type {TreeLeaf[]} */
  const out = [];
  for (const f of usedFields(type.fields)) {
    if (f.builtin || f.type !== "entity") continue;
    const targets = f.targets ?? f.settings?.targets ?? [];
    for (const k of targets) {
      const t = schema.entityTypes.find((x) => x.key === k);
      if (t) out.push({ path: targets.length > 1 ? `${f.key}:${k}` : f.key, type: t, label: targets.length > 1 ? `${f.label} ▸ ${t.label}` : f.label });
    }
  }
  return out;
}

/**
 * The fields of a type that a level above it can group by: links, statuses, choices, checkboxes (not system fields).
 * @param {Schema} schema
 * @param {EntityType} type
 * @returns {TreeParent[]}
 */
export function treeParents(schema, type) {
  return usedFields(type.fields)
    .filter((f) => !f.builtin && TREE_TOP_TYPES.has(f.type))
    .map((f) => {
      const targets = f.type === "entity" ? (f.targets ?? f.settings?.targets ?? []) : [];
      const next = targets.length === 1 ? (schema.entityTypes.find((x) => x.key === targets[0]) ?? null) : null;
      return { key: f.key, field: f, next };
    });
}

export { treeKey };

/**
 * The type's own fields that can be sections, in schema order (system fields left out).
 * @param {EntityType} type
 * @returns {Field[]}
 */
export function sectionFields(type) {
  return usedFields(type.fields).filter((f) => sectionKind(f) !== null && !f.builtin);
}

/**
 * The sections a type starts with: the studio's list (`ui.filterSections`, already limited by the server to what
 * the reader can count), or else its value fields ranked.
 * @param {EntityType} type
 * @param {Record<string, unknown[]> | null | undefined} studio
 * @returns {SectionSpec[]}
 */
export function defaultSections(type, studio) {
  const listed = (studio?.[type.key] ?? []).map(cleanSpec).filter((s) => s !== null);
  if (listed.length) return listed;
  const rank = (/** @type {Field} */ f) => RANK[/** @type {keyof typeof RANK} */ (f.type)] ?? 9;
  return sectionFields(type)
    // Query fields are added by hand, not by default: a "latest" section reads every child row (ADR-0070 amendment).
    .filter((f) => sectionKind(f) === "values" && !f.computed)
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f) - rank(b.f) || a.i - b.i)
    .slice(0, DEFAULT_SECTIONS)
    .map((x) => ({ field: x.f.key }));
}

/**
 * The sections shown: the person's list when there is one, else the defaults; those the schema, the project or
 * the reader's permissions no longer allow drop out (and stay saved for pages that allow them).
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {unknown[] | null | undefined} saved
 * @param {Record<string, unknown[]> | null | undefined} studio
 * @returns {Section[]}
 */
export function panelSections(schema, type, saved, studio) {
  const resolve = (/** @type {SectionSpec[]} */ specs) => {
    /** @type {Section[]} */
    const out = [];
    for (const spec of specs) {
      const section = resolveSection(schema, type, spec);
      if (section && !out.some((s) => s.key === section.key)) out.push(section);
    }
    return out;
  };
  if (Array.isArray(saved)) return resolve(saved.map(cleanSpec).filter((s) => s !== null));
  // The studio's list may name only fields this project switched off: then the type's own ranking applies.
  const studioList = resolve(defaultSections(type, studio));
  return studioList.length ? studioList : resolve(defaultSections(type, null));
}

/**
 * The section list after adding one at the end or removing one, from the saved list (not the sections shown, so
 * one switched off in this project stays for the others). The result is always the person's own list.
 * @param {EntityType} type
 * @param {unknown[] | null | undefined} saved
 * @param {Record<string, unknown[]> | null | undefined} studio
 * @param {{ add?: SectionSpec, remove?: string }} change `remove`: a section key (its field path)
 * @returns {SectionSpec[]}
 */
export function changeSections(type, saved, studio, change) {
  const specs = Array.isArray(saved) ? saved.map(cleanSpec).filter((s) => s !== null) : defaultSections(type, studio);
  if (change.add && !specs.some((s) => s.field === change.add?.field)) specs.push(change.add);
  return change.remove ? specs.filter((s) => s.field !== change.remove) : specs;
}

// --- Range values -------------------------------------------------------------------------------

/**
 * Date presets, each a condition of the filter language (relative dates resolve in the reader's time zone).
 * "Overdue" is "before today"; whether a status counts as finished is the studio's business, so it is not added here.
 */
export const DATE_PRESETS = /** @type {const} */ (["overdue", "today", "this_week", "next_7", "last_7", "none"]);

/**
 * A ticked value of a date, number or text section: a preset, a range or a search text. Values of value sections
 * are the field's own values.
 * @typedef {{ preset: (typeof DATE_PRESETS)[number] } | { range: { gte?: unknown, lte?: unknown, lt?: unknown } } | { contains: string }} RangeValue
 */

/**
 * The condition a range value stands for, or null when it is not one.
 * @param {string} field
 * @param {unknown} value
 * @returns {object | null}
 */
export function rangeCondition(field, value) {
  if (!value || typeof value !== "object") return null;
  const v = /** @type {Record<string, any>} */ (value);
  if (typeof v.preset === "string") {
    switch (v.preset) {
      case "overdue":
        return { field, op: "lt", value: { unit: "day" } };
      case "today":
        return { field, op: "in_calendar", value: { unit: "day" } };
      case "this_week":
        return { field, op: "in_calendar", value: { unit: "week" } };
      case "next_7":
        return { field, op: "in_next", value: { n: 7, unit: "day" } };
      case "last_7":
        return { field, op: "in_last", value: { n: 7, unit: "day" } };
      case "none":
        return { field, op: "is_null" };
      default:
        return null;
    }
  }
  if (v.range && typeof v.range === "object") {
    const parts = [];
    for (const op of ["gte", "lte", "lt"]) if (v.range[op] !== undefined && v.range[op] !== null && v.range[op] !== "") parts.push({ field, op, value: v.range[op] });
    if (!parts.length) return null;
    return parts.length === 1 ? /** @type {object} */ (parts[0]) : { and: parts };
  }
  if (typeof v.contains === "string" && v.contains.trim()) return { field, op: "contains", value: v.contains.trim() };
  return null;
}

/**
 * The range one bucket group stands for: a date period ("YYYY-MM-DD", the period's first day) or a number band.
 * @param {unknown} value the group's value
 * @param {Bucket} bucket
 * @param {string} [fieldType] "datetime" gives instants with an exclusive end; dates give whole days
 * @returns {RangeValue | null}
 */
export function bucketRange(value, bucket, fieldType = "date") {
  if (value === null || value === undefined) return null;
  if (typeof bucket === "object") {
    const n = Number(value);
    return Number.isFinite(n) ? { range: { gte: n, lt: n + bucket.width } } : null;
  }
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const [y, m, d] = value.slice(0, 10).split("-").map(Number);
  // Date-times: the period runs from its first local midnight up to the next period's, exclusive (ADR-0048), as
  // instants; the server counted them in the same time zone the browser is in.
  if (fieldType === "datetime") {
    const start = new Date(/** @type {number} */ (y), /** @type {number} */ (m) - 1, d);
    const next = new Date(start);
    if (bucket === "day") next.setDate(next.getDate() + 1);
    else if (bucket === "week") next.setDate(next.getDate() + 7);
    else if (bucket === "month") next.setMonth(next.getMonth() + 1);
    else next.setFullYear(next.getFullYear() + 1);
    return { range: { gte: start.toISOString(), lt: next.toISOString() } };
  }
  const start = new Date(Date.UTC(/** @type {number} */ (y), /** @type {number} */ (m) - 1, d));
  const end = new Date(start);
  if (bucket === "week") end.setUTCDate(end.getUTCDate() + 6);
  else if (bucket === "month") end.setUTCMonth(end.getUTCMonth() + 1, 0);
  else if (bucket === "year") end.setUTCFullYear(end.getUTCFullYear(), 11, 31);
  const day = (/** @type {Date} */ x) => x.toISOString().slice(0, 10);
  return { range: { gte: day(start), lte: day(end) } };
}

// --- Live counts ----------------------------------------------------------------------------------

/** Paths one `aggregates` subscription may name (the server's limit, ADR-0048). */
export const MAX_WATCH_PATHS = 40;

/**
 * The field paths through links a filter tree uses (`entity:shot.sequence.status`), each once.
 * @param {unknown} filter
 * @returns {string[]}
 */
export function filterPaths(filter) {
  /** @type {Set<string>} */
  const out = new Set();
  const walk = (/** @type {any} */ f) => {
    if (!f || typeof f !== "object") return;
    if (Array.isArray(f)) return f.forEach(walk);
    if (typeof f.field === "string" && f.field.includes(".")) out.add(f.field);
    for (const k of ["and", "or", "not"]) if (f[k]) walk(f[k]);
  };
  walk(filter);
  return [...out];
}

/**
 * The panel's own subscription (ADR-0048 `aggregates_stale`): an empty view (no record has id 0) that asks to be
 * told when a record its counts depend on changes: of the type, or of a type reached through the sections' paths or
 * the paths of the filter the counts run under. Sorted and capped, so the same panel asks the same thing.
 * @param {string} typeKey
 * @param {string[]} sectionKeys the sections' field paths
 * @param {unknown} filter the counts' full filter (ticks, advanced conditions, the page's own condition)
 * @param {boolean} [typeOnly] the server refused the paths: watch the type alone
 * @returns {{ type: string, filter: object, aggregates: { paths?: string[] } }}
 */
export function watchSpec(typeKey, sectionKeys, filter, typeOnly = false) {
  const paths = typeOnly ? [] : [...new Set([...sectionKeys.filter((k) => k.includes(".")), ...filterPaths(filter)])].sort().slice(0, MAX_WATCH_PATHS);
  return { type: typeKey, filter: { field: "id", op: "is", value: 0 }, aggregates: paths.length ? { paths } : {} };
}
