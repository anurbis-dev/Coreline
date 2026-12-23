// How one person sees an entity type's page (ADR-0034): view mode, columns (order, width, pin, shown), column formats,
// grouping, card fields, panel widths. Kept per type and person in this browser (lib/personal-storage.js). Pure apart
// from load and save, so it is tested without a browser. A saved value is always reconciled with the schema: gone
// fields drop out, new ones appear hidden.

import { cleanSpec } from "./filter-panel.js";
import { cleanSummaries, groupKey } from "./summaries.js";
import { readPersonal, writePersonal } from "./personal-storage.js";
import { normalizeBoard } from "./board.js";
import { cleanHighlights } from "./highlights.js";

/**
 * Stored sections, cleaned: bad entries dropped, one per field.
 * @param {unknown[]} raw
 */
function cleanSections(raw) {
  /** @type {import("./filter-panel.js").SectionSpec[]} */
  const out = [];
  for (const r of raw) {
    const spec = cleanSpec(r);
    if (spec && !out.some((s) => s.field === spec.field)) out.push(spec);
  }
  return out;
}

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {"table" | "cards" | "list" | "board"} ViewMode
 * @typedef {"compact" | "comfortable" | "media"} Density
 * @typedef {{ phone?: boolean, widthOf?: (field: Field) => number | undefined, pathField?: (key: string) => Field | undefined }} ConfigOptions
 *   `widthOf` gives a field's default width when it depends on the schema (a status column as wide as its longest
 *   label); `pathField` reads a column key that is a path through links (plan F2, ADR-0020): such columns are kept
 *   while the path can be followed
 * @typedef {{ key: string, width: number, pinned: boolean, visible: boolean }} ColumnConfig
 * @typedef {{ wrap?: boolean, bg?: string, text?: string }} ColumnFormat
 * @typedef {{ field: string, dir: "asc" | "desc" }} GroupRule
 * @typedef {{ viewMode: ViewMode, columns: ColumnConfig[], formats: Record<string, ColumnFormat>, group: GroupRule[],
 *   collapsed: Record<string, boolean>, cardFields: string[], inspector: boolean, inspectorWidth: number, listWidth: number,
 *   density: Density, version: number, filters: boolean, filterSections: import("./filter-panel.js").SectionSpec[] | null,
 *   summaries: Record<string, import("./summaries.js").Summary>, fromView: number | null, fromDefault: boolean, stepFields: string[] | null,
 *   gantt: boolean, ganttDay: number, ganttShift: boolean | "push", ganttWidth: number, ganttWorkdays: boolean, ganttCritical: boolean, ganttBaseline: Record<string, number>, board: import("./board.js").BoardConfig,
 *   highlights: import("./highlights.js").HighlightRule[] }}
 *   PageConfig `summaries`: a column's summary in the footer row and the group headers (plan F3), by column key;
 *   `fromView`: the saved view this layout was last taken from (ADR-0021), so a page opened from that view again keeps
 *   its unsaved changes; `fromDefault`: the layout is the reader's default view as the page applied it, not one they
 *   made (ADR-0065), so the page keeps following their default until they change something; `stepFields`: the task fields a step column's cells show (plan B2), null for the status;
 *   `gantt`, `ganttDay`, `ganttShift`, `ganttWidth`: the tasks page's Gantt panel (plan B4) is open, its day width, whether a
 *   move takes the tasks waiting along, its width; `ganttWorkdays`: moves count working days (ADR-0071, on by default);
 *   `ganttCritical`: the critical path is highlighted (ADR-0075)
 *   `ganttBaseline`: the baseline drawn under the bars (ADR-0082), by project id (`all` for a task type with no project);
 *   the page config is per entity type, and a baseline belongs to one project
 *   `board`: the board view's column and lane fields and its collapsed columns (ADR-0073)
 *   `highlights`: conditional formatting, rules "filter → colour" for the row or a cell, in order (ADR-0089)
 *   `filters`: the Filters panel is docked on the right, in the inspector's place (plan F1); `filterSections`: the
 *   person's own section list, null for the type's defaults (lib/filter-panel.js)
 */

