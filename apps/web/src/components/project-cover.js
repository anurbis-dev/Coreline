// The project overview's header (ADR-0078): the banner as a wide picture (cover, centred) with the project's name,
// status and dates on a gradient scrim at its bottom; without a banner, a compact header with the same facts and no
// empty frame. Readers who may edit the banner field change it from here, and see the upload, the save and the
// worker's preview through to the end (docs/ui-states.md rules 4, 10, 11).

import { t } from "../i18n/index.js";
import { ApiError, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { bannerField, canChangeBanner, projectDates, projectChanged, watchProject } from "../lib/project-banner.js";
import { saveField } from "../lib/save.js";
import { uploadFile } from "../lib/thumbnails.js";
import { fieldText, fieldView } from "../ui/fields.js";
import { showError } from "../ui/toast.js";
import { progress } from "./entity/thumbnail.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/project-banner.js").ProjectState} ProjectState
 */

export class ProjectCover {
  /** @type {HTMLElement} */
  el = h("header", { class: "ct-cover" });
  /** The share of the picture sent, while uploading; null otherwise. @type {number | null} */
  uploading = null;
  /** Whether the uploaded picture is being saved into the field. */
  saving = false;
  /** The file just saved, until its preview shows (or the worker gives up on it). @type {number | null} */
  waitingFor = null;
  /** @type {(() => void) | null} */
  stop = null;
  /** The big picture element, kept while its URL stays the same, so a redraw does not load it again. */
  img = /** @type {HTMLImageElement} */ (h("img", { class: "ct-cover__img", alt: "", decoding: "async" }));

  /**
   * @param {number} projectId
   * @param {Schema} schema the reader's schema
   * @param {ProjectState} state the project as read before the page was drawn, so its height is right from the start
   */
  constructor(projectId, schema, state) {
    this.projectId = projectId;
    this.schema = schema;
    this.field = bannerField(schema);
    this.state = state;
    this.draw();
  }

  /** Follows changes while the header is on the page. */
  start() {
    if (this.stop) return;
    this.stop = watchProject(this.projectId, Boolean(this.field), (state) => {
      this.state = state;
      const b = state.banner;
      // The worker finished the picture just saved: shown. It gave up on it (no preview, not processing): said so.
      if (this.waitingFor !== null) {
        const held = /** @type {{ id?: unknown } | null | undefined} */ (state.record?.fields[this.field?.key ?? ""])?.id;
        if (b?.url && !b.processing) this.waitingFor = null;
        else if (held === this.waitingFor && !b) {
          this.waitingFor = null;
          showError(t("cover.failed"));
        } else if (held !== this.waitingFor && !this.saving) this.waitingFor = null;
      }
      this.draw();
    });
  }

  end() {
    this.stop?.();
    this.stop = null;
  }

  draw() {
    const { record, banner } = this.state;
    const type = this.schema.entityTypes.find((x) => x.key === "project");
    const nameField = type?.displayField ?? null;
    const name = record && nameField && typeof record.fields[nameField] === "string" ? record.fields[nameField] : "";
    const status = type?.fields.find((f) => f.key === "status" && (f.type === "status" || f.type === "enum"));
    const statusView = record && status && record.fields[status.key] ? fieldView(status, record, { schema: this.schema, projectId: this.projectId }) : null;
    const dates = record ? projectDates(this.schema, record, (f, v) => fieldText(this.schema, f, v)) : "";
    const large = banner?.large ?? (banner?.url ? { url: banner.url, width: banner.width ?? null, height: banner.height ?? null } : null);
    const busy = this.uploading !== null || this.saving || this.waitingFor !== null || Boolean(banner?.processing);
    const withImage = Boolean(large) || busy;
    this.el.className = `ct-cover ${withImage ? "ct-cover--image" : "ct-cover--plain"}`;
    if (banner?.color) this.el.style.setProperty("--ct-cover-color", banner.color);
    else this.el.style.removeProperty("--ct-cover-color");
    if (large) this.showImage(large.url);
    render(
      this.el,
      large ? this.img : null,
      withImage ? h("span", { class: "ct-cover__scrim", "aria-hidden": "true" }) : null,
      h(
        "div",
        { class: "ct-cover__body" },
        h(
          "div",
          { class: "ct-cover__text" },
          h("p", { class: "ct-cover__name" }, name),
          statusView || dates ? h("p", { class: "ct-cover__meta" }, statusView, dates ? h("span", { class: "ct-cover__dates ct-num" }, dates) : null) : null,
        ),
        this.actions(Boolean(record?.fields[this.field?.key ?? ""]), busy),
      ),
      this.busyMark(banner),
    );
  }

