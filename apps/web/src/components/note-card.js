// Note cards (ADR-0067, plan A5): what a note links to as clickable chips (the record it is about with its
// thumbnail, a playlist, To and Cc), and its attachments, pictures inline. Used by the notes list and the note page.

import { t } from "../i18n/index.js";
import { ApiError, api } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { links } from "../lib/links.js";
import { fileSize, isPicture, noteLinks, thumbnailWants } from "../lib/note-cards.js";
import { recordHref } from "../lib/record-paths.js";
import { THUMBNAIL_COLUMN, THUMBNAIL_KEY } from "../lib/thumbnails.js";
import { scrubAttrs } from "../ui/scrub.js";
import { icon } from "../ui/icons.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/note-cards.js").Ref} Ref
 * @typedef {import("../lib/note-cards.js").FileValue} FileValue
 * @typedef {ReturnType<typeof noteLinks>} Links
 */

/** Fires when a thumbnail or an attachment's addresses arrived: cards draw again. */
export const MEDIA_EVENT = "note-media";

/** Signed addresses last 6 hours on the server; one older than this is read again before it is shown. */
const FRESH_MS = 5 * 3600_000;
/** After a failed read that the server did not answer (the network), it is tried again after this long. */
const RETRY_MS = 10_000;

/**
 * Whether a failed read is the server's answer (the thing is not there, or not for this reader), as opposed to the
 * network: only an answer is kept as "none"; a network failure is tried again (docs/ui-states.md).
 * @param {unknown} e
 */
const confirmed = (e) => e instanceof ApiError && (e.status === 403 || e.status === 404);

/**
 * Pictures for note cards: thumbnails of linked records (one `columns` read per type), and the signed addresses of
 * attachments (one read per file, when its card is drawn or comes into view). Kept while the page is open, and read
 * again before their signatures run out.
 */
