// The client review site's shell (ADR-0098): checks the session, routes the /client pages, and draws the site's own
// small header. It is a separate entry (client.html): no studio navigation, no studio modules beyond the review
// screen's player and shared helpers. A studio account is sent to the studio app; a client never sees a studio page.

import { t } from "../../i18n/index.js";
import { errorMessageKey, UNAUTHORIZED_EVENT } from "../../lib/api.js";
import { clientHref, isClientAccount, resolveClientRoute, safeClientNext } from "../../lib/client-site.js";
import { h, render } from "../../lib/dom.js";
import { interceptLinks, navigate, onNavigate } from "../../lib/router.js";
import { clientMustChangePassword, clientSignOut, currentClient, forgetClient, loadClientSession } from "./client-session.js";

/** Element per page; `wide` pages fill the window under the header (the review screen). */
const PAGES = /** @type {const} */ ({
  home: { tag: "ct-client-home", wide: false },
  container: { tag: "ct-client-container", wide: false },
  review: { tag: "ct-client-review", wide: true },
  invite: { tag: "ct-client-invite", wide: false },
  signIn: { tag: "ct-client-sign-in", wide: false },
});

/** A wait shorter than this draws nothing (docs/ui-states.md rule 9); CSS delays the label by it. */
export const WAIT_LABEL_DELAY_MS = 300;

/**
 * A waiting label that appears only once the wait passes `WAIT_LABEL_DELAY_MS` (the delay is in client.css).
 * @param {string} text
 */
export function waitLabel(text) {
  return h("p", { class: "ct-client__wait", role: "status" }, text);
}

/**
 * A state card: a heading, a line that says what happened and what to do, and its actions.
 * @param {{ title: string, text: string, actions?: (Node | null)[], alert?: boolean }} state
 */
export function stateCard({ title, text, actions = [], alert = false }) {
  return h(
    "div",
    { class: "ct-client__state", role: alert ? "alert" : "status" },
    h("h1", { class: "ct-client__state-title", tabindex: "-1" }, title),
    h("p", { class: "ct-client__state-text" }, text),
    actions.length ? h("div", { class: "ct-client__state-actions" }, ...actions) : null,
  );
}

export class CtClientApp extends HTMLElement {
  started = false;
  /** @type {HTMLElement | null} */
  main = null;

  connectedCallback() {
    if (this.started) return;
    this.started = true;
    this.addEventListener("click", interceptLinks);
    onNavigate(() => this.route());
    window.addEventListener(UNAUTHORIZED_EVENT, () => {
      if (!currentClient()) return;
      forgetClient();
      this.route();
    });
    this.start();
  }

  start() {
    render(this, h("main", { class: "ct-client__main ct-client__main--bare" }, waitLabel(t("app.loading"))));
    loadClientSession().then(
      () => this.route(),
      (e) => this.showLoadFailure(e),
    );
  }

  route() {
    const user = currentClient();
    const route = resolveClientRoute(location.pathname);
    // A studio account belongs in the studio app; the invite page stays, so an administrator can check a link.
    if (user && !isClientAccount(user) && route?.page !== "invite") {
      location.replace("/");
      return;
    }
    if (!user && route && !route.public) {
      navigate(clientHref.signIn(location.pathname + location.search), { replace: true });
      return;
    }
    if (user && route?.page === "signIn") {
      navigate(safeClientNext(new URLSearchParams(location.search).get("next")), { replace: true });
      return;
    }
    const spec = route ? PAGES[route.page] : null;
    const bare = !user || !isClientAccount(user) || route?.public || clientMustChangePassword();
    const tag = user && clientMustChangePassword() && route && !route.public ? "ct-client-password" : (spec?.tag ?? "ct-client-not-found");
    const page = document.createElement(tag);
    /** @type {any} */ (page).params = route?.params ?? {};
    this.main = h("main", { class: `ct-client__main${bare ? " ct-client__main--bare" : ""}${spec?.wide && !bare ? " ct-client__main--wide" : ""}`, id: "main" });
    render(this, bare ? null : this.header(), this.main);
    render(this.main, page);
    if (!this.contains(document.activeElement)) page.querySelector("h1")?.focus();
  }

  /** The site's header: its name (home), and who is signed in with Sign out. Nothing links to the studio app. */
  header() {
    const user = currentClient();
    const signOut = h("button", { type: "button", class: "ct-button ct-button--quiet ct-client__signout" }, t("client.signOut"));
    signOut.addEventListener("click", async () => {
      signOut.disabled = true;
      signOut.textContent = t("client.signingOut");
      try {
        await clientSignOut();
        navigate(clientHref.signIn(), { replace: true });
      } catch (e) {
        signOut.disabled = false;
        signOut.textContent = t("client.signOut");
        signOut.title = t(errorMessageKey(e));
      }
    });
    return h(
      "header",
      { class: "ct-client__header" },
      h("a", { class: "ct-client__brand", href: clientHref.home() }, h("span", { class: "ct-client__brand-name" }, t("app.name")), h("span", { class: "ct-client__brand-sub" }, t("client.siteName"))),
      h("span", { class: "ct-client__spacer" }),
      h("span", { class: "ct-client__who", title: user?.login ?? "" }, user?.name || user?.login || ""),
      signOut,
    );
  }

  /** @param {unknown} e */
  showLoadFailure(e) {
    render(
      this,
      h(
        "main",
        { class: "ct-client__main ct-client__main--bare" },
        stateCard({
          title: t("client.loadFailedTitle"),
          text: t(errorMessageKey(e) === "error.network" ? "client.serverUnreachable" : "client.loadFailed"),
          actions: [h("button", { type: "button", class: "ct-button ct-button--primary", onclick: () => this.start() }, t("client.retry"))],
          alert: true,
        }),
      ),
    );
  }
}

/** An address the client site does not know. */
export class CtClientNotFound extends HTMLElement {
  connectedCallback() {
    document.title = `${t("client.notFoundTitle")} · ${t("client.siteName")}`;
    render(this, stateCard({ title: t("client.notFoundTitle"), text: t("client.notFoundText"), actions: [h("a", { class: "ct-button", href: clientHref.home() }, t("client.toHome"))] }));
  }
}
