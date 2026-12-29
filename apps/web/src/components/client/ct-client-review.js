// The review screen in client mode (ADR-0098, slice 3): read-only playback of one shared item with Sight's own 2D
// player (the image and video viewers and the video bar the studio's review screen uses, ADR-0038), the item's shared
// fields, and the container's items to step through. It shows only what the client's access returns: the item must be
// in the shared container, its file comes from GET /api/records/:type/:id/files/:field (signed URLs through the
// client's access) and nothing links into the studio app. The side panel holds the client's decision and notes
// (ct-client-feedback.js, ADR-0099). "Draw" turns on Sight's annotator over an in-memory store (lib/client-drawing.js,
// slice 4b): the client draws on the frame on screen, and the note it sends carries the flattened picture.
// A 3D version opens in the studio's own 3D frame (lib/review-3d.js over Sight's 3D viewer, ADR-0102): its notes carry
// the view on screen, and a drawing on the model is sent as the flattened view.
// /client/:type/:id/review/:item

import { t, tOptional } from "../../i18n/index.js";
import { api, ApiError, errorMessageKey } from "../../lib/api.js";
import { clientHref, mediaFieldOf, neighbours, recordName, shownFields } from "../../lib/client-site.js";
import { h, render } from "../../lib/dom.js";
import { extOf, mediaKind } from "../../lib/review-store.js";
import { navigate } from "../../lib/router.js";
import { icon } from "../../ui/icons.js";
import { sightVideoHooks, videoBarElement, wireVideoBar } from "../../ui/sight-player.js";
import { mountImage } from "../../vendor/sight/viewers/image.js";
import { mountVideo } from "../../vendor/sight/viewers/video.js";
import { viewerFor } from "../../vendor/sight/viewers/viewer.js";
import { createAnnotator } from "../../vendor/sight/annotate.js";
import { createClientDrawStore, drawingsAt, flattenDrawing, flattenView, frameOf, pictureFileName } from "../../lib/client-drawing.js";
import { drawingsAtView, modelLimit } from "../../lib/model-view.js";
import { fileSize } from "../../lib/note-cards.js";
import { currentClient } from "./client-session.js";
import { stateCard, waitLabel } from "./ct-client-app.js";
import { forgetContainer, readContainer, recentContainer, rememberContainer } from "./ct-client-container.js";
import { clientLive } from "../../lib/client-live.js";
import { pictureBox } from "./ct-client-home.js";
import { setTitle } from "../../lib/client-branding.js";
import { scrubAudioStore } from "../../lib/scrub-audio.js";

/** Sight's strings through Coreline's i18n (rule 7): `sight.<key>`, else Sight's own English. */
const sightT = (/** @type {string} */ key, /** @type {Record<string, unknown> | undefined} */ vars) => tOptional(`sight.${key}`, /** @type {any} */ (vars)) ?? undefined;

/** The annotator's personal settings (tool, colour, width) are kept in this browser under this prefix. */
const SETTING_PREFIX = "coreline-client-sight:";
/** Below this width of the frame the annotator lays its panels out for a phone. */
const NARROW_AT = 720;

/**
 * The page's one annotator and store (Sight's write queue is one per page and takes the first store; the annotator adds
 * page listeners per frame element, so the frame element `light` is made once too). Bound to the signed-in client:
 * another account in the same tab gets its own (the client site reloads on a sign-out).
 * `media` holds, per asset id on screen, its frame rate and playable URL for the store.
 * `onDrawings` is told when the drawings of the asset on screen change (the note box shows what goes with a note).
 * `drawOn` says whether the item on screen takes drawings (its feedback answer says so).
 * `files` holds the file description of each 3D item opened, for the 3D frame (signed URLs, the archive's base);
 * `r3d` is that frame, made with the first model (Sight's 3D viewer keeps its parsed models for the page's life).
 * @type {{ userId: number, store: ReturnType<typeof createClientDrawStore>, annot: any, light: HTMLElement, media: Map<string, { fps: number, url: string }>, files: Map<string, any>, r3d?: any, onDrawings: (() => void) | null, drawOn: boolean } | null}
 */
let shared = null;

/** Annotator settings pinned closed (Sight setting names, not translation keys). */
const CLOSED_SETTINGS = new Set(["panel", "read"].map((k) => `sight.annotate.${k}`));

