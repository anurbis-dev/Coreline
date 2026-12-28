// The dailies note box of a screening (ADR-0066): under the player, one note per author, item and session, linked to
// the item and the playlist, saved as the user types and before the screening moves to another item. Text that could
// not be saved is never dropped: it stays with its item and comes back, marked unsaved, when the item is shown again.
// Its head says which item the text goes on (ADR-0113): picture, name, type, the records it belongs to, take, place in
// the list and the frame on screen, which "Insert frame" quotes in the text (notes have no frame field).

import { t } from "../i18n/index.js";
import { ApiError, api } from "../lib/api.js";
import { dailiesOp, dailiesQuery, pickNote } from "../lib/dailies.js";
import { h, render } from "../lib/dom.js";
import { NOTE, noteAnchor, notesOf } from "../lib/notes.js";
import { realtime } from "../lib/realtime.js";
import { loadSchema } from "../lib/schema.js";
import { insertAt } from "../lib/screen-context.js";
import { currentUser } from "../lib/session.js";

/**
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {import("../lib/dailies.js").DailiesFields} DailiesFields
 * @typedef {{ id: number, version: number }} Held
 * @typedef {{ name: string, href?: string | null, typeLabel?: string, thumb?: string, parents?: { field: string, name: string, href?: string | null }[],
 *   take?: number | null, position?: string }} ItemContext what the head shows about the item
 * @typedef {{ api: typeof api, subscribe: typeof realtime.subscribe, loadSchema: typeof loadSchema, author: () => Ref | null }} Deps
 *   the server, live views, schema and signed-in person the box uses (replaced in tests)
 */

/** Typing pauses this long before the note is saved. */
const SAVE_MS = 800;

/** @param {Ref} r */
const keyOf = (r) => `${r.type}:${r.id}`;

