// The note composer (ADR-0067, plan A5), the pure part: which note fields take links, people and files (read from
// the note type, rule 1), where chosen links go, and the @mention being typed.

import { NOTE } from "./notes.js";

/**
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {{ key: string, type: string, label: string, targets?: string[], enabled?: boolean, computed?: boolean, settings?: { targets?: string[] } }} CField
 */

/** Fields the composer fills itself or that have their own place. */
const OWN = new Set([NOTE.author, NOTE.replyTo, "project", NOTE.subject, NOTE.body, NOTE.status]);

/** @param {CField} f */
export const targetsOf = (f) => f.targets ?? f.settings?.targets ?? [];

/**
 * The note fields the composer offers: record links (single and lists, in field order), people lists (To, Cc), and
 * file fields (attachments).
 * @param {CField[]} fields
 */
export function composerFields(fields) {
  const usable = fields.filter((f) => f.enabled !== false && !OWN.has(f.key));
  const people = (/** @type {CField} */ f) => targetsOf(f).length > 0 && targetsOf(f).every((t) => t === "person");
  return {
    links: usable.filter((f) => (f.type === "entity" || f.type === "multi_entity") && !f.computed && !people(f) && targetsOf(f).length > 0),
    people: usable.filter((f) => f.type === "multi_entity" && people(f)),
    // File fields; image fields only when there is none: an image field is often the record's own picture
    // (`thumbnail`), not an attachment, and it takes pictures only.
    files: usable.some((f) => f.type === "file") ? usable.filter((f) => f.type === "file") : usable.filter((f) => f.type === "image"),
  };
}

/**
 * The record types links can point at, across the link fields.
 * @param {CField[]} linkFields
 */
export function linkTypes(linkFields) {
  return [...new Set(linkFields.flatMap(targetsOf))];
}

/**
 * Where chosen links go, in the order chosen: each into the first single link field that takes its type and is still
 * empty, else into the first list field that takes its type. Links no field takes are returned in `left`.
 * @param {CField[]} linkFields
 * @param {Ref[]} refs
 * @returns {{ values: Record<string, Ref | Ref[]>, left: Ref[] }}
 */
export function assignLinks(linkFields, refs) {
  /** @type {Record<string, Ref | Ref[]>} */
  const values = {};
  /** @type {Ref[]} */
  const left = [];
  for (const ref of refs) {
    const single = linkFields.find((f) => f.type === "entity" && targetsOf(f).includes(ref.type) && values[f.key] === undefined);
    if (single) {
      values[single.key] = ref;
      continue;
    }
    const list = linkFields.find((f) => f.type === "multi_entity" && targetsOf(f).includes(ref.type));
    if (list) {
      const now = /** @type {Ref[]} */ (values[list.key] ?? []);
      if (!now.some((r) => r.type === ref.type && r.id === ref.id)) values[list.key] = [...now, ref];
      continue;
    }
    left.push(ref);
  }
  return { values, left };
}

/**
 * The @mention being typed just before the caret: where its "@" is and the text after it, or null.
 * @param {string} text
 * @param {number} caret
 * @returns {{ start: number, query: string } | null}
 */
export function mentionAt(text, caret) {
  const before = text.slice(0, caret);
  const m = /(^|[\s(])@([\p{L}\p{N}_.'-]{0,40}(?: [\p{L}\p{N}_.'-]{0,40})?)$/u.exec(before);
  if (!m) return null;
  const query = m[2] ?? "";
  return { start: before.length - query.length - 1, query };
}

/**
 * The text with the mention being typed replaced by "@Name ", and the caret after it.
 * @param {string} text
 * @param {number} start where the "@" is
 * @param {number} caret
 * @param {string} name
 */
export function insertMention(text, start, caret, name) {
  const inserted = `@${name} `;
  return { text: text.slice(0, start) + inserted + text.slice(caret), caret: start + inserted.length };
}

/**
 * A name for a pasted picture, from the time it was pasted.
 * @param {Date} at
 * @param {string} mime
 */
export function pastedName(at, mime) {
  const ext = /png/.test(mime) ? "png" : /jpe?g/.test(mime) ? "jpg" : /gif/.test(mime) ? "gif" : /webp/.test(mime) ? "webp" : "png";
  const p = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `screenshot-${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}.${ext}`;
}
