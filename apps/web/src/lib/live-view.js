// A realtime view's rows: the ordered ids and the records fetched so far, both changed only by key (ADR-0026).

/**
 * @typedef {{ type: string, id: number, version: number, projectId: number | null, fields: Record<string, any> }} RecordData
 * @typedef {import("./realtime.js").ViewMessage} ViewMessage
 */

/** Fired after the ids or any record changed. */
export const CHANGE_EVENT = "change";
/** How many records one request fetches. */
export const PAGE = 200;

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
  /** @type {Map<number, number>} id → position, rebuilt lazily */
  index = new Map();
  indexValid = false;

  /** @param {(ids: number[]) => Promise<RecordData[]>} fetchRecords */
  constructor(fetchRecords) {
    super();
    this.fetchRecords = fetchRecords;
  }

  /** @param {ViewMessage} msg */
  apply(msg) {
    switch (msg.t) {
      case "view":
        this.ids = msg.ids;
        this.indexValid = false;
        this.ready = true;
        this.error = null;
        // Records that left the view are dropped; the rest stay, and upserts after `since` refresh them.
        for (const id of this.records.keys()) if (!this.has(id)) this.records.delete(id);
        break;
      case "delta":
        for (const c of msg.changes) {
          if (c.op === "upsert") {
            this.put(c.record);
            if (!this.has(c.id)) {
              // A new row goes to the end until the view is subscribed again (ADR-0026).
              this.ids.push(c.id);
              this.index.set(c.id, this.ids.length - 1);
            }
          } else if (this.has(c.id)) {
            this.ids.splice(this.position(c.id), 1);
            this.indexValid = false;
            this.records.delete(c.id);
          }
        }
        break;
      case "reload":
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
    const want = this.ids.slice(Math.max(0, from), to).filter((id) => !this.records.has(id) && !this.loading.has(id));
    for (let i = 0; i < want.length; i += PAGE) {
      const chunk = want.slice(i, i + PAGE);
      for (const id of chunk) this.loading.add(id);
      try {
        const records = await this.fetchRecords(chunk);
        for (const r of records) if (this.has(r.id)) this.put(r);
      } finally {
        for (const id of chunk) this.loading.delete(id);
      }
      this.dispatchEvent(new Event(CHANGE_EVENT));
    }
  }
}
