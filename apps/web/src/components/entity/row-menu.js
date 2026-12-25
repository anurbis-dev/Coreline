// The context menu of grid rows (plan "Gap audit 2026-12-22", stage p27): right-click, a long press on touch, the row's
// "⋯" button, or the ContextMenu key / Shift+F10 on the active row. It acts on the selection; a row outside the
// selection is selected first (`contextSelection`). Items the reader may not use are hidden; the server checks anyway.

import { t } from "../../i18n/index.js";
import { exportCsv } from "./export-csv.js";
import { usedFields } from "../../lib/project-settings.js";
import { MAX_REGENERATE_RECORDS, regenerableFields } from "../../lib/regenerate.js";
import { MAX_BULK } from "../../lib/bulk-edit.js";
import { links } from "../../lib/links.js";
import { contextSelection } from "../../lib/selection.js";
import { MAX_DUPLICATE, canDuplicate, hasRelated } from "../../lib/duplicate.js";
import { duplicateRecords, duplicateWithRelated } from "./duplicate.js";
import { MAX_APPLY } from "../../lib/task-templates.js";
import { THUMBNAIL_KEY } from "../../lib/thumbnails.js";
import { toTsv } from "../../lib/tsv.js";
import { editField, fieldText, isEditable } from "../../ui/fields.js";
import { openMenu } from "../../ui/popover.js";
import { showError, showMessage } from "../../ui/toast.js";
import { confirmRegenerate } from "../regenerate-dialog.js";
import { canAddToList } from "./add-to-list.js";
import { canTrash } from "../../lib/trash.js";
import { moveToTrash } from "./trash-actions.js";
import { editableFields, openEditDialog } from "./edit-dialog.js";
import { canSendToClient, MAX_SEND, openSendToClient } from "./send-to-client.js";

/**
 * @typedef {import("../ct-grid.js").CtGrid} Page
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/live-view.js").RecordData} RecordData
 * @typedef {import("../../ui/popover.js").MenuItem} MenuItem
 */

/**
 * Opens the menu for a row: selects it first when it is outside the selection.
 * @param {Page} page
 * @param {number} id the row acted on
 * @param {{ field?: string | null, point?: { x: number, y: number }, anchor?: Element }} at the clicked column, and where
 */
export function openRowMenu(page, id, at) {
  const next = contextSelection(page.selected, id);
  if (next !== page.selected) {
    page.selected = next;
    page.anchor = id;
    page.selectionChanged();
  }
  page.inspect(id);
  const items = rowMenuItems(page, id, at.field ?? null);
  if (!items.length) return null;
  // Opened from a button or a focused row: the rows may have been drawn again meanwhile (the selection changed), so
  // the focus goes back to the row's own button or row by id when the anchor is gone.
  const anchor = at.anchor;
  const onClose = anchor
    ? () =>
        setTimeout(() => {
          const focus = document.activeElement;
          if (anchor.isConnected || (focus && focus !== document.body)) return;
          const row = /** @type {HTMLElement | null} */ (page.body.querySelector(`[data-id="${id}"]`));
          const target = row?.querySelector(".ct-table__more") ?? row;
          if (target instanceof HTMLElement) target.focus({ preventScroll: true });
        })
    : undefined;
  return openMenu({ ...(anchor ? { anchor } : {}), ...(at.point ? { point: at.point } : {}), ...(onClose ? { onClose } : {}), items });
}

/**
 * The menu's items, in the audit's order.
 * @param {Page} page
 * @param {number} id the row acted on (one of the selection)
 * @param {string | null} fieldKey the clicked column, when the menu opened on a cell
 * @returns {MenuItem[]}
 */
