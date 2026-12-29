// The dailies note box of a screening (ADR-0066): under the player, one note per author, item and session, linked to
// the item and the playlist, saved as the user types and before the screening moves to another item. Text that could
// not be saved is never dropped: it stays with its item and comes back, marked unsaved, when the item is shown again.
// Its head says which item the text goes on (ADR-0113): picture, name, type, the records it belongs to, take, place in
// the list and the frame on screen, which "Insert frame" quotes in the text. The note's frame or frame range (ADR-0123)
// is saved with the text: a note started while the player is paused takes the frame on screen; the author can set it,
// set its end, clear it, and click it to seek the player there.

import { t } from "../i18n/index.js";
import { ApiError, api } from "../lib/api.js";
import { dailiesOp, dailiesQuery, pickNote } from "../lib/dailies.js";
import { h, render } from "../lib/dom.js";
import { NOTE, noteAnchor, notesOf } from "../lib/notes.js";
import { realtime } from "../lib/realtime.js";
import { loadSchema } from "../lib/schema.js";
import { frameLabel, loadFrameRoles, noteFrame, orderRange } from "../lib/note-frames.js";
import { insertAt } from "../lib/screen-context.js";
import { currentUser } from "../lib/session.js";

/**
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {import("../lib/dailies.js").DailiesFields} DailiesFields
 * @typedef {{ id: number, version: number }} Held
 * @typedef {{ name: string, href?: string | null, typeLabel?: string, thumb?: string, parents?: { field: string, name: string, href?: string | null }[],
 *   take?: number | null, position?: string }} ItemContext what the head shows about the item
 * @typedef {{ api: typeof api, subscribe: typeof realtime.subscribe, loadSchema: typeof loadSchema, author: () => Ref | null,
 *   frameRoles: () => Promise<import("../lib/note-frames.js").FrameRoles | null> }} Deps
 *   the server, live views, schema, signed-in person and note frame fields the box uses (replaced in tests)
 * @typedef {{ tag: string, source?: number | null, paused?: boolean, fps?: number }} ScreenFrame the frame on screen: Sight's
 *   tag, the source frame (ADR-0123), whether the player is paused, the media's rate
 * @typedef {{ frame: number | null, end: number | null }} Range
 */

/** Typing pauses this long before the note is saved. */
const SAVE_MS = 800;

/** @param {Ref} r */
const keyOf = (r) => `${r.type}:${r.id}`;
/** @type {Range} */
const NO_RANGE = { frame: null, end: null };
/** @param {Range} a @param {Range} b */
const sameRange = (a, b) => a.frame === b.frame && a.end === b.end;

