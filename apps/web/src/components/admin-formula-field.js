// Admin panel: formula fields (ADR-0093, step 4). The editor checks the formula in the browser with the shared checker
// on every keystroke (positions underlined), suggests fields and functions at the caret, previews the values of five
// records through the server's real SQL path, and offers the field types the result allows. The logic lives in
// lib/formula-editor.js; this module draws it.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { FormError, errorText, formRow, openForm } from "../lib/form.js";
import {
  FUNCTION_REFERENCE,
  OPERATOR_REFERENCE,
  applyCompletion,
  caretContext,
  checkInBrowser,
  completions,
  createPreview,
  errorRuns,
  fieldAtCaret,
  formatDefaults,
  formatFrom,
  formatInputs,
  lineColumn,
  previewRows,
  sameFormat,
} from "../lib/formula-editor.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {import("../lib/formula-editor.js").FormulaFormat} FormulaFormat
 * @typedef {import("../lib/formula-editor.js").Completion} Completion
 * @typedef {{ formula: string, format: FormulaFormat }} FormulaValue
 */

/** Wide screens show the reference beside the editor, open; a phone keeps it closed under the fields (ADR-0093). */
const WIDE = "(min-width: 40rem)";

/**
 * The editor: the formula, what it gives, its format and the preview; plus the reference panel for the dialog's side.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {Field | null} field the field being edited, null for a new one
 * @param {(type: string) => string} typeLabel
 * @returns {{ element: HTMLElement, aside: HTMLElement, read: () => FormulaValue, dirty: () => boolean, close: () => void }}
 */
