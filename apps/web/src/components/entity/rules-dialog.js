// Dialogs for a column's advanced settings: multi-level sorting, nested grouping, and a column's format. Changes apply
// at once, so the page behind shows the result while the dialog is open.

import { t } from "../../i18n/index.js";
import { h, render } from "../../lib/dom.js";
import { colorSwatch } from "../../ui/color-picker.js";
import { checkItem } from "../../ui/controls.js";
import { icon } from "../../ui/icons.js";

/**
 * @typedef {{ field: string, dir: "asc" | "desc" }} Rule
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/page-config.js").ColumnFormat} ColumnFormat
 */

/**
 * @param {string} title
 * @param {Node} body
 */
function openDialog(title, body) {
  const dialog = h(
    "dialog",
    { class: "ct-dialog ct-dialog--narrow", "aria-label": title },
    h("div", { class: "ct-dialog__form" }, h("h2", { class: "ct-dialog__title" }, title), h("div", { class: "ct-dialog__body" }, body), h("div", { class: "ct-dialog__actions" }, h("span", { class: "ct-dialog__spacer" }), h("button", { type: "button", class: "ct-button ct-button--primary", onclick: () => dialog.close() }, t("nav.close")))),
  );
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/**
 * A list of levels, each a field and a direction.
 * @param {{ title: string, addLabel: string, clearLabel: string, empty?: string, fields: Field[], rules: Rule[], levels?: boolean, onChange: (rules: Rule[]) => void }} o
 */
export function editRules(o) {
  let rules = [...o.rules];
  const box = h("div", { class: "ct-rules" });
  const change = (/** @type {Rule[]} */ next) => {
    rules = next;
    o.onChange(rules);
    draw();
  };
  const draw = () => {
    render(
      box,
      rules.length === 0 && o.empty ? h("p", { class: "ct-muted" }, o.empty) : null,
      rules.map((rule, i) => {
        const field = h(
          "select",
          { class: "ct-input", "aria-label": t("filter.field"), onchange: () => change(rules.map((r, x) => (x === i ? { ...r, field: field.value } : r))) },
          o.fields.map((f) => h("option", { value: f.key, selected: f.key === rule.field }, f.label)),
        );
        const dir = h(
          "select",
          { class: "ct-input ct-rules__dir", "aria-label": t("rules.direction"), onchange: () => change(rules.map((r, x) => (x === i ? { ...r, dir: dir.value === "desc" ? "desc" : "asc" } : r))) },
          h("option", { value: "asc", selected: rule.dir === "asc" }, t("rules.asc")),
          h("option", { value: "desc", selected: rule.dir === "desc" }, t("rules.desc")),
        );
        return h(
          "div",
          { class: "ct-rules__row" },
          o.levels ? h("span", { class: "ct-rules__level ct-mono" }, t("rules.level", { n: i + 1 })) : null,
          field,
          dir,
          h("button", { type: "button", class: "ct-tool", title: t("rules.remove"), "aria-label": t("rules.remove"), onclick: () => change(rules.filter((_, x) => x !== i)) }, icon("trash")),
        );
      }),
      h(
        "div",
        { class: "ct-rules__actions" },
        h(
          "button",
          {
            type: "button",
            class: "ct-button",
            onclick: () => {
              const free = o.fields.find((f) => !rules.some((r) => r.field === f.key)) ?? o.fields[0];
              if (free) change([...rules, { field: free.key, dir: "asc" }]);
            },
          },
          icon("plus"),
          o.addLabel,
        ),
        rules.length ? h("button", { type: "button", class: "ct-link-button", onclick: () => change([]) }, o.clearLabel) : null,
      ),
    );
  };
  draw();
  openDialog(o.title, box);
}

/**
 * A column's wrap and colors.
 * @param {{ title: string, format: ColumnFormat, onChange: (format: ColumnFormat | null) => void }} o
 */
export function editFormat(o) {
  let format = { ...o.format };
  const box = h("div", { class: "ct-rules" });
  const change = () => o.onChange(format);
  const draw = () => {
    render(
      box,
      checkItem({
        checked: Boolean(format.wrap),
        label: t("format.wrap"),
        onclick: () => {
          format = { ...format, wrap: !format.wrap };
          change();
          draw();
        },
      }),
      h(
        "div",
        { class: "ct-rules__line" },
        h("span", {}, t("format.background")),
        colorSwatch({
          value: format.bg ?? "",
          label: t("format.background"),
          onChange: (hex) => {
            format = { ...format, bg: hex };
            change();
          },
        }),
      ),
      h(
        "div",
        { class: "ct-rules__line" },
        h("span", {}, t("format.text")),
        colorSwatch({
          value: format.text ?? "",
          label: t("format.text"),
          onChange: (hex) => {
            format = { ...format, text: hex };
            change();
          },
        }),
      ),
      h(
        "button",
        {
          type: "button",
          class: "ct-link-button",
          onclick: () => {
            format = {};
            o.onChange(null);
            draw();
          },
        },
        t("format.reset"),
      ),
    );
  };
  draw();
  openDialog(o.title, box);
}
