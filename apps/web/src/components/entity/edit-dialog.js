// "Edit N records…" (stage p27): several fields of the selection in one dialog, each with its operation (set, clear,
// shift numbers and dates, add or remove list items), applied in one `POST /api/bulk/update`: one journal transaction,
// one Undo (ADR-0017). The server checks every record; when it refuses one, nothing is written, a dry run lists every
// record it would refuse, and the person chooses to apply to the others only or to cancel (ADR-0085).

import { t } from "../../i18n/index.js";
import { ApiError, api } from "../../lib/api.js";
import { MAX_BULK, bulkChanges, operationsFor, refusedAt, valuesHint } from "../../lib/bulk-edit.js";
import { h, render } from "../../lib/dom.js";
import { FormError, errorText, openForm } from "../../lib/form.js";
import { usedFields } from "../../lib/project-settings.js";
import { bulkRefusals, refusedForRecord } from "../../lib/refusals.js";
import { saveBulkChanges } from "../../lib/save.js";
import { choicesOf } from "../../lib/schema.js";
import { fieldInput, fieldText, isEditable, openLinkPicker, readInput } from "../../ui/fields.js";
import { readDuration } from "../../lib/duration.js";
import { icon } from "../../ui/icons.js";
import { openRefusalReview } from "./refusal-review.js";

/** A wait shorter than this shows no "Checking…" line (docs/ui-states.md rule 9). */
const QUIET_MS = 300;

/**
 * @typedef {import("../ct-grid.js").CtGrid} Page
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/bulk-edit.js").Operation} Operation
 * @typedef {{ field: Field, op: Operation, read: () => unknown, el: HTMLElement }} Row
 */

/** The fields the dialog offers: the type's own, editable, used in this project; not files or computed ones. */
/** @param {Page} page */
export function editableFields(page) {
  return usedFields(page.type?.fields ?? []).filter((f) => isEditable(f) && f.type !== "file" && f.type !== "image" && f.key !== "project");
}

/**
 * Opens the dialog for these records.
 * @param {Page} page
 * @param {number[]} ids
 * @param {string | null} [first] the field of the clicked column, shown first
 */
