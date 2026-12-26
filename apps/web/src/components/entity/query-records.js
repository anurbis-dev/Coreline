// The records behind a query field's value (ADR-0104): a live list in the page's right pane (the inspector's slot) or
// the phone sheet. The server says which records (a filter in the shared language, as the reader); the list is a
// normal live view of that filter, so records that start or stop matching come and go by delta (rule 5).

import { t } from "../../i18n/index.js";
import { ApiError, api, errorMessageKey } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { CHANGE_EVENT } from "../../lib/live-view.js";
import { DRILL_PAGE, drillGridHref, drillKind, drillPath } from "../../lib/query-drill.js";
import { linkedColumns, recordHref } from "../../lib/record-paths.js";
import { navigate } from "../../lib/router.js";
import { saveField } from "../../lib/save.js";
import { rereadFields, volatileFields } from "../../lib/schema.js";
import { views } from "../../lib/views.js";
import { fieldText, fieldView } from "../../ui/fields.js";
import { icon } from "../../ui/icons.js";
import { openSheet } from "../../ui/sheet.js";
import { showError } from "../../ui/toast.js";

/**
 * @typedef {import("../../lib/schema.js").Schema} Schema
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/live-view.js").RecordData} RecordData
 * @typedef {import("../../lib/query-drill.js").Drill} Drill
 * @typedef {{ schema: Schema, projectId: number | null, record: RecordData, field: Field }} DrillTarget
 *   `record`: the source record, whose value was clicked
 */

/** How long a wait is not shown (docs/ui-states.md, rule 9). */
const QUIET_MS = 300;
/** Columns beside the name: the pane is narrow, so choices (statuses) first, then the type's first fields. */
const MAX_COLUMNS = 4;

/** The reader's time zone, for relative dates in a definition, as record reads send it. */
function readerZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** The reader's time zone as a request field, when known. */
function zone() {
  const timeZone = readerZone();
  return timeZone ? { timeZone } : {};
}

/**
 * The name of a record as its type shows it.
 * @param {Schema} schema
 * @param {RecordData} record
 */
function recordName(schema, record) {
  const type = schema.entityTypes.find((x) => x.key === record.type);
  const display = type?.displayField ? type.fields.find((f) => f.key === type.displayField) : undefined;
  return (display ? fieldText(schema, display, record.fields[display.key]) : "") || `#${record.id}`;
}

/**
 * A latest-style query field of a field (a status, a code): opens the record its value comes from, as the reader finds
 * it. A failure says so in a toast; nothing else changes.
 * @param {DrillTarget} target
 */
export async function openLatest(target) {
  try {
    /** @type {Drill} */
    const drill = await api("GET", drillPath({ type: target.record.type, id: target.record.id }, target.field.key, readerZone()));
    if (drill.latest) navigate(recordHref(target.schema, drill.latest, target.projectId ?? target.record.projectId ?? null));
    else showError(t("drill.noLatest", { field: target.field.label }));
  } catch (e) {
    showError(e instanceof ApiError && e.status === 404 ? t("drill.unavailable") : t(errorMessageKey(e)));
  }
}

/**
 * Opens a drill-down where no pane takes it: the list in the phone sheet, or for latest the record.
 * @param {DrillTarget} target
 * @returns {{ close: () => void } | null} the sheet, when one opened
 */
export function openDrillSheet(target) {
  if (drillKind(target.field) === "record") {
    void openLatest(target);
    return null;
  }
  const pane = new QueryRecords({ docked: false, onClose: () => sheet.close() });
  const sheet = openSheet({ content: pane.el, label: target.field.label, onClose: () => pane.dispose() });
  pane.show(target);
  return sheet;
}

export class QueryRecords {
  /** @type {DrillTarget | null} */
  target = null;
  /** @type {Drill | null} the server's answer for the target */
  drill = null;
  /** @type {import("../../lib/live-view.js").LiveView | null} */
  view = null;
  /** @type {(() => void) | null} */
  release = null;
  /** @type {string | null} the error shown, as a message */
  error = null;
  /** Whether a wait has lasted long enough to be shown. */
  slow = false;
  /** Rows shown; "Show more" adds a page. */
  limit = DRILL_PAGE;
  ticket = 0;
  frame = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  slowTimer = undefined;
  body = h("div", { class: "ct-drill__body" });
  head = h("div", { class: "ct-drill__head" });
  onChange = () => this.schedule();

