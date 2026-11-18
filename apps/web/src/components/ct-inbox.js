// The inbox (ADR-0023, ADR-0034): notifications as a list, the chosen record beside them. Opening one marks it read. The
// list follows the unread count from the socket: when it changes, the newest page is merged in by id.

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { UNREAD_EVENT, realtime } from "../lib/realtime.js";
import { recordHref } from "../lib/record-paths.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { openSheet } from "../ui/sheet.js";
import { splitResizer } from "../ui/split.js";
import { showError } from "../ui/toast.js";
import { createRecordView } from "./entity/record-view.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("./entity/record-view.js").CtRecordView} CtRecordView
 * @typedef {{ id: number, seq: number, at: string, read: boolean, reasons: string[], op: string, type: string, recordId: number, display: string | null, project: number | null, actor: { name?: string, login?: string } | null, changes: Record<string, [unknown, unknown]> | null }} Item
 */

const PHONE = "(max-width: 40rem)";
const PAGE = 50;

export class CtInbox extends HTMLElement {
  /** @type {Schema | null} */
  schema = null;
  /** @type {Item[]} */
  items = [];
  /** @type {number | null} */
  nextBefore = null;
  onlyUnread = false;
  /** @type {number | null} */
  chosen = null;
  /** @type {CtRecordView | null} */
  detail = null;
  pane = h("div", { class: "ct-split-list__pane" });
  listEl = h("ul", { class: "ct-inbox__list" });
  phone = matchMedia(PHONE);
  width = 380;
  onUnread = () => void this.load(true);

  connectedCallback() {
    document.title = `${t("nav.inbox")} · ${t("app.name")}`;
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    loadSchema().then(
      (schema) => this.start(schema),
      (e) => render(this, h("p", { class: "ct-form__error", role: "alert" }, t(errorMessageKey(e)))),
    );
  }

  disconnectedCallback() {
    realtime.removeEventListener(UNREAD_EVENT, this.onUnread);
  }

  /** @param {Schema} schema */
  start(schema) {
    if (!this.isConnected) return;
    this.schema = schema;
    this.pane.style.width = this.phone.matches ? "100%" : `${this.width}px`;
    if (this.phone.matches) render(this, h("div", { class: "ct-split-list" }, this.pane));
    else {
      this.detail = createRecordView();
      this.detail.classList.add("ct-page__detail");
      this.detail.clear();
      render(
        this,
        h(
          "div",
          { class: "ct-split-list" },
          this.pane,
          splitResizer({
            label: t("grid.resizePanel"),
            get: () => this.width,
            set: (w) => {
              this.width = w;
              this.pane.style.width = `${w}px`;
            },
            min: 260,
            max: 620,
          }),
          this.detail,
        ),
      );
    }
    realtime.addEventListener(UNREAD_EVENT, this.onUnread);
    void this.load(false);
  }

  /** @param {boolean} merge keep what is loaded and bring in the newest page */
  async load(merge) {
    try {
      const data = await api("GET", `/notifications?limit=${PAGE}${this.onlyUnread ? "&unread=true" : ""}`);
      /** @type {Item[]} */
      const fresh = data.notifications;
      if (merge) {
        const known = new Map(this.items.map((x) => [x.id, x]));
        for (const n of fresh) known.set(n.id, n);
        this.items = [...known.values()].sort((a, b) => b.seq - a.seq);
      } else {
        this.items = fresh;
        this.nextBefore = data.nextBefore ?? null;
      }
      this.draw();
    } catch (e) {
      showError(t(errorMessageKey(e)));
    }
  }

  async loadMore() {
    if (this.nextBefore === null) return;
    try {
      const data = await api("GET", `/notifications?limit=${PAGE}&before=${this.nextBefore}${this.onlyUnread ? "&unread=true" : ""}`);
      this.items = [...this.items, ...data.notifications];
      this.nextBefore = data.nextBefore ?? null;
      this.draw();
    } catch (e) {
      showError(t(errorMessageKey(e)));
    }
  }

  /** @param {Item} item */
  open(item) {
    this.chosen = item.id;
    const schema = /** @type {Schema} */ (this.schema);
    const type = entityType(schema, item.type);
    if (type) {
      const props = { schema, type, id: item.recordId, projectId: item.project };
      if (this.detail) this.detail.setRecord(props);
      else {
        const content = createRecordView();
        content.setRecord(props);
        openSheet({ content, label: type.label });
      }
    }
    this.markRead(item);
    this.draw();
  }

