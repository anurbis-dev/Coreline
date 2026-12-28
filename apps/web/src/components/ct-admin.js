// The admin panel (M4): /admin/:section, /admin/types/:type for a type's fields, /admin/projects/:project for a
// project's settings, /admin/users/:user for one account (ADR-0054), /admin/webhooks/:webhook for one webhook (ADR-0091); /admin/journal keeps its filter and /admin/config its project in the query string.
// Administrators only; the server refuses these calls for anyone else, the page just says so first.

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";
import { errorText } from "../lib/form.js";
import { currentUser } from "../lib/session.js";
import { renderGroups, renderRoles, renderUserAccount, renderUsers } from "./admin-access.js";
import { renderProjectConfig } from "./admin-config.js";
import { renderAutomation } from "./admin-automation.js";
import { renderWebhook, renderWebhooks } from "./admin-webhooks.js";
import { renderJournal } from "./admin-journal.js";
import { renderNavigation } from "./admin-navigation.js";
import { renderCalendar } from "./admin-calendar.js";
import { renderEmbedHosts } from "./admin-embed-hosts.js";
import { renderTemplates } from "./admin-templates.js";
import { renderProjectSettings, renderProjects } from "./admin-projects.js";
import { renderNotificationRules } from "./admin-notifications.js";
import { renderFields, renderStatusLists, renderTypes } from "./admin-schema.js";
import { renderSettings, renderStorage } from "./admin-server.js";
import { renderDeck } from "./admin-deck.js";
import { renderRates } from "./admin-rates.js";
import { holdsFinance } from "../lib/money.js";
import { api } from "../lib/api.js";
import { renderFeeds } from "./admin-feeds.js";
import { watchListSearch } from "./admin-list-search.js";
import { renderTrash } from "./ct-trash.js";
import { renderClients } from "./admin-clients.js";
import { renderSignIn } from "./admin-sign-in.js";

/** @type {{ key: string, label: string, draw: (el: HTMLElement) => Promise<void> }[]} */
export const ADMIN_SECTIONS = [
  { key: "types", label: "admin.types", draw: renderTypes },
  { key: "status-lists", label: "admin.statusLists", draw: renderStatusLists },
  { key: "projects", label: "admin.projects", draw: renderProjects },
  { key: "config", label: "admin.projectConfig", draw: renderProjectConfig },
  { key: "navigation", label: "admin.navigation", draw: renderNavigation },
  { key: "templates", label: "admin.templates", draw: renderTemplates },
  { key: "calendar", label: "admin.calendar", draw: renderCalendar },
  { key: "users", label: "admin.users", draw: renderUsers },
  { key: "groups", label: "admin.groups", draw: renderGroups },
  { key: "roles", label: "admin.roles", draw: renderRoles },
  { key: "sign-in", label: "admin.signIn", draw: renderSignIn },
  { key: "clients", label: "clients.title", draw: renderClients },
  { key: "rates", label: "admin.rates", draw: renderRates },
  { key: "journal", label: "admin.journal", draw: renderJournal },
  { key: "trash", label: "trash.title", draw: renderTrash },
  { key: "automation", label: "admin.automation", draw: renderAutomation },
  { key: "webhooks", label: "admin.webhooks", draw: renderWebhooks },
  { key: "notifications", label: "admin.notifications", draw: renderNotificationRules },
  { key: "feeds", label: "admin.feeds", draw: renderFeeds },
  { key: "embed-hosts", label: "admin.embedHosts", draw: renderEmbedHosts },
  { key: "storage", label: "admin.storage", draw: renderStorage },
  { key: "deck", label: "admin.deck", draw: renderDeck },
  { key: "settings", label: "admin.settings", draw: renderSettings },
];

export class CtAdmin extends HTMLElement {
  /** @type {{ section?: string, type?: string, project?: string, user?: string, webhook?: string }} */
  params = {};
  /** Stops the search boxes of the lists (plan A7). @type {(() => void) | null} */
  stopSearch = null;

  disconnectedCallback() {
    this.stopSearch?.();
    this.stopSearch = null;
  }

  connectedCallback() {
    document.title = `${t("admin.title")} · ${t("app.name")}`;
    if (!currentUser()?.isAdmin) {
      void this.financeOnly();
      return;
    }
    const current = this.params.type ? "types" : this.params.project ? "projects" : this.params.user ? "users" : this.params.webhook ? "webhooks" : (this.params.section ?? "types");
    const section = ADMIN_SECTIONS.find((s) => s.key === current);
    const body = h("div", { class: "ct-admin__body" }, h("p", { class: "ct-muted" }, t("app.loading")));
    render(
      this,
      h("h1", { class: "ct-page-title", tabindex: "-1" }, t("admin.title")),
      h(
        "nav",
        { class: "ct-tabs", "aria-label": t("admin.title") },
        ADMIN_SECTIONS.map((s) => h("a", { class: "ct-tabs__tab", href: `/admin/${s.key}`, "aria-current": s.key === current ? "page" : null }, t(s.label))),
      ),
      body,
    );
    // The tabs scroll sideways on a narrow window: the open section stays in sight.
    this.querySelector('.ct-tabs__tab[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    this.stopSearch?.();
    this.stopSearch = watchListSearch(body);
    if (!section) {
      render(body, h("p", {}, t("notFound.title")));
      return;
    }
    const draw = this.params.type
      ? renderFields(body, this.params.type)
      : this.params.project
        ? renderProjectSettings(body, Number(this.params.project))
        : this.params.user
          ? renderUserAccount(body, Number(this.params.user))
          : this.params.webhook
            ? renderWebhook(body, this.params.webhook)
            : section.draw(body);
    draw.catch((e) => render(body, h("p", { class: "ct-form__error", role: "alert" }, errorText(e))));
  }

  /**
   * A finance holder who is not an administrator gets the rates section alone (ADR-0088); anyone else is told the
   * panel is for administrators.
   */
  async financeOnly() {
    render(this, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("admin.title")), h("p", { class: "ct-muted" }, t("app.loading")));
    /** @type {boolean} */
    let finance;
    try {
      // The server's answer, not a stored copy: the refusal below must be confirmed (docs/ui-states.md, rule 1).
      finance = holdsFinance(/** @type {Record<string, unknown>} */ ((await api("GET", "/ui-settings")).settings ?? {}));
    } catch (e) {
      if (!this.isConnected) return;
      render(
        this,
        h("h1", { class: "ct-page-title", tabindex: "-1" }, t("admin.title")),
        h("p", { class: "ct-form__error", role: "alert" }, errorText(e), " ", h("button", { type: "button", class: "ct-button", onclick: () => void this.financeOnly() }, t("budget.retry"))),
      );
      return;
    }
    if (!this.isConnected) return;
    if (!finance || (this.params.section !== undefined && this.params.section !== "rates") || this.params.type || this.params.project || this.params.user || this.params.webhook) {
      render(this, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("admin.title")), h("p", {}, t(finance ? "admin.financeSectionOnly" : "admin.adminsOnly")), finance ? h("p", {}, h("a", { class: "ct-link", href: "/admin/rates" }, t("admin.rates"))) : null);
      return;
    }
    document.title = `${t("admin.rates")} · ${t("app.name")}`;
    const body = h("div", { class: "ct-admin__body" }, h("p", { class: "ct-muted" }, t("app.loading")));
    render(this, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("admin.rates")), body);
    this.stopSearch?.();
    this.stopSearch = watchListSearch(body);
    renderRates(body, { heading: false }).catch((e) => render(body, h("p", { class: "ct-form__error", role: "alert" }, errorText(e))));
  }
}
