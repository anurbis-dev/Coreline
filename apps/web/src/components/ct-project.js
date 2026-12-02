// Entering a project: opens the first tab of the project bar (ADR-0045), the studio's `ui.projectNav` order, until the
// project overview page exists (stage 7). The bar above takes it from there; its settings button leads
// administrators to the project's settings in the admin panel.

import { t } from "../i18n/index.js";
import { errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { navigate } from "../lib/router.js";
import { notesOf } from "../lib/notes.js";
import { landingType } from "../lib/project-nav.js";
import { loadSchema } from "../lib/schema.js";
import { loadUiSettings, projectNavOf } from "../lib/ui-settings.js";
import { currentUser } from "../lib/session.js";

export class CtProject extends HTMLElement {
  /** @type {{ project?: string }} */
  params = {};

  connectedCallback() {
    const id = Number(this.params.project);
    render(this, h("p", { class: "ct-muted" }, t("app.loading")));
    Promise.all([loadSchema(id), loadUiSettings()]).then(
      ([schema, ui]) => {
        if (!this.isConnected) return;
        const first = landingType(schema.entityTypes, projectNavOf(ui));
        const notes = notesOf(schema);
        if (first) navigate(notes && first === notes.type.key ? `/projects/${id}/notes` : `/projects/${id}/${first}`, { replace: true });
        else
          render(
            this,
            h("p", { class: "ct-muted" }, t("project.noTypes")),
            // With nothing switched on, the way to switch something on.
            currentUser()?.isAdmin ? h("p", { class: "ct-project__actions" }, h("a", { class: "ct-button", href: `/admin/projects/${id}` }, t("admin.projectSettings"))) : null,
          );
      },
      (e) => render(this, h("p", { class: "ct-form__error", role: "alert" }, t(errorMessageKey(e)))),
    );
  }
}
