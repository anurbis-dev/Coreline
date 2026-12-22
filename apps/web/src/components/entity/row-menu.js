// The context menu of grid rows (plan "Gap audit 2026-12-22", stage p27): right-click, a long press on touch, the row's
// "⋯" button, or the ContextMenu key / Shift+F10 on the active row. It acts on the selection; a row outside the
// selection is selected first (`contextSelection`). Items the reader may not use are hidden; the server checks anyway.

import { t } from "../../i18n/index.js";
import { usedFields } from "../../lib/project-settings.js";
import { MAX_REGENERATE_RECORDS, regenerableFields } from "../../lib/regenerate.js";
import { contextSelection } from "../../lib/selection.js";
import { MAX_APPLY } from "../../lib/task-templates.js";
import { THUMBNAIL_KEY } from "../../lib/thumbnails.js";
import { editField, fieldText, isEditable } from "../../ui/fields.js";
import { openMenu } from "../../ui/popover.js";
import { showError, showMessage } from "../../ui/toast.js";
import { confirmRegenerate } from "../regenerate-dialog.js";
import { canAddToList } from "./add-to-list.js";
import { MAX_BULK } from "./batch-bar.js";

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
  return openMenu({ ...(at.anchor ? { anchor: at.anchor } : {}), ...(at.point ? { point: at.point } : {}), items });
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

  // 2. Set the clicked column's field (one row: its own editor in the cell; several: the batch dialog).
  const field = fieldKey ? settableField(page, fieldKey) : null;
  if (field) {
    groups.push([
      {
        label: t("rowMenu.setField", { field: field.label }),
        disabled: tooMany,
        ...(tooMany ? { hint: t("batch.tooMany", { max: MAX_BULK }) } : {}),
        onSelect: () => {
          const cell = one ? page.cellElement(id, field.key) : null;
          if (one && cell && record) editField(cell, field, record, page.fieldCtx);
          else void page.batch.editOther(field);
        },
      },
    ]);
  }

  // 3. Copy the rows as tab-separated text of the visible columns, for a spreadsheet.
  groups.push([{ label: one ? t("rowMenu.copyRow") : t("rowMenu.copyRows", { count }), disabled: tooMany, onSelect: () => void copyRows(page, ids) }]);

  // 4. Actions moved in from the batch bar and the toolbar, shown when they apply.
  /** @type {MenuItem[]} */
  const actions = [];
  if (canAddToList(schema, type.key, page.projectId)) actions.push({ label: t("rowMenu.addToList"), onSelect: () => page.addToList() });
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

  const title = one ? (record && type.displayField ? fieldText(schema, /** @type {Field} */ (type.fields.find((f) => f.key === type.displayField)), record.fields[type.displayField]) : "") || `${type.label} #${id}` : t("rowMenu.title", { count, type: type.labelPlural || type.label });
  return [{ heading: title }, ...groups.flatMap((g, i) => (i ? [{ separator: true }, ...g] : g))];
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
 * are read first, so a Shift range over unseen rows copies in full.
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
  /** @type {Map<number, RecordData>} */
  const records = new Map();
  const missing = [];
  for (const id of ids) {
    const r = view.records.get(id);
    if (r) records.set(id, r);
    else missing.push(id);
  }
  try {
    for (let i = 0; i < missing.length; i += 200) for (const r of await view.fetchRecords(missing.slice(i, i + 200))) records.set(r.id, r);
  } catch (e) {
    showError(e);
    return;
  }
  const cell = (/** @type {string} */ s) => s.replace(/[\t\r\n]+/g, " ");
  const lines = [columns.map((f) => cell(f.label)).join("\t")];
  for (const id of ids) {
    const r = records.get(id);
    if (!r) continue; // gone meanwhile (deleted or no longer visible)
    const linked = view.columns.get(id) ?? /** @type {Record<string, unknown>} */ (/** @type {any} */ (r).columns ?? {});
    lines.push(columns.map((f) => cell(fieldText(schema, f, f.key.includes(".") ? linked[f.key] : r.fields[f.key]) ?? "")).join("\t"));
  }
  await copyText(lines.join("\n"), t("rowMenu.rowsCopied", { count: lines.length - 1 }));
}

/**
 * @param {string} text
 * @param {string} done the toast on success
 */
async function copyText(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    showMessage(done);
  } catch {
    showError(t("rowMenu.noClipboard"));
  }
}
