// How one person sees an entity type's page (ADR-0034): view mode, columns (order, width, pin, shown), column formats,
// grouping, card fields, panel widths. Kept per type and person in this browser (lib/personal-storage.js). Pure apart
// from load and save, so it is tested without a browser. A saved value is always reconciled with the schema: gone
// fields drop out, new ones appear hidden.

import { readPersonal, writePersonal } from "./personal-storage.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {"table" | "cards" | "list"} ViewMode
 * @typedef {{ key: string, width: number, pinned: boolean, visible: boolean }} ColumnConfig
 * @typedef {{ wrap?: boolean, bg?: string, text?: string }} ColumnFormat
 * @typedef {{ field: string, dir: "asc" | "desc" }} GroupRule
 * @typedef {{ viewMode: ViewMode, columns: ColumnConfig[], formats: Record<string, ColumnFormat>, group: GroupRule[],
 *   collapsed: Record<string, boolean>, cardFields: string[], inspector: boolean, inspectorWidth: number, listWidth: number }} PageConfig
 */

export const VIEW_MODES = /** @type {const} */ (["table", "cards", "list"]);
export const INDEX_WIDTH = 44;
export const MIN_COLUMN_WIDTH = 44;

/** Default widths by field type, in pixels. @type {Record<string, number>} */
const WIDTHS = { thumbnail: 92, checkbox: 64, number: 84, percent: 84, duration: 84, currency: 100, timecode: 110, date: 110, datetime: 150, status: 130, enum: 110, color: 100, longtext: 240, multi_entity: 170, tags: 140, multi_enum: 140, file: 64, image: 64, entity: 150 };
const HIDDEN_BY_DEFAULT = new Set(["longtext", "file", "image"]);

/**
 * @param {Field} field
 * @param {boolean} display whether it is the type's display field
 */
export function defaultWidth(field, display) {
  return display ? 190 : (WIDTHS[field.type] ?? 130);
}

/**
 * The configuration for a type nobody has changed yet.
 * @param {Field[]} fields every field a column can show, the thumbnail pseudo-field included
 * @param {string | null} displayField
 * @param {{ phone?: boolean }} [options]
 * @returns {PageConfig}
 */
export function defaultConfig(fields, displayField, options = {}) {
  const shown = (/** @type {Field} */ f) => f.key === displayField || f.type === "thumbnail" || (!f.builtin && !HIDDEN_BY_DEFAULT.has(f.type));
  const first = fields.filter((f) => f.type === "thumbnail" || f.key === displayField);
  // The thumbnail, then the display field, then everything else in schema order.
  const ordered = [...first.sort((a) => (a.type === "thumbnail" ? -1 : 1)), ...fields.filter((f) => !first.includes(f))];
  const columns = ordered.map((f) => ({ key: f.key, width: defaultWidth(f, f.key === displayField), pinned: first.includes(f), visible: shown(f) }));
  return {
    viewMode: options.phone ? "list" : "table",
    columns,
    formats: {},
    group: [],
    collapsed: {},
    cardFields: fields.filter((f) => shown(f) && f.key !== displayField && f.type !== "thumbnail" && f.type !== "longtext").slice(0, 4).map((f) => f.key),
    inspector: true,
    inspectorWidth: 360,
    listWidth: 340,
  };
}

/**
 * Makes a stored value fit today's schema.
 * @param {unknown} saved
 * @param {Field[]} fields
 * @param {string | null} displayField
 * @param {{ phone?: boolean }} [options]
 * @returns {PageConfig}
 */
export function normalizeConfig(saved, fields, displayField, options = {}) {
  const base = defaultConfig(fields, displayField, options);
  if (!saved || typeof saved !== "object") return base;
  const raw = /** @type {Partial<PageConfig>} */ (saved);
  const known = new Map(fields.map((f) => [f.key, f]));
  /** @type {ColumnConfig[]} */
  const columns = [];
  const seen = new Set();
  for (const c of Array.isArray(raw.columns) ? raw.columns : []) {
    if (!c || !known.has(c.key) || seen.has(c.key)) continue;
    seen.add(c.key);
    columns.push({ key: c.key, width: Math.max(MIN_COLUMN_WIDTH, Number(c.width) || 130), pinned: Boolean(c.pinned), visible: Boolean(c.visible) });
  }
  // Fields added to the schema since: available, not shown until chosen.
  for (const c of base.columns) if (!seen.has(c.key)) columns.push({ ...c, visible: false, pinned: false });
  return {
    viewMode: VIEW_MODES.includes(/** @type {ViewMode} */ (raw.viewMode)) ? /** @type {ViewMode} */ (raw.viewMode) : base.viewMode,
    columns: columns.length ? columns : base.columns,
    formats: raw.formats && typeof raw.formats === "object" ? raw.formats : {},
    group: Array.isArray(raw.group) ? raw.group.filter((g) => known.has(g?.field)).map((g) => ({ field: g.field, dir: g.dir === "desc" ? "desc" : "asc" })) : [],
    collapsed: raw.collapsed && typeof raw.collapsed === "object" ? raw.collapsed : {},
    cardFields: Array.isArray(raw.cardFields) ? raw.cardFields.filter((k) => known.has(k)) : base.cardFields,
    inspector: raw.inspector === undefined ? base.inspector : Boolean(raw.inspector),
    inspectorWidth: Number(raw.inspectorWidth) || base.inspectorWidth,
    listWidth: Number(raw.listWidth) || base.listWidth,
  };
}