/** @param {number} userId */
function sharedFor(userId) {
  if (shared && shared.userId === userId) return shared;
  /** @type {Map<string, { fps: number, url: string }>} */
  const media = new Map();
  const store = createClientDrawStore({ userId, fps: (aid) => media.get(aid)?.fps ?? 0, mediaUrl: (aid) => media.get(aid)?.url ?? "" });
  const local = (/** @type {string} */ key) => {
    // The annotator's notes panel stays closed: notes are written in the side panel (ct-client-feedback.js).
    if (CLOSED_SETTINGS.has(key)) return "false";
    try {
      return localStorage.getItem(SETTING_PREFIX + key);
    } catch {
      return null;
    }
  };
  const annot = createAnnotator({
    store,
    getSetting: local,
    putSetting: (/** @type {string} */ key, /** @type {string} */ value) => {
      try {
        localStorage.setItem(SETTING_PREFIX + key, value);
      } catch {
        // Private mode: the tool settings last for this visit.
      }
    },
    author: () => currentClient()?.name ?? "",
    // Drawing only: the client's notes are written in the side panel, so the annotator's notes panel, note states and
    // review states are not offered.
    // The Draw button (Sight's #annoBtn) shows only while the server stores drawings with client notes.
    can: (/** @type {string} */ cap) => cap === "write" && sh.drawOn,
    readPanel: false,
    notesBtnShown: () => false,
    onLooseDrawings: () => sh.onDrawings?.(),
    narrowAt: NARROW_AT,
    t: sightT,
  });
  const sh = {
    userId,
    store,
    annot,
    light: h("div", { class: "light ct-review__light ct-client-review__frame" }),
    media,
    files: /** @type {Map<string, any>} */ (new Map()),
    /** @type {any} */ r3d: undefined,
    onDrawings: /** @type {(() => void) | null} */ (null),
    drawOn: false,
  };
  shared = sh;
  return sh;
}

/**
 * What the side panel asks of the player for a note with a drawing (ct-client-feedback.js).
 * @typedef {{
 *   drawable: () => boolean,
 *   pending: () => { count: number, label: string } | null,
 *   capture: () => Promise<{ blob: Blob, name: string, frame: NoteFrame, ids: string[], frameMissing: boolean } | null>,
 *   clear: (ids: string[]) => Promise<void>,
 *   startDrawing: () => void,
 *   seek: (frame: NoteFrame) => boolean,
 *   view?: () => NoteFrame | null,
 *   model?: boolean,
 * }} DrawingPlayer
 * A 3D player (`model`) also gives the view on screen (`view`), which a new note carries without a drawing (ADR-0102).
 */

/** @typedef {{ field: string, t: number, fps: number | null } | { field: string, view: import("../../lib/model-view.js").ModelView }} NoteFrame */

/**
 * What Sight's 2D viewers ask of the annotator (view2d.js, video.js, video-bar.js), for a frame without one: nothing
 * to draw on, and the frame rate from the file.
 * @param {() => number} fps
 */
export function readOnlyAnnotator(fps) {
  const none = () => {};
  return {
    viewChanged: none,
    bind: none,
    restoreTool: none,
    abortGesture: none,
    followPlayhead: none,
    fpsKnown: () => fps() > 0,
    fps,
    snapTime: (/** @type {number} */ time) => time,
    toast: none,
  };
}

/**
 * The URL the player streams: the web rendition, else the original (as the studio's review store picks it).
 * @param {any} file a file description (GET …/files/:field)
 */
export function playUrl(file) {
  return String(file?.urls?.web ?? file?.urls?.original ?? "");
}

/** Whether a key goes to a text field or a button rather than the player. @param {EventTarget | null} target */
function isTyping(target) {
  const el = target instanceof HTMLElement ? target : null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName));
}

export class CtClientReview extends HTMLElement {
  /** @type {{ type?: string, id?: number, item?: number }} */
  params = {};
  token = 0;
  mounted = false;
  /** @type {(() => void)[]} */
  cleanups = [];
  /** @type {any} */
  viewer = null;
  /** @type {any} */
  vbar = null;
  /** @type {import("./ct-client-feedback.js").CtClientFeedback | null} */
  feedback = null;

  connectedCallback() {
    void this.open();
  }

  disconnectedCallback() {
    this.token++;
    this.teardown();
  }

  teardown() {
    for (const fn of this.cleanups.splice(0)) {
      try {
        fn();
      } catch (e) {
        console.warn(e);
      }
    }
    this.viewer = null;
    this.mounted = false;
    if (shared) shared.onDrawings = null;
  }

  /** Whether "play through" is on: the end of a video moves to the next item (a link's `?all=1`). */
  get playThrough() {
    return new URLSearchParams(location.search).get("all") === "1";
  }