export function formulaEditor(schema, type, field, typeLabel) {
  const self = field?.key ?? null;
  const initialSource = typeof field?.settings?.formula === "string" ? field.settings.formula : "";
  const initialFormat = field ? formatFrom(field) : null;
  /** @type {FormulaFormat | null} chosen by the administrator; null follows the result's first type */
  let format = initialFormat;
  let check = checkInBrowser(schema, type.key, self, initialSource);

  const input = /** @type {HTMLTextAreaElement} */ (
    h("textarea", {
      class: "ct-input ct-formula__input",
      id: "ct-formula-source",
      rows: 3,
      spellcheck: "false",
      autocapitalize: "off",
      autocomplete: "off",
      autocorrect: "off",
      role: "combobox",
      "aria-autocomplete": "list",
      "aria-expanded": "false",
      "aria-controls": "ct-formula-list",
      "aria-describedby": "ct-formula-errors ct-formula-caret",
      placeholder: t("formulaEditor.placeholder"),
    })
  );
  input.value = initialSource;
  const mirror = h("div", { class: "ct-formula__mirror", "aria-hidden": "true" });
  // A press anywhere on the list (an option, its scrollbar) keeps the focus, and so the caret, in the text area.
  const list = h("ul", { class: "ct-formula__list", id: "ct-formula-list", role: "listbox", "aria-label": t("formulaEditor.suggestions"), hidden: true, onmousedown: (e) => e.preventDefault() });
  const caretLine = h("p", { class: "ct-form__hint ct-muted ct-formula__caret", id: "ct-formula-caret" });
  const errorsBox = h("div", { class: "ct-formula__errors", id: "ct-formula-errors", "aria-live": "polite" });
  const gives = h("p", { class: "ct-form__hint ct-muted ct-formula__gives", role: "status" });
  const formatBox = h("div", { class: "ct-form__rows ct-formula__format" });
  const preview = h("div", { class: "ct-formula__preview", "aria-live": "polite", "aria-busy": "false" });

  // --- Suggestions ---
  /** @type {Completion[]} */
  let shown = [];
  let active = 0;
  /** @type {import("../lib/formula-editor.js").CaretContext | null} */
  let shownAt = null;
  const closeList = () => {
    shown = [];
    shownAt = null;
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  };
  const drawList = () => {
    render(
      list,
      shown.map((c, i) =>
        h(
          "li",
          {
            id: `ct-formula-opt-${i}`,
            role: "option",
            class: `ct-formula__option${i === active ? " ct-formula__option--active" : ""}`,
            "aria-selected": i === active ? "true" : "false",
            onclick: () => choose(i),
          },
          h("span", { class: c.kind === "function" ? "ct-formula__option-name ct-formula__option-name--fn" : "ct-formula__option-name" }, c.label),
          h("code", { class: "ct-muted ct-formula__option-detail" }, c.detail),
        ),
      ),
    );
    list.hidden = shown.length === 0;
    input.setAttribute("aria-expanded", shown.length ? "true" : "false");
    if (shown.length) {
      input.setAttribute("aria-activedescendant", `ct-formula-opt-${active}`);
      list.children[active]?.scrollIntoView?.({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  };
  /** @param {boolean} force opened by Ctrl+Space: suggest even with nothing typed */
  const suggest = (force) => {
    const ctx = input.selectionStart === input.selectionEnd ? caretContext(input.value, input.selectionStart) : null;
    // Opened on a word being typed, after a dot, or when asked; not on a space or an operator.
    if (!ctx || (!force && !ctx.word && !ctx.path.length)) return closeList();
    shown = completions(schema, type.key, self, ctx, typeLabel);
    // A word already typed in full has nothing to offer; the list would only cover the errors under it.
    if (!force && shown.length === 1 && shown[0]?.insert === ctx.word) return closeList();
    shownAt = ctx;
    active = 0;
    drawList();
  };
  /** @param {number} i */
  const choose = (i) => {
    const c = shown[i];
    if (!c || !shownAt) return;
    const next = applyCompletion(input.value, shownAt, c);
    input.value = next.source;
    input.setSelectionRange(next.caret, next.caret);
    closeList();
    changed();
  };

  // --- Errors, caret line, result, format, preview ---
  const drawMirror = () => {
    // Nothing typed is no mistake yet (docs/ui-states.md rule 1).
    const runs = errorRuns(input.value, check.ok || !input.value.trim() ? [] : check.errors);
    // A trailing newline needs a character after it, or the mirror is a line short of the text area.
    render(mirror, runs.map((r) => (r.error ? h("mark", { class: "ct-formula__error-mark" }, r.text) : r.text)), "\u200b");
    mirror.scrollTop = input.scrollTop;
  };
  const drawCaret = () => {
    const at = fieldAtCaret(schema, type.key, input.value, input.selectionStart);
    caretLine.textContent = at ? t("formulaEditor.fieldAt", { key: at.field.key, label: at.field.label, type: typeLabel(at.field.type) }) : "";
  };
  const drawErrors = () => {
    if (check.ok || !input.value.trim()) return render(errorsBox);
    render(
      errorsBox,
      h(
        "ul",
        { class: "ct-formula__error-list" },
        check.errors.map((e) => {
          const pos = lineColumn(input.value, e.at);
          return h(
            "li",
            { class: "ct-form__error ct-formula__error" },
            h(
              "button",
              {
                type: "button",
                class: "ct-button ct-button--quiet ct-formula__error-at",
                title: t("formulaEditor.showError"),
                onclick: () => {
                  input.focus();
                  input.setSelectionRange(e.at, Math.min(input.value.length, e.at + e.length));
                  drawCaret();
                },
              },
              t("formulaEditor.position", pos),
            ),
            " ",
            t(e.code, /** @type {Record<string, string | number>} */ (e.params)),
          );
        }),
      ),
    );
  };
  /** The format in effect: the one chosen if the result still allows it, else the result's first type. */
  const currentFormat = () => {
    if (!check.ok) return null;
    if (format && check.allowedTypes.includes(format.type)) return format;
    return { type: check.allowedTypes[0] ?? "text" };
  };
  const drawFormat = () => {
    const f = currentFormat();
    if (!check.ok || !f) {
      gives.textContent = input.value.trim() ? t("formulaEditor.givesUnknown") : "";
      render(formatBox);
      return;
    }
    gives.textContent = t("formulaEditor.gives", { type: t(`formulaEditor.result.${check.resultType}`) });
    const select = h(
      "select",
      {
        class: "ct-input",
        id: "ct-formula-type",
        disabled: check.allowedTypes.length < 2,
        onchange: (/** @type {Event} */ e) => {
          const next = /** @type {HTMLSelectElement} */ (e.target).value;
          format = initialFormat?.type === next ? initialFormat : formatDefaults(next);
          drawFormat();
          // The select is drawn anew: the keyboard stays on it.
          /** @type {HTMLElement | null} */ (formatBox.querySelector("#ct-formula-type"))?.focus();
          ask();
        },
      },
      check.allowedTypes.map((x) => h("option", { value: x, selected: x === f.type }, typeLabel(x))),
    );
    const rows = formatInputs(f.type).map((spec) => {
      const id = `ct-formula-${spec.key}`;
      const value = /** @type {Record<string, unknown>} */ (f)[spec.key];
      const el = h("input", {
        class: "ct-input",
        id,
        type: spec.kind === "number" ? "number" : "text",
        ...(spec.kind === "number" ? { min: String(spec.min), max: String(spec.max), step: spec.step ?? "1" } : { maxlength: "3", autocapitalize: "characters" }),
        value: value === undefined || value === null ? "" : String(value),
        placeholder: spec.placeholder ? t(spec.placeholder) : null,
        oninput: (/** @type {Event} */ e) => {
          const raw = /** @type {HTMLInputElement} */ (e.target).value;
          const base = currentFormat() ?? { type: f.type };
          /** @type {Record<string, unknown>} */
          const next = { ...base };
          if (raw.trim() === "") delete next[spec.key];
          else next[spec.key] = spec.kind === "number" ? Number(raw) : raw.trim().toUpperCase();
          format = /** @type {FormulaFormat} */ (next);
          ask();
        },
      });
      return formRow(t(spec.label), el, { id, hint: spec.hint ? t(spec.hint) : null });
    });
    render(formatBox, formRow(t("formulaEditor.format"), select, { id: "ct-formula-type" }), rows);
  };

  const previewer = createPreview({
    request: (body) => api("POST", "/schema/formula/check", body),
    onChange: (state) => drawPreview(state),
  });
  const ask = () => {
    const f = currentFormat();
    const source = input.value;
    if (!source.trim()) return previewer.update(null);
    if (!check.ok || !f) return previewer.update(null, { invalid: true });
    previewer.update({
      type: type.key,
      formula: source,
      ...(self ? { field: self } : {}),
      fieldType: f.type,
      ...(typeof f.decimals === "number" && Number.isInteger(f.decimals) && f.decimals >= 0 && f.decimals <= 10 ? { decimals: f.decimals } : {}),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  };
  /** @param {import("../lib/formula-editor.js").PreviewState} state */
  const drawPreview = (state) => {
    preview.setAttribute("aria-busy", state.status === "checking" ? "true" : "false");
    const title = h("p", { class: "ct-label ct-formula__preview-title" }, t("formulaEditor.preview"));
    const f = currentFormat() ?? { type: "text" };
    const table = (/** @type {boolean} */ stale) => {
      const result = state.result;
      if (!result) return null;
      if (!result.ok)
        return h(
          "ul",
          { class: `ct-formula__error-list${stale ? " ct-formula__preview--stale" : ""}` },
          result.errors.map((e) => h("li", { class: "ct-form__error" }, t("formulaEditor.serverError", { message: t(e.code, /** @type {Record<string, string | number>} */ (e.params)) }))),
        );
      const rows = previewRows(schema, result, f);
      if (!rows.length) return h("p", { class: "ct-muted ct-formula__preview-empty" }, t("formulaEditor.previewEmpty", { type: type.labelPlural }));
      return h(
        "table",
        { class: `ct-formula__table${stale ? " ct-formula__preview--stale" : ""}` },
        h("thead", {}, h("tr", {}, h("th", { scope: "col" }, type.label), h("th", { scope: "col" }, t("formulaEditor.value")))),
        h(
          "tbody",
          {},
          rows.map((r) => h("tr", {}, h("td", { class: "ct-formula__record" }, r.record), h("td", { class: r.blank ? "ct-muted" : "" }, r.blank ? t("formulaEditor.blank") : r.text))),
        ),
      );
    };
    switch (state.status) {
      case "idle":
        return render(preview, title, h("p", { class: "ct-muted" }, t("formulaEditor.previewIdle")));
      case "invalid":
        return render(preview, title, h("p", { class: "ct-muted" }, t("formulaEditor.previewInvalid")));
      case "checking":
        // The last answer stays while the next is fetched; "Checking…" only once the wait is long enough to see.
        return render(preview, title, state.showChecking ? h("p", { class: "ct-muted", role: "status" }, t("formulaEditor.checking")) : null, table(false));
      case "ready":
        return render(preview, title, table(false));
      case "failed":
        return render(
          preview,
          title,
          h(
            "p",
            { class: "ct-form__error ct-formula__preview-failed", role: "alert" },
            t("formulaEditor.previewFailed", { reason: errorText(state.error) }),
            " ",
            h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => previewer.retry() }, t("formulaEditor.retry")),
          ),
          table(true),
        );
    }
  };

  const changed = () => {
    check = checkInBrowser(schema, type.key, self, input.value);
    drawMirror();
    drawErrors();
    drawCaret();
    drawFormat();
    ask();
  };

  input.addEventListener("input", () => {
    changed();
    suggest(false);
  });
  input.addEventListener("scroll", () => (mirror.scrollTop = input.scrollTop));
  input.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === " ") {
      e.preventDefault();
      suggest(true);
      return;
    }
    if (list.hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
      drawList();
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape") {
      // Closes the list, not the dialog.
      e.preventDefault();
      e.stopPropagation();
      closeList();
    }
  });
  // The caret line follows clicks and arrow keys; leaving the word the list was drawn for closes the list.
  const caretMoved = () => {
    drawCaret();
    const caret = input.selectionStart;
    if (!list.hidden && shownAt && (caret < shownAt.from || caret > shownAt.to)) closeList();
  };
  input.addEventListener("click", caretMoved);
  input.addEventListener("keyup", (e) => {
    // ↑ ↓ move in the open list (handled on keydown); they do not move the caret then.
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !list.hidden) return;
    if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") caretMoved();
  });
  input.addEventListener("blur", () => closeList());

  /** Puts text at the caret (the reference panel), replacing a selection. */
  const insertAtCaret = (/** @type {string} */ name, /** @type {boolean} */ noArgs) => {
    const from = input.selectionStart;
    const to = input.selectionEnd;
    const next = applyCompletion(input.value, { from, to, word: "", path: [], braced: false }, { kind: "function", label: name, detail: "", insert: `${name}()`, caret: noArgs ? name.length + 2 : name.length + 1 });
    input.value = next.source;
    input.focus();
    input.setSelectionRange(next.caret, next.caret);
    changed();
  };

  const reference = h(
    "details",
    { class: "ct-formula__reference", open: matchMedia(WIDE).matches },
    h("summary", { class: "ct-formula__reference-title" }, t("formulaRef.title")),
    h("p", { class: "ct-muted ct-form__hint" }, t("formulaRef.intro")),
    FUNCTION_REFERENCE.map((g) =>
      h(
        "section",
        { class: "ct-formula__ref-group" },
        h("h3", { class: "ct-formula__ref-heading" }, t(`formulaRef.group.${g.group}`)),
        h(
          "ul",
          { class: "ct-formula__ref-list" },
          g.functions.map((fn) =>
            h(
              "li",
              { class: "ct-formula__ref-item" },
              h(
                "button",
                { type: "button", class: "ct-formula__ref-insert", title: t("formulaRef.insert", { name: fn.name }), onclick: () => insertAtCaret(fn.name, fn.signature.endsWith("()")) },
                h("code", {}, fn.signature),
              ),
              h("span", { class: "ct-formula__ref-text" }, t(`formulaRef.fn.${fn.name}`)),
              h("code", { class: "ct-muted ct-formula__ref-example" }, fn.example),
            ),
          ),
        ),
      ),
    ),
    h(
      "section",
      { class: "ct-formula__ref-group" },
      h("h3", { class: "ct-formula__ref-heading" }, t("formulaRef.group.operators")),
      h(
        "ul",
        { class: "ct-formula__ref-list" },
        OPERATOR_REFERENCE.map((op) => h("li", { class: "ct-formula__ref-item" }, h("code", {}, op.text), h("span", { class: "ct-formula__ref-text" }, t(`formulaRef.op.${op.key}`)))),
      ),
      h("p", { class: "ct-muted ct-form__hint" }, t("formulaRef.nullNote")),
    ),
  );

  const element = h(
    "div",
    { class: "ct-formula" },
    // The section is titled "Formula" already; the label stays for screen readers.
    h("label", { class: "ct-visually-hidden", for: "ct-formula-source" }, t("formulaEditor.formula")),
    h("div", { class: "ct-formula__box" }, mirror, input, list),
    caretLine,
    errorsBox,
    gives,
    formatBox,
    preview,
  );
  changed();

  return {
    element,
    aside: reference,
    read: () => {
      const source = input.value;
      if (!source.trim()) throw new FormError(t("formulaEditor.required"));
      const c = checkInBrowser(schema, type.key, self, source);
      if (!c.ok) throw new FormError(t("formulaEditor.fixFirst"));
      const f = currentFormat();
      if (!f) throw new FormError(t("formulaEditor.fixFirst"));
      if (f.type === "currency" && !/^[A-Z]{3}$/.test(String(f.currency ?? ""))) throw new FormError(t("formulaEditor.currencyNeeded"));
      if (f.type === "timecode" && !(typeof f.fps === "number" && f.fps > 0 && f.fps <= 240)) throw new FormError(t("formulaEditor.fpsNeeded"));
      if (typeof f.decimals === "number" && !(Number.isInteger(f.decimals) && f.decimals >= 0 && f.decimals <= 10)) throw new FormError(t("formulaEditor.decimalsRange"));
      return { formula: source, format: f };
    },
    dirty: () => input.value !== initialSource || (initialFormat !== null && format !== null && !sameFormat(format, initialFormat)),
    close: () => previewer.close(),
  };
}

