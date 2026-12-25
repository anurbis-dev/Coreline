// The parts of Sight's 2D player (ADR-0037, ADR-0038) that every Coreline frame wires the same way: the video bar's
// DOM, the video module's frame hooks, and the bar's own controls. The studio review screen (ct-review.js) and the
// client review site's player (components/client/ct-client-review.js, ADR-0098) both use them, so the client plays
// exactly what the studio plays.

import { t } from "../i18n/index.js";
import { h } from "../lib/dom.js";
import { createVideoBar } from "../vendor/sight/viewers/video-bar.js";

/** The video bar's DOM (video-bar.js reads it by these classes and data attributes). */
export function videoBarElement() {
  return h(
    "div",
    { class: "vbar ct-vbar" },
    h("button", { type: "button", class: "ct-vbar__btn ct-vbar__play", "data-play": "", title: t("review.play"), "aria-label": t("review.play") }, "▶"),
    h("span", { class: "ct-vbar__time", "data-cur": "", tabindex: "0" }),
    h("div", { class: "vtrack ct-vbar__track" }, h("div", { class: "vcaches" }), h("div", { class: "vplay" })),
    h("span", { class: "ct-vbar__time ct-vbar__dur", "data-dur": "" }),
    h("span", { class: "ct-vbar__snd" }, h("button", { type: "button", class: "ct-vbar__btn", "data-snd": "" }), h("div", { class: "vpop", hidden: true }, h("i"), h("b"))),
    h("button", { type: "button", class: "ct-vbar__btn", "data-loop": "" }),
    h("span", { class: "ct-vbar__mem", "data-mem": "", hidden: true }),
  );
}

/**
 * A time as `m:ss.t`. Tenths first, so 59.96 s reads 1:00.0, not 0:60.0.
 * @param {number} s seconds
 */
export function fmtTime(s) {
  const tenths = Math.round(Math.max(0, s) * 10);
  const m = Math.floor(tenths / 600);
  return `${m}:${((tenths - m * 600) / 10).toFixed(1).padStart(4, "0")}`;
}

/**
 * The video module's frame hooks (viewers/video.js, video-bar.js). Coreline has no server-side RAM window, scrub
 * copy or scrub sound yet: the player streams the signed `web` rendition, and those hooks do nothing.
 * @param {{
 *   ctl: () => Record<string, any> | null,
 *   annot: any,
 *   store: { fps: (asset: any) => Promise<number> } & Record<string, any>,
 *   asset: { id: string },
 *   mediaUrl: (id: string) => string,
 *   t: (key: string, vars?: Record<string, unknown>) => string | undefined,
 * }} frame
 * @returns {{ vbar: ReturnType<typeof createVideoBar>, hooks: Record<string, any> }}
 */
export function sightVideoHooks({ ctl, annot, store, asset, mediaUrl, t: sightT }) {
  const snap = {
    scrubSnapped: (/** @type {PointerEvent} */ e) => e.ctrlKey || e.metaKey,
    scrubSnap: (/** @type {number} */ time, /** @type {number} */ tol) => annot.snapTime?.(time, tol) ?? time,
    snapPx: () => 10,
  };
  const vbar = createVideoBar({
    ctl,
    // The bar reads the frame rate from the store; scrub sound (store.video) is not offered by Coreline's store.
    store,
    annot,
    curAsset: () => asset,
    flash: (/** @type {string} */ s) => annot.toast?.(s),
    fmtTime,
    placeMenu: (/** @type {HTMLElement} */ m, /** @type {number} */ x, /** @type {number} */ y) => {
      m.style.position = "fixed";
      m.style.left = `${Math.max(4, Math.min(x, innerWidth - m.offsetWidth - 4))}px`;
      m.style.top = `${Math.max(4, y)}px`;
    },
    uiK: () => 1,
    t: sightT,
    seqDurs: () => [],
    seqLocate: () => ({ k: 0, t: 0 }),
    seqGo: () => {},
    paintSeqBar: () => {},
    ...snap,
  });
  const none = () => {};
  const hooks = {
    paintVBar: () => vbar.paintVBar(),
    vApplySnd: (/** @type {HTMLVideoElement} */ el) => vbar.vApplySnd(el),
    vApplyLoop: (/** @type {HTMLVideoElement} */ el) => vbar.vApplyLoop(el),
    bindVBar: (/** @type {any[]} */ ...a) => /** @type {any} */ (vbar.bindVBar)(...a),
    // Streaming starts here (Sight's video-cache.js sets the source and opens the RAM window): the signed URL.
    startVideoCache: (/** @type {HTMLVideoElement} */ el, /** @type {{ id: string }} */ a, /** @type {boolean} */ keep) => {
      if (!keep) el.src = mediaUrl(a.id);
    },
    pushVideoFocus: none,
    scrubPrepare: none,
    scrubHear: none,
    scrubSilence: none,
    seqOnReady: none,
    seqKeepStill: none,
    seqAdvance: none,
    seqScrubBegin: none,
    convertForPlayback: async () => ({ ok: false }),
    scrubUrl: () => "",
    ...snap,
  };
  return { vbar, hooks };
}

/**
 * The bar's own controls: sound, loop and the position field (video-bar.js), and the play button.
 * @param {ReturnType<typeof createVideoBar>} vbar
 * @param {HTMLElement} bar
 * @param {HTMLVideoElement} video
 * @returns {() => void} closes the bar's menu (call when the frame goes)
 */
export function wireVideoBar(vbar, bar, video) {
  vbar.bindVBarUi(bar);
  const play = /** @type {HTMLButtonElement} */ (bar.querySelector("[data-play]"));
  const paint = () => {
    const label = t(video.paused ? "review.play" : "review.pause");
    play.textContent = video.paused ? "▶" : "❚❚";
    play.title = label;
    play.setAttribute("aria-label", label);
  };
  play.addEventListener("click", () => (video.paused ? void video.play().catch(() => {}) : video.pause()));
  for (const ev of ["play", "pause", "ended"]) video.addEventListener(ev, paint);
  paint();
  return () => vbar.vMenuClose();
}
