// Dialog forms: a list of inputs, a submit that may fail with a server error, confirmations. The layout is the
// shared compact one (P18, docs/forms.md): labels left of their controls, two columns of fields for long forms.

import { availableLanguages, t } from "../i18n/index.js";
import { ApiError, errorMessageKey } from "./api.js";
import { h, render } from "./dom.js";
import { rowKind, useColumns } from "./form-layout.js";

/**
 * @typedef {{ value: string, label: string }} Option
 * @typedef {{ key: string, label: string, hint?: string, required?: boolean, disabled?: boolean, wide?: boolean } & (
 *   { type: "text" | "password" | "textarea" | "number" | "color" | "date", value?: string | number | null, placeholder?: string, code?: boolean }
 *   | { type: "select", value?: string | null, options: Option[] }
 *   | { type: "checkbox", value?: boolean }
 *   | { type: "checks", value?: string[], options: Option[] }
 *   | { type: "custom", element: HTMLElement, read: () => unknown, section?: boolean }
 *   | { type: "note" }
 *   | { type: "rows", element: HTMLElement, read: () => unknown }
 * )} FormField
 * `wide`: the label above and the control across the whole form; `section`: a custom editor in a boxed frame titled
 * by the label; `note`: the label as a paragraph across the form (a confirmation's text); `rows`: an editor drawn as
 * rows of the form itself (a `.ct-form__rows` element with labelled rows of its own), placed without a row around it.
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
 * One row of a compact form (P18): the label left of the control, an optional hint as one muted line under it.
 * `wide` puts the label above and the control across the whole form, for editors that need the room. Other
 * screens build their rows with this too, so every form shares one layout.
 * @param {string} label
 * @param {HTMLElement} control
 * @param {{ id?: string, hint?: string | null | undefined, wide?: boolean, className?: string }} [o]
 */
export function formRow(label, control, o = {}) {
  const cls = ["ct-form__field", o.wide ? "ct-form__field--wide" : "", o.className ?? ""].filter(Boolean).join(" ");
  return h(
    "div",
    { class: cls },
    o.id ? h("label", { class: "ct-label", for: o.id }, label) : h("span", { class: "ct-label" }, label),
    control,
    hintLine(o.hint),
  );
}

/**
 * A hint as one muted line; with a mouse a long one is cut and shown whole on hover.
 * @param {string | null | undefined} text
 */
export function hintLine(text) {
  return text ? h("p", { class: "ct-form__hint ct-form__hint--line ct-muted", title: text }, text) : null;
}

/**
 * A boxed section of a form, titled on its frame; its rows keep the form's label column.
 * @param {string} title
 * @param {import("./dom.js").Child[]} children
 * @param {{ className?: string }} [o]
 */
export function formSection(title, children, o = {}) {
  return h("fieldset", { class: o.className ? `ct-form__section ${o.className}` : "ct-form__section" }, h("legend", { class: "ct-form__section-title" }, title), children);
}

/**
 * @param {FormField} f
 * @returns {{ el: HTMLElement, read: () => unknown }}
 */
