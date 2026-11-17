// A project's start page: the entity types switched on in it, each opening its grid; administrators also get
// the way to the project's settings.

import { t } from "../i18n/index.js";
import { errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { notesOf } from "../lib/notes.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";

export class CtProject extends HTMLElement {
  /** @type {{ project?: string }} */
  params = {};

  connectedCallback() {
    const id = Number(this.params.project);
    render(this, h("p", { class: "ct-muted" }, t("app.loading")));
    loadSchema(id).then(
      (schema) => {
        if (!this.isConnected) return;
        links.setTypes(schema.entityTypes);
        const title = h("h1", { class: "ct-page-title", tabindex: "-1" }, links.name({ type: "project", id }) ?? t("grid.project"));
        // The name may arrive a moment later from the link name cache.
        links.addEventListener(
          NAMES_EVENT,
          () => {
            title.textContent = links.name({ type: "project", id }) ?? title.textContent;
            document.title = `${title.textContent} · ${t("app.name")}`;
          },
          { once: true },
        );
        document.title = `${title.textContent} · ${t("app.name")}`;
        const types = schema.entityTypes.filter((x) => x.projectScoped && x.enabled !== false);
        render(
          this,
          title,
          h(
            "p",
            { class: "ct-project__actions" },
            notesOf(schema) ? h("a", { class: "ct-button ct-button--primary", href: `/projects/${id}/notes` }, t("notes.title")) : null,
            currentUser()?.isAdmin ? h("a", { class: "ct-button", href: `/admin/projects/${id}` }, t("admin.projectSettings")) : null,
          ),
          h("h2", { class: "ct-section-title" }, t("project.data")),
          h(
            "ul",
            { class: "ct-list" },
            types.map((x) => h("li", { class: "ct-list__item ct-list__item--link" }, h("a", { href: `/projects/${id}/${x.key}` }, x.labelPlural))),
          ),
        );
      },
      (e) => render(this, h("p", { class: "ct-grid__message", role: "alert" }, t(errorMessageKey(e)))),
    );
  }
}
