// The review screen in client mode (ADR-0098, slice 3): read-only playback of one shared item with Sight's own 2D
// player (the image and video viewers and the video bar the studio's review screen uses, ADR-0038), the item's shared
// fields, and the container's items to step through. It shows only what the client's access returns: the item must be
// in the shared container, its file comes from GET /api/records/:type/:id/files/:field (signed URLs through the
// client's access) and nothing links into the studio app. The side panel holds the client's decision and notes
// (ct-client-feedback.js, ADR-0099); drawing on the frame is not here yet.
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
import { stateCard, waitLabel } from "./ct-client-app.js";
import { forgetContainer, readContainer, recentContainer, rememberContainer } from "./ct-client-container.js";
import { clientLive } from "../../lib/client-live.js";
import { pictureBox } from "./ct-client-home.js";

/** Sight's strings through Coreline's i18n (rule 7): `sight.<key>`, else Sight's own English. */
const sightT = (/** @type {string} */ key, /** @type {Record<string, unknown> | undefined} */ vars) => tOptional(`sight.${key}`, /** @type {any} */ (vars)) ?? undefined;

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
    document.title = `${itemName} · ${listName} · ${t("client.siteName")}`;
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
    const frame = h("div", { class: "light ct-review__light ct-client-review__frame" }, bar, stage);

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
      document.title = `${itemName} · ${listName} · ${t("client.siteName")}`;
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
    // Keys: Space plays and pauses, ← and → step a frame, ↑ and ↓ go to the previous and next item.
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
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
    if (kind !== "video" && kind !== "image") return this.showInStage(stage, t(kind ? "client.unsupported" : "client.noMedia"));
    if (!playUrl(file)) {
      // Still being processed (the worker makes the web copy), or the original is gone and no copy was made.
      const processing = file.status && file.status !== "ready" && file.status !== "failed";
      return this.showInStage(stage, t(processing ? "client.mediaProcessing" : "client.noMedia"), processing ? () => void this.open() : undefined);
    }
    fileFps = Number(file.fps) || 0;
    const isVideo = kind === "video";
    const asset = { id: `client:${current.type}:${current.id}:${field}`, kind, name: String(file.name ?? ""), ext: extOf(file.name), width: Number(file.width) || 0, height: Number(file.height) || 0, duration: Number(file.duration) || 0 };
    const annot = readOnlyAnnotator(() => fileFps);
    const vbarEl = isVideo ? videoBarElement() : null;
    if (vbarEl) frame.append(vbarEl);
    const ctl = /** @type {Record<string, any>} */ ({ el: frame, bar: vbarEl, asset });
    this.mounted = true;
    let url = playUrl(file);
    /** @type {Record<string, any>} */
    let hooks = {};
    if (isVideo) {
      const made = sightVideoHooks({ ctl: () => (this.mounted ? ctl : null), annot, store: { fps: async () => fileFps }, asset, mediaUrl: () => url, t: sightT });
      this.vbar = made.vbar;
      hooks = made.hooks;
    }
    const vhost = {
      ctl: () => (this.mounted ? ctl : null),
      annot,
      theme: () => ({}),
      thumbSrc: () => String(file.urls?.thumb ?? file.urls?.poster ?? ""),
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
   * The decision and the client thread of the item on screen (ADR-0099), hidden until the server says they are set up.
   * @param {string} type
   * @param {number} id
   */
  feedbackFor(type, id) {
    const el = /** @type {import("./ct-client-feedback.js").CtClientFeedback} */ (document.createElement("ct-client-feedback"));
    el.item = { type, id };
    el.dataset.slot = "client-feedback";
    el.classList.add("ct-client-review__feedback");
    return el;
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
    document.title = `${title} · ${t("client.siteName")}`;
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