/**
 * Adds a formula field to a type.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {(type: string) => string} typeLabel
 * @param {(type: EntityType, value: boolean) => import("../lib/form.js").FormField[]} projectDefaultInput
 */
export async function addFormulaField(schema, type, typeLabel, projectDefaultInput) {
  const editor = formulaEditor(schema, type, null, typeLabel);
  try {
    return await openForm({
      title: t("formulaField.add"),
      aside: editor.aside,
      keepEdits: { dirty: editor.dirty },
      fields: [
        { key: "label", label: t("admin.label"), type: "text", required: true },
        { key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint") },
        { key: "description", label: t("admin.description"), type: "textarea" },
        ...projectDefaultInput(type, true),
        { key: "formula", label: t("formulaField.definition"), type: "custom", section: true, element: editor.element, read: editor.read },
      ],
      submit: (v) => {
        const { formula, format } = /** @type {FormulaValue} */ (v.formula);
        const { type: fieldType, ...display } = format;
        return api("POST", `/schema/entity-types/${type.key}/fields`, {
          key: v.key.trim(),
          label: v.label.trim(),
          type: fieldType,
          ...(type.projectScoped && v.projectDefault === false ? { projectDefault: false } : {}),
          ...(v.description ? { description: v.description } : {}),
          settings: { formula, ...display },
        });
      },
    });
  } finally {
    editor.close();
  }
}

/**
 * Edits a formula field: label, description, project default, the formula and its format. The formula and format are
 * sent only when changed, so an unchanged definition is not checked again.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {Field} field
 * @param {(type: string) => string} typeLabel
 * @param {(type: EntityType, value: boolean) => import("../lib/form.js").FormField[]} projectDefaultInput
 */
export async function editFormulaField(schema, type, field, typeLabel, projectDefaultInput) {
  const editor = formulaEditor(schema, type, field, typeLabel);
  const before = formatFrom(field);
  try {
    return await openForm({
      title: t("admin.editField", { name: field.label }),
      aside: editor.aside,
      keepEdits: { dirty: editor.dirty },
      fields: [
        { key: "label", label: t("admin.label"), type: "text", required: true, value: field.label },
        { key: "description", label: t("admin.description"), type: "textarea", value: field.description },
        ...(field.projectDefault === undefined ? [] : projectDefaultInput(type, field.projectDefault)),
        { key: "formula", label: t("formulaField.definition"), type: "custom", section: true, element: editor.element, read: editor.read },
      ],
      submit: (v) => {
        const { formula, format } = /** @type {FormulaValue} */ (v.formula);
        const same = formula === field.settings?.formula && sameFormat(format, before);
        const { type: fieldType, ...display } = format;
        /** @type {Record<string, unknown>} */
        const settings = { formula, ...display };
        // On the same type, a setting cleared in the form is removed on the server (null), not kept.
        if (fieldType === field.type) for (const k of Object.keys(before)) if (k !== "type" && !(k in display)) settings[k] = null;
        return api("PATCH", `/schema/entity-types/${type.key}/fields/${field.key}`, {
          label: v.label,
          description: v.description,
          ...(v.projectDefault !== undefined && v.projectDefault !== field.projectDefault ? { projectDefault: v.projectDefault } : {}),
          ...(same ? {} : { type: fieldType, settings }),
        });
      },
    });
  } finally {
    editor.close();
  }
}