  /**
   * @param {{ onClose: () => void, docked: boolean, onShow?: (target: DrillTarget) => void }} o `docked`: in the page's
   *   right pane (else in the phone sheet, whose own close button is enough); `onShow`: the list now shows another
   *   value (the page moves its source row's mark)
   */
  constructor(o) {
    this.options = o;
    this.el = h("aside", { class: `ct-drill${o.docked ? " ct-drill--docked" : ""}`, "aria-label": t("drill.label") }, this.head, this.body);
    this.el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented || !o.docked) return;
      const target = /** @type {Element} */ (e.target);
      if (target.closest("input, textarea, select, dialog")) return;
      e.preventDefault();
      o.onClose();
    });
  }

  /**
   * Shows the records behind a value, in place of what the pane showed.
   * @param {DrillTarget} target
   */
  show(target) {
    this.stopView();
    this.target = target;
    this.drill = null;
    this.error = null;
    this.limit = DRILL_PAGE;
    void this.load();
    this.options.onShow?.(target);
  }

  /** Reads the drill-down, then opens its live view. */
  async load() {
    const target = this.target;
    if (!target) return;
    const ticket = ++this.ticket;
    this.error = null;
    this.waiting();
    this.draw();
    try {
      /** @type {Drill} */
      const drill = await api("GET", drillPath({ type: target.record.type, id: target.record.id }, target.field.key, readerZone()));
      if (ticket !== this.ticket) return;
      this.drill = drill;
      this.openView(target.schema, drill);
    } catch (e) {
      if (ticket !== this.ticket) return;
      // A 404 is not "missing": the value is one the reader may not drill into (a hidden field, record or child type).
      this.error = e instanceof ApiError && e.status === 404 ? t("drill.unavailable") : t(errorMessageKey(e));
    }
    this.draw();
  }

  /**
   * @param {Schema} schema
   * @param {Drill} drill
   */
  openView(schema, drill) {
    const fields = schema.entityTypes.find((x) => x.key === drill.type)?.fields ?? [];
    const { view, release } = views.open(
      // In the reader's time zone, as the value was: relative dates in the definition agree (rule 4).
      { type: drill.type, filter: drill.filter, sort: [{ field: "id", dir: "asc" }], ...zone() },
      {
        fetchRecords: async (ids) => (await api("POST", "/query", { type: drill.type, filter: { field: "id", op: "in", value: ids }, limit: ids.length, ...zone() })).records,
        eager: DRILL_PAGE,
        pool: "record",
        computed: rereadFields(fields),
        volatile: volatileFields(fields),
      },
    );
    view.addEventListener(CHANGE_EVENT, this.onChange);
    this.view = view;
    this.release = release;
    if (!view.ready) this.waiting();
  }

  /** Starts the quiet time before a wait is shown. */
  waiting() {
    clearTimeout(this.slowTimer);
    this.slow = false;
    this.slowTimer = setTimeout(() => {
      this.slow = true;
      this.draw();
    }, QUIET_MS);
  }

  stopView() {
    this.view?.removeEventListener(CHANGE_EVENT, this.onChange);
    this.release?.();
    this.view = null;
    this.release = null;
  }

  dispose() {
    this.ticket++;
    clearTimeout(this.slowTimer);
    cancelAnimationFrame(this.frame);
    this.stopView();
  }

  schedule() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.draw());
  }

  /** Tries again after an error: the drill-down, or the view that was refused. */
  retry() {
    if (this.drill && this.target) {
      this.stopView();
      this.error = null;
      this.openView(this.target.schema, this.drill);
      this.draw();
    } else void this.load();
  }

  draw() {
    const target = this.target;
    if (!target) return;
    const { schema, record, field } = target;
    const drill = this.drill;
    const view = this.view;
    const type = drill ? schema.entityTypes.find((x) => x.key === drill.type) : undefined;
    const ready = Boolean(view?.ready);
    const sourceType = schema.entityTypes.find((x) => x.key === record.type);
    const fullHref = drill ? drillGridHref(schema, drill, target.projectId ?? record.projectId ?? null) : null;
    render(
      this.head,
      h(
        "div",
        { class: "ct-drill__titles" },
        h("h2", { class: "ct-drill__title" }, field.label, ready && view ? h("span", { class: "ct-count ct-num" }, view.ids.length) : null),
        h("p", { class: "ct-drill__source ct-muted" }, t("drill.source", { type: sourceType?.label ?? record.type, name: recordName(schema, record) })),
      ),
      drill && fullHref ? h("a", { class: "ct-link ct-drill__full", href: fullHref }, t("drill.openFull")) : null,
      this.options.docked ? h("button", { type: "button", class: "ct-tool ct-drill__close", title: t("drill.close"), "aria-label": t("drill.close"), onclick: () => this.options.onClose() }, icon("x")) : null,
    );
    const failure = this.error ?? (view?.error ? t("drill.viewError") : null);
    if (failure) {
      render(this.body, h("div", { class: "ct-drill__state", role: "alert" }, h("p", {}, failure), h("button", { type: "button", class: "ct-button", onclick: () => this.retry() }, t("drill.retry"))));
      return;
    }
    if (!drill || !view || !type || !ready) {
      // A type this schema does not show (switched off in the project): nothing to list here; the grid link stays.
      if (drill && !type) {
        clearTimeout(this.slowTimer);
        render(this.body, h("p", { class: "ct-drill__state ct-muted" }, t("drill.unavailable")));
      } else render(this.body, this.slow ? h("p", { class: "ct-drill__state ct-muted", role: "status" }, t("app.loading")) : "");
      return;
    }
    clearTimeout(this.slowTimer);
    if (!view.ids.length) {
      render(this.body, h("p", { class: "ct-drill__state ct-muted", role: "status" }, t("drill.empty", { type: type.labelPlural })));
      return;
    }
    render(this.body, this.drawRows(schema, type, drill, view, target));
  }

  /**
   * The list: the name, which opens the record, and the type's first columns, editable in place.
   * @param {Schema} schema
   * @param {EntityType} type
   * @param {Drill} drill
   * @param {import("../../lib/live-view.js").LiveView} view
   * @param {DrillTarget} target
   */
  drawRows(schema, type, drill, view, target) {
    const via = type.fields.find((f) => f.key === drill.via);
    const projectId = target.projectId ?? target.record.projectId ?? null;
    const all = via ? linkedColumns(type, via, { studioWide: projectId === null }) : [];
    const columns = [...all.filter((f) => f.type === "status" || f.type === "enum"), ...all.filter((f) => f.type !== "status" && f.type !== "enum")].slice(0, MAX_COLUMNS);
    const display = type.displayField ? type.fields.find((f) => f.key === type.displayField) : undefined;
    /** @type {import("../../ui/fields.js").FieldContext} */
    const ctx = {
      schema,
      projectId,
      save: (row, field, value) =>
        saveField(row, field, value, (saved) => {
          view.put(saved);
          this.schedule();
        }),
      // A query field of a listed record opens its own records here (the same pane), or its record.
      drill: (row, field) => {
        const next = { schema, projectId, record: row, field };
        if (drillKind(field) === "record") void openLatest(next);
        else this.show(next);
      },
    };
    const shown = view.ids.slice(0, this.limit);
    void view.ensure(0, shown.length).catch(() => {});
    // One grid for every row (rows are subgrids), so the columns line up whatever each row holds.
    const list = h("div", { class: "ct-record__linked ct-drill__list", role: "table", "aria-label": t("drill.listLabel", { field: target.field.label }), "data-pan": "" });
    list.style.gridTemplateColumns = `minmax(9rem, max-content) repeat(${columns.length}, minmax(6.5rem, max-content))`;
    render(
      list,
      h("div", { class: "ct-record__linked-row ct-record__linked-row--head", role: "row" }, h("span", { role: "columnheader" }, display?.label ?? "#"), columns.map((f) => h("span", { role: "columnheader" }, f.builtin && f.key === "project" ? t("grid.project") : f.label))),
      shown.map((id) => {
        const r = view.records.get(id);
        if (!r) return h("div", { class: "ct-record__linked-row", role: "row" }, h("span", { class: "ct-table__placeholder", role: "cell" }));
        return h(
          "div",
          { class: "ct-record__linked-row", role: "row", "data-id": String(id) },
          h("a", { class: "ct-table__title", role: "cell", href: recordHref(schema, { type: type.key, id }, projectId ?? r.projectId) }, display ? fieldText(schema, display, r.fields[display.key]) || `#${id}` : `#${id}`),
          columns.map((f) => h("span", { role: "cell" }, fieldView(f, r, ctx))),
        );
      }),
    );
    return [
      list,
      view.ids.length > shown.length
        ? h(
            "button",
            {
              type: "button",
              class: "ct-link-button ct-drill__more",
              onclick: () => {
                this.limit += DRILL_PAGE;
                this.draw();
              },
            },
            t("drill.showMore", { count: Math.min(DRILL_PAGE, view.ids.length - shown.length) }),
          )
        : null,
    ];
  }
}