  async open() {
    const token = ++this.token;
    const { type, id, item } = this.params;
    if (!type || !id || !item) return this.showPage(t("client.notSharedTitle"), t("client.notSharedText"));
    let data = recentContainer(type, id);
    // A list read a moment ago that lacks the item may be older than the item: read it again before saying it is gone.
    if (data && !(data.items ?? []).some((/** @type {any} */ i) => i.id === item)) data = null;
    if (!data) {
      render(this, waitLabel(t("app.loading")));
      try {
        data = await readContainer(type, id);
      } catch (e) {
        if (token !== this.token) return;
        return this.showPage(t("client.containerFailedTitle"), t(errorMessageKey(e) === "error.network" ? "client.serverUnreachable" : "client.loadFailed"), true);
      }
      if (token !== this.token) return;
      if (!data) return this.showPage(t("client.notSharedTitle"), t("client.notSharedText"));
    }
    const items = /** @type {any[]} */ (data.items ?? []);
    let at = neighbours(items, item);
    const current = items[at.index];
    // An item that is not in the shared list (any more) is not the client's to see, whatever its id.
    if (!current) return this.showPage(t("client.itemGoneTitle"), t("client.itemGoneText"), false, clientHref.container(type, id));

    /** The names the page shows for the list and the current item, from a (fresh) container body. @param {any} d */
    const namesOf = (d) => {
      const it = (d.items ?? []).find((/** @type {any} */ i) => i.id === item) ?? current;
      const f = shownFields(d.types, it.type, it.fields);
      const itemName = d.types?.[it.type]?.displayField ? recordName(d.types, it.type, it) : (f.find((x) => x.type === "text")?.text ?? recordName(d.types, it.type, it));
      return { listName: recordName(d.types, type, d.container), itemName, fields: f };
    };
    let { listName, itemName, fields } = namesOf(data);
    setTitle(itemName, listName);
    // Links to other items carry "play through" as it is when they are followed (the toggle rewrites them).
    const hrefOf = (/** @type {any} */ other) => `${clientHref.review(type, id, other.id)}${this.playThrough ? "?all=1" : ""}`;

    // The bar: back to the list, the item's place with previous / next, its name, and play through.
    const back = h("a", { class: "ct-review__tool", href: clientHref.container(type, id), title: t("client.backToList"), "aria-label": t("client.backToList") }, "←");
    const stepLink = (/** @type {any} */ other, /** @type {string} */ label, /** @type {string} */ shape) =>
      other ? h("a", { class: "ct-review__tool", href: hrefOf(other), "data-item": String(other.id), title: label, "aria-label": label }, icon(shape)) : h("span", { class: "ct-review__tool ct-client-review__off", "aria-hidden": "true" }, icon(shape));
    const thru = h(
      "button",
      { type: "button", class: "ct-review__tool", "aria-pressed": String(this.playThrough), title: t("client.playThroughTitle") },
      icon("play"),
      h("span", { class: "ct-client-review__tool-text" }, t("client.playThrough")),
    );
    thru.addEventListener("click", () => {
      const url = new URL(location.href);
      if (this.playThrough) url.searchParams.delete("all");
      else url.searchParams.set("all", "1");
      history.replaceState(history.state, "", url.pathname + url.search);
      thru.setAttribute("aria-pressed", String(this.playThrough));
      for (const a of this.querySelectorAll("a[data-item]")) a.setAttribute("href", hrefOf({ id: Number(a.getAttribute("data-item")) }));
    });
    const posOf = (/** @type {number} */ total) => h("span", { class: "ct-client-review__pos ct-num", "aria-label": t("client.position", { n: at.index + 1, total }) }, `${at.index + 1} / ${total}`);
    let prevEl = stepLink(at.prev, t("client.previous"), "chevron-left");
    let posEl = posOf(items.length);
    let nextEl = stepLink(at.next, t("client.next"), "chevron-right");
    const titleEl = h("h1", { class: "ct-review__title", tabindex: "-1", title: `${listName} · ${itemName}` }, itemName);
    const bar = h("div", { class: "light-bar ct-review__bar" }, back, prevEl, posEl, nextEl, titleEl, h("span", { class: "ct-review__spacer" }), thru);
    const stage = h("div", { class: "ct-review__stage" }, waitLabel(t("client.loadingMedia")));
    const user = currentClient();
    const sh = user ? sharedFor(user.id) : null;
    // Draw (slice 4b): shown once the media is on screen and the server says drawings go with notes.
    const drawBtn = h(
      "button",
      { type: "button", id: "annoBtn", class: "ct-review__tool an-btn ct-client-review__draw", hidden: true, title: t("client.draw.title"), "aria-label": t("client.draw.title"), onclick: () => sh?.annot.toggle() },
      icon("pencil"),
      h("span", { class: "ct-client-review__tool-text" }, t("client.draw.button")),
      h("span", { class: "an-badge", hidden: true }),
    );
    const eyeBtn = h("button", { type: "button", id: "drawEyeBtn", class: "ct-review__tool an-btn", hidden: true, "aria-label": t("client.draw.hide") });
    bar.append(eyeBtn, drawBtn);
    const frame = sh?.light ?? h("div", { class: "light ct-review__light ct-client-review__frame" });
    render(frame, bar, stage);

    const detailsOf = (/** @type {typeof fields} */ f, /** @type {string} */ name) =>
      f.length ? h("dl", { class: "ct-client-review__fields" }, ...f.filter((x) => x.text !== name).flatMap((x) => [h("dt", {}, x.label), h("dd", { class: x.type === "longtext" ? "ct-client-review__long" : "" }, x.text)])) : h("span", { hidden: true });
    const listOf = (/** @type {any} */ d) =>
      h(
        "ol",
        { class: "ct-client-review__items" },
        ...(d.items ?? []).map((/** @type {any} */ other, /** @type {number} */ i) => {
          const f = shownFields(d.types, other.type, other.fields);
          const name = d.types?.[other.type]?.displayField ? recordName(d.types, other.type, other) : (f.find((x) => x.type === "text")?.text ?? recordName(d.types, other.type, other));
          return h(
            "li",
            {},
            h(
              "a",
              { class: `ct-client-review__item${other.id === current.id ? " ct-client-review__item--current" : ""}`, href: hrefOf(other), "data-item": String(other.id), ...(other.id === current.id ? { "aria-current": "true" } : {}) },
              h("span", { class: "ct-client-review__n" }, String(i + 1)),
              pictureBox(other.thumbnail, "ct-client-review__thumb"),
              h("span", { class: "ct-client-review__item-text" }, name),
            ),
          );
        }),
      );
    const listNameEl = h("p", { class: "ct-client-review__list-name" }, listName);
    const itemNameEl = h("h2", { class: "ct-client-review__item-name" }, itemName);
    let detailsEl = detailsOf(fields, itemName);
    /** @type {HTMLElement} */
    let itemsTitleEl = h("h3", { class: "ct-client-review__items-title" }, t("client.inThisList", { count: items.length }));
    /** @type {HTMLElement} */
    let itemsEl = listOf(data);
    const side = h(
      "aside",
      { class: "ct-client-review__side", "aria-label": t("client.details") },
      listNameEl,
      itemNameEl,
      detailsEl,
      // The client's decision and notes on this item (ADR-0099).
      this.feedbackFor(current.type, current.id),
      itemsTitleEl,
      itemsEl,
    );

    /**
     * A change of the list from the client channel: the bar, the details and the list are drawn again in place; the
     * player and the feedback panel stay. An item no longer in the list ends the page with that said.
     * @param {any} fresh
     */
    const refresh = (fresh) => {
      if (token !== this.token) return;
      const list = /** @type {any[]} */ (fresh.items ?? []);
      at = neighbours(list, item);
      if (!list[at.index]) return this.showPage(t("client.itemGoneTitle"), t("client.itemGoneText"), false, clientHref.container(type, id));
      ({ listName, itemName, fields } = namesOf(fresh));
      setTitle(itemName, listName);
      titleEl.textContent = itemName;
      titleEl.title = `${listName} · ${itemName}`;
      listNameEl.textContent = listName;
      itemNameEl.textContent = itemName;
      const swap = (/** @type {HTMLElement} */ el, /** @type {HTMLElement} */ next) => (el.replaceWith(next), next);
      prevEl = swap(prevEl, stepLink(at.prev, t("client.previous"), "chevron-left"));
      posEl = swap(posEl, posOf(list.length));
      nextEl = swap(nextEl, stepLink(at.next, t("client.next"), "chevron-right"));
      detailsEl = swap(detailsEl, detailsOf(fields, itemName));
      itemsTitleEl = swap(itemsTitleEl, h("h3", { class: "ct-client-review__items-title" }, t("client.inThisList", { count: list.length })));
      itemsEl = swap(itemsEl, listOf(fresh));
    };
    this.teardown();
    render(this, h("div", { class: "ct-client-review" }, frame, side));
    // The list stays live (slice 5): from the body it was drawn from, so changes made since the read are applied too.
    const live = clientLive.subscribe(
      { view: "container", type, id },
      data,
      (fresh) => {
        rememberContainer(type, id, fresh);
        refresh(fresh);
      },
      () => {
        forgetContainer(type, id);
        if (token === this.token) this.showPage(t("client.notSharedTitle"), t("client.notSharedText"));
      },
    );
    this.cleanups.push(() => live.stop());
    side.querySelector(".ct-client-review__item--current")?.scrollIntoView({ block: "nearest" });

    let fileFps = 0;
    // Keys: the annotator's while drawing (tools, undo), then Space plays and pauses, ← and → step a frame, ↑ and ↓ go
    // to the previous and next item.
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.defaultPrevented) return;
      if (this.mounted && !drawBtn.hidden && sh?.annot.onKey(e)) return;
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      const video = this.viewer?.media instanceof HTMLVideoElement ? /** @type {HTMLVideoElement} */ (this.viewer.media) : null;
      if (e.key === " " && video) {
        e.preventDefault();
        if (video.paused) void video.play().catch(() => {});
        else video.pause();
      } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && video) {
        e.preventDefault();
        video.pause();
        const step = 1 / (Number(fileFps) > 0 ? Number(fileFps) : 24);
        video.currentTime = Math.max(0, Math.min(video.duration || Infinity, video.currentTime + (e.key === "ArrowLeft" ? -step : step)));
      } else if (e.key === "ArrowUp" && at.prev) {
        e.preventDefault();
        navigate(hrefOf(at.prev));
      } else if (e.key === "ArrowDown" && at.next) {
        e.preventDefault();
        navigate(hrefOf(at.next));
      }
    };
    document.addEventListener("keydown", onKey);
    this.cleanups.push(() => document.removeEventListener("keydown", onKey));

    const field = mediaFieldOf(data.types, current.type);
    if (!field) return this.showInStage(stage, t("client.noMedia"));
    /** @type {any} */
    let file;
    const readFile = () => api("GET", `/records/${encodeURIComponent(current.type)}/${current.id}/files/${encodeURIComponent(field)}`);
    try {
      file = await readFile();
    } catch (e) {
      if (token !== this.token) return;
      if (e instanceof ApiError && e.status === 404) return this.showInStage(stage, t("client.noMedia"));
      return this.showInStage(stage, t(errorMessageKey(e) === "error.network" ? "client.serverUnreachable" : "client.mediaFailed"), () => void this.open());
    }
    if (token !== this.token) return;
    const kind = file ? viewerFor({ kind: mediaKind(file) }) : null;
    if (kind === "model3d" && sh) return this.open3d({ sh, stage, frame, file, field, current, token, readFile, drawBtn });
    if (kind !== "video" && kind !== "image") return this.showInStage(stage, t(kind ? "client.unsupported" : "client.noMedia"));
    if (!playUrl(file)) {
      // Still being processed (the worker makes the web copy), or the original is gone and no copy was made.
      const processing = file.status && file.status !== "ready" && file.status !== "failed";
      return this.showInStage(stage, t(processing ? "client.mediaProcessing" : "client.noMedia"), processing ? () => void this.open() : undefined);
    }
    fileFps = Number(file.fps) || 0;
    const isVideo = kind === "video";
    const asset = { id: `client:${current.type}:${current.id}:${field}`, kind, name: String(file.name ?? ""), ext: extOf(file.name), width: Number(file.width) || 0, height: Number(file.height) || 0, duration: Number(file.duration) || 0 };
    let url = playUrl(file);
    const annot = sh ? sh.annot : readOnlyAnnotator(() => fileFps);
    const vbarEl = isVideo ? videoBarElement() : null;
    if (vbarEl) frame.append(vbarEl);
    const ctl = /** @type {Record<string, any>} */ ({ el: frame, bar: vbarEl, asset });
    if (sh) {
      sh.drawOn = !!this.feedback?.drawingsOn;
      sh.media.set(asset.id, { fps: fileFps, url });
      sh.annot.mount(frame);
      sh.annot.setAsset(asset);
      sh.annot.refreshCaps?.();
      this.cleanups.push(() => {
        if (sh.annot.isOn()) sh.annot.toggle(false);
        sh.annot.unmount();
      });
    }
    this.mounted = true;
    /** @type {Record<string, any>} */
    let hooks = {};
    if (isVideo) {
      // The scrub sound (ADR-0116) reads the file's signed URLs; an expired link (403) reads the file again.
      const refreshFile = () =>
        readFile().then((/** @type {any} */ fresh) => {
          if (token === this.token && fresh) file = fresh;
        });
      const made = sightVideoHooks({ ctl: () => (this.mounted ? ctl : null), annot, store: { fps: async () => fileFps, video: { scrubAudio: scrubAudioStore(() => file, { refresh: refreshFile }) } }, asset, mediaUrl: () => url, scrubUrl: () => String(file?.urls?.scrub_copy ?? ""), t: sightT });
      this.vbar = made.vbar;
      hooks = made.hooks;
    }
    const vhost = {
      ctl: () => (this.mounted ? ctl : null),
      annot,
      theme: () => ({}),
      thumbSrc: () => String(file.urls?.poster ?? file.urls?.thumb ?? ""),
      loadTurn: () => ({ rot: 0, mir: false, mirV: false }),
      saveTurn: () => {},
      rotHeld: () => false,
      takeRotTool: () => null,
      t: sightT,
      ...hooks,
    };
    render(stage);
    const docSize = asset.width > 0 && asset.height > 0 ? { w: asset.width, h: asset.height } : undefined;
    this.viewer = (isVideo ? mountVideo : mountImage)(stage, asset, url, docSize ? { docSize } : {}, vhost);
    this.cleanups.push(() => this.viewer?.destroy?.());
    const media = /** @type {HTMLImageElement | HTMLVideoElement} */ (this.viewer.media);
    if (media instanceof HTMLVideoElement && vbarEl && this.vbar) this.cleanups.push(wireVideoBar(this.vbar, vbarEl, media));
    if (sh) this.wireDrawing(sh, { media, asset, field, token });
    // An expired signed URL: new URLs, then the picture again, a video where it was. A second failure in a row, or no
    // new URLs, says so with Retry instead of leaving a blank stage (a format the browser cannot play, a copy not made yet).
    let retried = false;
    const failed = (/** @type {any} */ latest) => {
      if (token !== this.token) return;
      const processing = latest?.status === "processing";
      this.showInStage(stage, t(processing ? "client.mediaProcessing" : "client.mediaFailed"), () => void this.open());
    };
    media.addEventListener("error", () => {
      if (retried) return failed(file);
      retried = true;
      const time = media instanceof HTMLVideoElement ? media.currentTime : 0;
      readFile().then(
        (/** @type {any} */ fresh) => {
          if (token !== this.token) return;
          if (!playUrl(fresh)) return failed(fresh);
          file = fresh;
          url = playUrl(fresh);
          sh?.media.set(asset.id, { fps: fileFps, url });
          media.src = url;
          if (media instanceof HTMLVideoElement && time) media.currentTime = time;
        },
        () => failed(file),
      );
    });
    media.addEventListener(isVideo ? "loadeddata" : "load", () => (retried = false));
    // Play through: the next item starts by itself (the frame's video autoplays; this covers a browser that waits).
    if (media instanceof HTMLVideoElement && this.playThrough) media.addEventListener("loadeddata", () => void media.play().catch(() => {}), { once: true });
    if (media instanceof HTMLVideoElement) {
      media.addEventListener("ended", () => {
        if (token === this.token && this.playThrough && !media.loop && at.next) navigate(hrefOf(at.next), { replace: true });
      });
    }
  }

  /**
   * A 3D version (ADR-0102): the studio's 3D frame (lib/review-3d.js) over Sight's 3D viewer, in this page's frame. The
   * model loads from the signed URLs the client's own file read gave (an archive's members by its signed path), with
   * Sight's progress plate; a model larger than this device opens is refused first, with the sizes said. A failed load
   * whose link expired reads the file again and loads once more; any other failure stays as the viewer says it.
   * @param {{ sh: NonNullable<typeof shared>, stage: HTMLElement, frame: HTMLElement, file: any, field: string, current: { type: string, id: number }, token: number, readFile: () => Promise<any>, drawBtn: HTMLElement }} at
   */
  async open3d({ sh, stage, frame, file, field, current, token, readFile, drawBtn }) {
    const urls = file?.urls ?? {};
    if (!urls.original && !urls.zip) return this.showInStage(stage, t("client.noMedia"));
    const limit = modelLimit();
    const size = Number(file.size) || 0;
    if (size > limit.bytes) return this.showInStage(stage, t(limit.phone ? "client.model.tooLargePhone" : "client.model.tooLarge", { size: fileSize(size), limit: fileSize(limit.bytes) }));
    render(stage, waitLabel(t("client.model.preparing")));
    const aid = `client:${current.type}:${current.id}:${field}`;
    const asset = { id: aid, kind: "model3d", name: String(file.name ?? ""), ext: extOf(file.name), width: 0, height: 0, duration: 0 };
    /** @type {any} */
    let r3d;
    sh.files.set(aid, file);
    try {
      r3d = await this.review3d(sh);
      // A model archive (ADR-0040): its member list picks the model it opens with.
      if (asset.ext === ".zip") {
        if (!urls.zip) throw new Error("no archive URL");
        const res = await fetch(String(urls.zip), { credentials: "same-origin" });
        if (!res.ok) throw new Error(`archive ${res.status}`);
        const members = /** @type {{ path: string, size: number }[]} */ ((await res.json()).members ?? []);
        if (token !== this.token) return;
        const main = r3d.pickMainModel(members, asset.name);
        if (!main) return this.showInStage(stage, t("client.model.noModel"));
        r3d.setArchive(aid, { main, members });
        asset.ext = extOf(main);
      } else r3d.setArchive(aid, null);
    } catch (e) {
      console.warn(e);
      if (token === this.token) this.showInStage(stage, t(errorMessageKey(e) === "error.network" || e instanceof TypeError ? "client.serverUnreachable" : "client.mediaFailed"), () => void this.open());
      return;
    }
    if (token !== this.token) return;
    sh.drawOn = !!this.feedback?.drawingsOn;
    sh.media.set(aid, { fps: 0, url: String(urls.original ?? "") });
    drawBtn.title = t("client.model.drawTitle");
    drawBtn.setAttribute("aria-label", t("client.model.drawTitle"));
    sh.annot.mount(frame);
    sh.annot.setAsset(asset);
    sh.annot.refreshCaps?.();
    this.cleanups.push(() => {
      if (sh.annot.isOn()) sh.annot.toggle(false);
      sh.annot.unmount();
    });
    this.mounted = true;
    render(stage);
    let m = r3d.mount(stage, frame, asset);
    this.viewer = m.viewer;
    let retried = false;
    // model3d.js shows a failure as `.ph` in its element; nothing else tells the frame. An expired link (403 on a
    // one-byte read) gets new URLs and one more load.
    const watch = new MutationObserver(() => {
      if (retried || !m.viewer.surface.querySelector(":scope > .ph")) return;
      retried = true;
      const probe = r3d.host.store.mediaUrl(aid);
      void fetch(probe, { headers: { Range: "bytes=0-0" } })
        .then((res) => {
          void res.body?.cancel().catch(() => {});
          if (res.status !== 403) throw new Error("not an expired link");
          return readFile();
        })
        .then((fresh) => {
          if (token !== this.token) return;
          sh.files.set(aid, fresh);
          m.unmount();
          r3d.renew();
          m = r3d.mount(stage, frame, asset);
          this.viewer = m.viewer;
          watch.observe(m.viewer.surface, { childList: true });
        })
        .catch(() => {});
    });
    watch.observe(m.viewer.surface, { childList: true });
    this.cleanups.push(() => {
      watch.disconnect();
      m.unmount();
    });
    // The 3D keys (fly, frame, saved views, shading) while the annotator is off; the page's own keys still step items.
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.defaultPrevented || isTyping(e.target) || sh.annot.isOn()) return;
      r3d.onKey(e);
    };
    const onKeyUp = (/** @type {KeyboardEvent} */ e) => r3d.onKeyUp(e);
    const onBlur = () => r3d.releaseKeys();
    document.addEventListener("keydown", onKey);
    document.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    this.cleanups.push(() => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      r3d.releaseKeys();
    });
    this.wireDrawing3d(sh, r3d, { asset, field, token });
  }

  /**
   * The page's 3D frame, made with the first model: three.js and Sight's viewer load only then. Its 3D look and the
   * per-model turns and saved views are kept in this browser per client account, apart from any studio account's.
   * @param {NonNullable<typeof shared>} sh
   */
  async review3d(sh) {
    if (sh.r3d) return sh.r3d;
    const [{ createModel3d }, { meshOrder }, { createReview3d, pickMainModel }] = await Promise.all([
      import("../../vendor/sight/viewers/model3d.js"),
      import("../../vendor/sight/model3d-core.js"),
      import("../../lib/review-3d.js"),
    ]);
    const key = (/** @type {string} */ k) => `${SETTING_PREFIX}u${sh.userId}:${k}`;
    sh.r3d ??= Object.assign(
      createReview3d({
        store: {
          mediaUrl: (aid) => String(sh.files.get(aid)?.urls?.original ?? ""),
          file: (aid) => sh.files.get(aid) ?? null,
        },
        annot: sh.annot,
        t: sightT,
        createModel3d,
        meshOrder,
        prefs: {
          read: (k) => {
            try {
              return localStorage.getItem(key(k));
            } catch {
              return null;
            }
          },
          write: (k, text) => {
            try {
              localStorage.setItem(key(k), text);
            } catch {
              // Private mode: the look lasts for this visit.
            }
          },
        },
      }),
      { pickMainModel },
    );
    return sh.r3d;
  }

  /**
   * Notes and drawings on a 3D version (ADR-0102), as the studio's 3D review has them: a drawing is made at a view
   * (Sight's 3D annotator: the camera, hidden meshes, explode and pose), and a new note carries the view on screen.
   * A drawing shown at the view goes with the next note as the flattened view; "Go to view" in the thread moves the
   * model back to a note's view.
   * @param {NonNullable<typeof shared>} sh
   * @param {any} r3d
   * @param {{ asset: { id: string, name: string }, field: string, token: number }} at
   */
  wireDrawing3d(sh, r3d, { asset, field, token }) {
    const live = () => token === this.token && this.mounted;
    const fb = this.feedback;
    const shown = () => drawingsAtView(drawingsAt(sh.annot, null, 25), r3d.view());
    /** @type {DrawingPlayer} */
    const player = {
      model: true,
      drawable: () => live() && !!r3d.view(),
      pending: () => {
        if (!live()) return null;
        const items = shown();
        return items.length ? { count: items.length, label: "" } : null;
      },
      view: () => {
        const view = live() ? r3d.view() : null;
        return view ? { field, view } : null;
      },
      capture: async () => {
        if (!live()) return null;
        await sh.annot.flush?.();
        const items = shown();
        const view = r3d.view();
        if (!items.length || !view) return null;
        const { blob } = await flattenView({ capture: () => r3d.capture(), items });
        return { blob, name: pictureFileName(asset.name, t("client.model.viewName")), frame: { field, view }, ids: items.map((/** @type {any} */ it) => it.id), frameMissing: false };
      },
      clear: async (ids) => {
        if (!ids.length) return;
        await sh.annot.flush?.();
        const now = Date.now() + 1;
        sh.store.forget(ids);
        if (token === this.token) sh.annot.applyRows(ids.map((id) => ({ id, kind: "shape", target_asset_id: asset.id, deleted_at: now, updated_at: now })));
        if (sh.annot.isOn() && !drawingsAt(sh.annot, null, 25).length) sh.annot.toggle(false);
      },
      startDrawing: () => {
        if (live() && !sh.annot.isOn()) sh.annot.toggle(true);
      },
      seek: (frame) => {
        if (!live() || frame.field !== field || !("view" in frame)) return false;
        if (sh.annot.isOn()) sh.annot.toggle(false);
        const moved = r3d.goToView(frame.view);
        if (moved) this.querySelector(".ct-review__stage")?.scrollIntoView?.({ block: "nearest" });
        return moved;
      },
    };
    // The note box says whether a drawing goes with the note, so it follows the camera: re-checked when a camera move
    // ends (a pointer or wheel gesture on the model, a saved view by key).
    let queued = false;
    const changed = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        if (live()) fb?.drawingChanged();
      });
    };
    sh.onDrawings = changed;
    const stage = this.querySelector(".ct-review__stage");
    const evs = /** @type {const} */ (["pointerup", "wheel", "keyup", "touchend"]);
    for (const ev of evs) (ev === "keyup" ? document : stage)?.addEventListener(ev, changed, { passive: true });
    this.cleanups.push(() => {
      for (const ev of evs) (ev === "keyup" ? document : stage)?.removeEventListener(ev, changed);
    });
    if (fb) {
      fb.player = player;
      const known = (/** @type {boolean} */ on) => {
        if (token !== this.token) return;
        sh.drawOn = on;
        if (!on && sh.annot.isOn()) sh.annot.toggle(false);
        sh.annot.refreshCaps?.();
      };
      known(fb.drawingsOn);
      fb.onDrawingsKnown = known;
      // Once the model is up the view exists: the note box can say so.
      void r3d.whenReady(asset.id).then(() => token === this.token && fb.drawingChanged());
      fb.drawingChanged();
    }
    this.cleanups.push(() => {
      if (fb && fb.player === player) {
        fb.player = null;
        fb.onDrawingsKnown = null;
      }
    });
  }

  /**
   * The decision and the client thread of the item on screen (ADR-0099), hidden until the server says they are set up.
   * @param {string} type
   * @param {number} id
   */
  feedbackFor(type, id) {
    const el = /** @type {import("./ct-client-feedback.js").CtClientFeedback} */ (document.createElement("ct-client-feedback"));
    el.item = { type, id };
    this.feedback = el;
    el.dataset.slot = "client-feedback";
    el.classList.add("ct-client-review__feedback");
    return el;
  }

  /**
   * Drawing on the item on screen (slice 4b): the Draw button, and what the side panel asks of the player for a note
   * with a drawing. The drawings shown at the playhead go with the next note; once it is sent they are cleared.
   * @param {NonNullable<typeof shared>} sh
   * @param {{ media: HTMLImageElement | HTMLVideoElement, asset: { id: string, name: string, width: number, height: number }, field: string, token: number }} at
   */
  wireDrawing(sh, { media, asset, field, token }) {
    const video = media instanceof HTMLVideoElement ? media : null;
    const fps = () => Number(sh.annot.fps?.()) || sh.media.get(asset.id)?.fps || 25;
    const time = () => (video ? video.currentTime : null);
    const live = () => token === this.token && this.mounted;
    const fb = this.feedback;
    /** @type {DrawingPlayer} */
    const player = {
      drawable: () => live(),
      pending: () => {
        // A playing video has no frame to draw on: what goes with a note is said once it stops.
        if (!live() || (video && !video.paused)) return null;
        const items = drawingsAt(sh.annot, time(), fps());
        if (!items.length) return null;
        const t0 = time();
        return { count: items.length, label: t0 === null ? "" : frameOf(t0, fps()).label };
      },
      capture: async () => {
        if (!live()) return null;
        // What is being drawn right now counts: the annotator commits its open stroke or text first.
        await sh.annot.flush?.();
        if (video && !video.paused) return null;
        const t0 = time();
        const items = drawingsAt(sh.annot, t0, fps());
        if (!items.length) return null;
        const label = t0 === null ? "" : frameOf(t0, fps()).label;
        const { blob, frameMissing } = await flattenDrawing({ media, items, width: asset.width, height: asset.height, label });
        return { blob, name: pictureFileName(asset.name, label), frame: { field, t: t0 ?? 0, fps: t0 === null ? null : fps() }, ids: items.map((/** @type {any} */ it) => it.id), frameMissing };
      },
      clear: async (ids) => {
        if (!ids.length) return;
        await sh.annot.flush?.();
        const now = Date.now() + 1;
        sh.store.forget(ids);
        if (token === this.token) sh.annot.applyRows(ids.map((id) => ({ id, kind: "shape", target_asset_id: asset.id, deleted_at: now, updated_at: now })));
        if (sh.annot.isOn() && !drawingsAt(sh.annot, null, fps()).length) sh.annot.toggle(false);
      },
      startDrawing: () => {
        if (!live()) return;
        if (video && !video.paused) video.pause();
        if (!sh.annot.isOn()) sh.annot.toggle(true);
      },
      seek: (frame) => {
        if (!live() || frame.field !== field || !("t" in frame)) return false;
        if (video) {
          video.pause();
          video.currentTime = Math.max(0, frame.t);
        }
        media.scrollIntoView?.({ block: "nearest" });
        return true;
      },
    };
    const changed = () => fb?.drawingChanged();
    sh.onDrawings = changed;
    if (video) {
      // The note box says which frame a drawing goes with, so it follows the playhead.
      for (const ev of ["seeked", "pause", "play"]) video.addEventListener(ev, changed);
      this.cleanups.push(() => {
        for (const ev of ["seeked", "pause", "play"]) video.removeEventListener(ev, changed);
      });
    }
    // Drawing changes the annotator makes without a new loose-drawing count (a moved stroke) need no new label.
    if (fb) {
      fb.player = player;
      const known = (/** @type {boolean} */ on) => {
        if (token !== this.token) return;
        sh.drawOn = on;
        if (!on && sh.annot.isOn()) sh.annot.toggle(false);
        sh.annot.refreshCaps?.();
      };
      known(fb.drawingsOn);
      fb.onDrawingsKnown = known;
      fb.drawingChanged();
    }
    this.cleanups.push(() => {
      if (fb && fb.player === player) {
        fb.player = null;
        fb.onDrawingsKnown = null;
      }
    });
  }

  /**
   * A message where the picture would be; the bar, the details and the list stay, so one item does not stop the session.
   * @param {HTMLElement} stage
   * @param {string} text
   * @param {() => void} [retry]
   */
  showInStage(stage, text, retry) {
    render(
      stage,
      h(
        "div",
        { class: "ct-client-review__message", role: "status" },
        h("p", {}, text),
        retry ? h("button", { type: "button", class: "ct-button", onclick: retry }, t("client.retry")) : null,
      ),
    );
  }

  /**
   * A whole-page state (the list could not be read, is not shared, or no longer holds the item).
   * @param {string} title
   * @param {string} text
   * @param {boolean} [retry]
   * @param {string} [backHref]
   */
  showPage(title, text, retry = false, backHref = clientHref.home()) {
    // Work still in flight for the page being replaced (a file read) must not mount a player behind this one.
    this.token++;
    this.teardown();
    setTitle(title);
    render(
      this,
      h(
        "div",
        { class: "ct-client-review__page" },
        stateCard({
          title,
          text,
          alert: retry,
          actions: [
            retry ? h("button", { type: "button", class: "ct-button ct-button--primary", onclick: () => void this.open() }, t("client.retry")) : null,
            h("a", { class: "ct-button", href: backHref }, t(backHref === clientHref.home() ? "client.toHome" : "client.backToList")),
          ],
        }),
      ),
    );
  }
}
