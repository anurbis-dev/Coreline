// The widget editor (ADR-0074, PR 3), the pure part: a chart widget as the editor's choices, those choices fitted to
// a display and a type's fields, what is still missing, and the widget the choices make. Widgets are built in the
// shapes the server checks (`isChart`), so a saved widget always loads.

import { chartShape, groupFields, measureFields } from "./charts.js";
import { joinContext, splitContext } from "./linked-widgets.js";
import { followsRecord, MAX_ACTIVITY_LIMIT, walkLinkPath } from "/shared/widgets.ts";
import { embedTemplateProblem } from "/shared/embed.ts";
import { gridBodyOf, gridChoicesOf } from "./grid-widget.js";
import { kindsOf, showOf } from "./page-widgets.js";

/**
 * @typedef {import("./overview.js").Widget} Widget
 * @typedef {import("./charts.js").ChartField} ChartField
 * @typedef {{ field: string, bucket: string | null }} Grouping
 * @typedef {"any" | "category" | "date"} GroupKind
 * @typedef {{ kind: GroupKind, required: boolean }} GroupLevel
 * @typedef {{
 *   display: string, type: string, title: string, groups: Grouping[], op: string, measure: string | null,
 *   filter: unknown, options: Record<string, any>, done: { field: string | null, values: unknown[] },
 *   view: number | null, rows: number, text: string, weeks: number, start: number, group: number | null,
 *   source: "here" | "view", grid: import("./grid-widget.js").GridChoices | null,
 *   url: string, fields: string[], activity: ActivityChoices
 * }} EditorState
 *   `view` and `rows`: a saved view's grid (PR 4); `text`: a note's markdown; `weeks`, `start` (weeks from this one)
 *   and `group`: a workload heatmap; `source`: where a grid's rows come from (ADR-0103 slice 2: set up here, or a
 *   saved view), `grid`: the in-place settings (null until the editor fills them for the type).
 *   Slice 4 of ADR-0103: `url`, a web page's address template; `fields`, a record's fields widget's fields; `activity`,
 *   an activity feed's filter. A strip of media uses `type`, `filter` and `rows`.
 * @typedef {{ types: string[], kinds: string[], related: boolean, limit: number }} ActivityChoices
 */

/** The chart displays the editor makes: every chart of ADR-0074. */
export const CHART_DISPLAYS = /** @type {const} */ (["bar", "pie", "line", "kpi", "pivot", "burnup", "burndown"]);
/** Widgets that are not charts (PR 4), each with its own settings: a saved view's rows, a text note. */
export const OTHER_DISPLAYS = /** @type {const} */ (["grid", "strip", "fields", "activity", "web", "workload", "note"]);
/** Pictures a strip shows unless set; events an activity widget shows unless set. */
export const STRIP_ROWS = 12;
export const ACTIVITY_ROWS = 20;
/** Fields a record's fields widget shows at most (the server's limit). */
export const MAX_RECORD_FIELDS = 30;
/** A heatmap's weeks unless set, the choices offered, and its start's range (weeks from this one). */
export const HEAT_WEEKS = 8;
export const HEAT_WEEK_CHOICES = /** @type {const} */ ([4, 8, 12, 26]);
export const HEAT_STARTS = /** @type {const} */ ([-4, -2, -1, 0, 1, 2, 4]);
/** Every display the editor makes, in the order it offers them. */
export const EDITOR_DISPLAYS = /** @type {const} */ ([...CHART_DISPLAYS, ...OTHER_DISPLAYS]);
/** Rows a grid widget shows unless set, and at most (the server's `view` read). */
export const VIEW_ROWS = 25;
export const MAX_VIEW_ROWS = 50;
/** A note's longest text (the server's limit on `options.text`). */
export const NOTE_MAX = 4000;

/** The settings of the widgets that are not charts, as a new widget starts. */
const OTHER_DEFAULTS = {
  view: null,
  rows: VIEW_ROWS,
  text: "",
  weeks: HEAT_WEEKS,
  start: 0,
  group: null,
  source: /** @type {"here" | "view"} */ ("here"),
  grid: null,
  url: "",
  fields: /** @type {string[]} */ ([]),
  activity: { types: /** @type {string[]} */ ([]), kinds: kindsOf(undefined), related: true, limit: ACTIVITY_ROWS },
};

/**
 * Whether a display is a chart (an aggregate read with groupings and a measure).
 * @param {string} display
 */
