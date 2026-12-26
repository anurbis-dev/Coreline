// A record's own page: /projects/:project/:type/:id and /data/:type/:id. Escape goes back to where the person came from.

import { t } from "../i18n/index.js";
import { errorMessageKey } from "../lib/api.js";
import { refuseStrayDrop } from "../lib/file-drop.js";
import { h, render } from "../lib/dom.js";
import { goBack } from "../lib/router.js";
import { QUERY_DRILL_EVENT, drillKind, sameDrill } from "../lib/query-drill.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { splitResizer } from "../ui/split.js";
import { QueryRecords, openLatest } from "./entity/query-records.js";
import { createRecordView } from "./entity/record-view.js";

/** Below this width the records behind a value open in the phone sheet instead of beside the record. */
const PHONE = "(max-width: 40rem)";

export class CtRecord extends HTMLElement {
  /** @type {{ project?: string, type?: string, id?: string }} */
  params = {};
  phone = matchMedia(PHONE);
  /** The page: the record, and beside it on a desktop the records behind a query field's value (ADR-0104). */
  page = h("div", { class: "ct-record-page" });
  /** @type {QueryRecords | null} */
  drillPane = null;
  /** Width of the records list, while the page is open. */
  drillWidth = 400;
  /** @type {HTMLElement | null} */
  drillResizer = null;

  /** A query field's value clicked on the record: its records dock at the right on a desktop. */
  onDrill = (/** @type {Event} */ e) => {
    const detail = /** @type {CustomEvent<{ record: import("../lib/live-view.js").RecordData, field: import("../lib/schema.js").Field }>} */ (e).detail;
    if (this.phone.matches || !detail || !this.schema) return;
    e.preventDefault();
    const target = { schema: this.schema, projectId: this.params.project ? Number(this.params.project) : null, record: detail.record, field: detail.field };
    // Latest of a field opens the record its value comes from, as everywhere.
    if (drillKind(detail.field) === "record") return void openLatest(target);
    let pane = this.drillPane;
    if (pane && pane.target && sameDrill({ source: pane.target.record, field: pane.target.field.key }, { source: detail.record, field: detail.field.key })) return;
    if (!pane) {
      pane = new QueryRecords({ docked: true, onClose: () => this.closeDrill() });
      this.drillPane = pane;
      pane.el.classList.add("ct-page__drill");
      pane.el.style.width = `${this.drillWidth}px`;
      const el = pane.el;
      this.drillResizer = splitResizer({
        label: t("grid.resizePanel"),
        invert: true,
        get: () => this.drillWidth,
        set: (w) => {
          this.drillWidth = w;
          el.style.width = `${w}px`;
        },
        done: () => {},
        min: 260,
        max: 680,
      });
      this.page.append(this.drillResizer, el);
    }
    pane.show(target);
  };
  /** The phone layout has no room beside the record: an open list closes (a click opens it in the sheet). */
  onLayout = () => {
    if (this.phone.matches) this.closeDrill();
  };
  /** @type {import("../lib/schema.js").Schema | null} */
  schema = null;

  onKey = (/** @type {KeyboardEvent} */ e) => {
    if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
    const target = /** @type {Element} */ (e.target);
    if (target.closest?.("input, textarea, select")) return;
    // An open records list closes first; the next Escape leaves the page.
    if (this.drillPane) {
      e.preventDefault();
      this.closeDrill();
      return;
    }
    goBack(this.params.project ? `/projects/${this.params.project}/${this.params.type}` : `/data/${this.params.type}`);
  };

  connectedCallback() {
    const projectId = this.params.project ? Number(this.params.project) : null;
    const id = Number(this.params.id);
    window.addEventListener("keydown", this.onKey);
    this.addEventListener(QUERY_DRILL_EVENT, this.onDrill);
    this.phone.addEventListener("change", this.onLayout);
    // The thumbnail takes a dropped file; one dropped beside it must not open in the tab instead of the app.
    this.addEventListener("dragover", refuseStrayDrop);
    this.addEventListener("drop", refuseStrayDrop);
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    loadSchema(projectId).then(
      (schema) => {
        if (!this.isConnected) return;
        const type = entityType(schema, this.params.type ?? "");
        if (!type || !Number.isInteger(id)) {
          render(this, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("notFound.title")), h("p", {}, h("a", { href: "/" }, t("notFound.back"))));
          return;
        }
        document.title = `${type.label} · ${t("app.name")}`;
        this.schema = schema;
        const view = createRecordView();
        // The record's own page keeps its scroll position for Back, Forward and reload (ADR-0057).
        view.keepsScroll = true;
        view.setRecord({ schema, type, id, projectId, chosen: true });
        render(this.page, view);
        render(this, this.page);
      },
      (e) => render(this, h("p", { class: "ct-form__error", role: "alert" }, t(errorMessageKey(e)))),
    );
  }

  /** Closes the records list beside the record. */
  closeDrill() {
    this.drillPane?.dispose();
    this.drillPane?.el.remove();
    this.drillResizer?.remove();
    this.drillPane = null;
    this.drillResizer = null;
  }

  disconnectedCallback() {
    window.removeEventListener("keydown", this.onKey);
    this.removeEventListener(QUERY_DRILL_EVENT, this.onDrill);
    this.phone.removeEventListener("change", this.onLayout);
    this.closeDrill();
    this.removeEventListener("dragover", refuseStrayDrop);
    this.removeEventListener("drop", refuseStrayDrop);
  }
}