function input(f) {
  const id = `ct-form-${f.key}`;
  const kind = rowKind(f);
  const labelled = (/** @type {HTMLElement} */ control) => formRow(f.label, control, { id, hint: f.hint, wide: kind === "wide" });
  switch (f.type) {
    case "note":
      return { el: h("p", { class: "ct-form__note" }, f.label), read: () => null };
    case "rows":
      return { el: f.element, read: f.read };
    case "checkbox": {
      const box = h("input", { type: "checkbox", id, checked: Boolean(f.value), disabled: f.disabled });
      return {
        el: h("div", { class: "ct-form__field ct-form__field--check" }, h("label", { class: "ct-check" }, box, f.label), hintLine(f.hint)),
        read: () => box.checked,
      };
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
        el: h("fieldset", { class: "ct-form__checks" }, h("legend", { class: "ct-label" }, f.label), boxes.map((b) => b.el), hintLine(f.hint)),
        read: () => boxes.filter((b) => b.box.checked).map((b) => b.o.value),
      };
    }
    case "textarea": {
      const area = h("textarea", { class: f.code ? "ct-input ct-form__textarea ct-form__textarea--code" : "ct-input ct-form__textarea", id, required: f.required, disabled: f.disabled, placeholder: f.placeholder, spellcheck: f.code ? "false" : null });
      area.value = f.value === null || f.value === undefined ? "" : String(f.value);
      return { el: labelled(area), read: () => area.value };
    }
    case "custom":
      if (kind === "section") return { el: formSection(f.label, [f.element, hintLine(f.hint)]), read: f.read };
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
 * The dialog sizes to its content; `columns` lays the fields out in two columns ("auto": when there are many).
 * `aside` is a panel beside the fields (a live preview), under them on a phone; the dialog is then wider.
 * With `keepEdits`, closing a form that was edited (typed into, or `dirty()` says so) asks before the edits are lost.
 * @param {{ title: string, fields: FormField[], submitLabel?: string, submit: (values: Record<string, any>) => Promise<unknown>, danger?: boolean, columns?: boolean | "auto", aside?: HTMLElement,
 *   keepEdits?: { dirty?: () => boolean } }} options
 * @returns {Promise<boolean>}
 */
export function openForm({ title, fields, submitLabel, submit, danger, columns = "auto", aside, keepEdits }) {
  const inputs = fields.map((f) => ({ f, ...input(f) }));
  const twoColumns = useColumns(fields, columns);
  const error = h("p", { class: "ct-form__error", role: "alert" });
  const button = h("button", { type: "submit", class: danger ? "ct-button ct-button--danger" : "ct-button ct-button--primary" }, submitLabel ?? t("form.save"));
  const kind = aside ? " ct-dialog--aside" : twoColumns ? " ct-dialog--columns" : "";
  const dialog = h("dialog", { class: `ct-dialog ct-dialog--fit${kind}`, "aria-label": title });
  const body = h("div", { class: twoColumns ? "ct-dialog__body ct-form ct-form--columns" : "ct-dialog__body ct-form" }, inputs.map((i) => i.el), error);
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
            // A long form scrolls: the reason it was refused is brought into sight.
            error.scrollIntoView?.({ block: "nearest" });
          } finally {
            button.disabled = false;
          }
        },
      },
      h("h2", { class: "ct-dialog__title" }, title),
      aside ? h("div", { class: "ct-dialog__split" }, body, h("div", { class: "ct-dialog__aside" }, aside)) : body,
      h(
        "div",
        { class: "ct-dialog__actions" },
        h("span", { class: "ct-dialog__spacer" }),
        h("button", { type: "button", class: "ct-button", onclick: () => leave() }, t("dialog.cancel")),
        button,
      ),
    ),
  );
  let touched = false;
  let asking = false;
  const leave = () => {
    if (!keepEdits || !(touched || keepEdits.dirty?.())) {
      dialog.close();
      return;
    }
    if (asking) return;
    asking = true;
    void confirmAction(t("form.discardTitle"), t("form.discardText"), t("form.discard"), async () => {}).then((ok) => {
      asking = false;
      if (ok) dialog.close();
    });
  };
  if (keepEdits) {
    // Escape is handled here rather than by the dialog's cancel, which a browser may stop honouring on a repeat
    // press (close watchers) and close the dialog with the edits.
    dialog.setAttribute("closedby", "none");
    // On the document, not the dialog: focus can fall to the page (a button disabled while saving), and the key still
    // belongs to the topmost open dialog.
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      // Escape on a select closes its list, not the form.
      if (e.key !== "Escape" || e.target instanceof HTMLSelectElement) return;
      const open = [...document.querySelectorAll("dialog[open]")];
      if (open[open.length - 1] !== dialog) return;
      e.preventDefault();
      leave();
    };
    document.addEventListener("keydown", onKey);
    dialog.addEventListener("close", () => document.removeEventListener("keydown", onKey));
    // The fields only: typing a record id into a side panel (a test) is not an edit.
    body.addEventListener("input", () => (touched = true));
    body.addEventListener("change", () => (touched = true));
    // Escape asks first too.
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      leave();
    });
  }
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(saved);
    });
    document.body.append(dialog);
    dialog.showModal();
    // Sized to its content once, when it opens: parts drawn again later (a list of problems, a row shown or added)
    // do not make the dialog grow and shrink under the cursor. The CSS maximum still applies on a narrower screen.
    requestAnimationFrame(() => {
      if (dialog.open) dialog.style.width = `${Math.ceil(dialog.getBoundingClientRect().width)}px`;
    });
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
  return openForm({ title, fields: [{ key: "text", label: text, type: "note" }], submitLabel: action, danger: true, submit: run });
}