export function isChartDisplay(display) {
  return /** @type {readonly string[]} */ (CHART_DISPLAYS).includes(display);
}
export const EDITOR_OPS = /** @type {const} */ (["count", "sum", "avg", "min", "max"]);
export const EDITOR_BUCKETS = /** @type {const} */ (["day", "week", "month", "year"]);
/** Groups a chart reads at most (the aggregate's own limit per level). */
export const GROUP_LIMIT = 1000;
/** Values whose colour the editor offers to change. */
export const COLOR_VALUES = 20;

const DATES = new Set(["date", "datetime"]);
const DONE_TYPES = new Set(["status", "enum", "checkbox"]);
/** The key a chart's measure is read under, and the burn chart's share of done records. */
const MEASURE_KEY = "m";
const DONE_KEY = "done";

/**
 * The groupings a display takes, in order: what kind of field each is, and whether it must be set.
 * @param {string} display
 * @returns {GroupLevel[]}
 */
export function groupLevels(display) {
  switch (display) {
    case "bar":
      return [
        { kind: "any", required: true },
        { kind: "any", required: false },
      ];
    case "pie":
      return [{ kind: "category", required: true }];
    case "line":
      return [
        { kind: "date", required: true },
        { kind: "category", required: false },
      ];
    case "kpi":
      return [{ kind: "date", required: false }];
    case "pivot":
      return [
        { kind: "any", required: true },
        { kind: "any", required: true },
      ];
    case "burnup":
    case "burndown":
      return [{ kind: "date", required: true }];
  }
  return [];
}

/**
 * The measures a display takes: a pie shows shares (count or sum), a burn chart counts records.
 * @param {string} display
 * @returns {string[]}
 */
export function opsFor(display) {
  if (display === "pie") return ["count", "sum"];
  if (display === "burnup" || display === "burndown") return ["count"];
  return [...EDITOR_OPS];
}

/**
 * Fields of a kind a chart can group by, in the type's order, built-in fields last.
 * @template {ChartField} F
 * @param {F[]} fields
 * @param {GroupKind} kind
 * @returns {F[]}
 */
export function fieldsOfKind(fields, kind) {
  const ok = new Set(kind === "date" ? groupFields(fields, "line") : kind === "category" ? groupFields(fields, "bar") : [...groupFields(fields, "bar"), ...groupFields(fields, "line")]);
  // The type's own fields first, built-in ones (id, created, updated, project) after them, as in the filter builder.
  return fields.filter((f) => ok.has(f)).sort((a, b) => Number(Boolean(a.builtin)) - Number(Boolean(b.builtin)));
}

/**
 * Fields whose values say a record is done (a burn chart's percent aggregate): statuses, choices and checkboxes.
 * @template {ChartField} F
 * @param {F[]} fields
 * @returns {F[]}
 */
export function doneFields(fields) {
  return fields.filter((f) => f.enabled !== false && f.filterable !== false && DONE_TYPES.has(f.type));
}

/**
 * Whether the editor can open a widget: a chart over an aggregate.
 * @param {{ display: string, read: string }} w
 */
export function isEditable(w) {
  if (w.display === "grid") return w.read === "view" || w.read === "query";
  if (w.display === "note") return w.read === "none";
  if (w.display === "workload") return w.read === "workload";
  if (w.display === "web") return w.read === "none";
  if (w.display === "activity") return w.read === "activity";
  if (w.display === "fields" || w.display === "strip") return w.read === "query";
  return w.read === "aggregate" && isChartDisplay(w.display);
}

/**
 * A new chart's choices: bars of a type (the one given, else the first), grouped by its first choice field.
 * @param {{ key: string, fields: ChartField[] }[]} types
 * @param {string | null} [prefer] a type key, such as the one the page's charts already count
 * @returns {EditorState}
 */
export function newState(types, prefer = null) {
  const type = types.find((x) => x.key === prefer) ?? types[0];
  return fitState(
    { display: "bar", type: type?.key ?? "", title: "", groups: [], op: "count", measure: null, filter: null, options: {}, done: { field: null, values: [] }, ...OTHER_DEFAULTS },
    type?.fields ?? [],
  );
}

/**
 * A chart widget as the editor's choices.
 * @param {Widget} w
 * @returns {EditorState}
 */
