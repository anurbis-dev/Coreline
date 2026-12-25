// The client's home (ADR-0098): per project, what the studio shared (playlists by default), newest share first, as
// cards with a cover, the name, how many items and when it was shared. GET /api/client/home.

import { t } from "../../i18n/index.js";
import { api, errorMessageKey } from "../../lib/api.js";
import { clientHref, recordName, shownFields } from "../../lib/client-site.js";
import { h, render } from "../../lib/dom.js";
import { formatDateTime } from "../../lib/format.js";
import { stateCard, waitLabel } from "./ct-client-app.js";

/**
 * A thumbnail picture as the client API gives it (ADR-0028): a signed URL, a picture still being made, or nothing.
 * @param {any} picture
 * @param {string} className
 */
export function pictureBox(picture, className) {
  if (picture?.url) {
    const img = h("img", { class: `${className}-img`, src: String(picture.url), alt: "", loading: "lazy", decoding: "async", draggable: "false" });
    // A signed URL that expired while the page stayed open: the box falls back to its empty look, not a broken icon.
    img.addEventListener("error", () => img.remove(), { once: true });
    const box = h("span", { class: className }, img);
    if (typeof picture.color === "string") box.style.backgroundColor = picture.color;
    return box;
  }
  if (picture?.processing) return h("span", { class: `${className} ${className}--processing` }, h("span", { class: "ct-client__processing" }, t("client.processing")));
  return h("span", { class: `${className} ${className}--empty`, "aria-hidden": "true" });
}

export class CtClientHome extends HTMLElement {
  connectedCallback() {
    document.title = t("client.siteName");
    void this.load();
  }

  async load() {
    render(this, waitLabel(t("app.loading")));
    /** @type {any} */
    let home;
    try {
      home = await api("GET", "/client/home");
    } catch (e) {
      if (!this.isConnected) return;
      render(
        this,
        stateCard({
          title: t("client.homeFailedTitle"),
          text: t(errorMessageKey(e) === "error.network" ? "client.serverUnreachable" : "client.loadFailed"),
          actions: [h("button", { type: "button", class: "ct-button ct-button--primary", onclick: () => void this.load() }, t("client.retry"))],
          alert: true,
        }),
      );
      return;
    }
    if (!this.isConnected) return;
    const projects = /** @type {any[]} */ (home.projects ?? []).filter((p) => (p.shared ?? []).length > 0);
    const greeting = h("div", { class: "ct-client__intro" }, h("h1", { class: "ct-client__page-title", tabindex: "-1" }, t("client.homeTitle")), h("p", { class: "ct-client__muted" }, t("client.homeSubtitle", { name: home.user?.name ?? "" })));
    if (!projects.length) {
      render(this, greeting, stateCard({ title: t("client.homeEmptyTitle"), text: t("client.homeEmptyText") }));
      return;
    }
    render(
      this,
      greeting,
      ...projects.map((p) => {
        const shared = [...p.shared].sort((a, b) => String(b.sharedAt).localeCompare(String(a.sharedAt)));
        return h(
          "section",
          { class: "ct-client__project", "aria-label": recordName(home.types, "project", p) },
          h("h2", { class: "ct-client__project-name" }, recordName(home.types, "project", p)),
          h(
            "ul",
            { class: "ct-client__cards", role: "list" },
            ...shared.map((c) => {
              const name = recordName(home.types, c.type, c);
              const extra = shownFields(home.types, c.type, c.fields).find((f) => f.type === "longtext" || f.type === "text");
              return h(
                "li",
                { class: "ct-client__card-item" },
                h(
                  "a",
                  { class: "ct-client__share", href: clientHref.container(c.type, c.id) },
                  pictureBox(c.cover, "ct-client__cover"),
                  h(
                    "span",
                    { class: "ct-client__share-body" },
                    h("span", { class: "ct-client__share-name" }, name),
                    extra ? h("span", { class: "ct-client__share-desc" }, extra.text) : null,
                    h(
                      "span",
                      { class: "ct-client__share-meta" },
                      t("client.itemCount", { count: Number(c.items) || 0 }),
                      " · ",
                      t("client.sharedOn", { date: formatDateTime(String(c.sharedAt)) }),
                    ),
                  ),
                ),
              );
            }),
          ),
        );
      }),
    );
  }
}
