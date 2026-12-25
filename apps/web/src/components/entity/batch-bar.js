// The floating bar for several selected records: set a choice field at once or any other field through a dialog. It goes
// through the bulk endpoint (ADR-0017): permissions per record, one journal transaction, undo.

import { t } from "../../i18n/index.js";
import { h, render } from "../../lib/dom.js";
import { usedFields } from "../../lib/project-settings.js";
import { saveBulk } from "../../lib/save.js";
import { MAX_BULK } from "../../lib/bulk-edit.js";
import { editableFields, openEditDialog } from "./edit-dialog.js";
import { selectedInOrder, sendables } from "./row-menu.js";
import { canSendToClient, MAX_SEND, openSendToClient } from "./send-to-client.js";
import { choicesOf } from "../../lib/schema.js";
import { isEditable } from "../../ui/fields.js";
import { openMenu } from "../../ui/popover.js";
import { icon } from "../../ui/icons.js";
import { MAX_APPLY } from "../../lib/task-templates.js";
import { MAX_REGENERATE_RECORDS, regenerableFields } from "../../lib/regenerate.js";
import { confirmRegenerate } from "../regenerate-dialog.js";
import { canTrash } from "../../lib/trash.js";
import { moveToTrash } from "./trash-actions.js";
import { exportCsv } from "./export-csv.js";

/** @typedef {import("../ct-grid.js").CtGrid} Page */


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
      // Several fields at once, each with its operation (stage p27): the same dialog as the row menu's.
      editableFields(page).length
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button",
              disabled: tooMany,
              onclick: () => void openEditDialog(page, selectedInOrder(page)),
            },
            t("bulkEdit.action", { count }),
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
      // Shares the selected playlists (the sharing setting's containers) with client groups (ADR-0098).
      type.projectScoped && canSendToClient(type.key)
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button",
              disabled: count > MAX_SEND,
              title: count > MAX_SEND ? t("batch.tooMany", { max: MAX_SEND }) : "",
              onclick: () => void openSendToClient(sendables(page, selectedInOrder(page)), type.labelPlural),
            },
            icon("people", { size: 14 }),
            t("clients.sendAction"),
          )
        : null,
      // The selected rows as CSV, in the order on screen (ADR-0084).
      h(
        "button",
        { type: "button", class: "ct-button", disabled: Boolean(page.exporting), onclick: () => void exportCsv(page, selectedInOrder(page)) },
        icon("download", { size: 14 }),
        page.exporting ? t("exportCsv.running") : t("exportCsv.actionRows", { count }),
      ),
      // To the Trash in one request, Undo in the toast (ADR-0077); the rows leave the grid by delta.
      canTrash(type)
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button ct-button--danger",
              disabled: tooMany,
              title: tooMany ? t("batch.tooMany", { max: MAX_BULK }) : "",
              onclick: async (/** @type {Event} */ e) => {
                const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
                b.disabled = true;
                try {
                  await moveToTrash(type, selectedInOrder(page));
                } finally {
                  b.disabled = false;
                }
              },
            },
            icon("trash", { size: 14 }),
            t("trash.moveCount", { count }),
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
}
