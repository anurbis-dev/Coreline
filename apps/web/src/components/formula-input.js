// The formula input shared by the formula field editor and the automation rule editor (ADR-0093): a text area over a
// mirror of its text that underlines the errors' characters, suggestions at the caret, the field the caret is on, the
// errors listed with their place; the function reference; and the live preview of five records' values. The logic
// lives in lib/formula-editor.js; this module draws it. Each caller adds what is its own (the field's format, the
// rule's target type and saved errors).

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText } from "../lib/form.js";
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
  lineColumn,
  previewRows,
} from "../lib/formula-editor.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/formula-editor.js").BrowserCheck} BrowserCheck
 * @typedef {import("../lib/formula-editor.js").Completion} Completion
 * @typedef {import("../lib/formula-editor.js").FormulaFormat} FormulaFormat
 * @typedef {import("../lib/formula-editor.js").PreviewInput} PreviewInput
 * @typedef {import("../lib/formula-editor.js").PreviewState} PreviewState
 * @typedef {import("/shared/formula/messages.ts").FormulaError} FormulaError
 * @typedef {{ at: number, length: number, code: string, params?: Record<string, unknown> }} Problem
 */

/**
 * The formula text area with its underline, suggestions, caret line and error list.
 * @param {{ schema: Schema, type: string, self?: string | null, typeLabel: (type: string) => string, id: string,
 *   value: string, label: string, placeholder: string, rows?: number,
 *   problems?: (source: string, check: BrowserCheck) => readonly Problem[],
 *   onChange?: (source: string, check: BrowserCheck, problems: readonly Problem[]) => void }} o
 *   `id`: a prefix for the element ids, unique on the page; `problems`: the errors to show for the source (default the
 *   browser check's); `onChange`: after every edit (and once when made), with the browser check and the errors shown.
 * @returns {{ element: HTMLElement, input: HTMLTextAreaElement, value: () => string, insert: (name: string, noArgs: boolean) => void }}
 */
