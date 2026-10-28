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
 * The note type and its status field, or null when this schema has no notes with statuses and threads.
 * @param {import("./schema.js").Schema} schema
 */
export function notesOf(schema) {
  const type = entityType(schema, NOTE.type);
  if (!type || type.enabled === false) return null;
  const field = (/** @type {string} */ key) => type.fields.find((f) => f.key === key);
  const status = field(NOTE.status);
  if (!status || !field(NOTE.body) || !field(NOTE.replyTo)) return null;
  return { type, status, statuses: choicesOf(schema, status), about: field(NOTE.about) ?? null };
}

/**
 * The view filter of a project's topics (notes that are not replies) with the given statuses.
 * @param {number} projectId
 * @param {string[]} statuses
 */
export function topicsFilter(projectId, statuses) {
  return {
    and: [
      { field: "project", op: "is", value: { type: "project", id: projectId } },
      { field: NOTE.replyTo, op: "is_null" },
      { field: NOTE.status, op: "in", value: statuses },
    ],
  };
}

/**
 * The batch operations of a reply, and of the topic's status change when one is chosen, in one transaction.
 * @param {{ projectId: number, topic: { id: number, version: number, fields: Record<string, any> }, body: string,
 *   author: { type: string, id: number } | null, status?: string | null }} r
 */
export function replyOps({ projectId, topic, body, author, status }) {
  const subject = String(topic.fields[NOTE.subject] ?? "");
  /** @type {any[]} */
  const ops = [
    {
      op: "create",
      type: NOTE.type,
      fields: {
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