export function rowMenuItems(page, id, fieldKey) {
  const type = page.type;
  const schema = page.schema;
  if (!type || !schema) return [];
  const ids = selectedInOrder(page);
  const count = ids.length;
  const record = page.view?.records.get(id);
  const one = count === 1;
  const tooMany = count > MAX_BULK;
  /** @type {MenuItem[][]} */
  const groups = [];

  // 1. Open, in a new tab, copy the link: one row.
  if (one) {
    const href = record ? page.titleHref(record) : page.titleHref(/** @type {RecordData} */ ({ type: type.key, id, projectId: page.projectId ?? 0, version: 0, fields: {} }));
    groups.push([
      { label: t("rowMenu.open"), onSelect: () => page.openRecord(id, href) },
      // A phone has no tabs to speak of: the record opens over the page there.
      ...(page.phone.matches ? [] : [{ label: t("rowMenu.openNewTab"), onSelect: () => void window.open(href, "_blank", "noopener") }]),
      { label: t("rowMenu.copyLink"), onSelect: () => void copyText(new URL(href, location.origin).href, t("rowMenu.linkCopied")) },
    ]);
  }

  // 2. Edit several fields in one dialog; set the clicked column's field (one row: its own editor in the cell; several:
  // the dialog starting with that field).
  const field = fieldKey ? settableField(page, fieldKey) : null;
  /** @type {MenuItem[]} */
  const edits = [];
  const limit = tooMany ? { disabled: true, hint: t("batch.tooMany", { max: MAX_BULK }) } : {};
  if (editableFields(page).length) edits.push({ label: t("bulkEdit.action", { count }), ...limit, onSelect: () => void openEditDialog(page, ids, field?.key ?? null) });
  if (field) {
    edits.push({
      label: t("rowMenu.setField", { field: field.label }),
      ...limit,
      onSelect: () => {
        const cell = one ? page.cellElement(id, field.key) : null;
        if (one && cell && record) editField(cell, field, record, page.fieldCtx);
        else void openEditDialog(page, ids, field.key);
      },
    });
  }
  if (edits.length) groups.push(edits);

  // 3. Copy the rows as tab-separated text of the visible columns, for a spreadsheet.
  groups.push([
    { label: one ? t("rowMenu.copyRow") : t("rowMenu.copyRows", { count }), disabled: tooMany, onSelect: () => void copyRows(page, ids) },
    // The rows as a CSV file, through the server (ADR-0084): no row limit, values as the reader may see them.
    { label: t("exportCsv.actionRows", { count }), disabled: Boolean(page.exporting), onSelect: () => void exportCsv(page, ids) },
  ]);

  // 4. Actions moved in from the batch bar and the toolbar, shown when they apply.
  /** @type {MenuItem[]} */
  const actions = [];
  if (canAddToList(schema, type.key, page.projectId)) actions.push({ label: t("rowMenu.addToList"), onSelect: () => page.addToList() });
  // Shares the selected containers (playlists) with client groups of their projects (ADR-0098); administrators only.
  if (type.projectScoped && canSendToClient(type.key)) {
    actions.push({
      label: t("clients.sendAction"),
      icon: "people",
      disabled: count > MAX_SEND,
      ...(count > MAX_SEND ? { hint: t("batch.tooMany", { max: MAX_SEND }) } : {}),
      onSelect: () => void openSendToClient(sendables(page, ids), type.labelPlural),
    });
  }
  if (page.templates?.length) {
    const busy = ids.every((x) => page.applying.has(x));
    actions.push({
      label: t("templates.apply"),
      disabled: count > MAX_APPLY || busy,
      ...(count > MAX_APPLY ? { hint: t("templates.tooMany", { max: MAX_APPLY }) } : busy ? { hint: t("templates.applying") } : {}),
      submenu: () => page.templateItems(ids),
    });
  }
  if (regenerableFields(type).length) {
    actions.push({
      label: t("regenerate.action"),
      disabled: count > MAX_REGENERATE_RECORDS,
      ...(count > MAX_REGENERATE_RECORDS ? { hint: t("batch.tooMany", { max: MAX_REGENERATE_RECORDS }) } : {}),
      onSelect: () => void confirmRegenerate({ records: { type: type.key, ids } }).catch((e) => showError(e)),
    });
  }
  if (actions.length) groups.push(actions);

  // 5. Copies of the selected records, selected once they arrive.
  if (canDuplicate(type)) {
    const over = count > MAX_DUPLICATE;
    groups.push([
      {
        label: one ? t("duplicate.actionOne") : t("duplicate.action", { count }),
        disabled: over,
        ...(over ? { hint: t("batch.tooMany", { max: MAX_DUPLICATE }) } : {}),
        onSelect: () => void duplicateRows(page, ids, false),
      },
      // With the records linked under them (ADR-0086), when the schema and the reader's rights allow any.
      ...(hasRelated(schema, type)
        ? [
            {
              label: t("duplicate.withAction"),
              disabled: over,
              ...(over ? { hint: t("batch.tooMany", { max: MAX_DUPLICATE }) } : {}),
              onSelect: () => void duplicateRows(page, ids, true),
            },
          ]
        : []),
    ]);
  }

  // 6. Move to the Trash (ADR-0077), last and apart: one request, Undo in the toast, no confirm.
  if (canTrash(type)) groups.push([trashItem(page, ids, record)]);

  const display = type.fields.find((f) => f.key === type.displayField);
  const title = one ? (record && display ? fieldText(schema, display, record.fields[display.key]) : "") || `${type.label} #${id}` : t("rowMenu.title", { count, type: type.labelPlural || type.label });
  return [{ heading: title }, ...groups.flatMap((g, i) => (i ? [{ separator: true }, ...g] : g))];
}

