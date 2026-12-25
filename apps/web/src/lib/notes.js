// The notes screens work on the starter schema's `note` type and these fields (ADR-0027). They are the only
// schema keys the client names; a studio that removes them still has the generic grid for notes.

import { choicesOf, entityType } from "./schema.js";

export const NOTE = {
  type: "note",
  subject: "subject",
  body: "body",
  author: "author",
  about: "about",
  status: "status",
  replyTo: "reply_to",
};

/** Statuses a new topic starts with, and the ones listed by default (closed only on request). */
export const NEW_STATUS = "open";
export const DEFAULT_SHOWN = ["open", "in_progress", "done"];

/**
 * The note type and its status field, or null when this schema has no notes with statuses and threads. Fields the
 * project switched off (ADR-0031) count as missing: `about` and `author` are then null and not written.
 * @param {import("./schema.js").Schema} schema
 */
export function notesOf(schema) {
  const type = entityType(schema, NOTE.type);
  if (!type || type.enabled === false) return null;
  const field = (/** @type {string} */ key) => type.fields.find((f) => f.key === key && f.enabled !== false);
  const status = field(NOTE.status);
  if (!status || !field(NOTE.body) || !field(NOTE.replyTo)) return null;
  return { type, status, statuses: choicesOf(schema, status), about: field(NOTE.about) ?? null, author: field(NOTE.author) ?? null };
}

/**
 * The note field that hangs notes on records of a type, for that type's record page: `about` when it can point at
 * the type, otherwise the one other single link of the note type that can (for example `note.playlist`, a separate
 * field because `about` cannot gain targets, ADR-0036). The author and reply links never count. Null when no such
 * field, or more than one, exists: the page then shows notes only in its generic linked tabs.
 * @param {NonNullable<ReturnType<typeof notesOf>>} notes
 * @param {string} typeKey
 */
export function noteAnchor(notes, typeKey) {
  if ((notes.about?.targets ?? []).includes(typeKey)) return notes.about;
  const others = notes.type.fields.filter(
    (f) => f.enabled !== false && f.type === "entity" && !f.computed && ![NOTE.about, NOTE.author, NOTE.replyTo, "project"].includes(f.key) && (f.targets ?? []).includes(typeKey),
  );
  return others.length === 1 ? (others[0] ?? null) : null;
}

/**
 * The view filter of a project's topics (notes that are not replies) with the given statuses. A note without a
 * status (made in the grid, or before statuses existed) counts as open.
 * @param {number} projectId
 * @param {string[]} statuses
 */
export function topicsFilter(projectId, statuses) {
  const status = { field: NOTE.status, op: "in", value: statuses };
  return {
    and: [
      { field: "project", op: "is", value: { type: "project", id: projectId } },
      { field: NOTE.replyTo, op: "is_null" },
      statuses.includes(NEW_STATUS) ? { or: [status, { field: NOTE.status, op: "is_null" }] } : status,
    ],
  };
}

/**
 * The batch operations of a reply, and of the topic's status change when one is chosen, in one transaction.
 * @param {{ projectId: number, topic: { id: number, version: number, fields: Record<string, any> }, body: string,
 *   author: { type: string, id: number } | null, status?: string | null, fields?: Record<string, unknown> }} r
 *   `fields`: more of the reply's values (the composer's people and attachments, ADR-0067)
 */
export function replyOps({ projectId, topic, body, author, status, fields }) {
  const subject = String(topic.fields[NOTE.subject] ?? "");
  /** @type {any[]} */
  const ops = [
    {
      op: "create",
      type: NOTE.type,
      fields: {
        ...(fields ?? {}),
        project: { type: "project", id: projectId },
        [NOTE.replyTo]: { type: NOTE.type, id: topic.id },
        [NOTE.subject]: subject.startsWith("Re: ") ? subject : `Re: ${subject}`,
        [NOTE.body]: body,
        ...(author ? { [NOTE.author]: author } : {}),
      },
    },
  ];
  if (status && status !== topic.fields[NOTE.status]) ops.push({ op: "update", type: NOTE.type, id: topic.id, version: topic.version, fields: { [NOTE.status]: status } });
  return ops;
}

/** FORMAT.md row and reply ids: 16 hex characters. */
const ROW_ID = /^[0-9a-f]{16}$/i;

/**
 * The review screen of a mirrored note's file field (ADR-0042), opened on that note (or on the reply a reply note
 * mirrors) through `?note=`.
 * @param {{ type: string, id: number, field: string, row?: string, reply?: string | null }} src
 */
export function reviewHref(src) {
  const path = `/review/${encodeURIComponent(src.type)}/${src.id}/${encodeURIComponent(src.field)}`;
  const focus = src.reply || src.row;
  return focus && ROW_ID.test(focus) ? `${path}?note=${focus.toLowerCase()}` : path;
}

/**
 * The time in seconds a review screen address asks to open a video at (`?t=`, a client drawing's frame), or null.
 * @param {string} search location.search
 */
export function timeParam(search) {
  const v = new URLSearchParams(search).get("t");
  if (v === null || !/^\d{1,9}(\.\d{1,9})?$/.test(v)) return null;
  return Number(v);
}

/**
 * The note (or reply) id a review screen address asks to open, or null.
 * @param {string} search location.search
 */
export function noteParam(search) {
  const v = new URLSearchParams(search).get("note");
  return v && ROW_ID.test(v) ? v.toLowerCase() : null;
}
