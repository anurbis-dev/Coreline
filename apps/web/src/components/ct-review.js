// The review screen (ADR-0038, R2 of Sight's docs/PLAN-coreline.md): Sight's annotator and viewer, vendored
// unchanged, over a review of one file field. The player is on the left and the notes panel on the right; below
// the annotator's breakpoint (Sight R0d, `narrowAt`) the panel goes under the player.
// /review/:type/:id/:field
// Screening (ADR-0043): /screen/:type/:id/:list plays an ordered list of records (a playlist's versions) on the same
// screen, one item at a time: the item's first file field, its review and notes, with previous / next, a strip of the
// items, keys and "play through". The list is watched live (rule 5).

import { t, tOptional } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { readPersonal, writePersonal } from "../lib/personal-storage.js";
import { NOTE, noteAnchor, notesOf, noteParam, timeParam } from "../lib/notes.js";
import { frameOfTime, loadFrameRoles, startFrameOf, timeOfFrame } from "../lib/note-frames.js";
import { NoteMarks } from "./note-marks.js";
import { CompareNoteMarks } from "../lib/compare-note-marks.js";
import { viewParam } from "../lib/model-view.js";
import { realtime, SCHEMA_EVENT } from "../lib/realtime.js";
import { newerRecord, statusFieldOf } from "../lib/review-status.js";
import { sessionDate } from "../lib/dailies.js";
import { DailiesNote } from "./dailies-note.js";
import { showError, showMessage } from "../ui/toast.js";
import { saveField } from "../lib/save.js";
import { fieldView } from "../ui/fields.js";
import { compareAnnotatorHooks, compareAnnotating, compareAsset, nearby, noteCompare, olderQuery, partnerCandidates, sessionOf, siblingsQuery } from "../lib/review-compare.js";
import { itemsOf, mediaFieldOf, parseRef, sameRef, screenHref, stepFrom } from "../lib/playlists.js";
import { frameAt, parentsOf, takeCountQuery } from "../lib/screen-context.js";
import { recordHref } from "../lib/record-paths.js";
import { createReview3d, pickMainModel } from "../lib/review-3d.js";
import { createCorelineStore, extOf, isReviewFile, mediaKind, parseAssetId, reviewAssetId } from "../lib/review-store.js";
import { entityType, forgetSchema, loadSchema } from "../lib/schema.js";
import { currentUser, onSessionChange } from "../lib/session.js";
import { uploadFile } from "../lib/thumbnails.js";
import { goBack, navigate, replaceAddress } from "../lib/router.js";
import { THUMBNAIL_COLUMN, THUMBNAIL_KEY } from "../lib/thumbnails.js";
import { links, NAMES_EVENT } from "../lib/links.js";
import { icon } from "../ui/icons.js";
import { scrubAttrs } from "../ui/scrub.js";
import { sightVideoHooks, videoBarElement, wireVideoBar } from "../ui/sight-player.js";
import { createAnnotator } from "../vendor/sight/annotate.js";
import { createCompare } from "../vendor/sight/compare.js";
import { hotkey } from "../vendor/sight/keys.js";
import { mountImage } from "../vendor/sight/viewers/image.js";
import { mountVideo } from "../vendor/sight/viewers/video.js";
import { viewerFor } from "../vendor/sight/viewers/viewer.js";

/** Below this width of the screen's own frame the notes panel goes under the player. */
export const NARROW_AT = 720;
/**
 * Sight's strings through Coreline's i18n (rule 7, ADR-0038): `sight.<key>` in a catalog, else Sight's own English
 * (labels.js). Undefined tells Sight to use its default.
 * @param {string} key
 * @param {Record<string, unknown>} [vars]
 */
export const sightT = (key, vars) => tOptional(`sight.${key}`, /** @type {any} */ (vars)) ?? undefined;

/** Whether screening plays through, one personal value (ADR-0043). */
const PLAY_THROUGH_KEY = "coreline-screen-play-through";
/** A screening item read ahead this recently opens from that copy (its signed URLs last hours). */
const READ_AHEAD_MS = 10 * 60_000;
/** Whether screening shows the dailies note box, one personal value (ADR-0066). */
const DAILIES_KEY = "coreline-screen-dailies";

/**
 * @typedef {{ list: { type: string, id: number }, field: string, media: string, name: string, items: { type: string, id: number }[],
 *   at: { type: string, id: number } | null, lastIndex: number, backHref: string, targetType: string, nav: HTMLElement, strip: HTMLElement,
 *   prev: HTMLButtonElement, next: HTMLButtonElement, position: HTMLElement, stripBtn: HTMLButtonElement, thru: HTMLButtonElement,
 *   playThrough: boolean, autoplay: boolean, thumbs: Map<number, { url: string, scrub?: unknown, at: number }>, projectId: number | null, session: string,
 *   dailiesBtn: HTMLButtonElement, dailies: DailiesNote | null, info: ItemInfo | null,
 *   frame: import("./dailies-note.js").ScreenFrame | null, seek: ((item: { type: string, id: number }, frame: number) => void) | null }} Screen
 * @typedef {{ ref: { type: string, id: number }, typeLabel: string, name: string, href: string,
 *   parents: { field: string, ref: { type: string, id: number }, href: string }[], take: number | null }} ItemInfo
 *   what the dailies box says about the item on screen, read with its record (ADR-0113)
 */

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
 * `aid` is the review open on screen (for `host.can`).
 * `r3d` is the 3D frame (lib/review-3d.js), made the first time a model opens: Sight's 3D viewer keeps its model
 * cache in it, and three.js loads only then.
 * `cmpAnnot` is Sight's second annotator, for the version compare (ADR-0111): mounted on the compare's overlay while
 * one is open, on its selected layer. `cmp` is that compare (its overlay, the layer's viewer and file), null when none
 * is open. `openSession` opens a comparison stored with a note (the notes panel's "Compare" button), set per screen.
 * @type {{ userId: number, store: ReturnType<typeof createCorelineStore>, annot: any, cmpAnnot: any, light: HTMLElement, aid: string | null,
 *   cmp: CompareContext | null, openSession: ((session: unknown, note: any) => void) | null, r3d?: ReturnType<typeof createReview3d> } | null}
 */
let shared = null;

/** @typedef {import("../lib/review-compare.js").CompareContext} CompareContext */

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
    // The review capabilities of the open review (ADR-0039; Sight R0f): the annotator hides what is not allowed.
    can: (/** @type {string} */ cap) => (shared?.aid ? store.can(shared.aid, cap) : true),
    narrowAt: NARROW_AT,
    t: sightT,
    // A note written in compare stores the comparison (FORMAT.md `compare`): its "Compare" button opens it again.
    openCompareSession: (/** @type {unknown} */ session, /** @type {any} */ note) => shared?.openSession?.(session, note),
  });
  shared = { userId: user.id, store, annot, cmpAnnot: createCompareAnnotator(store), light: h("div", { class: "light ct-review__light" }), aid: null, cmp: null, openSession: null };
  return shared;
}

/**
 * Sight's second annotator, for the version compare (ADR-0111; Sight's index.html `cmpAnnot`): one per page like the
 * first (it adds page listeners of its own), mounted on each compare's overlay. It draws on the compare's selected layer
 * and writes that file's notes; a note stores the comparison on screen. The compare runs every clip on one clock, so
 * the annotator stops and moves that clock, not a video element.
 * @param {ReturnType<typeof createCorelineStore>} store
 */
