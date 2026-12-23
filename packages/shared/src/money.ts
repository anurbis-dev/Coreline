// Money arithmetic (ADR-0088). Amounts are decimals rounded to a currency's minor unit; anything that adds or
// multiplies them works in integers (BigInt), so no float ever touches money. The server's cost follower and any
// client preview use the same functions.

/** Digits after the point of a currency's minor unit (USD 2, JPY 0, BHD 3); 2 for a code the runtime does not know. */
export function minorUnits(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** Rates carry four decimals (`numeric(18,4)`). */
export const RATE_SCALE = 4;
const RATE_FACTOR = 10n ** BigInt(RATE_SCALE);

const DECIMAL_RE = /^(-?)(\d{1,14})(?:\.(\d{1,4}))?$/;

/** A rate amount (a decimal string as PostgreSQL gives numeric, or a number) in ten-thousandths; null when invalid. */
export function rateUnits(value: string | number): bigint | null {
  const text = typeof value === "number" ? (Number.isFinite(value) ? trimNumber(value) : "") : value.trim();
  const m = DECIMAL_RE.exec(text);
  if (!m) return null;
  const units = BigInt(m[2] ?? "0") * RATE_FACTOR + BigInt((m[3] ?? "").padEnd(RATE_SCALE, "0"));
  return m[1] ? -units : units;
}

/** A number as plain decimal text, at most four decimals (no exponent). */
function trimNumber(v: number): string {
  const fixed = v.toFixed(RATE_SCALE);
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

/** Rounds `num / den` half away from zero (den > 0). */
function divRound(num: bigint, den: bigint): bigint {
  const neg = num < 0n;
  const a = neg ? -num : num;
  const q = (a * 2n + den) / (2n * den);
  return neg ? -q : q;
}

export type RateUnit = "hour" | "day";

export interface CostInput {
  /** Logged time in seconds. */
  seconds: number;
  /** The rate in ten-thousandths (`rateUnits`). */
  rate: bigint;
  unit: RateUnit;
  /** Hours in a working day, for day rates. */
  hoursPerDay: number;
  /** Digits after the point of the cost field. */
  decimals: number;
}

/**
 * The cost of logged time in minor units of the cost field: seconds × rate ÷ (3600 × hours per day for a day rate),
 * rounded half away from zero. Seconds are rounded to whole seconds; hours per day may have two decimals.
 */
export function costMinor(input: CostInput): bigint {
  const seconds = BigInt(Math.round(input.seconds));
  const minor = 10n ** BigInt(input.decimals);
  // Hours per day in hundredths, so 7.5 stays exact.
  const perDay = input.unit === "day" ? BigInt(Math.round(input.hoursPerDay * 100)) : 100n;
  return divRound(seconds * input.rate * minor * 100n, 3600n * RATE_FACTOR * perDay);
}

/** Minor units back to an amount (a JSON number) with `decimals` digits. */
export function fromMinor(minor: bigint, decimals: number): number {
  return Number(minorText(minor, decimals));
}

/** Minor units as exact decimal text ("1234.50"). */
export function minorText(minor: bigint, decimals: number): string {
  const neg = minor < 0n;
  const digits = (neg ? -minor : minor).toString().padStart(decimals + 1, "0");
  const text = decimals ? `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}` : digits;
  return neg ? `-${text}` : text;
}

/** An amount (a JSON number or numeric text) in minor units, rounded half away from zero; null when not a number. */
export function toMinor(amount: number | string, decimals: number): bigint | null {
  const text = typeof amount === "number" ? (Number.isFinite(amount) ? amount.toFixed(Math.min(20, decimals + 6)) : "") : amount.trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return null;
  const frac = m[3] ?? "";
  const scale = BigInt(frac.length);
  const raw = BigInt((m[2] ?? "0") + frac);
  const units = divRound(raw * 10n ** BigInt(decimals), 10n ** scale);
  return m[1] ? -units : units;
}

/** Adds amounts exactly; null and undefined count as nothing. */
export function sumAmounts(amounts: Iterable<number | string | null | undefined>, decimals: number): number {
  let total = 0n;
  for (const a of amounts) {
    if (a === null || a === undefined) continue;
    const m = toMinor(a, decimals);
    if (m !== null) total += m;
  }
  return fromMinor(total, decimals);
}