/**
 * The columns drawn, pinned ones first.
 * @param {PageConfig} config
 */
export function visibleColumns(config) {
  const shown = config.columns.filter((c) => c.visible);
  return [...shown.filter((c) => c.pinned), ...shown.filter((c) => !c.pinned)];
}

/**
 * Left offsets of pinned columns, after the row number column.
 * @param {ColumnConfig[]} columns the drawn columns
 * @returns {Map<string, number>}
 */
export function pinnedOffsets(columns) {
  const offsets = new Map();
  let left = INDEX_WIDTH;
  for (const c of columns) {
    if (!c.pinned) break;
    offsets.set(c.key, left);
    left += c.width;
  }
  return offsets;
}

/**
 * Moves a column to where another one is.
 * @param {ColumnConfig[]} columns
 * @param {string} key
 * @param {string} toKey
 * @returns {ColumnConfig[]}
 */
export function moveColumn(columns, key, toKey) {
  const from = columns.findIndex((c) => c.key === key);
  const to = columns.findIndex((c) => c.key === toKey);
  if (from === -1 || to === -1 || from === to) return columns;
  const next = [...columns];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, /** @type {ColumnConfig} */ (moved));
  return next;
}

/** @param {string} typeKey */
const storageKey = (typeKey) => `coreline-page-${typeKey}`;

/**
 * @param {string} typeKey
 * @param {Field[]} fields
 * @param {string | null} displayField
 * @param {{ phone?: boolean }} [options]
 */
export function loadConfig(typeKey, fields, displayField, options) {
  return normalizeConfig(readStored(typeKey), fields, displayField, options);
}

/**
 * The stored value for a type, as parsed JSON, or null.
 * @param {string} typeKey
 * @returns {any}
 */
function readStored(typeKey) {
  try {
    return JSON.parse(readPersonal(storageKey(typeKey)) ?? "null");
  } catch {
    return null;
  }
}

/**
 * The columns to store: the page's, plus stored ones this page does not offer, each after the column it followed. A
 * page in a project that switched a field off (ADR-0031), or a project page without the project column, then keeps
 * the person's choice for the pages that do offer that field.
 * @param {unknown} stored the columns stored before
 * @param {ColumnConfig[]} columns the page's columns
 * @returns {ColumnConfig[]}
 */
export function keepUnofferedColumns(stored, columns) {
  if (!Array.isArray(stored)) return columns;
  const offered = new Set(columns.map((c) => c.key));
  const out = [...columns];
  /** @type {string | null} */
  let previous = null;
  for (const c of stored) {
    if (!c || typeof c.key !== "string") continue;
    if (!offered.has(c.key) && !out.some((x) => x.key === c.key)) {
      const at = previous === null ? 0 : out.findIndex((x) => x.key === previous) + 1;
      out.splice(at, 0, c);
    }
    previous = c.key;
  }
  return out;
}

/**
 * @param {string} typeKey
 * @param {PageConfig} config
 */
export function saveConfig(typeKey, config) {
  writePersonal(storageKey(typeKey), JSON.stringify(configToStore(readStored(typeKey), config)));
}

/**
 * What to store for a page's settings: the page's own, plus what the stored value says about fields this page does not
 * offer (switched off in its project, ADR-0031, or the project column): their columns, their card fields, and a
 * grouping by them while the grouping by offered fields is unchanged here. Otherwise those choices would be lost for
 * the pages that do offer the fields.
 * @param {any} stored the value stored before, parsed
 * @param {PageConfig} config the page's settings; its columns list every field it offers
 * @returns {PageConfig}
 */
export function configToStore(stored, config) {
  const offered = new Set(config.columns.map((c) => c.key));
  const isRule = (/** @type {any} */ g) => Boolean(g) && typeof g.field === "string";
  /** @type {GroupRule[]} */
  const storedGroup = Array.isArray(stored?.group) ? stored.group.filter(isRule) : [];
  const sameHere = JSON.stringify(storedGroup.filter((g) => offered.has(g.field)).map((g) => [g.field, g.dir])) === JSON.stringify(config.group.map((g) => [g.field, g.dir]));
  /** @type {string[]} */
  const storedCards = Array.isArray(stored?.cardFields) ? stored.cardFields.filter((/** @type {unknown} */ k) => typeof k === "string") : [];
  /** @type {string[]} */
  const cardFields = [...config.cardFields];
  storedCards.forEach((k, i) => {
    if (offered.has(k) || cardFields.includes(k)) return;
    const before = storedCards[i - 1];
    const at = before === undefined ? 0 : cardFields.indexOf(before) + 1;
    cardFields.splice(at, 0, k);
  });
  return {
    ...config,
    columns: keepUnofferedColumns(stored?.columns, config.columns),
    group: sameHere ? storedGroup.map((g) => ({ field: g.field, dir: g.dir === "desc" ? "desc" : "asc" })) : config.group,
    cardFields,
  };
}
