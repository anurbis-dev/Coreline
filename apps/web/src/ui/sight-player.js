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
    // The speed button (video-bar.js bindRate since Sight 0.18x): drag up / down, tap snaps to a common rate.
    h("button", { type: "button", class: "tl-fps ct-vbar__rate", "data-rate": "" }),
    h("span", { class: "ct-vbar__time", "data-cur": "", tabindex: "0" }),
    h("div", { class: "vtrack ct-vbar__track" }, h("div", { class: "vcaches" }), h("div", { class: "vplay" })),
    h("span", { class: "ct-vbar__time ct-vbar__dur", "data-dur": "" }),
    h("span", { class: "ct-vbar__snd" }, h("button", { type: "button", class: "ct-vbar__btn", "data-snd": "" }), h("div", { class: "vpop", hidden: true }, h("i"), h("b"))),
    h("button", { type: "button", class: "ct-vbar__btn", "data-loop": "" }),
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
 * The video module's frame hooks (viewers/video.js, video-bar.js). The player streams the signed `web` rendition and,
 * while a timeline or the picture is dragged, seeks the file's scrub copy when it has one (ADR-0107). When the store
 * has `video.scrubAudio` (lib/scrub-audio.js), the drag is heard too: the bar's scrub sound plays slices of the file's
 * PCM rendition (ADR-0116), at the bar's volume, silent when muted, once switched on from the sound button's menu
 * (right-click or long press). Coreline has no server-side RAM window: the browser's own media cache holds the bytes.
 * @param {{
 *   ctl: () => Record<string, any> | null,
 *   annot: any,
 *   store: { fps: (asset: any) => Promise<number> } & Record<string, any>,
 *   asset: { id: string },
 *   mediaUrl: (id: string) => string,
 *   scrubUrl?: (id: string) => string,
 *   t: (key: string, vars?: Record<string, unknown>) => string | undefined,
 * }} frame scrubUrl: the file's scrub copy, "" when it has none
 * @returns {{ vbar: ReturnType<typeof createVideoBar>, hooks: Record<string, any> }}
 */
export function sightVideoHooks({ ctl, annot, store, asset, mediaUrl, scrubUrl, t: sightT }) {
  const snap = {
    scrubSnapped: (/** @type {PointerEvent} */ e) => e.ctrlKey || e.metaKey,
    scrubSnap: (/** @type {number} */ time, /** @type {number} */ tol) => annot.snapTime?.(time, tol) ?? time,
    snapPx: () => 10,
  };
  const vbar = createVideoBar({
    ctl,
    // The bar reads the frame rate from the store, and its scrub sound reads store.video.scrubAudio.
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
  // Without the store's scrub sound the drag stays silent (the bar would otherwise ask a store that has none).
  const sound = !!store.video?.scrubAudio;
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
    scrubPrepare: sound ? vbar.scrubPrepare : none,
    scrubHear: sound ? vbar.scrubHear : none,
    scrubSilence: sound ? vbar.scrubSilence : none,
    seqOnReady: none,
    seqKeepStill: none,
    seqAdvance: none,
    seqScrubBegin: none,
    ...scrubCopyHooks(scrubUrl),
    ...snap,
  };
  return { vbar, hooks };
}

/**
 * The scrub copy hooks of the video module (viewers/video.js): `convertForPlayback(id, onProgress, alive, "scrub")`
 * answers at once, as the media worker made the copy with the upload (ADR-0107), and `scrubUrl(id)` gives its URL.
 * No other copy is offered: the web version is the playback copy.
 * @param {((id: string) => string) | undefined} scrubUrl
 */
export function scrubCopyHooks(scrubUrl) {
  const url = (/** @type {string} */ id) => (scrubUrl ? scrubUrl(id) : "");
  return {
    convertForPlayback: async (/** @type {string} */ id, /** @type {unknown} */ _onProgress, /** @type {unknown} */ _alive, /** @type {string} */ kind) =>
      kind === "scrub" && url(id) ? { ok: true } : { ok: false, error: "" },
    scrubUrl: url,
  };
}

/**
 * The bar's own controls: sound, loop and the position field (video-bar.js), and the play button.
 * @param {ReturnType<typeof createVideoBar>} vbar
 * @param {HTMLElement} bar
 * @param {HTMLVideoElement} video
 * @returns {() => void} closes the bar's menu and silences the scrub sound (call when the frame goes)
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
  return () => {
    vbar.vMenuClose();
    /** @type {() => void} */ (vbar.scrubAudioStop)();
  };
}
