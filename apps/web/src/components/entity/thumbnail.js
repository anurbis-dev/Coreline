// A record's picture (ADR-0028): shown from the view's thumbnail column; a button that uploads a new one when the type
// has a field for it.

import { t } from "../../i18n/index.js";
import { ApiError, errorMessageKey } from "../../lib/api.js";
import { h } from "../../lib/dom.js";
import { chooseDropped, isFileDrag, watchInPageDrags } from "../../lib/file-drop.js";
import { LruMap } from "../../lib/lru.js";
import { uploadField, uploadFile } from "../../lib/thumbnails.js";
import { scrubAttrs } from "../../ui/scrub.js";
import { showError } from "../../ui/toast.js";

/**
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/schema.js").Field} Field
 */

// A picture dragged from a row must not count as a file from outside (it carries "Files" in Chrome).
watchInPageDrags();

/** Decoded pictures kept: a few screens of rows. Scrolling through 100,000 records must not keep them all. */
const MAX_IMAGES = 400;

/**
 * A progress mark that fits the thumbnail box: a label over a bar, filled to `fraction`, or moving while the end is
 * unknown (null).
 * @param {string} label
 * @param {number | null} fraction
 */
export function progress(label, fraction) {
  const fill = h("i", { class: "ct-thumbnail__fill" });
  if (fraction !== null) fill.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
  return h(
    "span",
    { class: "ct-thumbnail__busy", role: "status" },
    h("span", { class: "ct-thumbnail__label" }, label),
    h("span", { class: `ct-thumbnail__bar${fraction === null ? " ct-thumbnail__bar--unknown" : ""}`, "aria-hidden": "true" }, fill),
  );
}

/** A new map of decoded pictures, the most recently drawn kept. @returns {LruMap<string, HTMLImageElement>} */
export function imageCache() {
  return new LruMap(MAX_IMAGES);
}

/** The key of a record's field in the upload state. @param {number} id @param {string} key */
const uploadKey = (id, key) => `${id}:${key}`;

/** Keeps decoded pictures and upload state across redraws. */
export class Thumbnails {
  /** Fields being uploaded into, by `record id:field key`, with the share sent so far. @type {Map<string, number>} */
  uploading = new Map();

  /**
   * @param {{ type: () => EntityType | null, redraw: () => void, setField: (id: number, field: Field, value: unknown) => Promise<boolean> }} o
   * @param {LruMap<string, HTMLImageElement>} [images] decoded pictures by type, record and URL; pages that are never
   *   on screen together pass one shared map, so a page opened again shows its pictures at once instead of loading them
   */
  constructor(o, images = new LruMap(MAX_IMAGES)) {
    this.o = o;
    this.images = images;
  }

  clear() {
    this.images.clear();
  }

  /**
   * @param {number} id
   * @param {{ url?: string, processing?: boolean, scrub?: unknown } | null | undefined} pic the view's thumbnail column: a
   *   picture (a video's with its scrub sprite, ADR-0013), or a file the media worker is still making previews of (ADR-0061)
   * @param {string} [className]
   * @returns {HTMLElement}
   */
  draw(id, pic, className = "") {
    const type = this.o.type();
    const field = type ? uploadField(type) : null;
    const sent = field ? this.uploading.get(uploadKey(id, field.key)) : undefined;
    const busy = sent !== undefined;
    const content = busy
      ? progress(t("grid.uploadingPercent", { n: Math.round(sent * 100) }), sent)
      : pic?.url
        ? this.image(id, pic.url)
        : pic?.processing
          ? progress(t("grid.processing"), null)
          : h("span", { class: "ct-thumbnail__empty", "aria-hidden": "true" });
    // Hover scrubbing over a video's poster (ADR-0013).
    const scrub = !busy && pic?.url ? scrubAttrs(pic) : {};
    // Previews being made again (ADR-0072 amendment): the old picture stays, with a moving bar along its bottom.
    const again = !busy && pic?.url && pic.processing ? h("span", { class: "ct-thumbnail__again", role: "status", title: t("grid.processing"), "aria-label": t("grid.processing") }, h("i", { class: "ct-thumbnail__fill" })) : null;
    if (!field || busy) return h("span", { class: `ct-thumbnail ${className}`, ...scrub }, content, again);
    const label = t(pic ? "grid.replaceThumbnail" : "grid.addThumbnail");
    const button = h(
      "button",
      {
        type: "button",
        class: `ct-thumbnail ct-thumbnail--button ${className}`,
        ...scrub,
        title: t("drop.thumbnailHint", { action: label }),
        "aria-label": label,
        onclick: (e) => {
          e.stopPropagation();
          this.pick(id, field);
        },
      },
      content,
      again,
    );
    this.dropTarget(button, id, field);
    return button;
  }

