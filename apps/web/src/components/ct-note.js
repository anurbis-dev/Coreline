// One note with its replies, live (ADR-0027): status change, reply box (optionally changing the status in the
// same transaction). /projects/:project/notes/:note

import { t } from "../i18n/index.js";
import { ApiError, api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { FormError, errorText } from "../lib/form.js";
import { formatValue } from "../lib/format.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { CHANGE_EVENT, LiveView } from "../lib/live-view.js";
import { NOTE, notesOf, replyOps, reviewHref } from "../lib/notes.js";
import { realtime } from "../lib/realtime.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";
import { byline } from "./ct-notes.js";
import { noteLinks } from "../lib/note-cards.js";
import { MEDIA_EVENT, NoteMedia, attachments, cardThumb, linkChips } from "./note-card.js";
import { NoteComposer } from "./note-composer.js";

/**
 * @typedef {NonNullable<ReturnType<typeof notesOf>>} Notes
 * @typedef {import("../lib/live-view.js").RecordData & { createdAt?: string }} Note
 */

export class CtNote extends HTMLElement {
  /** @type {{ project?: string, note?: string }} */
  params = {};
  /** @type {Notes | null} */
  notes = null;
  /** @type {(() => void)[]} */
  unsubscribes = [];
  fetch = async (/** @type {number[]} */ ids) => (await api("POST", "/query", { type: NOTE.type, filter: { field: "id", op: "in", value: ids }, limit: ids.length })).records;
  topic = new LiveView(this.fetch);
  thread = new LiveView(this.fetch);
  head = h("div", { class: "ct-note__head" });
  replies = h("ol", { class: "ct-note__thread", "aria-live": "polite" });
  message = h("p", { class: "ct-form__error", role: "alert" });
  /** Status for the reply box; empty keeps the current one. */
  replyStatus = h("select", { class: "ct-input ct-note__reply-status", "aria-label": t("notes.replyStatus") });
  /** The reply's composer (ADR-0067): text with @mentions, To and Cc, attachments; made once the schema is known. @type {NoteComposer | null} */
  composer = null;
  /** The review a mirrored note comes from (ADR-0042), once known; null for other notes. */
  /** @type {{ type: string, id: number, field: string, row: string, reply: string | null } | null} */
  source = null;
  /** Thumbnails of linked records and attachments' addresses (ADR-0067). */
  media = new NoteMedia();
  /** @type {import("../lib/schema.js").Schema | null} */
  schema = null;
  /** Replies as drawn, by id, with the key they were drawn from. @type {Map<number, { key: string, el: HTMLElement }>} */
  replyItems = new Map();
  frame = 0;
  onChange = () => {
    cancelAnimationFrame(this.frame);
    // Frames do not run in a background tab; a note changed there still shows when the tab comes back.
    if (document.hidden) setTimeout(() => this.isConnected && this.draw(), 100);
    else this.frame = requestAnimationFrame(() => this.draw());
  };

  get projectId() {
    return Number(this.params.project);
  }

  get noteId() {
    return Number(this.params.note);
  }

  connectedCallback() {
    render(this, h("p", { class: "ct-muted" }, t("app.loading")));
    loadSchema(this.projectId).then(
      (schema) => {
        if (!this.isConnected) return;
        links.setTypes(schema.entityTypes);
        this.schema = schema;
        this.notes = notesOf(schema);
        if (!this.notes) return render(this, h("p", {}, t("notes.unavailable")));
        this.start();
      },
      (e) => render(this, h("p", { class: "ct-form__error", role: "alert" }, errorText(e))),
    );
  }

  disconnectedCallback() {
    for (const u of this.unsubscribes) u();
    this.unsubscribes = [];
    links.removeEventListener(NAMES_EVENT, this.onChange);
    this.media.removeEventListener(MEDIA_EVENT, this.onChange);
    this.media.disconnect();
  }

  start() {
    const notes = /** @type {Notes} */ (this.notes);
    const ref = { type: NOTE.type, id: this.noteId };
    render(
      this.replyStatus,
      h("option", { value: "" }, t("notes.keepStatus")),
      notes.statuses.filter((s) => !s.hidden).map((s) => h("option", { value: s.key }, t("notes.setStatus", { status: s.label ?? s.key }))),
    );
    const send = h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("notes.send"));
    render(
      this,
      h("a", { class: "ct-grid__crumb", href: `/projects/${this.projectId}/notes` }, t("notes.back")),
      this.head,
      this.message,
      h("h2", { class: "ct-section-title" }, t("notes.replies")),
      this.replies,
      h(
        "form",
        {
          class: "ct-note__reply",
          onsubmit: async (e) => {
            e.preventDefault();
            send.disabled = true;
            try {
              await this.reply();
            } finally {
              send.disabled = false;
            }
          },
        },
        (this.composer = new NoteComposer({ fields: notes.type.fields, projectId: this.projectId, reply: true })).element,
        h("div", { class: "ct-note__reply-actions" }, this.replyStatus, send),
      ),
    );
    for (const view of [this.topic, this.thread]) view.addEventListener(CHANGE_EVENT, this.onChange);
    links.addEventListener(NAMES_EVENT, this.onChange);
    this.media.addEventListener(MEDIA_EVENT, this.onChange);
    this.unsubscribes = [
      realtime.subscribe({ type: NOTE.type, filter: { field: "id", op: "is", value: this.noteId } }, (msg) => this.topic.apply(msg)),
      realtime.subscribe({ type: NOTE.type, filter: { field: NOTE.replyTo, op: "is", value: ref }, sort: [{ field: "created_at", dir: "asc" }] }, (msg) => this.thread.apply(msg)),
    ];
    // A note mirrored from a review links to it; the server answers 404 for any other note, or a hidden review.
    api("GET", `/review-notes/${NOTE.type}/${this.noteId}`).then(
      (src) => {
        if (!this.isConnected) return;
        this.source = src;
        this.onChange();
      },
      () => {},
    );
  }

  /** @returns {Note | undefined} */
  current() {
    return /** @type {Note | undefined} */ (this.topic.records.get(this.noteId));
  }

  draw() {
    const notes = this.notes;
    if (!notes) return;
    if (this.topic.ready && this.topic.ids.length === 0) {
      document.title = `${t("notFound.title")} · ${t("app.name")}`;
      render(this.head, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("notes.missing")));
      return;
    }
    void this.topic.ensure(0, 1);
    void this.thread.ensure(0, this.thread.ids.length);
    const note = this.current();
    if (!note) return;
    const subject = String(note.fields[NOTE.subject] || t("notes.noSubject"));
    document.title = `${subject} · ${t("app.name")}`;
    const body = notes.type.fields.find((f) => f.key === NOTE.body);
    const schema = /** @type {import("../lib/schema.js").Schema} */ (this.schema);
    // What the note links to (ADR-0067): the record it is about with its thumbnail, other links, To and Cc, attachments.
    const l = noteLinks(notes.type.fields, note.fields);
    this.media.wantThumbs([l]);
    // Rebuilt only when something shown changed, so an open status picker is not replaced under the finger.
    // Asked for before the key: a read that failed on the network is tried again on a later draw.
    for (const f of l.files) this.media.file(NOTE.type, note.id, f.field.key, f.file);
    const names = [...l.links.map((x) => x.ref), ...l.people.flatMap((x) => x.refs)].map((r) => links.name(r) ?? "");
    const first = l.links[0]?.ref;
    const media = [first ? this.media.thumb(first) : null, ...l.files.map((f) => this.media.fileState(`${NOTE.type}:${note.id}:${f.field.key}:${f.file.id}`))];
    const src = this.source;
    // A note written in the version compare (ADR-0111) names the takes it was compared with.
    const takes = compareTakes(src);
    const key = JSON.stringify([note.version, byline(note), names, media, src, takes]);
    if (this.head.dataset.key !== key) {
      this.head.dataset.key = key;
      render(
        this.head,
        h("h1", { class: "ct-page-title", tabindex: "-1" }, subject),
        h(
          "div",
          { class: "ct-note__meta" },
          h(
            "select",
            { class: "ct-input ct-note__status", "aria-label": t("notes.status"), onchange: (e) => void this.setStatus(/** @type {HTMLSelectElement} */ (e.target).value) },
            notes.statuses.filter((s) => !s.hidden || s.key === note.fields[NOTE.status]).map((s) => h("option", { value: s.key, selected: s.key === note.fields[NOTE.status] }, s.label ?? s.key)),
          ),
          h("span", { class: "ct-muted" }, byline(note)),
          src ? h("a", { class: "ct-button ct-note__review", href: reviewHref(src) }, t(takes ? "notes.openCompare" : "notes.openReview")) : null,
        ),
        takes ? h("p", { class: "ct-muted ct-note__compare" }, t("notes.fromCompare", { takes })) : null,
        l.links.length || l.people.length ? h("div", { class: "ct-note__links" }, l.links.length ? cardThumb(schema, this.media, l, this.projectId) : null, linkChips(schema, l, this.projectId)) : null,
        h("p", { class: "ct-note__body" }, body ? formatValue(body, note.fields[NOTE.body]) : ""),
        attachments(this.media, { type: NOTE.type, id: note.id }, l, { large: true }),
      );
    }
    if (!this.thread.ready) return;
    render(
      this.replies,
      this.thread.ids.length === 0
        ? h("li", { class: "ct-muted" }, t("notes.noReplies"))
        : this.thread.ids.map((id) => {
            const reply = /** @type {Note | undefined} */ (this.thread.records.get(id));
            if (!reply) return h("li", { class: "ct-note__reply-item" }, h("span", { class: "ct-grid__placeholder" }));
            const rl = noteLinks(notes.type.fields, reply.fields);
            // A reply is built again only when it changed, so its pictures do not flicker on every redraw.
            for (const f of rl.files) this.media.file(NOTE.type, reply.id, f.field.key, f.file);
            const rkey = JSON.stringify([reply.version, byline(reply), rl.files.map((f) => this.media.fileState(`${NOTE.type}:${reply.id}:${f.field.key}:${f.file.id}`))]);
            const kept = this.replyItems.get(id);
            if (kept && kept.key === rkey) return kept.el;
            const el = h(
              "li",
              { class: "ct-note__reply-item" },
              h("p", { class: "ct-note__byline ct-muted" }, byline(reply)),
              h("p", { class: "ct-note__body" }, String(reply.fields[NOTE.body] ?? "")),
              attachments(this.media, { type: NOTE.type, id: reply.id }, rl, { large: true }),
            );
            this.replyItems.set(id, { key: rkey, el });
            return el;
          }),
    );
  }

  /** @param {string} status */
  async setStatus(status) {
    const note = this.current();
    if (!note) return;
    try {
      const { records } = await api("POST", "/batch", { ops: [{ op: "update", type: NOTE.type, id: note.id, version: note.version, fields: { [NOTE.status]: status } }] });
      if (records?.[0]) this.topic.put(records[0]);
      this.message.textContent = "";
    } catch (e) {
      this.message.textContent = e instanceof ApiError && e.status === 409 ? t("grid.conflict") : errorText(e);
      // Draw the header again so the select goes back to the saved status.
      delete this.head.dataset.key;
    }
    this.onChange();
  }

  async reply() {
    const note = this.current();
    const composer = this.composer;
    if (!note || !composer) return;
    try {
      const { body, fields } = await composer.read();
      await api("POST", "/batch", {
        ops: replyOps({ projectId: this.projectId, topic: note, body, fields, author: this.notes?.author ? (currentUser()?.person ?? null) : null, status: this.replyStatus.value || null }),
        // Where a "today" default counts the date (ADR-0030).
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      composer.clear();
      this.replyStatus.value = "";
      this.message.textContent = "";
    } catch (e) {
      this.message.textContent = e instanceof FormError ? e.message : e instanceof ApiError && e.status === 409 ? t("grid.conflict") : errorText(e);
    }
  }
}

/**
 * The takes a note written in compare was compared with (`GET /api/review-notes` `compare`, ADR-0111), by name, in
 * layer order; null for any other note. A name not loaded yet is asked for (NAMES_EVENT redraws).
 * @param {any} src
 * @returns {string | null}
 */
function compareTakes(src) {
  const takes = Array.isArray(src?.compare?.takes) ? src.compare.takes : [];
  if (takes.length < 2) return null;
  return takes.map((/** @type {{ type: string, id: number }} */ r) => links.name(r) ?? `${r.type} ${r.id}`).join(" · ");
}
