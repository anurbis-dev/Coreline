// The notes summary of a screening session (ADR-0066), the pure part: what changed on each item during the session's
// day (its status, from the journal's activity) and the notes made on it, as one plain text to copy or download.

/**
 * @typedef {{ from: unknown, to: unknown, by: string, at: string }} StatusChange
 * @typedef {{ author: string, subject: string, body: string, at: string }} SummaryNote
 * @typedef {{ name: string, status: string, changes: { from: string, to: string, by: string, at: string }[], notes: SummaryNote[],
 *   changesNote?: string }} SummaryItem `changesNote`: why the changes shown may be incomplete (they could not all be read)
 */

/**
 * The status changes among a record's activity events (newest first, as the API gives them) made within [from, to),
 * oldest first.
 * @param {any[]} events
 * @param {string} statusKey
 * @param {string} from ISO instant
 * @param {string} to ISO instant
 * @returns {StatusChange[]}
 */
export function statusChanges(events, statusKey, from, to) {
  const start = Date.parse(from);
  const end = Date.parse(to);
  return events
    .filter((e) => {
      const at = Date.parse(e?.at);
      return at >= start && at < end && Array.isArray(e?.changes?.[statusKey]);
    })
    .map((e) => ({ from: e.changes[statusKey][0], to: e.changes[statusKey][1], by: String(e.actor?.name ?? e.actor?.login ?? ""), at: String(e.at) }))
    .reverse();
}

/**
 * Whether a page of activity (newest first) reaches back past the session's start, so no older page is needed.
 * @param {any[]} events
 * @param {string} from ISO instant
 */
export function reachedStart(events, from) {
  const last = events[events.length - 1];
  return !last || Date.parse(last.at) < Date.parse(from);
}

/**
 * The summary as plain text (Markdown-friendly): a heading, then each item with its status, changes and notes.
 * @param {{ title: string, items: SummaryItem[] }} s
 * @param {{ status: string, changed: (c: { from: string, to: string, by: string }) => string, noNotes: string, time: (iso: string) => string }} words
 */
export function summaryText(s, words) {
  const lines = [`# ${s.title}`, ""];
  for (const item of s.items) {
    lines.push(`## ${item.name}`);
    if (item.status) lines.push(`${words.status}: ${item.status}`);
    for (const c of item.changes) lines.push(`- ${words.time(c.at)} ${words.changed(c)}`);
    if (item.changesNote) lines.push(`- ${item.changesNote}`);
    if (!item.notes.length) lines.push(words.noNotes);
    for (const n of item.notes) {
      const body = n.body.trim().split("\n").join("\n  ");
      lines.push(`- ${n.author}: ${body || n.subject}`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

/**
 * A file name for the download: the list's name and the date, in safe characters.
 * @param {string} name
 * @param {string} date
 */
export function summaryFileName(name, date) {
  const clean = name.normalize("NFKD").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "screening";
  return `${clean}-${date}-notes.md`;
}
