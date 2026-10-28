// Start page: who is signed in and the projects they are a member of (GET /api/me/projects).

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { currentUser } from "../lib/session.js";

export class CtHome extends HTMLElement {
  connectedCallback() {
    document.title = t("app.name");
    const user = currentUser();
    const projects = h("div", { class: "ct-home__projects", "aria-live": "polite" }, h("p", { class: "ct-muted" }, t("app.loading")));
    render(
      this,
      h("h1", { class: "ct-page-title", tabindex: "-1" }, t("home.welcome", { name: user?.name ?? "" })),
      user?.isAdmin ? h("p", { class: "ct-muted" }, t("home.admin")) : null,
      h("h2", { class: "ct-section-title" }, t("home.projects")),
      projects,
    );
    api("GET", "/me/projects").then(
      /** @param {{ projects: { id: number, display: string }[] }} data */
      (data) => {
        if (data.projects.length === 0) return render(projects, h("p", { class: "ct-muted" }, t("home.noProjects")));
        render(
          projects,
          h("p", { class: "ct-muted" }, t("home.projectCount", { count: data.projects.length })),
          h("ul", { class: "ct-list" }, data.projects.map((p) => h("li", { class: "ct-list__item" }, p.display))),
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