  /**
   * Lets a file dropped on an element go into a record's field: the element is marked while a file is dragged over
   * it, and the drop is uploaded like a picked file. Only called for fields the reader may write (`takesDrop`).
   * @param {HTMLElement} el
   * @param {number} id
   * @param {Field} field
   */
  dropTarget(el, id, field) {
    const off = () => el.classList.remove("ct-drop-target--over");
    el.addEventListener("dragover", (e) => {
      if (!isFileDrag(e.dataTransfer) || this.uploading.has(uploadKey(id, field.key))) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      el.classList.add("ct-drop-target--over");
    });
    el.addEventListener("dragleave", (e) => {
      if (!el.contains(/** @type {Node | null} */ (e.relatedTarget))) off();
    });
    el.addEventListener("drop", (e) => {
      if (!isFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      off();
      if (this.uploading.has(uploadKey(id, field.key))) return;
      const choice = e.dataTransfer ? chooseDropped(e.dataTransfer, field) : { error: "drop.noFile" };
      if ("error" in choice) showError(t(choice.error, { field: field.label }));
      else void this.upload(id, field, choice.file);
    });
  }

  /**
   * Whether a record's field is being uploaded into, and how far.
   * @param {number} id
   * @param {string} key
   */
  uploadingAt(id, key) {
    return this.uploading.get(uploadKey(id, key));
  }

  /**
   * The same image element for a record and URL on every draw.
   * @param {number} id
   * @param {string} url
   */
  image(id, url) {
    const prefix = `${this.o.type()?.key ?? ""} ${id} `;
    const key = prefix + url;
    let img = this.images.get(key);
    if (!img) {
      for (const k of this.images.keys()) if (k.startsWith(prefix)) this.images.delete(k);
      img = h("img", { class: "ct-thumbnail__img", src: url, alt: "", decoding: "async", draggable: "false" });
      this.images.set(key, img);
    }
    return img;
  }

  /**
   * Uploads a picture into the record's thumbnail field, then shows it once the media worker has made its preview.
   * @param {number} id
   * @param {Field} field
   */
  pick(id, field) {
    const input = h("input", { type: "file", accept: "image/*", hidden: true });
    input.addEventListener("cancel", () => input.remove());
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      input.remove();
      if (file) void this.upload(id, field, file);
    });
    document.body.append(input);
    input.click();
  }

  /**
   * Uploads a file (resumable, through the storage adapters) and sets it on the record's field; the progress shows
   * where the field is drawn until the save ends, and a refusal says why (the save offers undo when it succeeds).
   * @param {number} id
   * @param {Field} field
   * @param {File} file
   */
  async upload(id, field, file) {
    const key = uploadKey(id, field.key);
    this.uploading.set(key, 0);
    this.o.redraw();
    try {
      const fileId = await uploadFile(file, (fraction) => {
        this.uploading.set(key, fraction);
        this.o.redraw();
      });
      // The view's "columns_stale" notices bring the new picture, and again once its previews are made (ADR-0061).
      await this.o.setField(id, field, { id: fileId });
    } catch (e) {
      showError(e instanceof ApiError && e.status === 413 ? t("grid.tooLarge") : t(errorMessageKey(e)));
    } finally {
      this.uploading.delete(key);
      this.o.redraw();
    }
  }
}
