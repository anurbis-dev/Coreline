// The dailies note box of a screening (ADR-0066): under the player, one note per author, item and session, linked to
// the item and the playlist, saved as the user types and before the screening moves to another item.

import { t } from "../i18n/index.js";
import { ApiError, api } from "../lib/api.js";
import { dailiesOp, dailiesQuery } from "../lib/dailies.js";
import { h, render } from "../lib/dom.js";
import { NOTE, noteAnchor, notesOf } from "../lib/notes.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";

/**
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {import("../lib/dailies.js").DailiesFields} DailiesFields
 */

/** Typing pauses this long before the note is saved. */
const SAVE_MS = 800;

export class DailiesNote {
  /**
   * @param {{ list: Ref, listName: string, projectId: number | null, session: string }} o
   */
  constructor(o) {
    this.list = o.list;
    this.projectId = o.projectId;
    this.subject = t("dailies.subject", { list: o.listName, date: o.session });
    /** @type {Ref | null} */
    this.item = null;
    /** @type {{ id: number, version: number } | null} */
    this.note = null;
    /** The text last saved (or loaded): typing that returns to it saves nothing. */
    this.saved = "";
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.timer = undefined;
    /** @type {Promise<boolean> | null} the save running */
    this.saving = null;
    this.token = 0;
    /** @type {DailiesFields | null} */
    this.fields = null;
    this.title = h("span", { class: "ct-dailies__item" });
    this.state = h("span", { class: "ct-dailies__state ct-muted", role: "status", "aria-live": "polite" });
    this.area = /** @type {HTMLTextAreaElement} */ (h("textarea", { class: "ct-input ct-dailies__text", rows: 3, placeholder: t("dailies.placeholder"), "aria-label": t("dailies.label"), disabled: true }));
    this.area.addEventListener("input", () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.flush(), SAVE_MS);
    });
    // Leaving the box saves at once.
    this.area.addEventListener("blur", () => void this.flush());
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
    const schema = await loadSchema(this.projectId ?? undefined);
    const notes = notesOf(schema);
    if (!notes) return (this.fields = { about: null, author: null, playlist: null });
    const anchor = noteAnchor(notes, this.list.type);
    this.fields = { about: notes.about, author: notes.author, playlist: anchor && anchor.key !== notes.about?.key ? anchor : null };
    return this.fields;
  }

  /**
   * Shows the note of another item: the one being typed is saved first.
   * @param {Ref} item
   * @param {string} name
   */
  async show(item, name) {
    const token = ++this.token;
    clearTimeout(this.timer);
    await this.flush();
    if (token !== this.token) return;
    this.item = item;
    this.note = null;
    this.saved = "";
    this.title.textContent = name;
    this.area.value = "";
    this.area.disabled = true;
    this.setState(t("app.loading"));
    try {
      const f = await this.noteFields();
      const author = /** @type {Ref | null} */ (currentUser()?.person ?? null);
      const targets = /** @type {{ targets?: string[] } | null} */ (f.about)?.targets ?? [];
      if (!f.about || !targets.includes(item.type)) return this.unavailable(t("dailies.cannotLink"));
      if (!author || !f.author) return this.unavailable(t("dailies.noPerson"));
      const q = dailiesQuery(f, { item, list: this.list, author, subject: this.subject });
      const found = q ? (await api("POST", "/query", q)).records?.[0] : null;
      if (token !== this.token) return;
      if (found) {
        this.note = { id: found.id, version: found.version };
        this.saved = String(found.fields?.[NOTE.body] ?? "");
        this.area.value = this.saved;
      }
      this.area.disabled = false;
      this.setState(found ? t("dailies.saved") : "");
    } catch {
      if (token !== this.token) return;
      this.unavailable(t("dailies.loadFailed"));
    }
  }

  /**
   * The item's name, when it arrives after the box showed it.
   * @param {Ref} item
   * @param {string | undefined} name
   */
  rename(item, name) {
    if (name && this.item && this.item.type === item.type && this.item.id === item.id) this.title.textContent = name;
  }

  /** @param {string} text */
  unavailable(text) {
    this.area.disabled = true;
    this.setState(text);
  }

  /** @param {string} text */
  setState(text, retry = false) {
    render(this.state, text, retry ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dailies__retry", onclick: () => void this.flush() }, t("dailies.retry")) : null);
  }

  /**
   * Saves the text when it changed; resolves false when it could not be saved (the box says so and offers to try
   * again). A save already running is waited for, then the newest text is saved.
   * @returns {Promise<boolean>}
   */
  async flush() {
    clearTimeout(this.timer);
    while (this.saving) await this.saving;
    const item = this.item;
    const f = this.fields;
    const body = this.area.value;
    if (!item || !f || this.area.disabled || body === this.saved || (!this.note && !body.trim())) return true;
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
    const author = /** @type {Ref | null} */ (currentUser()?.person ?? null);
    const send = () => api("POST", "/batch", { ops: [dailiesOp(f, { item, list: this.list, author, subject: this.subject, projectId: this.projectId, body, note: this.note })] });
    try {
      let res;
      try {
        res = await send();
      } catch (e) {
        // The note changed elsewhere (another tab): its newest version, then this text over it (it is the author's own).
        if (!(e instanceof ApiError && e.status === 409 && this.note)) throw e;
        const current = (await api("GET", `/records/${NOTE.type}/${this.note.id}`)) ?? null;
        this.note = { id: this.note.id, version: Number(current?.version) };
        res = await send();
      }
      const rec = res?.records?.[0];
      if (rec && this.item === item) this.note = { id: rec.id, version: rec.version };
      this.saved = body;
      if (this.item === item) this.setState(t("dailies.saved"));
      return true;
    } catch {
      if (this.item === item) this.setState(t("dailies.notSaved"), true);
      return false;
    }
  }

  destroy() {
    this.token++;
    clearTimeout(this.timer);
  }
}