export class NoteMedia extends EventTarget {
  /** @type {Map<string, { url: string | null, scrub?: unknown, at: number }>} record → its thumbnail's address (null: none) and a video's scrub sprite */
  thumbs = new Map();
  /** @type {Map<string, { file: any, at: number }>} "note:id:field:file" → the file with signed URLs (null: not to be shown) */
  files = new Map();
  /** @type {Set<string>} */
  pending = new Set();
  /** @type {Map<string, number>} reads that failed on the network, and when */
  failed = new Map();
  /** Reads a list's pictures when their cards come into view. @type {IntersectionObserver | null} */
  observer = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => this.seen(entries), { rootMargin: "200px" }) : null;
  /** @type {WeakMap<Element, () => void>} */
  onSeen = new WeakMap();
  /** The elements observed now; a new draw lets the old ones go. @type {Set<Element>} */
  watched = new Set();

  changed() {
    this.dispatchEvent(new Event(MEDIA_EVENT));
  }

  /** @param {string} key */
  mayRead(key) {
    if (this.pending.has(key)) return false;
    const at = this.failed.get(key);
    return at === undefined || Date.now() - at > RETRY_MS;
  }

  /**
   * A network failure: nothing kept, the read tried again after a while (the next draw after RETRY_MS).
   * @param {string} key
   */
  retryLater(key) {
    this.failed.set(key, Date.now());
    setTimeout(() => this.changed(), RETRY_MS + 100);
  }

  /** @param {IntersectionObserverEntry[]} entries */
  seen(entries) {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      this.observer?.unobserve(e.target);
      this.watched.delete(e.target);
      this.onSeen.get(e.target)?.();
    }
  }

  /**
   * Runs `fn` once the element comes into view (at once without IntersectionObserver).
   * @param {Element} el
   * @param {() => void} fn
   */
  whenSeen(el, fn) {
    if (!this.observer) return fn();
    this.onSeen.set(el, fn);
    this.watched.add(el);
    this.observer.observe(el);
  }

  /** Before a list is drawn again: the elements of the previous draw are no longer watched. */
  forgetSeen() {
    for (const el of this.watched) this.observer?.unobserve(el);
    this.watched.clear();
  }

  disconnect() {
    this.observer?.disconnect();
    this.watched.clear();
  }

  /**
   * Reads the thumbnails of the cards' first links that are not known yet (or whose address is getting old).
   * @param {Links[]} cards
   */
  wantThumbs(cards) {
    for (const [type, ids] of thumbnailWants(cards)) {
      const fresh = ids.filter((id) => {
        const key = `${type}:${id}`;
        const known = this.thumbs.get(key);
        return (!known || Date.now() - known.at > FRESH_MS) && this.mayRead(key);
      });
      for (let i = 0; i < fresh.length; i += 1000) {
        const part = fresh.slice(i, i + 1000);
        for (const id of part) this.pending.add(`${type}:${id}`);
        void api("POST", "/columns", { type, ids: part, columns: [THUMBNAIL_COLUMN] }).then(
          (/** @type {{ values?: Record<string, Record<string, any>> }} */ r) => {
            for (const id of part) {
              const pic = r.values?.[String(id)]?.[THUMBNAIL_KEY];
              this.thumbs.set(`${type}:${id}`, { url: typeof pic?.url === "string" ? pic.url : null, scrub: pic?.scrub, at: Date.now() });
              this.pending.delete(`${type}:${id}`);
            }
            this.changed();
          },
          (e) => {
            for (const id of part) {
              const key = `${type}:${id}`;
              this.pending.delete(key);
              // No thumbnail is not an error worth a message: the card shows an icon, and tries again on the network.
              if (confirmed(e)) this.thumbs.set(key, { url: null, at: Date.now() });
              else this.retryLater(key);
            }
            this.changed();
          },
        );
      }
    }
  }

  /**
   * The thumbnail of a record, when known.
   * @param {Ref} ref
   */
  thumb(ref) {
    return this.thumbs.get(`${ref.type}:${ref.id}`)?.url ?? null;
  }

  /**
   * The attributes that make a record's thumbnail scrub on hover (ADR-0013), when it is a video's poster.
   * @param {Ref} ref
   */
  thumbScrub(ref) {
    const known = this.thumbs.get(`${ref.type}:${ref.id}`);
    return known?.url ? scrubAttrs(known) : {};
  }

  /**
   * An attachment with its signed addresses: `undefined` while it is being read, `null` when the server says it is not
   * to be shown. Read when first asked for, and again before its addresses run out (the old ones are shown meanwhile).
   * @param {string} type the note type
   * @param {number} id the note
   * @param {string} field
   * @param {FileValue} file
   */
  file(type, id, field, file) {
    const key = `${type}:${id}:${field}:${file.id}`;
    const known = this.files.get(key);
    if ((!known || Date.now() - known.at > FRESH_MS) && this.mayRead(key)) {
      this.pending.add(key);
      void api("GET", `/records/${encodeURIComponent(type)}/${id}/files/${encodeURIComponent(field)}`).then(
        (f) => {
          this.files.set(key, { file: f ?? null, at: Date.now() });
          this.failed.delete(key);
          this.pending.delete(key);
          this.changed();
        },
        (e) => {
          this.pending.delete(key);
          if (confirmed(e)) this.files.set(key, { file: null, at: Date.now() });
          else this.retryLater(key);
          this.changed();
        },
      );
    }
    return known?.file;
  }

  /**
   * The state of an attachment for a redraw key: -1 being read, 0 not shown, 1 ready.
   * @param {string} key
   */
  fileState(key) {
    const known = this.files.get(key);
    return known === undefined ? -1 : known.file ? 1 : 0;
  }
}

/**
 * The linked record's thumbnail for a card (or its place, empty), linked to the record.
 * @param {Schema} schema
 * @param {NoteMedia} media
 * @param {Links} l
 * @param {number} projectId
 */
