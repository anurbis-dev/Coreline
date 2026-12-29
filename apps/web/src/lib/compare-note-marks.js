// Notes on frames in the version compare (ADR-0123): the note records about each layer's record that hold a
// frame or a frame range become Sight's host marks on the compare's shared timeline (compare.js `setHostMarks`), one
// lane per layer. Each layer's notes are the same live view the review screen's marks draw (lib/frame-notes.js: the
// permission-checked query and realtime paths, deltas). Frames are source frames: a layer's clip time is
// (frame − the record's first frame) / the file's frame rate. Notes Sight already marks (its own notes, whose mirrored
// records sit on the same frame) are left out, as on the review screen.

import { t } from "../i18n/index.js";
import { FrameNotes } from "./frame-notes.js";
import { frameLabel, frameOfTime, previewText, startFrameOf } from "./note-frames.js";
import { parseAssetId } from "./review-store.js";

/**
 * @typedef {import("./note-frames.js").FrameRoles} FrameRoles
 * @typedef {import("./note-frames.js").FrameNote} FrameNote
 * @typedef {import("./note-frames.js").Clock} Clock
 * @typedef {import("./frame-notes.js").Deps} Deps
 * @typedef {{ aid: string, clock: Clock, duration: number, notes: FrameNote[], sightFrames: Set<number> }} Lane
 * @typedef {{ id: number, t: number, tEnd?: number, label: string, lane: string, note: FrameNote, fps: number }} HostMark
 */

/**
 * The source frames of Sight's own notes in a review's rows (`ctx.t`, seconds): their mirrored records are not marked
 * a second time.
 * @param {readonly any[]} rows
 * @param {Clock} clock
 * @returns {Set<number>}
 */
export function sightNoteFrames(rows, clock) {
  const out = new Set();
  for (const r of rows) {
    if (r?.kind !== "note" || r.deleted_at != null) continue;
    const f = frameOfTime(Number(r.data?.ctx?.t), clock);
    if (f !== null) out.add(f);
  }
  return out;
}

/**
 * The marking of a note as the compare's tooltip and Coreline's preview show it: frame, timecode and first words.
 * @param {FrameNote} n
 * @param {number} fps
 */
export const noteMarkLabel = (n, fps) => t("noteMarks.mark", { frame: frameLabel(n.frame, n.end, fps), text: previewText(n.text) });

/**
 * compare.js host marks for the layers' notes: clip-local seconds on each layer's lane, a range as `t`..`tEnd`. Notes
 * wholly before a clip's first frame or after its end are left out, and single frames Sight already marks.
 * @param {Lane[]} lanes
 * @returns {HostMark[]}
 */
export function hostMarksOf(lanes) {
  /** @type {HostMark[]} */
  const out = [];
  for (const lane of lanes) {
    const { clock } = lane;
    if (!(clock.fps > 0)) continue;
    const last = lane.duration > 0 ? lane.duration + 1 / clock.fps : Infinity;
    for (const n of lane.notes) {
      const a = (n.frame - clock.start) / clock.fps;
      const b = n.end === null ? a : (n.end - clock.start) / clock.fps;
      if (b < 0 || a > last) continue;
      if (n.end === null && lane.sightFrames.has(n.frame)) continue;
      /** @type {HostMark} */
      const m = { id: n.id, t: Math.max(0, a), label: noteMarkLabel(n, clock.fps), lane: lane.aid, note: n, fps: clock.fps };
      if (n.end !== null && b > m.t) m.tEnd = b;
      out.push(m);
    }
  }
  return out.sort((x, y) => x.t - y.t || x.id - y.id);
}

/**
 * Keeps a compare's host marks up to date: one live view of notes per layer, added and dropped as the layers change.
 */
export class CompareNoteMarks {
  /**
   * @param {{
   *   setHostMarks: (marks: HostMark[]) => void,
   *   roles: FrameRoles,
   *   body: string,
   *   anchorOf: (type: string) => string | null,
   *   fileOf: (aid: string) => any,
   *   rowsOf: (aid: string) => readonly any[],
   *   records?: Map<string, any>,
   *   api: Deps["api"],
   *   deps?: Partial<Deps>,
   * }} o `anchorOf`: the note link to records of a type (null: their notes are not marked); `fileOf` / `rowsOf`: a
   *   layer's file (its frame rate and length) and its review rows as last read; `records`: records already read, by
   *   `type/id` (their first frames are not read again)
   */
  constructor(o) {
    this.o = o;
    /** @type {Map<string, { view: FrameNotes, start: number | null }>} */
    this.lanes = new Map();
    /** @type {Map<string, any>} */
    this.records = o.records ?? new Map();
    this.closed = false;
    this.queued = false;
  }

