// The review screen (ADR-0038, R2 of Sight's docs/PLAN-coreline.md): Sight's annotator and viewer, vendored
// unchanged, over a review of one file field. The player is on the left and the notes panel on the right; below
// the annotator's breakpoint (Sight R0d, `narrowAt`) the panel goes under the player.
// /review/:type/:id/:field

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { readPersonal, writePersonal } from "../lib/personal-storage.js";
import { realtime } from "../lib/realtime.js";
import { recordHref } from "../lib/record-paths.js";
import { createCorelineStore, mediaKind, reviewAssetId } from "../lib/review-store.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { currentUser, onSessionChange } from "../lib/session.js";
import { uploadFile } from "../lib/thumbnails.js";
import { goBack } from "../lib/router.js";
import { createAnnotator } from "../vendor/sight/annotate.js";
import { mountImage } from "../vendor/sight/viewers/image.js";
import { viewerFor } from "../vendor/sight/viewers/viewer.js";

/** Below this width of the screen's own frame the notes panel goes under the player. */
export const NARROW_AT = 720;
/** Personal settings of the annotator are stored under this prefix (ADR-0034). */
const SETTING_PREFIX = "coreline-sight:";
/** The view's turn / mirror per file, one personal value. */
const TURNS_KEY = "coreline-review-turns";

/**
 * The page's one store and annotator: the annotator's write queue is one per page and takes the first store, and an
 * annotator adds page listeners of its own, so both live as long as the page and are mounted per screen. Bound to
 * the user who made them; another user in the same tab reloads the page first (onSessionChange below).
 * `light` is the one frame element the annotator mounts into: it adds a window listener per frame element, so a new
 * element per visit would leak one each time.
 * @type {{ userId: number, store: ReturnType<typeof createCorelineStore>, annot: any, light: HTMLElement } | null}
 */
let shared = null;

/** @param {{ id: number, name: string, login: string }} user */
function sharedFor(user) {
  if (shared && shared.userId === user.id) return shared;
  const store = createCorelineStore({ userId: user.id, subscribe: (target, since, handler) => realtime.subscribeReview(target, since, handler), upload: uploadFile });
  const annot = createAnnotator({
    store,
    getSetting: (/** @type {string} */ key) => readPersonal(SETTING_PREFIX + key),
    putSetting: (/** @type {string} */ key, /** @type {string} */ value) => writePersonal(SETTING_PREFIX + key, value),
    // What the annotator shows before the server's copy arrives; the server stamps the signed-in user (ADR-0037).
    author: () => currentUser()?.name || currentUser()?.login || "",
    narrowAt: NARROW_AT,
  });
  shared = { userId: user.id, store, annot, light: h("div", { class: "light ct-review__light" }) };
  return shared;
}

