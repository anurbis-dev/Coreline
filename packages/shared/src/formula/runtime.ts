// Value semantics shared by the JavaScript evaluator and the server's SQL compiler (ADR-0093). Every rule here has a
// twin in apps/server/src/filter/formula-sql.ts; the shared cases hold the two together.

import type { FieldDef } from "../schema.ts";

/**
 * The number domain. A number whose magnitude is at least 10^15, or that is not finite, is null. Then bits below
 * 2^-500 are dropped (truncated toward zero), so a magnitude below about 3e-151 becomes 0, and numbers from about
 * 1.4e-135 up are kept exactly. Inside the domain no float8 operation of two operands can overflow or underflow, so
 * PostgreSQL never raises where JavaScript does not. In SQL the rule references its operand once (LEAST/GREATEST,
 * NULLIF, trunc), so nested operations do not repeat their operands.
 */
export const NUMBER_MAX = 1e15;
export const SCALE_UP = 2 ** 500;
export const SCALE_DOWN = 2 ** -500;

export function normalizeNumber(x: unknown): number | null {
  if (typeof x !== "number" || !(Math.abs(x) < NUMBER_MAX)) return null;
  // + 0 turns -0 into 0, as in SQL.
  return Math.trunc(x * SCALE_UP) * SCALE_DOWN + 0;
}

/** Powers of ten for digits 0–10, written out so both sides use the same exact constants. */
export const POW10: readonly number[] = [1, 10, 100, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10];
export const MAX_DIGITS = 10;

/** A digits argument: truncated toward zero and clamped to 0–10. */
export function digitsOf(d: number): number {
  return Math.min(Math.max(Math.trunc(d), 0), MAX_DIGITS);
}

/** Rounds half away from zero to `digits` decimals: sign(x) * floor(abs(x) * 10^d + 0.5) / 10^d. */
export function roundHalfAway(x: number, digits: number): number | null {
  const p = POW10[digitsOf(digits)]!;
  return normalizeNumber((Math.sign(x) * Math.floor(Math.abs(x) * p + 0.5)) / p);
}

/** text(x, digits): exactly `digits` decimals, half away from zero; null past 15 digits in all. */
export function numberText(x: number, digits: number): string | null {
  const d = digitsOf(digits);
  const k = Math.floor(Math.abs(x) * POW10[d]! + 0.5);
  if (!(k < NUMBER_MAX)) return null;
  const s = String(k).padStart(d + 1, "0");
  const body = d === 0 ? s : `${s.slice(0, s.length - d)}.${s.slice(s.length - d)}`;
  return x < 0 && k > 0 ? `-${body}` : body;
}

/**
 * contains() ignores case by one fixed table on both sides, never by the database collation or the locale: ASCII,
 * Latin-1, Greek (final sigma counts as sigma) and Cyrillic capitals map to their small letters, one code point to
 * one. SQL applies it with translate(); everything outside the table compares exactly.
 */
function caseTable(): [string, string] {
  let upper = "";
  let lower = "";
  const range = (from: number, to: number, shift: number, skip: readonly number[] = []) => {
    for (let c = from; c <= to; c++) {
      if (skip.includes(c)) continue;
      upper += String.fromCodePoint(c);
      lower += String.fromCodePoint(c + shift);
    }
  };
  range(0x41, 0x5a, 0x20); // A–Z
  range(0xc0, 0xde, 0x20, [0xd7]); // À–Þ without ×
  range(0x391, 0x3a9, 0x20, [0x3a2]); // Α–Ω (U+03A2 is unassigned)
  range(0x386, 0x386, 0x26); // Ά
  range(0x388, 0x38a, 0x25); // Έ Ή Ί
  range(0x38c, 0x38c, 0x40); // Ό
  range(0x38e, 0x38f, 0x3f); // Ύ Ώ
  range(0x3c2, 0x3c2, 0x1); // ς → σ
  range(0x400, 0x40f, 0x50); // Ѐ–Џ
  range(0x410, 0x42f, 0x20); // А–Я
  range(0x490, 0x490, 0x1); // Ґ
  return [upper, lower];
}
export const [CASE_UPPER, CASE_LOWER] = caseTable();
const CASE_MAP: ReadonlyMap<string, string> = new Map([...CASE_UPPER].map((c, i) => [c, [...CASE_LOWER][i]!]));