export async function openEditDialog(page, ids, first = null) {
  const type = page.type;
  const schema = page.schema;
  if (!type || !schema || !ids.length || ids.length > MAX_BULK) return false;
  const fields = editableFields(page);
  if (!fields.length) return false;
  // The records' names as the dialog opens: a refusal names the record even when it has left the view since
  // (deleted or changed by someone else meanwhile).
  /** @type {Map<number, string>} */
  const names = new Map();
  // The display field may be hidden from this reader (their role leaves it out of the type's fields): ids then.
  const display = type.fields.find((f) => f.key === type.displayField);
  for (const id of display ? ids : []) {
    const r = page.view?.records.get(id);
    const name = r && display ? fieldText(schema, display, r.fields[display.key]) : "";
    if (name) names.set(id, name);
  }
  /** @type {Row[]} */
  const rows = [];
  const list = h("div", { class: "ct-bulk-edit" });
  const addButton = h("button", { type: "button", class: "ct-link-button ct-bulk-edit__add", onclick: () => addRow() }, icon("plus", { size: 14 }), t("bulkEdit.addField"));
  const countLine = h("p", { class: "ct-form__note ct-bulk-edit__count", "aria-live": "polite" }, t("bulkEdit.willChange", { count: ids.length }));
  const box = h("div", { class: "ct-form__rows ct-bulk-edit__box" }, list, addButton, countLine);

  const redraw = () => {
    render(list, rows.map((r) => r.el));
    // A field once in the dialog: the other rows' pickers do not offer it again.
    for (const r of rows) {
      const select = /** @type {HTMLSelectElement | null} */ (r.el.querySelector(".ct-bulk-edit__field"));
      if (!select) continue;
      for (const option of select.options) option.disabled = option.value !== r.field.key && rows.some((o) => o.field.key === option.value);
    }
    addButton.hidden = rows.length >= fields.length;
  };

  /**
   * One row: the field, its operation, its value, what the records hold now.
   * @param {Field} field
   * @param {Operation} [op]
   * @returns {Row}
   */
  const makeRow = (field, op) => {
    const ops = operationsFor(field);
    const chosen = op && ops.includes(op) ? op : /** @type {Operation} */ (ops[0]);
    const fieldSelect = h(
      "select",
      {
        class: "ct-input ct-bulk-edit__field",
        "aria-label": t("bulkEdit.field"),
        onchange: () => {
          const next = fields.find((f) => f.key === fieldSelect.value);
          if (next) replace(row, makeRow(next));
        },
      },
      fields.map((f) => h("option", { value: f.key, selected: f.key === field.key }, f.label)),
    );
    const opSelect = h(
      "select",
      { class: "ct-input ct-bulk-edit__op", "aria-label": t("bulkEdit.operation"), onchange: () => replace(row, makeRow(field, /** @type {Operation} */ (opSelect.value))) },
      ops.map((o) => h("option", { value: o, selected: o === chosen }, t(`bulkEdit.op.${o}`, { unit: field.type === "date" ? t("bulkEdit.days") : "" }))),
    );
    /** @type {HTMLElement | null} */
    let valueEl = null;
    /** @type {() => unknown} */
    let read = () => null;
    if (chosen === "set" || chosen === "add" || chosen === "remove") {
      const editor = valueEditor(page, field);
      valueEl = editor.element;
      read = editor.read;
    } else if (chosen === "shift") {
      // A duration shifts by what people type ("1h", "-30m"), like its editor; other numbers by a plain number.
      const duration = field.type === "duration";
      const input = duration
        ? h("input", { class: "ct-input ct-bulk-edit__shift", type: "text", autocomplete: "off", spellcheck: "false", placeholder: t("field.durationHint"), "aria-label": t("bulkEdit.shiftBy") })
        : h("input", { class: "ct-input ct-bulk-edit__shift", type: "number", step: field.type === "date" || field.type === "timecode" ? "1" : "any", placeholder: field.type === "date" ? t("bulkEdit.shiftDays") : t("bulkEdit.shiftBy"), "aria-label": t("bulkEdit.shiftBy") });
      valueEl = h("span", { class: "ct-bulk-edit__shift-box" }, input, field.type === "date" ? h("span", { class: "ct-muted" }, t("bulkEdit.days")) : null);
      read = () => (input.value.trim() === "" ? null : duration ? (readDuration(input.value) ?? NaN) : Number(input.value));
    }
    const remove = h("button", { type: "button", class: "ct-row-more ct-bulk-edit__remove", title: t("bulkEdit.removeField"), "aria-label": t("bulkEdit.removeField"), onclick: () => removeRow(row) }, icon("x", { size: 14 }));
    /** @type {Row} */
    const row = {
      field,
      op: chosen,
      read,
      el: h(
        "div",
        { class: "ct-bulk-edit__row" },
        fieldSelect,
        opSelect,
        h("div", { class: "ct-bulk-edit__value" }, valueEl ?? h("span", { class: "ct-muted" }, chosen === "clear" ? t("bulkEdit.clearHint") : "")),
        remove,
        h("p", { class: "ct-form__hint ct-muted ct-bulk-edit__now" }, hintText(page, field, ids)),
      ),
    };
    return row;
  };

  /** @param {Row} old @param {Row} next */
  const replace = (old, next) => {
    rows.splice(rows.indexOf(old), 1, next);
    redraw();
    /** @type {HTMLElement | null} */ (next.el.querySelector(".ct-bulk-edit__value input, .ct-bulk-edit__value select, .ct-bulk-edit__value button"))?.focus();
  };
  /** @param {Row} row */
  const removeRow = (row) => {
    rows.splice(rows.indexOf(row), 1);
    redraw();
  };
  const addRow = () => {
    const next = fields.find((f) => !rows.some((r) => r.field.key === f.key));
    if (!next) return;
    rows.push(makeRow(next));
    redraw();
    /** @type {HTMLElement | null} */ (rows.at(-1)?.el.querySelector(".ct-bulk-edit__field"))?.focus();
  };

  rows.push(makeRow(fields.find((f) => f.key === first) ?? /** @type {Field} */ (fields[0])));
  redraw();

  return openForm({
    title: t("bulkEdit.title", { count: ids.length, type: ids.length === 1 ? type.label : type.labelPlural || type.label }),
    submitLabel: t("batch.apply", { count: ids.length }),
    columns: false,
    fields: [{ key: "rows", label: "", type: "rows", element: box, read: () => rows.map((r) => ({ field: r.field, op: r.op, value: r.read() })) }],
    submit: async (v) => {
      let changes;
      try {
        changes = bulkChanges(v.rows);
      } catch (e) {
        const err = /** @type {{ code?: string, field?: string }} */ (e);
        throw new FormError(t(`bulkEdit.error.${err.code ?? "nothing"}`, { field: err.field ?? "" }));
      }
      try {
        await saveBulkChanges(type.key, ids, changes.set, changes.compute);
      } catch (e) {
        if (ids.length < 2 || !refusedForRecord(e)) throw new FormError(refusalText(ids, names, fields, e));
        await reviewRefusals(page, ids, names, fields, changes, e, countLine);
      }
    },
  });
}

