// One shared container, a playlist by default (ADR-0098): its name and description, then its items in list order with
// thumbnails and the fields the studio shares; each opens the player. GET /api/client/containers/:type/:id.
// The list is read when the page opens, then kept live over the client channel (slice 5): items added, removed or
// edited by the studio show without a reload, and an unshared list says so.

import { t } from "../../i18n/index.js";
import { api, ApiError, errorMessageKey } from "../../lib/api.js";
import { clientHref, mediaFieldOf, recordName, shownFields } from "../../lib/client-site.js";
import { h, render } from "../../lib/dom.js";
import { stateCard, waitLabel } from "./ct-client-app.js";
import { currentClient, onClientChange } from "./client-session.js";
import { pictureBox } from "./ct-client-home.js";
import { clientLive } from "../../lib/client-live.js";

/** A container read this recently is reused when stepping between its items (its thumbnails' URLs last hours). */
const CONTAINER_REUSE_MS = 60_000;
/**
 * The last container read, for the account that read it. Dropped when the signed-in account changes, so one client's
 * list is never shown to another in the same tab.
 * @type {{ key: string, at: number, data: any } | null}
 */
let lastContainer = null;
onClientChange(() => {
  lastContainer = null;
});
const cacheKey = (/** @type {string} */ type, /** @type {number} */ id) => `${currentClient()?.id ?? 0}:${type}:${id}`;

/**
 * Reads one shared container; null when it is not shared with this client (or does not exist: the server answers both
 * alike). Other failures are thrown. Every read is remembered for `recentContainer`.
 * @param {string} type
 * @param {number} id
 * @returns {Promise<any | null>}
 */