export function foldCase(t: string): string {
  let out = "";
  for (const c of t) out += CASE_MAP.get(c) ?? c;
  return out;
}

// Dates: "YYYY-MM-DD" text in years 1–9999, counted as days since 0001-01-01 (day 0) without the Date object, which
// maps years 0–99 to 1900–1999.

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Day number of 9999-12-31. */
export const LAST_DAY = 3652058;

function daysFromCivil(y: number, m: number, d: number): number {
  // Howard Hinnant's algorithm, shifted so 0001-01-01 is day 0.
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 306;
}

function civilFromDays(n: number): [number, number, number] {
  const z = n + 306;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [era * 400 + yoe + (m <= 2 ? 1 : 0), m, d];
}

/** The day number of a valid date text, or null. */
export function dayNumber(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = DATE_RE.exec(v);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return null;
  const n = daysFromCivil(y, mo, d);
  const back = civilFromDays(n);
  return back[1] === mo && back[2] === d ? n : null;
}

/** The date text of a day number in years 1–9999, or null outside them. */
export function dateOfDay(n: number): string | null {
  if (!Number.isInteger(n) || n < 0 || n > LAST_DAY) return null;
  const [y, m, d] = civilFromDays(n);
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function isFormulaDate(v: unknown): v is string {
  return dayNumber(v) !== null;
}

/** add_days(d, n): n truncated toward zero; a result outside years 1–9999 is null. */
export function addDays(day: number, n: number): string | null {
  const k = Math.min(Math.max(Math.trunc(n), -(LAST_DAY + 1)), LAST_DAY + 1);
  return dateOfDay(day + k);
}

// Date-times: ISO 8601 UTC text with at most microseconds, compared as whole microseconds (BigInt: years up to 9999
// need more than 2^53 microseconds), as PostgreSQL's timestamptz does.

const DATETIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?Z$/;

/** Microseconds since 0001-01-01T00:00:00Z, or null for anything that is not a valid UTC date-time. */
export function datetimeMicros(v: unknown): bigint | null {
  if (typeof v !== "string") return null;
  const m = DATETIME_RE.exec(v);
  if (!m) return null;
  const day = dayNumber(m[1]);
  const [h, mi, s] = [Number(m[2]), Number(m[3]), Number(m[4] ?? 0)];
  if (day === null || h > 23 || mi > 59 || s > 59) return null;
  const micro = Number((m[5] ?? "").padEnd(6, "0"));
  return (BigInt(day) * 86400n + BigInt(h * 3600 + mi * 60 + s)) * 1_000_000n + BigInt(micro);
}

/** The canonical text of a date-time: seconds always, a fraction only when not zero, without trailing zeros. */
export function canonicalDatetime(v: unknown): string | null {
  const us = datetimeMicros(v);
  if (us === null) return null;
  const secs = us / 1_000_000n;
  const frac = Number(us % 1_000_000n);
  const day = Number(secs / 86400n);
  const rest = Number(secs % 86400n);
  const hh = String(Math.floor(rest / 3600)).padStart(2, "0");
  const mm = String(Math.floor((rest % 3600) / 60)).padStart(2, "0");
  const ss = String(rest % 60).padStart(2, "0");
  const fraction = frac ? `.${String(frac).padStart(6, "0").replace(/0+$/, "")}` : "";
  return `${dateOfDay(day)}T${hh}:${mm}:${ss}${fraction}Z`;
}

/** seconds_between(a, b): whole seconds from a to b, truncated toward zero. */
export function secondsBetween(a: bigint, b: bigint): number | null {
  return normalizeNumber(Number((b - a) / 1_000_000n));
}

/**
 * The value served for a formula field (ADR-0093), on every path: the JavaScript evaluator's result, and the SQL
 * read path's row value (whose compiled expression applies the same rounding, so filters and sorts see it too).
 * Numbers are rounded to the field's `decimals` when it has them; empty text is null; date-times are canonical.
 */
export function formulaValue(def: Pick<FieldDef, "type" | "decimals">, raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    const n = normalizeNumber(raw);
    return n !== null && def.decimals !== undefined ? roundHalfAway(n, def.decimals) : n;
  }
  if (typeof raw === "string") {
    if (def.type === "datetime") return canonicalDatetime(raw);
    if (def.type === "date") return isFormulaDate(raw) ? raw : null;
    return raw === "" ? null : raw;
  }
  return typeof raw === "boolean" ? raw : null;
}