function createCompareAnnotator(store) {
  /** @type {any} */
  const cmpAnnot = createAnnotator({
    store,
    getSetting: (/** @type {string} */ key) => readPersonal(SETTING_PREFIX + key),
    putSetting: (/** @type {string} */ key, /** @type {string} */ value) => writePersonal(SETTING_PREFIX + key, value),
    author: () => currentUser()?.name || currentUser()?.login || "",
    narrowAt: NARROW_AT,
    t: sightT,
    ...compareAnnotatorHooks(() => shared?.cmp ?? null, store, () => cmpAnnot),
  });
  return cmpAnnot;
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
  /** @type {{ type?: string, id?: string, field?: string, list?: string }} */
  params = {};
  /** @type {(() => void)[]} */
  cleanups = [];
  /** @type {any} */
  viewer = null;
  /** @type {any} The video bar's functions (video-bar.js), for a video. */
  vbar = null;
  /** The frame's state object the viewer writes its controls into (view2d.js `host.ctl()`). */
  ctl = /** @type {Record<string, any>} */ ({});
  mounted = false;
  token = 0;
  /** @type {import("../lib/note-frames.js").Clock | null} how the video on screen turns times into source frames (ADR-0123) */
  frameClock = null;

  /**
   * Screening state (ADR-0043), null on the one-file review: the list record, its items in order, the item on screen
   * and where it was in the list (to step on when it is removed meanwhile).
   * @type {Screen | null}
   */
  screen = null;
  /** @type {(() => void)[]} the screening's own cleanups (the list's live view, keys), kept across items */
  screenCleanups = [];
  /** @type {import("../vendor/sight/compare.js").SightCompare | null} the version compare while it is open */
  compare = null;
  /** Whether a compare is being read (a second click waits for it). */
  compareOpening = false;

  connectedCallback() {
    void (this.params.list ? this.openScreen() : this.open());
  }

  disconnectedCallback() {
    this.close();
    for (const fn of this.screenCleanups.splice(0)) fn();
    this.screen = null;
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

  /**
   * Opens the review of one file field: the route's, or the screening's item on screen.
   * @param {{ type: string, id: number, field: string } | null} [item] the screening's item (null: the route's)
   */
  async open(item = null) {
    const token = ++this.token;
    const user = currentUser();
    const type = String(item?.type ?? this.params.type ?? "");
    const id = Number(item?.id ?? this.params.id);
    const field = String(item?.field ?? this.params.field ?? "");
    const sc = item ? this.screen : null;
    // On a screening, a message keeps the bar with previous / next, so one unreadable item does not stop the session.
    const fail = (/** @type {string} */ text) => (sc ? this.showScreenMessage(text) : this.showMessage(text));
    if (!user || !type || !Number.isSafeInteger(id) || id < 1 || !field) return fail(t("review.notFound"));
    const target = { type, id, field };
    const aid = reviewAssetId(target);
    const { store, annot, light } = sharedFor(user);
    // Screening keeps the previous item on screen until the next one is read.
    if (!sc) render(this, h("p", { class: "ct-muted ct-review__message" }, t("app.loading")));

    /** @type {any} */
    let schema = null;
    /** @type {any} */
    let record = null;
    try {
      [schema, record] = await Promise.all([loadSchema().catch(() => null), api("GET", `/records/${type}/${id}`).catch(() => null), store.refresh(aid, sc ? { recent: READ_AHEAD_MS } : {})]);
    } catch (e) {
      if (token !== this.token) return;
      const status = Number(/** @type {any} */ (e)?.status);
      return fail(status === 404 || status === 403 ? t("review.notFound") : t("review.loadFailed"));
    }
    if (token !== this.token) return;

    const entity = schema ? entityType(schema, type) : null;
    const fieldDef = entity?.fields.find((/** @type {any} */ f) => f.key === field);
    const recordName = record && entity ? String((entity.displayField ? record.fields?.[entity.displayField] : "") ?? "") : "";
    const backHref = schema ? recordHref(schema, { type, id }, record?.projectId ?? null) : `/data/${type}/${id}`;
    const file = store.file(aid);
    const title = [recordName || `${entity?.label ?? type} ${id}`, fieldDef?.label ?? field].join(" · ");
    // The dailies box names the item once its record is read (its name may not be among the loaded links yet).
    if (sc && recordName) sc.dailies?.rename({ type, id }, recordName);
    if (sc && record && schema && entity && sameRef(sc.at, { type, id })) this.readItemInfo(sc, schema, entity, record, backHref, token);

    const back = h("button", { type: "button", class: "ct-review__tool", title: t("review.back"), "aria-label": t("review.back"), onclick: () => goBack(sc?.backHref ?? backHref) }, "←");
    const badge = () => h("span", { class: "an-badge", hidden: true });
    const drawBtn = h("button", { type: "button", id: "annoBtn", class: "ct-review__tool an-btn", title: t("review.draw"), "aria-label": t("review.draw"), onclick: () => annot.toggle() }, t("review.drawShort"), badge());
    const notesBtn = h("button", { type: "button", id: "notesBtn", class: "ct-review__tool an-btn", title: t("review.notes"), "aria-label": t("review.notes") }, t("review.notesShort"), badge());
    const eyeBtn = h("button", { type: "button", id: "drawEyeBtn", class: "ct-review__tool an-btn", hidden: true, "aria-label": t("review.hideDrawings") });
    // Version compare (ADR-0043): shown once the file is a picture or a video.
    const compareBtn = h("button", { type: "button", class: "ct-review__tool ct-review__compare", hidden: true, title: t("compare.openTitle"), "aria-label": t("compare.open") }, icon("columns"), h("span", { class: "ct-review__tool-text" }, t("compare.open")));
    // The record's status, changed from here (ADR-0066): saved with its version, journaled, and live.
    const statusSlot = h("span", { class: "ct-review__status" });
    const bar = h("div", { class: "light-bar ct-review__bar" }, back, sc ? sc.nav : null, h("h1", { class: "ct-review__title", title }, title), statusSlot, h("span", { class: "ct-review__spacer" }), compareBtn, eyeBtn, drawBtn, notesBtn);
    const stage = h("div", { class: "ct-review__stage" });
    // The frame's old content (a previous screen's bar, stage, and the annotator's panel) goes with it.
    render(light, bar, stage);
    if (sc) light.append(sc.strip);
    render(this, light, sc?.dailies?.element ?? null);
    if (record) void this.showStatus(statusSlot, type, id, record, token);

    const kind = file ? viewerFor({ kind: mediaKind(file) }) : null;
    if (!file || !kind) {
      for (const b of [drawBtn, notesBtn]) b.hidden = true;
      return this.showInStage(stage, !file ? t("review.noFile") : t("review.unsupported"));
    }
    const isVideo = kind === "video";
    const is3d = kind === "model3d";

    const asset = {
      id: aid,
      kind,
      name: String(file.name ?? ""),
      ext: extOf(file.name),
      width: Number(file.width) || 0,
      height: Number(file.height) || 0,
      duration: Number(file.duration) || 0,
    };
    // The 3D viewer's modules load with the first model (three.js itself when the model loads).
    /** @type {ReturnType<typeof createReview3d> | null} */
    let r3d = null;
    if (is3d) {
      try {
        r3d = await this.review3d(annot, store);
        // A model archive (ADR-0040): its member list picks the model it opens with.
        const zip = String(file.urls?.zip ?? "");
        if (asset.ext === ".zip" && zip) {
          const res = await fetch(zip, { credentials: "same-origin" });
          if (!res.ok) throw new Error(`archive ${res.status}`);
          const members = /** @type {{ path: string, size: number }[]} */ ((await res.json()).members ?? []);
          const main = pickMainModel(members, asset.name);
          if (token !== this.token) return;
          if (!main) {
            for (const b of [drawBtn, notesBtn]) b.hidden = true;
            return this.showInStage(stage, t("review.noModelInArchive"));
          }
          r3d.setArchive(aid, { main, members });
          asset.ext = extOf(main);
        } else r3d.setArchive(aid, null);
      } catch (e) {
        console.warn(e);
        if (token === this.token) this.showInStage(stage, t("review.loadFailed"));
        return;
      }
      if (token !== this.token) return;
    }
    // A video's bar under the player: the frame's DOM that Sight's video bar paints and wires (video-bar.js).
    const vbarEl = isVideo ? videoBarElement() : null;
    if (vbarEl) light.append(vbarEl);
    // The frame's state: the viewer finds the frame's buttons under `el` and writes its controls here.
    this.ctl = { el: light, bar: vbarEl, asset };
    annot.mount(light);
    this.mounted = true;
    this.cleanups.push(() => {
      annot.unmount();
      this.mounted = false;
    });
    // The review's capabilities (read with it above) before the annotator builds its controls for this file.
    const sh = /** @type {NonNullable<typeof shared>} */ (shared);
    sh.aid = aid;
    this.cleanups.push(() => {
      if (sh.aid === aid) sh.aid = null;
    });
    annot.setAsset(asset);
    annot.refreshCaps?.();
    // "Open in review" on a mirrored note (ADR-0042): the annotator waits for this file's rows, then picks the note.
    // Once: the address loses `note`, so a later reload of the file does not pull the panel back to it.
    const focus = noteParam(location.search);
    if (focus) {
      void annot.focusNote?.(focus, aid);
      const url = new URL(location.href);
      url.searchParams.delete("note");
      history.replaceState(history.state, "", url.pathname + url.search + url.hash);
    }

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
      t: sightT,
      ...(isVideo ? this.videoHooks(annot, store, asset) : {}),
    };
    if (r3d) {
      this.mount3d(r3d, stage, light, asset, token);
      // "Open at this view" on a client's 3D note (ADR-0102): once the model is up, the camera, hidden meshes, explode
      // and pose go to that view. Once: the address loses `view`, so a later reload of the file opens as usual.
      const view = viewParam(location.search);
      if (view) {
        const url = new URL(location.href);
        url.searchParams.delete("view");
        history.replaceState(history.state, "", url.pathname + url.search + url.hash);
        void r3d.whenReady(aid).then(() => {
          if (token === this.token) r3d.goToView(view);
        });
      }
    }
    else {
      const docSize = asset.width > 0 && asset.height > 0 ? { w: asset.width, h: asset.height } : undefined;
      this.viewer = (isVideo ? mountVideo : mountImage)(stage, asset, store.mediaUrl(aid), docSize ? { docSize } : {}, vhost);
      this.cleanups.push(() => this.viewer?.destroy?.());
      const media = /** @type {HTMLImageElement | HTMLVideoElement} */ (this.viewer.media);
      if (isVideo && vbarEl) this.wireVideoBar(vbarEl, /** @type {HTMLVideoElement} */ (media));
      // Notes on frames (ADR-0123): their marks on the bar, and the source frame the dailies box saves and seeks.
      if (isVideo && vbarEl && media instanceof HTMLVideoElement) void this.mountNoteMarks({ type, id }, record, schema, vbarEl, media, Number(file.fps) || 0, token, sc);
      // "Open at f…" on a client's drawing (ADR-0099 amendment): the video stops on that frame. Once: the address
      // loses `t`, so a later reload of the file starts where the viewer would.
      const at = timeParam(location.search);
      if (at !== null && media instanceof HTMLVideoElement) {
        const go = () => {
          media.pause();
          media.currentTime = Math.min(at, Number.isFinite(media.duration) ? media.duration : at);
        };
        if (media.readyState >= 1) go();
        else media.addEventListener("loadedmetadata", go, { once: true });
        // A video that starts playing by itself is stopped on the frame again once it has data.
        media.addEventListener("loadeddata", go, { once: true });
        const url = new URL(location.href);
        url.searchParams.delete("t");
        history.replaceState(history.state, "", url.pathname + url.search + url.hash);
      }

      // An expired signed URL: new URLs, then the picture again (once per load error), a video where it was.
      let retried = false;
      const onError = () => {
        if (retried) return;
        retried = true;
        const at = media instanceof HTMLVideoElement ? media.currentTime : 0;
        void store.refresh(aid).then(() => {
          if (token !== this.token) return;
          media.src = store.mediaUrl(aid);
          if (media instanceof HTMLVideoElement && at) media.currentTime = at;
        }, () => {});
      };
      media.addEventListener("error", onError);
      media.addEventListener(isVideo ? "loadeddata" : "load", () => (retried = false));
      // Screening: "play through" starts the next item's video, and its end moves on (ADR-0043).
      if (sc && media instanceof HTMLVideoElement) {
        if (sc.autoplay) media.addEventListener("loadeddata", () => void media.play().catch(() => {}), { once: true });
        sc.autoplay = false;
        media.addEventListener("ended", () => {
          if (token === this.token && sc.playThrough && !media.loop) this.step(1, true);
        });
        // The frame on screen, for the dailies box's head and "Insert frame" (ADR-0113), and the source frame a note
        // is put on (ADR-0123): read with the item's start frame once the roles are known.
        const fps = Number(file.fps) || 0;
        const onTime = () => {
          if (token !== this.token || !sameRef(sc.at, { type, id }) || media.readyState < 1) return;
          const at = frameAt(media.currentTime, fps);
          const clock = this.frameClock;
          const source = clock && fps > 0 ? frameOfTime(media.currentTime, clock) : null;
          sc.frame = at ? { tag: at.tag, source, paused: media.paused, fps } : null;
          sc.dailies?.setFrame({ type, id }, sc.frame);
        };
        media.addEventListener("play", onTime);
        for (const ev of ["loadeddata", "timeupdate", "seeked", "pause"]) media.addEventListener(ev, onTime);
      }
    }
    // Read the next item ahead, so stepping on does not wait for its review and links.
    if (sc) this.readAhead();
    if (asset.kind === "image" || asset.kind === "video") {
      compareBtn.hidden = false;
      compareBtn.onclick = () => void this.openCompare(target, record, light, token);
      // A note written in compare (ADR-0111): the notes panel's "Compare" button opens that comparison again.
      const openSession = (/** @type {unknown} */ session, /** @type {any} */ note) => {
        if (token !== this.token) return;
        const id = String(note?.id ?? "");
        const found = id ? noteCompare([note], id) : null;
        const s = found?.session ?? sessionOf(session);
        if (s) void this.openCompare(target, record, light, token, { session: s, note: id || null, at: found?.at ?? null });
      };
      sh.openSession = openSession;
      this.cleanups.push(() => {
        if (sh.openSession === openSession) sh.openSession = null;
      });
      // "Open in review" on a note written in compare opens that comparison on the note's frame, the notes panel on it.
      if (focus) {
        void store.peekRows("asset", aid).then((rows) => {
          const found = token === this.token ? noteCompare(rows, focus) : null;
          if (found) void this.openCompare(target, record, light, token, { session: found.session, note: focus, at: found.at });
        }, () => {});
      }
    }

    // Live: rows changed elsewhere go to the annotator by id (rule 5).
    const unwatch = store.watch(aid, (rows) => annot.applyRows(rows), (msg) => {
      if (token !== this.token) return;
      // Permissions or the schema changed: read the review's capabilities again.
      if (msg.t === "reload") {
        const reread = (/** @type {number} */ tries) =>
          store.refresh(aid, { fresh: true }).then(
            () => token === this.token && annot.refreshCaps?.(),
            // A failed read (network, 5xx) is tried again, so the capabilities do not stay as they were.
            () => tries > 0 && token === this.token && setTimeout(() => void reread(tries - 1), 2000),
          );
        void reread(3);
        return;
      }
      if (msg.t !== "error") return;
      // No longer visible: nothing on screen may still write to it. A screening keeps its bar.
      this.close();
      fail(t("review.lost"));
    });
    this.cleanups.push(unwatch);
    // The store stops re-reading this review's signed URLs once the screen is gone.
    this.cleanups.push(() => store.release(aid));

    // A .srev dropped anywhere on the screen is imported through the annotator (ADR-0041): its queue is flushed
    // first and the file reloads after. Pictures dropped while drawing are the annotator's (reference images).
    const onDragOver = (/** @type {DragEvent} */ e) => {
      if (!e.defaultPrevented && [...(e.dataTransfer?.types ?? [])].includes("Files")) e.preventDefault();
    };
    const onDrop = (/** @type {DragEvent} */ e) => {
      if (e.defaultPrevented) return;
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      // Never let the browser open a dropped file in place of the screen.
      e.preventDefault();
      const srev = files.find((f) => isReviewFile(f.name));
      if (srev) void annot.importFile(srev);
    };
    this.addEventListener("dragover", onDragOver);
    this.addEventListener("drop", onDrop);
    this.cleanups.push(() => {
      this.removeEventListener("dragover", onDragOver);
      this.removeEventListener("drop", onDrop);
    });

    // Keys: the annotator's (draw, tools, undo, the notes panel), while this screen is open.
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.defaultPrevented) return;
      if (annot.onKey(e)) return;
      if (r3d && !isTextEntry(e.target) && r3d.onKey(e)) return;
      // Space plays / pauses a video (outside a text field).
      if (isVideo && e.code === "Space" && !isTyping(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (e.repeat) return;
        const v = /** @type {HTMLVideoElement} */ (this.viewer?.media);
        if (v.paused) void v.play().catch(() => {});
        else v.pause();
      }
    };
    document.addEventListener("keydown", onKey);
    this.cleanups.push(() => document.removeEventListener("keydown", onKey));
    if (r3d) {
      // The fly keys are held while down; losing the window loses their keyups.
      const onKeyUp = (/** @type {KeyboardEvent} */ e) => r3d.onKeyUp(e);
      const onBlur = () => r3d.releaseKeys();
      document.addEventListener("keyup", onKeyUp);
      window.addEventListener("blur", onBlur);
      this.cleanups.push(() => {
        document.removeEventListener("keyup", onKeyUp);
        window.removeEventListener("blur", onBlur);
        r3d.releaseKeys();
      });
    }
  }

  /**
   * The reviewed record's status as a chip that opens its choices (the field registry's, ui/fields.js), when the type
   * has a status and the reader may see it; read-only when they may not change it. The server checks the write and
   * journals it; a change made elsewhere shows at once (rule 5).
   * @param {HTMLElement} slot
   * @param {string} type
   * @param {number} id
   * @param {any} record
   * @param {number} token
   */
  async showStatus(slot, type, id, record, token) {
    let current = record;
    /** @type {import("../lib/schema.js").Schema | null} */
    let schema = null;
    /** @type {import("../lib/schema.js").Field | null} */
    let field = null;
    let gone = false;
    const draw = () => {
      if (token !== this.token) return;
      if (gone || !schema || !field) return render(slot);
      const ctx = { schema, projectId: current.projectId ?? null, save: (/** @type {any} */ r, /** @type {any} */ f, /** @type {unknown} */ v) => (token === this.token && !gone ? saveField(r, f, v, onSaved) : Promise.resolve(false)) };
      render(slot, fieldView(field, current, ctx));
    };
    const onSaved = (/** @type {any} */ saved) => {
      if (saved?.deleted) gone = true;
      else {
        gone = false;
        current = newerRecord(current, saved);
      }
      draw();
    };
    // The project's schema: whether the field is in use there, and whether the reader's project roles may edit it.
    // Read again after a schema or permission change, so the chip follows what the reader may do now.
    const readSchema = async () => {
      const next = await loadSchema(current.projectId ?? undefined).catch(() => null);
      if (token !== this.token) return;
      schema = next;
      field = next ? /** @type {import("../lib/schema.js").Field | null} */ (statusFieldOf(entityType(next, type))) : null;
      draw();
    };
    const refetch = () =>
      api("GET", `/records/${type}/${id}`).then(onSaved, () => {
        gone = true;
        draw();
      });
    await readSchema();
    if (token !== this.token) return;
    const onSchema = () => void readSchema();
    realtime.addEventListener(SCHEMA_EVENT, onSchema);
    this.cleanups.push(() => realtime.removeEventListener(SCHEMA_EVENT, onSchema));
    const stop = realtime.subscribe({ type, filter: { field: "id", op: "is", value: id } }, (msg) => {
      if (token !== this.token) return;
      if (msg.t === "delta") {
        for (const c of msg.changes) {
          if (c.op === "remove") {
            gone = true;
            draw();
          } else onSaved(c.record);
        }
      } else if (msg.t === "view") {
        // Every view, the first included: a change between the record's read and the subscription is not missed.
        if (!msg.ids.includes(id)) {
          gone = true;
          draw();
        } else {
          gone = false;
          void refetch();
        }
      } else if (msg.t === "reload") {
        forgetSchema();
        void readSchema();
      }
    });
    this.cleanups.push(stop);
  }

  /**
   * The page's 3D frame, made with the first model (ADR-0040).
   * @param {any} annot
   * @param {ReturnType<typeof createCorelineStore>} store
   */
  async review3d(annot, store) {
    const sh = /** @type {NonNullable<typeof shared>} */ (shared);
    if (sh.r3d) return sh.r3d;
    const [{ createModel3d }, { meshOrder }] = await Promise.all([import("../vendor/sight/viewers/model3d.js"), import("../vendor/sight/model3d-core.js")]);
    sh.r3d ??= createReview3d({ store, annot, t: sightT, createModel3d, meshOrder });
    return sh.r3d;
  }

  /**
   * Mounts Sight's 3D viewer. It loads the model from the signed URL and binds the annotator once the model is up.
   * A failed load whose URL the server now refuses (403: expired) reads the review's URLs again and loads once more;
   * any other failure (a broken or unsupported file) stays as the viewer says it.
   * @param {ReturnType<typeof createReview3d>} r3d
   * @param {HTMLElement} stage
   * @param {HTMLElement} frame
   * @param {{ id: string, kind: string, name: string, ext: string }} asset
   * @param {number} token
   */
  mount3d(r3d, stage, frame, asset, token) {
    const sh = /** @type {NonNullable<typeof shared>} */ (shared);
    let m = r3d.mount(stage, frame, asset);
    this.viewer = m.viewer;
    let retried = false;
    // model3d.js shows a failure as `.ph` in its element (boot3d's catch); nothing else tells the frame.
    const watch = () => {
      const obs = new MutationObserver(() => {
        if (retried || !m.viewer.surface.querySelector(":scope > .ph")) return;
        retried = true;
        obs.disconnect();
        void fetch(sh.store.mediaUrl(asset.id), { headers: { Range: "bytes=0-0" } })
          .then((res) => {
            void res.body?.cancel().catch(() => {});
            if (res.status !== 403) throw new Error("not an expired link");
            return sh.store.refresh(asset.id, { fresh: true });
          })
          .then(() => {
            if (token !== this.token) return;
            m.unmount();
            r3d.renew();
            m = r3d.mount(stage, frame, asset);
            this.viewer = m.viewer;
          })
          .catch(() => {});
      });
      obs.observe(m.viewer.surface, { childList: true });
      return obs;
    };
    const obs = watch();
    this.cleanups.push(() => {
      obs.disconnect();
      m.unmount();
    });
  }

  /**
   * Sight's version compare over the review frame (ADR-0043): this file beside another take of the same thing (the
   * newest take made before it that has a picture or a video, else the newest other take, else a neighbour in the
   * screening), with up to 12 other takes and 12 screening items around it in "+ Add". Notes and drawings are made on
   * the selected layer with Sight's second annotator and store the comparison (ADR-0111). With `stored`, the comparison
   * a note was written in opens instead, on the note's frame, with the notes panel on that note.
   * @param {{ type: string, id: number, field: string }} target
   * @param {any} record the reviewed record (null when it could not be read)
   * @param {HTMLElement} frame the review frame the compare covers
   * @param {number} token
   * @param {{ session: NonNullable<ReturnType<typeof sessionOf>>, note: string | null, at: number | null }} [stored]
   */
  async openCompare(target, record, frame, token, stored) {
    const user = currentUser();
    // One compare at a time: a second click while the first is being read does nothing.
    if (!user || this.compare || this.compareOpening) return;
    this.compareOpening = true;
    try {
      await this.openCompareNow(user, target, record, frame, token, stored);
    } finally {
      this.compareOpening = false;
    }
  }

  /**
   * @param {{ id: number }} user
   * @param {{ type: string, id: number, field: string }} target
   * @param {any} record
   * @param {HTMLElement} frame
   * @param {number} token
   * @param {{ session: NonNullable<ReturnType<typeof sessionOf>>, note: string | null, at: number | null }} [stored]
   */
  async openCompareNow(user, target, record, frame, token, stored) {
    const sh = sharedFor(/** @type {any} */ (user));
    const { store, annot, cmpAnnot } = sh;
    const sc = this.screen;
    const media = this.viewer?.media;
    if (media instanceof HTMLMediaElement) media.pause();
    const aid = reviewAssetId(target);
    const schema = await loadSchema().catch(() => null);
    if (schema) links.setTypes(schema.entityTypes);
    const display = schema ? entityType(schema, target.type)?.displayField ?? null : null;
    // Layers are named by their records (a version's code), as the strip and the grid name them.
    const nameOf = (/** @type {{ type: string, id: number }} */ ref) => links.name(ref) ?? null;
    if (display && record?.fields?.[display]) links.remember(target.type, target.id, String(record.fields[display]));
    /** @type {Map<string, ReturnType<typeof compareAsset>>} */
    const assets = new Map([[aid, compareAsset(aid, store.file(aid), nameOf(target))]]);
    const extra = new Set();
    /** Reads these reviews and keeps the ones compare can show. @param {string[]} aids */
    const readAids = async (aids) => {
      const ids = aids.filter((x) => !assets.has(x));
      const refs = ids.map(parseAssetId).filter((r) => r !== null);
      // Names first (one query), so the layers and "+ Add" show records, not file names.
      const unnamed = [...new Set(refs.filter((r) => r.type === target.type && !nameOf(r)).map((r) => r.id))];
      if (display && unnamed.length) {
        const res = await api("POST", "/query", { type: target.type, filter: { field: "id", op: "in", value: unnamed }, limit: unnamed.length }).catch(() => ({ records: [] }));
        for (const r of res.records ?? []) if (r.fields?.[display]) links.remember(target.type, r.id, String(r.fields[display]));
      }
      await Promise.all(
        ids.map(async (x) => {
          try {
            await store.refresh(x, { recent: READ_AHEAD_MS });
            const ref = parseAssetId(x);
            assets.set(x, compareAsset(x, store.file(x), ref ? nameOf(ref) : null));
            extra.add(x);
          } catch {
            assets.set(x, null);
          }
        }),
      );
    };
    /** The reviews of these records' file field under review. @param {{ type: string, id: number }[]} refs */
    const read = (refs) => readAids(refs.map((r) => reviewAssetId({ type: r.type, id: r.id, field: target.field })));
    const remember = (/** @type {any[]} */ rows) => {
      if (display) for (const r of rows) if (r.fields?.[display]) links.remember(target.type, r.id, String(r.fields[display]));
      return rows;
    };
    const subject = { type: target.type, id: target.id, fields: record?.fields ?? {}, createdAt: record?.createdAt };
    const sq = schema && record ? siblingsQuery(schema, subject) : null;
    const oq = !stored && schema && record ? olderQuery(schema, subject, target.field) : null;
    const [siblings = [], older = []] = await Promise.all(
      [sq, oq].map(async (q) => (q ? remember((await api("POST", "/query", q).catch(() => ({ records: [] }))).records ?? []) : [])),
    );
    const list = sc ? nearby(target, sc.items.filter((x) => x.type === target.type)) : [];
    /** @type {string[]} */
    let ids = [aid];
    let focusAid = aid;
    if (stored) {
      // A stored comparison: its files as they were, the ones this reader can no longer see left out (compare skips
      // an asset it is not given). Opened on its selected layer, the note's file.
      await readAids(stored.session.ids);
      ids = stored.session.ids.filter((x) => assets.get(x));
      focusAid = ids.includes(stored.session.sel) ? stored.session.sel : aid;
    } else {
      // The first candidate with a picture or a video, read one by one (most often the first one is).
      for (const ref of partnerCandidates(target, older, siblings, list)) {
        await read([ref]);
        const x = reviewAssetId({ ...ref, field: target.field });
        if (assets.get(x)) {
          ids.push(x);
          break;
        }
        if (token !== this.token) break;
      }
    }
    if (token !== this.token) return;
    if (stored && ids.length < 2) {
      showMessage(t("compare.sessionGone"));
      return;
    }

    const container = h("div", { class: "ct-compare" });
    frame.append(container);
    /** @type {() => void} */
    let stop = () => {};
    // compare.js reads every layer's rows for its timeline marks; through peekRows that read does not move the review
    // shots are stored with (the annotator's own file sets it).
    const cmpStore = { ...store, loadRows: store.peekRows };
    const noteMarks = await this.compareNoteMarks(schema, target, record, store, (m) => cmp.setHostMarks(m));
    if (token !== this.token) {
      noteMarks?.destroy();
      container.remove();
      return;
    }
    const followLayers = () => noteMarks?.sync(cmp.session()?.ids ?? []);
    const an = compareAnnotating({
      annot: cmpAnnot,
      watch: (x, apply) => store.watch(x, apply),
      onShared: (c) => {
        if (c) sh.cmp = c;
        else if (sh.cmp === an.ctx) sh.cmp = null;
      },
      onNoLayer: () => showMessage(t("compare.showLayer")),
      hotkey,
    });
    const cmp = createCompare({
      store: cmpStore,
      t: sightT,
      container,
      guides: false,
      mediaSrc: (/** @type {{ id: string }} */ a) => store.mediaUrl(a.id),
      assetById: (/** @type {string} */ x) => assets.get(x) ?? null,
      // "+ Add" (compare reads it when it opens): the other takes and the screening's items around this one.
      versionsOf: async () => {
        await read([...siblings.map((s) => ({ type: target.type, id: s.id })), ...list]);
        return [...assets.values()].filter((a) => a && a.id !== aid);
      },
      // ⤢ on a layer: that take on the review screen (the screening's own item when it is one).
      openInLight: (/** @type {{ id: string }} */ a) => {
        const ref = parseAssetId(a.id);
        if (!ref) return;
        if (this.screen && this.screen.items.some((x) => x.type === ref.type && x.id === ref.id)) this.go({ type: ref.type, id: ref.id });
        else navigate(`/review/${encodeURIComponent(ref.type)}/${ref.id}/${encodeURIComponent(ref.field)}`);
      },
      getSetting: (/** @type {string} */ key) => readPersonal(SETTING_PREFIX + key),
      putSetting: (/** @type {string} */ key, /** @type {string} */ value) => writePersonal(SETTING_PREFIX + key, value),
      loadTurn: (/** @type {string} */ key) => readTurns()[key] ?? { rot: 0, mir: false, mirV: false },
      saveTurn: (/** @type {string} */ key, /** @type {any} */ turn) => {
        const all = readTurns();
        if (!turn.rot && !turn.mir && !turn.mirV) delete all[key];
        else all[key] = turn;
        writePersonal(TURNS_KEY, JSON.stringify(all));
      },
      // Annotating (ADR-0111), as Sight's own page wires it. No `showHelp`: Coreline has no "?" sheet for the
      // compare, so compare.js shows neither the "?" button nor its "Hit ? for detailed controls" hint (Sight 0.160.1).
      ...an.hooks,
      // The layers' notes on frames (ADR-0123) follow the layers: compare.js has no "layer added" hook, so
      // the set is checked when the selected layer or the layout changes (adding one re-lays the compare out).
      onView: (/** @type {any} */ view) => {
        an.hooks.onView(view);
        followLayers();
      },
      onPlaced: () => {
        an.hooks.onPlaced();
        followLayers();
      },
      onRemove: () => queueMicrotask(followLayers),
      onHostMark: (/** @type {import("../lib/compare-note-marks.js").HostMark[]} */ marks) => void this.pickCompareNote(marks, cmp, cmpAnnot),
      onClose: () => {
        noteMarks?.destroy();
        an.close();
        container.remove();
        // compare.js and its annotator read other reviews, which moves the store's open review: back to this one, so
        // shots and imports go to the file on screen. The other takes' signed URLs are no longer re-read.
        store.setCurrent(aid);
        for (const x of extra) if (x !== aid) store.release(x);
        // Notes written here on the file on screen: its annotator reads them again.
        if (an.ctx.used.has(aid) && this.mounted && sh.aid === aid) annot.reload?.();
        if (this.compare === cmp) this.compare = null;
        stop();
      },
    });
    an.ctx.cmp = cmp;
    // Sight's own notes on the selected layer changed: its mirrored records are not marked twice.
    an.ctx.onMarks = () => noteMarks?.paint();
    this.compare = cmp;
    const ok = await cmp.open(ids, focusAid, stored?.session);
    if (!ok) {
      if (cmp.isOpen()) cmp.close();
      noteMarks?.destroy();
      an.close();
      container.remove();
      this.compare = null;
      if (stored) showMessage(t("compare.sessionGone"));
      return;
    }
    // Keys go to the compare while it is open, ahead of the review's own (Esc or K closes it). Annotating, the
    // annotator's keys come first (its help owns the keyboard); A draws, C opens the notes, Shift+H hides drawings.
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      if (!cmp.isOpen()) return;
      const typing = isTextEntry(e.target);
      if (an.onKey(e, typing)) return e.stopImmediatePropagation();
      // The notes' text boxes and the screening's own boxes keep their keys.
      if (typing) return;
      if (cmp.onKey(e)) e.preventDefault();
      e.stopImmediatePropagation();
    };
    document.addEventListener("keydown", onKey, true);
    // The screen closing closes the compare; the compare closing by itself drops this cleanup.
    const cleanup = () => {
      if (cmp.isOpen()) cmp.close();
    };
    stop = () => {
      document.removeEventListener("keydown", onKey, true);
      const i = this.cleanups.indexOf(cleanup);
      if (i >= 0) this.cleanups.splice(i, 1);
    };
    this.cleanups.push(cleanup);
    followLayers();
    if (stored) {
      // Clip offsets are in frames: the frame rate is read before landing on the note's frame.
      await cmp.ready();
      if (!cmp.isOpen() || this.compare !== cmp) return;
      // The note's frame and the note belong to its file, the stored selected layer: not to another layer the compare
      // fell back to when that file can no longer be read.
      const sel = cmp.selectedId();
      if (!sel || sel !== stored.session.sel) return;
      if (stored.at !== null) cmp.seekLayer(sel, stored.at);
      if (stored.note) void cmpAnnot.focusNote?.(stored.note, sel);
    }
  }

  /**
   * Host marks for the compare's layers' notes on frames (ADR-0123), or null when this server's notes have no
   * frame field (as on the review screen: only the starter's note type is known here, lib/notes.js).
   * @param {any} schema
   * @param {{ type: string, id: number }} target
   * @param {any} record the reviewed record (its first frame is not read again)
   * @param {ReturnType<typeof createCorelineStore>} store
   * @param {(marks: import("../lib/compare-note-marks.js").HostMark[]) => void} setHostMarks
   */
  async compareNoteMarks(schema, target, record, store, setHostMarks) {
    const roles = await loadFrameRoles(api);
    const notes = schema ? notesOf(schema) : null;
    if (!roles?.frame || !notes || roles.type !== NOTE.type || !notes.type.fields.some((/** @type {any} */ f) => f.key === roles.frame && f.enabled !== false)) return null;
    const records = new Map(record ? [[`${target.type}/${target.id}`, { ...record, type: target.type }]] : []);
    return new CompareNoteMarks({
      setHostMarks,
      roles,
      body: NOTE.body,
      anchorOf: (type) => noteAnchor(notes, type)?.key ?? null,
      fileOf: (aid) => store.file(aid),
      rowsOf: (aid) => store.rowsNow(aid),
      records,
      api,
    });
  }

  /**
   * A press on a note's mark in the compare (compare.js `onHostMark`, after it sought there): a note mirrored from the
   * selected layer's review opens in the compare's notes panel; any other note shows its frame and first words.
   * @param {import("../lib/compare-note-marks.js").HostMark[]} marks the marks pressed, earliest first
   * @param {any} cmp
   * @param {any} cmpAnnot
   */
  async pickCompareNote(marks, cmp, cmpAnnot) {
    const first = marks[0];
    if (!first) return;
    const preview = marks.length > 1 ? t("noteMarks.group", { n: marks.length, first: first.label }) : first.label;
    if (first.lane === cmp.selectedId()) {
      try {
        // 404 for a note that mirrors no review (a dailies note) or one the reader cannot see.
        const src = await api("GET", `/review-notes/${NOTE.type}/${first.id}`);
        const focus = String(src?.reply || src?.row || "").toLowerCase();
        if (focus && reviewAssetId(src) === first.lane && cmp.isOpen() && cmp.selectedId() === first.lane && (await cmpAnnot.focusNote?.(focus, first.lane))) return;
      } catch {
        // Shown as a preview below.
      }
    }
    if (cmp.isOpen()) showMessage(preview);
  }

  /**
   * The screening of an ordered list (ADR-0043): reads the list record, watches it live, and opens its items one by one.
   */
  async openScreen() {
    const type = String(this.params.type ?? "");
    const id = Number(this.params.id);
    const listField = String(this.params.list ?? "");
    if (!currentUser() || !type || !Number.isSafeInteger(id) || id < 1 || !listField) return this.showMessage(t("review.notFound"));
    render(this, h("p", { class: "ct-muted ct-review__message" }, t("app.loading")));
    /** @type {any} */
    let schema = null;
    /** @type {any} */
    let record = null;
    try {
      [schema, record] = await Promise.all([loadSchema(), api("GET", `/records/${type}/${id}`)]);
    } catch (e) {
      const status = Number(/** @type {any} */ (e)?.status);
      return this.showMessage(status === 404 || status === 403 ? t("review.notFound") : t("review.loadFailed"));
    }
    if (!this.isConnected) return;
    // The strip names items by their types' display fields.
    links.setTypes(schema.entityTypes);
    const entity = entityType(schema, type);
    const def = entity?.fields.find((/** @type {any} */ f) => f.key === listField);
    const targets = def?.targets ?? def?.settings?.targets ?? [];
    if (!entity || def?.type !== "multi_entity" || targets.length !== 1) return this.showMessage(t("review.notFound"));
    const params = new URLSearchParams(location.search);
    const media = params.get("media") || mediaFieldOf(schema, String(targets[0]))?.key || "";
    if (!media) return this.showMessage(t("screen.noMedia"));
    const listName = String((entity.displayField ? record.fields?.[entity.displayField] : "") || `${entity.label} ${id}`);

    const position = h("span", { class: "ct-screen__pos ct-num", "aria-live": "polite" });
    const prev = h("button", { type: "button", class: "ct-review__tool", title: t("screen.prevKeys"), "aria-label": t("screen.prev"), onclick: () => this.step(-1) }, icon("chevron-left"));
    const next = h("button", { type: "button", class: "ct-review__tool", title: t("screen.nextKeys"), "aria-label": t("screen.next"), onclick: () => this.step(1) }, icon("chevron-right"));
    const stripBtn = h("button", { type: "button", class: "ct-review__tool", title: t("screen.items"), "aria-label": t("screen.items"), "aria-expanded": "false", onclick: () => this.toggleStrip() }, icon("list-video"));
    const thru = h(
      "button",
      { type: "button", class: "ct-review__tool ct-screen__thru", title: t("screen.playThroughTitle"), "aria-label": t("screen.playThrough"), "aria-pressed": "false", onclick: () => this.setPlayThrough(!sc.playThrough) },
      icon("play"),
      h("span", { class: "ct-screen__thru-text" }, t("screen.playThrough")),
    );
    const strip = h("nav", { class: "ct-screen__strip", "aria-label": t("screen.items"), hidden: true });
    // Dailies (ADR-0066): a note box per item under the player.
    const dailiesBtn = h(
      "button",
      { type: "button", class: "ct-review__tool ct-screen__dailies", title: t("dailies.toggleTitle"), "aria-label": t("dailies.toggle"), "aria-pressed": "false", onclick: () => this.setDailies(!sc.dailies) },
      icon("message"),
      h("span", { class: "ct-screen__thru-text" }, t("dailies.toggle")),
    );
    /** @type {Screen} */
    const sc = {
      list: { type, id },
      field: listField,
      media,
      name: listName,
      items: itemsOf(record.fields?.[listField]),
      at: null,
      lastIndex: -1,
      backHref: recordHref(schema, { type, id }, record.projectId ?? null),
      targetType: /** @type {string} */ (targets[0]),
      nav: h(
        "span",
        { class: "ct-screen__nav" },
        stripBtn,
        prev,
        position,
        next,
        thru,
        dailiesBtn,
        // The session's notes summary (ADR-0066): each item with its notes and status changes of the day.
        h(
          "a",
          {
            class: "ct-review__tool ct-screen__summary",
            href: `${screenHref({ type, id }, listField)}/summary`,
            title: t("screenSummary.openTitle"),
            "aria-label": t("screenSummary.open"),
            // The note being typed is saved first, so the summary has it.
            onclick: (/** @type {Event} */ ev) => {
              const e = /** @type {MouseEvent} */ (ev);
              if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || !this.screen?.dailies) return;
              e.preventDefault();
              const href = /** @type {HTMLAnchorElement} */ (e.currentTarget).getAttribute("href") ?? "";
              void this.screen.dailies.flush({ force: true }).then(() => navigate(href));
            },
          },
          icon("list"),
          h("span", { class: "ct-screen__thru-text" }, t("screenSummary.open")),
        ),
      ),
      strip,
      prev,
      next,
      position,
      stripBtn,
      thru,
      playThrough: readPersonal(PLAY_THROUGH_KEY) === "1",
      autoplay: false,
      thumbs: new Map(),
      projectId: record.projectId ?? null,
      session: sessionDate(),
      dailiesBtn,
      dailies: null,
      info: null,
      frame: null,
      seek: null,
    };
    this.screen = sc;
    this.setPlayThrough(sc.playThrough);
    if (readPersonal(DAILIES_KEY) === "1") this.setDailies(true);
    this.screenCleanups.push(() => this.setDailies(false, { keep: true }));

    // The list, live: added, removed and reordered items show at once (rule 5).
    const stop = realtime.subscribe({ type, filter: { field: "id", op: "is", value: id } }, (msg) => {
      if (this.screen !== sc) return;
      if (msg.t === "view") {
        if (!msg.ids.includes(id)) return this.listGone();
        void api("GET", `/records/${type}/${id}`).then((r) => this.screen === sc && this.listChanged(r.fields?.[listField]), () => {});
      } else if (msg.t === "delta") {
        for (const c of msg.changes) {
          if (c.id !== id) continue;
          if (c.op === "upsert" && !c.record.deleted) this.listChanged(c.record.fields?.[listField]);
          else this.listGone();
        }
      }
    });
    const onNames = () => {
      this.drawStrip();
      // The item's name in the dailies box, once it is known.
      if (sc.at) sc.dailies?.rename(sc.at, links.name(sc.at));
      this.pushContext();
    };
    links.addEventListener(NAMES_EVENT, onNames);
    // Previous / next: PageUp / PageDown and Alt+← / Alt+→, outside text fields. Registered before the item's own keys.
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      // A focused button (play through, the strip, the video bar) does not use these keys; text fields do.
      if (e.defaultPrevented || isTextEntry(e.target) || e.ctrlKey || e.metaKey) return;
      const delta = e.code === "PageDown" || (e.altKey && e.code === "ArrowRight") ? 1 : e.code === "PageUp" || (e.altKey && e.code === "ArrowLeft") ? -1 : 0;
      if (!delta) return;
      e.preventDefault();
      if (!e.repeat) this.step(delta);
    };
    document.addEventListener("keydown", onKey);
    this.screenCleanups.push(stop, () => links.removeEventListener(NAMES_EVENT, onNames), () => document.removeEventListener("keydown", onKey));

    const wanted = parseRef(params.get("at"));
    const first = sc.items.find((x) => sameRef(x, wanted)) ?? wanted ?? sc.items[0] ?? null;
    void this.loadThumbs();
    if (!first) {
      this.drawNav();
      return this.showScreenMessage(t("screen.empty"));
    }
    this.go(first);
  }

  /**
   * Shows an item of the screening.
   * @param {{ type: string, id: number }} ref
   * @param {boolean} [autoplay] start its video (play through)
   */
  go(ref, autoplay = false) {
    const sc = this.screen;
    if (!sc) return;
    sc.at = { type: ref.type, id: ref.id };
    sc.autoplay = autoplay;
    sc.info = null;
    sc.frame = null;
    // The note typed for the leaving item is saved before the box shows the next one's.
    void sc.dailies?.show(sc.at, links.name(sc.at) ?? `#${sc.at.id}`);
    sc.dailies?.setFrame(sc.at, null);
    const i = sc.items.findIndex((x) => sameRef(x, ref));
    if (i >= 0) sc.lastIndex = i;
    replaceAddress(screenHref(sc.list, sc.field, sc.at) + (new URLSearchParams(location.search).get("media") ? `&media=${encodeURIComponent(sc.media)}` : ""));
    this.drawNav();
    // The item leaving: its video stops and its controls go while the next one is read (the bar stays).
    const media = this.viewer?.media;
    if (media instanceof HTMLMediaElement) media.pause();
    const user = currentUser();
    if (user) {
      const { light } = sharedFor(user);
      for (const b of light.querySelectorAll(".ct-review__bar .an-btn, .ct-review__compare")) /** @type {HTMLElement} */ (b).hidden = true;
      // The leaving item's status goes too: nothing on screen may change it while the next item is read.
      light.querySelector(".ct-review__status")?.replaceChildren();
      light.querySelector(".ct-review__stage")?.replaceChildren(h("p", { class: "ct-muted ct-review__message", role: "status" }, t("app.loading")));
      for (const el of light.querySelectorAll(".vbar")) el.remove();
    }
    // A key or button press keeps its place: the bar is drawn again with the item.
    const focused = document.activeElement instanceof HTMLElement && sc.nav.contains(document.activeElement) ? document.activeElement : null;
    this.close();
    void this.open({ type: ref.type, id: ref.id, field: sc.media }).then(() => {
      if (focused && this.screen === sc && focused.isConnected && !(document.activeElement instanceof HTMLElement && document.activeElement !== document.body)) focused.focus();
    });
  }

  /**
   * Previous (-1) or next (+1) item; nothing at either end.
   * @param {number} delta
   * @param {boolean} [autoplay]
   */
  step(delta, autoplay = false) {
    const sc = this.screen;
    if (!sc) return;
    const to = stepFrom(sc.items, sc.at, delta, sc.lastIndex);
    if (to) this.go(to, autoplay);
  }

  /** Reads the next item's review (signed URLs) ahead of a step. */
  readAhead() {
    const sc = this.screen;
    const user = currentUser();
    if (!sc || !user) return;
    const to = stepFrom(sc.items, sc.at, 1, sc.lastIndex);
    if (to) void sharedFor(user).store.refresh(reviewAssetId({ type: to.type, id: to.id, field: sc.media })).catch(() => {});
  }

  /** @param {unknown} value the list field's new value */
  listChanged(value) {
    const sc = this.screen;
    if (!sc) return;
    const items = itemsOf(value);
    const same = items.length === sc.items.length && items.every((x, i) => sameRef(x, sc.items[i]));
    sc.items = items;
    const i = items.findIndex((x) => sameRef(x, sc.at));
    if (i >= 0) sc.lastIndex = i;
    if (!same) void this.loadThumbs();
    this.drawNav();
  }

  listGone() {
    const sc = this.screen;
    if (!sc) return;
    sc.items = [];
    this.drawNav();
  }

  /** The bar's position and buttons, and the strip, for the list as it is now. */
  drawNav() {
    const sc = this.screen;
    if (!sc) return;
    const i = sc.items.findIndex((x) => sameRef(x, sc.at));
    sc.position.textContent = i >= 0 ? t("screen.position", { n: i + 1, count: sc.items.length }) : t("screen.notInList", { count: sc.items.length });
    sc.position.title = sc.name;
    sc.prev.disabled = !stepFrom(sc.items, sc.at, -1, sc.lastIndex);
    sc.next.disabled = !stepFrom(sc.items, sc.at, 1, sc.lastIndex);
    this.drawStrip();
    this.pushContext();
  }

  /**
   * Reads what the dailies box says about the item on screen (ADR-0113): its type, name, the records it belongs to,
   * and its take (one count over the records of its kind under the same parent, made before it).
   * @param {Screen} sc
   * @param {any} schema
   * @param {any} entity
   * @param {any} record
   * @param {string} href
   * @param {number} token
   */
  readItemInfo(sc, schema, entity, record, href, token) {
    const ref = { type: String(entity.key), id: Number(record.id) };
    const fields = record.fields ?? {};
    const name = String((entity.displayField ? fields[entity.displayField] : "") || `${entity.label} ${ref.id}`);
    const parents = parentsOf(schema, ref.type, fields).map((p) => ({ ...p, href: recordHref(schema, p.ref, record.projectId ?? null) }));
    /** @type {ItemInfo} */
    const info = { ref, typeLabel: String(entity.label ?? ref.type), name, href, parents, take: null };
    sc.info = info;
    this.pushContext();
    const q = takeCountQuery(schema, { type: ref.type, id: ref.id, fields });
    if (!q) return;
    void api("POST", "/count", q).then(
      (res) => {
        // Another item, or another load of this one, since: its own read says its take.
        if (token !== this.token || this.screen !== sc || sc.info !== info || !Number.isInteger(res?.count)) return;
        info.take = res.count + 1;
        this.pushContext();
      },
      // No take: the head names the item without it.
      () => {},
    );
  }

  /** Tells the dailies box what is on screen: the item's picture, name, parents, take and place in the list. */
  pushContext() {
    const sc = this.screen;
    if (!sc?.dailies || !sc.at) return;
    const at = sc.at;
    const info = sc.info && sameRef(sc.info.ref, at) ? sc.info : null;
    const i = sc.items.findIndex((x) => sameRef(x, at));
    sc.dailies.setContext(at, {
      name: info?.name ?? links.name(at) ?? `#${at.id}`,
      href: info?.href ?? null,
      typeLabel: info?.typeLabel ?? "",
      thumb: sc.thumbs.get(at.id)?.url ?? "",
      // A parent the reader may not see is not named.
      parents: (info?.parents ?? []).map((p) => ({ field: p.field, name: links.name(p.ref) ?? "…", href: p.href, ref: p.ref })).filter((p) => !links.isHidden(p.ref)).map(({ ref: _, ...p }) => p),
      take: info?.take ?? null,
      position: i >= 0 ? t("screen.position", { n: i + 1, count: sc.items.length }) : "",
    });
  }

  drawStrip() {
    const sc = this.screen;
    if (!sc || sc.strip.hidden) return;
    render(
      sc.strip,
      h("h2", { class: "ct-screen__strip-title" }, sc.name, " ", h("span", { class: "ct-muted ct-num" }, String(sc.items.length))),
      h(
        "ol",
        { class: "ct-screen__items" },
        sc.items.map((item, i) => {
          const current = sameRef(item, sc.at);
          const thumb = sc.thumbs.get(item.id);
          const thumbUrl = thumb?.url ?? "";
          return h(
            "li",
            {},
            h(
              "a",
              {
                class: `ct-screen__item${current ? " ct-screen__item--current" : ""}`,
                href: screenHref(sc.list, sc.field, item),
                "aria-current": current ? "true" : null,
                onclick: /** @type {EventListener} */ ((/** @type {MouseEvent} */ e) => {
                  if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (matchMedia(`(max-width: ${NARROW_AT}px)`).matches) this.toggleStrip(false);
                  this.go(item);
                }),
              },
              h("span", { class: "ct-screen__n ct-num" }, String(i + 1)),
              h("span", { class: "ct-screen__thumb", ...(thumb && thumbUrl ? scrubAttrs(thumb, thumb.at) : {}) }, thumbUrl ? h("img", { src: thumbUrl, alt: "", loading: "lazy", decoding: "async" }) : null),
              h("span", { class: "ct-screen__name" }, links.name(item) ?? `#${item.id}`),
            ),
          );
        }),
      ),
    );
    sc.strip.querySelector(".ct-screen__item--current")?.scrollIntoView({ block: "nearest" });
  }

  /** @param {boolean} [show] */
  toggleStrip(show) {
    const sc = this.screen;
    if (!sc) return;
    sc.strip.hidden = !(show ?? sc.strip.hidden);
    sc.stripBtn.setAttribute("aria-expanded", String(!sc.strip.hidden));
    sc.stripBtn.classList.toggle("on", !sc.strip.hidden);
    this.drawStrip();
  }

  /**
   * Shows or hides the dailies note box (ADR-0066); hiding saves what was typed. `keep` leaves the personal choice as
   * it is (the screen is closing, not the box).
   * @param {boolean} on
   * @param {{ keep?: boolean }} [o]
   */
  setDailies(on, o = {}) {
    const sc = this.screen;
    if (!sc) return;
    if (!o.keep) writePersonal(DAILIES_KEY, on ? "1" : "0");
    sc.dailiesBtn.setAttribute("aria-pressed", String(on));
    sc.dailiesBtn.classList.toggle("on", on);
    if (on && sc.dailies) return;
    if (on) {
      sc.dailies = new DailiesNote({
        list: sc.list,
        listName: sc.name,
        projectId: sc.projectId,
        session: sc.session,
        seek: (item, frame) => sc.seek?.(item, frame),
      });
      this.append(sc.dailies.element);
      if (sc.at) {
        void sc.dailies.show(sc.at, links.name(sc.at) ?? `#${sc.at.id}`);
        this.pushContext();
        sc.dailies.setFrame(sc.at, sc.frame);
      }
    } else if (!on && sc.dailies) {
      const box = sc.dailies;
      const closing = Boolean(o.keep);
      // The box goes once what was typed is saved; a failed save keeps it open (its "Try again" shows), so nothing is
      // lost out of sight (rule 10). Closing the screen cannot keep it: the message says what was not saved.
      void box.close().then((ok) => {
        if (ok || closing) {
          box.destroy();
          box.element.remove();
          if (sc.dailies === box) sc.dailies = null;
          if (!ok) showError(t("dailies.lostOnLeave"));
          return;
        }
        showError(t("dailies.keptOpen"));
        if (!o.keep) writePersonal(DAILIES_KEY, "1");
        sc.dailiesBtn.setAttribute("aria-pressed", "true");
        sc.dailiesBtn.classList.add("on");
      });
    }
  }

  /** @param {boolean} on */
  setPlayThrough(on) {
    const sc = this.screen;
    if (!sc) return;
    sc.playThrough = on;
    writePersonal(PLAY_THROUGH_KEY, on ? "1" : "0");
    sc.thru.setAttribute("aria-pressed", String(on));
    sc.thru.classList.toggle("on", on);
  }

  /** The items' pictures for the strip (the type's thumbnail sources, ADR-0028). */
  async loadThumbs() {
    const sc = this.screen;
    if (!sc) return;
    const ids = [...new Set(sc.items.map((x) => x.id))].filter((id) => !sc.thumbs.has(id)).slice(0, 1000);
    if (!ids.length) return;
    try {
      const { values } = await api("POST", "/columns", { type: sc.targetType, ids, columns: [THUMBNAIL_COLUMN] });
      for (const id of ids) {
        const pic = values?.[id]?.[THUMBNAIL_KEY];
        sc.thumbs.set(id, { url: String(pic?.url ?? ""), scrub: pic?.scrub, at: Date.now() });
      }
      if (this.screen === sc) {
        this.drawStrip();
        this.pushContext();
      }
    } catch {
      // No pictures: the strip shows names.
    }
  }

  /**
   * A message in place of an item that cannot be shown; the bar keeps previous / next.
   * @param {string} text
   */
  showScreenMessage(text) {
    const sc = this.screen;
    const user = currentUser();
    if (!sc || !user) return this.showMessage(text);
    const { light } = sharedFor(user);
    const back = h("button", { type: "button", class: "ct-review__tool", title: t("review.back"), "aria-label": t("review.back"), onclick: () => goBack(sc.backHref) }, "←");
    render(light, h("div", { class: "light-bar ct-review__bar" }, back, sc.nav, h("h1", { class: "ct-review__title" }, sc.name)), h("div", { class: "ct-review__stage" }, h("p", { class: "ct-muted ct-review__message", role: "status" }, text)), sc.strip);
    render(this, light, sc.dailies?.element ?? null);
  }

  /**
   * Marks for the item's notes on frames on the video bar (ADR-0123), and how the screening's dailies box seeks. The
   * note fields come from the server; only the starter's note type is known here (lib/notes.js), so a studio whose
   * frame fields live on another type gets no marks.
   * @param {{ type: string, id: number }} item
   * @param {any} record
   * @param {any} schema
   * @param {HTMLElement} bar
   * @param {HTMLVideoElement} media
   * @param {number} fps
   * @param {number} token
   * @param {Screen | null} sc
   */
  async mountNoteMarks(item, record, schema, bar, media, fps, token, sc) {
    this.frameClock = null;
    const roles = await loadFrameRoles(api);
    if (token !== this.token || !roles?.frame || !(fps > 0)) return;
    const clock = { start: startFrameOf(roles, record), fps };
    this.frameClock = clock;
    const seek = (/** @type {number} */ frame) => {
      const at = timeOfFrame(frame, clock);
      if (at === null || token !== this.token) return;
      media.pause();
      media.currentTime = Number.isFinite(media.duration) ? Math.min(at, media.duration) : at;
    };
    if (sc) {
      const own = (/** @type {{ type: string, id: number }} */ it, /** @type {number} */ frame) => {
        if (sameRef(it, item)) seek(frame);
      };
      sc.seek = own;
      this.cleanups.push(() => {
        if (sc.seek === own) sc.seek = null;
      });
      media.dispatchEvent(new Event("timeupdate"));
    }
    const notes = schema ? notesOf(schema) : null;
    const anchor = notes && roles.type === NOTE.type ? noteAnchor(notes, item.type) : null;
    const track = bar.querySelector(".vtrack");
    if (!anchor || !(track instanceof HTMLElement) || !notes?.type.fields.some((/** @type {any} */ f) => f.key === roles.frame && f.enabled !== false)) return;
    // Sight marks its own notes on the same track (`.an-mk[data-t]`, seconds); their mirrored records are not marked twice.
    const skip = (/** @type {number} */ frame) =>
      [...track.querySelectorAll(".an-mk[data-t]")].some((el) => frameOfTime(Number(/** @type {HTMLElement} */ (el).dataset.t), clock) === frame);
    const marks = new NoteMarks({ track, roles, anchor: anchor.key, body: NOTE.body, item, clock, duration: () => media.duration, seek, skip });
    const redraw = () => marks.draw();
    media.addEventListener("durationchange", redraw);
    // Sight's marks come and go with its notes: the skip list follows them.
    const seen = new MutationObserver((list) => {
      const sights = (/** @type {Node} */ n) => n instanceof Element && (n.classList.contains("an-marks") || !!n.closest(".an-marks"));
      if (list.some((m) => sights(m.target) || [...m.addedNodes, ...m.removedNodes].some(sights))) redraw();
    });
    seen.observe(track, { childList: true, subtree: true });
    this.cleanups.push(() => {
      seen.disconnect();
      media.removeEventListener("durationchange", redraw);
      marks.destroy();
    });
  }

  /**
   * The video module's frame hooks (ui/sight-player.js), with this screen's frame and the annotator.
   * @param {any} annot
   * @param {ReturnType<typeof createCorelineStore>} store
   * @param {{ id: string }} asset
   */
  videoHooks(annot, store, asset) {
    const { vbar, hooks } = sightVideoHooks({ ctl: () => (this.mounted ? this.ctl : null), annot, store, asset, mediaUrl: (id) => store.mediaUrl(id), scrubUrl: (id) => store.video.scrubUrl(id), t: sightT });
    this.vbar = vbar;
    return hooks;
  }

  /**
   * The bar's own controls: sound, loop and the position field (video-bar.js), and the play button.
   * @param {HTMLElement} bar
   * @param {HTMLVideoElement} video
   */
  wireVideoBar(bar, video) {
    if (!this.vbar) return;
    this.cleanups.push(wireVideoBar(this.vbar, bar, video));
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

/** Whether a key goes to a text field (or a button) rather than the screen. @param {EventTarget | null} target */
function isTyping(target) {
  const el = target instanceof HTMLElement ? target : null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName));
}

/**
 * Whether a key types into a field. The 3D keys still work on a focused button, slider or checkbox (the toolbar's),
 * as model3d.js's own fly check has it. @param {EventTarget | null} target
 */
function isTextEntry(target) {
  const el = target instanceof HTMLElement ? target : null;
  if (!el) return false;
  if (el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  return el instanceof HTMLInputElement && !["checkbox", "radio", "range", "color", "button"].includes(el.type);
}

// Another user signed in in this tab: the page's queue and annotator belong to the previous one.
onSessionChange(() => {
  if (shared && currentUser()?.id !== shared.userId) location.reload();
});