export function formulaInput(o) {
  const { schema, type, typeLabel, id } = o;
  const self = o.self ?? null;
  const problemsFor = o.problems ?? ((/** @type {string} */ _source, /** @type {BrowserCheck} */ c) => (c.ok ? [] : c.errors));
  let check = checkInBrowser(schema, type, self, o.value);
  /** @type {readonly Problem[]} */
  let problems = [];

  const input = /** @type {HTMLTextAreaElement} */ (
    h("textarea", {
      class: "ct-input ct-formula__input",
      id: `${id}-source`,
      rows: o.rows ?? 3,
      spellcheck: "false",
      autocapitalize: "off",
      autocomplete: "off",
      autocorrect: "off",
      role: "combobox",
      "aria-autocomplete": "list",
      "aria-expanded": "false",
      "aria-controls": `${id}-list`,
      "aria-describedby": `${id}-errors ${id}-caret`,
      placeholder: o.placeholder,
    })
  );
  input.value = o.value;
  const mirror = h("div", { class: "ct-formula__mirror", "aria-hidden": "true" });
  // A press anywhere on the list (an option, its scrollbar) keeps the focus, and so the caret, in the text area.
  const list = h("ul", { class: "ct-formula__list", id: `${id}-list`, role: "listbox", "aria-label": t("formulaEditor.suggestions"), hidden: true, onmousedown: (e) => e.preventDefault() });
  const caretLine = h("p", { class: "ct-form__hint ct-muted ct-formula__caret", id: `${id}-caret` });
  const errorsBox = h("div", { class: "ct-formula__errors", id: `${id}-errors`, "aria-live": "polite" });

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
            id: `${id}-opt-${i}`,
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
      input.setAttribute("aria-activedescendant", `${id}-opt-${active}`);
      list.children[active]?.scrollIntoView?.({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  };
  /** @param {boolean} force opened by Ctrl+Space: suggest even with nothing typed */
  const suggest = (force) => {
    const ctx = input.selectionStart === input.selectionEnd ? caretContext(input.value, input.selectionStart) : null;
    // Opened on a word being typed, after a dot, or when asked; not on a space or an operator.
    if (!ctx || (!force && !ctx.word && !ctx.path.length)) return closeList();
    shown = completions(schema, type, self, ctx, typeLabel);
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

  // --- Underline, caret line, errors ---
  const drawMirror = () => {
    const runs = errorRuns(input.value, problems);
    // A trailing newline needs a character after it, or the mirror is a line short of the text area.
    render(mirror, runs.map((r) => (r.error ? h("mark", { class: "ct-formula__error-mark" }, r.text) : r.text)), "\u200b");
    mirror.scrollTop = input.scrollTop;
  };
  const drawCaret = () => {
    const at = fieldAtCaret(schema, type, input.value, input.selectionStart);
    caretLine.textContent = at ? t("formulaEditor.fieldAt", { key: at.field.key, label: at.field.label, type: typeLabel(at.field.type) }) : "";
  };
  const drawErrors = () => {
    if (problems.length) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
    if (!problems.length) return render(errorsBox);
    render(
      errorsBox,
      h(
        "ul",
        { class: "ct-formula__error-list" },
        problems.map((e) =>
          h(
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
              t("formulaEditor.position", lineColumn(input.value, e.at)),
            ),
            " ",
            t(e.code, /** @type {Record<string, string | number>} */ (e.params ?? {})),
          ),
        ),
      ),
    );
  };

  const changed = () => {
    check = checkInBrowser(schema, type, self, input.value);
    // Nothing typed is no mistake yet (docs/ui-states.md rule 1).
    problems = input.value.trim() ? problemsFor(input.value, check) : [];
    drawMirror();
    drawErrors();
    drawCaret();
    o.onChange?.(input.value, check, problems);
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

  /** Puts a function at the caret (the reference panel), replacing a selection. */
  const insert = (/** @type {string} */ name, /** @type {boolean} */ noArgs) => {
    const from = input.selectionStart;
    const to = input.selectionEnd;
    const next = applyCompletion(input.value, { from, to, word: "", path: [], braced: false }, { kind: "function", label: name, detail: "", insert: `${name}()`, caret: noArgs ? name.length + 2 : name.length + 1 });
    input.value = next.source;
    input.focus();
    input.setSelectionRange(next.caret, next.caret);
    changed();
  };

  const element = h(
    "div",
    { class: "ct-formula__field" },
    h("label", { class: "ct-visually-hidden", for: `${id}-source` }, o.label),
    h("div", { class: "ct-formula__box" }, mirror, input, list),
    caretLine,
    errorsBox,
  );
  changed();

  return { element, input, value: () => input.value, insert };
}

/**
 * The function reference: every function with its signature, a line on what it does and an example, inserting it at
 * the caret on a click; then the operators.
 * @param {(name: string, noArgs: boolean) => void} insert
 * @param {{ open: boolean }} o
 */
export function formulaReference(insert, o) {
  return h(
    "details",
    { class: "ct-formula__reference", open: o.open },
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
                { type: "button", class: "ct-formula__ref-insert", title: t("formulaRef.insert", { name: fn.name }), onclick: () => insert(fn.name, fn.signature.endsWith("()")) },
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
}

/**
 * The live preview: five records of the type and the formula's value on each, computed by the server through the real
 * SQL path (`POST /api/schema/formula/check`), in every state of docs/ui-states.md.
 * @param {{ schema: Schema, type: EntityType, format: () => FormulaFormat, hint?: string }} o
 *   `format`: how the values are shown; `hint`: a line under the title.
 * @returns {{ element: HTMLElement, update: (input: PreviewInput | null, opts?: { invalid?: boolean }) => void, close: () => void }}
 */
export function formulaPreview(o) {
  const { schema, type } = o;
  const element = h("div", { class: "ct-formula__preview", "aria-live": "polite", "aria-busy": "false" });
  const previewer = createPreview({
    request: (body) => api("POST", "/schema/formula/check", body),
    onChange: (state) => draw(state),
  });
  /** @param {PreviewState} state */
  const draw = (state) => {
    element.setAttribute("aria-busy", state.status === "checking" ? "true" : "false");
    const title = [h("p", { class: "ct-label ct-formula__preview-title" }, t("formulaEditor.preview")), o.hint ? h("p", { class: "ct-form__hint ct-muted" }, o.hint) : null];
    const table = (/** @type {boolean} */ stale) => {
      const result = state.result;
      if (!result) return null;
      if (!result.ok)
        return h(
          "ul",
          { class: `ct-formula__error-list${stale ? " ct-formula__preview--stale" : ""}` },
          result.errors.map((e) => h("li", { class: "ct-form__error" }, t("formulaEditor.serverError", { message: t(e.code, /** @type {Record<string, string | number>} */ (e.params)) }))),
        );
      const rows = previewRows(schema, result, o.format());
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
        return render(element, title, h("p", { class: "ct-muted" }, t("formulaEditor.previewIdle")));
      case "invalid":
        return render(element, title, h("p", { class: "ct-muted" }, t("formulaEditor.previewInvalid")));
      case "checking":
        // The last answer stays while the next is fetched; "Checking…" only once the wait is long enough to see.
        return render(element, title, state.showChecking ? h("p", { class: "ct-muted", role: "status" }, t("formulaEditor.checking")) : null, table(false));
      case "ready":
        return render(element, title, table(false));
      case "failed":
        return render(
          element,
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
  draw(previewer.state);
  return { element, update: (input, opts) => previewer.update(input, opts), close: () => previewer.close() };
}
