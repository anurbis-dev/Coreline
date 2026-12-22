// A dashboard's grid widget (ADR-0074), the pure part: a saved view's rows as the `view` read answers them, where the
// widget's links lead, and how a live change is applied by key.

/**
 * @typedef {{ key: string, path?: string }} ViewColumn
 * @typedef {{ type: string, id: number, version: number, projectId?: number | null, fields: Record<string, any>, columns?: Record<string, any> }} ViewRow
 * @typedef {{ view: { id: number, name: string, entityType: string, project: number | null }, columns: ViewColumn[], records: ViewRow[],
 *   nextCursor: string | null, filter?: unknown }} ViewAnswer
 */

/** Rows a grid widget shows by default, and at most (the server's limit). */
export const VIEW_ROWS = 25;
export const MAX_VIEW_ROWS = 50;

/**
 * A cell's value: an own field from the record, a linked path from the row's computed columns.
 * @param {ViewRow} row
 * @param {ViewColumn} column
 */
export function cellValue(row, column) {
  if (column.path !== undefined) return row.columns?.[column.key] ?? null;
  return row.fields?.[column.key] ?? null;
}

/**
 * Where "Open view" leads: the view's type grid with the view opened (`?v=`, ADR-0021), in the page's project, else
 * the view's own project, else the type's studio-wide grid.
 * @param {ViewAnswer["view"]} view
 * @param {number | null} projectId
 * @param {{ projectScoped: boolean } | null | undefined} type the view's type in the schema
 */
export function viewHref(view, projectId, type) {
  const project = projectId ?? view.project;
  const base = type?.projectScoped && project !== null ? `/projects/${project}/${encodeURIComponent(view.entityType)}` : `/data/${encodeURIComponent(view.entityType)}`;
  return `${base}?v=${view.id}`;
}

/**
 * The realtime subscription that keeps the shown rows current by key: the view's filter (as the server resolved it
 * for this reader) narrowed to the rows shown. A row edited so it leaves the view arrives as a removal; rows entering
 * the view are found by reading the page again on `aggregates_stale`.
 * Relative dates in the filter count in `timeZone`, the zone the rows were read in.
 * @param {ViewAnswer} answer
 * @param {string} [timeZone]
 * @returns {{ type: string, filter: unknown, timeZone?: string } | null} null with no rows shown
 */
export function rowsSpec(answer, timeZone) {
  const ids = answer.records.map((r) => r.id);
  if (!ids.length) return null;
  const own = { field: "id", op: "in", value: ids };
  return { type: answer.view.entityType, filter: answer.filter ? { and: [answer.filter, own] } : own, ...(timeZone ? { timeZone } : {}) };
}

/**
 * A live change applied to the answer by key: an upsert replaces a shown row's fields (keeping its computed columns,
 * which deltas do not carry), a removal drops the row. Changes to rows not shown are ignored here.
 * @param {ViewAnswer} answer
 * @param {Array<{ op: "upsert", id: number, record: ViewRow } | { op: "remove", id: number }>} changes
 * @returns {{ answer: ViewAnswer, changed: boolean, removed: boolean }} a new answer when anything changed
 */
export function applyRowChanges(answer, changes) {
  let records = answer.records;
  let changed = false;
  let removed = false;
  for (const c of changes) {
    const at = records.findIndex((r) => r.id === c.id);
    if (at < 0) continue;
    if (c.op === "remove") {
      records = records.filter((r) => r.id !== c.id);
      changed = removed = true;
      continue;
    }
    const old = /** @type {ViewRow} */ (records[at]);
    if (c.record.version < old.version) continue;
    const next = { ...c.record, ...(old.columns ? { columns: old.columns } : {}) };
    records = records.map((r, i) => (i === at ? next : r));
    changed = true;
  }
  return { answer: changed ? { ...answer, records } : answer, changed, removed };
}
