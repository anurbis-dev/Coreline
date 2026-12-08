// A value's group on an entity page: the key rows are grouped by and the label shown.

import { groupKey } from "./summaries.js";

/**
 * @param {unknown} value
 * @param {string} text the value as shown in a cell
 * @param {string} noValue the label of the group without a value
 * @returns {{ key: string, label: string }}
 */
export function fieldLabelForGroup(value, text, noValue) {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return { key: "", label: noValue };
  // Keys as `groupKey` makes them, so the server's per-group summaries find their group rows (plan F3).
  return { key: groupKey(value), label: text || String(value) };
}