export async function readContainer(type, id) {
  const key = cacheKey(type, id);
  try {
    const data = await api("GET", `/client/containers/${encodeURIComponent(type)}/${id}`);
    lastContainer = { key, at: Date.now(), data };
    return data;
  } catch (e) {
    if (lastContainer?.key === key) lastContainer = null;
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/**
 * Remembers a container as the client channel changed it, so the player opened from the list starts from the latest.
 * @param {string} type
 * @param {number} id
 * @param {any} data
 */
export function rememberContainer(type, id, data) {
  lastContainer = { key: cacheKey(type, id), at: Date.now(), data };
}

/** Forgets a container that is no longer shared. @param {string} type @param {number} id */
export function forgetContainer(type, id) {
  if (lastContainer?.key === cacheKey(type, id)) lastContainer = null;
}

/**
 * The container as this account read it within the last minute, or null.
 * @param {string} type
 * @param {number} id
 */
export function recentContainer(type, id) {
  const hit = lastContainer;
  return hit && hit.key === cacheKey(type, id) && Date.now() - hit.at < CONTAINER_REUSE_MS ? hit.data : null;
}

/** The page's trail back: the client home, then the project. @param {any} data */
export function trail(data) {
  return h(
    "nav",
    { class: "ct-client__trail", "aria-label": t("client.trail") },
    h("a", { href: clientHref.home() }, t("client.homeTitle")),
    data?.project ? h("span", { class: "ct-client__trail-sep", "aria-hidden": "true" }, "/") : null,
    data?.project ? h("span", {}, recordName(data.types, "project", data.project)) : null,
  );
}

export class CtClientContainer extends HTMLElement {
  /** @type {{ type?: string, id?: number }} */
  params = {};
  /** @type {{ stop: () => void } | null} */
  live = null;

  connectedCallback() {
    void this.load();
  }

  disconnectedCallback() {
    this.live?.stop();
    this.live = null;
  }

  async load() {
    this.live?.stop();
    this.live = null;
    const { type, id } = this.params;
    if (!type || !id) return this.showNotShared();
    render(this, waitLabel(t("app.loading")));
    /** @type {any} */
    let data;
    try {
      data = await readContainer(type, id);
    } catch (e) {
      if (!this.isConnected) return;
      render(
        this,
        stateCard({
          title: t("client.containerFailedTitle"),
          text: t(errorMessageKey(e) === "error.network" ? "client.serverUnreachable" : "client.loadFailed"),
          actions: [h("button", { type: "button", class: "ct-button ct-button--primary", onclick: () => void this.load() }, t("client.retry")), h("a", { class: "ct-button", href: clientHref.home() }, t("client.toHome"))],
          alert: true,
        }),
      );
      return;
    }
    if (!this.isConnected) return;
    if (!data) return this.showNotShared();
    this.draw(type, id, data);
    this.live = clientLive.subscribe(
      { view: "container", type, id },
      data,
      (fresh) => {
        rememberContainer(type, id, fresh);
        this.draw(type, id, fresh);
      },
      () => {
        forgetContainer(type, id);
        this.showNotShared();
      },
    );
  }

  /**
   * Draws the list; again with each change from the client channel, keeping the focused item focused.
   * @param {string} type
   * @param {number} id
   * @param {any} data
   */
  draw(type, id, data) {
    const focused = document.activeElement instanceof HTMLElement && this.contains(document.activeElement) ? document.activeElement.getAttribute("href") : null;
    this.drawPage(type, id, data);
    if (focused) /** @type {HTMLElement | null} */ (this.querySelector(`a[href="${CSS.escape(focused)}"]`))?.focus();
  }

  /**
   * @param {string} type
   * @param {number} id
   * @param {any} data
   */
  drawPage(type, id, data) {
    const name = recordName(data.types, type, data.container);
    document.title = `${name} · ${t("client.siteName")}`;
    const items = /** @type {any[]} */ (data.items ?? []);
    const itemType = items[0]?.type ?? null;
    const playable = itemType ? mediaFieldOf(data.types, itemType) : null;
    const details = shownFields(data.types, type, data.container.fields);
    const head = h(
      "div",
      { class: "ct-client__intro" },
      trail(data),
      h("h1", { class: "ct-client__page-title", tabindex: "-1" }, name),
      ...details.map((f) => h("p", { class: f.type === "longtext" ? "ct-client__desc" : "ct-client__muted" }, f.type === "longtext" ? f.text : `${f.label}: ${f.text}`)),
      h(
        "div",
        { class: "ct-client__intro-actions" },
        h("span", { class: "ct-client__muted" }, t("client.itemCount", { count: items.length })),
        items.length && playable ? h("a", { class: "ct-button ct-button--primary", href: `${clientHref.review(type, id, items[0].id)}?all=1` }, t("client.playAll")) : null,
      ),
    );
    if (!items.length) {
      render(this, head, stateCard({ title: t("client.containerEmptyTitle"), text: t("client.containerEmptyText") }));
      return;
    }
    render(
      this,
      head,
      h(
        "ol",
        { class: "ct-client__items" },
        ...items.map((item, i) => {
          const itemName = recordName(data.types, item.type, item);
          // The item's name may be the type's label and id when its display field is not shared: then the code shows.
          const fields = shownFields(data.types, item.type, item.fields);
          const title = data.types?.[item.type]?.displayField ? itemName : (fields.find((f) => f.type === "text")?.text ?? itemName);
          const rest = fields.filter((f) => f.text !== title);
          return h(
            "li",
            { class: "ct-client__item" },
            h(
              "a",
              { class: "ct-client__item-link", href: clientHref.review(type, id, item.id), "aria-label": t("client.playItem", { name: title }) },
              h("span", { class: "ct-client__item-index", "aria-hidden": "true" }, String(i + 1)),
              pictureBox(item.thumbnail, "ct-client__thumb"),
              h(
                "span",
                { class: "ct-client__item-body" },
                h("span", { class: "ct-client__item-name" }, title),
                ...rest.map((f) => h("span", { class: f.type === "longtext" ? "ct-client__item-desc" : "ct-client__item-field" }, f.type === "longtext" ? f.text : `${f.label}: ${f.text}`)),
              ),
            ),
          );
        }),
      ),
    );
  }

  showNotShared() {
    document.title = `${t("client.notSharedTitle")} · ${t("client.siteName")}`;
    render(this, stateCard({ title: t("client.notSharedTitle"), text: t("client.notSharedText"), actions: [h("a", { class: "ct-button", href: clientHref.home() }, t("client.toHome"))] }));
  }
}