/**
 * After the write was refused for a record: a dry run lists every record it would refuse, and the review lets the
 * person apply to the others only. Resolves when the others were written (the edit dialog then closes); throws a
 * FormError that keeps the edit dialog open otherwise.
 * @param {Page} page
 * @param {number[]} ids
 * @param {Map<number, string>} names
 * @param {Field[]} fields
 * @param {{ set: Record<string, unknown>, compute: Record<string, object> }} changes
 * @param {unknown} refusal the real write's refusal
 * @param {HTMLElement} countLine
 */
async function reviewRefusals(page, ids, names, fields, changes, refusal, countLine) {
  const type = /** @type {NonNullable<Page["type"]>} */ (page.type);
  const body = { type: type.key, ids, expectedCount: ids.length, dryRun: true, ...(Object.keys(changes.set).length ? { set: changes.set } : {}), ...(Object.keys(changes.compute).length ? { compute: changes.compute } : {}) };
  const timer = setTimeout(() => (countLine.textContent = t("refusals.checking", { count: ids.length })), QUIET_MS);
  /** @type {any} */
  let answer;
  try {
    answer = await api("POST", "/bulk/update", body);
  } catch {
    // The list could not be made: the first refusal still says what stopped the edit.
    throw new FormError(refusalText(ids, names, fields, refusal));
  } finally {
    clearTimeout(timer);
    countLine.textContent = t("bulkEdit.willChange", { count: ids.length });
  }
  const summary = bulkRefusals(ids, answer);
  // Nothing refused now: the records changed since the write; say what it was refused for and let them try again.
  if (!summary.total) throw new FormError(refusalText(ids, names, fields, refusal));
  const outcome = await openRefusalReview({
    summary,
    count: ids.length,
    name: (id) => names.get(id) ?? "",
    fieldLabel: (key) => fields.find((f) => f.key === key)?.label ?? page.type?.fields.find((f) => f.key === key)?.label ?? key,
    href: (id) => page.titleHref(page.view?.records.get(id) ?? /** @type {any} */ ({ type: type.key, id, projectId: page.projectId })),
    apply: (allowed) => saveBulkChanges(type.key, allowed, changes.set, changes.compute),
  });
  if (outcome !== "applied") throw new FormError(t("refusals.notApplied", { count: summary.total, total: ids.length }));
}

/**
 * What the loaded records hold now in a field, as a hint under its row.
 * @param {Page} page
 * @param {Field} field
 * @param {number[]} ids
 */
function hintText(page, field, ids) {
  const schema = page.schema;
  const records = page.view?.records;
  if (!schema || !records) return "";
  const values = [];
  for (const id of ids) {
    const r = records.get(id);
    if (r) values.push(r.fields[field.key] ?? null);
  }
  if (!values.length) return "";
  const hint = valuesHint(values, (value) => fieldText(schema, field, value));
  const partial = values.length < ids.length ? ` ${t("bulkEdit.nowLoaded", { count: values.length })}` : "";
  switch (hint.kind) {
    case "empty":
      return t("bulkEdit.nowEmpty") + partial;
    case "one":
      return t("bulkEdit.nowOne", { value: hint.text }) + partial;
    case "few":
      return t("bulkEdit.nowFew", { count: hint.count, values: hint.texts.join(", ") }) + partial;
    default:
      return t("bulkEdit.nowMixed", { count: hint.count }) + partial;
  }
}

