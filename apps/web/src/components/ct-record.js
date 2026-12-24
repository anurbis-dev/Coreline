// A record's own page: /projects/:project/:type/:id and /data/:type/:id. Escape goes back to where the person came from.

import { t } from "../i18n/index.js";
import { errorMessageKey } from "../lib/api.js";
import { refuseStrayDrop } from "../lib/file-drop.js";
import { h, render } from "../lib/dom.js";
import { goBack } from "../lib/router.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { createRecordView } from "./entity/record-view.js";

export class CtRecord extends HTMLElement {
  /** @type {{ project?: string, type?: string, id?: string }} */
  params = {};

  onKey = (/** @type {KeyboardEvent} */ e) => {
    if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
    const target = /** @type {Element} */ (e.target);
    if (target.closest?.("input, textarea, select")) return;
    goBack(this.params.project ? `/projects/${this.params.project}/${this.params.type}` : `/data/${this.params.type}`);
  };

  connectedCallback() {
    const projectId = this.params.project ? Number(this.params.project) : null;
    const id = Number(this.params.id);
    window.addEventListener("keydown", this.onKey);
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
        const view = createRecordView();
        // The record's own page keeps its scroll position for Back, Forward and reload (ADR-0057).
        view.keepsScroll = true;
        view.setRecord({ schema, type, id, projectId, chosen: true });
        render(this, view);
      },
      (e) => render(this, h("p", { class: "ct-form__error", role: "alert" }, t(errorMessageKey(e)))),
    );
  }

  disconnectedCallback() {
    window.removeEventListener("keydown", this.onKey);
    this.removeEventListener("dragover", refuseStrayDrop);
    this.removeEventListener("drop", refuseStrayDrop);
  }
}
