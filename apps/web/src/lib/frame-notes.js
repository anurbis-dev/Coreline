// The notes on frames of one item (ADR-0123): a live view of the note records about it that hold a frame or a frame
// range, read through the permission-checked query and realtime paths (rule 3, rule 5). The review screen's timeline
// marks (components/note-marks.js) and the version compare's host marks (lib/compare-note-marks.js) both draw it.

import { api } from "./api.js";
import { noteFrame } from "./note-frames.js";
import { realtime } from "./realtime.js";

/**
 * @typedef {import("./note-frames.js").FrameRoles} FrameRoles
 * @typedef {import("./note-frames.js").FrameNote} FrameNote
 * @typedef {{ api: typeof api, subscribe: typeof realtime.subscribe }} Deps
 */

/** The most notes one item's view reads at once. */
export const LIMIT = 500;

export class FrameNotes {
  /**
   * @param {{ roles: FrameRoles, anchor: string, body: string, item: { type: string, id: number }, onChange: () => void, deps?: Partial<Deps> }} o
   *   `anchor`: the note link to the item; `body`: the note's text field; `onChange`: the set changed
   */
  constructor(o) {
    /** @type {Deps} */
    this.deps = { api, subscribe: (q, on) => realtime.subscribe(q, on), ...(o.deps ?? {}) };
    this.o = o;
    /** @type {Map<number, FrameNote>} */
    this.notes = new Map();
    this.ticket = 0;
    const roles = o.roles;
    /** @type {any} */
    this.filter = {
      and: [
        { field: o.anchor, op: "is", value: { type: o.item.type, id: o.item.id } },
        { field: /** @type {string} */ (roles.frame), op: "is_not_null" },
      ],
    };
    this.stop = this.deps.subscribe({ type: roles.type, filter: this.filter }, (msg) => {
      if (msg.t === "view") void this.read(msg.ids);
      else if (msg.t === "delta") {
        for (const c of msg.changes) {
          if (c.op === "remove" || c.record?.deleted) this.notes.delete(c.id);
          else this.take(c.record);
        }
        this.o.onChange();
      }
    });
  }

  /** The notes, in no particular order. @returns {FrameNote[]} */
  list() {
    return [...this.notes.values()];
  }

  /**
   * Reads the notes of the view's id list (the first list, and after a reconnect or a dropped view).
   * @param {number[]} ids
   */
  async read(ids) {
    const ticket = ++this.ticket;
    if (!ids.length) {
      this.notes.clear();
      return this.o.onChange();
    }
    try {
      const res = await this.deps.api("POST", "/query", { type: this.o.roles.type, filter: { field: "id", op: "in", value: ids.slice(0, LIMIT) }, limit: LIMIT });
      if (ticket !== this.ticket) return;
      this.notes.clear();
      for (const r of res?.records ?? []) this.take(r);
      this.o.onChange();
    } catch {
      // The notes are extra: a failed read leaves the ones shown; the next list or delta brings them up to date.
    }
  }

  /** @param {{ id: number, fields?: Record<string, unknown> }} rec */
  take(rec) {
    const f = noteFrame(this.o.roles, rec);
    if (!f || f.frame === null) {
      this.notes.delete(rec.id);
      return;
    }
    this.notes.set(rec.id, { id: rec.id, frame: f.frame, end: f.end, text: String(rec.fields?.[this.o.body] ?? "") });
  }

  destroy() {
    this.ticket++;
    this.stop();
  }
}