/**
 * The selected records as "Send to client" takes them: with their project and name. Rows no longer in the view are
 * left out (their project is not known here).
 * @param {Page} page
 * @param {number[]} ids
 */
export function sendables(page, ids) {
  const type = /** @type {NonNullable<Page["type"]>} */ (page.type);
  const display = type.fields.find((f) => f.key === type.displayField);
  return ids.flatMap((id) => {
    const r = page.view?.records.get(id);
    const projectId = page.projectId ?? r?.projectId ?? null;
    if (!r || projectId === null) return [];
    const label = (page.schema && display ? fieldText(page.schema, display, r.fields[display.key]) : "") || `${type.label} #${id}`;
    return [{ type: type.key, id, projectId, label }];
  });
}

/**
 * Duplicates the rows, alone or with the records linked under them; the copies are selected when the view shows them.
 * @param {Page} page
 * @param {number[]} ids
 * @param {boolean} withRelated ask which linked records to copy with them (ADR-0086)
 */
async function duplicateRows(page, ids, withRelated) {
  const type = page.type;
  const schema = page.schema;
  if (!type || !schema) return;
  const display = type.fields.find((f) => f.key === type.displayField);
  /** @type {Map<number, string>} */
  const names = new Map();
  for (const id of ids) {
    const r = page.view?.records.get(id);
    const text = r && display ? fieldText(schema, display, r.fields[display.key]) : "";
    if (text) names.set(id, text);
  }
  const copies = withRelated ? await duplicateWithRelated(schema, type, ids, names) : await duplicateRecords(type, ids, names);
  if (copies?.length && page.type === type) page.selectWhenShown(copies);
}

/**
 * "Move to Trash" for the selection; a single row's toast says its name.
 * @param {Page} page
 * @param {number[]} ids
 * @param {RecordData | undefined} record the row acted on, when one row is selected
 * @returns {MenuItem}
 */
export function trashItem(page, ids, record) {
  const type = /** @type {import("../../lib/schema.js").EntityType} */ (page.type);
  const tooMany = ids.length > MAX_BULK;
  const display = type.fields.find((f) => f.key === type.displayField);
  const name = ids.length === 1 && record && display && page.schema ? fieldText(page.schema, display, record.fields[display.key]) || null : null;
  return {
    label: ids.length === 1 ? t("trash.move") : t("trash.moveCount", { count: ids.length }),
    icon: "trash",
    danger: true,
    disabled: tooMany,
    ...(tooMany ? { hint: t("batch.tooMany", { max: MAX_BULK }) } : {}),
    onSelect: () => void moveToTrash(type, ids, { name }),
  };
}