export const VIEW_MODES = /** @type {const} */ (["table", "cards", "list", "board"]);

/**
 * Row densities of the table (plan A2): compact for work with a mouse, comfortable with a second line, media with
 * large thumbnails. Row heights in pixels, and the thumbnail column's width for each.
 */
export const DENSITIES = /** @type {const} */ (["compact", "comfortable", "media"]);
export const DENSITY_ROWS = /** @type {const} */ ({ compact: 32, comfortable: 40, media: 56 });
// The thumbnail's CSS width (app.css, `.ct-table .ct-thumbnail`) plus the cell's padding.
const THUMBNAIL_WIDTHS = /** @type {const} */ ({ compact: 62, comfortable: 76, media: 102 });

/**
 * The thumbnail column's width in a density: it follows the row height, not a width set by hand.
 * @param {Density} density
 */
export const thumbnailWidth = (density) => THUMBNAIL_WIDTHS[density];

/**
 * The version of the stored shape. 2: densities, and default widths that fit choice labels and the header; a
 * column still at its old default width gets its new default once.
 */
export const CONFIG_VERSION = 2;
export const INDEX_WIDTH = 44;
export const MIN_COLUMN_WIDTH = 44;

/** Default widths by field type, in pixels. @type {Record<string, number>} */
const WIDTHS = { thumbnail: 92, checkbox: 64, number: 84, percent: 84, duration: 84, currency: 100, timecode: 110, date: 110, datetime: 150, status: 130, enum: 110, color: 100, longtext: 240, multi_entity: 170, tags: 140, multi_enum: 140, file: 64, image: 64, entity: 150 };
const HIDDEN_BY_DEFAULT = new Set(["step_tasks", "rollup", "longtext", "file", "image"]);

/**
 * @param {Field} field
 * @param {boolean} display whether it is the type's display field
 * @param {ConfigOptions} [options]
 */
export function defaultWidth(field, display, options = {}) {
  if (display) return 190;
  const base = options.widthOf?.(field) ?? WIDTHS[field.type] ?? 130;
  // Wide enough for the header too ("Frame count" over a number column), within reason.
  return field.type === "thumbnail" ? base : Math.max(base, Math.min(200, Math.ceil(field.label.length * 7) + 28));
}

/**
 * The default width before CONFIG_VERSION 2, to tell a stored width nobody chose from one set by hand.
 * @param {Field} field
 * @param {boolean} display
 */
const oldDefaultWidth = (field, display) => (display ? 190 : (WIDTHS[field.type] ?? 130));

/**
 * A choice column wide enough for its longest label as a chip, so "Pending review" is not cut: about 7 px per
 * character at the table's text size (on the safe side for a proportional font), plus the chip's padding and arrow and the cell's padding.
 * @param {string[]} labels
 * @returns {number}
 */
export function choiceWidth(labels) {
  const longest = labels.reduce((n, l) => Math.max(n, l.length), 0);
  return Math.min(240, Math.max(96, Math.ceil(longest * 7) + 48));
}

/**
 * The configuration for a type nobody has changed yet.
 * @param {Field[]} fields every field a column can show, the thumbnail pseudo-field included
 * @param {string | null} displayField
 * @param {ConfigOptions} [options]
 * @returns {PageConfig}
 */