  /** @param {Item} item */
  markRead(item) {
    if (item.read) return;
    item.read = true;
    api("POST", "/notifications/read", { ids: [item.id] }).catch((e) => showError(t(errorMessageKey(e))));
  }

  /** @param {Item} item */
  describe(item) {
    const type = this.schema?.entityTypes.find((x) => x.key === item.type);
    if (item.op === "create") return t("inbox.created", { type: type?.label ?? item.type });
    const fields = Object.keys(item.changes ?? {}).map((key) => type?.fields.find((f) => f.key === key)?.label ?? key);
    return fields.length ? t("inbox.changed", { fields: fields.join(", ") }) : t("inbox.updated", { type: type?.label ?? item.type });
  }

  draw() {
    const schema = /** @type {Schema} */ (this.schema);
    const tabs = [
      { label: t("inbox.all"), unread: false },
      { label: t("inbox.unread"), unread: true },
    ];
    render(
      this.pane,
      h(
        "div",
        { class: "ct-split-list__head" },
        h("h1", { class: "ct-toolbar__title ct-mono", tabindex: "-1" }, t("nav.inbox")),
        h(
          "div",
          { class: "ct-inbox__tabs" },
          tabs.map((x) =>
            h(
              "button",
              {
                type: "button",
                class: `ct-toggle-chip ct-mono${this.onlyUnread === x.unread ? " ct-toggle-chip--on" : ""}`,
                "aria-pressed": String(this.onlyUnread === x.unread),
                onclick: () => {
                  this.onlyUnread = x.unread;
                  void this.load(false);
                },
              },
              x.label,
            ),
          ),
        ),
        realtime.unread
          ? h(
              "button",
              {
                type: "button",
                class: "ct-link-button",
                onclick: () => {
                  for (const i of this.items) i.read = true;
                  api("POST", "/notifications/read", { all: true }).catch((e) => showError(t(errorMessageKey(e))));
                  this.draw();
                },
              },
              t("inbox.markAll"),
            )
          : null,
      ),
      this.listEl,
    );
    render(
      this.listEl,
      this.items.length === 0 ? h("li", { class: "ct-table__empty ct-muted" }, t("inbox.empty")) : null,
      this.items
        .filter((item) => !this.onlyUnread || !item.read || item.id === this.chosen)
        .map((item) =>
          h(
            "li",
            {
              class: `ct-inbox__item${item.id === this.chosen ? " ct-record-row--active" : ""}${item.read ? "" : " ct-inbox__item--unread"}`,
              // Focusable; Enter or Space opens it like a click.
              tabindex: "0",
              "aria-current": item.id === this.chosen ? "true" : null,
              "data-notification": item.id,
              onclick: (e) => {
                if (!(/** @type {Element} */ (e.target).closest("a"))) this.open(item);
              },
              onkeydown: (e) => {
                const key = /** @type {KeyboardEvent} */ (e);
                if ((key.key !== "Enter" && key.key !== " ") || key.target !== key.currentTarget) return;
                key.preventDefault();
                this.open(item);
                // The list is drawn anew: keep the keyboard on this notification.
                /** @type {HTMLElement | null} */ (this.listEl.querySelector(`[data-notification="${item.id}"]`))?.focus();
              },
            },
            h("div", { class: "ct-record-row__top" }, h("span", { class: "ct-inbox__who" }, item.actor?.name ?? item.actor?.login ?? t("record.unknownAuthor")), h("time", { class: "ct-muted ct-mono", datetime: item.at }, new Date(item.at).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }))),
            h("p", { class: "ct-inbox__text" }, this.describe(item), " ", h("a", { class: "ct-table__title ct-mono", href: recordHref(schema, { type: item.type, id: item.recordId }, item.project), onclick: () => this.markRead(item) }, item.display ?? `#${item.recordId}`)),
          ),
        ),
      this.nextBefore !== null ? h("li", { class: "ct-inbox__more" }, h("button", { type: "button", class: "ct-link-button", onclick: () => void this.loadMore() }, t("inbox.more"))) : null,
    );
  }
}
