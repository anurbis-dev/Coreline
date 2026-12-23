// What a dry run would refuse (ADR-0085): the bulk update's and the import's answers turned into one list of refused
// records for the review dialog, and the records that would go through.

/** Reason codes the server sends; anything else reads as "invalid". */
export const REFUSAL_CODES = new Set(["invalid", "required", "unique", "deleted", "not_in_project", "cycle", "forbidden", "not_found", "conflict"]);

/**
 * One refused record as the review shows it.
 * @typedef {{ id: number, field: string | null, code: string, message: string }} Refusal
 * @typedef {{ refused: Refusal[], refusedIds: Set<number>, total: number, allowed: number[] }} RefusalSummary
 */

/** @param {unknown} code */
export const refusalCode = (code) => (typeof code === "string" && REFUSAL_CODES.has(code) ? code : "invalid");

/**
 * A bulk update's dry run, for the selected ids in their order.
 * @param {number[]} ids
 * @param {{ refused?: Array<{ id: number, field?: string, code?: string, message?: string }>, refusedIds?: number[], refusedTotal?: number }} answer
 * @returns {RefusalSummary}
 */
export function bulkRefusals(ids, answer) {
  const refused = (answer.refused ?? []).map((r) => ({ id: r.id, field: r.field ?? null, code: refusalCode(r.code), message: r.message ?? "" }));
  const refusedIds = new Set(answer.refusedIds ?? refused.map((r) => r.id));
  return { refused, refusedIds, total: refusedIds.size, allowed: ids.filter((id) => !refusedIds.has(id)) };
}

/**
 * An import's dry run by record id (ADR-0083: a paste): row N is `ids[N - 1]`; column 1 is the id, column C the
 * field `keys[C - 2]`. One entry per refused record: its first refused cell (a record refused as a whole has no field).
 * @param {number[]} ids
 * @param {string[]} keys
 * @param {{ errors?: Array<{ row: number, column?: number, code?: string, message?: string }>, refusedRows?: number[] }} answer
 * @returns {RefusalSummary}
 */
export function importRefusals(ids, keys, answer) {
  /** @type {Map<number, Refusal>} */
  const byId = new Map();
  for (const e of answer.errors ?? []) {
    const id = ids[e.row - 1];
    if (id === undefined || byId.has(id)) continue;
    const field = e.column !== undefined && e.column > 1 ? (keys[e.column - 2] ?? null) : null;
    byId.set(id, { id, field, code: refusalCode(e.code), message: e.message ?? "" });
  }
  const rows = answer.refusedRows ?? (answer.errors ?? []).map((e) => e.row);
  const refusedIds = new Set(rows.map((r) => ids[r - 1]).filter((id) => id !== undefined));
  return { refused: [...byId.values()], refusedIds: /** @type {Set<number>} */ (refusedIds), total: refusedIds.size, allowed: ids.filter((id) => !refusedIds.has(id)) };
}

/**
 * The refused cells of an import's answer as "id:field" keys, to outline them; a record refused as a whole marks
 * all of its written cells.
 * @param {number[]} ids
 * @param {string[]} keys
 * @param {Array<{ row: number, column?: number }>} errors
 */
export function refusedCells(ids, keys, errors) {
  /** @type {string[]} */
  const out = [];
  for (const e of errors) {
    const id = ids[e.row - 1];
    if (id === undefined) continue;
    const key = e.column !== undefined && e.column > 1 ? keys[e.column - 2] : undefined;
    if (key) out.push(`${id}:${key}`);
    else for (const k of keys) out.push(`${id}:${k}`);
  }
  return out;
}

/**
 * Whether a failed bulk write was refused for a record (so a dry run can list the others), not for the whole request.
 * @param {unknown} e
 */
export function refusedForRecord(e) {
  const err = /** @type {{ status?: number, message?: string }} */ (e);
  return (err?.status === 400 || err?.status === 403 || err?.status === 409) && /^operation \d+/.test(err.message ?? "");
}
