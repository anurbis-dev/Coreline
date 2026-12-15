// The status shown and changed on the review and screening screens (ADR-0066): which field of the reviewed record's
// type it is, and how a record from a realtime change replaces the one on screen.

/**
 * @typedef {{ key: string, type: string, builtin?: boolean, enabled?: boolean }} SField
 */

/**
 * The status field of a type: its first status field that is not switched off in the project. Choice fields are not
 * taken: a type without a status has nothing to approve on review.
 * @param {{ fields: SField[] } | null | undefined} type
 * @returns {SField | null}
 */
export function statusFieldOf(type) {
  return type?.fields.find((f) => f.type === "status" && !f.builtin && f.enabled !== false) ?? null;
}

/**
 * The record after a realtime change of it, or the one on screen when the change is older than it (a delta that
 * crossed this client's own save).
 * @template {{ id: number, version: number }} R
 * @param {R} current
 * @param {R | null | undefined} incoming
 * @returns {R}
 */
export function newerRecord(current, incoming) {
  if (!incoming || incoming.id !== current.id) return current;
  return incoming.version >= current.version ? incoming : current;
}
