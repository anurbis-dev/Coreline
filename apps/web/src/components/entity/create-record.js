// "New …" on an entity page (ADR-0069): a dialog that creates one record, its fields grouped by the create form layout
// shared with the reader's role. Values are edited with the same editors as a record's cells, on a draft that only
// the Create button sends (one journaled batch, with Undo).

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { createOp, formFields, formGroups, missingValues } from "../../lib/create-form.js";
import { h, render } from "../../lib/dom.js";
import { errorText, formSection } from "../../lib/form.js";
import { useColumns } from "../../lib/form-layout.js";
import { sharedLayouts } from "../../lib/shared-layouts.js";
import { NAMES_EVENT, links } from "../../lib/links.js";
import { editField, fieldInput, fieldText, fieldView } from "../../ui/fields.js";
import { showUndo } from "../../ui/toast.js";

/**
 * @typedef {import("../../lib/schema.js").Schema} Schema
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/live-view.js").RecordData} RecordData
 */

/** Link types: their names may arrive after the dialog draws them. */
const LINKS = new Set(["entity", "multi_entity"]);

/** Types edited with a menu, a picker or a click rather than typed. */
const PICKED = new Set(["status", "enum", "multi_enum", "entity", "multi_entity", "checkbox"]);

/**
 * Opens the dialog. Resolves with the new record's id, or null when cancelled. `initial` fills fields in advance (the
 * record a linked tab belongs to); they stay editable.
 * @param {{ schema: Schema, type: EntityType, projectId: number | null, initial?: Record<string, unknown> }} o
 * @returns {Promise<number | null>}
 */
