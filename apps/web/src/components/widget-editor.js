// The widget editor (ADR-0074, PR 3): a chart's settings in the compact form layout beside a live preview. The
// preview runs the widget's read as the editor changes it (debounced, one read at a time, the latest answer wins) and
// is drawn by the page's own renderer, so it looks exactly as the card will. Saving replaces the widget in the page's
// list as stored now, or adds it.

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import {
  COLOR_VALUES,
  doneFields,
  EDITOR_BUCKETS,
  EDITOR_DISPLAYS,
  fieldsOfKind,
  fitState,
  groupLevels,
  HEAT_STARTS,
  HEAT_WEEK_CHOICES,
  isChartDisplay,
  MAX_RECORD_FIELDS,
  MAX_VIEW_ROWS,
  newState,
  NOTE_MAX,
  optionKeys,
  opsFor,
  problemOf,
  stateOf,
  widgetOf,
  withLinks,
} from "../lib/widget-editor.js";
import { measureFields, newKey, valueKey } from "../lib/charts.js";
import { h, render } from "../lib/dom.js";
import { FormError, formRow, formSection, hintLine, openForm } from "../lib/form.js";
import { countConditions } from "../lib/grid-state.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { MAX_WIDGETS, readManyBody } from "../lib/overview.js";
import { followCandidates, followPaths, splitContext, stripHint } from "../lib/linked-widgets.js";
import { choicesOf } from "../lib/schema.js";
import { MAX_GRID_COLUMNS, MAX_GRID_PAGE, MAX_GRID_SORT, choicesFromView, columnChoices, newGridChoices } from "../lib/grid-widget.js";
import { loadUiSettings, workloadModelOf } from "../lib/ui-settings.js";
import { ACTIVITY_KINDS, fieldChoices } from "../lib/page-widgets.js";
import { followsRecord, isRowSource, MAX_ACTIVITY_LIMIT, MAX_ACTIVITY_TYPES } from "/shared/widgets.ts";
import { embedTemplateProblem, hostAllowed } from "/shared/embed.ts";
import { editFilter } from "./ct-filter-dialog.js";
import { icon } from "../ui/icons.js";

/**
 * @typedef {import("../lib/overview.js").Widget} Widget
 * @typedef {import("../lib/widget-editor.js").EditorState} EditorState
 * @typedef {import("./dashboard-page.js").DashboardPage} DashboardPage
 */

/** The preview reads this long after the last change. */
const DEBOUNCE_MS = 400;
/** Below this a read is not shown as one (docs/ui-states.md, rule 9). */
const QUIET_MS = 300;
/** The key the preview's read goes under; never saved. */
const PREVIEW_KEY = "preview";

/** Labels of each grouping, by display. @type {Record<string, string[]>} */
const LEVEL_LABELS = {
  bar: ["widgetEditor.by", "widgetEditor.splitBy"],
  pie: ["widgetEditor.by"],
  line: ["widgetEditor.over", "widgetEditor.series"],
  kpi: ["widgetEditor.period"],
  pivot: ["widgetEditor.rows", "widgetEditor.columns"],
  burnup: ["widgetEditor.doneOn"],
  burndown: ["widgetEditor.doneOn"],
};

/** Checkbox options: their label and whether they are on when not set. @type {Record<string, { label: string, on: (s: EditorState) => boolean }>} */
const CHECKS = {
  stacked: { label: "widgetEditor.stacked", on: () => true },
  percent: { label: "widgetEditor.percent", on: () => false },
  others: { label: "widgetEditor.others", on: (s) => s.display !== "bar" },
  labels: { label: "widgetEditor.labels", on: () => true },
  legend: { label: "widgetEditor.legend", on: () => true },
  donut: { label: "widgetEditor.donut", on: () => false },
  cumulative: { label: "widgetEditor.cumulative", on: () => false },
  area: { label: "widgetEditor.area", on: () => false },
};

const SORTS = ["value_desc", "value_asc", "label", "order"];

let ids = 0;

/**
 * Opens the editor for a new chart (`base` null) or for a widget of the page.
 * @param {DashboardPage} page
 * @param {Widget | null} base
 */
