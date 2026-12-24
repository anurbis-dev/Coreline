// A star that adds a record to the person's favourites or takes it out (ADR-0090). It follows changes made in other
// tabs and devices, shows the save while it runs, and is not pressed twice.

import { t } from "../i18n/index.js";
import { h } from "../lib/dom.js";
import { MARKS_EVENT, loadMarks, marksEvents, starSaving, starred, toggleFavourite } from "../lib/personal-marks.js";
import { icon } from "../ui/icons.js";

/**
 * @param {{ type: string, id: number, display?: () => string | null, project?: number | null, class?: string }} rec
 *   `display`: the record's name now, for the star's optimistic entry until the server's own arrives
 * @returns {HTMLButtonElement}
 */
export function starButton(rec) {
  const button = /** @type {HTMLButtonElement} */ (
    h("button", {
      type: "button",
      class: `ct-tool ct-star${rec.class ? ` ${rec.class}` : ""}`,
      onclick: (/** @type {Event} */ e) => {
        e.stopPropagation();
        void toggleFavourite({ type: rec.type, id: rec.id, display: rec.display?.() ?? null, project: rec.project ?? null });
      },
    })
  );
  button.append(icon("star"));
  const draw = () => {
    const on = starred(rec.type, rec.id);
    const busy = starSaving(rec.type, rec.id);
    const label = t(on ? "marks.unstar" : "marks.star");
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(on));
    button.classList.toggle("ct-star--on", on);
    button.classList.toggle("ct-star--busy", busy);
    button.setAttribute("aria-busy", String(busy));
  };
  let shown = false;
  const onChange = () => {
    // A star that was on the page and was taken off stops listening the next time anything changes.
    if (button.isConnected) shown = true;
    else if (shown) {
      marksEvents.removeEventListener(MARKS_EVENT, onChange);
      return;
    }
    draw();
  };
  marksEvents.addEventListener(MARKS_EVENT, onChange);
  draw();
  void loadMarks();
  return button;
}