export function openCreateRecord(o) {
  // One at a time: a second click while the first dialog is open does nothing.
  if (document.querySelector("dialog.ct-create")) return Promise.resolve(null);
  const { schema, type, projectId } = o;
  const fields = formFields(type);
  const initial = Object.fromEntries(Object.entries(o.initial ?? {}).filter(([k]) => fields.some((f) => f.key === k)));
  /** Fields whose typed text could not be read: Create says so once instead of sending without them. */
  const unread = new Set();
  /** @type {RecordData} */
  const draft = { type: type.key, id: 0, version: 0, projectId, fields: { ...initial } };
  let created = /** @type {number | null} */ (null);

  const title = t("create.title", { type: type.label });
  const error = h("p", { class: "ct-form__error", role: "alert" });
  const submit = h("button", { type: "submit", class: "ct-button ct-button--primary", disabled: true }, t("create.submit"));
  // The dialog shows at once; the fields come when the shared form layout is read.
  const body = h("div", { class: "ct-create__groups", "aria-busy": "true" }, h("p", { class: "ct-muted" }, t("app.loading")));
  const dialog = h("dialog", { class: "ct-dialog ct-create", "aria-label": title });

  /** @type {import("../../ui/fields.js").FieldContext} */
  const ctx = {
    schema,
    projectId,
    save: async (_record, field, value) => {
      draft.fields[field.key] = value;
      unread.delete(field.key);
      // What was missing may be given now: the message goes until the next try.
      error.textContent = "";
      draw(field);
      return true;
    },
  };
  /** @type {Map<string, HTMLElement>} */
  const cells = new Map();
  /** @param {Field} f */
  const draw = (f) => {
    const cell = cells.get(f.key);
    if (!cell) return;
    const hadFocus = cell.contains(document.activeElement);
    if (PICKED.has(f.type)) {
      // Links as their names, not as anchors: a click on the button picks, it does not leave the page.
      const shown = LINKS.has(f.type) ? fieldText(schema, f, draft.fields[f.key]) : fieldView(f, draft, ctx);
      render(
        cell,
        h(
          "button",
          {
            type: "button",
            class: "ct-input ct-create__pick",
            "aria-label": f.label,
            onclick: (/** @type {Event} */ e) => editField(/** @type {HTMLElement} */ (e.currentTarget), f, draft, ctx),
          },
          shown === "" ? t("create.choose") : shown,
        ),
      );
    } else {
      // A typed value is kept when the input is left or Enter is pressed. An input is good for one edit, so a fresh one
      // takes its place after each, kept or not (leaving it unchanged counts as not kept).
      const input = fieldInput(f, draft.fields[f.key], { commit: (v) => ctx.save?.(draft, f, v), cancel: () => queueMicrotask(() => draw(f)), invalid: () => {
          unread.add(f.key);
          error.textContent = t("field.invalid", { field: f.label });
        },
      });
      input.id = `ct-create-${f.key}`;
      render(cell, input);
    }
    if (hadFocus) /** @type {HTMLElement | null} */ (cell.querySelector("input, textarea, button"))?.focus();
  };
  /** @param {Field} f */
  const row = (f) => {
    const cell = h("div", { class: "ct-create__value" });
    cells.set(f.key, cell);
    draw(f);
    return h(
      "div",
      { class: "ct-form__field ct-create__field" },
      h("label", { class: "ct-label", for: PICKED.has(f.type) ? null : `ct-create-${f.key}` }, f.label, f.required ? h("span", { class: "ct-create__required", title: t("create.required") }, " *") : null),
      cell,
    );
  };

  render(
    dialog,
    h(
      "form",
      {
        class: "ct-dialog__form",
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          if (unread.size) {
            // Left with text that is not a value (the click on Create left the input): the field shows what it holds.
            error.textContent = t("create.unread", { fields: fields.filter((f) => unread.has(f.key)).map((f) => f.label).join(", ") });
            unread.clear();
            return;
          }
          error.textContent = "";
          const missing = missingValues(fields, draft.fields);
          if (missing.length) {
            error.textContent = t("create.missing", { fields: missing.map((f) => f.label).join(", ") });
            return;
          }
          submit.disabled = true;
          try {
            const res = /** @type {{ records: { id: number, version: number }[] }} */ (await api("POST", "/batch", { ops: [createOp(type, projectId, draft.fields)] }));
            const made = res.records[0];
            created = made?.id ?? null;
            dialog.close();
            // No version on the undo: server-side writes such as a time log's cost (ADR-0088) change the new record a
            // moment later, and undoing a creation moves the record to the Trash, where it can be restored.
            if (made) showUndo(t("create.done", { type: type.label }), () => api("POST", "/batch", { ops: [{ op: "delete", type: type.key, id: made.id }] }));
          } catch (err) {
            error.textContent = errorText(err);
          } finally {
            submit.disabled = false;
          }
        },
      },
      h("h2", { class: "ct-dialog__title" }, title),
      h(
        "div",
        { class: "ct-dialog__body ct-form ct-create__body" },
        body,
        error,
      ),
      h(
        "div",
        { class: "ct-dialog__actions" },
        h("span", { class: "ct-dialog__spacer" }),
        h("button", { type: "button", class: "ct-button", onclick: () => dialog.close() }, t("dialog.cancel")),
        submit,
      ),
    ),
  );
  return new Promise((resolve) => {
    // Escape in a field reverts that field only; elsewhere it closes the dialog unless values were given (Cancel does).
    // Values filled in advance count only once changed.
    const given = () =>
      Object.entries(draft.fields).some(([k, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length) && JSON.stringify(v) !== JSON.stringify(initial[k]));
    dialog.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Escape") return;
        const target = /** @type {Element} */ (e.target);
        if (target.closest("input, textarea") || given()) e.preventDefault();
      },
      true,
    );
    dialog.addEventListener("cancel", (e) => {
      if (given()) e.preventDefault();
    });
    // A link's name read after the dialog drew it (the record a linked tab belongs to): shown once known.
    const names = () => {
      // Only a cell whose name changed: an open link picker stays on its button.
      for (const f of fields) {
        if (!LINKS.has(f.type)) continue;
        const text = fieldText(schema, f, draft.fields[f.key]) || t("create.choose");
        if (cells.get(f.key)?.textContent !== text) draw(f);
      }
    };
    links.addEventListener(NAMES_EVENT, names);
    dialog.addEventListener("close", () => {
      links.removeEventListener(NAMES_EVENT, names);
      dialog.remove();
      resolve(created);
    });
    document.body.append(dialog);
    dialog.showModal();
    // The layout only groups the form: without it (or when it cannot be read) every field shows.
    void sharedLayouts(type.key, projectId)
      .catch(() => null)
      .then((shared) => {
        if (!dialog.open) return;
        const groups = formGroups(type, fields, shared?.form?.layout.sections);
        // Many shown fields are laid out in two columns (P18): folded groups and long text do not count.
        const shown = groups.filter((g) => !g.collapsed).flatMap((g) => g.fields);
        const twoColumns = useColumns(shown.map((f) => ({ type: "text", wide: f.type === "longtext" })));
        dialog.classList.toggle("ct-create--columns", twoColumns);
        render(
          body,
          fields.length ? null : h("p", { class: "ct-muted" }, t("create.noFields")),
          groups.map((g) => {
            const label = g.other ? t("create.moreFields") : g.title;
            const rows = h("div", { class: twoColumns ? "ct-form ct-form--columns" : "ct-form" }, g.fields.map(row));
            // The layout's titled sections are boxed; an untitled group is just its rows (its controls line up all the same).
            if (g.collapsed) return h("details", { class: "ct-form__section ct-create__group" }, h("summary", { class: "ct-form__section-title ct-create__group-title" }, label ?? t("record.untitledSection")), rows);
            if (label) return formSection(label, [rows], { className: "ct-create__group" });
            return rows;
          }),
        );
        body.removeAttribute("aria-busy");
        submit.disabled = false;
        /** @type {HTMLElement | null} */ (dialog.querySelector(".ct-create__value input, .ct-create__value textarea, .ct-create__value button"))?.focus();
      });
  });
}
