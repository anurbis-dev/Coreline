// A realtime view's rows: the ordered ids and the records fetched so far, both changed only by key (ADR-0026).
// Linked columns (ADR-0020), such as thumbnails, are kept apart: deltas do not carry them. When the server says they
// are stale, rows are marked, and only the rows around the viewport are fetched again; others when they come into view.

/**
 * @typedef {{ type: string, id: number, version: number, projectId: number | null, fields: Record<string, any>, columns?: Record<string, any> }} RecordData
 * @typedef {import("./realtime.js").ViewMessage} ViewMessage
 */

/** Fired after the ids or any record changed. */
export const CHANGE_EVENT = "change";
/** Fired when the server sent changes made to records of the view (not when records were only fetched). */
export const DELTA_EVENT = "delta";
/** How many records one request fetches. */
export const PAGE = 200;
/** How many rows one column refresh asks for (the server takes up to 1,000). */
const COLUMN_PAGE = 500;

export class LiveView extends EventTarget {
  /** @type {number[]} */
  ids = [];
  /** @type {Map<number, RecordData>} */
  records = new Map();
  /** Whether the first id list has arrived. */
  ready = false;
  /** @type {string | null} */
  error = null;
  /** @type {Set<number>} */
  loading = new Set();
  /** @type {Map<number, Record<string, any>>} linked column values by record id */
  columns = new Map();
  /** @type {Set<number>} rows whose linked columns must be fetched again before they are drawn */
  staleColumns = new Set();
  /** The rows last asked for by `ensure`, from and to (exclusive): what the client shows. */
  shown = [0, 0];
  /**
   * Whether a page shows the view. A view kept warm after its page closed (ADR-0046) still applies deltas but fetches
   * nothing: stale linked columns wait until it is shown again.
   */
  active = true;
  /** Whether rows were added at the end since the last id list, out of the view's order (ADR-0026). */
  unordered = false;
  /**
   * Set by `reload`: the server dropped the view (access or schema changed, or too many changes were missed), so the
   * records held may show fields no longer visible or old values. The next id list starts from no records.
   */
  stale = false;
  /** Counts the times held records were thrown away; a fetch that started before keeps nothing. */
  epoch = 0;
  /** @type {Map<number, number>} id → position, rebuilt lazily */
  index = new Map();
  indexValid = false;

  /**
   * @param {(ids: number[]) => Promise<RecordData[]>} fetchRecords records, with `columns` when the view has any
   * @param {((ids: number[]) => Promise<Record<string, Record<string, any>>>) | null} [fetchColumns] column values by id
   */
  constructor(fetchRecords, fetchColumns = null) {
    super();
    this.fetchRecords = fetchRecords;
    this.fetchColumns = fetchColumns;
  }

  /** @param {ViewMessage} msg */
  apply(msg) {
    switch (msg.t) {
      case "view":
        // A view sent again (after a reconnect) carries changes missed meanwhile: like a delta for listeners.
        if (this.ready) queueMicrotask(() => this.dispatchEvent(new Event(DELTA_EVENT)));
        this.ids = msg.ids;
        this.indexValid = false;
        this.unordered = false;
        if (this.stale) {
          this.stale = false;
          this.epoch++;
          this.records.clear();
          this.columns.clear();
          this.staleColumns.clear();
        }
        this.ready = true;
        this.error = null;
        // Records that left the view are dropped; the rest stay, and upserts after `since` refresh them.
        for (const id of this.records.keys()) if (!this.has(id)) this.records.delete(id);
        for (const id of this.columns.keys()) if (!this.has(id)) this.columns.delete(id);
        // After a reconnect, notices sent while offline are lost: every kept row may be stale.
        this.markColumnsStale([...this.columns.keys()]);
        break;
      case "delta":
        for (const c of msg.changes) {
          if (c.op === "upsert") {
            this.put(c.record);
            if (!this.has(c.id)) {
              // A new row goes to the end until the view is subscribed again (ADR-0026).
              this.ids.push(c.id);
              this.index.set(c.id, this.ids.length - 1);
              this.unordered = true;
            }
          } else if (this.has(c.id)) {
            this.ids.splice(this.position(c.id), 1);
            this.indexValid = false;
            this.records.delete(c.id);
            this.columns.delete(c.id);
          }
        }
        this.dispatchEvent(new Event(DELTA_EVENT));
        break;
      case "columns_stale": {
        // Records of other types changed: every loaded row may show something else. Otherwise only these rows.
        this.markColumnsStale(msg.types?.length ? [...this.records.keys()] : (msg.ids ?? []).filter((id) => this.records.has(id)));
        return;
      }
      case "reload":
        this.stale = true;
        return;
      case "error":
        this.error = msg.message;
        this.ready = true;
        break;
    }
    this.dispatchEvent(new Event(CHANGE_EVENT));
  }

  /**
   * Keeps the newer of two versions of a record.
   * @param {RecordData} record
   */
  put(record) {
    const old = this.records.get(record.id);
    if (!old || old.version <= record.version) this.records.set(record.id, record);
    if (record.columns) {
      this.columns.set(record.id, record.columns);
      this.staleColumns.delete(record.id);
    }
  }

  /**
   * Marks rows' linked columns stale and fetches them again for the rows shown now.
   * @param {number[]} ids
   */
  markColumnsStale(ids) {
    if (!this.fetchColumns) return;
    for (const id of ids) this.staleColumns.add(id);
    void this.refreshShown().catch(() => {});
  }

  /** Fetches the stale linked columns of the rows shown. */
  async refreshShown() {
    if (!this.active || !this.staleColumns.size) return;
    const ids = this.ids.slice(this.shown[0], this.shown[1]).filter((id) => this.staleColumns.has(id) && this.records.has(id));
    for (const id of ids) this.staleColumns.delete(id);
    await this.refreshColumns(ids);
  }

  /**
   * Fetches linked columns again for some rows.
   * @param {number[]} ids
   */
  async refreshColumns(ids) {
    if (!this.fetchColumns) return;
    for (let i = 0; i < ids.length; i += COLUMN_PAGE) {
      const epoch = this.epoch;
      const values = await this.fetchColumns(ids.slice(i, i + COLUMN_PAGE));
      if (epoch !== this.epoch) return;
      for (const [id, v] of Object.entries(values)) if (this.has(Number(id))) this.columns.set(Number(id), v);
      this.dispatchEvent(new Event(CHANGE_EVENT));
    }
  }

  /** @param {number} id */
  has(id) {
    return this.position(id) !== -1;
  }

  /** @param {number} id */
  position(id) {
    if (!this.indexValid) {
      this.index = new Map(this.ids.map((x, i) => [x, i]));
      this.indexValid = true;
    }
    return this.index.get(id) ?? -1;
  }

  /**
   * Fetches the records of rows `from` to `to` (exclusive) that are not loaded or loading yet.
   * @param {number} from
   * @param {number} to
   */
  async ensure(from, to) {
    this.shown = [Math.max(0, from), to];
    void this.refreshShown().catch(() => {});
    const want = this.ids.slice(Math.max(0, from), to).filter((id) => !this.records.has(id) && !this.loading.has(id));
    for (let i = 0; i < want.length; i += PAGE) {
      const chunk = want.slice(i, i + PAGE);
      for (const id of chunk) this.loading.add(id);
      const epoch = this.epoch;
      try {
        const records = await this.fetchRecords(chunk);
        if (epoch === this.epoch) for (const r of records) if (this.has(r.id)) this.put(r);
      } finally {
        for (const id of chunk) this.loading.delete(id);
      }
      this.dispatchEvent(new Event(CHANGE_EVENT));
    }
  }
}
