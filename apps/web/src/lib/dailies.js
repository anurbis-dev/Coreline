// Dailies notes on a screening (ADR-0066), the pure part: one note per author, item and session, linked to the item
// and the playlist, found again by its subject (the session's date) when the screening is opened again that day.

import { NEW_STATUS, NOTE } from "./notes.js";

/**
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {{ about: { key: string } | null, author: { key: string } | null, playlist: { key: string } | null }} DailiesFields
 *   the note fields in use: `about` links the item, `playlist` the screened list (null when the note type has none)
 */

/**
 * The session a screening belongs to: its local date (a screening of the same list the same day is the same session).
 * @param {Date} [now]
 */
export function sessionDate(now = new Date()) {
  const p = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/**
 * The query for this author's dailies note on an item in this session, or null when the note type cannot hold one
 * (no link to the item's type, or no author).
 * @param {DailiesFields} f
 * @param {{ item: Ref, list: Ref, author: Ref | null, subject: string }} s
 */
export function dailiesQuery(f, s) {
  if (!f.about || !f.author || !s.author) return null;
  return {
    type: NOTE.type,
    filter: {
      and: [
        { field: f.about.key, op: "is", value: s.item },
        { field: f.author.key, op: "is", value: s.author },
        { field: NOTE.subject, op: "is", value: s.subject },
        { field: NOTE.replyTo, op: "is_null" },
        ...(f.playlist ? [{ field: f.playlist.key, op: "is", value: s.list }] : []),
      ],
    },
    sort: [{ field: "id", dir: "asc" }],
    limit: 1,
  };
}

/**
 * The batch operation that saves the note: a create the first time, then updates with the version held.
 * @param {DailiesFields} f
 * @param {{ item: Ref, list: Ref, author: Ref | null, subject: string, projectId: number | null, body: string,
 *   note: { id: number, version: number } | null }} s
 */
export function dailiesOp(f, s) {
  if (s.note) return { op: "update", type: NOTE.type, id: s.note.id, version: s.note.version, fields: { [NOTE.body]: s.body } };
  return {
    op: "create",
    type: NOTE.type,
    fields: {
      ...(s.projectId ? { project: { type: "project", id: s.projectId } } : {}),
      [NOTE.subject]: s.subject,
      [NOTE.body]: s.body,
      [NOTE.status]: NEW_STATUS,
      ...(f.about ? { [f.about.key]: s.item } : {}),
      ...(f.author && s.author ? { [f.author.key]: s.author } : {}),
      ...(f.playlist ? { [f.playlist.key]: s.list } : {}),
    },
  };
}