export function defaultConfig(fields, displayField, options = {}) {
  const shown = (/** @type {Field} */ f) => f.key === displayField || f.type === "thumbnail" || (!f.builtin && !HIDDEN_BY_DEFAULT.has(f.type));
  const first = fields.filter((f) => f.type === "thumbnail" || f.key === displayField);
  // The thumbnail, then the display field, then everything else in schema order.
  const ordered = [...first.sort((a) => (a.type === "thumbnail" ? -1 : 1)), ...fields.filter((f) => !first.includes(f))];
  const columns = ordered.map((f) => ({ key: f.key, width: defaultWidth(f, f.key === displayField, options), pinned: first.includes(f), visible: shown(f) }));
  return {
    viewMode: options.phone ? "list" : "table",
    columns,
    formats: {},
    highlights: [],
    group: [],
    collapsed: {},
    cardFields: fields.filter((f) => shown(f) && f.key !== displayField && f.type !== "thumbnail" && f.type !== "longtext").slice(0, 4).map((f) => f.key),
    inspector: true,
    inspectorWidth: 360,
    listWidth: 340,
    density: "compact",
    version: CONFIG_VERSION,
    filters: false,
    filterSections: null,
    summaries: {},
    fromView: null,
    fromDefault: false,
    stepFields: null,
    gantt: false,
    ganttDay: 16,
    ganttShift: false,
    ganttWidth: 560,
    ganttWorkdays: true,
    ganttCritical: false,
    ganttBaseline: {},
    board: { field: null, lanes: null, collapsed: [], collapsedLanes: [], showEmptyLanes: false },
  };
}

/**
 * Makes a stored value fit today's schema.
 * @param {unknown} saved
 * @param {Field[]} fields
 * @param {string | null} displayField
 * @param {ConfigOptions} [options]
 * @returns {PageConfig}
 */
