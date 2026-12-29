// Timeline marks for notes on frames (ADR-0123): note records about the item on screen that hold a frame or a frame
// range get a mark (a band for a range) on the video bar's track, beside the marks Sight draws for its own notes. A
// click or tap seeks the player there; hover, focus or a tap shows the note's first words. The marks are a live view of
// the item's notes (rule 5), read through the permission-checked query and realtime paths.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { frameLabel, layoutMarks, noteFrame, previewText } from "../lib/note-frames.js";
import { realtime } from "../lib/realtime.js";

/**
 * @typedef {import("../lib/note-frames.js").FrameRoles} FrameRoles
 * @typedef {import("../lib/note-frames.js").Clock} Clock
 * @typedef {import("../lib/note-frames.js").FrameNote} FrameNote
 * @typedef {{ api: typeof api, subscribe: typeof realtime.subscribe }} Deps
 */

/** How long a tap's preview stays (ms). */
const TIP_MS = 3500;
/** The most notes one item's marks read at once. */
const LIMIT = 500;

export class NoteMarks {
  /**
   * @param {{ track: HTMLElement, roles: FrameRoles, anchor: string, body: string, item: { type: string, id: number }, clock: Clock,
   *   duration: () => number, seek: (frame: number) => void, skip?: (frame: number) => boolean, deps?: Partial<Deps> }} o
   *   `anchor`: the note link to the item; `body`: the note's text field; `skip`: frames Sight already marks
   */
  constructor(o) {
    /** @type {Deps} */
    this.deps = { api, subscribe: (q, on) => realtime.subscribe(q, on), ...(o.deps ?? {}) };
    this.o = o;
    /** @type {Map<number, FrameNote>} */
    this.notes = new Map();
    this.ticket = 0;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.tipTimer = undefined;
    this.tip = h("div", { class: "ct-note-marks__tip", role: "tooltip", hidden: true });
    this.box = h("div", { class: "ct-note-marks", role: "group", "aria-label": t("noteMarks.label") });
    // The track scrubs on pointerdown: a mark keeps the press to itself, so a tap seeks to the note, not to the finger.
    this.box.addEventListener("pointerdown", (e) => {
      if (/** @type {HTMLElement} */ (e.target).closest?.(".ct-note-mark")) e.stopPropagation();
    });
    o.track.append(this.box, this.tip);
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
        this.draw();
      }
    });
  }

  /**
   * Reads the notes of the view's id list (the first list, and after a reconnect or a dropped view).
   * @param {number[]} ids
   */
  async read(ids) {
    const ticket = ++this.ticket;
    if (!ids.length) {
      this.notes.clear();
      return this.draw();
    }
    try {
      const res = await this.deps.api("POST", "/query", { type: this.o.roles.type, filter: { field: "id", op: "in", value: ids.slice(0, LIMIT) }, limit: LIMIT });
      if (ticket !== this.ticket) return;
      this.notes.clear();
      for (const r of res?.records ?? []) this.take(r);
      this.draw();
    } catch {
      // The marks are extra: a failed read leaves the ones shown; the next list or delta brings them up to date.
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

  /** Lays the marks out again (the clip's length arrived, a note changed). */
  draw() {
    const { clock } = this.o;
    const marks = layoutMarks([...this.notes.values()], clock, this.o.duration(), this.o.skip);
    render(
      this.box,
      marks.map((m) => {
        const label = t("noteMarks.mark", { frame: frameLabel(m.frame, m.end, clock.fps), text: previewText(m.text) });
        const el = h(
          "button",
          {
            type: "button",
            class: `ct-note-mark${m.end !== null ? " ct-note-mark--range" : ""}`,
            style: `left:${m.left.toFixed(3)}%;${m.end !== null ? `width:${m.width.toFixed(3)}%;` : ""}`,
            "aria-label": label,
            "data-frame": String(m.frame),
          },
          h("i", { "aria-hidden": "true" }),
        );
        el.addEventListener("click", () => {
          this.o.seek(m.frame);
          this.showTip(el, label, true);
        });
        el.addEventListener("pointerenter", (e) => {
          if (/** @type {PointerEvent} */ (e).pointerType !== "touch") this.showTip(el, label, false);
        });
        el.addEventListener("pointerleave", () => this.hideTip());
        el.addEventListener("focus", () => this.showTip(el, label, false));
        el.addEventListener("blur", () => this.hideTip());
        return el;
      }),
    );
  }

  /**
   * The preview above a mark: kept inside the track, gone after a while when it came from a tap.
   * @param {HTMLElement} el
   * @param {string} text
   * @param {boolean} timed
   */
  showTip(el, text, timed) {
    clearTimeout(this.tipTimer);
    this.tip.textContent = text;
    this.tip.hidden = false;
    const left = Number.parseFloat(el.style.left) || 0;
    // Near the ends the preview leans inwards, so a phone's edge never cuts it.
    this.tip.style.left = `${left}%`;
    this.tip.dataset.edge = left < 20 ? "start" : left > 80 ? "end" : "";
    if (timed) this.tipTimer = setTimeout(() => this.hideTip(), TIP_MS);
  }

  hideTip() {
    clearTimeout(this.tipTimer);
    this.tip.hidden = true;
  }

  destroy() {
    this.ticket++;
    this.stop();
    clearTimeout(this.tipTimer);
    this.box.remove();
    this.tip.remove();
  }
}
