// The Trash on the client (ADR-0076, ADR-0077): moving records to it with Undo, the Trash list's address, restoring
// a selection that spans types, and the messages that tell what went along.

import { t } from "../i18n/index.js";
import { api } from "./api.js";
import { MAX_BULK } from "./bulk-edit.js";

/**
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ type: string, id: number, name: unknown, project: { type: string, id: number } | null, deletedAt: string,
 *   deletedBy: { id: number, name: string } | null, with: number, canRestore: boolean }} TrashEntry
 * @typedef {{ type: string, project: string }} TrashFilter the Trash screen's filter as kept in the address
 */

export { MAX_BULK };
/** Entries asked for per page (the server's default; at most 200). */
export const TRASH_PAGE = 50;

/**
 * Whether the reader may move records of the type to the Trash (a delete grant; ADR-0077). The row condition is
 * checked on the write.
 * @param {EntityType | null | undefined} type
 */
export function canTrash(type) {
  return type?.deletable === true;
}

/**
 * The key of an entry, unique across types.
 * @param {{ type: string, id: number }} entry
 */
export const entryKey = (entry) => `${entry.type}:${entry.id}`;

/**
 * The text of "Moved to the Trash": what was chosen and, when records went along (a shot's tasks), how many.
 * @param {{ matched: number, changed: number }} result the bulk route's answer
 * @param {{ label: string, labelPlural?: string }} type
 * @param {string | null} [name] the record's name, when one record was moved from its page
 */
export function movedText(result, type, name = null) {
  const extra = Math.max(0, result.changed - result.matched);
  const what = result.matched === 1 && name ? t("trash.movedOne", { name }) : t("trash.moved", { count: result.matched, type: result.matched === 1 ? type.label : type.labelPlural || type.label });
  return extra ? `${what} ${t("trash.movedWith", { count: extra })}` : what;
}

/**
 * The Trash list's request path.
 * @param {TrashFilter} filter
 * @param {{ cursor?: string | null, limit?: number }} [page]
 */
export function trashPath(filter, page = {}) {
  const q = new URLSearchParams();
  if (filter.type) q.set("type", filter.type);
  if (filter.project) q.set("project", filter.project);
  q.set("limit", String(page.limit ?? TRASH_PAGE));
  if (page.cursor) q.set("cursor", page.cursor);
  return `/trash?${q}`;
}

/**
 * The filter kept in the address; a project page fixes the project.
 * @param {string} search `location.search`
 * @param {number | null} project the project of a per-project Trash
 * @returns {TrashFilter}
 */
export function readTrashFilter(search, project = null) {
  const q = new URLSearchParams(search);
  const id = project ?? Number(q.get("project"));
  return { type: q.get("type") ?? "", project: Number.isSafeInteger(id) && id > 0 ? String(id) : "" };
}

/**
 * The query string for a filter (the project is left out on a per-project Trash, where the path holds it).
 * @param {TrashFilter} filter
 * @param {boolean} projectInPath
 */
export function writeTrashFilter(filter, projectInPath) {
  const q = new URLSearchParams();
  if (filter.type) q.set("type", filter.type);
  if (filter.project && !projectInPath) q.set("project", filter.project);
  const s = q.toString();
  return s ? `?${s}` : "";
}

/**
 * The selected entries grouped by type, in the order the screen shows them; entries the reader may not restore are
 * left out.
 * @param {readonly TrashEntry[]} entries in screen order
 * @param {ReadonlySet<string>} selected entry keys
 * @returns {Map<string, number[]>}
 */
export function restoreGroups(entries, selected) {
  /** @type {Map<string, number[]>} */
  const groups = new Map();
  for (const e of entries) {
    if (!e.canRestore || !selected.has(entryKey(e))) continue;
    const ids = groups.get(e.type) ?? [];
    ids.push(e.id);
    groups.set(e.type, ids);
  }
  return groups;
}

/**
 * @typedef {{ restored: { type: string, ids: number[], changed: number }[], refused: { type: string, ids: number[], error: unknown }[], txs: number[] }} RestoreResult
 */

/**
 * Restores a selection that may span types: one request per type (the route takes one), in order. A refusal of one
 * type leaves the others restored; both are returned (ADR-0077).
 * @param {Map<string, number[]>} groups
 * @param {(method: string, path: string, body?: unknown) => Promise<any>} [call]
 * @returns {Promise<RestoreResult>}
 */
export async function restoreSelection(groups, call = api) {
  /** @type {RestoreResult} */
  const result = { restored: [], refused: [], txs: [] };
  for (const [type, all] of groups) {
    for (let i = 0; i < all.length; i += MAX_BULK) {
      const ids = all.slice(i, i + MAX_BULK);
      try {
        const res = await call("POST", "/bulk/restore", { type, ids, expectedCount: ids.length });
        result.restored.push({ type, ids, changed: Number(res.changed) || 0 });
        if (res.tx !== null && res.tx !== undefined) result.txs.push(res.tx);
      } catch (error) {
        result.refused.push({ type, ids, error });
      }
    }
  }
  return result;
}

/**
 * Undoes restore transactions, newest first, so each one finds the state it made.
 * @param {number[]} txs
 * @param {(method: string, path: string, body?: unknown) => Promise<any>} [call]
 */
export async function undoAll(txs, call = api) {
  for (const tx of [...txs].reverse()) await call("POST", "/undo", { tx });
}

/**
 * How many records a restore brought back, those that went along included.
 * @param {RestoreResult} result
 */
export const restoredCount = (result) => result.restored.reduce((n, r) => n + r.changed, 0);

/**
 * The text of a restore's toast: the records chosen and, when records came back with them, how many.
 * @param {RestoreResult} result
 */
export function restoredText(result) {
  const chosen = result.restored.reduce((n, r) => n + r.ids.length, 0);
  const extra = Math.max(0, restoredCount(result) - chosen);
  const what = t("trash.restored", { count: chosen });
  return extra ? `${what} ${t("trash.movedWith", { count: extra })}` : what;
}

/**
 * What a permanent delete of the selection names, in screen order, and how many records that went along go with it
 * (ADR-0080).
 * @param {readonly TrashEntry[]} entries in screen order
 * @param {ReadonlySet<string>} selected entry keys
 * @returns {{ items: { type: string, id: number }[], linked: number }}
 */
export function purgeItems(entries, selected) {
  const chosen = entries.filter((e) => selected.has(entryKey(e)));
  return { items: chosen.map((e) => ({ type: e.type, id: e.id })), linked: chosen.reduce((n, e) => n + e.with, 0) };
}
