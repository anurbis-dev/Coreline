// "New …" on an entity page (ADR-0069): a dialog that creates one record, its fields grouped by the create form layout
// shared with the reader's role. Values are edited with the same editors as a record's cells, on a draft that only
// the Create button sends (one journaled batch, with Undo). "Create another" keeps the dialog open for the next record
// with the chosen values kept, and a list pasted into the name creates a record per line (ADR-0092).

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { createOp, formFields, formGroups, keptValues, MAX_PASTED, missingValues, namesField, pastedNames } from "../../lib/create-form.js";
import { h, render } from "../../lib/dom.js";
import { errorText, formSection } from "../../lib/form.js";
import { useColumns } from "../../lib/form-layout.js";
import { readPersonal, writePersonal } from "../../lib/personal-storage.js";
import { sharedLayouts } from "../../lib/shared-layouts.js";
import { NAMES_EVENT, links } from "../../lib/links.js";
import { editField, fieldInput, fieldText, fieldView } from "../../ui/fields.js";
import { icon } from "../../ui/icons.js";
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

/** The personal setting that keeps "Create another" on between dialogs (Jira, Linear). */
const MORE_KEY = "coreline-create-more";

/** Ctrl+Enter, or ⌘+Enter on a Mac: the key that sends the form from any field. */
const SUBMIT_KEYS = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "") ? "⌘+Enter" : "Ctrl+Enter";

/**
 * @typedef {{ id: number, name: string, state: "made" | "undoing" | "undone" }} Made
 */

/**
 * Undoes creates: the records go to the Trash, where they can be restored. Through the bulk delete, which takes no
 * versions: server-side writes such as a time log's cost (ADR-0088) change a new record a moment later, and `/batch`
 * refuses a delete without the version it was made against.
 * @param {EntityType} type
 * @param {number[]} ids
 */
function removeMade(type, ids) {
  return api("POST", "/bulk/delete", { type: type.key, ids, expectedCount: ids.length });
}

