// Entering a project: opens its first entity type. The project bar above takes it from there.

import { t } from "../i18n/index.js";
import { errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { navigate } from "../lib/router.js";
import { loadSchema } from "../lib/schema.js";

export class CtProject extends HTMLElement {
  /** @type {{ project?: string }} */
  params = {};

  connectedCallback() {
    const id = Number(this.params.project);
    render(this, h("p", { class: "ct-muted" }, t("app.loading")));
    loadSchema(id).then(
      (schema) => {
        if (!this.isConnected) return;
        const first = schema.entityTypes.find((x) => x.projectScoped && x.enabled !== false);
        if (first) navigate(`/projects/${id}/${first.key}`, { replace: true });
        else render(this, h("p", { class: "ct-muted" }, t("project.noTypes")));
      },
      (e) => render(this, h("p", { class: "ct-form__error", role: "alert" }, t(errorMessageKey(e)))),
    );
  }
}