/**
 * @typedef {{ key: string, label?: string, color?: string, hidden?: boolean, names?: { [language: string]: string } }} ChoiceRow
 *   `names`: translations of the label by UI language (ADR-0119)
 */

/**
 * An editable ordered list of choices or statuses: key, label, color, hidden. Existing keys cannot be changed or
 * removed, only hidden (ADR-0019); new rows can be added and removed before saving. "Translations" shows a line of
 * per-language names under each row (ADR-0119), open from the start when any row has one.
 * @param {ChoiceRow[]} choices
 * @returns {{ element: HTMLElement, read: () => ChoiceRow[] }}
 */
export function choicesEditor(choices) {
  /** @type {{ row: ChoiceRow, locked: boolean }[]} */
  const rows = choices.map((c) => ({ row: { ...c, names: { ...(c.names ?? {}) } }, locked: true }));
  let translating = rows.some((r) => Object.keys(r.row.names ?? {}).length > 0);
  const list = h("div", { class: "ct-choices" });
  /** @param {{ row: ChoiceRow }} r */
  const namesLine = (r) =>
    h(
      "div",
      { class: "ct-choices__names" },
      availableLanguages().map((language) =>
        h("input", {
          class: "ct-input",
          lang: language,
          maxlength: "200",
          placeholder: t(`language.name.${language}`),
          "aria-label": t("admin.translationOf", { name: r.row.label || r.row.key || t("form.choiceLabel"), language: t(`language.name.${language}`) }),
          value: r.row.names?.[language] ?? "",
          oninput: (e) => {
            r.row.names = { ...r.row.names, [language]: /** @type {HTMLInputElement} */ (e.target).value };
          },
        }),
      ),
    );
  const draw = () =>
    render(
      list,
      rows.flatMap((r, i) => [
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
        translating ? namesLine(r) : null,
      ]),
      h(
        "div",
        { class: "ct-choices__actions" },
        h(
          "button",
          {
            type: "button",
            class: "ct-button",
            onclick: () => {
              rows.push({ row: { key: "", label: "", names: {} }, locked: false });
              draw();
            },
          },
          t("form.addChoice"),
        ),
        h(
          "button",
          {
            type: "button",
            class: "ct-button ct-button--quiet",
            "aria-pressed": String(translating),
            onclick: () => {
              translating = !translating;
              draw();
            },
          },
          translating ? t("admin.translationsHide") : t("admin.translations"),
        ),
      ),
    );
  draw();
  return {
    element: list,
    read: () => {
      const kept = rows.filter((r) => r.locked || r.row.key);
      // Only new keys are checked here; existing ones were accepted when they were created.
      if (kept.some((r) => !r.locked && !/^[a-z][a-z0-9_]{0,39}$/.test(r.row.key))) throw new FormError(t("form.badChoiceKey"));
      return kept.map((r) => {
        const { names, primaryLabel: _, ...row } = /** @type {ChoiceRow & { primaryLabel?: string }} */ (r.row);
        const clean = Object.fromEntries(Object.entries(names ?? {}).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
        // Always sent: a list saved without `names` keeps what each item had, `{}` clears them (ADR-0119).
        return { ...row, label: row.label || row.key, names: clean };
      });
    },
  };
}