  /**
   * Change and remove, for readers who may edit the field; disabled while a change runs.
   * @param {boolean} has whether the project has a banner now
   * @param {boolean} busy
   */
  actions(has, busy) {
    if (!canChangeBanner(this.field) || !this.state.record) return null;
    return h(
      "div",
      { class: "ct-cover__actions" },
      h("button", { type: "button", class: "ct-button ct-cover__button", disabled: busy, onclick: () => this.pick() }, t(has ? "cover.change" : "cover.add")),
      has ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-cover__button", disabled: busy, onclick: () => void this.remove() }, t("cover.remove")) : null,
    );
  }

  /**
   * What is happening to the picture, over it: sending, saving, the worker making its preview.
   * @param {import("../lib/project-banner.js").Banner | null} banner
   */
  busyMark(banner) {
    let mark = null;
    if (this.uploading !== null) mark = progress(t("grid.uploadingPercent", { n: Math.round(this.uploading * 100) }), this.uploading);
    else if (this.saving) mark = progress(t("cover.saving"), null);
    else if (this.waitingFor !== null || banner?.processing) mark = progress(t("cover.processing"), null);
    return mark ? h("div", { class: "ct-cover__busy" }, mark) : null;
  }

  /**
   * Shows the big picture: the same element while the URL stays; a new one fades in over the banner's colour.
   * @param {string} url
   */
  showImage(url) {
    const img = this.img;
    if (img.getAttribute("src") === url) return;
    img.classList.remove("ct-cover__img--shown");
    img.onload = () => {
      if (img.getAttribute("src") === url) img.classList.add("ct-cover__img--shown");
    };
    img.src = url;
  }

  /** Picks a picture, uploads it, saves it into the banner field; the preview shows when the worker has made it. */
  pick() {
    const field = this.field;
    if (!field) return;
    const input = h("input", { type: "file", accept: "image/*", hidden: true });
    input.addEventListener("cancel", () => input.remove());
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      this.uploading = 0;
      this.draw();
      try {
        const id = await uploadFile(file, (fraction) => {
          this.uploading = fraction;
          this.draw();
        });
        this.uploading = null;
        this.saving = true;
        this.draw();
        const record = this.state.record;
        if (!record) return;
        this.waitingFor = id;
        const saved = await saveField(record, field, { id }, (r) => (this.state = { ...this.state, record: { ...r, columns: this.state.record?.columns ?? {} } }));
        if (!saved) this.waitingFor = null;
        projectChanged(this.projectId);
      } catch (e) {
        this.waitingFor = null;
        showError(e instanceof ApiError && e.status === 413 ? t("grid.tooLarge") : t(errorMessageKey(e)));
      } finally {
        this.uploading = null;
        this.saving = false;
        this.draw();
      }
    });
    document.body.append(input);
    input.click();
  }

  /** Clears the banner (the toast offers to undo it). */
  async remove() {
    const record = this.state.record;
    if (!this.field || !record) return;
    this.saving = true;
    this.draw();
    try {
      const saved = await saveField(record, this.field, null, (r) => (this.state = { record: { ...r, columns: {} }, banner: null }));
      if (saved) projectChanged(this.projectId);
    } finally {
      this.saving = false;
      this.draw();
    }
  }
}