export function openWidgetEditor(page, base) {
  const found = page.schema;
  if (!found) return;
  const schema = found;
  const types = [...page.chartTypes()];
  // A grid lists any type the reader may see, studio-wide ones too (ADR-0103 slice 2).
  const gridTypes = [...page.gridTypes()];
  const typeOf = (/** @type {string} */ key) => schema.entityTypes.find((x) => x.key === key) ?? null;
  const fieldsOf = (/** @type {string} */ key) => typeOf(key)?.fields ?? [];
  /** @type {EditorState} */
  let s = base ? fitState(stateOf(base), fieldsOf(stateOf(base).type)) : newState(types, page.widgets.find((w) => w.read === "aggregate" && w.type)?.type ?? null);
  // A widget of a type this page would not offer now (switched off for new charts) keeps it in the list.
  const own = typeOf(s.type);
  if (own && !types.includes(own) && s.display !== "grid") types.push(own);
  if (own && !gridTypes.includes(own)) gridTypes.push(own);
  // Linked settings (ADR-0103): kept beside the choices; "this record through" is split off the filter, which the
  // filter dialog shows without it.
  const split = splitContext(s.filter);
  s = { ...s, filter: split.rest };
  /** @type {{ follow: { source: string, path: string } | null, context: string | null }} */
  const linked = {
    follow: base?.follow ? { ...base.follow } : null,
    context: split.path ?? (base?.read === "view" ? splitContext(base.filter ?? null).path : base?.display === "activity" && base.body.of === "record" ? "" : null),
  };
  const contextType = page.contextType;
  const uid = ++ids;
  const idOf = (/** @type {string} */ name) => `ct-we-${uid}-${name}`;

  // --- Preview -------------------------------------------------------------------------------------------------
  const card = h("section", { class: "ct-overview__card ct-dash__card ct-widget-editor__card" });
  const state = h("p", { class: "ct-muted ct-widget-editor__state", role: "status", "aria-live": "polite" });
  // Measures CSS colours for the colour inputs; it lives in the dialog, where the theme's variables apply.
  const probe = h("span", { hidden: true });
  const preview = h("div", { class: "ct-widget-editor__preview" }, h("h3", { class: "ct-form__section-title ct-widget-editor__heading" }, t("widgetEditor.preview")), state, card, probe);
  // The preview's links show where a click goes; following one would leave the dialog open over another page.
  preview.addEventListener("click", (e) => {
    if (/** @type {HTMLElement} */ (e.target).closest("a")) e.preventDefault();
  });
  /** The last answer and the request it answered. @type {{ request: string, body: any } | null} */
  let answer = null;
  let seq = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let quiet;

  /** The widget the settings make, linked settings included. @param {string} key @param {Widget | null} from */
  const build = (key, from) => withLinks(widgetOf(s, key, from), linked, page.lookup);
  const previewWidget = () => build(PREVIEW_KEY, base);
  /** The read the preview sends: composed as the page composes it (a follower narrowed by the page's selection). */
  const requestOf = (/** @type {Widget} */ w) => {
    const r = page.readOf(w);
    return r.ok ? JSON.stringify(readManyBody([w], page.projectId, Intl.DateTimeFormat().resolvedOptions().timeZone, new Map([[w.key, r.body]]))) : "";
  };

  /** Draws the last answer with the settings as they are now. */
  const drawAnswer = () => {
    if (!answer || answer.request !== requestOf(previewWidget())) return;
    const w = previewWidget();
    page.drawPreview(card, w, answer.body);
    card.hidden = false;
    drawColors();
  };

  /** @param {string} text @param {boolean} [failed] @param {(() => void) | null} [retry] */
  const say = (text, failed = false, retry = null) => {
    state.classList.toggle("ct-form__error", failed);
    state.setAttribute("role", failed ? "alert" : "status");
    render(state, text, retry ? " " : null, retry ? h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: retry }, t("overview.retry")) : null);
  };

  const read = async () => {
    const w = previewWidget();
    const request = requestOf(w);
    const n = ++seq;
    clearTimeout(quiet);
    // A known answer stays while the next one loads; "Loading…" only for a wait long enough to see.
    quiet = setTimeout(() => n === seq && say(t("app.loading")), QUIET_MS);
    try {
      const { results } = await api("POST", "/read-many", JSON.parse(request));
      // An answer for settings changed meanwhile is not drawn under the new ones.
      if (n !== seq || request !== requestOf(previewWidget())) return;
      const r = results?.[PREVIEW_KEY];
      if (r?.status === 200) {
        answer = { request, body: r.body };
        say("");
        drawAnswer();
      } else {
        // A read the server refused (a field gone, a filter that no longer fits): its reason, the card hidden.
        answer = null;
        card.hidden = true;
        const view = w.read === "view" ? (r?.status === 404 ? t("viewWidget.gone") : r?.status === 403 ? t("viewWidget.forbidden") : null) : null;
        say(view ?? (r?.body?.message ? `${t("overview.failed")} ${t("error.details", { details: String(r.body.message) })}` : t(r?.status === 403 ? "overview.forbidden" : "overview.failed")), true);
        drawColors();
      }
    } catch (e) {
      if (n !== seq) return;
      say(t(errorMessageKey(e)), true, () => void read());
    } finally {
      if (n === seq) clearTimeout(quiet);
    }
  };

  /** After a change: what is missing, the same answer drawn again, or a new read soon. */
  const refresh = () => {
    clearTimeout(timer);
    const problem = problemOf(s, fieldsOf(s.type));
    if (problem) {
      seq++;
      answer = null;
      card.hidden = true;
      say(t(problem));
      drawColors();
      return;
    }
    // A note and a web page read nothing: they are drawn as typed (a web page with the page's record and selection).
    if (s.display === "note" || s.display === "web") {
      seq++;
      answer = null;
      say("");
      page.drawPreview(card, previewWidget(), null);
      card.hidden = false;
      drawColors();
      return;
    }
    // A follower without its source's selection, or a widget about a record off a record page, has nothing to read.
    const linkedRead = page.readOf(previewWidget());
    if (!linkedRead.ok) {
      seq++;
      answer = null;
      card.hidden = true;
      say(linkedRead.wait === "record" ? t("linked.previewRecord") : t("linked.previewChoose", { source: sourceTitle(linkedRead.source) }));
      drawColors();
      return;
    }
    // Options change only the picture: the answer already read is drawn again at once, and a read still running for
    // other settings is dropped when it answers.
    if (answer && answer.request === requestOf(previewWidget())) {
      seq++;
      say("");
      drawAnswer();
      return;
    }
    timer = setTimeout(() => void read(), DEBOUNCE_MS);
  };

  const onNames = () => drawAnswer();
  links.addEventListener(NAMES_EVENT, onNames);
  // A web page's preview waits for the allow-list or a record's fields: drawn again when they arrive.
  const onAsync = () => {
    if (s.display === "web") refresh();
  };
  page.addEventListener("ct-widget-async", onAsync);

  // --- Settings ------------------------------------------------------------------------------------------------
  const title = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input", id: idOf("title"), type: "text", maxlength: "80", placeholder: base ? page.titleOf(base) : t("widgetEditor.titleHint") }));
  title.value = s.title;
  title.addEventListener("input", () => {
    s = { ...s, title: title.value };
    refresh();
  });

  const top = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input ct-widget-editor__top", id: idOf("top"), type: "number", min: "1", max: "50", step: "1", placeholder: t("widgetEditor.topDefault") }));
  top.addEventListener("input", () => {
    const n = top.value === "" ? undefined : Number(top.value);
    s = { ...s, options: { ...s.options, top: n !== undefined && Number.isInteger(n) && n >= 1 && n <= 50 ? n : undefined } };
    refresh();
  });

  const colorsBox = h("div", { class: "ct-form__rows" });

  /**
   * A CSS colour as `#rrggbb`, for a colour input (series slots are CSS variables).
   * @param {string} css
   */
  const hexOf = (css) => {
    if (/^#[0-9a-fA-F]{6}$/.test(css)) return css.toLowerCase();
    probe.style.color = css;
    const m = getComputedStyle(probe).color.match(/\d+(\.\d+)?/g);
    if (!m || m.length < 3) return "#888888";
    return `#${m
      .slice(0, 3)
      .map((x) => Math.round(Number(x)).toString(16).padStart(2, "0"))
      .join("")}`;
  };

  /** The colour of each value the last answer draws, with a way back to the default. */
  function drawColors() {
    const w = previewWidget();
    const show = optionKeys(s.display, w.body.groupBy ? /** @type {unknown[]} */ (w.body.groupBy).length : 0, s.op).includes("colors");
    const values = show && answer ? page.chartColors(w, answer.body).slice(0, COLOR_VALUES) : [];
    if (!values.length) {
      render(colorsBox, show ? h("p", { class: "ct-form__hint ct-muted" }, t(answer ? "widgetEditor.colorsNone" : "widgetEditor.colorsLater")) : null);
      return;
    }
    const overrides = /** @type {Record<string, string>} */ (s.options.colors ?? {});
    render(
      colorsBox,
      values.map(({ value, text, color }, i) => {
        const key = valueKey(value);
        const input = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input ct-input--color", type: "color", id: idOf(`color-${i}`), value: hexOf(color) }));
        input.addEventListener("change", () => {
          s = { ...s, options: { ...s.options, colors: { ...(s.options.colors ?? {}), [key]: input.value } } };
          refresh();
        });
        const reset = overrides[key]
          ? h(
              "button",
              {
                type: "button",
                class: "ct-button ct-button--quiet",
                onclick: () => {
                  const { [key]: _gone, ...rest } = /** @type {Record<string, string>} */ (s.options.colors ?? {});
                  s = { ...s, options: { ...s.options, colors: rest } };
                  refresh();
                },
              },
              t("widgetEditor.colorReset"),
            )
          : null;
        return formRow(text, h("span", { class: "ct-widget-editor__inline" }, input, reset), { id: input.id });
      }),
    );
  }

  const element = h("div", { class: "ct-form__rows ct-widget-editor" });

  /**
   * A select of options; `onChange` gets its value.
   * @param {string} name
   * @param {{ value: string, label: string }[]} options
   * @param {string} value
   * @param {(v: string) => void} onChange
   */
  const select = (name, options, value, onChange) => {
    const el = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input", id: idOf(name) }, options.map((o) => h("option", { value: o.value, selected: o.value === value }, o.label))));
    el.addEventListener("change", () => {
      onChange(el.value);
      draw(el.id);
    });
    return el;
  };

  /** @param {Partial<EditorState>} change */
  const update = (change) => {
    const next = { ...s, ...change };
    // A note or heatmap names no records: a grid or a chart made from one starts with the first type.
    const rows = next.display === "grid" || next.display === "strip" || next.display === "fields";
    const list = rows ? gridTypes : types;
    if ((rows || isChartDisplay(next.display)) && !list.some((x) => x.key === next.type)) next.type = list[0]?.key ?? "";
    // A record's fields of another type start empty; a record follower keeps its source only where it still fits.
    if (next.display === "fields" && next.type !== s.type) next.fields = [];
    if (followsRecord(next) && linked.follow) {
      const src = page.widgets.find((x) => x.key === linked.follow?.source);
      if (!src || !isRowSource(/** @type {any} */ (src)) || (next.display === "fields" && src.type !== next.type)) linked.follow = null;
      else linked.follow = { source: src.key, path: "" };
    }
    // A grid's in-place settings follow its type: another type starts from its own name column.
    if (next.display === "grid" && next.type !== s.type) next.grid = null;
    s = fitState(next, fieldsOf(next.type));
  };

  /** @param {string} key */
  const check = (key) => {
    const spec = /** @type {(typeof CHECKS)[string]} */ (CHECKS[key]);
    const box = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", id: idOf(key), checked: s.options[key] === undefined ? spec.on(s) : Boolean(s.options[key]) }));
    box.addEventListener("change", () => {
      s = { ...s, options: { ...s.options, [key]: box.checked } };
      draw(box.id);
    });
    return h("div", { class: "ct-form__field ct-form__field--check" }, h("label", { class: "ct-check" }, box, t(spec.label)));
  };

  /**
   * The filter in the one filter language (the grid's own dialog), with a way to clear it.
   * @returns {HTMLElement}
   */
  const filterControl = () => {
    const type = typeOf(s.type);
    const conditions = s.filter ? countConditions(s.filter) : 0;
    const button = h(
      "button",
      {
        type: "button",
        class: `ct-button${conditions ? " ct-facets__advanced--on" : ""}`,
        id: idOf("filter"),
        disabled: !type,
        onclick: async () => {
          if (!type) return;
          const next = await editFilter({ schema, type, filter: s.filter });
          if (next === undefined) return;
          s = { ...s, filter: next };
          draw(idOf("filter"));
        },
      },
      icon("filter"),
      conditions ? t("widgetEditor.filterCount", { count: conditions }) : t("widgetEditor.filterNone"),
    );
    const clear = conditions
      ? h(
          "button",
          {
            type: "button",
            class: "ct-button ct-button--quiet",
            onclick: () => {
              s = { ...s, filter: null };
              draw(idOf("filter"));
            },
          },
          t("widgetEditor.filterClear"),
        )
      : null;
    return formRow(t("widgetEditor.filter"), h("span", { class: "ct-widget-editor__inline" }, button, clear), { id: button.id });
  };

  /** A saved view's settings being copied into a grid set up here: loading, or why it failed. @type {{ state: "loading" | "failed", message?: string } | null} */
  let copying = null;
  /**
   * Turns a saved view's grid into one set up here: the view's columns, filter, sort and first group level as this
   * reader gets them (ADR-0103 slice 2).
   * @param {number} id
   * @param {string} type
   */
  const copyView = async (id, type) => {
    copying = { state: "loading" };
    draw();
    try {
      const v = await api("GET", `/views/${id}`);
      if (s.source !== "here" || s.type !== type) return;
      const { choices, filter } = choicesFromView(schema, type, v?.definition ?? {}, s.rows);
      s = { ...s, grid: choices, filter: v?.fits === false ? null : filter };
      copying = null;
    } catch (e) {
      if (s.source !== "here" || s.type !== type) return;
      copying = { state: "failed", message: t(errorMessageKey(e)) };
      s = { ...s, grid: newGridChoices(schema, type) };
    }
    draw();
  };

  /** The settings of a grid set up here: columns, filter, sort, group and rows per page. */
  function inPlaceRows() {
    const grid = s.grid ?? newGridChoices(schema, s.type);
    if (!s.grid) s = { ...s, grid };
    const choices = columnChoices(schema, s.type);
    const labelOf = (/** @type {string} */ path) => choices.find((c) => c.path === path)?.label ?? path;
    /** @param {Partial<import("../lib/grid-widget.js").GridChoices>} change @param {string} [focus] */
    const setGrid = (change, focus) => {
      s = { ...s, grid: { ...grid, ...change } };
      draw(focus);
    };
    const move = (/** @type {number} */ i, /** @type {number} */ by) => {
      const cols = [...grid.columns];
      const [c] = cols.splice(i, 1);
      cols.splice(i + by, 0, /** @type {string} */ (c));
      setGrid({ columns: cols }, idOf(`col-${i + by}-${by < 0 ? "up" : "down"}`));
    };
    const tool = (/** @type {string} */ id, /** @type {string} */ name, /** @type {string} */ label, /** @type {boolean} */ disabled, /** @type {() => void} */ onclick) =>
      h("button", { type: "button", class: "ct-tool", id: idOf(id), title: label, "aria-label": label, disabled, onclick }, icon(name));
    const columnList = h(
      "ol",
      { class: "ct-widget-editor__columns" },
      grid.columns.map((path, i) =>
        h(
          "li",
          { class: "ct-widget-editor__column" },
          h("span", { class: "ct-widget-editor__column-label" }, labelOf(path)),
          tool(`col-${i}-up`, "arrow-up", t("gridWidget.moveUp", { column: labelOf(path) }), i === 0, () => move(i, -1)),
          tool(`col-${i}-down`, "arrow-down", t("gridWidget.moveDown", { column: labelOf(path) }), i === grid.columns.length - 1, () => move(i, 1)),
          tool(`col-${i}-remove`, "x", t("gridWidget.removeColumn", { column: labelOf(path) }), false, () => setGrid({ columns: grid.columns.filter((_, j) => j !== i) }, idOf("add-column"))),
        ),
      ),
    );
    const left = choices.filter((c) => !grid.columns.includes(c.path));
    const add = /** @type {HTMLSelectElement} */ (
      h(
        "select",
        { class: "ct-input", id: idOf("add-column"), disabled: grid.columns.length >= MAX_GRID_COLUMNS || !left.length },
        h("option", { value: "" }, grid.columns.length >= MAX_GRID_COLUMNS ? t("gridWidget.columnsFull", { max: MAX_GRID_COLUMNS }) : t("gridWidget.addColumn")),
        left.map((c) => h("option", { value: c.path }, c.label)),
      )
    );
    add.addEventListener("change", () => add.value && setGrid({ columns: [...grid.columns, add.value] }, idOf("add-column")));
    const sortable = choices.filter((c) => c.sortable);
    const dirSelect = (/** @type {string} */ name, /** @type {"asc" | "desc"} */ dir, /** @type {(d: "asc" | "desc") => void} */ on) => {
      const el = select(name, [{ value: "asc", label: t("gridWidget.asc") }, { value: "desc", label: t("gridWidget.desc") }], dir, (v) => on(v === "desc" ? "desc" : "asc"));
      el.setAttribute("aria-label", t("gridWidget.direction"));
      return el;
    };
    const sortRows = grid.sort.map((k, i) => {
      const field = select(`sort-${i}`, [...(sortable.some((c) => c.path === k.field) ? [] : [{ value: k.field, label: k.field }]), ...sortable.map((c) => ({ value: c.path, label: c.label }))], k.field, (v) => {
        s = { ...s, grid: { ...grid, sort: grid.sort.map((x, j) => (j === i ? { ...x, field: v } : x)) } };
      });
      const dir = dirSelect(`sort-dir-${i}`, k.dir, (d) => {
        s = { ...s, grid: { ...grid, sort: grid.sort.map((x, j) => (j === i ? { ...x, dir: d } : x)) } };
      });
      return formRow(
        i === 0 ? t("gridWidget.sort") : t("gridWidget.thenBy"),
        h("span", { class: "ct-widget-editor__inline" }, field, dir, tool(`sort-${i}-remove`, "x", t("gridWidget.removeSort"), false, () => setGrid({ sort: grid.sort.filter((_, j) => j !== i) }, idOf("add-sort")))),
        { id: field.id },
      );
    });
    const addSort =
      grid.sort.length < MAX_GRID_SORT && sortable.length
        ? h(
            "button",
            { type: "button", class: "ct-button ct-button--quiet", id: idOf("add-sort"), onclick: () => setGrid({ sort: [...grid.sort, { field: sortable.find((c) => !grid.sort.some((k) => k.field === c.path))?.path ?? sortable[0]?.path ?? "", dir: "asc" }] }, idOf(`sort-${grid.sort.length}`)) },
            grid.sort.length ? t("gridWidget.addThenBy") : t("gridWidget.addSort"),
          )
        : null;
    const groupable = grid.columns.filter((p) => sortable.some((c) => c.path === p));
    const groupField = select("group", [{ value: "", label: t("widgetEditor.none") }, ...groupable.map((p) => ({ value: p, label: labelOf(p) }))], grid.group && groupable.includes(grid.group.field) ? grid.group.field : "", (v) => {
      s = { ...s, grid: { ...grid, group: v ? { field: v, dir: grid.group?.dir ?? "asc" } : null } };
    });
    const groupDir = grid.group && groupable.includes(grid.group.field)
      ? dirSelect("group-dir", grid.group.dir, (d) => {
          s = { ...s, grid: { ...grid, group: grid.group ? { ...grid.group, dir: d } : null } };
        })
      : null;
    const rows = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input ct-widget-editor__top", id: idOf("page"), type: "number", min: "1", max: String(MAX_GRID_PAGE), step: "1" }));
    rows.value = String(grid.rows);
    rows.addEventListener("change", () => {
      const n = Math.round(Number(rows.value));
      const next = Number.isFinite(n) ? Math.min(MAX_GRID_PAGE, Math.max(1, n)) : grid.rows;
      s = { ...s, grid: { ...grid, rows: next } };
      rows.value = String(next);
      refresh();
    });
    return [
      copying?.state === "loading" ? hintLine(t("gridWidget.copying")) : null,
      copying?.state === "failed" ? h("p", { class: "ct-form__error", role: "alert" }, t("gridWidget.copyFailed"), " ", copying.message ?? "") : null,
      formRow(t("gridWidget.columns"), h("div", { class: "ct-widget-editor__column-box" }, grid.columns.length ? columnList : h("p", { class: "ct-muted" }, t("gridWidget.noColumns")), add), {
        id: add.id,
        wide: true,
        hint: t("gridWidget.columnsHint", { max: MAX_GRID_COLUMNS }),
      }),
      filterControl(),
      ...sortRows,
      addSort ? formRow(sortRows.length ? "" : t("gridWidget.sort"), addSort, { id: addSort.id }) : null,
      formRow(t("gridWidget.group"), h("span", { class: "ct-widget-editor__inline" }, groupField, groupDir), { id: groupField.id, hint: t("gridWidget.groupHint") }),
      formRow(t("gridWidget.rows"), rows, { id: rows.id, hint: t("gridWidget.rowsHint", { max: MAX_GRID_PAGE }) }),
    ];
  }

  /** Saved views per type, for a grid widget: loading, failed, or the ones this reader may use. @type {Map<string, { views: { id: number, name: string, shared: boolean }[] | null, failed: boolean }>} */
  const viewLists = new Map();
  /** @param {string} type */
  const loadViews = (type) => {
    viewLists.set(type, { views: null, failed: false });
    const project = page.projectId;
    api("GET", `/views?type=${encodeURIComponent(type)}${project !== null ? `&project=${project}` : ""}`).then(
      (r) => {
        const views = (Array.isArray(r?.views) ? r.views : []).filter((/** @type {any} */ v) => v.fits !== false).map((/** @type {any} */ v) => ({ id: v.id, name: v.name, shared: v.shared }));
        viewLists.set(type, { views, failed: false });
        if (s.display === "grid" && s.type === type) draw();
      },
      () => {
        viewLists.set(type, { views: null, failed: true });
        if (s.display === "grid" && s.type === type) draw();
      },
    );
  };

  /**
   * A heatmap's groups of people (the workload model's group field), read once: loading, failed, off (no workload
   * model), or the groups by name. @type {{ state: "loading" | "failed" | "off" | "ready", groups: { id: number, name: string }[] } | null}
   */
  let heatGroups = null;
  const loadGroups = () => {
    heatGroups = { state: "loading", groups: [] };
    loadUiSettings()
      .then(async (ui) => {
        const model = workloadModelOf(ui);
        if (!model) return { state: /** @type {const} */ ("off"), groups: [] };
        const groupType = model.group ? schema.entityTypes.find((x) => x.key === model.person)?.fields.find((f) => f.key === model.group)?.targets?.[0] : undefined;
        if (!groupType) return { state: /** @type {const} */ ("ready"), groups: [] };
        const display = schema.entityTypes.find((x) => x.key === groupType)?.displayField;
        const r = await api("POST", "/query", { type: groupType, limit: 500 });
        const groups = (r.records ?? [])
          .map((/** @type {any} */ x) => ({ id: x.id, name: String((display ? x.fields[display] : null) ?? x.fields.name ?? x.fields.code ?? `#${x.id}`) }))
          .sort((/** @type {{ name: string }} */ a, /** @type {{ name: string }} */ b) => a.name.localeCompare(b.name));
        return { state: /** @type {const} */ ("ready"), groups };
      })
      .then(
        (next) => {
          heatGroups = next;
          if (s.display === "workload") draw();
        },
        () => {
          heatGroups = { state: "failed", groups: [] };
          if (s.display === "workload") draw();
        },
      );
  };

  /** The settings of a heatmap: how many weeks, from which, and whose. */
  function heatRows() {
    if (!heatGroups) loadGroups();
    const g = /** @type {NonNullable<typeof heatGroups>} */ (heatGroups);
    const weekChoices = [...new Set([...HEAT_WEEK_CHOICES, s.weeks])].sort((a, b) => a - b);
    const weeks = select("weeks", weekChoices.map((n) => ({ value: String(n), label: t("workload.weekCount", { count: n }) })), String(s.weeks), (v) => {
      s = { ...s, weeks: Number(v) };
    });
    const startChoices = [...new Set([...HEAT_STARTS, s.start])].sort((a, b) => a - b);
    const start = select(
      "start",
      startChoices.map((n) => ({ value: String(n), label: n === 0 ? t("heatWidget.thisWeek") : n > 0 ? t("heatWidget.startWeek", { count: n }) : t("heatWidget.startBack", { count: -n }) })),
      String(s.start),
      (v) => {
        s = { ...s, start: Number(v) };
      },
    );
    /** @type {HTMLElement | null} */
    let group = null;
    if (g.state === "loading") group = h("span", { class: "ct-muted", role: "status" }, t("heatWidget.groupsLoading"));
    else if (g.state === "failed")
      group = h(
        "span",
        { class: "ct-form__error", role: "alert" },
        t("overview.failed"),
        " ",
        h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => (loadGroups(), draw()) }, t("overview.retry")),
      );
    else if (g.groups.length || s.group !== null) {
      const known = g.groups.some((x) => x.id === s.group);
      group = select(
        "group",
        [
          { value: "", label: t("heatWidget.everyone") },
          ...(s.group !== null && !known ? [{ value: String(s.group), label: `#${s.group}` }] : []),
          ...g.groups.map((x) => ({ value: String(x.id), label: x.name })),
        ],
        s.group === null ? "" : String(s.group),
        (v) => {
          s = { ...s, group: v ? Number(v) : null };
        },
      );
    }
    return [
      formRow(t("heatWidget.weeks"), weeks, { id: weeks.id }),
      formRow(t("heatWidget.start"), start, { id: start.id }),
      group ? formRow(t("heatWidget.group"), group, { id: idOf("group") }) : null,
      g.state === "off" ? hintLine(t("heatWidget.off")) : null,
    ];
  }

  /**
   * The record a web page, an activity feed or a record's fields shows (ADR-0103 slice 4): the one chosen in a grid or a
   * strip of the page, or the page's own record on a dashboard about a type.
   */
  function recordRow() {
    const candidates = followCandidates(page.widgets, base?.key ?? PREVIEW_KEY).filter((x) => isRowSource(/** @type {any} */ (x)) && (s.display !== "fields" || x.type === s.type));
    const typeLabel = contextType ? (typeOf(contextType)?.label ?? contextType) : "";
    const onPage = contextType && (s.display !== "fields" || s.type === contextType);
    const none = s.display === "activity" ? t(page.projectId === null ? "activityWidget.everywhere" : "activityWidget.project") : s.display === "web" ? t("webWidget.noRecord") : null;
    const value = linked.follow ? linked.follow.source : linked.context !== null && onPage ? "#record" : "";
    const el = select(
      "record",
      [
        ...(none !== null || value === "" ? [{ value: "", label: none ?? t("fieldsWidget.pickRecord") }] : []),
        ...(onPage ? [{ value: "#record", label: t("linked.thisRecord", { type: typeLabel }) }] : []),
        ...(linked.follow && !candidates.some((x) => x.key === linked.follow?.source) ? [{ value: linked.follow.source, label: linked.follow.source }] : []),
        ...candidates.map((x) => ({ value: x.key, label: t("linked.chosenIn", { source: page.titleOf(x) }) })),
      ],
      value,
      (v) => {
        linked.follow = v && v !== "#record" ? { source: v, path: "" } : null;
        linked.context = v === "#record" ? "" : null;
      },
    );
    return formRow(t(s.display === "activity" ? "activityWidget.of" : "fieldsWidget.record"), el, { id: el.id, hint: candidates.length || onPage ? null : t("linked.noRowSources") });
  }

  /** The rows a strip shows: how many pictures. */
  const rowsInput = (/** @type {number} */ max) => {
    const rows = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input ct-widget-editor__top", id: idOf("rows"), type: "number", min: "1", max: String(max), step: "1" }));
    rows.value = String(s.rows);
    rows.addEventListener("change", () => {
      const n = Math.round(Number(rows.value));
      s = { ...s, rows: Number.isFinite(n) ? Math.min(max, Math.max(1, n)) : s.rows };
      rows.value = String(s.rows);
      refresh();
    });
    return rows;
  };

  /** A type select for the displays that list records of any type the reader may see. */
  const rowTypeSelect = () =>
    select("type", gridTypes.map((x) => ({ value: x.key, label: x.labelPlural })), s.type, (v) => {
      update({ type: v, filter: null });
    });

  /** The settings of the widgets of slice 4: a web page, an activity feed, a record's fields, a strip of media. */
  function sliceFourRows() {
    if (s.display === "web") {
      const url = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input", id: idOf("url"), type: "url", inputmode: "url", maxlength: "2000", placeholder: "https://", spellcheck: "false" }));
      url.value = s.url;
      const status = h("p", { class: "ct-form__hint", role: "status", "aria-live": "polite" });
      const say = () => {
        const v = s.url.trim();
        const problem = v ? embedTemplateProblem(v) : null;
        let host = "";
        try {
          host = v && !problem ? new URL(v.replace(/\{[^}]*\}/g, "x")).host : "";
        } catch {
          host = "";
        }
        if (problem) render(status, h("span", { class: "ct-form__error" }, t("webWidget.badUrlDetail", { reason: problem })));
        else if (host && page.embedHosts && !hostAllowed(`https://${host}/`, page.embedHosts)) render(status, h("span", { class: "ct-form__error" }, t("webWidget.notListed", { host })));
        else render(status, null);
      };
      if (page.embedHosts === null) page.loadEmbedHosts();
      url.addEventListener("input", () => {
        s = { ...s, url: url.value };
        say();
        refresh();
      });
      say();
      // The tokens are read whole, not cut to one line like a hint.
      return [formRow(t("webWidget.url"), url, { id: url.id, wide: true }), h("p", { class: "ct-form__hint ct-muted" }, t("webWidget.urlHint")), status, recordRow()];
    }
    if (s.display === "activity") {
      const a = s.activity;
      const all = schema.entityTypes.filter((x) => x.enabled !== false);
      const setA = (/** @type {Partial<import("../lib/widget-editor.js").ActivityChoices>} */ change, /** @type {string} */ focus) => {
        s = { ...s, activity: { ...s.activity, ...change } };
        draw(focus);
      };
      const typeBoxes = h(
        "fieldset",
        { class: "ct-form__checks ct-widget-editor__checks" },
        h("legend", { class: "ct-label" }, t("activityWidget.types")),
        all.map((x, i) => {
          const on = a.types.includes(x.key);
          const box = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", id: idOf(`atype-${i}`), checked: on, disabled: !on && a.types.length >= MAX_ACTIVITY_TYPES }));
          box.addEventListener("change", () => setA({ types: box.checked ? [...a.types, x.key] : a.types.filter((k) => k !== x.key) }, box.id));
          return h("label", { class: "ct-check" }, box, x.labelPlural);
        }),
      );
      const kindBoxes = h(
        "fieldset",
        { class: "ct-form__checks" },
        h("legend", { class: "ct-label" }, t("activityWidget.kinds")),
        ACTIVITY_KINDS.map((k) => {
          const box = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", id: idOf(`kind-${k}`), checked: a.kinds.includes(k) }));
          box.addEventListener("change", () => setA({ kinds: box.checked ? [...a.kinds, k] : a.kinds.filter((x) => x !== k) }, box.id));
          return h("label", { class: "ct-check" }, box, t(`activityWidget.kind.${k}`));
        }),
      );
      const related = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", id: idOf("related"), checked: a.related }));
      related.addEventListener("change", () => setA({ related: related.checked }, related.id));
      const limit = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input ct-widget-editor__top", id: idOf("limit"), type: "number", min: "1", max: String(MAX_ACTIVITY_LIMIT), step: "1" }));
      limit.value = String(a.limit);
      limit.addEventListener("change", () => {
        const n = Math.round(Number(limit.value));
        s = { ...s, activity: { ...s.activity, limit: Number.isFinite(n) ? Math.min(MAX_ACTIVITY_LIMIT, Math.max(1, n)) : a.limit } };
        limit.value = String(s.activity.limit);
        refresh();
      });
      const onRecord = linked.follow !== null || linked.context !== null;
      return [
        recordRow(),
        onRecord ? h("div", { class: "ct-form__field ct-form__field--check" }, h("label", { class: "ct-check" }, related, t("activityWidget.related"))) : null,
        kindBoxes,
        typeBoxes,
        hintLine(t("activityWidget.typesHint", { max: MAX_ACTIVITY_TYPES })),
        formRow(t("activityWidget.limit"), limit, { id: limit.id }),
      ];
    }
    if (s.display === "fields") {
      const type = typeOf(s.type);
      const choices = type ? fieldChoices(/** @type {any} */ (type)) : [];
      const boxes = h(
        "fieldset",
        { class: "ct-form__checks ct-widget-editor__checks" },
        h("legend", { class: "ct-label" }, t("fieldsWidget.fields")),
        choices.map((f, i) => {
          const on = s.fields.includes(f.key);
          const box = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", id: idOf(`field-${i}`), checked: on, disabled: !on && s.fields.length >= MAX_RECORD_FIELDS }));
          box.addEventListener("change", () => {
            s = { ...s, fields: box.checked ? [...s.fields, f.key] : s.fields.filter((k) => k !== f.key) };
            draw(box.id);
          });
          return h("label", { class: "ct-check" }, box, f.label);
        }),
      );
      return [formRow(t("widgetEditor.type"), rowTypeSelect(), { id: idOf("type") }), recordRow(), boxes, hintLine(t("fieldsWidget.hint", { max: MAX_RECORD_FIELDS }))];
    }
    // A strip of media: the newest records of a type with their pictures; follows and the page's record as any list.
    return [formRow(t("widgetEditor.type"), rowTypeSelect(), { id: idOf("type") }), filterControl(), formRow(t("stripWidget.rows"), rowsInput(MAX_VIEW_ROWS), { id: idOf("rows") })];
  }

  /** The settings of a grid or a note (PR 4): a saved view and its rows, or the note's text. */
  function otherRows() {
    if (s.display === "workload") return heatRows();
    if (s.display === "web" || s.display === "activity" || s.display === "fields" || s.display === "strip") return sliceFourRows();
    if (s.display === "note") {
      const text = /** @type {HTMLTextAreaElement} */ (h("textarea", { class: "ct-input ct-widget-editor__text", id: idOf("text"), rows: "10", maxlength: String(NOTE_MAX) }));
      text.value = s.text;
      text.addEventListener("input", () => {
        s = { ...s, text: text.value };
        refresh();
      });
      return [formRow(t("noteWidget.text"), text, { id: text.id, wide: true, hint: t("noteWidget.hint") })];
    }
    const typeSelect = select("type", gridTypes.map((x) => ({ value: x.key, label: x.labelPlural })), s.type, (v) => {
      s = { ...s, type: v, view: null, grid: null, filter: null };
      copying = null;
    });
    // Where the rows come from (ADR-0103 slice 2): set up here, or a saved view. Leaving a view copies its settings.
    const sourceSelect = select("source", [{ value: "here", label: t("gridWidget.here") }, { value: "view", label: t("gridWidget.fromView") }], s.source, (v) => {
      const from = s.source === "view" ? s.view : null;
      s = { ...s, source: v === "view" ? "view" : "here" };
      copying = null;
      if (s.source === "here" && from !== null) {
        s = { ...s, grid: null };
        void copyView(from, s.type);
      }
    });
    const head = [formRow(t("gridWidget.source"), sourceSelect, { id: sourceSelect.id, hint: t(s.source === "here" ? "gridWidget.hereHint" : "gridWidget.viewHint") }), formRow(t("widgetEditor.type"), typeSelect, { id: typeSelect.id })];
    if (s.source === "here") return [...head, ...inPlaceRows()];
    const list = viewLists.get(s.type);
    if (s.type && !list) loadViews(s.type);
    /** @type {HTMLElement} */
    let viewControl;
    if (!s.type) viewControl = h("span", { class: "ct-muted" }, t("widgetEditor.noType"));
    else if (!list || (list.views === null && !list.failed)) viewControl = h("span", { class: "ct-muted", role: "status" }, t("viewWidget.loadingViews"));
    else if (list.failed)
      viewControl = h(
        "span",
        { class: "ct-form__error", role: "alert" },
        t("viewWidget.viewsFailed"),
        " ",
        h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => (loadViews(s.type), draw()) }, t("overview.retry")),
      );
    else if (!list.views?.length) viewControl = h("span", { class: "ct-muted" }, t("viewWidget.noViews"));
    else {
      const views = list.views;
      // A view no longer listed (deleted, not shared any more) is named so the choice is not silently changed.
      const missing = s.view !== null && !views.some((v) => v.id === s.view);
      viewControl = select(
        "view",
        [
          ...(s.view === null ? [{ value: "", label: t("viewWidget.pickView") }] : []),
          ...(missing ? [{ value: String(s.view), label: t("viewWidget.missingView", { id: String(s.view) }) }] : []),
          ...views.map((v) => ({ value: String(v.id), label: v.shared ? v.name : t("viewWidget.personal", { name: v.name }) })),
        ],
        s.view === null ? "" : String(s.view),
        (v) => {
          s = { ...s, view: v ? Number(v) : null };
        },
      );
    }
    const rows = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input ct-widget-editor__top", id: idOf("rows"), type: "number", min: "1", max: String(MAX_VIEW_ROWS), step: "1" }));
    rows.value = String(s.rows);
    rows.addEventListener("change", () => {
      const n = Math.round(Number(rows.value));
      s = { ...s, rows: Number.isFinite(n) ? Math.min(MAX_VIEW_ROWS, Math.max(1, n)) : s.rows };
      rows.value = String(s.rows);
      refresh();
    });
    return [
      ...head,
      formRow(t("viewWidget.view"), viewControl, { id: idOf("view"), hint: t("viewWidget.viewHint") }),
      formRow(t("viewWidget.rows"), rows, { id: rows.id, hint: t("viewWidget.rowsHint", { max: MAX_VIEW_ROWS }) }),
    ];
  }

  /** @param {string} key */
  const sourceTitle = (key) => {
    const w = page.widgets.find((x) => x.key === key);
    return w ? page.titleOf(w) : key;
  };

  /** The link paths a follower may take to its source, and the widgets it may follow. */
  const followChoices = () => {
    const sources = s.type ? followCandidates(page.widgets, base?.key ?? PREVIEW_KEY) : [];
    const source = linked.follow ? sources.find((x) => x.key === linked.follow?.source) : undefined;
    const paths = source?.type ? followPaths(schema, s.type, source.type, isRowSource(/** @type {any} */ (source))) : [];
    return { sources, source, paths };
  };

  /** What stops the linked settings from saving, as a translation key, or null. */
  const linkProblem = () => {
    if (s.display === "fields" && !linked.follow && (linked.context === null || s.type !== contextType)) return "fieldsWidget.noRecord";
    if (followsRecord(s)) {
      if (!linked.follow) return null;
      const src = page.widgets.find((x) => x.key === linked.follow?.source);
      return src && isRowSource(/** @type {any} */ (src)) ? null : "linked.noSource";
    }
    if (!linked.follow || s.display === "note" || s.display === "workload") return null;
    const { source, paths } = followChoices();
    if (!source) return "linked.noSource";
    return paths.some((p) => p.path === linked.follow?.path) ? null : "linked.noPath";
  };

  /**
   * The linked settings (ADR-0103): the widget this one follows and through which link, and on a dashboard about a
   * record, the link to that record.
   */
  function linkedRows() {
    if (!s.type || s.display === "note" || s.display === "workload" || followsRecord(s)) return null;
    const { sources, source, paths } = followChoices();
    // A source no longer on the page, or a path that no longer fits, is fixed here rather than saved broken.
    if (linked.follow && source && !paths.some((p) => p.path === linked.follow?.path) && paths[0]) linked.follow = { source: source.key, path: paths[0].path };
    const pathLabel = (/** @type {{ path: string, labels: string[] }} */ p) => (p.path === "" ? t("linked.same") : p.labels.join(" → "));
    const follows = select(
      "follow",
      [{ value: "", label: t("widgetEditor.none") }, ...(linked.follow && !source ? [{ value: linked.follow.source, label: linked.follow.source }] : []), ...sources.map((x) => ({ value: x.key, label: page.titleOf(x) }))],
      linked.follow?.source ?? "",
      (v) => {
        const next = sources.find((x) => x.key === v);
        const first = next?.type ? followPaths(schema, s.type, next.type, isRowSource(/** @type {any} */ (next)))[0] : undefined;
        linked.follow = v ? { source: v, path: first?.path ?? "" } : null;
      },
    );
    /** @type {HTMLElement | null} */
    let through = null;
    if (linked.follow && source) {
      through = paths.length
        ? select("through", paths.map((p) => ({ value: p.path, label: pathLabel(p) })), linked.follow.path, (v) => {
            if (linked.follow) linked.follow = { ...linked.follow, path: v };
          })
        : h("span", { class: "ct-form__error", role: "alert" }, t("linked.noPath"));
    }
    /** @type {HTMLElement | null} */
    let record = null;
    if (contextType) {
      const recordPaths = followPaths(schema, s.type, contextType, true);
      const match = recordPaths.find((p) => p.path === linked.context || stripHint(p.path) === linked.context);
      const known = linked.context === null || match !== undefined;
      record = select(
        "record",
        [
          { value: "#none", label: t("widgetEditor.none") },
          ...(known ? [] : [{ value: String(linked.context), label: String(linked.context) }]),
          ...recordPaths.map((p) => ({ value: p.path, label: p.path === "" ? t("linked.recordItself") : pathLabel(p) })),
        ],
        linked.context === null ? "#none" : (match?.path ?? linked.context),
        (v) => {
          linked.context = v === "#none" ? null : v;
        },
      );
    }
    const typeLabel = contextType ? (typeOf(contextType)?.label ?? contextType) : "";
    return formSection(t("linked.section"), [
      formRow(t("linked.follows"), follows, { id: follows.id, hint: t("linked.followsHint") }),
      through ? formRow(t("linked.through"), through, { id: idOf("through") }) : null,
      record ? formRow(t("linked.record", { type: typeLabel }), record, { id: record.id, hint: t("linked.recordHint", { type: typeLabel }) }) : null,
    ].filter(Boolean));
  }

  /** Draws the settings for the choices as they are now; focus returns to the control that changed. @param {string} [focus] */
  function draw(focus) {
    if (!isChartDisplay(s.display)) {
      render(
        element,
        formRow(t("widgetEditor.title"), title, { id: title.id }),
        formRow(
          t("widgetEditor.display"),
          select("display", EDITOR_DISPLAYS.map((d) => ({ value: d, label: t(`widgetEditor.display.${d}`) })), s.display, (v) => update({ display: v })),
          { id: idOf("display") },
        ),
        ...otherRows(),
        linkedRows(),
      );
      if (focus) /** @type {HTMLElement | null} */ (element.querySelector(`#${focus}`))?.focus();
      refresh();
      return;
    }
    const fields = fieldsOf(s.type);
    const levels = groupLevels(s.display);
    const labels = LEVEL_LABELS[s.display] ?? [];
    const groupRows = levels.map((level, i) => {
      if (i > 0 && !s.groups[i - 1]?.field) return null;
      const g = s.groups[i];
      const allowed = fieldsOfKind(fields, level.kind).filter((f) => !s.groups.some((x, j) => j !== i && x.field === f.key));
      const options = [...(level.required ? [] : [{ value: "", label: t("widgetEditor.none") }]), ...allowed.map((f) => ({ value: f.key, label: f.label }))];
      if (!options.length) return null;
      const field = select(`group-${i}`, options, g?.field ?? "", (v) => {
        const groups = s.groups.slice(0, i);
        if (v) groups.push({ field: v, bucket: g?.field === v ? g.bucket : null }, ...s.groups.slice(i + 1));
        update({ groups });
      });
      const bucket = g?.bucket
        ? select(`bucket-${i}`, EDITOR_BUCKETS.map((b) => ({ value: b, label: t(`widgetEditor.bucket.${b}`) })), g.bucket, (v) => {
            update({ groups: s.groups.map((x, j) => (j === i ? { ...x, bucket: v } : x)) });
          })
        : null;
      if (bucket) bucket.setAttribute("aria-label", t("widgetEditor.bucket"));
      return formRow(t(labels[i] ?? "widgetEditor.by"), h("span", { class: "ct-widget-editor__inline" }, field, bucket), { id: field.id });
    });

    const numbers = measureFields(fields);
    const ops = opsFor(s.display).filter((o) => o === "count" || numbers.length);
    const op = select("op", ops.map((o) => ({ value: o, label: t(`widgetEditor.op.${o}`) })), s.op, (v) => update({ op: v }));
    const measure =
      s.op !== "count" && numbers.length
        ? select("measure", numbers.map((f) => ({ value: f.key, label: f.label })), s.measure ?? "", (v) => update({ measure: v }))
        : null;
    if (measure) measure.setAttribute("aria-label", t("widgetEditor.measureField"));

    const burn = s.display === "burnup" || s.display === "burndown";
    /** @type {HTMLElement | null} */
    let doneRows = null;
    if (burn) {
      const candidates = doneFields(fields);
      const doneField = select("done", [{ value: "", label: t("widgetEditor.none") }, ...candidates.map((f) => ({ value: f.key, label: f.label }))], s.done.field ?? "", (v) => update({ done: { field: v || null, values: [] } }));
      const field = candidates.find((f) => f.key === s.done.field);
      /** @type {{ value: unknown, label: string }[]} */
      const values = !field
        ? []
        : field.type === "checkbox"
          ? [
              { value: true, label: t("widgetEditor.checked") },
              { value: false, label: t("widgetEditor.unchecked") },
            ]
          : choicesOf(schema, /** @type {any} */ (field)).map((c) => ({ value: c.key, label: c.label ?? c.key }));
      const chosen = new Set(s.done.values.map((v) => JSON.stringify(v)));
      doneRows = h(
        "div",
        { class: "ct-form__rows" },
        formRow(t("widgetEditor.doneField"), doneField, { id: doneField.id, hint: t("widgetEditor.doneHint") }),
        values.length
          ? h(
              "fieldset",
              { class: "ct-form__checks" },
              h("legend", { class: "ct-label" }, t("widgetEditor.doneValues")),
              values.map((v, i) => {
                const box = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", id: idOf(`done-${i}`), checked: chosen.has(JSON.stringify(v.value)) }));
                box.addEventListener("change", () => {
                  const next = values.filter((x, j) => (j === i ? box.checked : chosen.has(JSON.stringify(x.value)))).map((x) => x.value);
                  s = { ...s, done: { ...s.done, values: next } };
                  draw(box.id);
                });
                return h("label", { class: "ct-check" }, box, v.label);
              }),
            )
          : null,
      );
    }

    const groupCount = s.groups.filter((g) => g.field).length;
    const keys = optionKeys(s.display, groupCount, s.op);
    if (keys.includes("top")) top.value = s.options.top === undefined ? "" : String(s.options.top);
    const sortSelect = keys.includes("sort")
      ? select("sort", [{ value: "", label: t("widgetEditor.sort.default") }, ...SORTS.map((x) => ({ value: x, label: t(`widgetEditor.sort.${x}`) }))], s.options.sort ?? "", (v) => {
          s = { ...s, options: { ...s.options, sort: v || undefined } };
        })
      : null;
    const optionRows = [
      keys.includes("top") ? formRow(t(s.display === "line" ? "widgetEditor.topSeries" : "widgetEditor.top"), top, { id: top.id, hint: t("widgetEditor.topHint") }) : null,
      sortSelect ? formRow(t("widgetEditor.sort"), sortSelect, { id: sortSelect.id }) : null,
      ...Object.keys(CHECKS)
        .filter((k) => keys.includes(k))
        .map((k) => check(k)),
    ].filter(Boolean);

    render(
      element,
      formRow(t("widgetEditor.title"), title, { id: title.id }),
      formRow(
        t("widgetEditor.display"),
        select("display", EDITOR_DISPLAYS.map((d) => ({ value: d, label: t(`widgetEditor.display.${d}`) })), s.display, (v) => update({ display: v })),
        { id: idOf("display") },
      ),
      formRow(
        t("widgetEditor.type"),
        select("type", types.map((x) => ({ value: x.key, label: x.labelPlural })), s.type, (v) => update({ type: v, filter: null, done: { field: null, values: [] }, options: { ...s.options, colors: undefined } })),
        { id: idOf("type") },
      ),
      ...groupRows,
      formRow(t("widgetEditor.measure"), h("span", { class: "ct-widget-editor__inline" }, op, measure), { id: op.id }),
      doneRows,
      filterControl(),
      linkedRows(),
      optionRows.length ? formSection(t("widgetEditor.options"), optionRows) : null,
      keys.includes("colors") ? formSection(t("widgetEditor.colors"), [colorsBox]) : null,
      hintLine(s.display === "kpi" && groupCount ? t("widgetEditor.kpiHint") : null),
    );
    if (focus) /** @type {HTMLElement | null} */ (element.querySelector(`#${focus}`))?.focus();
    refresh();
  }

  draw();

  void openForm({
    title: base ? t("widgetEditor.editTitle") : t("widgetEditor.addTitle"),
    submitLabel: base ? t("widgetEditor.save") : t("widgetEditor.add"),
    columns: false,
    aside: preview,
    fields: [{ key: "widget", label: t("widgetEditor.title"), type: "rows", element, read: () => s }],
    submit: async () => {
      const problem = problemOf(s, fieldsOf(s.type)) ?? linkProblem();
      if (problem) throw new FormError(t(problem));
      const widgets = await page.freshWidgets();
      if (base) {
        const at = widgets.findIndex((x) => x.key === base.key);
        // Removed by someone else meanwhile: saving would bring it back unasked.
        if (at < 0) throw new FormError(t("widgetEditor.gone"));
        const next = [...widgets];
        next[at] = build(base.key, /** @type {Widget} */ (widgets[at]));
        await page.saveWidgets(next);
      } else {
        if (widgets.length >= MAX_WIDGETS) throw new FormError(t("dashboard.tooMany"));
        await page.saveWidgets([...widgets, build(newKey(widgets, s.title || s.display), null)]);
      }
    },
  }).finally(() => {
    seq++;
    clearTimeout(timer);
    clearTimeout(quiet);
    links.removeEventListener(NAMES_EVENT, onNames);
    page.removeEventListener("ct-widget-async", onAsync);
  });
}
