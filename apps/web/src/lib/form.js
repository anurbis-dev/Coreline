// Dialog forms for the admin panel: a list of inputs, a submit that may fail with a server error, confirmations.

import { t } from "../i18n/index.js";
import { ApiError, errorMessageKey } from "./api.js";
import { h, render } from "./dom.js";

/**
 * @typedef {{ value: string, label: string }} Option
 * @typedef {{ key: string, label: string, hint?: string, required?: boolean, disabled?: boolean } & (
 *   { type: "text" | "password" | "textarea" | "number" | "color", value?: string | number | null, placeholder?: string, code?: boolean }
 *   | { type: "select", value?: string | null, options: Option[] }
 *   | { type: "checkbox", value?: boolean }
 *   | { type: "checks", value?: string[], options: Option[] }
 *   | { type: "custom", element: HTMLElement, read: () => unknown }
 * )} FormField
 */

/**
 * The text shown for a failed call: translated by error code, plus the server's detail for invalid input and
 * conflicts, which in the admin panel says what to fix (for example "link targets can be added, not removed").
 * @param {unknown} e
 */
export function errorText(e) {
  const text = t(errorMessageKey(e));
  if (e instanceof ApiError && (e.code === "invalid" || e.code === "conflict") && e.message) return `${text} ${t("error.details", { details: e.message })}`;
  return text;
}

/**
 * @param {FormField} f
 * @returns {{ el: HTMLElement, read: () => unknown }}
 */
function input(f) {
  const id = `ct-form-${f.key}`;
  const labelled = (/** @type {HTMLElement} */ control) =>
    h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: id }, f.label), control, f.hint ? h("p", { class: "ct-form__hint ct-muted" }, f.hint) : null);
  switch (f.type) {
    case "checkbox": {
      const box = h("input", { type: "checkbox", id, checked: Boolean(f.value), disabled: f.disabled });
      return { el: h("label", { class: "ct-check" }, box, f.label), read: () => box.checked };
    }
    case "select": {
      const select = h(
        "select",
        { class: "ct-input", id, required: f.required, disabled: f.disabled },
        f.options.map((o) => h("option", { value: o.value, selected: o.value === (f.value ?? "") }, o.label)),
      );
      return { el: labelled(select), read: () => select.value };
    }
    case "checks": {
      const chosen = new Set(f.value ?? []);
      const boxes = f.options.map((o) => {
        const box = h("input", { type: "checkbox", value: o.value, checked: chosen.has(o.value) });
        return { o, box, el: h("label", { class: "ct-check" }, box, o.label) };
      });
      return {
        el: h("fieldset", { class: "ct-form__checks" }, h("legend", { class: "ct-label" }, f.label), boxes.map((b) => b.el)),
        read: () => boxes.filter((b) => b.box.checked).map((b) => b.o.value),
      };
    }
    case "textarea": {
      const area = h("textarea", { class: f.code ? "ct-input ct-form__textarea ct-form__textarea--code" : "ct-input ct-form__textarea", id, required: f.required, disabled: f.disabled, placeholder: f.placeholder, spellcheck: f.code ? "false" : null });
      area.value = f.value === null || f.value === undefined ? "" : String(f.value);
      return { el: labelled(area), read: () => area.value };
    }
    case "custom":
      return { el: labelled(f.element), read: f.read };
    default: {
      const field = h("input", {
        class: f.type === "color" ? "ct-input ct-input--color" : "ct-input",
        id,
        type: f.type,
        required: f.required,
        disabled: f.disabled,
        placeholder: f.type === "color" ? null : f.placeholder,
        autocomplete: f.type === "password" ? "new-password" : "off",
        value: f.value === null || f.value === undefined ? null : String(f.value),
      });
      return { el: labelled(field), read: () => (f.type === "number" ? (field.value === "" ? null : Number(field.value)) : field.value) };
    }
  }
}

/**
 * Shows a form; `submit` gets the values by key. The dialog closes when it resolves and shows the error when it
 * rejects. Resolves true after a successful submit, false when cancelled.
 * @param {{ title: string, fields: FormField[], submitLabel?: string, submit: (values: Record<string, any>) => Promise<unknown>, danger?: boolean }} options
 * @returns {Promise<boolean>}
 */
