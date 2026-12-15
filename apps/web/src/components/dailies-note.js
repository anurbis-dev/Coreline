// The dailies note box of a screening (ADR-0066): under the player, one note per author, item and session, linked to
// the item and the playlist, saved as the user types and before the screening moves to another item. Text that could
// not be saved is never dropped: it stays with its item and comes back, marked unsaved, when the item is shown again.

import { t } from "../i18n/index.js";
import { ApiError, api } from "../lib/api.js";
import { dailiesOp, dailiesQuery, pickNote } from "../lib/dailies.js";
import { h, render } from "../lib/dom.js";
import { NOTE, noteAnchor, notesOf } from "../lib/notes.js";
import { realtime } from "../lib/realtime.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";

/**
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {import("../lib/dailies.js").DailiesFields} DailiesFields
 * @typedef {{ id: number, version: number }} Held
 */

/** Typing pauses this long before the note is saved. */
const SAVE_MS = 800;

/** @param {Ref} r */
const keyOf = (r) => `${r.type}:${r.id}`;

export class DailiesNote {
  /**
   * @param {{ list: Ref, listName: string, projectId: number | null, session: string }} o
   */
  constructor(o) {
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
    this.title = h("span", { class: "ct-dailies__item" });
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
      h("header", { class: "ct-dailies__head" }, h("span", { class: "ct-dailies__label" }, t("dailies.label")), this.title, h("span", { class: "ct-review__spacer" }), this.state),
      this.area,
    );
  }

  /** The note fields this project has: the item link, the author, the playlist link. */
  async noteFields() {
    if (this.fields) return this.fields;
    const schema = await loadSchema(this.listProject ?? undefined);
    const notes = notesOf(schema);
    if (!notes) return (this.fields = { about: null, author: null, playlist: null });
    const anchor = noteAnchor(notes, this.list.type);
    this.fields = { about: notes.about, author: notes.author, playlist: anchor && anchor.key !== notes.about?.key ? anchor : null };
    return this.fields;
  }

  /** @returns {Ref | null} */
  author() {
    return /** @type {Ref | null} */ (currentUser()?.person ?? null);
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
    this.title.textContent = name;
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
      if (this.listProject === null) this.projectId = (await api("GET", `/records/${item.type}/${item.id}`))?.projectId ?? null;
      const found = await this.find(item, f, author);
      if (token !== this.token) return;
      if (found) this.hold(found);
      const pending = this.unsaved.get(keyOf(item));
      this.area.disabled = false;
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
    const records = (await api("POST", "/query", q)).records ?? [];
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
    this.unwatch = realtime.subscribe({ type: NOTE.type, filter: { field: "id", op: "is", value: id } }, (msg) => {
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
      this.title.textContent = name;
    }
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
    const send = () => api("POST", "/batch", { ops: [dailiesOp(f, { item, list: this.list, author, subject: this.subject, projectId: this.projectId, body, note: this.note })] });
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
        const current = await api("GET", `/records/${NOTE.type}/${this.note.id}`).catch(() => null);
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
