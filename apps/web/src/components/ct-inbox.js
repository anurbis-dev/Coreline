// The inbox (ADR-0023, ADR-0034, plan A4): notifications as a list, the chosen record beside them. Filters: All,
// Mentions, To me, Following (ADR-0062 `reason`), and unread only. Each item shows what it is about (its picture and
// project) and the text it brings (a note's body). On a desktop the first unread item opens on load; j and k move,
// e marks the open item read and moves on. Opening one marks it read. The list follows the unread count from the
// socket: when it changes, the newest page is merged in by id.

import { locale, t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { excerpt, firstUnread, inboxPath, REASONS, step } from "../lib/inbox.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { notesOf } from "../lib/notes.js";
import { UNREAD_EVENT, realtime } from "../lib/realtime.js";
import { recordHref } from "../lib/record-paths.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { icon } from "../ui/icons.js";
import { openSheet } from "../ui/sheet.js";
import { splitResizer } from "../ui/split.js";
import { navigate } from "../lib/router.js";
import { scrubAttrs } from "../ui/scrub.js";
import { showError } from "../ui/toast.js";
import { createRecordView } from "./entity/record-view.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("./entity/record-view.js").CtRecordView} CtRecordView
 * @typedef {{ id: number, seq: number, at: string, read: boolean, reasons: string[], op: string, type: string, recordId: number, display: string | null, project: number | null, actor: { name?: string, login?: string } | null, changes: Record<string, [unknown, unknown]> | null }} Item
 * @typedef {import("../lib/inbox.js").Reason} Reason
 */

const PHONE = "(max-width: 40rem)";
const PAGE = 50;
/** Below this a load for new filters is not shown as one (docs/ui-states.md rule 9). */
const QUIET_MS = 300;
const REASON_LABELS = { "": "inbox.all", mention: "inbox.mentions", direct: "inbox.toMe", following: "inbox.following" };

export class CtInbox extends HTMLElement {
  /** @type {Schema | null} */
  schema = null;
  /** @type {Item[]} */
  items = [];
  /** @type {number | null} */
  nextBefore = null;
  onlyUnread = false;
  /** @type {Reason} */
  reason = "";
  /** @type {number | null} */
  chosen = null;
  /** @type {CtRecordView | null} */
  detail = null;
  /** Whether the list has loaded once (the first unread item opens then). */
  loaded = false;
  /** A failed load: the message, shown in the list with Try again. @type {string | null} */
  failure = null;
  /** Pictures of the records notifications are about, by "type:id" (null: none), a video's with its scrub sprite. @type {Map<string, { url: string, scrub?: unknown, at: number } | null>} */
  pictures = new Map();
  /** Picture elements by URL, reused across redraws so they do not load and blink again. @type {Map<string, HTMLImageElement>} */
  images = new Map();
  /** A load for new filters is on its way: the rows shown are the old ones, marked busy. */
  pending = false;
  /** A pending load has taken longer than QUIET_MS: "Loading…" replaces the old rows. */
  slow = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  slowTimer = undefined;
  loadingMore = false;
  /** Whether a project name was missing when the list was drawn (only then do arriving names redraw it). */
  waitingNames = false;
  /** The notes type, drawn with its own icon. @type {string | null} */
  notesType = null;
  pane = h("div", { class: "ct-split-list__pane" });
  listEl = h("ul", { class: "ct-inbox__list" });
  phone = matchMedia(PHONE);
  width = 380;
  onUnread = () => void this.load(true);
  onNames = () => {
    if (this.waitingNames) this.drawList();
  };
  onKey = (/** @type {KeyboardEvent} */ e) => this.triage(e);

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
    links.removeEventListener(NAMES_EVENT, this.onNames);
    window.removeEventListener("keydown", this.onKey);
    clearTimeout(this.slowTimer);
  }

  /** @param {Schema} schema */
  start(schema) {
    if (!this.isConnected) return;
    this.schema = schema;
    this.notesType = notesOf(schema)?.type.key ?? null;
    links.setTypes(schema.entityTypes);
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
    links.addEventListener(NAMES_EVENT, this.onNames);
    window.addEventListener("keydown", this.onKey);
    this.draw();
    void this.load(false);
  }

  /** @param {boolean} merge keep what is loaded and bring in the newest page */
  async load(merge) {
    const asked = { reason: this.reason, unread: this.onlyUnread };
    try {
      const data = await api("GET", inboxPath({ ...asked, limit: PAGE }));
      // A filter changed while this was on its way: its own load draws the list.
      if (!this.isConnected || asked.reason !== this.reason || asked.unread !== this.onlyUnread) return;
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
      this.failure = null;
      const first = !this.loaded;
      this.loaded = true;
      if (!merge) this.settle();
      this.draw();
      void this.loadPictures();
      // The first unread item opens beside the list on a desktop, so the person starts reading at once.
      if (first && this.detail && this.chosen === null) {
        const id = firstUnread(this.items);
        const item = this.items.find((x) => x.id === id);
        if (item) this.open(item);
      }
    } catch (e) {
      // An answer for filters no longer chosen says nothing about the list on screen.
      if (!this.isConnected || asked.reason !== this.reason || asked.unread !== this.onlyUnread) return;
      if (!merge) this.settle();
      if (merge && this.loaded) showError(t(errorMessageKey(e)));
      else {
        this.failure = t(errorMessageKey(e));
        this.draw();
      }
    }
  }

  async loadMore() {
    if (this.nextBefore === null || this.loadingMore || this.pending) return;
    const asked = { reason: this.reason, unread: this.onlyUnread };
    this.loadingMore = true;
    this.drawList();
    try {
      const data = await api("GET", inboxPath({ ...asked, before: this.nextBefore, limit: PAGE }));
      if (!this.isConnected || asked.reason !== this.reason || asked.unread !== this.onlyUnread) return;
      const known = new Set(this.items.map((x) => x.id));
      this.items = [...this.items, ...data.notifications.filter((/** @type {Item} */ x) => !known.has(x.id))];
      this.nextBefore = data.nextBefore ?? null;
      void this.loadPictures();
    } catch (e) {
      showError(t(errorMessageKey(e)));
    } finally {
      this.loadingMore = false;
      if (this.isConnected) this.drawList();
    }
  }

  /** A load for the chosen filters ended (with an answer or not): no longer pending. */
  settle() {
    this.pending = false;
    this.slow = false;
    clearTimeout(this.slowTimer);
  }

  /** The pictures of the records listed, one request per type, for those not asked yet (ADR-0028 thumbnails). */
  async loadPictures() {
    /** @type {Map<string, number[]>} */
    const missing = new Map();
    for (const item of this.items) {
      const key = `${item.type}:${item.recordId}`;
      if (this.pictures.has(key) || !this.schema || !entityType(this.schema, item.type)) continue;
      this.pictures.set(key, null);
      missing.set(item.type, [...(missing.get(item.type) ?? []), item.recordId]);
    }
    let changed = false;
    for (const [type, ids] of missing) {
      try {
        const { values } = await api("POST", "/columns", { type, ids: ids.slice(0, 1000), columns: [{ key: "pic", thumbnail: true }] });
        for (const [id, v] of Object.entries(values ?? {})) {
          const pic = /** @type {{ pic?: { url?: string, scrub?: unknown } | null }} */ (v)?.pic;
          if (pic?.url) {
            this.pictures.set(`${type}:${id}`, { url: pic.url, scrub: pic.scrub, at: Date.now() });
            changed = true;
          }
        }
      } catch {
        // Without pictures the list is still whole; the next load asks again for none of these.
      }
    }
    if (changed && this.isConnected) this.drawList();
  }

  /**
   * A webhook the server turned off on its own (ADR-0091), shown to administrators: which hook and why.
   * @param {Item} item
   */
  drawWebhookItem(item) {
    const reason = /** @type {string | null} */ (item.changes?.disabled_reason ?? null);
    const known = ["failing", "gone", "backlog", "run_as"];
    // The hook's page in Admin → Webhooks, where it is fixed and turned on again (ADR-0091).
    const hookKey = typeof item.changes?.key === "string" ? item.changes.key : null;
    const href = hookKey ? `/admin/webhooks/${encodeURIComponent(hookKey)}` : "/admin/webhooks";
    const go = () => {
      this.markRead(item);
      navigate(href);
    };
    return h(
      "li",
      {
        class: `ct-inbox__item${item.read ? "" : " ct-inbox__item--unread"}`,
        tabindex: "0",
        "data-notification": item.id,
        onclick: (e) => {
          // The link inside navigates by itself.
          if (/** @type {Element} */ (e.target).closest("a")) this.markRead(item);
          else go();
        },
        onkeydown: (e) => {
          const key = /** @type {KeyboardEvent} */ (e);
          if ((key.key !== "Enter" && key.key !== " ") || key.target !== key.currentTarget) return;
          key.preventDefault();
          go();
        },
      },
      h("span", { class: "ct-inbox__pic", "aria-hidden": "true" }, icon("shield")),
      h(
        "div",
        { class: "ct-inbox__main" },
        h(
          "div",
          { class: "ct-record-row__top" },
          h("span", { class: "ct-inbox__who" }, t("inbox.webhookWho")),
          h("time", { class: "ct-muted ct-num", datetime: item.at }, new Date(item.at).toLocaleString(locale(), { dateStyle: "short", timeStyle: "short" })),
        ),
        h("p", { class: "ct-inbox__text" }, t("inbox.webhookDisabled", { name: item.display ?? `#${item.recordId}` })),
        h("p", { class: "ct-inbox__excerpt" }, t(reason && known.includes(reason) ? `inbox.webhookReason.${reason}` : "inbox.webhookReason.other")),
        h("a", { class: "ct-link ct-inbox__webhook-link", href }, t("inbox.webhookOpen")),
      ),
    );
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
    this.drawList();
    /** @type {HTMLElement | null} */ (this.listEl.querySelector(`[data-notification="${item.id}"]`))?.scrollIntoView({ block: "nearest" });
  }

  /** @param {Item} item */
  markRead(item) {
    if (item.read) return;
    item.read = true;
    api("POST", "/notifications/read", { ids: [item.id] }).catch((e) => {
      item.read = false;
      this.drawList();
      showError(t(errorMessageKey(e)));
    });
  }

  /**
   * Keyboard triage (plan A4): j and k open the next and previous item, e marks the open one read and moves on. Not
   * while typing, and not with a dialog open.
   * @param {KeyboardEvent} e
   */
  triage(e) {
    // Not with a dialog or a menu open: the key belongs to them, and the record under a menu must not change.
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open], .ct-pop:popover-open")) return;
    const target = /** @type {Element | null} */ (e.target);
    if (target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
    const key = e.key.toLowerCase();
    if (key !== "j" && key !== "k" && key !== "e") return;
    const ids = this.visible().map((x) => x.id);
    if (key === "e" && this.chosen !== null) {
      const item = this.items.find((x) => x.id === this.chosen);
      if (item) this.markRead(item);
    }
    const id = step(ids, this.chosen, key === "k" ? "previous" : "next");
    const item = this.items.find((x) => x.id === id);
    if (item) {
      e.preventDefault();
      this.open(item);
      /** @type {HTMLElement | null} */ (this.listEl.querySelector(`[data-notification="${item.id}"]`))?.focus({ preventScroll: true });
    }
  }

  /** @param {string} url */
  image(url) {
    let img = this.images.get(url);
    if (!img) {
      img = /** @type {HTMLImageElement} */ (h("img", { src: url, alt: "", loading: "lazy", decoding: "async" }));
      this.images.set(url, img);
    }
    return img;
  }

  /** The items the list shows: with "unread only", the read ones leave it, except the one open. */
  visible() {
    return this.items.filter((item) => !this.onlyUnread || !item.read || item.id === this.chosen);
  }

  /** @param {Item} item */
  describe(item) {
    const type = this.schema?.entityTypes.find((x) => x.key === item.type);
    if (item.op === "create") return t("inbox.created", { type: type?.label ?? item.type });
    const fields = Object.keys(item.changes ?? {}).map((key) => type?.fields.find((f) => f.key === key)?.label ?? key);
    return fields.length ? t("inbox.changed", { fields: fields.join(", ") }) : t("inbox.updated", { type: type?.label ?? item.type });
  }

  /**
   * Changes the filters and loads the list for them; the open record stays. The old rows stay, marked busy, and give
   * way to "Loading…" only if the answer takes longer than QUIET_MS.
   */
  refilter() {
    this.failure = null;
    this.pending = true;
    this.slow = false;
    clearTimeout(this.slowTimer);
    this.slowTimer = setTimeout(() => {
      if (!this.pending || !this.isConnected) return;
      this.slow = true;
      this.drawList();
    }, QUIET_MS);
    this.draw();
    void this.load(false);
  }

  draw() {
    const chip = (/** @type {string} */ label, /** @type {boolean} */ on, /** @type {() => void} */ onclick) =>
      h("button", { type: "button", class: `ct-toggle-chip${on ? " ct-toggle-chip--on" : ""}`, "aria-pressed": String(on), onclick }, label);
    render(
      this.pane,
      h(
        "div",
        { class: "ct-split-list__head ct-inbox__head" },
        h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, t("nav.inbox")),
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
        h(
          "div",
          { class: "ct-inbox__tabs", role: "group", "aria-label": t("inbox.filters") },
          REASONS.map((r) =>
            chip(t(REASON_LABELS[r]), this.reason === r, () => {
              if (this.reason === r) return;
              this.reason = r;
              this.refilter();
            }),
          ),
          h("span", { class: "ct-inbox__sep", "aria-hidden": "true" }),
          chip(t("inbox.unread"), this.onlyUnread, () => {
            this.onlyUnread = !this.onlyUnread;
            this.refilter();
          }),
        ),
      ),
      this.listEl,
    );
    this.drawList();
  }

  drawList() {
    const schema = this.schema;
    if (!schema) return;
    const loading = !this.loaded || this.slow;
    // The keyboard stays on its notification across redraws.
    const focused = /** @type {HTMLElement | null} */ (document.activeElement?.closest?.("[data-notification]") ?? null);
    const focusId = focused && this.listEl.contains(focused) ? focused.dataset.notification : null;
    this.waitingNames = false;
    this.listEl.toggleAttribute("aria-busy", this.pending);
    this.listEl.classList.toggle("ct-inbox__list--busy", this.pending && !this.slow);
    const shown = this.visible();
    const state =
      this.failure !== null
        ? h(
            "li",
            { class: "ct-table__empty ct-form__error", role: "alert" },
            this.failure,
            " ",
            h("button", { type: "button", class: "ct-link-button", onclick: () => this.refilter() }, t("inbox.retry")),
          )
        : loading
          ? h("li", { class: "ct-table__empty ct-muted", role: "status" }, t("app.loading"))
          : shown.length === 0 && !this.pending
            ? h("li", { class: "ct-table__empty ct-muted" }, t(this.reason || this.onlyUnread ? "inbox.emptyFiltered" : "inbox.empty"))
            : null;
    render(
      this.listEl,
      state,
      state ? null : shown.map((item) => this.drawItem(schema, item)),
      !state && this.nextBefore !== null && !this.pending
        ? h(
            "li",
            { class: "ct-inbox__more" },
            h("button", { type: "button", class: "ct-link-button", disabled: this.loadingMore, onclick: () => void this.loadMore() }, this.loadingMore ? t("app.loading") : t("inbox.more")),
          )
        : null,
    );
    if (focusId) /** @type {HTMLElement | null} */ (this.listEl.querySelector(`[data-notification="${focusId}"]`))?.focus({ preventScroll: true });
  }

  /**
   * @param {Schema} schema
   * @param {Item} item
   */
  drawItem(schema, item) {
    if (item.type === "_webhook") return this.drawWebhookItem(item);
    const type = entityType(schema, item.type);
    const text = type ? excerpt(item.changes, type.fields) : null;
    const pic = this.pictures.get(`${item.type}:${item.recordId}`);
    const project = item.project !== null ? links.name({ type: "project", id: item.project }) : null;
    if (item.project !== null && project === undefined) this.waitingNames = true;
    return h(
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
      h("span", { class: "ct-inbox__pic", "aria-hidden": "true", ...(pic ? scrubAttrs(pic, pic.at) : {}) }, pic ? this.image(pic.url) : icon(item.type === this.notesType ? "message" : "layers")),
      h(
        "div",
        { class: "ct-inbox__main" },
        h(
          "div",
          { class: "ct-record-row__top" },
          h("span", { class: "ct-inbox__who" }, item.actor?.name ?? item.actor?.login ?? t("record.unknownAuthor")),
          h("time", { class: "ct-muted ct-num", datetime: item.at }, new Date(item.at).toLocaleString(locale(), { dateStyle: "short", timeStyle: "short" })),
        ),
        h(
          "p",
          { class: "ct-inbox__text" },
          this.describe(item),
          " ",
          h("a", { class: "ct-table__title", href: recordHref(schema, { type: item.type, id: item.recordId }, item.project), onclick: () => this.markRead(item) }, item.display ?? `#${item.recordId}`),
        ),
        text ? h("p", { class: "ct-inbox__excerpt" }, text) : null,
        project ? h("p", { class: "ct-inbox__project ct-muted" }, project) : null,
      ),
    );
  }
}
