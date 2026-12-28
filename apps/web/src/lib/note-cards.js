// Note cards (ADR-0067, plan A5), the pure part: what a note links to, read from the note type's fields rather than
// named in code (rule 1): single links to records (what it is about, a playlist), lists of people (To, Cc), and
// files (attachments). The author and the reply link are shown elsewhere, the project is the page itself.

import { NOTE } from "./notes.js";
import { locale as uiLocale } from "../i18n/index.js";

/**
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {{ id: number, name?: string, mime?: string, size?: number }} FileValue
 * @typedef {{ key: string, type: string, label: string, targets?: string[], enabled?: boolean, settings?: { targets?: string[] } }} NField
 */

/** Fields a card does not show as links: they have their own place on the page. */
const OWN_PLACE = new Set([NOTE.author, NOTE.replyTo, "project"]);

/** @param {NField} f */
const targetsOf = (f) => f.targets ?? f.settings?.targets ?? [];

/** @param {unknown} v @returns {v is Ref} */
const isRef = (v) => Boolean(v) && typeof v === "object" && typeof (/** @type {any} */ (v).type) === "string" && Number.isInteger(/** @type {any} */ (v).id);

/**
 * What a note links to, in the note type's field order:
 * - `links`: single links to records other than people (about, playlist), each with its field;
 * - `people`: lists of people (To, Cc), each with its field;
 * - `files`: filled file and image fields (attachments).
 * @param {NField[]} fields the note type's fields
 * @param {Record<string, unknown>} values the note's values
 */
export function noteLinks(fields, values) {
  /** @type {{ field: NField, ref: Ref }[]} */
  const links = [];
  /** @type {{ field: NField, refs: Ref[] }[]} */
  const people = [];
  /** @type {{ field: NField, file: FileValue }[]} */
  const files = [];
  for (const f of fields) {
    if (f.enabled === false || OWN_PLACE.has(f.key)) continue;
    const v = values[f.key];
    if (f.type === "entity" && isRef(v)) links.push({ field: f, ref: v });
    else if (f.type === "multi_entity" && Array.isArray(v) && v.length) {
      const refs = v.filter(isRef);
      if (!refs.length) continue;
      if (targetsOf(f).every((t) => t === "person")) people.push({ field: f, refs });
      else for (const ref of refs) links.push({ field: f, ref });
    } else if ((f.type === "file" || f.type === "image") && v && typeof v === "object" && Number.isInteger(/** @type {any} */ (v).id)) files.push({ field: f, file: /** @type {FileValue} */ (v) });
  }
  return { links, people, files };
}

/**
 * Whether a file is a picture browsers show inline.
 * @param {FileValue | null | undefined} file
 */
export function isPicture(file) {
  return typeof file?.mime === "string" && /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i.test(file.mime);
}

/**
 * A file's size for people ("12 kB", "3.4 MB"), in the reader's locale through Intl's units.
 * @param {number | undefined} bytes
 * @param {string} [locale]
 */
export function fileSize(bytes, locale = uiLocale()) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return new Intl.NumberFormat(locale, { style: "unit", unit: units[i], unitDisplay: "short", maximumFractionDigits: i === 0 || n >= 10 ? 0 : 1 }).format(n);
}

/**
 * The records whose thumbnails the cards show, grouped by type: the first link of each note (what it is about).
 * @param {{ links: { ref: Ref }[] }[]} cards
 * @returns {Map<string, number[]>}
 */
export function thumbnailWants(cards) {
  /** @type {Map<string, Set<number>>} */
  const by = new Map();
  for (const c of cards) {
    const ref = c.links[0]?.ref;
    if (!ref) continue;
    if (!by.has(ref.type)) by.set(ref.type, new Set());
    by.get(ref.type)?.add(ref.id);
  }
  return new Map([...by].map(([k, v]) => [k, [...v]]));
}
