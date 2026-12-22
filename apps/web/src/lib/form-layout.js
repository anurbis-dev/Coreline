// The compact form layout (P18): how each form field is placed. Pure, so it is tested without a DOM.
//
// A form is a grid of rows: the label to the left of the control, a checkbox in the control column with its label
// beside it, and full-width rows for editors that need the room (lists, code, rule cards) or a boxed section.
// A form with many short fields is laid out in two columns of fields instead of one tall scrolling column.
// Below the phone breakpoint the CSS puts every label above its control again.

/** From this many short rows a form is laid out in two columns of fields. */
export const COLUMNS_FROM = 9;

/**
 * @typedef {"field" | "check" | "wide" | "section" | "note"} RowKind
 * field: label left, control right. check: a checkbox in the control column. wide: label above, control across the
 * whole form. section: a boxed frame titled by the label. note: a paragraph across the whole form.
 */

/**
 * @param {{ type: string, wide?: boolean, section?: boolean, code?: boolean }} f
 * @returns {RowKind}
 */
export function rowKind(f) {
  if (f.type === "note") return "note";
  // An editor whose rows join the form: it is laid out across the form, like a wide row.
  if (f.type === "rows") return "wide";
  if (f.type === "custom" && f.section) return "section";
  // Code is wide unless the form says otherwise (short snippets in a two-column form).
  if (f.wide ?? (f.type === "textarea" && f.code)) return "wide";
  if (f.type === "checkbox") return "check";
  return "field";
}

/**
 * Whether a form is laid out in two columns of fields: as asked, or by itself when it has many short rows.
 * @param {{ type: string, wide?: boolean, section?: boolean, code?: boolean }[]} fields
 * @param {boolean | "auto"} [columns]
 */
export function useColumns(fields, columns = "auto") {
  if (typeof columns === "boolean") return columns;
  return fields.filter((f) => ["field", "check"].includes(rowKind(f))).length >= COLUMNS_FROM;
}
