// Field value validation and normalization, shared by the server write path and client forms.
// Empty values normalize to null: "", [], and missing are all stored as "no value".

import { isEntityRef, type EntityRef, type FieldDef } from "./schema.ts";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;

export type ValueResult = { ok: true; value: unknown } | { ok: false; message: string };

export const LIMITS = { text: 1_000, longtext: 100_000, url: 2_000, email: 320, listItems: 1_000, tag: 100, dateRanges: 100, linkTerms: 1_000 } as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

const ok = (value: unknown): ValueResult => ({ ok: true, value });
const fail = (message: string): ValueResult => ({ ok: false, message });

export function normalizeFieldValue(def: FieldDef, value: unknown): ValueResult {
  if (value === undefined || value === null) return ok(def.type === "checkbox" ? false : null);
  switch (def.type) {
    case "text":
    case "longtext":
    case "url": {
      if (typeof value !== "string") return fail("expected text");
      if (value.includes("\u0000")) return fail("text contains a null character");
      if (value.length > LIMITS[def.type]) return fail(`text is longer than ${LIMITS[def.type]} characters`);
      return ok(value === "" ? null : value);
    }
    case "email": {
      if (typeof value !== "string") return fail("expected an email address");
      const v = value.trim();
      if (v === "") return ok(null);
      return v.length <= LIMITS.email && EMAIL_RE.test(v) ? ok(v) : fail("expected an email address");
    }
    case "color": {
      if (typeof value !== "string") return fail("expected a color like #1a2b3c");
      if (value === "") return ok(null);
      const v = value.toLowerCase();
      return COLOR_RE.test(v) ? ok(v) : fail("expected a color like #1a2b3c");
    }
    case "number":
    case "currency": {
      if (typeof value !== "number" || !Number.isFinite(value)) return fail("expected a number");
      if (def.decimals === undefined) return ok(value);
      // Stored rounded to the field's precision, so 0.1 + 0.2 shows and compares as 0.3.
      const f = 10 ** def.decimals;
      return ok(Math.round(value * f) / f);
    }
    case "percent":
    case "duration":
      return typeof value === "number" && Number.isFinite(value) ? ok(value) : fail("expected a number");
    case "timecode":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? ok(value) : fail("expected a frame count (a whole number of 0 or more)");
    case "multi_enum": {
      if (!Array.isArray(value)) return fail("expected a list of choice keys");
      const out: string[] = [];
      for (const item of value) {
        if (typeof item !== "string" || !def.values?.includes(item)) return fail(`"${String(item)}" is not an allowed value`);
        if (!out.includes(item)) out.push(item);
      }
      // Kept in the field's order of choices, so equal selections compare equal.
      out.sort((a, b) => def.values!.indexOf(a) - def.values!.indexOf(b));
      return ok(out.length === 0 ? null : out);
    }
    case "checkbox":
      return typeof value === "boolean" ? ok(value) : fail("expected true or false");
    case "date":
      return typeof value === "string" && DATE_RE.test(value) && validDate(value) ? ok(value) : fail("expected a date YYYY-MM-DD");
    case "datetime": {
      if (typeof value !== "string" || !DATETIME_RE.test(value)) return fail("expected an ISO 8601 date-time with a time zone");
      const t = Date.parse(value);
      return Number.isNaN(t) ? fail("expected a valid date-time") : ok(new Date(t).toISOString());
    }
    case "enum":
    case "status":
      if (typeof value !== "string") return fail("expected a choice key");
      return def.values?.includes(value) ? ok(value) : fail(`"${value}" is not an allowed value`);
    case "entity":
      return refOf(def, value);
    case "multi_entity": {
      if (!Array.isArray(value)) return fail("expected a list of links");
      if (value.length > LIMITS.listItems) return fail(`more than ${LIMITS.listItems} links`);
      const out: EntityRef[] = [];
      for (const item of value) {
        const r = refOf(def, item);
        if (!r.ok) return r;
        const ref = r.value as EntityRef;
        if (!out.some((o) => o.type === ref.type && o.id === ref.id)) out.push(ref);
      }
      return ok(out.length === 0 ? null : out);
    }
    case "tags": {
      if (!Array.isArray(value)) return fail("expected a list of tags");
      if (value.length > LIMITS.listItems) return fail(`more than ${LIMITS.listItems} tags`);
      const out: string[] = [];
      for (const item of value) {
        if (typeof item !== "string") return fail("expected tags as text");
        const tag = item.trim();
        if (tag === "" || tag.length > LIMITS.tag || tag.includes("\u0000")) return fail(`invalid tag "${item}"`);
        if (!out.includes(tag)) out.push(tag);
      }
      return ok(out.length === 0 ? null : out);
    }
    case "date_ranges":
      return dateRangesOf(value);
    case "link_terms":
      return linkTermsOf(value);
    case "file":
    case "image": {
      // A reference to an uploaded file; the server checks it and stores { id, name, size, mime } (ADR-0013).
      const id = (value as { id?: unknown }).id;
      return typeof value === "object" && Number.isInteger(id) && (id as number) > 0 ? ok({ id }) : fail("expected an uploaded file { id }");
    }
  }
}

