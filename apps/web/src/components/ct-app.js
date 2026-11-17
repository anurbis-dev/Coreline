// The app shell: checks the session, routes, and draws the header around the current page.

import { t } from "../i18n/index.js";
import { UNAUTHORIZED_EVENT } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { interceptLinks, matchPath, navigate, onNavigate, safeNext } from "../lib/router.js";
import { currentUser, forgetSession, loadSession, signOut } from "../lib/session.js";
import { CtNav } from "./ct-nav.js";

/**
 * Pages by path. `public` pages are shown without a signed-in user.
 * `wide` pages (grids) use the whole window width.
 * @type {{ path: string, tag: string, public?: boolean, wide?: boolean }[]}
 */
const ROUTES = [
  { path: "/login", tag: "ct-sign-in", public: true },
  { path: "/", tag: "ct-home" },
  { path: "/projects/:project", tag: "ct-project" },
  { path: "/projects/:project/notes", tag: "ct-notes" },
  { path: "/projects/:project/notes/:note", tag: "ct-note" },
  { path: "/projects/:project/:type", tag: "ct-grid", wide: true },
  { path: "/data/:type", tag: "ct-grid", wide: true },
  { path: "/admin", tag: "ct-admin" },
  { path: "/admin/:section", tag: "ct-admin" },
  { path: "/admin/types/:type", tag: "ct-admin" },
  { path: "/admin/projects/:project", tag: "ct-admin" },
];

export class CtApp extends HTMLElement {
  /** @type {HTMLElement | null} */
  main = null;

  started = false;

  /** The navigation drawn as a sidebar (wide screens) and in the drawer (phones). @type {CtNav[]} */
  navs = [];

  /** @type {HTMLDialogElement | null} */
  drawer = null;

  connectedCallback() {
    // The shell is created once per page load; a re-attached element must not add listeners again.
    if (this.started) return;
    this.started = true;
    this.addEventListener("click", interceptLinks);
    onNavigate(() => this.route());
    window.addEventListener(UNAUTHORIZED_EVENT, () => {
      if (!currentUser()) return;
      forgetSession();
      this.route();
    });
    render(this, h("p", { class: "ct-app__status", role: "status" }, t("app.loading")));
    loadSession().then(
      () => this.route(),
      () => this.showLoadFailure(),
    );
  }

  route() {
    const user = currentUser();
    const route = ROUTES.find((r) => matchPath(r.path, location.pathname));
    if (!user && !route?.public) {
      const next = location.pathname + location.search;
      navigate(next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`, { replace: true });
      return;
    }
    if (user && route?.path === "/login") {
      navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true });
      return;
    }
    const page = document.createElement(route?.tag ?? "ct-not-found");
    // Pages read their path parameters from `params`, set before they are connected.
    /** @type {any} */ (page).params = route ? matchPath(route.path, location.pathname) : {};
    if (user) {
      this.drawShell(user.name);
      this.drawer?.close();
      for (const nav of this.navs) void nav.update();
    } else {
      this.navs = [];
      this.drawer = null;
      this.main = h("main", { class: "ct-app__main ct-app__main--bare" });
      render(this, this.main);
    }
    this.main?.classList.toggle("ct-app__main--wide", Boolean(route?.wide));
    render(/** @type {HTMLElement} */ (this.main), page);
    // Move focus to the new page's heading so keyboard and screen-reader users land on it.
    if (!this.contains(document.activeElement)) {
      page.querySelector("h1")?.focus();
    }
  }

  /** @param {string} userName */
  drawShell(userName) {
    if (this.main?.classList.contains("ct-app__main--bare") === false) {
      const name = this.querySelector(".ct-app__user");
      if (name) name.textContent = userName;
      return;
    }
    this.main = h("main", { class: "ct-app__main", id: "main" });
    const sideNav = /** @type {CtNav} */ (document.createElement("ct-nav"));
    const drawerNav = /** @type {CtNav} */ (document.createElement("ct-nav"));
    this.navs = [sideNav, drawerNav];
    const menu = h("button", { class: "ct-button ct-button--quiet ct-app__menu", type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" }, "☰ ", t("nav.menu"));
    const drawer = h(
      "dialog",
      { class: "ct-app__drawer", "aria-label": t("nav.main") },
      h("div", { class: "ct-app__drawer-head" }, h("span", { class: "ct-app__brand" }, t("app.name")), h("button", { class: "ct-button ct-button--quiet", type: "button", onclick: () => drawer.close() }, t("nav.close"))),
      drawerNav,
    );
    this.drawer = drawer;
    menu.addEventListener("click", () => {
      drawer.showModal();
      menu.setAttribute("aria-expanded", "true");
    });
    drawer.addEventListener("close", () => menu.setAttribute("aria-expanded", "false"));
    // A tap on the dimmed area outside the drawer closes it.
    drawer.addEventListener("click", (e) => {
      if (e.target === drawer) drawer.close();
    });
    render(
      this,
      h(
        "header",
        { class: "ct-app__header" },
        h("div", { class: "ct-app__start" }, menu, h("a", { class: "ct-app__brand", href: "/" }, t("app.name"))),
        h(
          "div",
          { class: "ct-app__account" },
          h("span", { class: "ct-app__user" }, userName),
          h("button", { class: "ct-button ct-button--quiet", type: "button", onclick: () => void this.signOut() }, t("nav.signOut")),
        ),
      ),
      h("div", { class: "ct-app__layout" }, h("aside", { class: "ct-app__sidebar" }, sideNav), this.main),
      drawer,
    );
  }

  async signOut() {
    try {
      await signOut();
    } catch {
      // The session may already be gone on the server; the sign-in page is shown either way.
    }
    navigate("/login", { replace: true });
  }

  showLoadFailure() {
    render(
      this,
      h(
        "main",
        { class: "ct-app__main ct-app__main--bare" },
        h(
          "div",
          { class: "ct-card", role: "alert" },
          h("p", {}, t("app.loadFailed")),
          h("button", { class: "ct-button", type: "button", onclick: () => location.reload() }, t("app.reload")),
        ),
      ),
    );
  }
}