export function stateOf(w) {
  if (!isChartDisplay(w.display)) {
    const limit = Number(w.body.limit);
    const here = w.display === "grid" && w.read === "query";
    // A strip's and a record's fields widget's filter is their body's (the record placeholder split off by the editor).
    const bodyFilter = here || w.display === "strip" || w.display === "fields";
    return {
      display: w.display,
      type: w.type ?? "",
      title: w.title ?? "",
      groups: [],
      op: "count",
      measure: null,
      filter: bodyFilter && w.body.filter !== undefined ? structuredClone(w.body.filter) : null,
      options: {},
      done: { field: null, values: [] },
      view: w.display === "grid" && typeof w.body.view === "number" ? w.body.view : null,
      rows: Number.isInteger(limit) && limit >= 1 && limit <= MAX_VIEW_ROWS ? limit : w.display === "strip" ? STRIP_ROWS : VIEW_ROWS,
      text: w.display === "note" && typeof w.options?.text === "string" ? w.options.text : "",
      weeks: w.display === "workload" && Number.isInteger(w.body.weeks) ? Number(w.body.weeks) : HEAT_WEEKS,
      start: w.display === "workload" && Number.isInteger(w.body.start) ? Number(w.body.start) : 0,
      group: w.display === "workload" && Number.isInteger(w.body.group) ? Number(w.body.group) : null,
      source: w.display === "grid" && w.read === "view" ? "view" : "here",
      grid: here ? gridChoicesOf(w.body) : null,
      url: w.display === "web" && typeof w.options?.url === "string" ? w.options.url : "",
      fields: w.display === "fields" && Array.isArray(w.options?.fields) ? w.options.fields.filter((k) => typeof k === "string") : [],
      activity:
        w.display === "activity"
          ? {
              types: Array.isArray(w.body.types) ? w.body.types.filter((x) => typeof x === "string") : [],
              kinds: kindsOf(w.body.show),
              related: w.body.related !== false,
              limit: Number.isInteger(w.body.limit) ? Math.min(MAX_ACTIVITY_LIMIT, Math.max(1, Number(w.body.limit))) : ACTIVITY_ROWS,
            }
          : OTHER_DEFAULTS.activity,
    };
  }
  const shape = chartShape(w);
  const done = Array.isArray(w.body.aggregates) ? w.body.aggregates[1] : undefined;
  const filter = w.body.filter ?? w.filter ?? null;
  return {
    display: w.display,
    type: typeof w.body.type === "string" ? w.body.type : (w.type ?? ""),
    title: w.title ?? "",
    groups: shape.groups.map((g) => ({ field: g.field, bucket: g.bucket })),
    op: shape.op,
    measure: shape.measure,
    filter: structuredClone(filter),
    options: structuredClone(w.options ?? {}),
    done: done && done.op === "percent" && typeof done.field === "string" ? { field: done.field, values: Array.isArray(done.values) ? [...done.values] : [] } : { field: null, values: [] },
    ...OTHER_DEFAULTS,
  };
}

/**
 * The choices fitted to their display and type: as many groupings as the display takes, each of a field it can group
 * by (the first such field when the one chosen does not fit), a date field with a bucket and other fields without, a
 * measure the display takes with a number field, the "done" field of a burn chart. Choices that still fit are kept.
 * @param {EditorState} s
 * @param {ChartField[]} fields the type's fields
 * @returns {EditorState}
 */
export function fitState(s, fields) {
  // A grid or a note keeps the chart's choices as they were, for a switch back.
  if (!isChartDisplay(s.display)) return s;
  const levels = groupLevels(s.display);
  /** @type {Grouping[]} */
  const groups = [];
  for (const [i, level] of levels.entries()) {
    const allowed = fieldsOfKind(fields, level.kind);
    const was = s.groups[i];
    const used = groups.map((g) => g.field);
    let field = was && allowed.some((f) => f.key === was.field) && !used.includes(was.field) ? was.field : null;
    // A grouping of any kind starts with a choice field (shots by status) before a date.
    const first = (/** @type {ChartField[]} */ list) => list.find((f) => !used.includes(f.key))?.key ?? null;
    if (!field && level.required) field = (level.kind === "any" ? first(fieldsOfKind(fields, "category")) : null) ?? first(allowed);
    if (!field) {
      // An optional grouping left empty ends the list: a second grouping needs a first.
      if (level.required) groups.push({ field: "", bucket: null });
      break;
    }
    const date = DATES.has(fields.find((f) => f.key === field)?.type ?? "");
    const bucket = date ? (was?.field === field && was.bucket && /** @type {readonly string[]} */ (EDITOR_BUCKETS).includes(was.bucket) ? was.bucket : "week") : null;
    groups.push({ field, bucket });
  }
  const ops = opsFor(s.display);
  const numbers = measureFields(fields);
  // Without a number field only a count is possible (the editor offers nothing else).
  const op = ops.includes(s.op) && (s.op === "count" || numbers.length) ? s.op : "count";
  const measure = op === "count" ? null : s.measure && numbers.some((f) => f.key === s.measure) ? s.measure : (numbers[0]?.key ?? null);
  const burn = s.display === "burnup" || s.display === "burndown";
  const doneOk = burn && s.done.field && doneFields(fields).some((f) => f.key === s.done.field);
  return { ...s, groups, op, measure, done: doneOk ? s.done : { field: null, values: [] } };
}

