// A realtime view's rows: the ordered ids and the records fetched so far, both changed only by key (ADR-0026).
// Linked columns (ADR-0020), such as thumbnails, are kept apart: deltas do not carry them. When the server says they
// are stale, rows are marked, and only the rows around the viewport are fetched again; others when they come into view.

/**
 * @typedef {{ type: string, id: number, version: number, projectId: number | null, fields: Record<string, any>, columns?: Record<string, any> }} RecordData
 * @typedef {import("./realtime.js").ViewMessage} ViewMessage
 * @typedef {{ ids: number[], records: RecordData[], columns: [number, Record<string, any>][] }} ViewSnapshot what a view
 *   held, as stored (ADR-0057)
 */

/** Fired after the ids or any record changed. */
export const CHANGE_EVENT = "change";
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
  /** @type {Set<number>} rows marked stale while their read was in flight; read once more when it ends */
  dirty = new Set();
  /** @type {Map<number, Record<string, any>>} linked column values by record id */
  columns = new Map();
  /** @type {Set<number>} rows whose linked columns must be fetched again before they are drawn */
  staleColumns = new Set();
  /** @type {[number, number]} the rows last asked for by `ensure`, from and to (exclusive): what the client shows */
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
  /**
   * Set by a `reload` for too many missed changes (ADR-0057): the records held are still visible to this person but may
   * be old. The next id list keeps them on screen and fetches them again by key (`unverified`).
   */
  recheck = false;
  /** @type {Set<number>} records shown from before a catch-up reload, fetched again before they count as current */
  unverified = new Set();
  /** Whether the rows came from the browser's store and the server has not answered yet (ADR-0057). */
  hydrated = false;
  /** Counts the times held records were thrown away; a fetch that started before keeps nothing. */
  epoch = 0;
  /** @type {Map<number, number>} id → position, rebuilt lazily */
  index = new Map();
  indexValid = false;

  /**
   * @param {(ids: number[]) => Promise<RecordData[]>} fetchRecords records, with `columns` when the view has any
   * @param {((ids: number[]) => Promise<Record<string, Record<string, any>>>) | null} [fetchColumns] column values by id
   * @param {string[]} [computed] the type's fields whose values deltas do not carry (query fields, ADR-0070, and
   *   formulas of kind "read", ADR-0093; `rereadFields` in schema.js): a record keeps the one it has, and
   *   `columns_stale` reads the shown rows again. Row-local formulas are not listed: they come in every delta, with an
   *   explicit null when empty, and are taken like stored fields.
   * @param {string[]} [volatile] the computed fields that use today() (ADR-0093, `volatileFields` in schema.js): read
   *   again when the reader's local date changes (`rereadVolatile`)
   */
  constructor(fetchRecords, fetchColumns = null, computed = [], volatile = []) {
    super();
    this.fetchRecords = fetchRecords;
    this.fetchColumns = fetchColumns;
    this.computed = computed;
    this.volatile = volatile;
  }

  /**
   * The reader's local date changed: values of formulas with today() (ADR-0093) are old. Every held row is read again
   * by key, the shown ones now and the rest when shown, keeping its values on screen until then; nothing else is
   * fetched and the id list stays. Does nothing for a view without such fields.
   * @returns {boolean} whether rows were marked to be read again
   */
  rereadVolatile() {
    if (!this.volatile.length || !this.records.size) return false;
    for (const id of this.records.keys()) {
      this.unverified.add(id);
      // A read already on its way may have been answered with yesterday's values.
      if (this.loading.has(id)) this.dirty.add(id);
    }
    if (this.active) void this.ensure(...this.shown).catch(() => {});
    return true;
  }

  /**
   * Fills a view that has not heard from the server yet with what the browser stored (ADR-0057). The page draws it at
   * once; the subscription that follows (with `since`) brings the id list and the records changed since.
   * @param {ViewSnapshot} snapshot
   */
  hydrate(snapshot) {
    if (this.ready) return;
    this.ids = snapshot.ids.slice();
    this.indexValid = false;
    for (const r of snapshot.records) if (this.has(r.id)) this.records.set(r.id, r);
    for (const [id, v] of snapshot.columns) if (this.records.has(id)) this.columns.set(id, v);
    this.ready = true;
    this.hydrated = true;
    this.dispatchEvent(new Event(CHANGE_EVENT));
  }

  /** @param {ViewMessage} msg */
  apply(msg) {
    switch (msg.t) {
      case "view":
        this.ids = msg.ids;
        this.indexValid = false;
        this.unordered = false;
        this.hydrated = false;
        if (this.stale) {
          this.stale = false;
          this.recheck = false;
          this.epoch++;
          this.records.clear();
          this.columns.clear();
          this.staleColumns.clear();
          this.unverified.clear();
        } else if (this.recheck) {
          // Rows stay on screen and are replaced by key as they arrive: no placeholder frame.
          this.recheck = false;
          this.unverified = new Set(this.records.keys());
        }
        this.ready = true;
        this.error = null;
        // Records that left the view are dropped; the rest stay, and upserts after `since` refresh them.
        for (const id of this.records.keys()) if (!this.has(id)) this.records.delete(id);
        for (const id of this.columns.keys()) if (!this.has(id)) this.columns.delete(id);
        for (const id of this.unverified) if (!this.records.has(id)) this.unverified.delete(id);
        // After a reconnect, notices sent while offline are lost: every kept row may be stale.
        this.markColumnsStale([...this.columns.keys()]);
        // Query field values (ADR-0070) come with records only: kept rows, from before or from the browser's store,
        // are read again as they are shown.
        if (this.computed.length) for (const id of this.records.keys()) this.unverified.add(id);
        if (this.unverified.size && this.active) void this.ensure(...this.shown).catch(() => {});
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
            this.unverified.delete(c.id);
          }
        }
        break;
      case "columns_stale": {
        // Records of other types changed: every loaded row may show something else. Otherwise only these rows.
        const ids = msg.types?.length ? [...this.records.keys()] : (msg.ids ?? []).filter((id) => this.records.has(id));
        this.markColumnsStale(ids);
        // Query field values come with the records: the rows are read again, shown ones now, the rest when shown.
        if (this.computed.length && ids.length) {
          for (const id of ids) {
            this.unverified.add(id);
            // A read already on its way may predate the change: it does not count as reading the row again.
            if (this.loading.has(id)) this.dirty.add(id);
          }
          if (this.active) void this.ensure(...this.shown).catch(() => {});
        }
        return;
      }
      case "reload":
        // Too many missed changes: what is held is still this person's to see, only old. Anything else (access or
        // schema changed) may have made fields invisible: the records go with the next id list.
        if (msg.code === "catch_up" && !this.stale) this.recheck = true;
        else this.stale = true;
        return;
      case "caught_up":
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
    // A delta has no query field values (ADR-0070): the row keeps the ones it was read with until they are read again.
    // A record without them (a delta, a write's answer) is not a fresh read: the row is read again when shown.
    const complete = this.computed.every((k) => k in record.fields);
    const missing = old ? this.computed.filter((k) => !(k in record.fields) && k in old.fields) : [];
    if (old && missing.length) record = { ...record, fields: { ...record.fields, ...Object.fromEntries(missing.map((k) => [k, old.fields[k]])) } };
    if (!old || old.version <= record.version) this.records.set(record.id, record);
    if (complete) this.unverified.delete(record.id);
    else this.unverified.add(record.id);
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
   * @param {number} [page] records per request: a view read whole (the board, ADR-0073) asks for more at a time
   */
  async ensure(from, to, page = PAGE) {
    this.shown = [Math.max(0, from), to];
    void this.refreshShown().catch(() => {});
    const want = this.ids.slice(Math.max(0, from), to).filter((id) => (!this.records.has(id) || this.unverified.has(id)) && !this.loading.has(id));
    for (let i = 0; i < want.length; i += page) {
      const chunk = want.slice(i, i + page);
      for (const id of chunk) this.loading.add(id);
      const epoch = this.epoch;
      try {
        const records = await this.fetchRecords(chunk);
        if (epoch === this.epoch) {
          for (const r of records) if (this.has(r.id)) this.put(r);
          // Not sent back: not asked again on every draw. Rows marked stale meanwhile stay to be read again.
          for (const id of chunk) if (!this.dirty.has(id)) this.unverified.delete(id);
        }
      } finally {
        for (const id of chunk) this.loading.delete(id);
      }
      const again = chunk.filter((id) => this.dirty.delete(id));
      if (again.length) {
        for (const id of again) this.unverified.add(id);
        if (this.active) void this.ensure(...this.shown).catch(() => {});
      }
      this.dispatchEvent(new Event(CHANGE_EVENT));
    }
  }
}
