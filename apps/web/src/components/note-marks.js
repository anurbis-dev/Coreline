// Timeline marks for notes on frames (ADR-0123): note records about the item on screen that hold a frame or a frame
// range get a mark (a band for a range) on the video bar's track, beside the marks Sight draws for its own notes. A
// click or tap seeks the player there; hover, focus or a tap shows the note's first words. The marks are a live view of
// the item's notes (rule 5), read through the permission-checked query and realtime paths.

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";
import { FrameNotes } from "../lib/frame-notes.js";
import { frameLabel, groupMarks, layoutMarks, previewText } from "../lib/note-frames.js";

/**
 * @typedef {import("../lib/note-frames.js").FrameRoles} FrameRoles
 * @typedef {import("../lib/note-frames.js").Clock} Clock
 * @typedef {import("../lib/frame-notes.js").Deps} Deps
 */

/** How long a tap's preview stays (ms). */
const TIP_MS = 3500;
/** Marks closer than this (px) share one press target: a finger's width on touch screens. */
const NEAR_PX = { fine: 14, coarse: 32 };

export class NoteMarks {
  /**
   * @param {{ track: HTMLElement, roles: FrameRoles, anchor: string, body: string, item: { type: string, id: number }, clock: Clock,
   *   duration: () => number, seek: (frame: number) => void, skip?: (frame: number) => boolean, deps?: Partial<Deps> }} o
   *   `anchor`: the note link to the item; `body`: the note's text field; `skip`: frames Sight already marks
   */
  constructor(o) {
    this.o = o;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.tipTimer = undefined;
    this.tip = h("div", { class: "ct-note-marks__tip", role: "tooltip", hidden: true });
    this.box = h("div", { class: "ct-note-marks", role: "group", "aria-label": t("noteMarks.label") });
    // The track scrubs on pointerdown: a mark keeps the press to itself, so a tap seeks to the note, not to the finger.
    this.box.addEventListener("pointerdown", (e) => {
      if (/** @type {HTMLElement} */ (e.target).closest?.(".ct-note-mark")) e.stopPropagation();
    });
    o.track.append(this.box, this.tip);
    // Grouping depends on the track's width (a phone turned, a panel opened).
    this.resize = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.draw()) : null;
    this.resize?.observe(o.track);
    this.view = new FrameNotes({ roles: o.roles, anchor: o.anchor, body: o.body, item: o.item, onChange: () => this.draw(), ...(o.deps ? { deps: o.deps } : {}) });
  }

  /** Lays the marks out again (the clip's length arrived, a note changed, the track was resized). */
  draw() {
    const { clock } = this.o;
    const marks = layoutMarks(this.view.list(), clock, this.o.duration(), this.o.skip);
    const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
    const groups = groupMarks(marks, this.o.track.clientWidth ?? 0, coarse ? NEAR_PX.coarse : NEAR_PX.fine);
    const labelOf = (/** @type {import("../lib/note-frames.js").Mark} */ m) => t("noteMarks.mark", { frame: frameLabel(m.frame, m.end, clock.fps), text: previewText(m.text) });
    render(
      this.box,
      groups.map((g) => {
        const first = /** @type {import("../lib/note-frames.js").Mark} */ (g.marks[0]);
        const many = g.marks.length > 1;
        // A group: each press goes to its next note; its preview names that note and its place in the group.
        let at = 0;
        const label = many ? t("noteMarks.group", { n: g.marks.length, first: labelOf(first) }) : labelOf(first);
        const el = h(
          "button",
          {
            type: "button",
            class: `ct-note-mark${first.end !== null ? " ct-note-mark--range" : ""}${many ? " ct-note-mark--group" : ""}`,
            style: `left:${g.left.toFixed(3)}%;${first.end !== null ? `width:${g.width.toFixed(3)}%;` : ""}`,
            "aria-label": label,
            "data-frame": String(first.frame),
          },
          h("i", { "aria-hidden": "true" }),
          many ? h("b", { "aria-hidden": "true" }, String(g.marks.length)) : null,
        );
        el.addEventListener("click", () => {
          const m = /** @type {import("../lib/note-frames.js").Mark} */ (g.marks[at % g.marks.length]);
          at++;
          this.o.seek(m.frame);
          this.showTip(el, many ? t("noteMarks.ofGroup", { i: g.marks.indexOf(m) + 1, n: g.marks.length, mark: labelOf(m) }) : label, true);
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
    this.view.destroy();
    this.resize?.disconnect();
    clearTimeout(this.tipTimer);
    this.box.remove();
    this.tip.remove();
  }
}
