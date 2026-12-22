// The multi-field edit of a selection (stage p27): which operations a field offers, the one `/api/bulk/update` body
// they make (`set` and `compute`, ADR-0017), and the hint of the values the records hold now.

/** @typedef {import("./schema.js").Field} Field */
/** @typedef {"set" | "clear" | "shift" | "add" | "remove"} Operation */
/** @typedef {{ field: Field, op: Operation, value: unknown }} EditRow */

/** The most records one bulk edit changes (the server's `MAX_BULK`). */
export const MAX_BULK = 5000;
/** Fields a number shift works on (the server's `add`). */
export const SHIFT_NUMBERS = new Set(["number", "percent", "currency", "duration", "timecode"]);
/** Fields that hold lists: items are added or removed. */
export const LIST_FIELDS = new Set(["multi_entity", "tags", "multi_enum"]);

/**
 * The operations a field offers, the first being the default.
 * @param {Field} field
 * @returns {Operation[]}
 */
export function operationsFor(field) {
  /** @type {Operation[]} */
  const ops = ["set"];
  if (LIST_FIELDS.has(field.type)) ops.push("add", "remove");
  if (SHIFT_NUMBERS.has(field.type) || field.type === "date") ops.push("shift");
  // A checkbox is set on or off; a required field cannot be emptied (the server would refuse every record).
  if (field.type !== "checkbox" && !field.required) ops.push("clear");
  return ops;
}

/**
 * The body's `set` and `compute` for the dialog's rows. Throws an Error with a `code` the dialog translates.
 * @param {EditRow[]} rows
 * @returns {{ set: Record<string, unknown>, compute: Record<string, object> }}
 */
export function bulkChanges(rows) {
  /** @type {Record<string, unknown>} */
  const set = {};
  /** @type {Record<string, object>} */
  const compute = {};
  if (!rows.length) throw editError("nothing");
  for (const { field, op, value } of rows) {
    const key = field.key;
    if (key in set || key in compute) throw editError("twice", field);
    switch (op) {
      case "set":
        // An untouched "Set to" must not empty the field on every record: emptying is "Clear", said on purpose.
        if (field.type !== "checkbox" && (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length))) throw editError("emptySet", field);
        set[key] = value;
        break;
      case "clear":
        set[key] = LIST_FIELDS.has(field.type) ? [] : null;
        break;
      case "shift": {
        if (typeof value !== "number" || !Number.isFinite(value) || value === 0) throw editError("shiftNumber", field);
        if ((field.type === "date" || field.type === "timecode") && !Number.isInteger(value)) throw editError("shiftWhole", field);
        compute[key] = { add: value };
        break;
      }
      case "add":
      case "remove": {
        const items = Array.isArray(value) ? value : [];
        if (!items.length) throw editError("noItems", field);
        compute[key] = op === "add" ? { append: items } : { remove: items };
        break;
      }
    }
  }
  return { set, compute };
}

/**
 * @param {string} code
 * @param {Field} [field]
 */
function editError(code, field) {
  return Object.assign(new Error(code), { code, field: field?.label ?? "" });
}

/**
 * What the loaded records hold now in a field, for a hint beside it: none, one value, a few values, or mixed.
 * @param {unknown[]} values the field's values of the loaded records
 * @param {(value: unknown) => string} text a value as text
 * @param {number} [few] how many distinct values are listed before "mixed"
 * @returns {{ kind: "empty" } | { kind: "one", text: string } | { kind: "few", count: number, texts: string[] } | { kind: "mixed", count: number }}
 */
export function valuesHint(values, text, few = 3) {
  const texts = new Set();
  for (const v of values) {
    const empty = v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);
    texts.add(empty ? "" : text(v));
  }
  if (texts.size === 1) {
    const only = /** @type {string} */ ([...texts][0]);
    return only === "" ? { kind: "empty" } : { kind: "one", text: only };
  }
  if (texts.size === 0) return { kind: "empty" };
  if (texts.size <= few) return { kind: "few", count: texts.size, texts: [...texts].map((s) => s || "—") };
  return { kind: "mixed", count: texts.size };
}

/**
 * Where a refused batch stopped: the write path names the operation (the position in the selected ids), sometimes the
 * field, and the reason, as 'operation 3, field "code": this value is already used'. Null for other messages.
 * @param {string} message
 * @returns {{ index: number, field: string | null, reason: string } | null}
 */
export function refusedAt(message) {
  const at = /^operation (\d+)(?:, field "([^"]+)")?: (.*)$/s.exec(message);
  return at ? { index: Number(at[1]), field: at[2] ?? null, reason: /** @type {string} */ (at[3]) } : null;
}
