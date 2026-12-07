// The shape of a status rollup rule (ADR-0058), apart from the code that runs it, so the schema layer can check a
// field setting without importing the query and write layers.

export interface RollupRule {
  /** The linked type, its link to the record, and the field the rule reads. */
  type: string;
  via: string;
  field: string;
  /** The first rule that holds gives the suggestion. */
  rules: Array<{ all?: string[]; any?: string[]; then: string }>;
  /** When no rule holds (and there are linked records). */
  else?: string | null;
  /** Write the suggestion when a linked record changes. */
  auto?: boolean;
}

const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const CHOICE = /^[a-z0-9][a-z0-9_]{0,39}$/i;

/** Shape only; `rollupProblem` checks it against a schema. */
export function isRollupShape(v: unknown): v is RollupRule {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => !["type", "via", "field", "rules", "else", "auto"].includes(k))) return false;
  if (![o.type, o.via, o.field].every((x) => typeof x === "string" && KEY.test(x))) return false;
  if (o.auto !== undefined && typeof o.auto !== "boolean") return false;
  if (o.else !== undefined && o.else !== null && !(typeof o.else === "string" && CHOICE.test(o.else))) return false;
  const list = (x: unknown) => Array.isArray(x) && x.length > 0 && x.length <= 50 && x.every((y) => typeof y === "string" && CHOICE.test(y));
  return (
    Array.isArray(o.rules) &&
    o.rules.length <= 20 &&
    o.rules.every((r) => {
      if (r === null || typeof r !== "object" || Array.isArray(r)) return false;
      const rr = r as Record<string, unknown>;
      const keys = Object.keys(rr);
      return keys.length === 2 && keys.includes("then") && typeof rr.then === "string" && CHOICE.test(rr.then) && (list(rr.all) || list(rr.any));
    })
  );
}