/**
 * Day ranges (ADR-0071): `{ from, to }` dates, both days included; stored sorted, with ranges that overlap or touch
 * merged, so equal sets of days compare equal.
 */
function dateRangesOf(value: unknown): ValueResult {
  if (!Array.isArray(value)) return fail("expected a list of { from, to } dates");
  if (value.length > LIMITS.dateRanges) return fail(`more than ${LIMITS.dateRanges} date ranges`);
  const out: { from: string; to: string }[] = [];
  for (const item of value) {
    const r = item as { from?: unknown; to?: unknown } | null;
    if (r === null || typeof r !== "object" || Object.keys(r).some((k) => k !== "from" && k !== "to")) return fail("expected a list of { from, to } dates");
    const { from, to } = r;
    if (typeof from !== "string" || typeof to !== "string" || !DATE_RE.test(from) || !DATE_RE.test(to) || !validDate(from) || !validDate(to)) return fail("expected dates YYYY-MM-DD in { from, to }");
    if (from > to) return fail(`a date range ends before it starts (${from} to ${to})`);
    out.push({ from, to });
  }
  out.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const merged: { from: string; to: string }[] = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    // Touching ranges (the next starts the day after) are one range.
    if (last && r.from <= nextDay(last.to)) {
      if (r.to > last.to) last.to = r.to;
    } else merged.push({ ...r });
  }
  return ok(merged.length === 0 ? null : merged);
}

const LINK_KINDS: readonly unknown[] = ["fs", "ss", "ff", "sf"];

/**
 * Link terms (ADR-0075): `{ id, kind, lag }` per predecessor, sorted by id, one per id; finish-to-start with no lag is
 * what a missing entry means, so those entries are dropped and equal terms compare equal.
 */
function linkTermsOf(value: unknown): ValueResult {
  const shape = "expected a list of { id, kind, lag } with kind fs, ss, ff or sf";
  if (!Array.isArray(value)) return fail(shape);
  if (value.length > LIMITS.linkTerms) return fail(`more than ${LIMITS.linkTerms} link terms`);
  const out: { id: number; kind: string; lag: number }[] = [];
  const seen = new Set<number>();
  for (const item of value) {
    const t = item as { id?: unknown; kind?: unknown; lag?: unknown } | null;
    if (t === null || typeof t !== "object" || Object.keys(t).some((k) => k !== "id" && k !== "kind" && k !== "lag")) return fail(shape);
    const lag = t.lag ?? 0;
    if (!Number.isInteger(t.id) || (t.id as number) <= 0 || !LINK_KINDS.includes(t.kind) || !Number.isInteger(lag)) return fail(shape);
    if (Math.abs(lag as number) > 365) return fail("a lag is at most 365 days either way");
    if (seen.has(t.id as number)) return fail(`link terms repeat id ${t.id}`);
    seen.add(t.id as number);
    if (t.kind !== "fs" || lag !== 0) out.push({ id: t.id as number, kind: t.kind as string, lag: lag as number });
  }
  out.sort((a, b) => a.id - b.id);
  return ok(out.length === 0 ? null : out);
}

function nextDay(s: string): string {
  return new Date(Date.parse(`${s}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function refOf(def: FieldDef, value: unknown): ValueResult {
  if (!isEntityRef(value) || value.id <= 0) return fail("expected a link { type, id }");
  if (!def.targets?.includes(value.type)) return fail(`"${def.key}" cannot link to "${value.type}"`);
  return ok({ type: value.type, id: value.id });
}

function validDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

export function isEmptyFieldValue(v: unknown): boolean {
  return v === null || v === undefined || (Array.isArray(v) && v.length === 0);
}
