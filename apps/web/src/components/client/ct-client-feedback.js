// A client's feedback on one shared item (ADR-0099), in the review player's side panel: the decision (Approve /
// Request changes, with an optional comment) and the client thread (the client group's notes and the studio's replies
// marked for the client). Everything comes from and goes to /api/client/items/:type/:id/...; nothing else is read.
// The thread and the decision stay live over the client channel (slice 5): a studio reply or a colleague's decision
// is applied by key as it happens.
// With a drawing on the frame (slice 4b), a note or reply carries the flattened picture and the frame: the player
// (ct-client-review.js) makes the picture, it is stored through …/pictures, then the note attaches it.

import { locale, t } from "../../i18n/index.js";
import { api, errorMessageKey } from "../../lib/api.js";
import { threads } from "../../lib/client-site.js";
import { h, render } from "../../lib/dom.js";
import { frameOf } from "../../lib/client-drawing.js";
import { icon } from "../../ui/icons.js";
import { waitLabel } from "./ct-client-app.js";
import { clientLive } from "../../lib/client-live.js";

/** Longest note the server takes (MAX_NOTE_TEXT). */
const MAX_TEXT = 10_000;

/** @param {string} iso */
function when(iso) {
  return new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

/**
 * Who a note or decision is from, as the client may know it: themself, a member of their group by name, the studio, or
 * another client.
 * @param {any} by
 */
export function whoLabel(by) {
  if (!by) return "";
  if (by.you) return t("client.feedback.you");
  if (by.studio) return t("client.feedback.studio");
  if (by.otherClient) return t("client.feedback.otherClient");
  return String(by.name ?? "");
}

export class CtClientFeedback extends HTMLElement {
  /** @type {{ type: string, id: number } | null} */
  item = null;
  /** @type {any} the last answer of the server */
  data = null;
  token = 0;
  /** A send in flight: the buttons wait for it. */
  busy = false;
  /** @type {"decision" | "note" | "reply" | null} where the send in flight was started */
  sendingAt = null;
  /** @type {"approve" | "changes" | null} the decision whose confirm box is open */
  confirming = null;
  /** @type {number | null} the note a reply box is open for */
  replying = null;
  /** @type {string | null} the last send's error, shown where it happened */
  error = null;
  /** @type {"decision" | "note" | "reply" | null} */
  errorAt = null;
  /** Text kept across draws (a failed send keeps it). */
  drafts = { decision: "", note: "", reply: "" };
  /** The live view of this item's feedback. @type {{ stop: () => void, replace: (body: any) => void } | null} */
  live = null;

  /** A live change arrived while the client was typing: drawn once the text box is left. */
  pending = false;
  /** A press is under way in the panel (its click must reach the button it started on before a redraw). */
  pressing = false;
  /** @type {import("./ct-client-review.js").DrawingPlayer | null} the player on screen, for drawings */
  player = null;
  /** Whether the server stores drawings with client notes (its feedback answer says). */
  drawingsOn = false;
  /** @type {((on: boolean) => void) | null} told when the server's answer says whether drawings are on */
  onDrawingsKnown = null;
  /** @type {"note" | "reply" | null} where a send in flight is storing its picture (the button says so) */
  storingAt = null;
  /** @type {{ key: string, id: number } | null} the picture stored for the drawing a failed send carried, reused by a retry */
  storedPicture = null;
  /** @type {string | null} a note sent without the frame under its drawing (the frame could not be read), said once */
  notice = null;

  connectedCallback() {
    this.classList.add("ct-client-feedback");
    if (!this.dataset.liveWired) {
      this.dataset.liveWired = "1";
      this.addEventListener(
        "pointerdown",
        () => {
          this.pressing = true;
          window.addEventListener("pointerup", () => setTimeout(() => (this.pressing = false), 0), { once: true });
        },
        true,
      );
      this.addEventListener("focusout", () => {
        if (!this.pending) return;
        // After the press that moved focus has clicked (a Send or Cancel button redraws by itself).
        const flush = () => setTimeout(() => this.pending && !this.typing() && this.draw(), 0);
        if (this.pressing) window.addEventListener("pointerup", flush, { once: true });
        else flush();
      });
    }
    void this.load();
  }

  /** Whether the client is typing in one of the panel's text boxes (a redraw would replace it and close a phone's keyboard). */
  typing() {
    const el = document.activeElement;
    return el instanceof HTMLTextAreaElement && this.contains(el);
  }

  disconnectedCallback() {
    this.token++;
    this.live?.stop();
    this.live = null;
  }

  /** Keeps the feedback live from the body just read; each change is drawn (drafts, open boxes and focus stay). @param {any} data */
  follow(data) {
    this.live?.stop();
    const token = this.token;
    const it = /** @type {{ type: string, id: number }} */ (this.item);
    this.live = clientLive.subscribe({ view: "feedback", type: it.type, id: it.id }, data, (fresh) => {
      if (token !== this.token) return;
      this.data = fresh;
      if (this.typing()) this.pending = true;
      else this.draw();
    });
  }

  get base() {
    const it = /** @type {{ type: string, id: number }} */ (this.item);
    return `/client/items/${encodeURIComponent(it.type)}/${it.id}`;
  }

  async load() {
    const token = ++this.token;
    if (!this.item) return;
    if (!this.data) render(this, waitLabel(t("client.feedback.loading")));
    try {
      const data = await api("GET", `${this.base}/feedback`);
      if (token !== this.token) return;
      this.data = data;
      this.drawingsOn = !!data?.drawings && !!data?.notes;
      this.onDrawingsKnown?.(this.drawingsOn);
      this.draw();
      this.follow(data);
    } catch (e) {
      if (token !== this.token) return;
      render(
        this,
        h(
          "div",
          { class: "ct-client-feedback__failed", role: "alert" },
          h("p", {}, t(errorMessageKey(e) === "error.network" ? "client.serverUnreachable" : "client.feedback.loadFailed")),
          h("button", { type: "button", class: "ct-button", onclick: () => void this.load() }, t("client.retry")),
        ),
      );
    }
  }

  /**
   * Sends one change; on success the server's fresh answer is drawn, on failure the error shows where it happened and
   * the typed text stays.
   * @param {"decision" | "note" | "reply"} at
   * @param {() => Promise<any>} send
   * @param {() => void} done
   */
  async send(at, send, done) {
    if (this.busy) return;
    this.busy = true;
    this.sendingAt = at;
    this.error = null;
    this.errorAt = null;
    this.notice = null;
    this.draw();
    const token = this.token;
    try {
      const data = await send();
      if (token !== this.token) return;
      this.data = data;
      this.live?.replace(data);
      done();
    } catch (e) {
      if (token !== this.token) return;
      const key = errorMessageKey(e);
      const status = /** @type {any} */ (e)?.status;
      this.error = t(
        key === "error.network"
          ? "client.feedback.sendNetwork"
          : status === 404
            ? "client.feedback.sendGone"
            : status === 413 || status === 429
              ? "client.draw.tooLarge"
              : /** @type {any} */ (e)?.code === "drawing_moved"
                ? this.player?.model
                  ? "client.model.moved"
                  : "client.draw.moved"
                : "client.feedback.sendFailed",
      );
      this.errorAt = at;
    } finally {
      this.busy = false;
      this.sendingAt = null;
      this.storingAt = null;
    }
    if (token === this.token) this.draw();
  }

  /**
   * A note or reply, with the drawing on the frame when there is one: the picture is stored first, then the note
   * attaches it; once the note is in, the drawing is cleared from the frame. A failure keeps the text and the drawing.
   * @param {"note" | "reply"} at
   * @param {{ text: string, replyTo?: number }} body
   */
  async sendNote(at, body) {
    const player = this.drawingsOn ? this.player : null;
    /** @type {string[]} */
    let sent = [];
    let frameMissing = false;
    await this.send(
      at,
      async () => {
        // The line under the box told the client which drawing goes with the note: that one is sent, or none at all.
        const expected = player?.pending() ?? null;
        const drawing = expected && player ? await player.capture() : null;
        if (expected && !drawing) throw Object.assign(new Error("drawing_moved"), { code: "drawing_moved" });
        /** @type {Record<string, unknown>} */
        const extra = {};
        if (drawing) {
          // A retry of a failed send stores the same drawing once (an unused picture can be attached later).
          const key = `${this.base}|${drawing.ids.join(",")}|${JSON.stringify(drawing.frame)}|${drawing.blob.size}`;
          let id = this.storedPicture?.key === key ? this.storedPicture.id : null;
          if (id === null) {
            this.storingAt = at;
            this.draw();
            const pic = await api("POST", `${this.base}/pictures?name=${encodeURIComponent(drawing.name)}`, drawing.blob);
            this.storingAt = null;
            id = Number(pic.id);
            this.storedPicture = { key, id };
          }
          extra.attachment = id;
          extra.frame = drawing.frame;
          sent = drawing.ids;
          frameMissing = drawing.frameMissing;
        } else if (at === "note") {
          // A new note on a 3D version carries the view on screen (ADR-0102): the studio opens the model there.
          const view = this.player?.view?.() ?? null;
          if (view) extra.frame = view;
        }
        return api("POST", `${this.base}/notes`, { ...body, ...extra });
      },
      () => {
        this.storedPicture = null;
        if (frameMissing) this.notice = t("client.draw.frameMissing");
        if (at === "note") this.drafts.note = "";
        else {
          this.replying = null;
          this.drafts.reply = "";
        }
        if (sent.length) void player?.clear(sent);
      },
    );
  }

  /** The player's drawings changed or the playhead moved: the note boxes' drawing line says what goes with a note. */
  drawingChanged() {
    for (const el of this.querySelectorAll("[data-drawing-line]")) render(/** @type {HTMLElement} */ (el), ...this.drawingLineContent(el.getAttribute("data-drawing-line") === "note"));
  }

  /**
   * What a note box says about the drawing: what goes with the note, or an offer to draw.
   * @param {boolean} forNote
   */
  drawingLineContent(forNote) {
    const p = this.player;
    if (!p?.drawable()) return [];
    // A new note on a model carries the view on screen (ADR-0102), with or without a drawing: the box says so.
    const viewLine = p.model && forNote ? h("span", { class: "ct-client-feedback__view-note" }, t("client.model.viewGoes")) : null;
    if (!this.drawingsOn) return viewLine ? [icon("box"), viewLine] : [];
    const pending = p.pending();
    if (pending) {
      return [
        icon("pencil"),
        h("span", {}, p.model ? t("client.model.goesWithView") : pending.label ? t("client.draw.goesWithFrame", { frame: pending.label }) : t("client.draw.goesWith")),
      ];
    }
    return [
      h(
        "button",
        { type: "button", class: "ct-link-button", disabled: this.busy, onclick: () => p.startDrawing() },
        icon("pencil"),
        " ",
        t(p.model ? "client.model.drawOffer" : "client.draw.offer"),
      ),
      viewLine,
    ];
  }

  /**
   * The line in a note box; filled in place (typing in the box is never redrawn under the client). The new note's box
   * also says that the view goes with the note on a model (a reply carries a view only with a drawing).
   * @param {boolean} forNote
   */
  drawingLine(forNote) {
    const el = h("p", { class: "ct-client-feedback__drawing", "data-drawing-line": forNote ? "note" : "reply", "aria-live": "polite" });
    render(el, ...this.drawingLineContent(forNote));
    return el;
  }

  /**
   * A note's drawing or attachment: the picture (opens full size), its frame (moves the player there).
   * @param {any} n
   */
  noteAttachment(n) {
    const a = n.attachment;
    if (!a && !n.frame) return null;
    const frameLabel = n.frame && n.frame.fps ? frameOf(n.frame.t, n.frame.fps).label : "";
    const jump = n.frame?.view
      ? h(
          "button",
          { type: "button", class: "ct-link-button ct-client-feedback__frame", title: t("client.model.toView"), onclick: () => void this.player?.seek(n.frame) },
          icon("box"),
          " ",
          t("client.model.view"),
        )
      : n.frame && n.frame.fps
        ? h(
            "button",
            {
              type: "button",
              class: "ct-link-button ct-client-feedback__frame",
              title: t("client.draw.toFrame"),
              onclick: () => void this.player?.seek(n.frame),
            },
            t("client.draw.frame", { frame: frameLabel }),
          )
        : null;
    const pic = a?.preview
      ? h("a", { class: "ct-client-feedback__pic", href: a.url ?? a.preview, target: "_blank", rel: "noopener noreferrer", title: a.name }, h("img", { src: a.thumb ?? a.preview, alt: t("client.draw.pictureAlt", { name: a.name }), loading: "lazy", decoding: "async" }))
      : a?.url
        ? h("a", { class: "ct-client-feedback__file", href: a.url, target: "_blank", rel: "noopener noreferrer", download: a.name }, icon("download"), " ", a.name)
        : null;
    return h("div", { class: "ct-client-feedback__attachment" }, pic, jump);
  }

  /** @param {"decision" | "note" | "reply"} at */
  errorLine(at) {
    if (this.errorAt === at && this.error) return h("p", { class: "ct-form__error", role: "alert" }, this.error);
    return at === "note" && this.notice ? h("p", { class: "ct-client-feedback__notice", role: "status" }, this.notice) : null;
  }

  draw() {
    this.pending = false;
    const d = this.data;
    if (!d || (!d.decision && !d.notes)) {
      render(this);
      this.hidden = true;
      return;
    }
    this.hidden = false;
    const focus = document.activeElement instanceof HTMLElement && this.contains(document.activeElement) ? document.activeElement.dataset.focus : undefined;
    render(this, d.decision ? this.drawDecision(d.decision) : null, d.notes ? this.drawNotes(d.notes) : null);
    if (focus) /** @type {HTMLElement | null} */ (this.querySelector(`[data-focus="${focus}"]`))?.focus();
  }

  /** @param {any} decision */
  drawDecision(decision) {
    const current = /** @type {"approve" | "changes" | null} */ (decision.current);
    const label = (/** @type {"approve" | "changes"} */ k) => String(decision.labels?.[k] ?? k);
    const state = current
      ? h(
          "p",
          { class: `ct-client-feedback__state ct-client-feedback__state--${current}` },
          h("strong", {}, label(current)),
          decision.by ? ` · ${t("client.feedback.decidedBy", { name: whoLabel(decision.by) })}` : "",
          decision.at ? ` · ${when(decision.at)}` : "",
        )
      : h("p", { class: "ct-client-feedback__state ct-muted" }, t("client.feedback.noDecision"));
    const choose = (/** @type {"approve" | "changes"} */ k) =>
      h(
        "button",
        {
          type: "button",
          class: `ct-button ct-client-feedback__choice ct-client-feedback__choice--${k}${this.confirming === k ? " ct-button--primary" : ""}`,
          "aria-pressed": String(current === k),
          "data-focus": `choose-${k}`,
          disabled: this.busy,
          onclick: () => {
            this.confirming = this.confirming === k ? null : k;
            this.error = null;
            this.draw();
            /** @type {HTMLElement | null} */ (this.querySelector("[data-focus=decision-text]"))?.focus();
          },
        },
        k === "approve" ? t("client.feedback.approve") : t("client.feedback.requestChanges"),
      );
    const k = this.confirming;
    const confirm = k
      ? h(
          "form",
          {
            class: "ct-client-feedback__confirm",
            onsubmit: (/** @type {Event} */ e) => {
              e.preventDefault();
              const comment = this.data?.notes ? this.drafts.decision.trim() : "";
              void this.send("decision", () => api("PUT", `${this.base}/decision`, { decision: k, comment: comment || null }), () => {
                this.confirming = null;
                this.drafts.decision = "";
              });
            },
          },
          // A comment is a client note: only when client notes are set up.
          this.data?.notes ? h("label", { class: "ct-client-feedback__label", for: "ct-client-decision-text" }, k === "approve" ? t("client.feedback.approveComment") : t("client.feedback.changesComment")) : null,
          this.data?.notes ? this.textarea("ct-client-decision-text", "decision", k === "approve" ? t("client.feedback.approvePlaceholder") : t("client.feedback.changesPlaceholder")) : null,
          this.errorLine("decision"),
          h(
            "div",
            { class: "ct-client-feedback__actions" },
            h("button", { type: "submit", class: "ct-button ct-button--primary", disabled: this.busy }, this.sendingAt === "decision" ? t("client.feedback.saving") : k === "approve" ? t("client.feedback.confirmApprove") : t("client.feedback.confirmChanges")),
            h("button", { type: "button", class: "ct-button", disabled: this.busy, onclick: () => ((this.confirming = null), (this.error = null), this.draw()) }, t("client.feedback.cancel")),
          ),
        )
      : null;
    return h(
      "section",
      { class: "ct-client-feedback__decision", "aria-label": t("client.feedback.decisionTitle") },
      h("h3", { class: "ct-client-feedback__title" }, t("client.feedback.decisionTitle")),
      state,
      h("div", { class: "ct-client-feedback__choices" }, choose("approve"), choose("changes")),
      current && !k ? h("p", { class: "ct-client-feedback__hint ct-muted" }, t("client.feedback.canChange")) : null,
      confirm,
    );
  }

  /**
   * @param {string} id
   * @param {"decision" | "note" | "reply"} key
   * @param {string} placeholder
   */
  textarea(id, key, placeholder) {
    const area = /** @type {HTMLTextAreaElement} */ (h("textarea", { id, class: "ct-input ct-client-feedback__text", rows: "3", maxlength: String(MAX_TEXT), placeholder, "data-focus": `${key}-text` }));
    area.value = this.drafts[key];
    area.addEventListener("input", () => (this.drafts[key] = area.value));
    return area;
  }

  /** @param {any[]} notes */
  drawNotes(notes) {
    const list = threads(notes);
    const note = (/** @type {any} */ n, /** @type {boolean} */ reply) =>
      h(
        "li",
        { class: `ct-client-feedback__note${reply ? " ct-client-feedback__note--reply" : ""}${n.author?.studio ? " ct-client-feedback__note--studio" : ""}` },
        h("p", { class: "ct-client-feedback__by" }, h("strong", {}, whoLabel(n.author)), " · ", h("time", { datetime: n.createdAt }, when(n.createdAt))),
        h("p", { class: "ct-client-feedback__body" }, n.text),
        this.noteAttachment(n),
      );
    const replyBox = (/** @type {number} */ root) =>
      this.replying === root
        ? h(
            "form",
            {
              class: "ct-client-feedback__reply",
              onsubmit: (/** @type {Event} */ e) => {
                e.preventDefault();
                const text = this.drafts.reply.trim();
                if (!text) return;
                const last = list.find((x) => x.root.id === root)?.replies.at(-1)?.id ?? root;
                void this.sendNote("reply", { text, replyTo: last });
              },
            },
            h("label", { class: "ct-visually-hidden", for: "ct-client-reply-text" }, t("client.feedback.replyLabel")),
            this.textarea("ct-client-reply-text", "reply", t("client.feedback.replyPlaceholder")),
            this.drawingLine(false),
            this.errorLine("reply"),
            h(
              "div",
              { class: "ct-client-feedback__actions" },
              h(
                "button",
                { type: "submit", class: "ct-button ct-button--primary", disabled: this.busy },
                this.storingAt === "reply" ? t("client.draw.storing") : this.sendingAt === "reply" ? t("client.feedback.sending") : t("client.feedback.sendReply"),
              ),
              h("button", { type: "button", class: "ct-button", disabled: this.busy, onclick: () => ((this.replying = null), (this.error = null), this.draw()) }, t("client.feedback.cancel")),
            ),
          )
        : h(
            "button",
            {
              type: "button",
              class: "ct-link-button ct-client-feedback__reply-link",
              "data-focus": `reply-${root}`,
              onclick: () => {
                this.replying = root;
                this.error = null;
                this.draw();
                /** @type {HTMLElement | null} */ (this.querySelector("[data-focus=reply-text]"))?.focus();
              },
            },
            t("client.feedback.reply"),
          );
    return h(
      "section",
      { class: "ct-client-feedback__notes", "aria-label": t("client.feedback.notesTitle") },
      h("h3", { class: "ct-client-feedback__title" }, t("client.feedback.notesTitle"), notes.length ? h("span", { class: "ct-client-feedback__count" }, String(notes.length)) : null),
      list.length
        ? h(
            "ol",
            { class: "ct-client-feedback__thread", "aria-live": "polite" },
            ...list.map((x) => h("li", { class: "ct-client-feedback__topic" }, h("ol", { class: "ct-client-feedback__topic-notes" }, note(x.root, false), ...x.replies.map((r) => note(r, true))), replyBox(x.root.id))),
          )
        : h("p", { class: "ct-client-feedback__empty ct-muted" }, t("client.feedback.noNotes")),
      h(
        "form",
        {
          class: "ct-client-feedback__new",
          onsubmit: (/** @type {Event} */ e) => {
            e.preventDefault();
            const text = this.drafts.note.trim();
            if (!text) return;
            void this.sendNote("note", { text });
          },
        },
        h("label", { class: "ct-client-feedback__label", for: "ct-client-note-text" }, t("client.feedback.newNote")),
        this.textarea("ct-client-note-text", "note", t("client.feedback.notePlaceholder")),
        this.drawingLine(true),
        h("p", { class: "ct-client-feedback__hint ct-muted" }, t("client.feedback.whoSees")),
        this.errorLine("note"),
        h(
          "div",
          { class: "ct-client-feedback__actions" },
          h(
            "button",
            { type: "submit", class: "ct-button ct-button--primary", disabled: this.busy },
            this.storingAt === "note" ? t("client.draw.storing") : this.sendingAt === "note" ? t("client.feedback.sending") : t("client.feedback.addNote"),
          ),
        ),
      ),
    );
  }
}
