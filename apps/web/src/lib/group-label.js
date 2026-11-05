// A value's group on an entity page: the key rows are grouped by and the label shown.

/**
 * @param {unknown} value
 * @param {string} text the value as shown in a cell
 * @param {string} noValue the label of the group without a value
 * @returns {{ key: string, label: string }}
 */
export function fieldLabelForGroup(value, text, noValue) {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return { key: "", label: noValue };
  return { key: typeof value === "object" ? JSON.stringify(value) : String(value), label: text || String(value) };
}