export class DailiesNote {
  /**
   * @param {{ list: Ref, listName: string, projectId: number | null, session: string, deps?: Partial<Deps>,
   *   seek?: (item: Ref, frame: number) => void }} o `seek`: moves the player to a source frame of the item
   */
  constructor(o) {
    /** @type {Deps} */
    this.deps = {
      api,
      subscribe: (q, on) => realtime.subscribe(q, on),
      loadSchema,
      author: () => /** @type {Ref | null} */ (currentUser()?.person ?? null),
      frameRoles: () => loadFrameRoles(api),
      ...(o.deps ?? {}),
    };
    this.seek = o.seek ?? null;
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
    /** The frame on screen and the item it is on. @type {({ key: string } & ScreenFrame) | null} */
    this.frame = null;
    /** The note's frame fields (ADR-0123), null when notes here have none. @type {{ frame: string, end: string | null } | null} */
    this.frameKeys = null;
    /** The note's frame or range as the box holds it, and as last saved or loaded. */
    this.range = NO_RANGE;
    this.savedRange = NO_RANGE;
    /** The author set or cleared the frame: typing no longer gives it the frame on screen. */
    this.rangeTouched = false;
    this.rangeBtn = h("button", { type: "button", class: "ct-button ct-button--quiet ct-dailies__range ct-num", title: t("dailies.seekFrame"), onclick: () => this.seekToRange() });
    this.setBtn = h("button", { type: "button", class: "ct-button ct-button--quiet", title: t("dailies.setFrameTitle"), onclick: () => this.setRange("frame") }, t("dailies.setFrame"));
    this.endBtn = h("button", { type: "button", class: "ct-button ct-button--quiet", title: t("dailies.setEndTitle"), onclick: () => this.setRange("end") }, t("dailies.setEnd"));
    this.clearBtn = h("button", { type: "button", class: "ct-button ct-button--quiet", title: t("dailies.clearFrameTitle"), "aria-label": t("dailies.clearFrameTitle"), onclick: () => this.setRange("clear") }, t("dailies.clearFrame"));
    this.rangeRow = h("div", { class: "ct-dailies__frames", hidden: true }, h("span", { class: "ct-dailies__label ct-muted" }, t("dailies.frameLabel")), this.rangeBtn, this.setBtn, this.endBtn, this.clearBtn);
    this.thumb = h("span", { class: "ct-dailies__thumb", "aria-hidden": "true" });
    this.title = h("span", { class: "ct-dailies__item" });
    this.meta = h("span", { class: "ct-dailies__meta ct-muted" });
    this.frameTag = h("span", { class: "ct-dailies__frame ct-num", hidden: true });
    this.frameBtn = h("button", { type: "button", class: "ct-button ct-button--quiet ct-dailies__insert", hidden: true, title: t("dailies.insertFrameTitle"), onclick: () => this.insertFrame() }, t("dailies.insertFrame"));
    this.state = h("span", { class: "ct-dailies__state ct-muted", role: "status", "aria-live": "polite" });
    this.area = /** @type {HTMLTextAreaElement} */ (h("textarea", { class: "ct-input ct-dailies__text", rows: 3, placeholder: t("dailies.placeholder"), "aria-label": t("dailies.label"), disabled: true }));
    this.area.addEventListener("input", () => {
      this.defaultRange();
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
      this.rangeRow,
      this.area,
    );
  }

  /** The note fields this project has: the item link, the author, the playlist link. */
  async noteFields() {
    if (this.fields) return this.fields;
    const schema = await this.deps.loadSchema(this.listProject ?? undefined);
    const notes = notesOf(schema);
    if (!notes) return (this.fields = { about: null, author: null, playlist: null });
    // The note's frame fields, as the server names them and as far as this project has them switched on.
    const roles = await this.deps.frameRoles().catch(() => null);
    const on = (/** @type {string | null | undefined} */ k) => (k && notes.type.fields.some((f) => f.key === k && f.enabled !== false) ? k : null);
    const frame = roles && roles.type === NOTE.type ? on(roles.frame) : null;
    this.frameKeys = frame ? { frame, end: on(roles?.frameEnd) } : null;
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
    this.range = this.savedRange = NO_RANGE;
    this.rangeTouched = false;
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
    this.range = this.savedRange = this.rangeOf(rec);
    this.drawFrame();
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
        // A frame changed elsewhere shows unless this box has its own change of it waiting.
        const theirs = this.rangeOf(c.record);
        if (sameRange(this.range, this.savedRange)) this.range = theirs;
        this.savedRange = theirs;
        this.drawFrame();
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
   * @param {ScreenFrame | null} frame
   */
  setFrame(item, frame) {
    this.frame = frame ? { key: keyOf(item), ...frame } : null;
    this.drawFrame();
  }

  /** The frame on screen when it is the item's the text goes on, else null. */
  screenFrame() {
    return this.frame && this.item && this.frame.key === keyOf(this.item) ? this.frame : null;
  }

  /**
   * The frame or range a note record holds.
   * @param {{ fields?: Record<string, unknown> }} rec
   * @returns {Range}
   */
  rangeOf(rec) {
    const k = this.frameKeys;
    return (k && noteFrame({ type: NOTE.type, frame: k.frame, frameEnd: k.end, startFrame: {} }, rec)) || NO_RANGE;
  }

  drawFrame() {
    const f = this.screenFrame();
    this.frameTag.hidden = !f;
    this.frameTag.textContent = f ? f.tag : "";
    this.frameBtn.hidden = !f;
    this.frameBtn.disabled = !f || this.area.disabled;
    // The note's own frame (ADR-0123).
    const keys = this.frameKeys;
    const here = typeof f?.source === "number" ? f.source : null;
    this.rangeRow.hidden = !keys || !this.item || this.area.disabled;
    const r = this.range;
    this.rangeBtn.textContent = r.frame === null ? t("dailies.noFrame") : frameLabel(r.frame, r.end, f?.fps ?? 0);
    this.rangeBtn.disabled = r.frame === null || !this.seek;
    this.setBtn.disabled = here === null;
    this.endBtn.hidden = !keys?.end;
    this.endBtn.disabled = here === null || r.frame === null;
    this.clearBtn.hidden = r.frame === null;
  }

  /**
   * Sets the note's frame to the frame on screen, its end there (a range), or clears it; then saves as typing does.
   * @param {"frame" | "end" | "clear"} what
   */
  setRange(what) {
    if (!this.frameKeys || this.area.disabled) return;
    const here = this.screenFrame()?.source;
    if (what !== "clear" && typeof here !== "number") return;
    const at = /** @type {number} */ (here);
    if (what === "clear") this.range = NO_RANGE;
    else if (what === "frame") this.range = orderRange(at, this.range.end);
    else if (this.frameKeys.end && this.range.frame !== null) this.range = orderRange(this.range.frame, at);
    this.rangeTouched = true;
    this.drawFrame();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), SAVE_MS);
  }

  /** A note started while the player is paused takes the frame on screen, unless the author set or cleared one. */
  defaultRange() {
    const f = this.screenFrame();
    if (!this.frameKeys || this.rangeTouched || this.note || this.range.frame !== null || !f?.paused || typeof f.source !== "number") return;
    this.range = { frame: f.source, end: null };
    this.drawFrame();
  }

  /** Moves the player to the note's first frame. */
  seekToRange() {
    if (this.item && this.range.frame !== null) this.seek?.(this.item, this.range.frame);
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
    const range = this.range;
    if (!item || !f || !f.about || !f.author || (body === this.saved && sameRange(range, this.savedRange)) || (!this.note && !body.trim())) return true;
    if (this.conflict && !o.force) return false;
    this.saving = this.write(item, f, body, range).finally(() => (this.saving = null));
    return this.saving;
  }

  /**
   * @param {Ref} item
   * @param {DailiesFields} f
   * @param {string} body
   * @param {Range} range
   */
  async write(item, f, body, range) {
    this.setState(t("dailies.saving"));
    const author = this.author();
    // The frame fields go only when they changed (a role that may not edit them can still save the text).
    const k = this.frameKeys;
    const frameFields = () =>
      k && (!this.note || !sameRange(range, this.savedRange)) && (range.frame !== null || this.note)
        ? { [k.frame]: range.frame, ...(k.end ? { [k.end]: range.end } : {}) }
        : {};
    const send = () =>
      this.deps.api("POST", "/batch", { ops: [dailiesOp(f, { item, list: this.list, author, subject: this.subject, projectId: this.projectId, body, note: this.note, fields: frameFields() })] });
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
      if (this.item === item) this.savedRange = range;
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
