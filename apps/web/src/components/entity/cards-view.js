// Thumbnails view of an entity page: windowed cards with a chosen set of fields.

import { t } from "../../i18n/index.js";
import { h, render } from "../../lib/dom.js";
import { usedFields } from "../../lib/project-settings.js";
import { THUMBNAIL_KEY } from "../../lib/thumbnails.js";
import { fieldText, fieldView } from "../../ui/fields.js";
import { Windowed } from "./windowed.js";

/** @typedef {import("../ct-grid.js").CtGrid} Page */

const MIN_CARD = 190;
const GAP = 12;
/** The picture and padding; each field adds a line. */
const CARD_BASE = 150;
const LINE = 24;

export class CardsView {
  chooser = h("div", { class: "ct-cards__chooser" });

  /** @param {Page} page */
  constructor(page) {
    this.page = page;
    this.win = new Windowed({
      count: () => page.flatCount(),
      height: () => this.cardHeight() + GAP,
      perRow: () => this.perRow(),
      draw: (first, last) => this.drawCards(first, last),
      empty: () => (page.view?.ready ? h("p", { class: "ct-table__empty ct-muted" }, t("grid.empty")) : null),
      drawn: (first, last) => page.rowsDrawn(first, last),
    });
    this.win.scroller.classList.add("ct-cards");
    this.el = h("div", { class: "ct-cards__box" }, this.chooser, this.win.scroller);
    this.win.rows.addEventListener("click", (e) => {
      const target = /** @type {Element} */ (e.target);
      if (target.closest("a, button, input")) return;
      const card = /** @type {HTMLElement | null} */ (target.closest("[data-id]"));
      if (card) page.onRowClick(Number(card.dataset.id), /** @type {MouseEvent} */ (e));
    });
  }

  /** @returns {import("../../lib/schema.js").Field[]} */
  fields() {
    const { page } = this;
    return (page.config?.cardFields ?? []).map((k) => page.fieldOf(k)).filter((f) => f !== undefined);
  }

  /** @returns {number} */
  cardHeight() {
    return CARD_BASE + this.fields().length * LINE;
  }

  /** @returns {number} */
  perRow() {
    const width = this.win.scroller.clientWidth - 2 * GAP;
    return Math.max(1, Math.floor((width + GAP) / (MIN_CARD + GAP)));
  }

  drawHead() {
    const { page } = this;
    const type = page.type;
    if (!type || !page.config) return;
    const config = page.config;
    const options = usedFields(type.fields).filter((f) => !f.builtin && f.key !== type.displayField && !["longtext", "file", "image"].includes(f.type));
    render(
      this.chooser,
      h("span", { class: "ct-cards__chooser-label" }, t("grid.cardFields")),
      options.map((f) =>
        h(
          "button",
          {
            type: "button",
            class: `ct-toggle-chip${config.cardFields.includes(f.key) ? " ct-toggle-chip--on" : ""}`,
            "aria-pressed": String(config.cardFields.includes(f.key)),
            onclick: () => {
              config.cardFields = config.cardFields.includes(f.key) ? config.cardFields.filter((k) => k !== f.key) : [...config.cardFields, f.key];
              page.saveConfig();
              this.drawHead();
              this.win.schedule();
            },
          },
          f.label,
        ),
      ),
    );
    this.win.scroller.style.setProperty("--ct-cards-per-row", String(this.perRow()));
    this.win.scroller.style.setProperty("--ct-card-height", `${this.cardHeight()}px`);
  }

  /** @param {number} first @param {number} last */
  drawCards(first, last) {
    const { page } = this;
    this.win.scroller.style.setProperty("--ct-cards-per-row", String(this.perRow()));
    const fields = this.fields();
    // The record whose query field value the right pane lists (ADR-0104).
    const drill = page.drillSource;
    const out = [];
    for (let i = first; i < last; i++) {
      const id = page.flatIdAt(i);
      const drillField = drill?.id === id ? drill.field : null;
      const record = page.view?.records.get(id);
      const title = page.type?.displayField ? page.fieldOf(page.type.displayField) : undefined;
      out.push(
        h(
          "article",
          { class: `ct-card-item${page.selected.has(id) ? " ct-card-item--selected" : ""}${drillField !== null ? " ct-card-item--drill" : ""}`, "data-id": id, "data-hl": record ? (page.marksFor(record).row?.color ?? null) : null, "aria-current": drillField !== null ? "true" : null },
          page.thumbs.draw(id, page.view?.columns.get(id)?.[THUMBNAIL_KEY], "ct-card-item__thumb"),
          record
            ? [
                h("a", { class: "ct-table__title ct-card-item__title", href: page.titleHref(record) }, title ? fieldText(page.schema, title, record.fields[title.key]) || `#${id}` : `#${id}`),
                fields.map((f) => h("div", { class: `ct-card-item__line${drillField === f.key ? " ct-card-item__line--drill" : ""}`, title: f.label }, fieldView(f, record, page.fieldCtx))),
              ].flat()
            : h("span", { class: "ct-table__placeholder" }),
        ),
      );
    }
    return out;
  }
}
