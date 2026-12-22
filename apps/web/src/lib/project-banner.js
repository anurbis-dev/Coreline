// A project's banner (ADR-0078): the picture of the project type's `banner` field, shown large on the overview and
// blurred behind the project bar on every other project page, with its dominant colour as an accent. One realtime
// subscription per project feeds every place that shows it, so a change (here or by someone else) shows everywhere.

import { api } from "./api.js";
import { isHex } from "./color.js";
import { realtime } from "./realtime.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./live-view.js").RecordData} RecordData
 * @typedef {{ url: string, width: number | null, height: number | null }} Size
 * @typedef {{ file?: number, url?: string, width?: number | null, height?: number | null, color?: string, large?: Size, processing?: boolean }} Banner
 * @typedef {{ record: RecordData | null, banner: Banner | null }} ProjectState what the places showing a project draw
 */

/** The key of the project type's field that holds the banner. Any image or file field with this key works. */
export const BANNER_FIELD = "banner";
/** The column key the banner comes under. */
export const BANNER_KEY = "@banner";
/** Pictures are read again before their signed URLs age (ADR-0028: the same URL for an hour, valid five or more). */
const REFRESH_MS = 3600 * 1000;
/** Changes that come close together are read once. */
const SETTLE_MS = 250;

const FILE_TYPES = new Set(["image", "file"]);

/**
 * The project type's banner field as the reader sees it, or null (no such field, or hidden from the reader).
 * @param {Schema} schema
 * @returns {Field | null}
 */
export function bannerField(schema) {
  const f = schema.entityTypes.find((x) => x.key === "project")?.fields.find((x) => x.key === BANNER_FIELD);
  return f && FILE_TYPES.has(f.type) ? f : null;
}

/**
 * Whether the reader may change the banner: the field is editable for them (the server checks again on save).
 * @param {Field | null} field
 */
export function canChangeBanner(field) {
  return Boolean(field) && field?.editable !== false && !field?.computed;
}

/**
 * The column that reads the banner, with its big picture.
 * @returns {{ key: string, picture: { field: string, large: true } }}
 */
export function bannerColumn() {
  return { key: BANNER_KEY, picture: { field: BANNER_FIELD, large: true } };
}

/**
 * The banner in a record's columns, or null; a colour is kept only when it is a plain `#rrggbb`, as it goes into CSS.
 * @param {RecordData | null | undefined} record
 * @returns {Banner | null}
 */
export function bannerOf(record) {
  const b = record?.columns?.[BANNER_KEY];
  if (!b || typeof b !== "object") return null;
  if (!b.url && !b.processing) return null;
  return { ...b, color: isHex(b.color) ? b.color : undefined };
}

/**
 * Whether a path is the project's overview or one of its dashboards: the pages with the large header, where the bar
 * stays plain.
 * @param {string} path
 * @param {number} projectId
 */
export function isOverviewPath(path, projectId) {
  const base = `/projects/${projectId}`;
  return path === base || path === `${base}/` || path.startsWith(`${base}/dashboards/`);
}

/**
 * The project's dates as shown under its name: start and end when the type has date fields keyed so, in the reader's
 * locale. Empty when neither is set.
 * @param {Schema} schema
 * @param {RecordData} record
 * @param {(field: Field, value: unknown) => string} text the value as text
 * @returns {string}
 */
export function projectDates(schema, record, text) {
  const type = schema.entityTypes.find((x) => x.key === "project");
  const date = (/** @type {string} */ key) => {
    const f = type?.fields.find((x) => x.key === key && x.type === "date");
    const v = f ? record.fields[key] : null;
    return f && typeof v === "string" && v ? text(f, v) : "";
  };
  const start = date("start");
  const end = date("end");
  if (start && end) return `${start} – ${end}`;
  return start || (end ? `– ${end}` : "");
}

/** Projects watched now, by id and whether the banner is read. @type {Map<string, Watch>} */
const watches = new Map();

class Watch {
  /** @type {Set<(state: ProjectState) => void>} */
  listeners = new Set();
  /** @type {ProjectState | null} */
  state = null;
  /** @type {(() => void) | null} */
  stop = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  timer = undefined;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  refresh = undefined;
  ticket = 0;

  /**
   * @param {number} id
   * @param {boolean} withBanner
   */
  constructor(id, withBanner) {
    this.id = id;
    this.withBanner = withBanner;
  }

  start() {
    const columns = this.withBanner ? [bannerColumn()] : [];
    // The view's first id list, every change to the project, and its banner's previews being made (`columns_stale`)
    // read the project again; a dropped view too.
    this.stop = realtime.subscribe({ type: "project", filter: { field: "id", op: "is", value: this.id }, ...(columns.length ? { columns } : {}) }, (msg) => {
      if (msg.t === "view" || msg.t === "delta" || msg.t === "columns_stale" || msg.t === "reload") this.soon();
    });
    this.refresh = setInterval(() => this.soon(), REFRESH_MS);
    this.soon();
  }

  soon() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.read(), SETTLE_MS);
  }

  async read() {
    const ticket = ++this.ticket;
    try {
      const body = { type: "project", filter: { field: "id", op: "is", value: this.id }, limit: 1, ...(this.withBanner ? { columns: [bannerColumn()] } : {}) };
      const record = /** @type {RecordData | undefined} */ ((await api("POST", "/query", body)).records?.[0]) ?? null;
      if (ticket !== this.ticket) return;
      this.set({ record, banner: bannerOf(record) });
    } catch {
      // A failed read keeps what is shown (the bar stays as it is); the next change or the hourly refresh tries again.
    }
  }

  /** @param {ProjectState} state */
  set(state) {
    this.state = state;
    for (const l of [...this.listeners]) l(state);
  }

  end() {
    this.stop?.();
    this.stop = null;
    clearTimeout(this.timer);
    clearInterval(this.refresh);
    this.ticket++;
  }
}

/**
 * Watches a project: `onState` gets what is known at once (when something is), then every change. The project and its
 * banner are read with the reader's permissions; a project they may not open gives `{ record: null, banner: null }`.
 * @param {number} id
 * @param {boolean} withBanner whether the reader's schema has the banner field (the column is refused otherwise)
 * @param {(state: ProjectState) => void} onState
 * @returns {() => void} stops watching
 */
export function watchProject(id, withBanner, onState) {
  const key = `${id}:${withBanner}`;
  let w = watches.get(key);
  if (!w) {
    w = new Watch(id, withBanner);
    watches.set(key, w);
    w.start();
  }
  const watch = w;
  watch.listeners.add(onState);
  if (watch.state) onState(watch.state);
  return () => {
    watch.listeners.delete(onState);
    if (watch.listeners.size) return;
    watch.end();
    watches.delete(key);
  };
}

/**
 * The project as known now, read once if no place watches it; for a page that must decide its layout before drawing.
 * @param {number} id
 * @param {boolean} withBanner
 * @returns {Promise<ProjectState>}
 */
export async function readProject(id, withBanner) {
  const known = watches.get(`${id}:${withBanner}`)?.state;
  if (known) return known;
  const body = { type: "project", filter: { field: "id", op: "is", value: id }, limit: 1, ...(withBanner ? { columns: [bannerColumn()] } : {}) };
  const record = /** @type {RecordData | undefined} */ ((await api("POST", "/query", body)).records?.[0]) ?? null;
  return { record, banner: bannerOf(record) };
}

/**
 * Says to every place watching the project that it changed here (a save answered), before the realtime delta.
 * @param {number} id
 */
export function projectChanged(id) {
  for (const w of watches.values()) if (w.id === id) w.soon();
}
