// Favourites and recent records (ADR-0090), the pure part: applying the server's `personal` messages by key and
// picking what the project switcher and the search show. Tested without a browser.

/**
 * @typedef {{ type: string, id: number, display: string | null, project: number | null, at: string }} Mark
 * @typedef {{ favourites: Mark[], recents: Mark[] }} Marks favourites newest star first, recents last opened first
 * @typedef {{ t: "personal", kind: "favourites" | "recents", op: "upsert", item: Mark }
 *   | { t: "personal", kind: "favourites" | "recents", op: "remove", type: string, id: number }} MarkMessage
 */

/** The server keeps this many recent records per person; a client holds no more. */
export const RECENT_CAP = 50;

/** @param {string} type @param {number} id */
export const markKey = (type, id) => `${type}:${id}`;

/**
 * A mark as the server sent it, or null for anything malformed.
 * @param {unknown} x
 * @returns {Mark | null}
 */
export function cleanMark(x) {
  const m = /** @type {any} */ (x);
  if (!m || typeof m.type !== "string" || !Number.isSafeInteger(m.id)) return null;
  return {
    type: m.type,
    id: m.id,
    display: typeof m.display === "string" ? m.display : null,
    project: Number.isSafeInteger(m.project) ? m.project : null,
    at: typeof m.at === "string" ? m.at : "",
  };
}

/**
 * Lists as read from the store or the server, safely.
 * @param {unknown} x
 * @returns {Marks | null}
 */
export function cleanMarks(x) {
  const m = /** @type {any} */ (x);
  if (!m || !Array.isArray(m.favourites) || !Array.isArray(m.recents)) return null;
  const list = (/** @type {unknown[]} */ a) => /** @type {Mark[]} */ (a.map(cleanMark).filter(Boolean));
  return { favourites: list(m.favourites), recents: list(m.recents).slice(0, RECENT_CAP) };
}

/**
 * The lists with one change applied by key. An upsert of a recent goes where its time puts it (normally the top).
 * @param {Marks} marks
 * @param {MarkMessage} msg
 * @returns {Marks}
 */
export function applyMark(marks, msg) {
  const key = msg.op === "upsert" ? markKey(msg.item.type, msg.item.id) : markKey(msg.type, msg.id);
  const kind = msg.kind === "recents" ? "recents" : "favourites";
  let list = marks[kind].filter((m) => markKey(m.type, m.id) !== key);
  if (msg.op === "upsert") {
    const item = cleanMark(msg.item);
    if (!item) return marks;
    if (kind === "favourites") list = [item, ...list];
    else {
      const at = list.findIndex((m) => m.at <= item.at);
      list = at < 0 ? [...list, item] : [...list.slice(0, at), item, ...list.slice(at)];
      list = list.slice(0, RECENT_CAP);
    }
  }
  return { ...marks, [kind]: list };
}

/**
 * @param {Marks | null} marks
 * @param {string} type
 * @param {number} id
 */
export function isFavourite(marks, type, id) {
  return Boolean(marks?.favourites.some((m) => m.type === type && m.id === id));
}

/** @param {Mark} m */
const label = (m) => m.display ?? `#${m.id}`;

/**
 * Projects for the switcher: starred ones by name, then the recently entered ones (not starred), then the others by
 * name, each project once.
 * @template {{ id: number, display: string }} P
 * @param {P[]} projects the projects the reader may switch to
 * @param {Marks | null} marks
 * @param {number} recentLimit
 * @returns {{ favourites: P[], recent: P[], others: P[] }}
 */
export function switcherGroups(projects, marks, recentLimit) {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const starred = new Set((marks?.favourites ?? []).filter((m) => m.type === "project").map((m) => m.id));
  const favourites = projects.filter((p) => starred.has(p.id)).sort((a, b) => a.display.localeCompare(b.display));
  const recent = /** @type {P[]} */ (
    (marks?.recents ?? [])
      .filter((m) => m.type === "project" && !starred.has(m.id))
      .map((m) => byId.get(m.id))
      .filter(Boolean)
      .slice(0, recentLimit)
  );
  const taken = new Set([...favourites, ...recent]);
  return { favourites, recent, others: projects.filter((p) => !taken.has(p)).sort((a, b) => a.display.localeCompare(b.display)) };
}

/**
 * What the search box shows before anything is typed: starred records by type label then name, and the records
 * opened last (projects included), each record once (a starred one is not repeated under Recent); at most `limit` of
 * each.
 * @param {Marks | null} marks
 * @param {(type: string) => string | null} typeLabel the type's label, null when the reader's schema lacks it
 * @param {number} limit
 * @returns {{ favourites: Array<Mark & { label: string, typeLabel: string }>, recent: Array<Mark & { label: string, typeLabel: string }> }}
 */
export function searchSuggestions(marks, typeLabel, limit) {
  /** @param {Mark} m */
  const decorate = (m) => {
    const tl = typeLabel(m.type);
    return tl === null ? null : { ...m, label: label(m), typeLabel: tl };
  };
  const favourites = /** @type {Array<Mark & { label: string, typeLabel: string }>} */ ((marks?.favourites ?? []).map(decorate).filter(Boolean)).sort(
    (a, b) => a.typeLabel.localeCompare(b.typeLabel) || a.label.localeCompare(b.label),
  ).slice(0, limit);
  const starred = new Set((marks?.favourites ?? []).map((m) => markKey(m.type, m.id)));
  const recent = /** @type {Array<Mark & { label: string, typeLabel: string }>} */ (
    (marks?.recents ?? []).filter((m) => !starred.has(markKey(m.type, m.id))).map(decorate).filter(Boolean)
  ).slice(0, limit);
  return { favourites, recent };
}