/**
 * What still stops the choices from making a chart, as a translation key, or null when they make one.
 * @param {EditorState} s
 * @param {ChartField[]} fields
 * @returns {string | null}
 */
export function problemOf(s, fields) {
  if (s.display === "note") return s.text.trim() ? null : "noteWidget.noText";
  if (s.display === "workload") return null;
  if (s.display === "web") return s.url.trim() ? (embedTemplateProblem(s.url.trim()) ? "webWidget.badUrl" : null) : "webWidget.noUrl";
  if (s.display === "activity") return s.activity.kinds.length ? null : "activityWidget.noKinds";
  if (!s.type) return "widgetEditor.noType";
  if (s.display === "fields") return s.fields.length ? null : "fieldsWidget.noFields";
  if (s.display === "strip") return null;
  if (s.display === "grid" && s.source === "view") return s.view === null ? "viewWidget.noView" : null;
  if (s.display === "grid") return s.grid?.columns.length ? null : "gridWidget.noColumns";
  const levels = groupLevels(s.display);
  for (const [i, level] of levels.entries()) {
    const g = s.groups[i];
    if (level.required && !g?.field) return level.kind === "date" ? "widgetEditor.noDates" : i === 0 ? "widgetEditor.noGroups" : "widgetEditor.noSecond";
  }
  if (s.op !== "count" && !s.measure) return measureFields(fields).length ? "widgetEditor.noMeasure" : "widgetEditor.noNumbers";
  return null;
}

/** Display options the editor sets, by display; others are dropped when it saves. @type {Record<string, string[]>} */
const OPTION_KEYS = {
  bar: ["top", "others", "sort", "percent", "labels", "colors", "stacked", "legend"],
  pie: ["top", "others", "labels", "legend", "donut", "colors"],
  line: ["top", "others", "cumulative", "area", "legend", "colors"],
  kpi: ["compare"],
  pivot: ["sort"],
  burnup: [],
  burndown: [],
};

/**
 * The options a display with these groupings draws by (the editor shows only these).
 * @param {string} display
 * @param {number} groups how many groupings are set
 * @param {string} op the measure
 */
export function optionKeys(display, groups, op) {
  const keys = OPTION_KEYS[display] ?? [];
  const additive = op === "count" || op === "sum";
  return keys.filter((k) => {
    // Parts of an average, minimum or maximum do not add up: never stacked or shares when grouped twice.
    if (display === "bar" && (k === "stacked" || k === "percent") && groups === 2 && !additive) return false;
    if (display === "bar" && (k === "stacked" || k === "legend")) return groups === 2;
    // Two-grouping bars fold their extra series by themselves; their categories are cut by top N alone.
    if (display === "bar" && k === "others") return groups < 2;
    // A line's top N and "Others" are about its series; "Others" of averages would mean nothing.
    if (display === "line" && k === "others") return groups === 2 && additive;
    if (display === "line" && k === "top") return groups === 2;
    if (display === "kpi" && k === "compare") return false;
    return true;
  });
}

/**
 * The widget the choices make, in a shape `isChart` accepts. A widget being edited keeps its key, place, time zone and
 * built-in title (unless a title is typed); options the display does not draw are dropped.
 * @param {EditorState} s
 * @param {string} key
 * @param {Widget | null} [base]
 * @returns {Widget}
 */
