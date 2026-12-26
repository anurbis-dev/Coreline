// Query field drill-down (ADR-0104): which values open the records behind them, the server's answer, and where
// "Open in full" goes. Pure, so it is tested without a browser.

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {{ field: string, source: Ref, op: string, value: unknown, type: string, via: string, filter: unknown, latest?: Ref | null }} Drill
 *   the server's answer: the filter that selects the records the reader's value is computed from
 */

/**
 * Sent (bubbling, cancelable) by a record view whose query field value was clicked, with `{ record, field }`: a page
 * with a right pane shows the list there and cancels the event; otherwise the record view opens the phone sheet.
 */
export const QUERY_DRILL_EVENT = "ct-query-drill";

/** The page size of the list: records loaded at once, and added by "Show more". */
export const DRILL_PAGE = 100;

/**
 * What a click on a query field's value opens: "list" for count, sum, average, min and max (the records counted),
 * "record" for latest of a field (the record the value comes from), null for anything else. A latest record link
 * (ADR-0097) is already a link to its record.
 * @param {Field} field
 * @returns {"list" | "record" | null}
 */
export function drillKind(field) {
  const q = field.settings?.query;
  if (!field.computed || !q || field.key.includes(".")) return null;
  if (q.op === "latest") return q.field ? "record" : null;
  return "list";
}

/**
 * Whether the value of a field opens a drill-down: a query field with a value shown (a count of 0 opens its empty
 * list; an empty cell has nothing to click).
 * @param {Field} field
 * @param {unknown} value
 */
export function drillable(field, value) {
  return drillKind(field) !== null && value !== null && value !== undefined && value !== "";
}

/**
 * The API path of a drill-down, with the reader's time zone for relative dates in the definition.
 * @param {Ref} source
 * @param {string} field
 * @param {string} [timeZone]
 */
export function drillPath(source, field, timeZone) {
  const tz = timeZone ? `?timeZone=${encodeURIComponent(timeZone)}` : "";
  return `/records/${encodeURIComponent(source.type)}/${source.id}/query-fields/${encodeURIComponent(field)}${tz}`;
}

/**
 * The target type's grid with the drill-down's filter in the address, so it can be saved as a view: inside the
 * project for a project-scoped type, the studio-wide page for another. A project-scoped type has no grid outside a
 * project (a person's tasks seen from /data/person): null, no link.
 * @param {Schema} schema
 * @param {Drill} drill
 * @param {number | null} projectId
 * @returns {string | null}
 */
export function drillGridHref(schema, drill, projectId) {
  const type = schema.entityTypes.find((x) => x.key === drill.type);
  const f = `?f=${encodeURIComponent(JSON.stringify(drill.filter))}`;
  if (!type?.projectScoped) return `/data/${drill.type}${f}`;
  return projectId !== null ? `/projects/${projectId}/${drill.type}${f}` : null;
}

/**
 * Whether two drill-downs are of the same value: the same field of the same record.
 * @param {{ source: Ref, field: string } | null} a
 * @param {{ source: Ref, field: string } | null} b
 */
export function sameDrill(a, b) {
  return Boolean(a && b && a.field === b.field && a.source.type === b.source.type && a.source.id === b.source.id);
}

/**
 * The row and cell a page marks while its records list is open: the list's source record when it is a record of the
 * page's type (a list switched to a listed record's own query field has its source elsewhere: nothing to mark).
 * Keyed by id, so the mark follows the record through scrolling, sorting, grouping and deltas.
 * @param {{ record: { type: string, id: number }, field: { key: string } } | null | undefined} target
 * @param {string | null | undefined} typeKey the page's type
 * @returns {{ id: number, field: string } | null}
 */
export function drillSource(target, typeKey) {
  if (!target || !typeKey || target.record.type !== typeKey) return null;
  return { id: target.record.id, field: target.field.key };
}
