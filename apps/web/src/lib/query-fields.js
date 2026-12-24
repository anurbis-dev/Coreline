// Query fields (ADR-0070): what the admin form offers, mirroring the server's checks (data/query-fields.ts), so a
// definition the form builds is one the server takes.

/**
 * @typedef {"count" | "sum" | "avg" | "min" | "max" | "latest"} QueryOp
 * @typedef {{ type: string, via: string, op: QueryOp, field?: string, filter?: unknown, sort?: { field: string, dir?: "asc" | "desc" }[] }} QuerySpec
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 */

/** @type {QueryOp[]} */
export const QUERY_OPS = ["count", "sum", "avg", "min", "max", "latest"];

const NUMBERS = new Set(["number", "percent", "duration", "currency", "timecode"]);
const ORDERED = new Set([...NUMBERS, "date", "datetime", "text", "url", "email"]);
const SCALAR = new Set(["text", "url", "email", "color", ...NUMBERS, "checkbox", "date", "datetime", "enum", "status"]);
const SORTABLE = new Set([...ORDERED, "checkbox", "enum", "status"]);

/**
 * The links a query field of `parent` can count through: a link field of any type that points at `parent` and is a
 * fast filter (indexed), with value type and field key joined by a dot.
 * @param {Schema} schema
 * @param {string} parent
 * @returns {{ value: string, type: string, via: string, typeLabel: string, fieldLabel: string }[]}
 */
export function linkOptions(schema, parent) {
  return schema.entityTypes.flatMap((t) =>
    t.fields
      // Built-in links count too: a project's shots go through the built-in "project" link, which is indexed.
      .filter((f) => (f.type === "entity" || f.type === "multi_entity") && f.filterable && !f.computed && (f.targets ?? []).includes(parent))
      .map((f) => ({ value: `${t.key}.${f.key}`, type: t.key, via: f.key, typeLabel: t.labelPlural, fieldLabel: f.label })),
  );
}

/**
 * Fields of the child type an operation can read; none for count. "latest" may also take none: the latest record
 * itself, as a link (ADR-0097); the form offers that as its own choice.
 * @param {Schema} schema
 * @param {string} child
 * @param {QueryOp} op
 * @returns {Field[]}
 */
export function fieldOptions(schema, child, op) {
  if (op === "count") return [];
  const allowed = op === "sum" || op === "avg" ? NUMBERS : op === "latest" ? SCALAR : ORDERED;
  return (schema.entityTypes.find((t) => t.key === child)?.fields ?? []).filter((f) => !f.computed && allowed.has(f.type));
}

/**
 * Fields of the child type that can order "latest".
 * @param {Schema} schema
 * @param {string} child
 * @returns {Field[]}
 */
export function sortOptions(schema, child) {
  return (schema.entityTypes.find((t) => t.key === child)?.fields ?? []).filter((f) => !f.computed && SORTABLE.has(f.type));
}

/**
 * The field type a definition gives, as the server derives it; null while the definition is incomplete.
 * @param {Schema} schema
 * @param {Partial<QuerySpec>} spec
 * @returns {string | null}
 */
export function derivedType(schema, spec) {
  if (spec.op === "count") return "number";
  if (spec.op === "latest" && !spec.field) return spec.type ? "entity" : null;
  const f = schema.entityTypes.find((t) => t.key === spec.type)?.fields.find((x) => x.key === spec.field);
  if (!f || !spec.op) return null;
  return spec.op === "avg" && f.type === "timecode" ? "number" : f.type;
}

/**
 * A definition from the form's values, without the parts that do not apply: no field for count, a sort only for
 * latest, no empty filter. Null while incomplete. `sortRest`: sort keys after the first that the form does not show
 * (a definition made elsewhere may have up to three); they are kept while the first key is.
 * @param {{ link?: string, op?: string, field?: string, filter?: unknown, sortField?: string, sortDir?: string,
 *   sortRest?: { field: string, dir?: "asc" | "desc" }[] }} v
 * @returns {QuerySpec | null}
 */
export function specFrom(v) {
  const [type, via] = (v.link ?? "").split(".");
  const op = /** @type {QueryOp} */ (v.op);
  if (!type || !via || !QUERY_OPS.includes(op)) return null;
  if (op !== "count" && op !== "latest" && !v.field) return null;
  /** @type {QuerySpec} */
  const spec = { type, via, op };
  if (op !== "count" && v.field) spec.field = v.field;
  if (v.filter !== null && v.filter !== undefined) spec.filter = v.filter;
  if (op === "latest" && v.sortField) spec.sort = [{ field: v.sortField, dir: v.sortDir === "asc" ? "asc" : "desc" }, ...(v.sortRest ?? [])];
  return spec;
}

/**
 * The parts of a definition in words, for the field list: the operation, the field, the type and link counted.
 * @param {Schema} schema
 * @param {QuerySpec} spec
 * @returns {{ op: QueryOp, field: string | null, type: string, via: string, filtered: boolean }}
 */
export function describeSpec(schema, spec) {
  const child = schema.entityTypes.find((t) => t.key === spec.type);
  const label = (/** @type {string | undefined} */ key) => child?.fields.find((f) => f.key === key)?.label ?? key ?? "";
  return { op: spec.op, field: spec.field ? label(spec.field) : null, type: child?.labelPlural ?? spec.type, via: label(spec.via), filtered: spec.filter !== undefined };
}

/**
 * The schema without query fields, for the definition's filter: query fields do not nest (the server refuses a
 * filter naming one), so the builder does not offer them, on the child type or through its links.
 * @param {Schema} schema
 * @returns {Schema}
 */
export function withoutComputed(schema) {
  return { ...schema, entityTypes: schema.entityTypes.map((t) => ({ ...t, fields: t.fields.filter((f) => !f.computed) })) };
}

/**
 * Whether two definitions mean the same: a sort key without a direction is ascending, as the server reads it.
 * @param {QuerySpec | undefined} a
 * @param {QuerySpec | undefined} b
 */
export function sameSpec(a, b) {
  /** Canonical JSON: object keys sorted at every level. @param {unknown} v @returns {string} */
  const canon = (v) =>
    Array.isArray(v)
      ? `[${v.map(canon).join(",")}]`
      : v && typeof v === "object"
        ? `{${Object.keys(v)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${canon(/** @type {Record<string, unknown>} */ (v)[k])}`)
            .join(",")}}`
        : JSON.stringify(v);
  const norm = (/** @type {QuerySpec | undefined} */ s) => (s ? canon({ ...s, ...(s.sort ? { sort: s.sort.map((k) => ({ field: k.field, dir: k.dir ?? "asc" })) } : {}) }) : "");
  return norm(a) === norm(b);
}