/** @returns {Record<string, any>} */
function readTurns() {
  try {
    const v = JSON.parse(readPersonal(TURNS_KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export class CtReview extends HTMLElement {
  /** @type {{ type?: string, id?: string, field?: string }} */
  params = {};
  /** @type {(() => void)[]} */
  cleanups = [];
  /** @type {any} */
  viewer = null;
  /** The frame's state object the viewer writes its controls into (view2d.js `host.ctl()`). */
  ctl = /** @type {Record<string, any>} */ ({});
  mounted = false;
  token = 0;

  connectedCallback() {
    void this.open();
  }

  disconnectedCallback() {
    this.close();
  }

  close() {
    this.token++;
    for (const fn of this.cleanups.splice(0)) {
      try {
        fn();
      } catch (e) {
        console.warn(e);
      }
    }
    this.viewer = null;
  }

  async open() {
    const token = ++this.token;
    const user = currentUser();
    const type = String(this.params.type ?? "");
    const id = Number(this.params.id);
    const field = String(this.params.field ?? "");
    if (!user || !type || !Number.isSafeInteger(id) || id < 1 || !field) return this.showMessage(t("review.notFound"));
    const target = { type, id, field };
    const aid = reviewAssetId(target);
    const { store, annot, light } = sharedFor(user);
    render(this, h("p", { class: "ct-muted ct-review__message" }, t("app.loading")));

    /** @type {any} */
    let schema = null;
    /** @type {any} */
    let record = null;
    try {
      [schema, record] = await Promise.all([loadSchema().catch(() => null), api("GET", `/records/${type}/${id}`).catch(() => null), store.refresh(aid)]);
    } catch (e) {
      if (token !== this.token) return;
      const status = Number(/** @type {any} */ (e)?.status);
      return this.showMessage(status === 404 || status === 403 ? t("review.notFound") : t("review.loadFailed"));
    }
    if (token !== this.token) return;

    const entity = schema ? entityType(schema, type) : null;
    const fieldDef = entity?.fields.find((/** @type {any} */ f) => f.key === field);
    const recordName = record && entity ? String((entity.displayField ? record.fields?.[entity.displayField] : "") ?? "") : "";
    const backHref = schema ? recordHref(schema, { type, id }, record?.projectId ?? null) : `/data/${type}/${id}`;
    const file = store.file(aid);
    const title = [recordName || `${entity?.label ?? type} ${id}`, fieldDef?.label ?? field].join(" · ");

    const back = h("button", { type: "button", class: "ct-review__tool", title: t("review.back"), "aria-label": t("review.back"), onclick: () => goBack(backHref) }, "←");
    const badge = () => h("span", { class: "an-badge", hidden: true });
    const drawBtn = h("button", { type: "button", id: "annoBtn", class: "ct-review__tool an-btn", title: t("review.draw"), "aria-label": t("review.draw"), onclick: () => annot.toggle() }, t("review.drawShort"), badge());
    const notesBtn = h("button", { type: "button", id: "notesBtn", class: "ct-review__tool an-btn", title: t("review.notes"), "aria-label": t("review.notes") }, t("review.notesShort"), badge());
    const eyeBtn = h("button", { type: "button", id: "drawEyeBtn", class: "ct-review__tool an-btn", hidden: true, "aria-label": t("review.hideDrawings") });
    const bar = h("div", { class: "light-bar ct-review__bar" }, back, h("h1", { class: "ct-review__title", title }, title), h("span", { class: "ct-review__spacer" }), eyeBtn, drawBtn, notesBtn);
    const stage = h("div", { class: "ct-review__stage" });
    // The frame's old content (a previous screen's bar, stage, and the annotator's panel) goes with it.
    render(light, bar, stage);
    render(this, light);

    const kind = file ? viewerFor({ kind: mediaKind(file) }) : null;
    if (kind !== "image") {
      for (const b of [drawBtn, notesBtn]) b.hidden = true;
      return this.showInStage(stage, !file ? t("review.noFile") : kind === "video" ? t("review.videoLater") : t("review.unsupported"));
    }

    const asset = { id: aid, kind: "image", name: String(file.name ?? ""), width: Number(file.width) || 0, height: Number(file.height) || 0 };
    // The frame's state: the viewer finds the frame's buttons under `el` and writes its controls here.
    this.ctl = { el: light };
    annot.mount(light);
    this.mounted = true;
    this.cleanups.push(() => {
      annot.unmount();
      this.mounted = false;
    });
    annot.setAsset(asset);

    const vhost = {
      ctl: () => (this.mounted ? this.ctl : null),
      annot,
      theme: () => ({}),
      thumbSrc: () => String(file.urls?.thumb ?? ""),
      loadTurn: (/** @type {string} */ key) => readTurns()[key] ?? { rot: 0, mir: false, mirV: false },
      saveTurn: (/** @type {string} */ key, /** @type {any} */ turn) => {
        const all = readTurns();
        if (!turn.rot && !turn.mir && !turn.mirV) delete all[key];
        else all[key] = turn;
        writePersonal(TURNS_KEY, JSON.stringify(all));
      },
      rotHeld: () => false,
      takeRotTool: () => null,
    };
    const docSize = asset.width > 0 && asset.height > 0 ? { w: asset.width, h: asset.height } : undefined;
    this.viewer = mountImage(stage, asset, store.mediaUrl(aid), docSize ? { docSize } : {}, vhost);
    this.cleanups.push(() => this.viewer?.destroy?.());

    // An expired signed URL: new URLs, then the picture again (once per load error).
    const media = /** @type {HTMLImageElement} */ (this.viewer.media);
    let retried = false;
    const onError = () => {
      if (retried) return;
      retried = true;
      void store.refresh(aid).then(() => {
        if (token === this.token) media.src = store.mediaUrl(aid);
      }, () => {});
    };
    media.addEventListener("error", onError);
    media.addEventListener("load", () => (retried = false));

    // Live: rows changed elsewhere go to the annotator by id (rule 5).
    const unwatch = store.watch(aid, (rows) => annot.applyRows(rows), (msg) => {
      if (msg.t !== "error" || token !== this.token) return;
      // No longer visible: nothing on screen may still write to it.
      this.close();
      this.showMessage(t("review.lost"));
    });
    this.cleanups.push(unwatch);
    // The store stops re-reading this review's signed URLs once the screen is gone.
    this.cleanups.push(() => store.release(aid));

    // Keys: the annotator's (draw, tools, undo, the notes panel), while this screen is open.
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.defaultPrevented) return;
      annot.onKey(e);
    };
    document.addEventListener("keydown", onKey);
    this.cleanups.push(() => document.removeEventListener("keydown", onKey));
  }

  /** @param {string} text */
  showMessage(text) {
    render(this, h("p", { class: "ct-muted ct-review__message", role: "status" }, text));
  }

  /**
   * @param {HTMLElement} stage
   * @param {string} text
   */
  showInStage(stage, text) {
    render(stage, h("p", { class: "ct-muted ct-review__message", role: "status" }, text));
  }
}

// Another user signed in in this tab: the page's queue and annotator belong to the previous one.
onSessionChange(() => {
  if (shared && currentUser()?.id !== shared.userId) location.reload();
});