export function cardThumb(schema, media, l, projectId) {
  const first = l.links[0];
  if (!first) return h("span", { class: "ct-note-card__thumb ct-note-card__thumb--none", "aria-hidden": "true" }, icon("message"));
  const url = media.thumb(first.ref);
  return h(
    "a",
    { class: "ct-note-card__thumb", href: recordHref(schema, first.ref, projectId), tabindex: "-1", "aria-hidden": "true", ...(url ? media.thumbScrub(first.ref) : {}) },
    url ? h("img", { src: url, alt: "", loading: "lazy", decoding: "async" }) : icon("play"),
  );
}

/**
 * The note's links as chips: records (by their field's label when it is not the first, "about"), then people.
 * @param {Schema} schema
 * @param {Links} l
 * @param {number} projectId
 */
export function linkChips(schema, l, projectId) {
  const records = l.links.map(({ field, ref }, i) =>
    h(
      "a",
      { class: "ct-note-card__link", href: recordHref(schema, ref, projectId), title: field.label },
      i > 0 ? h("span", { class: "ct-muted" }, `${t("notes.fieldLabel", { label: field.label })} `) : null,
      links.name(ref) ?? "…",
    ),
  );
  const people = l.people.map(({ field, refs }) =>
    h(
      "span",
      { class: "ct-note-card__people" },
      h("span", { class: "ct-muted" }, t("notes.fieldLabel", { label: field.label })),
      refs.map((ref) => h("span", { class: "ct-chip ct-chip--static ct-note-card__person" }, links.name(ref) ?? "…")),
    ),
  );
  if (!records.length && !people.length) return null;
  return h("div", { class: "ct-note-card__chips" }, records, people);
}

/**
 * The note's attachments: pictures inline (small on a card, larger on the page), other files as links with their size.
 * On a card (`large` false) a picture's address is read when the card comes into view, and other files are named
 * only (the note's page links them), so a long list does not read every file.
 * @param {NoteMedia} media
 * @param {{ type: string, id: number }} note
 * @param {Links} l
 * @param {{ large?: boolean }} [o]
 */
export function attachments(media, note, l, o = {}) {
  if (!l.files.length) return null;
  return h(
    "div",
    { class: `ct-note-card__files${o.large ? " ct-note-card__files--large" : ""}` },
    l.files.map(({ field, file }) => {
      const key = `${note.type}:${note.id}:${field.key}:${file.id}`;
      if (!o.large && !isPicture(file)) {
        return h("span", { class: "ct-note-card__file" }, icon("download"), h("span", { class: "ct-note-card__file-name" }, String(file.name ?? field.label)), h("span", { class: "ct-muted ct-num" }, fileSize(file.size)));
      }
      if (!o.large && !media.files.has(key)) {
        const wait = h("span", { class: "ct-note-card__pic" }, h("span", { class: "ct-note-card__pic-wait ct-muted" }, t("app.loading")));
        media.whenSeen(wait, () => media.file(note.type, note.id, field.key, file));
        return wait;
      }
      const full = media.file(note.type, note.id, field.key, file);
      const name = String(file.name ?? field.label);
      const href = typeof full?.urls?.original === "string" ? full.urls.original : null;
      if (isPicture(file)) {
        const src = full?.urls?.[o.large ? "web" : "thumb"] ?? full?.urls?.web ?? full?.urls?.thumb ?? href;
        const pic = src ? h("img", { src, alt: name, loading: "lazy", decoding: "async" }) : h("span", { class: "ct-note-card__pic-wait ct-muted" }, full === null ? t("notes.fileUnavailable") : t("app.loading"));
        return href ? h("a", { class: "ct-note-card__pic", href, target: "_blank", rel: "noopener noreferrer", title: name }, pic) : h("span", { class: "ct-note-card__pic", title: name }, pic);
      }
      const label = [icon("download"), h("span", { class: "ct-note-card__file-name" }, name), h("span", { class: "ct-muted ct-num" }, fileSize(file.size))];
      return href ? h("a", { class: "ct-note-card__file", href, target: "_blank", rel: "noopener noreferrer", download: name }, label) : h("span", { class: "ct-note-card__file" }, label);
    }),
  );
}