export function widgetOf(s, key, base = null) {
  const title = s.title.trim().slice(0, 80);
  const kept = {
    ...(title ? { title } : base?.titleKey ? { titleKey: base.titleKey } : {}),
  };
  const place = base?.grid ? { grid: { ...base.grid } } : {};
  if (s.display === "grid" && s.source === "view")
    return { key, display: "grid", read: "view", type: s.type, ...kept, body: { view: /** @type {number} */ (s.view), limit: Math.min(MAX_VIEW_ROWS, Math.max(1, Math.round(s.rows) || VIEW_ROWS)) }, ...place };
  // A grid set up here (ADR-0103 slice 2): its own query; the title leads to the type's grid with the same filter.
  if (s.display === "grid") {
    const filter = hasFilter(s.filter) ? s.filter : null;
    const grid = s.grid ?? { columns: [], sort: [], group: null, rows: VIEW_ROWS };
    return { key, display: "grid", read: "query", type: s.type, ...kept, ...(filter ? { filter } : {}), body: gridBodyOf(s.type, grid, filter), ...place };
  }
  if (s.display === "workload") {
    const weeks = Math.min(26, Math.max(1, Math.round(s.weeks) || HEAT_WEEKS));
    const start = Math.min(26, Math.max(-26, Math.round(s.start) || 0));
    return { key, display: "workload", read: "workload", ...kept, body: { weeks, ...(start ? { start } : {}), ...(s.group !== null ? { group: s.group } : {}) }, ...place };
  }
  if (s.display === "note") return { key, display: "note", read: "none", ...kept, body: {}, ...place, options: { text: s.text.slice(0, NOTE_MAX) } };
  // Slice 4 of ADR-0103. A web page reads nothing: its address is filled from the page when it is drawn.
  if (s.display === "web") return { key, display: "web", read: "none", ...kept, body: {}, ...place, options: { url: s.url.trim() } };
  if (s.display === "activity") {
    const a = s.activity;
    const show = showOf(a.kinds);
    /** @type {Record<string, unknown>} */
    const body = { ...(a.types.length ? { types: a.types.slice(0, 20) } : {}), ...(show ? { show } : {}), ...(a.related ? {} : { related: false }), limit: Math.min(MAX_ACTIVITY_LIMIT, Math.max(1, Math.round(a.limit) || ACTIVITY_ROWS)) };
    return { key, display: "activity", read: "activity", ...kept, body, ...place };
  }
  // A strip of the latest media: the records' thumbnails, newest first; the title leads to the type's grid.
  if (s.display === "strip") {
    const filter = hasFilter(s.filter) ? s.filter : null;
    const sort = base?.display === "strip" && Array.isArray(base.body.sort) ? base.body.sort : [{ field: "id", dir: "desc" }];
    const limit = Math.min(MAX_VIEW_ROWS, Math.max(1, Math.round(s.rows) || STRIP_ROWS));
    return { key, display: "strip", read: "query", type: s.type, ...kept, ...(filter ? { filter } : {}), body: { type: s.type, ...(filter ? { filter } : {}), sort, limit, columns: [{ key: "thumb", thumbnail: true }] }, ...place };
  }
  // A record's fields: one record, found by the follow or the page's record (`withLinks`).
  if (s.display === "fields") return { key, display: "fields", read: "query", type: s.type, ...kept, body: { type: s.type, limit: 1 }, ...place, options: { fields: s.fields.slice(0, MAX_RECORD_FIELDS) } };
  const groupBy = s.groups.filter((g) => g.field).map((g) => (g.bucket ? { field: g.field, bucket: g.bucket } : g.field));
  /** @type {Record<string, unknown>[]} */
  const aggregates = [s.op === "count" ? { key: MEASURE_KEY, op: "count" } : { key: MEASURE_KEY, op: s.op, field: s.measure }];
  const burn = s.display === "burnup" || s.display === "burndown";
  if (burn && s.done.field && s.done.values.length) aggregates.push({ key: DONE_KEY, op: "percent", field: s.done.field, values: s.done.values.slice(0, 100) });
  const one = groupBy.length === 1 && typeof groupBy[0] === "string";
  /** @type {Record<string, unknown>} */
  const body = {
    type: s.type,
    ...(hasFilter(s.filter) ? { filter: s.filter } : {}),
    ...(typeof base?.body.timeZone === "string" ? { timeZone: base.body.timeZone } : {}),
    groupBy,
    aggregates,
    // One plain grouping of a count: the largest groups first, so a top N reads from the largest. Never with two
    // groupings: the aggregate orders by count on one level only, and the server refuses it.
    ...(groupBy.length ? (one && s.op === "count" && s.display !== "pivot" ? { order: "count", limit: GROUP_LIMIT } : { limit: GROUP_LIMIT }) : {}),
  };
  if (!groupBy.length) delete body.groupBy;
  const allowed = optionKeys(s.display, groupBy.length, s.op);
  /** @type {Record<string, unknown>} */
  const options = {};
  for (const k of allowed) {
    const v = s.options[k];
    if (v === undefined || v === null || v === "") continue;
    if (k === "colors") {
      const entries = Object.entries(/** @type {Record<string, string>} */ (v)).filter(([, c]) => /^#[0-9a-fA-F]{6}$/.test(c));
      if (entries.length) options.colors = Object.fromEntries(entries.slice(0, 50));
      continue;
    }
    if (k === "top") {
      const n = Math.round(Number(v));
      if (Number.isFinite(n) && n >= 1) options.top = Math.min(50, n);
      continue;
    }
    options[k] = v;
  }
  if (s.display === "kpi" && groupBy.length) options.compare = "previous";
  return {
    key,
    display: s.display,
    read: "aggregate",
    type: s.type,
    ...(title ? { title } : base?.titleKey ? { titleKey: base.titleKey } : {}),
    ...(hasFilter(s.filter) ? { filter: s.filter } : {}),
    body,
    ...(base?.grid ? { grid: { ...base.grid } } : {}),
    ...(Object.keys(options).length ? { options } : {}),
  };
}

/** @param {unknown} f */
function hasFilter(f) {
  if (f === null || f === undefined || typeof f !== "object") return false;
  const o = /** @type {Record<string, unknown>} */ (f);
  if (Array.isArray(o.and)) return o.and.length > 0;
  if (Array.isArray(o.or)) return o.or.length > 0;
  return Object.keys(o).length > 0;
}

/**
 * Whether the editor can show a widget's choices as they are: every grouping, the measure and the done field are
 * fields of the type (not paths through links, which a widget made through the API may use), so editing it cannot
 * change what it reads unasked.
 * @param {Widget} w
 * @param {ChartField[]} fields the type's fields
 */
export function fitsEditor(w, fields) {
  if (!isEditable(w)) return false;
  if (!isChartDisplay(w.display)) return true;
  const s = stateOf(w);
  const keys = new Set(fields.map((f) => f.key));
  const levels = groupLevels(s.display);
  if (s.groups.length > levels.length || s.groups.some((g) => !keys.has(g.field))) return false;
  if (s.measure !== null && !keys.has(s.measure)) return false;
  const aggs = Array.isArray(w.body.aggregates) ? w.body.aggregates : [];
  if (aggs.length > ((s.display === "burnup" || s.display === "burndown") ? 2 : 1)) return false;
  return s.done.field === null || keys.has(s.done.field);
}

/**
 * The widget with the editor's linked settings (ADR-0103): what it follows and through which link, and the "this
 * record through" condition in its filters. A display that cannot narrow (a note, a heatmap) takes neither.
 * @param {Widget} w the widget the other settings make
 * @param {{ follow: { source: string, path: string } | null, context: string | null }} linked
 * @param {import("/shared/widgets.ts").FieldLookup} lookup the reader's fields, to tell a multi-link's last step
 * @returns {Widget}
 */
export function withLinks(w, linked, lookup) {
  /** @type {Widget} */
  const out = { ...w };
  delete out.follow;
  // A web page, an activity feed and a record's fields (slice 4) follow a selected record itself, or show the page's
  // record (an activity feed: `of: "record"`; a record's fields: `id is { context: record }`).
  if (followsRecord(w)) {
    if (linked.follow) out.follow = { source: linked.follow.source, path: "" };
    const onRecord = !linked.follow && linked.context !== null;
    if (w.display === "activity") {
      const { of: _of, ...body } = w.body;
      out.body = onRecord ? { ...body, of: "record" } : body;
    }
    if (w.display === "fields") {
      const { filter: _filter, ...body } = w.body;
      out.body = onRecord ? { ...body, filter: joinContext(null, "") } : body;
      delete out.filter;
    }
    return out;
  }
  if (!w.type || !(FOLLOW_READS).includes(w.read)) return out;
  if (linked.follow) out.follow = { ...linked.follow };
  if (linked.context !== null) {
    const end = walkLinkPath(lookup, w.type, linked.context);
    const multi = end.ok && end.multi;
    if (w.read === "view") out.filter = joinContext(splitContext(w.filter ?? null).rest, linked.context, multi);
    else {
      out.filter = joinContext(splitContext(w.filter ?? null).rest, linked.context, multi);
      out.body = { ...w.body, filter: joinContext(splitContext(w.body.filter ?? null).rest, linked.context, multi) };
    }
  }
  return out;
}

/** Reads a follower may narrow (the shared list): those with a filter, and a saved view's grid. */
const FOLLOW_READS = ["aggregate", "query", "count", "group-counts", "view"];
