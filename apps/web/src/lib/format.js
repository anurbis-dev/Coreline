// Turns field values into the text a cell shows. Pure, so it is tested without a browser.

import { durationText } from "./duration.js";
import { locale as uiLocale } from "../i18n/index.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").Choice} Choice
 * @typedef {{ locale?: string, choices?: Choice[] | undefined, linkName?: (ref: { type: string, id: number }) => string | undefined }} FormatContext
 */

/**
 * @param {Field} field
 * @param {unknown} value
 * @param {FormatContext} [ctx]
 * @returns {string}
 */
export function formatValue(field, value, ctx = {}) {
  if (value === null || value === undefined || value === "") return "";
  const locale = ctx.locale ?? uiLocale();
  switch (field.type) {
    case "number": {
      const decimals = field.settings?.decimals;
      // No thousands separators: plain numbers here are mostly frames, counts and versions (1001, not 1,001).
      return new Intl.NumberFormat(locale, { useGrouping: false, ...(decimals === undefined ? {} : { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) }).format(Number(value));
    }
    case "percent":
      return `${new Intl.NumberFormat(locale).format(Number(value))}%`;
    case "currency":
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency: field.settings?.currency ?? "USD",
        ...(field.settings?.decimals === undefined ? {} : { minimumFractionDigits: field.settings.decimals, maximumFractionDigits: field.settings.decimals }),
      }).format(Number(value));
    case "duration":
      return durationText(value);
    case "timecode":
      return timecode(Number(value), field.settings?.fps ?? 24);
    case "checkbox":
      return value ? "✓" : "";
    case "date":
      // A calendar date has no time zone; format it on the UTC calendar so it never shifts by a day.
      return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${String(value)}T00:00:00Z`));
    case "datetime":
      return formatDateTime(String(value), locale);
    case "enum":
    case "status":
      return choiceLabel(ctx.choices, String(value));
    case "multi_enum":
      return asList(value).map((v) => choiceLabel(ctx.choices, String(v))).join(", ");
    case "tags":
      return asList(value).map(String).join(", ");
    case "entity":
      return refName(value, ctx);
    case "multi_entity":
      return asList(value).map((v) => refName(v, ctx)).join(", ");
    case "date_ranges":
      return formatDateRanges(value, locale);
    case "link_terms":
      return formatLinkTerms(value);
    case "file":
    case "image":
      return "▣";
    default:
      return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
}

/**
 * Link terms (ADR-0075), for example "#12 SS +2, #15 FF −1": the predecessor's id, the kind when not finish-to-start,
 * the lag in days when not zero. The kinds' short names are the common planning abbreviations.
 * @param {unknown} value
 */
export function formatLinkTerms(value) {
  if (!Array.isArray(value)) return "";
  return value.map((v) => `#${v?.id} ${linkTermLabel(v?.kind, Number(v?.lag) || 0) || "FS"}`).join(", ");
}

/**
 * The short label of a link's terms, empty for plain finish-to-start: "SS", "+2", "FF −1".
 * @param {unknown} kind
 * @param {number} lag
 */
export function linkTermLabel(kind, lag) {
  const k = kind === "ss" || kind === "ff" || kind === "sf" ? kind.toUpperCase() : "";
  const l = lag > 0 ? `+${lag}` : lag < 0 ? `\u2212${-lag}` : "";
  return [k, l].filter(Boolean).join(" ");
}

/**
 * Day ranges (ADR-0071), for example "Mar 3 – 5, Mar 12": a range of one day is that day.
 * @param {unknown} value
 * @param {string} [locale]
 */
export function formatDateRanges(value, locale = uiLocale()) {
  const fmt = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
  const day = (/** @type {unknown} */ s) => new Date(`${String(s)}T00:00:00Z`);
  return asList(value)
    .map((r) => /** @type {{ from?: unknown, to?: unknown }} */ (r))
    .filter((r) => r && typeof r === "object" && typeof r.from === "string" && typeof r.to === "string")
    .map((r) => (r.from === r.to ? fmt.format(day(r.from)) : fmt.formatRange(day(r.from), day(r.to))))
    .join(", ");
}

/**
 * A moment in time in the reader's locale and time zone, for example "Nov 17, 2026, 3:04 PM".
 * @param {string} iso
 * @param {string} [locale] the interface's when omitted
 */
export function formatDateTime(iso, locale = uiLocale()) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

/**
 * @param {Choice[] | undefined} choices
 * @param {string} key
 */
export function choiceLabel(choices, key) {
  return choices?.find((c) => c.key === key)?.label ?? key;
}

/** @param {unknown} value */
function asList(value) {
  return Array.isArray(value) ? value : [value];
}

/**
 * @param {unknown} value
 * @param {FormatContext} ctx
 */
function refName(value, ctx) {
  if (!value || typeof value !== "object" || !("type" in value) || !("id" in value)) return "";
  const ref = /** @type {{ type: string, id: number }} */ (value);
  return ctx.linkName?.(ref) ?? "…";
}

/**
 * Frames as HH:MM:SS:FF.
 * @param {number} frames
 * @param {number} fps
 */
export function timecode(frames, fps) {
  const rate = Math.max(1, Math.round(fps));
  const sign = frames < 0 ? "-" : "";
  let rest = Math.abs(Math.trunc(frames));
  const ff = rest % rate;
  rest = Math.floor(rest / rate);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${sign}${pad(Math.floor(rest / 3600))}:${pad(Math.floor(rest / 60) % 60)}:${pad(rest % 60)}:${pad(ff)}`;
}
