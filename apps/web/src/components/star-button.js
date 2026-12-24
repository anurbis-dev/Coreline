// A star that adds a record to the person's favourites or takes it out (ADR-0090). It follows changes made in other
// tabs and devices while it is on the page, shows the save while it runs, and is not pressed twice.

import { t } from "../i18n/index.js";
import { h } from "../lib/dom.js";
import { MARKS_EVENT, loadMarks, marksEvents, starSaving, starred, toggleFavourite } from "../lib/personal-marks.js";
import { icon } from "../ui/icons.js";

/**
 * @typedef {{ type: string, id: number, display?: () => string | null, project?: number | null }} StarTarget
 *   `display`: the record's name now, for the star's optimistic entry until the server's own arrives
 */

export class CtStar extends HTMLElement {
  /** @type {StarTarget | null} */
  target = null;
  button = /** @type {HTMLButtonElement} */ (
    h("button", {
      type: "button",
      class: "ct-tool ct-star",
      onclick: (/** @type {Event} */ e) => {
        e.stopPropagation();
        const rec = this.target;
        if (rec) void toggleFavourite({ type: rec.type, id: rec.id, display: rec.display?.() ?? null, project: rec.project ?? null });
      },
    })
  );
  onChange = () => this.draw();

  constructor() {
    super();
    this.button.append(icon("star"));
  }

  connectedCallback() {
    if (!this.button.isConnected) this.append(this.button);
    marksEvents.addEventListener(MARKS_EVENT, this.onChange);
    this.draw();
    void loadMarks();
  }

  disconnectedCallback() {
    marksEvents.removeEventListener(MARKS_EVENT, this.onChange);
  }

  draw() {
    const rec = this.target;
    if (!rec) return;
    const on = starred(rec.type, rec.id);
    const busy = starSaving(rec.type, rec.id);
    const label = t(on ? "marks.unstar" : "marks.star");
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
    this.button.setAttribute("aria-pressed", String(on));
    this.button.classList.toggle("ct-star--on", on);
    this.button.classList.toggle("ct-star--busy", busy);
    this.button.setAttribute("aria-busy", String(busy));
  }
}

/**
 * @param {StarTarget} rec
 * @returns {CtStar}
 */
export function starButton(rec) {
  const el = /** @type {CtStar} */ (document.createElement("ct-star"));
  el.target = rec;
  el.draw();
  return el;
}
