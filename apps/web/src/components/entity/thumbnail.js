// A record's picture (ADR-0028): shown from the view's thumbnail column; a button that uploads a new one when the type
// has a field for it.

import { t } from "../../i18n/index.js";
import { ApiError, errorMessageKey } from "../../lib/api.js";
import { h } from "../../lib/dom.js";
import { LruMap } from "../../lib/lru.js";
import { uploadField, uploadFile, waitForProcessing } from "../../lib/thumbnails.js";
import { showError } from "../../ui/toast.js";

/**
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/schema.js").Field} Field
 */

/** Decoded pictures kept: a few screens of rows. Scrolling through 100,000 records must not keep them all. */
const MAX_IMAGES = 400;

/** A new map of decoded pictures, the most recently drawn kept. @returns {LruMap<string, HTMLImageElement>} */
export function imageCache() {
  return new LruMap(MAX_IMAGES);
}

/** Keeps decoded pictures and upload state across redraws. */
export class Thumbnails {
  /** @type {Set<number>} */
  uploading = new Set();

  /**
   * @param {{ type: () => EntityType | null, redraw: () => void, setField: (id: number, field: Field, value: unknown) => Promise<boolean>, refresh: (id: number) => Promise<void> }} o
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
   * @param {{ url: string } | null | undefined} pic
   * @param {string} [className]
   * @returns {HTMLElement}
   */
  draw(id, pic, className = "") {
    const busy = this.uploading.has(id);
    const content = busy ? h("span", { class: "ct-thumbnail__busy" }, t("grid.uploading")) : pic ? this.image(id, pic.url) : h("span", { class: "ct-thumbnail__empty", "aria-hidden": "true" });
    const type = this.o.type();
    const field = type ? uploadField(type) : null;
    if (!field || busy) return h("span", { class: `ct-thumbnail ${className}` }, content);
    const label = t(pic ? "grid.replaceThumbnail" : "grid.addThumbnail");
    return h(
      "button",
      {
        type: "button",
        class: `ct-thumbnail ct-thumbnail--button ${className}`,
        title: label,
        "aria-label": label,
        onclick: (e) => {
          e.stopPropagation();
          this.pick(id, field);
        },
      },
      content,
    );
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
      img = h("img", { class: "ct-thumbnail__img", src: url, alt: "", decoding: "async" });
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
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      this.uploading.add(id);
      this.o.redraw();
      try {
        const fileId = await uploadFile(file);
        if (!(await this.o.setField(id, field, { id: fileId }))) return;
        this.uploading.delete(id);
        this.o.redraw();
        await waitForProcessing(fileId);
        await this.o.refresh(id);
      } catch (e) {
        showError(e instanceof ApiError && e.status === 413 ? t("grid.tooLarge") : t(errorMessageKey(e)));
      } finally {
        this.uploading.delete(id);
        this.o.redraw();
      }
    });
    document.body.append(input);
    input.click();
  }
}