  /**
   * Follows the compare's layers: a view for each new one, the view of each removed one ended.
   * @param {readonly string[]} ids the compare's layer ids (Coreline review asset ids)
   */
  sync(ids) {
    if (this.closed) return;
    const want = new Set(ids);
    let changed = false;
    for (const [aid, lane] of this.lanes) {
      if (want.has(aid)) continue;
      lane.view.destroy();
      this.lanes.delete(aid);
      changed = true;
    }
    /** @type {{ type: string, id: number }[]} */
    const unread = [];
    for (const aid of want) {
      if (this.lanes.has(aid)) continue;
      const ref = parseAssetId(aid);
      const anchor = ref ? this.o.anchorOf(ref.type) : null;
      if (!ref || !anchor) continue;
      const view = new FrameNotes({ roles: this.o.roles, anchor, body: this.o.body, item: { type: ref.type, id: ref.id }, onChange: () => this.paint(), deps: { api: this.o.api, ...(this.o.deps ?? {}) } });
      const lane = { view, start: /** @type {number | null} */ (null) };
      this.lanes.set(aid, lane);
      // The first frame is a field of the layer's record: 0 when its type names none.
      if (!this.o.roles.startFrame?.[ref.type]) lane.start = 0;
      else if (this.records.has(`${ref.type}/${ref.id}`)) lane.start = startFrameOf(this.o.roles, this.records.get(`${ref.type}/${ref.id}`));
      else unread.push(ref);
      changed = true;
    }
    if (unread.length) void this.readStarts(unread);
    if (changed) this.paint();
  }

  /**
   * Reads the records of layers whose first frame is not known yet, one query per type. A record that cannot be read
   * starts at 0, as on the review screen.
   * @param {{ type: string, id: number }[]} refs
   */
  async readStarts(refs) {
    /** @type {Map<string, number[]>} */
    const byType = new Map();
    for (const r of refs) byType.set(r.type, [...(byType.get(r.type) ?? []), r.id]);
    await Promise.all(
      [...byType].map(async ([type, ids]) => {
        try {
          const res = await this.o.api("POST", "/query", { type, filter: { field: "id", op: "in", value: ids }, limit: ids.length });
          for (const rec of res?.records ?? []) this.records.set(`${type}/${rec.id}`, { ...rec, type });
        } catch {
          // Left at 0 below.
        }
      }),
    );
    if (this.closed) return;
    for (const r of refs) {
      for (const [aid, lane] of this.lanes) {
        const ref = parseAssetId(aid);
        if (lane.start === null && ref && ref.type === r.type && ref.id === r.id) lane.start = startFrameOf(this.o.roles, this.records.get(`${r.type}/${r.id}`) ?? null);
      }
    }
    this.paint();
  }

  /** Sends the marks again (a note, a layer, a frame rate or Sight's own notes changed), once per task. */
  paint() {
    if (this.closed || this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (!this.closed) this.o.setHostMarks(this.marks());
    });
  }

  /** The host marks of every layer now. */
  marks() {
    /** @type {Lane[]} */
    const lanes = [];
    for (const [aid, lane] of this.lanes) {
      if (lane.start === null) continue;
      const file = this.o.fileOf(aid);
      const fps = Number(file?.fps) || 0;
      if (!(fps > 0)) continue;
      const clock = { start: lane.start, fps };
      lanes.push({ aid, clock, duration: Number(file?.duration) || 0, notes: lane.view.list(), sightFrames: sightNoteFrames(this.o.rowsOf(aid), clock) });
    }
    return hostMarksOf(lanes);
  }

  /** Ends every view and clears the marks. */
  destroy() {
    if (this.closed) return;
    this.closed = true;
    for (const lane of this.lanes.values()) lane.view.destroy();
    this.lanes.clear();
    this.o.setHostMarks([]);
  }
}