/**
 * The clicked column's field when it can be set from the menu: a field of the type itself, editable, used here.
 * Columns through links, thumbnails, step and rollup columns have their own editors.
 * @param {Page} page
 * @param {string} key
 * @returns {Field | null}
 */
export function settableField(page, key) {
  if (key.includes(".") || key === THUMBNAIL_KEY) return null;
  const field = usedFields(page.type?.fields ?? []).find((f) => f.key === key);
  return field && isEditable(field) ? field : null;
}

/**
 * The selected rows in the order on screen (rows not shown, in a collapsed group, last).
 * @param {Page} page
 */
export function selectedInOrder(page) {
  const order = new Map(page.order().map((x, i) => [x, i]));
  return [...page.selected].sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
}

/**
 * Copies rows as tab-separated text: a header of the visible column labels, then a line per row. Rows not loaded yet
 * are read first, and the names of linked records, so a Shift range over unseen rows copies in full. The clipboard is
 * asked at once, with the text to come (`ClipboardItem` with a promise), so the click still counts when it arrives.
 * @param {Page} page
 * @param {number[]} ids
 */
async function copyRows(page, ids) {
  const view = page.view;
  const schema = page.schema;
  if (!view || !schema) return;
  const columns = (page.table?.drawn ?? page.config?.columns.filter((c) => c.visible) ?? [])
    .map((c) => page.fieldOf(c.key))
    .filter(/** @returns {f is Field} */ (f) => f !== undefined && f.key !== THUMBNAIL_KEY && f.type !== "step_tasks" && f.type !== "rollup");
  let count = 0;
  const make = async () => {
    /** @type {Map<number, RecordData>} */
    const records = new Map();
    const missing = [];
    for (const id of ids) {
      const r = view.records.get(id);
      if (r) records.set(id, r);
      else missing.push(id);
    }
    for (let i = 0; i < missing.length; i += 200) for (const r of await view.fetchRecords(missing.slice(i, i + 200))) records.set(r.id, r);
    /** @type {[Field, unknown][][]} */
    const rows = [];
    for (const id of ids) {
      const r = records.get(id);
      if (!r) continue; // gone meanwhile (deleted or no longer visible)
      const linked = view.columns.get(id) ?? /** @type {Record<string, unknown>} */ (/** @type {any} */ (r).columns ?? {});
      rows.push(columns.map((f) => [f, f.key.includes(".") ? linked[f.key] : r.fields[f.key]]));
    }
    await links.load(rows.flatMap((row) => row.flatMap(([, v]) => refsIn(v))));
    count = rows.length;
    return toTsv([columns.map((f) => f.label), ...rows.map((row) => row.map(([f, v]) => fieldText(schema, f, v) ?? ""))]);
  };
  await copyText(make, () => t("rowMenu.rowsCopied", { count }));
}

/**
 * The record references in a value (a link, or a list of links).
 * @param {unknown} value
 * @returns {{ type: string, id: number }[]}
 */
function refsIn(value) {
  const isRef = (/** @type {any} */ v) => v !== null && typeof v === "object" && typeof v.type === "string" && typeof v.id === "number";
  if (Array.isArray(value)) return value.filter(isRef);
  return isRef(value) ? [/** @type {{ type: string, id: number }} */ (value)] : [];
}

/**
 * Writes text that may still be on its way to the clipboard. A failure to make the text (the server did not answer)
 * is shown as such; a refusal of the clipboard says how to allow it.
 * @param {string | (() => Promise<string>)} text
 * @param {string | (() => string)} done the toast on success
 */
async function copyText(text, done) {
  /** @type {unknown} */
  let failed = null;
  const made = (typeof text === "string" ? Promise.resolve(text) : text()).catch((e) => {
    failed = e;
    throw e;
  });
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": made.then((s) => new Blob([s], { type: "text/plain" })) })]);
    } else {
      await navigator.clipboard.writeText(await made);
    }
    showMessage(typeof done === "string" ? done : done());
  } catch {
    showError(failed ?? t("rowMenu.noClipboard"));
  }
}