/**
 * Opens the dialog. Resolves with the last new record's id, or null when none was created. `initial` fills fields in
 * advance (the record a linked tab belongs to); they stay editable and are kept by "Create another".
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
  /** What Escape and Cancel compare with: what the form started with, then what it kept after a create. */
  let baseline = initial;
  /** Records made while "Create another" kept the dialog open, each undoable. @type {Made[]} */
  const made = [];
  let more = readPersonal(MORE_KEY) === "1";
  let busy = false;
  /** The fields are drawn (the shared layout read): before that nothing may be sent. */
  let loaded = false;
  const nameField = namesField(type, fields);

  const title = t("create.title", { type: type.label });
  const error = h("p", { class: "ct-form__error", role: "alert" });
  const submit = h("button", { type: "submit", class: "ct-button ct-button--primary", disabled: true, title: t("create.submitKeys", { keys: SUBMIT_KEYS }) }, t("create.submit"));
  /** The records made so far, with Undo on each; announced as they come. */
  const madeBox = h("div", { class: "ct-create__made", "aria-live": "polite" });
  /** The offer to create a record per pasted line, and the progress of that create. */
  const pasteBox = h("div", { class: "ct-create__paste" });
  const moreInput = h("input", {
    type: "checkbox",
    checked: more,
    onchange: () => {
      more = moreInput.checked;
      writePersonal(MORE_KEY, more ? "1" : "0");
    },
  });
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
      if (f === nameField) input.addEventListener("paste", (e) => {
        const pasted = pastedNames(/** @type {ClipboardEvent} */ (e).clipboardData?.getData("text/plain") ?? "");
        if (!pasted) return;
        e.preventDefault();
        offerNames(pasted.names, pasted.columns);
      });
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

  /** The first field, for the next record. */
  const focusFirst = () => /** @type {HTMLElement | null} */ (body.querySelector(".ct-create__value input, .ct-create__value textarea, .ct-create__value button"))?.focus();
  /** @param {Record<string, unknown>} values */
  const nameOf = (values) => {
    const display = fields.find((f) => f.key === type.displayField);
    return (display ? fieldText(schema, display, values[display.key]) : "") || "";
  };
  /** @param {Made} m */
  const undoOne = async (m) => {
    if (m.state !== "made") return;
    m.state = "undoing";
    drawMade();
    syncButtons();
    try {
      await removeMade(type, [m.id]);
      m.state = "undone";
    } catch (err) {
      m.state = "made";
      error.textContent = errorText(err);
    }
    drawMade();
    syncButtons();
  };
  const drawMade = () => {
    const live = made.filter((m) => m.state !== "undone").length;
    if (!made.length) {
      render(madeBox);
      return;
    }
    render(
      madeBox,
      h("p", { class: "ct-create__made-count" }, t("create.madeCount", { count: live, type: live === 1 ? type.label : type.labelPlural })),
      h(
        "ul",
        { class: "ct-create__made-list" },
        // The latest first: what was just made is the one most likely to be undone.
        [...made].reverse().slice(0, 20).map((m) => {
          const name = m.name || `#${m.id}`;
          return h(
            "li",
            { class: `ct-create__made-item${m.state === "undone" ? " ct-create__made-item--undone" : ""}` },
            h("span", { class: "ct-create__made-name" }, name),
            m.state === "undone"
              ? h("span", { class: "ct-muted" }, t("create.undone"))
              : h(
                  "button",
                  { type: "button", class: "ct-link-button ct-create__made-undo", disabled: m.state === "undoing", "aria-label": t("create.undoOne", { name }), onclick: () => void undoOne(m) },
                  icon("undo", { size: 12 }),
                  t(m.state === "undoing" ? "create.undoing" : "undo.action"),
                ),
          );
        }),
      ),
      made.length > 20 ? h("p", { class: "ct-muted" }, t("create.madeMore", { count: made.length - 20 })) : null,
    );
  };
  /**
   * After a create: with "Create another" on, the made records are listed and the form starts the next one with the
   * chosen values kept; otherwise the dialog closes, and its toast offers Undo of every record it made.
   * @param {{ id: number }[]} records
   * @param {string[]} names
   */
  const afterCreate = (records, names) => {
    if (!records.length) return;
    created = records[records.length - 1]?.id ?? null;
    records.forEach((r, i) => made.push({ id: r.id, name: names[i] ?? "", state: "made" }));
    if (more) {
      const kept = keptValues(fields, draft.fields, initial);
      draft.fields = { ...kept };
      baseline = kept;
      unread.clear();
      for (const f of fields) draw(f);
      drawMade();
      focusFirst();
      return;
    }
    dialog.close();
  };
  /**
   * Whether the form may be sent: no field left with unreadable text, every required field given (`except` the one
   * the pasted names fill). Says what is wrong when not.
   * @param {string | null} [except]
   */
  const ready = (except = null) => {
    if (unread.size) {
      // Left with text that is not a value (the click on Create left the input): the field shows what it holds.
      error.textContent = t("create.unread", { fields: fields.filter((f) => unread.has(f.key)).map((f) => f.label).join(", ") });
      unread.clear();
      return false;
    }
    error.textContent = "";
    const missing = missingValues(fields.filter((f) => f.key !== except), draft.fields);
    if (missing.length) {
      error.textContent = t("create.missing", { fields: missing.map((f) => f.label).join(", ") });
      return false;
    }
    return true;
  };
  /** A create or an undo is on its way: the dialog stays until its answer, so no record is left without an Undo. */
  const blocked = () => busy || made.some((m) => m.state === "undoing");
  const cancel = h("button", { type: "button", class: "ct-button", onclick: () => !blocked() && dialog.close() }, t("dialog.cancel"));
  const syncButtons = () => {
    submit.disabled = busy || !loaded;
    cancel.disabled = blocked();
  };
  /** @param {boolean} on */
  const setBusy = (on) => {
    busy = on;
    syncButtons();
    for (const b of pasteBox.querySelectorAll("button")) /** @type {HTMLButtonElement} */ (b).disabled = on;
  };
  /**
   * A list pasted into the name: an offer to create a record per line with the form's other values, or to paste it
   * as one name.
   * @param {string[]} names
   * @param {number} columns how many columns the pasted range had: only the first names records
   */
  const offerNames = (names, columns) => {
    const key = /** @type {import("../../lib/schema.js").Field} */ (nameField).key;
    const asOne = () => {
      render(pasteBox);
      const input = /** @type {HTMLInputElement | null} */ (cells.get(key)?.querySelector("input") ?? null);
      if (!input) return;
      input.focus();
      input.setRangeText(names.join(" "), input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, "end");
    };
    if (names.length > MAX_PASTED) {
      render(pasteBox, h("p", { class: "ct-form__error", role: "alert" }, t("create.pasteTooMany", { count: names.length, max: MAX_PASTED, type: type.labelPlural })), h("div", { class: "ct-create__paste-actions" }, h("button", { type: "button", class: "ct-button", onclick: asOne }, t("create.pasteAsOne"))));
      return;
    }
    const status = h("p", { class: "ct-create__paste-status", role: "status" });
    const createAll = async () => {
      if (busy || !loaded || !ready(key)) return;
      setBusy(true);
      // A create of many records can take a moment: said at once, and kept until it ends (docs/ui-states.md).
      status.textContent = t("create.pasteCreating", { count: names.length, type: type.labelPlural });
      try {
        const ops = names.map((n) => createOp(type, projectId, { ...draft.fields, [key]: n }));
        const res = /** @type {{ records: { id: number }[] }} */ (await api("POST", "/batch", { ops }));
        render(pasteBox);
        afterCreate(res.records, names);
      } catch (err) {
        status.textContent = "";
        error.textContent = errorText(err);
      } finally {
        setBusy(false);
      }
    };
    render(
      pasteBox,
      h("p", {}, t("create.pasteOffer", { count: names.length, type: type.labelPlural, field: /** @type {import("../../lib/schema.js").Field} */ (nameField).label })),
      h("p", { class: "ct-create__paste-sample ct-muted" }, names.slice(0, 5).join(" · "), names.length > 5 ? " …" : ""),
      columns > 1 ? h("p", { class: "ct-form__hint ct-muted" }, t("create.pasteFirstColumn", { count: columns })) : null,
      h(
        "div",
        { class: "ct-create__paste-actions" },
        h("button", { type: "button", class: "ct-button ct-button--primary", onclick: () => void createAll() }, t("create.pasteCreate", { count: names.length, type: type.labelPlural })),
        h("button", { type: "button", class: "ct-button", onclick: asOne }, t("create.pasteAsOne")),
      ),
      status,
    );
    /** @type {HTMLElement | null} */ (pasteBox.querySelector("button"))?.focus();
  };

  render(
    dialog,
    h(
      "form",
      {
        class: "ct-dialog__form",
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          if (busy || !loaded || !ready()) return;
          render(pasteBox);
          setBusy(true);
          const name = nameOf(draft.fields);
          try {
            const res = /** @type {{ records: { id: number, version: number }[] }} */ (await api("POST", "/batch", { ops: [createOp(type, projectId, draft.fields)] }));
            afterCreate(res.records, [name]);
          } catch (err) {
            error.textContent = errorText(err);
          } finally {
            setBusy(false);
          }
        },
      },
      h("h2", { class: "ct-dialog__title" }, title),
      h(
        "div",
        { class: "ct-dialog__body ct-form ct-create__body" },
        body,
        pasteBox,
        error,
        madeBox,
      ),
      h(
        "div",
        { class: "ct-dialog__actions" },
        h("label", { class: "ct-create__more" }, moreInput, t("create.more")),
        h("span", { class: "ct-dialog__spacer" }),
        cancel,
        submit,
      ),
    ),
  );
  return new Promise((resolve) => {
    // Escape in a field reverts that field only; elsewhere it closes the dialog unless values were given (Cancel does).
    // Values filled in advance count only once changed.
    const given = () =>
      Object.entries(draft.fields).some(([k, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length) && JSON.stringify(v) !== JSON.stringify(baseline[k]));
    // Ctrl+Enter (⌘+Enter) sends the form from any field, the typed value first: quick entry of record after record.
    dialog.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      // A menu or picker open in the dialog keeps its choice until it closes: send only once it has.
      if (!loaded || dialog.querySelector(".ct-pop:popover-open")) return;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) active.blur();
      /** @type {HTMLFormElement | null} */ (dialog.querySelector("form"))?.requestSubmit();
    });
    dialog.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Escape") return;
        const target = /** @type {Element} */ (e.target);
        if (target.closest("input, textarea") || given() || blocked()) e.preventDefault();
      },
      true,
    );
    dialog.addEventListener("cancel", (e) => {
      if (given() || blocked()) e.preventDefault();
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
      // The records "Create another" made stay undoable after the dialog closes, together.
      const live = made.filter((m) => m.state === "made");
      if (live.length) {
        const label = live.length === 1 ? t("create.done", { type: type.label }) : t("create.doneMany", { count: live.length, type: type.labelPlural });
        showUndo(label, () => removeMade(type, live.map((m) => m.id)));
      }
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
        loaded = true;
        syncButtons();
        focusFirst();
      });
  });
}
