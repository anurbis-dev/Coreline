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
 * The start and end of a session's day in this browser's zone, as instants the server compares `created_at` with.
 * @param {string} date `YYYY-MM-DD`
 */
export function sessionRange(date) {
  const [y, m, d] = date.split("-").map(Number);
  const from = new Date(Number(y), Number(m) - 1, Number(d));
  const to = new Date(Number(y), Number(m) - 1, Number(d) + 1);
  return { from: from.toISOString(), to: to.toISOString() };
}

/**
 * The query for this author's dailies notes on an item in this session, or null when the note type cannot hold one
 * (no link to the item's type, or no author). The note is found by its links and the day it was made, not by its
 * subject: that is text in the reader's language and names the list as it was called then. Without a link to the
 * list, the subject is the only thing that tells two lists apart, so it is matched too.
 * @param {DailiesFields} f
 * @param {{ item: Ref, list: Ref, author: Ref | null, subject: string, session: string }} s
 */
export function dailiesQuery(f, s) {
  if (!f.about || !f.author || !s.author) return null;
  const { from, to } = sessionRange(s.session);
  return {
    type: NOTE.type,
    filter: {
      and: [
        { field: f.about.key, op: "is", value: s.item },
        { field: f.author.key, op: "is", value: s.author },
        { field: NOTE.replyTo, op: "is_null" },
        { field: "created_at", op: "gte", value: from },
        { field: "created_at", op: "lt", value: to },
        f.playlist ? { field: f.playlist.key, op: "is", value: s.list } : { field: NOTE.subject, op: "is", value: s.subject },
      ],
    },
    sort: [{ field: "id", dir: "asc" }],
    limit: 10,
  };
}

/**
 * The session's note among the notes a query found: the one with this session's subject, else the first made.
 * @template {{ fields?: Record<string, unknown> }} N
 * @param {N[]} found
 * @param {string} subject
 * @returns {N | null}
 */
export function pickNote(found, subject) {
  return found.find((n) => n.fields?.[NOTE.subject] === subject) ?? found[0] ?? null;
}

/**
 * The batch operation that saves the note: a create the first time, then updates with the version held.
 * @param {DailiesFields} f
 * @param {{ item: Ref, list: Ref, author: Ref | null, subject: string, projectId: number | null, body: string,
 *   note: { id: number, version: number } | null, fields?: Record<string, unknown> }} s `fields`: more values to save with the
 *   text (the note's frame, ADR-0123)
 */
export function dailiesOp(f, s) {
  if (s.note) return { op: "update", type: NOTE.type, id: s.note.id, version: s.note.version, fields: { [NOTE.body]: s.body, ...(s.fields ?? {}) } };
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
      ...(s.fields ?? {}),
    },
  };
}
