// The app shell: checks the session, routes, and draws the top bars above the current page.

import { t } from "../i18n/index.js";
import { PASSWORD_CHANGE_EVENT, UNAUTHORIZED_EVENT } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { interceptLinks, matchPath, navigate, onNavigate, safeNext } from "../lib/router.js";
import { currentUser, forgetSession, loadSession, passwordChangeRequired, twoFactorSetupRequired } from "../lib/session.js";
import { closeAllPopovers } from "../ui/popover.js";
import { clientLanding, isClientAccount } from "../lib/client-site.js";
import { CtTopbar } from "./ct-topbar.js";

/**
 * Pages by path, first match wins. `public` pages are shown without a signed-in user.
 * `wide` pages fill the window under the bars and scroll inside themselves.
 * `redirect` sends the bare address on.
 * `bare` pages are shown without the top bars (the forced password change, ADR-0054).
 * @type {{ path: string, tag: string, public?: boolean, wide?: boolean, bare?: boolean, params?: Record<string, string> }[]}
 */
const ROUTES = [
  { path: "/login", tag: "ct-sign-in", public: true },
  // Signing Deck or the CLI in through the identity provider (ADR-0117): open to anyone, without the top bars.
  { path: "/device", tag: "ct-device-sign-in", public: true, bare: true },
  { path: "/app-signed-in", tag: "ct-app-signed-in", public: true, bare: true },
  { path: "/password", tag: "ct-password", bare: true },
  { path: "/two-factor", tag: "ct-two-factor-setup", bare: true },
  { path: "/account", tag: "ct-account" },
  { path: "/", tag: "ct-grid", wide: true, params: { type: "project" } },
  { path: "/projects", tag: "ct-grid", wide: true, params: { type: "project" } },
  { path: "/inbox", tag: "ct-inbox", wide: true },
  { path: "/my-tasks", tag: "ct-my-tasks", wide: true },
  { path: "/settings/theme", tag: "ct-theme-studio" },
  { path: "/deck", tag: "ct-deck" },
  { path: "/projects/:project", tag: "ct-project", wide: true },
  { path: "/projects/:project/dashboards/:dashboard", tag: "ct-project", wide: true },
  // The overview's own address: `/projects/:project` may open a role's landing dashboard instead (ADR-0103).
  { path: "/projects/:project/dashboards", tag: "ct-project", wide: true, params: { overview: "1" } },
  { path: "/dashboards", tag: "ct-dashboards", wide: true },
  { path: "/dashboards/:dashboard", tag: "ct-dashboards", wide: true },
  { path: "/projects/:project/notes", tag: "ct-notes", wide: true },
  { path: "/projects/:project/workload", tag: "ct-workload", wide: true },
  { path: "/workload", tag: "ct-workload", wide: true },
  { path: "/projects/:project/notes/:note", tag: "ct-note" },
  { path: "/projects/:project/trash", tag: "ct-trash" },
  { path: "/projects/:project/budget", tag: "ct-budget" },
  { path: "/projects/:project/:type", tag: "ct-grid", wide: true },
  { path: "/projects/:project/:type/import", tag: "ct-import", wide: true },
  { path: "/projects/:project/:type/:id", tag: "ct-record", wide: true },
  { path: "/data/:type", tag: "ct-grid", wide: true },
  { path: "/data/:type/import", tag: "ct-import", wide: true },
  { path: "/data/:type/:id", tag: "ct-record", wide: true },
  { path: "/history", tag: "ct-history" },
  { path: "/trash", tag: "ct-trash" },
  { path: "/review/:type/:id/:field", tag: "ct-review", wide: true },
  { path: "/screen/:type/:id/:list/summary", tag: "ct-screen-summary" },
  { path: "/screen/:type/:id/:list", tag: "ct-review", wide: true },
  { path: "/admin", tag: "ct-admin" },
  { path: "/admin/:section", tag: "ct-admin" },
  { path: "/admin/users/:user", tag: "ct-admin" },
  { path: "/admin/types/:type", tag: "ct-admin" },
  { path: "/admin/projects/:project", tag: "ct-admin" },
  { path: "/admin/webhooks/:webhook", tag: "ct-admin" },
];

export class CtApp extends HTMLElement {
  /** @type {HTMLElement | null} */
  main = null;

  /** @type {CtTopbar | null} */
  topbar = null;

  started = false;

  connectedCallback() {
    // The shell is created once per page load; a re-attached element must not add listeners again.
    if (this.started) return;
    this.started = true;
    this.addEventListener("click", interceptLinks);
    // Dialogs and panels are placed on <body>, outside the shell; their links route too.
    document.addEventListener("click", (e) => {
      if (!this.contains(/** @type {Node} */ (e.target))) interceptLinks(e);
    });
    onNavigate(() => this.route());
    window.addEventListener(UNAUTHORIZED_EVENT, () => {
      if (!currentUser()) return;
      forgetSession();
      this.route();
    });
    // An administrator required a new password while this tab was open: ask the server, then show only that page.
    window.addEventListener(PASSWORD_CHANGE_EVENT, () => {
      if (passwordChangeRequired() || twoFactorSetupRequired()) return;
      loadSession().then(
        () => this.route(),
        () => {},
      );
    });
    render(this, h("p", { class: "ct-app__status", role: "status" }, t("app.loading")));
    loadSession().then(
      () => this.route(),
      () => this.showLoadFailure(),
    );
  }

  route() {
    closeAllPopovers();
    const user = currentUser();
    const route = ROUTES.find((r) => matchPath(r.path, location.pathname));
    // A client account never sees a studio page: the client review site is its home (ADR-0098).
    if (isClientAccount(user)) {
      location.replace(clientLanding(location.pathname + location.search, new URLSearchParams(location.search).get("next")));
      return;
    }
    if (!user && !route?.public) {
      const next = location.pathname + location.search;
      navigate(next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`, { replace: true });
      return;
    }
    if (user && route?.path === "/login") {
      navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true });
      return;
    }
    // A session that must set a new password sees only that page, then goes on to where it was going (ADR-0054).
    if (user && passwordChangeRequired() && route?.path !== "/password") {
      const next = location.pathname + location.search;
      navigate(next === "/" ? "/password" : `/password?next=${encodeURIComponent(next)}`, { replace: true });
      return;
    }
    if (user && !passwordChangeRequired() && route?.path === "/password") {
      navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true });
      return;
    }
    // Then a session that must set up a second factor sees only that page (ADR-0114).
    if (user && twoFactorSetupRequired() && route?.path !== "/two-factor") {
      const next = location.pathname + location.search;
      navigate(next === "/" ? "/two-factor" : `/two-factor?next=${encodeURIComponent(next)}`, { replace: true });
      return;
    }
    if (user && !twoFactorSetupRequired() && route?.path === "/two-factor") {
      navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true });
      return;
    }
    const page = document.createElement(route?.tag ?? "ct-not-found");
    // Pages read their path parameters from `params`, set before they are connected.
    /** @type {any} */ (page).params = route ? { ...matchPath(route.path, location.pathname), ...route.params } : {};
    if (user && !route?.bare) {
      this.drawShell();
      void this.topbar?.update();
    } else {
      this.topbar = null;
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

  drawShell() {
    if (this.topbar && this.main?.classList.contains("ct-app__main--bare") === false) return;
    this.main = h("main", { class: "ct-app__main", id: "main" });
    this.topbar = /** @type {CtTopbar} */ (document.createElement("ct-topbar"));
    render(this, this.topbar, this.main);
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