/**
 * Why the server refused the edit, naming the record it stopped at (`operation N` is the N-th selected id) and the
 * field when the server named one. Nothing was written in any case.
 * @param {number[]} ids
 * @param {Map<number, string>} names
 * @param {Field[]} fields
 * @param {unknown} e
 */
export function refusalText(ids, names, fields, e) {
  if (!(e instanceof ApiError)) return errorText(e);
  const at = refusedAt(e.message);
  if (!at || (e.status !== 400 && e.status !== 403 && e.status !== 409)) return e.status === 409 ? t("bulkEdit.selectionChanged") : errorText(e);
  const id = ids[at.index];
  const record = id === undefined ? "" : (names.get(id) ?? `#${id}`);
  // 409 on an update without a version: the record is gone or outside the reader's row rules (ADR-0017).
  if (e.status === 409) return t("bulkEdit.unreachable", { record });
  const reason = e.status === 403 ? t("bulkEdit.notAllowed") : at.reason;
  const label = at.field ? (fields.find((f) => f.key === at.field)?.label ?? at.field) : null;
  return label ? t("bulkEdit.refusedField", { record, field: label, reason }) : t("bulkEdit.refused", { record, reason });
}

/**
 * An input for one value of a field, as the bulk edits take it: a link picker, a choice list, checkboxes for a list of
 * choices, or the field's own text input. `read` throws a FormError for text that is not a value of the type.
 * @param {Page} page
 * @param {import("../../lib/schema.js").Field} field
 * @returns {{ element: HTMLElement, read: () => unknown }}
 */
export function valueEditor(page, field) {
  /** @type {unknown} */
  let value = field.type === "multi_entity" ? [] : null;
  /** @type {HTMLElement} */
  let element;
  /** @type {() => unknown} */
  let read = () => value;
  if (field.type === "entity" || field.type === "multi_entity") {
    const name = h("span", { class: "ct-muted" }, t("batch.nothingChosen"));
    element = h(
      "button",
      {
        type: "button",
        class: "ct-button",
        onclick: (e) =>
          openLinkPicker(/** @type {HTMLElement} */ (e.currentTarget), field, value, page.fieldCtx, (next) => {
            value = next;
            name.textContent = Array.isArray(next) ? t("batch.chosenCount", { count: next.length }) : next ? t("batch.chosenOne") : t("batch.nothingChosen");
          }),
      },
      name,
    );
  } else if (field.type === "checkbox") {
    const box = h("input", { type: "checkbox" });
    element = h("label", { class: "ct-check" }, box, field.label);
    read = () => box.checked;
  } else if (field.type === "status" || field.type === "enum") {
    const select = h(
      "select",
      { class: "ct-input" },
      // No choice made yet, also for a required field (else its first choice would be written unasked).
      h("option", { value: "", selected: true, disabled: field.required }, "—"),
      choicesOf(page.schema, field)
        .filter((c) => !c.hidden)
        .map((c) => h("option", { value: c.key }, c.label ?? c.key)),
    );
    element = select;
    read = () => select.value || null;
  } else if (field.type === "multi_enum") {
    const boxes = choicesOf(page.schema, field)
      .filter((c) => !c.hidden)
      .map((c) => ({ key: c.key, box: h("input", { type: "checkbox" }), label: c.label ?? c.key }));
    element = h("div", {}, boxes.map((x) => h("label", { class: "ct-check" }, x.box, x.label)));
    read = () => boxes.filter((x) => x.box.checked).map((x) => x.key);
  } else {
    const input = fieldInput(field, null, { commit: () => {}, cancel: () => {}, invalid: () => {} }); // the form reports it on submit
    element = input;
    read = () => {
      const parsed = readInput(field, input);
      // Text that is not a value of the type must not clear the field on every chosen record.
      if (!parsed.ok) throw new FormError(t("field.invalid", { field: field.label }));
      return parsed.value;
    };
  }
  return { element, read };
}
