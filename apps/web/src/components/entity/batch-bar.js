// The floating bar for several selected records: set a choice field at once or any other field through a dialog. It goes
// through the bulk endpoint (ADR-0017): permissions per record, one journal transaction, undo.

import { t } from "../../i18n/index.js";
import { h, render } from "../../lib/dom.js";
import { FormError, openForm } from "../../lib/form.js";
import { usedFields } from "../../lib/project-settings.js";
import { saveBulk } from "../../lib/save.js";
import { choicesOf } from "../../lib/schema.js";
import { fieldInput, isEditable, openLinkPicker, readInput } from "../../ui/fields.js";
import { openMenu } from "../../ui/popover.js";
import { MAX_APPLY } from "../../lib/task-templates.js";
import { MAX_REGENERATE_RECORDS, regenerableFields } from "../../lib/regenerate.js";
import { confirmRegenerate } from "../regenerate-dialog.js";

/** @typedef {import("../ct-grid.js").CtGrid} Page */

export const MAX_BULK = 5000;

export class BatchBar {
  el = h("div", { class: "ct-batch", role: "toolbar", hidden: true });

  /** @param {Page} page */
  constructor(page) {
    this.page = page;
  }

  draw() {
    const { page } = this;
    const count = page.selected.size;
    this.el.hidden = count < 2;
    this.el.setAttribute("aria-label", t("batch.label"));
    if (count < 2 || !page.type || !page.schema) {
      render(this.el);
      return;
    }
    const schema = page.schema;
    const type = page.type;
    // Fields this project switched off are not offered (ADR-0031); the server would refuse them.
    const fields = usedFields(type.fields);
    const choices = fields.filter((f) => isEditable(f) && (f.type === "status" || f.type === "enum")).slice(0, 3);
    const others = fields.filter((f) => isEditable(f) && !choices.includes(f));
    const set = (/** @type {string} */ key, /** @type {unknown} */ value) => saveBulk(type.key, [...page.selected], { [key]: value });
    // The server refuses more than MAX_BULK records in one edit: the controls say so before anyone tries.
    const tooMany = count > MAX_BULK;
    render(
      this.el,
      h("span", { class: "ct-batch__count ct-num" }, count),
      h("span", { class: "ct-batch__title" }, t("batch.title")),
      tooMany ? h("span", { class: "ct-batch__warning" }, t("batch.tooMany", { max: MAX_BULK })) : null,
      choices.map((f) =>
        h(
          "select",
          {
            class: "ct-input ct-batch__select",
            "aria-label": t("batch.setField", { field: f.label }),
            disabled: tooMany,
            onchange: (e) => {
              const select = /** @type {HTMLSelectElement} */ (e.target);
              const value = select.value;
              select.value = "";
              if (value) void set(f.key, value);
            },
          },
          h("option", { value: "", disabled: true, selected: true }, t("batch.setField", { field: f.label })),
          choicesOf(schema, f)
            .filter((c) => !c.hidden)
            .map((c) => h("option", { value: c.key }, c.label ?? c.key)),
        ),
      ),
      // Task templates for the selection (plan B3): only missing tasks are created, with undo.
      page.templates?.length
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button",
              "aria-haspopup": "menu",
              disabled: count > MAX_APPLY || [...page.selected].every((id) => page.applying.has(id)),
              title: count > MAX_APPLY ? t("templates.tooMany", { max: MAX_APPLY }) : "",
              onclick: (e) => void openMenu({ anchor: /** @type {Element} */ (e.currentTarget), items: page.templateItems([...page.selected]) }),
            },
            page.applying.size ? t("templates.applying") : t("templates.apply"),
          )
        : null,
      others.length
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button",
              "aria-haspopup": "menu",
              disabled: tooMany,
              onclick: (e) =>
                void openMenu({
                  anchor: /** @type {Element} */ (e.currentTarget),
                  items: others.map((f) => ({ label: f.label, onSelect: () => void this.editOther(f) })),
                }),
            },
            t("batch.more"),
          )
        : null,
      // Previews made again with the current media settings (ADR-0072 amendment); the server checks each record.
      regenerableFields(type).length
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button",
              disabled: count > MAX_REGENERATE_RECORDS,
              title: count > MAX_REGENERATE_RECORDS ? t("batch.tooMany", { max: MAX_REGENERATE_RECORDS }) : "",
              onclick: async (/** @type {Event} */ e) => {
                const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
                b.disabled = true;
                try {
                  await confirmRegenerate({ records: { type: type.key, ids: [...page.selected] } });
                } finally {
                  b.disabled = false;
                }
              },
            },
            t("regenerate.action"),
          )
        : null,
      h(
        "button",
        {
          type: "button",
          class: "ct-link-button",
          onclick: () => {
            page.selected = new Set();
            page.selectionChanged();
          },
        },
        t("batch.clear"),
      ),
    );
  }

  /**
   * Asks for a value of any other field, then applies it to the selection.
   * @param {import("../../lib/schema.js").Field} field
   */
  async editOther(field) {
    const { page } = this;
    const type = page.type;
    if (!type) return;
    const ids = [...page.selected];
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
        field.required ? null : h("option", { value: "" }, "—"),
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
    await openForm({
      title: t("batch.setField", { field: field.label }),
      submitLabel: t("batch.apply", { count: ids.length }),
      fields: [{ key: "value", label: field.label, type: "custom", element, read }],
      submit: async (v) => {
        await saveBulk(type.key, ids, { [field.key]: v.value });
      },
    });
  }
}