export class DailiesNote {
  /**
   * @param {{ list: Ref, listName: string, projectId: number | null, session: string, deps?: Partial<Deps> }} o
   */
  constructor(o) {
    /** @type {Deps} */
    this.deps = {
      api,
      subscribe: (q, on) => realtime.subscribe(q, on),
      loadSchema,
      author: () => /** @type {Ref | null} */ (currentUser()?.person ?? null),
      ...(o.deps ?? {}),
    };
    this.list = o.list;
    this.listProject = o.projectId;
    this.session = o.session;
    this.subject = t("dailies.subject", { list: o.listName, date: o.session });
    /** @type {Ref | null} */
    this.item = null;
    this.itemName = "";
    /** The project the note goes in: the list's, else the item's. @type {number | null} */
    this.projectId = o.projectId;
    /** @type {Held | null} */
    this.note = null;
    /** The text last saved (or loaded): typing that returns to it saves nothing. */
    this.saved = "";
    /** Text of items that could not be saved, by item, kept until it is. @type {Map<string, string>} */
    this.unsaved = new Map();
    /** A newer text of the note from elsewhere while this one had changes: shown, never overwritten silently. */
    this.conflict = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.timer = undefined;
    /** @type {Promise<boolean> | null} the save running */
    this.saving = null;
    this.token = 0;
    /** @type {DailiesFields | null} */
    this.fields = null;
    /** @type {(() => void) | null} the note's live subscription */
    this.unwatch = null;
    /** What the head shows about each item, by item: set as the item's record is read. @type {Map<string, ItemContext>} */
    this.contexts = new Map();
    /** The frame on screen and the item it is on. @type {{ key: string, tag: string } | null} */
    this.frame = null;
    this.thumb = h("span", { class: "ct-dailies__thumb", "aria-hidden": "true" });
    this.title = h("span", { class: "ct-dailies__item" });
    this.meta = h("span", { class: "ct-dailies__meta ct-muted" });
    this.frameTag = h("span", { class: "ct-dailies__frame ct-num", hidden: true });
    this.frameBtn = h("button", { type: "button", class: "ct-button ct-button--quiet ct-dailies__insert", hidden: true, title: t("dailies.insertFrameTitle"), onclick: () => this.insertFrame() }, t("dailies.insertFrame"));
    this.state = h("span", { class: "ct-dailies__state ct-muted", role: "status", "aria-live": "polite" });
    this.area = /** @type {HTMLTextAreaElement} */ (h("textarea", { class: "ct-input ct-dailies__text", rows: 3, placeholder: t("dailies.placeholder"), "aria-label": t("dailies.label"), disabled: true }));
    this.area.addEventListener("input", () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.flush(), SAVE_MS);
    });
    // Leaving the box saves at once; so does leaving the tab (a reload or a closed tab would lose the last words).
    this.area.addEventListener("blur", () => void this.flush());
    this.onHidden = () => {
      if (document.visibilityState === "hidden") void this.flush();
    };
    document.addEventListener("visibilitychange", this.onHidden);
    this.element = h(
      "section",
      { class: "ct-dailies", "aria-label": t("dailies.label") },
      h(
        "header",
        { class: "ct-dailies__head" },
        this.thumb,
        h("span", { class: "ct-dailies__what" }, h("span", { class: "ct-dailies__line" }, h("span", { class: "ct-dailies__label" }, t("dailies.on")), this.title), this.meta),
        h("span", { class: "ct-review__spacer" }),
        this.frameTag,
        this.frameBtn,
        this.state,
      ),
      this.area,
    );
  }

  /** The note fields this project has: the item link, the author, the playlist link. */
  async noteFields() {
    if (this.fields) return this.fields;
    const schema = await this.deps.loadSchema(this.listProject ?? undefined);
    const notes = notesOf(schema);
    if (!notes) return (this.fields = { about: null, author: null, playlist: null });
    const anchor = noteAnchor(notes, this.list.type);
    this.fields = { about: notes.about, author: notes.author, playlist: anchor && anchor.key !== notes.about?.key ? anchor : null };
    return this.fields;
  }

  /** @returns {Ref | null} */
  author() {
    return this.deps.author();
  }

  /**
   * Shows the note of another item. The text typed for the leaving one is saved first; if that fails, it is kept for
   * that item (and a message says so) rather than lost.
   * @param {Ref} item
   * @param {string} name
   */
  async show(item, name) {
    const token = ++this.token;
    clearTimeout(this.timer);
    // Nothing typed while the leaving item's text is being saved: it would land on neither item.
    this.area.disabled = true;
    this.drawFrame();
    const leaving = this.item;
    const ok = await this.flush({ force: true });
    if (leaving && !ok && this.area.value !== this.saved) this.unsaved.set(keyOf(leaving), this.area.value);
    if (token !== this.token) return;
    this.stopWatching();
    this.item = item;
    this.itemName = name;
    this.note = null;
    this.saved = "";
    this.conflict = false;
    this.drawContext();
    this.area.value = "";
    this.setState(t("app.loading"));
    try {
      const f = await this.noteFields();
      const author = this.author();
      const targets = /** @type {{ targets?: string[] } | null} */ (f.about)?.targets ?? [];
      if (!f.about || !targets.includes(item.type)) return this.unavailable(t("dailies.cannotLink"));
      if (!f.author) return this.unavailable(t("dailies.noAuthorField"));
      if (!author) return this.unavailable(t("dailies.noPerson"));
      // A list outside any project: the note goes in the item's project.
      if (this.listProject === null) this.projectId = (await this.deps.api("GET", `/records/${item.type}/${item.id}`))?.projectId ?? null;
      const found = await this.find(item, f, author);
      if (token !== this.token) return;
      if (found) this.hold(found);
      const pending = this.unsaved.get(keyOf(item));
      this.area.disabled = false;
      this.drawFrame();
      if (pending !== undefined) {
        this.area.value = pending;
        this.setState(t("dailies.notSaved"), "retry");
      } else this.setState(found ? t("dailies.saved") : "");
    } catch {
      if (token !== this.token) return;
      this.area.disabled = true;
      this.setState(t("dailies.loadFailed"), "reload");
    }
  }

  /**
   * This author's note on the item in this session, or null.
   * @returns {Promise<{ id: number, version: number, fields?: Record<string, unknown> } | null>}
   * @param {Ref} item
   * @param {DailiesFields} f
   * @param {Ref} author
   */
  async find(item, f, author) {
    const q = dailiesQuery(f, { item, list: this.list, author, subject: this.subject, session: this.session });
    if (!q) return null;
    /** @type {{ id: number, version: number, fields?: Record<string, unknown> }[]} */
    const records = (await this.deps.api("POST", "/query", q)).records ?? [];
    return pickNote(records, this.subject);
  }

  /**
   * Holds a note read from the server: its text in the box, and its changes from elsewhere live (rule 5).
   * @param {{ id: number, version: number, fields?: Record<string, unknown> }} rec
   */
  hold(rec) {
    this.note = { id: rec.id, version: rec.version };
    this.saved = String(rec.fields?.[NOTE.body] ?? "");
    this.area.value = this.saved;
    this.watch(rec.id);
  }

  /** @param {number} id */
  watch(id) {
    if (this.unwatch) return;
    const item = this.item;
    this.unwatch = this.deps.subscribe({ type: NOTE.type, filter: { field: "id", op: "is", value: id } }, (msg) => {
      if (msg.t !== "delta" || this.item !== item) return;
      for (const c of msg.changes) {
        if (c.op === "remove" || c.record?.deleted) {
          // Deleted elsewhere: the next save makes a new note.
          this.note = null;
          this.stopWatching();
          return;
        }
        if (!this.note || c.record.version <= this.note.version) continue;
        const body = String(c.record.fields?.[NOTE.body] ?? "");
        this.note = { id: c.record.id, version: c.record.version };
        if (this.area.value === this.saved) {
          // No changes here: the newer text is shown.
          this.saved = body;
          this.area.value = body;
        } else if (body !== this.saved) {
          this.saved = body;
          this.conflict = true;
          this.setState(t("dailies.conflict"), "keep");
        }
      }
    });
  }

  stopWatching() {
    this.unwatch?.();
    this.unwatch = null;
  }

  /** @param {string} text */
  unavailable(text) {
    this.area.disabled = true;
    this.drawFrame();
    this.setState(text);
  }

  /**
   * @param {string} text
   * @param {"retry" | "keep" | "reload" | null} [action]
   */
  setState(text, action = null) {
    const button = (/** @type {string} */ label, /** @type {() => void} */ run) => h("button", { type: "button", class: "ct-button ct-button--quiet ct-dailies__retry", onclick: run }, label);
    render(
      this.state,
      text,
      action === "retry" ? button(t("dailies.retry"), () => void this.flush({ force: true })) : null,
      action === "keep" ? button(t("dailies.keepMine"), () => void this.flush({ force: true })) : null,
      action === "reload" && this.item ? button(t("dailies.retry"), () => this.item && void this.show(this.item, this.itemName)) : null,
    );
  }

  /**
   * The item's name, when it arrives after the box showed it.
   * @param {Ref} item
   * @param {string | undefined} name
   */
  rename(item, name) {
    if (name && this.item && this.item.type === item.type && this.item.id === item.id) {
      this.itemName = name;
      this.drawContext();
    }
  }

  /**
   * What the head shows about an item: kept by item, drawn when that item is the one the text goes on. Context that
   * arrives for an item the box has already left is kept for when it comes back, never shown on another.
   * @param {Ref} item
   * @param {ItemContext} ctx
   */
  setContext(item, ctx) {
    this.contexts.set(keyOf(item), ctx);
    if (this.item && keyOf(this.item) === keyOf(item)) {
      if (ctx.name) this.itemName = ctx.name;
      this.drawContext();
    }
  }

  /** The head for the item the text goes on. */
  drawContext() {
    const ctx = this.item ? this.contexts.get(keyOf(this.item)) : undefined;
    const name = ctx?.name || this.itemName;
    render(this.title, ctx?.href ? h("a", { class: "ct-link", href: ctx.href }, name) : name);
    this.title.title = name;
    render(this.thumb, ctx?.thumb ? h("img", { src: ctx.thumb, alt: "", loading: "lazy", decoding: "async" }) : null);
    this.thumb.hidden = !ctx?.thumb;
    /** @type {(Node | string)[]} */
    const parts = [];
    const sep = () => (parts.length ? parts.push(" · ") : 0);
    if (ctx?.typeLabel) parts.push(ctx.typeLabel);
    for (const p of ctx?.parents ?? []) {
      sep();
      parts.push(`${p.field} `, p.href ? h("a", { class: "ct-link", href: p.href }, p.name) : p.name);
    }
    if (ctx?.take) {
      sep();
      parts.push(t("dailies.take", { n: ctx.take }));
    }
    if (ctx?.position) {
      sep();
      parts.push(ctx.position);
    }
    render(this.meta, parts);
    this.meta.hidden = !parts.length;
    this.drawFrame();
  }

  /**
   * The frame on screen for an item (null: none, a picture or a video not loaded). Only the item the text goes on
   * shows it, so "Insert frame" never quotes another item's frame.
   * @param {Ref} item
   * @param {{ tag: string } | null} frame
   */
  setFrame(item, frame) {
    this.frame = frame ? { key: keyOf(item), tag: frame.tag } : null;
    this.drawFrame();
  }

  drawFrame() {
    const f = this.frame && this.item && this.frame.key === keyOf(this.item) ? this.frame : null;
    this.frameTag.hidden = !f;
    this.frameTag.textContent = f ? f.tag : "";
    this.frameBtn.hidden = !f;
    this.frameBtn.disabled = !f || this.area.disabled;
  }

  /** Quotes the frame on screen in the text at the caret, then saves as typing does. */
  insertFrame() {
    const f = this.frame && this.item && this.frame.key === keyOf(this.item) ? this.frame : null;
    if (!f || this.area.disabled) return;
    const { value, caret } = insertAt(this.area.value, this.area.selectionStart ?? this.area.value.length, this.area.selectionEnd ?? this.area.value.length, f.tag);
    this.area.value = value;
    this.area.focus();
    this.area.setSelectionRange(caret, caret);
    this.area.dispatchEvent(new Event("input"));
  }

  /**
   * Saves the text when it changed; resolves false when it could not be saved (the box says so and offers to try
   * again). A save already running is waited for, then the newest text is saved. While another text came from
   * elsewhere, nothing is written until the author chooses to keep theirs (`force`).
   * @param {{ force?: boolean }} [o]
   * @returns {Promise<boolean>}
   */
  async flush(o = {}) {
    clearTimeout(this.timer);
    while (this.saving) await this.saving;
    const item = this.item;
    const f = this.fields;
    const body = this.area.value;
    if (!item || !f || !f.about || !f.author || body === this.saved || (!this.note && !body.trim())) return true;
    if (this.conflict && !o.force) return false;
    this.saving = this.write(item, f, body).finally(() => (this.saving = null));
    return this.saving;
  }

  /**
   * @param {Ref} item
   * @param {DailiesFields} f
   * @param {string} body
   */
  async write(item, f, body) {
    this.setState(t("dailies.saving"));
    const author = this.author();
    const send = () => this.deps.api("POST", "/batch", { ops: [dailiesOp(f, { item, list: this.list, author, subject: this.subject, projectId: this.projectId, body, note: this.note })] });
    try {
      // No note held yet: one made meanwhile (another tab, or a save whose answer was lost) is used, not doubled.
      if (!this.note && author) {
        const found = await this.find(item, f, author);
        if (found) {
          this.note = { id: found.id, version: found.version };
          this.watch(found.id);
        }
      }
      let res;
      try {
        res = await send();
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 409 && this.note)) throw e;
        // The note changed or went away: deleted, a new note; another text, the author decides (unless they did).
        const current = await this.deps.api("GET", `/records/${NOTE.type}/${this.note.id}`).catch(() => null);
        if (!current || current.deleted) {
          this.note = null;
          this.stopWatching();
        } else {
          const theirs = String(current.fields?.[NOTE.body] ?? "");
          this.note = { id: current.id, version: current.version };
          if (theirs !== this.saved && !this.conflict) {
            this.saved = theirs;
            this.conflict = true;
            if (this.item === item) this.setState(t("dailies.conflict"), "keep");
            return false;
          }
        }
        res = await send();
      }
      const rec = res?.records?.[0];
      if (rec) {
        this.note = { id: rec.id, version: rec.version };
        this.watch(rec.id);
      }
      this.saved = body;
      this.conflict = false;
      this.unsaved.delete(keyOf(item));
      if (this.item === item) this.setState(t("dailies.saved"));
      return true;
    } catch {
      if (this.item === item) this.setState(t("dailies.notSaved"), "retry");
      return false;
    }
  }

  /**
   * Saves what is typed before the box goes; resolves whether it was saved (or nothing needed saving).
   * @returns {Promise<boolean>}
   */
  async close() {
    const ok = await this.flush({ force: true });
    return ok && this.unsaved.size === 0;
  }

  destroy() {
    this.token++;
    clearTimeout(this.timer);
    this.stopWatching();
    document.removeEventListener("visibilitychange", this.onHidden);
  }
}