export function normalizeConfig(saved, fields, displayField, options = {}) {
  const base = defaultConfig(fields, displayField, options);
  if (!saved || typeof saved !== "object") return base;
  const raw = /** @type {Partial<PageConfig>} */ (saved);
  const own = new Map(fields.map((f) => [f.key, f]));
  // A key with a dot is a path through links: known while the reader can follow it.
  const known = {
    get: (/** @type {string} */ k) => own.get(k) ?? (typeof k === "string" && k.includes(".") ? options.pathField?.(k) : undefined),
    has: (/** @type {string} */ k) => known.get(k) !== undefined,
  };
  /** @type {ColumnConfig[]} */
  const columns = [];
  const seen = new Set();
  const older = raw.version !== CONFIG_VERSION;
  for (const c of Array.isArray(raw.columns) ? raw.columns : []) {
    if (!c || !known.has(c.key) || seen.has(c.key)) continue;
    seen.add(c.key);
    const field = /** @type {Field} */ (known.get(c.key));
    let width = Math.max(MIN_COLUMN_WIDTH, Number(c.width) || 130);
    const display = field.key === displayField;
    if (older && width === oldDefaultWidth(field, display)) width = defaultWidth(field, display, options);
    columns.push({ key: c.key, width, pinned: Boolean(c.pinned), visible: Boolean(c.visible) });
  }
  // Fields added to the schema since: available, not shown until chosen.
  for (const c of base.columns) if (!seen.has(c.key)) columns.push({ ...c, visible: false, pinned: false });
  return {
    viewMode: VIEW_MODES.includes(/** @type {ViewMode} */ (raw.viewMode)) ? /** @type {ViewMode} */ (raw.viewMode) : base.viewMode,
    columns: columns.length ? columns : base.columns,
    formats: raw.formats && typeof raw.formats === "object" ? raw.formats : {},
    highlights: cleanHighlights(raw.highlights, (k) => known.has(k)),
    group: Array.isArray(raw.group) ? raw.group.filter((g) => known.has(g?.field)).map((g) => ({ field: g.field, dir: g.dir === "desc" ? "desc" : "asc" })) : [],
    collapsed: raw.collapsed && typeof raw.collapsed === "object" ? migrateCollapsed(raw.collapsed) : {},
    cardFields: Array.isArray(raw.cardFields) ? raw.cardFields.filter((k) => known.has(k)) : base.cardFields,
    inspector: raw.inspector === undefined ? base.inspector : Boolean(raw.inspector),
    inspectorWidth: Number(raw.inspectorWidth) || base.inspectorWidth,
    listWidth: Number(raw.listWidth) || base.listWidth,
    density: DENSITIES.includes(/** @type {Density} */ (raw.density)) ? /** @type {Density} */ (raw.density) : base.density,
    version: CONFIG_VERSION,
    filters: Boolean(raw.filters),
    // Sections are `{ field, bucket? }` (ADR-0048); a field key stored before paths reads as `{ field }`.
    filterSections: Array.isArray(raw.filterSections) ? cleanSections(raw.filterSections) : null,
    summaries: cleanSummaries(raw.summaries),
    fromView: Number.isInteger(raw.fromView) && Number(raw.fromView) > 0 ? Number(raw.fromView) : null,
    fromDefault: raw.fromDefault === true,
    gantt: Boolean(raw.gantt),
    ganttDay: [4, 8, 16, 28, 44].includes(Number(raw.ganttDay)) ? Number(raw.ganttDay) : 16,
    // true keeps the waiting tasks' gaps; "push" moves them only as far as their links need (ADR-0075).
    ganttShift: raw.ganttShift === "push" ? "push" : Boolean(raw.ganttShift),
    ganttWidth: Number(raw.ganttWidth) || 560,
    ganttWorkdays: raw.ganttWorkdays !== false,
    ganttCritical: raw.ganttCritical === true,
    ganttBaseline: baselineChoices(raw.ganttBaseline),
    board: normalizeBoard(raw.board, fields),
    stepFields: Array.isArray(raw.stepFields) && raw.stepFields.every((k) => typeof k === "string") && raw.stepFields.length ? raw.stepFields : null,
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
 * @param {ConfigOptions} [options]
 */
export function loadConfig(typeKey, fields, displayField, options) {
  return normalizeConfig(readStored(typeKey), fields, displayField, options);
}

/**
 * Whether the person has a layout of their own stored for a type: then a default view (ADR-0065) does not replace it.
 * @param {string} typeKey
 */
export function hasStoredConfig(typeKey) {
  return isOwnLayout(readStored(typeKey));
}

/**
 * Whether a stored layout is the person's own: a layout that is only their default view as the page applied it is not.
 * @param {unknown} stored the stored value, parsed
 */
export function isOwnLayout(stored) {
  return typeof stored === "object" && stored !== null && /** @type {{ fromDefault?: unknown }} */ (stored).fromDefault !== true;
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
  // Columns this page does not offer could not be moved to the new default widths here: the stored value keeps its
  // older version until a page that offers them saves it.
  const unoffered = Array.isArray(stored?.columns) && stored.columns.some((/** @type {any} */ c) => c && !offered.has(c.key));
  const older = stored && typeof stored === "object" && stored.version !== CONFIG_VERSION;
  return {
    ...config,
    version: unoffered && older ? (typeof stored.version === "number" ? stored.version : 1) : config.version,
    columns: keepUnofferedColumns(stored?.columns, config.columns),
    group: sameHere ? storedGroup.map((g) => ({ field: g.field, dir: g.dir === "desc" ? "desc" : "asc" })) : config.group,
    cardFields,
  };
}

/**
 * Collapsed group paths saved before group keys were `groupKey`s (links were their JSON, now `type:id`), rewritten so
 * the groups stay collapsed; a path that cannot be read stays as it is and simply matches no group.
 * @param {Record<string, boolean>} collapsed
 * @returns {Record<string, boolean>}
 */
export function migrateCollapsed(collapsed) {
  /** @type {Record<string, boolean>} */
  const out = {};
  for (const [path, value] of Object.entries(collapsed)) {
    const next = path.replace(/=([[{].*?[\]}])(?=\/[^/=]+=|$)/g, (whole, json) => {
      try {
        return `=${groupKey(JSON.parse(json))}`;
      } catch {
        return whole;
      }
    });
    out[next] = value;
  }
  return out;
}

/** Most projects a page config remembers a baseline for (ADR-0082). */
const MAX_BASELINE_CHOICES = 100;

/**
 * The baselines chosen per project, as stored (ADR-0082): ids by project key; anything else is dropped.
 * @param {unknown} raw
 * @returns {Record<string, number>}
 */
export function baselineChoices(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  /** @type {Record<string, number>} */
  const out = {};
  const entries = Object.entries(raw).filter(([k, v]) => /^(all|[1-9]\d{0,15})$/.test(k) && Number.isSafeInteger(v) && v > 0);
  for (const [k, v] of entries.slice(-MAX_BASELINE_CHOICES)) out[k] = v;
  return out;
}
