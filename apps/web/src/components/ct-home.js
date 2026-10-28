// Start page: who is signed in and the projects they are a member of (GET /api/me/projects).

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { links } from "../lib/links.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";

export class CtHome extends HTMLElement {
  connectedCallback() {
    document.title = t("app.name");
    const user = currentUser();
    const studio = h("div", { class: "ct-home__studio" });
    const projects = h("div", { class: "ct-home__projects", "aria-live": "polite" }, h("p", { class: "ct-muted" }, t("app.loading")));
    render(
      this,
      h("h1", { class: "ct-page-title", tabindex: "-1" }, t("home.welcome", { name: user?.name ?? "" })),
      user?.isAdmin ? h("p", { class: "ct-muted" }, t("home.admin")) : null,
      h("h2", { class: "ct-section-title" }, t("home.projects")),
      projects,
      h("h2", { class: "ct-section-title" }, t("home.studio")),
      studio,
    );
    loadSchema().then(
      (schema) => {
        const types = schema.entityTypes.filter((x) => !x.projectScoped);
        render(studio, h("ul", { class: "ct-list" }, types.map((x) => h("li", { class: "ct-list__item ct-list__item--link" }, h("a", { href: `/data/${x.key}` }, x.labelPlural)))));
      },
      (e) => render(studio, h("p", { class: "ct-sign-in__error", role: "alert" }, t(errorMessageKey(e)))),
    );
    api("GET", "/me/projects").then(
      /** @param {{ projects: { id: number, display: string }[] }} data */
      (data) => {
        for (const p of data.projects) links.remember("project", p.id, p.display);
        if (data.projects.length === 0) return render(projects, h("p", { class: "ct-muted" }, t("home.noProjects")));
        render(
          projects,
          h("p", { class: "ct-muted" }, t("home.projectCount", { count: data.projects.length })),
          h("ul", { class: "ct-list" }, data.projects.map((p) => h("li", { class: "ct-list__item ct-list__item--link" }, h("a", { href: `/projects/${p.id}` }, p.display)))),
        );
      },
      (e) => render(projects, h("p", { class: "ct-sign-in__error", role: "alert" }, t(errorMessageKey(e)))),
    );
  }
}

export class CtNotFound extends HTMLElement {
  connectedCallback() {
    document.title = `${t("notFound.title")} · ${t("app.name")}`;
    render(
      this,
      h("h1", { class: "ct-page-title", tabindex: "-1" }, t("notFound.title")),
      h("p", {}, h("a", { href: "/" }, t("notFound.back"))),
    );
  }
}