export function openForm({ title, fields, submitLabel, submit, danger }) {
  const inputs = fields.map((f) => ({ f, ...input(f) }));
  const error = h("p", { class: "ct-form__error", role: "alert" });
  const button = h("button", { type: "submit", class: danger ? "ct-button ct-button--danger" : "ct-button ct-button--primary" }, submitLabel ?? t("form.save"));
  const dialog = h("dialog", { class: "ct-dialog", "aria-label": title });
  let saved = false;
  render(
    dialog,
    h(
      "form",
      {
        class: "ct-dialog__form",
        onsubmit: async (e) => {
          e.preventDefault();
          /** @type {Record<string, any>} */
          const values = {};
          button.disabled = true;
          error.textContent = "";
          try {
            for (const i of inputs) values[i.f.key] = i.read();
            await submit(values);
            saved = true;
            dialog.close();
          } catch (err) {
            error.textContent = err instanceof FormError ? err.message : errorText(err);
          } finally {
            button.disabled = false;
          }
        },
      },
      h("h2", { class: "ct-dialog__title" }, title),
      h("div", { class: "ct-dialog__body ct-form" }, inputs.map((i) => i.el), error),
      h(
        "div",
        { class: "ct-dialog__actions" },
        h("span", { class: "ct-dialog__spacer" }),
        h("button", { type: "button", class: "ct-button", onclick: () => dialog.close() }, t("dialog.cancel")),
        button,
      ),
    ),
  );
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(saved);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** A problem found in the form before calling the server; its message is already translated. */
export class FormError extends Error {}

/**
 * Asks before a change that is hard to undo.
 * @param {string} title
 * @param {string} text
 * @param {string} action
 * @param {() => Promise<unknown>} run
 */
export function confirmAction(title, text, action, run) {
  return openForm({ title, fields: [{ key: "text", label: text, type: "custom", element: h("span"), read: () => null }], submitLabel: action, danger: true, submit: run });
}

/**
 * @typedef {{ key: string, label?: string, color?: string, hidden?: boolean }} ChoiceRow
 */

/**
 * An editable ordered list of choices or statuses: key, label, color, hidden. Existing keys cannot be changed or
 * removed, only hidden (ADR-0019); new rows can be added and removed before saving.
 * @param {ChoiceRow[]} choices
 * @returns {{ element: HTMLElement, read: () => ChoiceRow[] }}
 */
export function choicesEditor(choices) {
  /** @type {{ row: ChoiceRow, locked: boolean }[]} */
  const rows = choices.map((c) => ({ row: { ...c }, locked: true }));
  const list = h("div", { class: "ct-choices" });
  const draw = () =>
    render(
      list,
      rows.map((r, i) =>
        h(
          "div",
          { class: "ct-choices__row" },
          h("input", {
            class: "ct-input",
            "aria-label": t("form.choiceKey"),
            placeholder: t("form.choiceKey"),
            value: r.row.key,
            disabled: r.locked,
            oninput: (e) => (r.row.key = /** @type {HTMLInputElement} */ (e.target).value.trim()),
          }),
          h("input", {
            class: "ct-input",
            "aria-label": t("form.choiceLabel"),
            placeholder: t("form.choiceLabel"),
            value: r.row.label ?? "",
            oninput: (e) => (r.row.label = /** @type {HTMLInputElement} */ (e.target).value),
          }),
          h("input", {
            class: "ct-input ct-input--color",
            type: "color",
            "aria-label": t("form.choiceColor"),
            value: r.row.color ?? "#9e9e9e",
            oninput: (e) => (r.row.color = /** @type {HTMLInputElement} */ (e.target).value),
          }),
          r.locked
            ? h(
                "label",
                { class: "ct-check" },
                h("input", { type: "checkbox", checked: Boolean(r.row.hidden), onchange: (e) => (r.row.hidden = /** @type {HTMLInputElement} */ (e.target).checked) }),
                t("form.choiceHidden"),
              )
            : h(
                "button",
                {
                  type: "button",
                  class: "ct-button ct-button--quiet",
                  "aria-label": t("form.remove"),
                  onclick: () => {
                    rows.splice(i, 1);
                    draw();
                  },
                },
                "✕",
              ),
          h(
            "button",
            {
              type: "button",
              class: "ct-button ct-button--quiet",
              "aria-label": t("form.moveUp"),
              disabled: i === 0,
              onclick: () => {
                rows.splice(i - 1, 0, ...rows.splice(i, 1));
                draw();
              },
            },
            "↑",
          ),
        ),
      ),
      h(
        "button",
        {
          type: "button",
          class: "ct-button",
          onclick: () => {
            rows.push({ row: { key: "", label: "" }, locked: false });
            draw();
          },
        },
        t("form.addChoice"),
      ),
    );
  draw();
  return {
    element: list,
    read: () => {
      const kept = rows.filter((r) => r.locked || r.row.key);
      // Only new keys are checked here; existing ones were accepted when they were created.
      if (kept.some((r) => !r.locked && !/^[a-z][a-z0-9_]{0,39}$/.test(r.row.key))) throw new FormError(t("form.badChoiceKey"));
      return kept.map((r) => ({ ...r.row, label: r.row.label || r.row.key }));
    },
  };
}
