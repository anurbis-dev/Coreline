// The Inbox (ADR-0023, plan A4), the pure part: the filters (Mentions, To me, Following, All) as the server's
// `reason` (ADR-0062), the page address, the text a notification carries, and keyboard triage.

/** The Inbox filters, in the order shown; "" is All. */
export const REASONS = /** @type {const} */ (["", "mention", "direct", "following"]);
/** @typedef {(typeof REASONS)[number]} Reason */

/**
 * The address of a page of notifications.
 * @param {{ reason?: Reason, unread?: boolean, before?: number | null, limit: number }} q
 */
export function inboxPath(q) {
  const p = new URLSearchParams({ limit: String(q.limit) });
  if (q.unread) p.set("unread", "true");
  if (q.reason) p.set("reason", q.reason);
  if (q.before !== undefined && q.before !== null) p.set("before", String(q.before));
  return `/notifications?${p}`;
}

/**
 * The text a notification brings: the new value of the first long-text field it changed (a note's body), one line.
 * @param {Record<string, unknown> | null} changes field → [before, after]
 * @param {{ key: string, type: string }[]} fields the record type's fields
 * @param {number} [max]
 * @returns {string | null}
 */
export function excerpt(changes, fields, max = 200) {
  if (!changes) return null;
  for (const f of fields) {
    if (f.type !== "longtext") continue;
    const change = changes[f.key];
    const after = Array.isArray(change) ? change[1] : undefined;
    if (typeof after === "string" && after.trim()) {
      const line = after.replace(/\s+/g, " ").trim();
      return line.length > max ? `${line.slice(0, max - 1)}…` : line;
    }
  }
  return null;
}

/**
 * What a notification says, as an i18n key and its parameters (ADR-0122): the names come with the notification, in the
 * reader's language and limited to what the reader may see; the page's schema stands in for a server that sends none.
 * @param {{ op: string, type: string, changes: Record<string, unknown> | null, typeLabel?: string, fields?: { key: string, label: string }[] }} item
 * @param {{ label: string, fields: { key: string, label: string }[] } | undefined} type the record type in the page's schema
 * @returns {[string, Record<string, string>]}
 */
export function inboxMessage(item, type) {
  const typeName = item.typeLabel || type?.label || item.type;
  if (item.op === "create") return ["inbox.created", { type: typeName }];
  const fields = item.fields ?? Object.keys(item.changes ?? {}).map((key) => ({ key, label: type?.fields.find((f) => f.key === key)?.label ?? key }));
  return fields.length ? ["inbox.changed", { fields: fields.map((f) => f.label).join(", ") }] : ["inbox.updated", { type: typeName }];
}

/**
 * The notification a triage key leads to: j the next, k the previous; from nothing chosen, the first.
 * @param {number[]} ids the list's notifications, in order
 * @param {number | null} chosen
 * @param {"next" | "previous"} dir
 * @returns {number | null}
 */
export function step(ids, chosen, dir) {
  if (!ids.length) return null;
  const at = chosen === null ? -1 : ids.indexOf(chosen);
  if (at < 0) return ids[0] ?? null;
  const next = dir === "next" ? Math.min(ids.length - 1, at + 1) : Math.max(0, at - 1);
  return ids[next] ?? null;
}

/**
 * The first unread notification, opened when the Inbox loads (plan A4).
 * @param {{ id: number, read: boolean }[]} items
 */
export function firstUnread(items) {
  return items.find((x) => !x.read)?.id ?? null;
}
