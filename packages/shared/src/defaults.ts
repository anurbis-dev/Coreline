// Default values for fields (ADR-0030): `settings.default` holds a literal value or a dynamic one
// ({ "today": true }, { "now": true }, { "me": true }). The server fills them into new records on create.

import { FILE_TYPES, type EntityRef, type FieldDef } from "./schema.ts";
import { formatLocalDate, localDateOf } from "./filter/dates.ts";
import { isEmptyFieldValue, normalizeFieldValue, type ValueResult } from "./values.ts";

export type DynamicDefault = "today" | "now" | "me";
const DYNAMIC: readonly DynamicDefault[] = ["today", "now", "me"];

/** The field type each dynamic default fits. */
const DYNAMIC_FITS: Readonly<Record<DynamicDefault, readonly string[]>> = { today: ["date"], now: ["datetime"], me: ["entity", "multi_entity"] };

/** "today" for { "today": true }, and so on; null for a literal value. */
export function dynamicDefault(value: unknown): DynamicDefault | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1) return null;
  const key = keys[0] as DynamicDefault;
  return DYNAMIC.includes(key) && (value as Record<string, unknown>)[key] === true ? key : null;
}

/**
 * Checks a default as an administrator sets it and returns the form to store: normalized, or null for "no default".
 * `def.values` should hold only the choices people may pick (not hidden ones), so a hidden choice is refused.
 */
export function checkFieldDefault(def: FieldDef, value: unknown): ValueResult {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (FILE_TYPES.has(def.type)) return { ok: false, message: `${def.type} fields take no default` };
  const dynamic = dynamicDefault(value);
  if (dynamic) {
    return DYNAMIC_FITS[dynamic].includes(def.type)
      ? { ok: true, value: { [dynamic]: true } }
      : { ok: false, message: `{ "${dynamic}": true } is a default for ${DYNAMIC_FITS[dynamic].join(" and ")} fields, not ${def.type}` };
  }
  const r = normalizeFieldValue(def, value);
  if (!r.ok) return r;
  return { ok: true, value: isEmptyFieldValue(r.value) ? null : r.value };
}

export interface DefaultContext {
  /** The moment of the write (milliseconds). */
  now: number;
  /** IANA time zone "today" is counted in. */
  timeZone: string;
  /** The creating user's linked production record (ADR-0009), if any. */
  me: EntityRef | null;
}

/**
 * The value a stored default gives a new record, or undefined when it gives none: no default, no linked record for
 * "me", or a literal that no longer fits the field (it is normalized again, so a retired target gives nothing).
 */
export function resolveFieldDefault(def: FieldDef, stored: unknown, context: DefaultContext): unknown {
  if (stored === undefined || stored === null || FILE_TYPES.has(def.type)) return undefined;
  let value = stored;
  switch (dynamicDefault(stored)) {
    case "today":
      value = formatLocalDate(localDateOf(context.now, context.timeZone));
      break;
    case "now":
      value = new Date(context.now).toISOString();
      break;
    case "me":
      if (!context.me) return undefined;
      value = def.type === "multi_entity" ? [context.me] : context.me;
      break;
    case null:
      break;
  }
  const r = normalizeFieldValue(def, value);
  return r.ok && !isEmptyFieldValue(r.value) ? r.value : undefined;
}
