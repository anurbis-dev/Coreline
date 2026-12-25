// The client site's notifications (ADR-0100), in the header: a button with the unread count, live over the client
// channel, and a panel that reads the latest notices when it opens (GET /api/client/notifications). "3 new versions in
// Week 52" opens the list; "The studio replied on sh010" opens the item. Opening a notice marks it read.

import { t } from "../../i18n/index.js";
import { api, errorMessageKey } from "../../lib/api.js";
import { clientLive, NOTICES_EVENT } from "../../lib/client-live.js";
import { noticeHref, noticeText } from "../../lib/client-notices.js";
import { h, render } from "../../lib/dom.js";
import { formatDateTime } from "../../lib/format.js";
import { navigate } from "../../lib/router.js";
import { waitLabel } from "./ct-client-app.js";

export class CtClientNotices extends HTMLElement {
  open = false;
  token = 0;
  /** @type {any} the last listing */
  data = null;
  /** @type {HTMLButtonElement | null} */
  button = null;
  /** @type {HTMLElement | null} */
  panel = null;
  onCount = () => this.drawButton();
  /** @param {Event} e */
  onOutside = (e) => {
    if (this.open && e.target instanceof Node && !this.contains(e.target)) this.close();
  };
  /** @param {KeyboardEvent} e */
  onKey = (e) => {
    if (this.open && e.key === "Escape") {
      this.close();
      this.button?.focus();
    }
  };

  connectedCallback() {
    this.classList.add("ct-client-notices");
    this.button = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "ct-button ct-button--quiet ct-client-notices__button", "aria-expanded": "false", "aria-haspopup": "true" }));
    this.button.addEventListener("click", () => (this.open ? this.close() : void this.show()));
    this.panel = h("div", { class: "ct-client-notices__panel", hidden: true, role: "region", "aria-label": t("client.notices.title") });
    render(this, this.button, this.panel);
    clientLive.addEventListener(NOTICES_EVENT, this.onCount);
    document.addEventListener("pointerdown", this.onOutside);
    document.addEventListener("keydown", this.onKey);
    this.drawButton();
  }

  disconnectedCallback() {
    this.token++;
    clientLive.removeEventListener(NOTICES_EVENT, this.onCount);
    document.removeEventListener("pointerdown", this.onOutside);
    document.removeEventListener("keydown", this.onKey);
  }

  drawButton() {
    const b = this.button;
    if (!b) return;
    const n = clientLive.unread ?? 0;
    b.title = n ? t("client.notices.unread", { count: n }) : t("client.notices.title");
    b.setAttribute("aria-label", b.title);
    render(b, h("span", { class: "ct-client-notices__label" }, t("client.notices.button")), n ? h("span", { class: "ct-client-notices__badge", "aria-hidden": "true" }, n > 99 ? "99+" : String(n)) : null);
    // The open panel reads again when the count moves, so a notice that arrives while it is open shows.
    if (this.open) void this.load();
  }

  async show() {
    this.open = true;
    this.button?.setAttribute("aria-expanded", "true");
    if (this.panel) this.panel.hidden = false;
    await this.load();
  }

  close() {
    this.open = false;
    this.token++;
    this.button?.setAttribute("aria-expanded", "false");
    if (this.panel) this.panel.hidden = true;
  }

  async load() {
    const panel = this.panel;
    if (!panel) return;
    const token = ++this.token;
    if (!this.data) render(panel, waitLabel(t("client.notices.loading")));
    try {
      const data = await api("GET", "/client/notifications");
      if (token !== this.token) return;
      this.data = data;
      clientLive.setUnread(Number(data.unread) || 0);
      this.drawPanel();
    } catch (e) {
      if (token !== this.token) return;
      render(
        panel,
        h(
          "div",
          { class: "ct-client-notices__failed", role: "alert" },
          h("p", {}, t(errorMessageKey(e) === "error.network" ? "client.serverUnreachable" : "client.notices.loadFailed")),
          h("button", { type: "button", class: "ct-button", onclick: () => void this.load() }, t("client.retry")),
        ),
      );
    }
  }

  drawPanel() {
    const panel = this.panel;
    const d = this.data;
    if (!panel || !d) return;
    const list = /** @type {any[]} */ (d.notifications ?? []);
    const markAll = h("button", { type: "button", class: "ct-link-button", disabled: !d.unread }, t("client.notices.markAll"));
    markAll.addEventListener("click", async () => {
      markAll.disabled = true;
      markAll.textContent = t("client.notices.marking");
      try {
        await api("POST", "/client/notifications/read", { all: true });
        await this.load();
      } catch (e) {
        markAll.disabled = false;
        markAll.textContent = t("client.notices.markAll");
        markAll.title = t(errorMessageKey(e));
      }
    });
    render(
      panel,
      h("div", { class: "ct-client-notices__head" }, h("h2", { class: "ct-client-notices__title" }, t("client.notices.title")), markAll),
      list.length
        ? h(
            "ul",
            { class: "ct-client-notices__list", role: "list" },
            ...list.map((n) =>
              h(
                "li",
                {},
                h(
                  "a",
                  {
                    class: `ct-client-notices__item${n.read ? "" : " ct-client-notices__item--unread"}`,
                    href: noticeHref(n),
                    onclick: (/** @type {Event} */ ev) => {
                      const e = /** @type {MouseEvent} */ (ev);
                      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
                      e.preventDefault();
                      // Read is marked on the way; a failure leaves it unread, which is honest and harmless.
                      if (!n.read) void api("POST", "/client/notifications/read", { ids: [n.id] }).catch(() => {});
                      this.close();
                      navigate(noticeHref(n));
                    },
                  },
                  h("span", { class: "ct-client-notices__text" }, noticeText(d.types, n)),
                  h("span", { class: "ct-client-notices__when" }, formatDateTime(String(n.at))),
                ),
              ),
            ),
          )
        : h("p", { class: "ct-client-notices__empty ct-muted" }, t("client.notices.empty")),
    );
  }
}
