// What clients said about a record, on its page in the studio app (ADR-0099): the client decision with who made it,
// and the client threads (notes from clients, marked "From client", and the studio's client-visible replies), with a
// reply box that always writes a client-visible note. Hidden for records no client feedback applies to. The record
// page tells it when the record or the notes about it changed (live views, rule 5), and it reads the feedback again.
// A client's drawing (slice 4b) shows as its picture with "Open at f…", which opens the review screen on that frame;
// a reply can carry a picture of the studio's own (the note's attachment, read by the clients of that thread).
// A client note on a 3D version carries the view the client was looking at (ADR-0102): "Open at this view" opens the
// review screen with the model there.

import { locale, t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { viewToParam } from "../lib/model-view.js";
import { threads } from "../lib/client-site.js";
import { h, render } from "../lib/dom.js";
import { uploadFile } from "../lib/thumbnails.js";

/** @type {WeakMap<File, any>} the upload made for a picked picture, so a retried reply does not upload it again */
const uploaded = new WeakMap();
import { icon } from "../ui/icons.js";

/**
 * "f128 / 0:05+3" for a time and frame rate (Sight's frame label).
 * @param {number} time
 * @param {number} fps
 */
function frameLabel(time, fps) {
  const r = Math.max(1, Math.round(fps));
  const f = Math.max(0, Math.round(time * fps));
  const sec = Math.floor(f / r);
  const fr = f % r;
  const two = (/** @type {number} */ n) => String(n).padStart(2, "0");
  const hours = Math.floor(sec / 3600);
  const clock = `${hours ? `${hours}:${two(Math.floor(sec / 60) % 60)}` : Math.floor(sec / 60) % 60}:${two(sec % 60)}`;
  return `f${f} / ${clock}${fr ? `+${fr}` : ""}`;
}

/**
 * The review screen of the item's media field at a drawing's frame (`?t=` seconds; a picture opens as it is), or at a
 * 3D note's view (`?view=`, ADR-0102).
 * @param {{ type: string, id: number }} item
 * @param {{ field: string, t?: number, fps?: number | null, view?: import("../lib/model-view.js").ModelView }} frame
 */
export function frameHref(item, frame) {
  const path = `/review/${encodeURIComponent(item.type)}/${item.id}/${encodeURIComponent(frame.field)}`;
  if (frame.view) return `${path}?view=${viewToParam(frame.view)}`;
  return frame.fps ? `${path}?t=${Math.round(Number(frame.t) * 1e6) / 1e6}` : path;
}

/** @param {string} iso */
const when = (iso) => new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

export class CtClientFeedbackPanel extends HTMLElement {
  /** @type {{ type: string, id: number } | null} */
  item = null;
  /** @type {any} */
  data = null;
  /** @type {string | null} a load error's message key */
  failure = null;
  token = 0;
  /** What the record page last reported (record version and notes); a change reads the feedback again. */
  signature = "";
  timer = 0;
  /** @type {number | null} the note a reply box is open for (0: a new note for the clients) */
  replying = null;
  draft = "";
  /** @type {number | null} the group a new note is for (null: every group the item is shared with) */
  group = null;
  sending = false;
  /** @type {string | null} */
  sendError = null;
  /** @type {File | null} a picture chosen to go with the reply */
  picture = null;
  /** Whether the chosen picture is being uploaded (the send button says so). */
  uploading = false;

  connectedCallback() {
    this.classList.add("ct-client-feedback-panel");
  }

  /**
   * Points the panel at a record; the same record keeps what it shows.
   * @param {{ type: string, id: number }} item
   */
  setItem(item) {
    if (this.item && this.item.type === item.type && this.item.id === item.id) return;
    this.item = item;
    this.data = null;
    this.failure = null;
    this.replying = null;
    this.draft = "";
    this.group = null;
    this.sendError = null;
    this.picture = null;
    this.signature = "";
    this.hidden = true;
    void this.load();
  }

  /**
   * The record page's report of what it shows; a change is read again shortly (one read for a burst of changes).
   * @param {string} signature
   */
  changed(signature) {
    if (signature === this.signature) return;
    const first = this.signature === "";
    this.signature = signature;
    if (first) return;
    // Not cleared on disconnect: the record page moves this element on every redraw (it is kept, not rebuilt).
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      if (this.isConnected) void this.load();
    }, 150);
  }

  async load() {
    const item = this.item;
    if (!item) return;
    const token = ++this.token;
    try {
      const data = await api("GET", `/client-feedback/${encodeURIComponent(item.type)}/${item.id}`);
      if (token !== this.token) return;
      this.data = data;
      this.failure = null;
    } catch (e) {
      if (token !== this.token) return;
      // A record the reader cannot see, or a server without the feature: nothing to show.
      if (/** @type {any} */ (e)?.status === 404 || /** @type {any} */ (e)?.status === 403) this.data = { enabled: false };
      else this.failure = errorMessageKey(e);
    }
    this.draw();
  }

  /** Whether there is anything to show: shared with a client group, or feedback from before it was unshared. */
  get relevant() {
    const d = this.data;
    if (!d?.enabled) return false;
    return d.sharedWith.length > 0 || (d.notes?.length ?? 0) > 0 || !!d.decision?.current;
  }

  draw() {
    if (this.failure && !this.data) {
      this.hidden = false;
      render(
        this,
        h("h2", { class: "ct-record__panel-title" }, t("clientFeedback.title")),
        h("p", { class: "ct-form__error", role: "alert" }, t(this.failure), " ", h("button", { type: "button", class: "ct-link-button", onclick: () => void this.load() }, t("clientFeedback.retry"))),
      );
      return;
    }
    if (!this.relevant) {
      this.hidden = true;
      render(this);
      return;
    }
    this.hidden = false;
    const d = this.data;
    const focused = document.activeElement instanceof HTMLElement && this.contains(document.activeElement) ? document.activeElement.dataset.focus : undefined;
    render(
      this,
      h("h2", { class: "ct-record__panel-title" }, t("clientFeedback.title")),
      d.sharedWith.length
        ? h("p", { class: "ct-client-feedback-panel__shared ct-muted" }, t("clientFeedback.sharedWith", { groups: d.sharedWith.map((/** @type {any} */ g) => g.name).join(", ") }))
        : h("p", { class: "ct-client-feedback-panel__shared ct-muted" }, t("clientFeedback.notShared")),
      this.failure ? h("p", { class: "ct-form__error", role: "alert" }, t(this.failure)) : null,
      d.decision ? this.drawDecision(d.decision) : null,
      d.notes ? this.drawNotes(d.notes) : null,
    );
    if (focused) /** @type {HTMLElement | null} */ (this.querySelector(`[data-focus="${focused}"]`))?.focus();
  }

  /** @param {any} decision */
  drawDecision(decision) {
    const current = decision.current;
    const text = current ? String(decision.labels?.[current] ?? decision.value) : decision.value ? String(decision.value) : t("clientFeedback.noDecision");
    const who = decision.by ? (decision.by.client ? t("clientFeedback.byClient", { name: decision.by.name }) : t("clientFeedback.byStudio", { name: decision.by.name })) : decision.automation ? t("clientFeedback.byRule") : "";
    return h(
      "div",
      { class: "ct-client-feedback-panel__decision" },
      h("span", { class: "ct-client-feedback-panel__label" }, decision.label),
      h("strong", { class: `ct-client-feedback-panel__value${current ? ` ct-client-feedback-panel__value--${current}` : ""}` }, text),
      who || decision.at ? h("span", { class: "ct-muted" }, [who, decision.at ? when(decision.at) : ""].filter(Boolean).join(" · ")) : null,
    );
  }

  /** @param {any[]} notes */
  drawNotes(notes) {
    const d = this.data;
    const note = (/** @type {any} */ n, /** @type {boolean} */ reply) =>
      h(
        "li",
        { class: `ct-client-feedback-panel__note${reply ? " ct-client-feedback-panel__note--reply" : ""}` },
        h(
          "p",
          { class: "ct-client-feedback-panel__by" },
          n.author?.client ? h("span", { class: "ct-chip ct-chip--static ct-client-feedback-panel__from" }, t("clientFeedback.fromClient")) : null,
          h("strong", {}, n.author?.name ?? t("clientFeedback.unknownAuthor")),
          " · ",
          h("time", { datetime: n.createdAt }, when(n.createdAt)),
          !reply && n.group?.name ? h("span", { class: "ct-muted" }, ` · ${n.group.name}`) : null,
          !reply && n.group === null ? h("span", { class: "ct-muted" }, ` · ${t("clientFeedback.allGroups")}`) : null,
        ),
        h("p", { class: "ct-client-feedback-panel__body" }, n.text),
        this.attachment(n),
      );
    const list = threads(notes);
    return h(
      "div",
      { class: "ct-client-feedback-panel__notes" },
      list.length
        ? h(
            "ol",
            { class: "ct-client-feedback-panel__thread", "aria-live": "polite" },
            ...list.map((x) =>
              h(
                "li",
                { class: "ct-client-feedback-panel__topic" },
                h("ol", { class: "ct-client-feedback-panel__topic-notes" }, note(x.root, false), ...x.replies.map((r) => note(r, true))),
                d.canReply ? this.replyBox(x.root.id, x.replies.at(-1)?.id ?? x.root.id) : null,
              ),
            ),
          )
        : h("p", { class: "ct-muted" }, t("clientFeedback.noNotes")),
      d.canReply && d.sharedWith.length ? this.replyBox(0, null) : null,
    );
  }

  /**
   * A note's picture (a client's drawing, or a picture sent to the client) and the frame it was drawn on.
   * @param {any} n
   */
  attachment(n) {
    const a = n.attachment;
    const item = this.item;
    if ((!a && !n.frame) || !item) return null;
    const open = n.frame
      ? h(
          "a",
          { class: "ct-link-button ct-client-feedback-panel__frame", href: frameHref(item, n.frame) },
          n.frame.view ? t("clientFeedback.openAtView") : n.frame.fps ? t("clientFeedback.openAtFrame", { frame: frameLabel(n.frame.t, n.frame.fps) }) : t("clientFeedback.openInReview"),
        )
      : null;
    const pic = a?.preview
      ? h(
          "a",
          { class: "ct-client-feedback-panel__pic", href: a.url ?? a.preview, target: "_blank", rel: "noopener noreferrer", title: a.name },
          h("img", { src: a.thumb ?? a.preview, alt: t("clientFeedback.pictureAlt", { name: a.name }), loading: "lazy", decoding: "async" }),
        )
      : a?.url
        ? h("a", { class: "ct-client-feedback-panel__file", href: a.url, target: "_blank", rel: "noopener noreferrer", download: a.name }, icon("download"), " ", a.name)
        : null;
    return h("div", { class: "ct-client-feedback-panel__attachment" }, pic, open);
  }

  /**
   * A reply box (or the link that opens it); `root` 0 is a new note for the clients.
   * @param {number} root
   * @param {number | null} replyTo
   */
  replyBox(root, replyTo) {
    if (this.replying !== root) {
      return h(
        "button",
        {
          type: "button",
          class: "ct-link-button ct-client-feedback-panel__open",
          "data-focus": `open-${root}`,
          onclick: () => {
            this.replying = root;
            this.sendError = null;
            this.draw();
            /** @type {HTMLElement | null} */ (this.querySelector("[data-focus=reply-text]"))?.focus();
          },
        },
        root ? t("clientFeedback.replyToClient") : t("clientFeedback.newClientNote"),
      );
    }
    const d = this.data;
    const area = /** @type {HTMLTextAreaElement} */ (h("textarea", { class: "ct-input ct-client-feedback-panel__text", rows: "3", "data-focus": "reply-text", "aria-label": t("clientFeedback.replyLabel") }));
    area.value = this.draft;
    area.addEventListener("input", () => (this.draft = area.value));
    const groupPick =
      !root && d.sharedWith.length > 1
        ? h(
            "select",
            {
              class: "ct-input",
              "aria-label": t("clientFeedback.forGroup"),
              onchange: (/** @type {Event} */ e) => {
                const v = /** @type {HTMLSelectElement} */ (e.target).value;
                this.group = v ? Number(v) : null;
              },
            },
            h("option", { value: "", selected: this.group === null }, t("clientFeedback.allGroups")),
            ...d.sharedWith.map((/** @type {any} */ g) => h("option", { value: String(g.id), selected: this.group === g.id }, g.name)),
          )
        : null;
    return h(
      "form",
      {
        class: "ct-client-feedback-panel__reply",
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          void this.sendReply(replyTo, root ? null : this.group);
        },
      },
      area,
      // The audience is explicit: this box only writes notes the client reads.
      h("p", { class: "ct-client-feedback-panel__audience" }, t("clientFeedback.visibleToClient")),
      groupPick,
      d.canAttach ? this.picturePick() : null,
      this.sendError ? h("p", { class: "ct-form__error", role: "alert" }, this.sendError) : null,
      h(
        "div",
        { class: "ct-client-feedback-panel__actions" },
        h(
          "button",
          { type: "submit", class: "ct-button ct-button--primary", disabled: this.sending },
          this.uploading ? t("clientFeedback.uploading") : this.sending ? t("clientFeedback.sending") : t("clientFeedback.sendToClient"),
        ),
        h("button", { type: "button", class: "ct-button", disabled: this.sending, onclick: () => ((this.replying = null), (this.sendError = null), (this.picture = null), this.draw()) }, t("clientFeedback.cancel")),
      ),
    );
  }

  /** Choosing a picture for the reply, or the one chosen with a way to take it off. */
  picturePick() {
    if (this.picture) {
      return h(
        "p",
        { class: "ct-client-feedback-panel__picked" },
        t("clientFeedback.attached", { name: this.picture.name }),
        " ",
        h("button", { type: "button", class: "ct-link-button", disabled: this.sending, onclick: () => ((this.picture = null), this.draw()) }, t("clientFeedback.removeAttachment")),
      );
    }
    const input = /** @type {HTMLInputElement} */ (h("input", { type: "file", accept: "image/*", class: "ct-visually-hidden", tabindex: "-1" }));
    input.addEventListener("change", () => {
      this.picture = input.files?.[0] ?? null;
      this.draw();
    });
    return h(
      "p",
      { class: "ct-client-feedback-panel__picked" },
      input,
      h("button", { type: "button", class: "ct-link-button", disabled: this.sending, onclick: () => input.click() }, icon("plus"), " ", t("clientFeedback.attach")),
    );
  }

  /**
   * @param {number | null} replyTo
   * @param {number | null} group
   */
  async sendReply(replyTo, group) {
    const item = this.item;
    const text = this.draft.trim();
    if (!item || !text || this.sending) return;
    this.sending = true;
    this.sendError = null;
    this.draw();
    const token = this.token;
    try {
      // The picture goes up first (the studio's own upload), then rides along as the note's attachment.
      let attachment = null;
      if (this.picture) {
        this.uploading = true;
        this.draw();
        // A retry after a failed send attaches the file already uploaded for this pick.
        const picked = this.picture;
        attachment = uploaded.get(picked) ?? (await uploadFile(picked));
        uploaded.set(picked, attachment);
        this.uploading = false;
      }
      const data = await api("POST", `/client-feedback/${encodeURIComponent(item.type)}/${item.id}/replies`, { text, replyTo, group, attachment });
      if (token === this.token) {
        this.data = data;
        this.draft = "";
        this.replying = null;
        this.picture = null;
      }
    } catch (e) {
      if (token === this.token) this.sendError = t(errorMessageKey(e) === "error.network" ? "clientFeedback.sendNetwork" : "clientFeedback.sendFailed");
    } finally {
      this.sending = false;
      this.uploading = false;
    }
    this.draw();
  }
}
