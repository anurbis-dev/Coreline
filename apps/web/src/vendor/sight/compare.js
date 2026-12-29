// Version compare: several images / videos (usually versions of one shot) side by side or stacked.
//
// Layouts: "stack" — every visible layer stacked in one view; "grid" (tiles), "row" (horizontal
// strip), "col" (vertical strip) — one cell per layer. Pan / zoom are shared by every cell.
// Stack options (P.swipe, P.blend; the bar shows them only in Stack):
//   The stack is always the chip order, the first visible chip on top, each layer on its own level.
//   Swipe on — N-1 draggable split lines; like an Open RV wipe, layer i keeps only the view before its
//   line (the bottom layer is never cut), so region i shows layer i over everything below it. Swipe
//   off — every layer whole. There is no "reference" layer (dropped in 0.114); the first visible chip
//   only sets the frame every layer is fitted to. A fresh compare puts the file it was opened from first.
//   Blend "over" — layers are drawn as they are; "difference" — mix-blend-mode: difference on every
//   layer but the bottom one: each layer against everything below it, i.e. the difference of the
//   whole visible stack (with Swipe: of the layers left in that region).
//   See-through (P.thru, off by default): off — every Stack layer is opaque over its whole box (black past
//   its picture and under its alpha), so a smaller / transparent file never shows the layer below. On — the
//   empty space and alpha show through, and a clip outside its span is not drawn (what is under it shows).
//   Outside its span a clip otherwise shows its edge frame at full strength (no dimmed ghost).
// A stored layout "swipe" (prefs, a note's FORMAT.md `compare`) is Stack with Swipe on; notes write
// "swipe" / "stack" for Stack with Swipe on / off, so an older Sight still opens the swipe look.
// Video: one timeline for all layers. Each layer has a start offset in frames (where its first
// frame sits on the timeline), so clips that start or run differently can be lined up. Playback
// runs on one clock that waits for the slowest clip: a clip still seeking / buffering holds the clock
// (every clip pauses on its frame) until all can play, then they start together; small drift is
// nudged with playbackRate. One decoder per clip. A scrub proxy is decoded only while a drag is showing it, so it
// does not take a hardware decoder away from playback. The server keeps a RAM window around each
// clip's playhead (/api/video/focus items — the budget split between the clips). A drag scrubs a
// short-GOP proxy per clip (made when the compare opens, up to a few at once): one seek in flight,
// the latest time
// waits for it, and the full file is sought once when the drag ends. Until that proxy can show a
// frame the full file is still seeked (one seek in flight, as in the lightbox): a green RAM bar does
// not make a long-GOP seek instant, but the picture follows instead of sitting still while the copy
// encodes. Ctrl held snaps the playhead to a frame with a drawing / note (the ticks on the bar);
// drawings follow that playhead while the pointer is down (host.videoTime, not mouseup / "seeked").
// Each layer paints its own drawings inside `.cmp-ly`, so a swipe clip-path cuts them with the video.
// One the playhead has not reached jumps to its first frame, and one it has left jumps to its last.
// The proxy stays over the full file until that frame is presented, then its decoder is dropped.
//
// Input on the picture is the viewer's: click plays / pauses, left drag scrubs (Shift a tenth), right drag zooms,
// middle drag pans, double-click / F fits; a swipe split is grabbed only by a press right on it. Shift slows every drag (scrub, zoom,
// pan, split, a clip's offset). Layer chips: click shows / hides, Ctrl+click solos that layer (again: every layer),
// middle-click removes, drag reorders; the offset field is dragged sideways (or clicked to type). Hiding a layer
// and Over / Difference only restyle the layers already on screen: the media elements stay, so a clip is not
// loaded and seeked again.
//
// Media and server calls go through the video viewer's own (R0b-3): host.mediaSrc(a) is the frame's source picker
// (the lightbox's), host.store the store (mediaUrl / convertForPlayback / fps / loadRows / video.focus, .cache,
// .scrubUrl — the calls viewers/video.js and video-cache.js make). The multi-clip clock, one element per layer and
// the shared pan / zoom stay compare's own: a mounted viewer per clip would bring its own zoom, claim and decoders.
// createCompare(host) — host: { api, store, mediaSrc, putSetting, openInLight(asset, layerFiles) (⤢), paintModes(box, layerFiles), versionsOf(id),
// toggleLib() / libOn() (the ◧ button: a library beside the viewer; no button without toggleLib), onRemove(id) (a layer
// removed: forget it; the last one left then goes to openInLight(asset, [asset]) — Single), and for annotating:
// onView(view) — the selected layer's viewer when its surface or its file changes (view: {asset, wrap, media,
// isVid, geom, unturn, layerHost} or null; layerHost = that `.cmp-ly`). Hiding a layer, or Over / Difference, keeps that element, so onView is not
// called again. onPlaced() — pan / zoom / splits moved, onTime() — the playhead moved, onClose(), onAnnotButton() }.
// open(ids, focusId, session) / close() / isOpen() / onKey(e) (true when the key was used) / session() — the
// set to store with a note (FORMAT.md `compare`) / pause() / seekLayer(id, t) — the selected clip's local time.
// setHostMarks([{ id, t, tEnd?, label?, lane?, color? }]) — a host's own marks on the shared timeline (a tap seeks and calls
// host.onHostMark(marks)); store.video.scrubAudio (optional) — sound while scrubbing, the 🔈 clip's. Both:
// ARCHITECTURE.md "Compare scrub sound and host marks".

// (relative imports: Coreline vendors this file and its imports under /vendor/sight/, R5)
import { hotkey, runHotkeys } from "./keys.js";
import { cacheBarHtml } from "./video-cache-bar.js";
import { LANE_COLORS, laneHtml, markHtml, paintLoop, bindRate, paintRate, pressGesture } from "./video-timeline.js";
import { createScrubAudio, loadSound, saveSound } from "./viewers/scrub-audio.js";
import { attachViewerInput, dragButtons, FINE_SCRUB } from "./viewer-input.js";
import { setCursor } from "./cursors.js";
import { makeLabels } from "./labels.js";
import "./review-core.js";
const RC = globalThis.SightReviewCore;

const COLORS = LANE_COLORS; // (the lightbox's single clip takes the first: the same lane look, video-timeline.js)
// [layout, its label key (compare.layout.<k>: the name, .title: the button's tooltip), its key]
const LAYOUTS = [["stack", "compare.layout.stack", "Digit1"], ["grid", "compare.layout.grid", "Digit2"], ["row", "compare.layout.row", "Digit3"], ["col", "compare.layout.col", "Digit4"]];
// The bar's icons (the layout and swipe drop-downs, Cycle, See-through, Over / Difference): the names are in the menus and tooltips.
const svg = (body) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICON = {
  stack: svg(`<rect x="8" y="3" width="13" height="11" rx="1.5"/><path d="M16 17v1.5a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 3 18.5v-8A1.5 1.5 0 0 1 4.5 9H5"/>`),
  grid: svg(`<rect x="3.5" y="3.5" width="7.5" height="7.5" rx="1.2"/><rect x="13" y="3.5" width="7.5" height="7.5" rx="1.2"/><rect x="3.5" y="13" width="7.5" height="7.5" rx="1.2"/><rect x="13" y="13" width="7.5" height="7.5" rx="1.2"/>`),
  row: svg(`<rect x="3" y="5" width="8" height="14" rx="1.2"/><rect x="13" y="5" width="8" height="14" rx="1.2"/>`),
  col: svg(`<rect x="4" y="3" width="16" height="8" rx="1.2"/><rect x="4" y="13" width="16" height="8" rx="1.2"/>`),
  swipeOff: svg(`<rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M12 5v14" stroke-dasharray="2 2.4"/><path d="M4 20 20 4"/>`),
  swipeX: svg(`<rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M12 3v18"/><path d="M8.5 10 6.5 12l2 2M15.5 10l2 2-2 2"/>`),
  swipeY: svg(`<rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M1.5 12h21"/><path d="M10 8.5l2-2 2 2M10 15.5l2 2 2-2"/>`),
  thru: svg(`<rect x="4" y="4" width="16" height="16" rx="1.5"/><path d="M4 4h8v8H4zM12 12h8v8h-8z" fill="currentColor" fill-opacity=".45" stroke="none"/>`),
  over: svg(`<rect x="3" y="3" width="12" height="12" rx="1.5"/><rect x="9" y="9" width="12" height="12" rx="1.5" fill="currentColor" fill-opacity=".45"/>`),
  difference: svg(`<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 0 0 17z" fill="currentColor" stroke="none"/>`),
  // Cycle (X): two pictures, round arrows between them — the layer order turns round.
  // The layers panel (the files of the comparison, top of the stack first): three stacked sheets.
  layers: svg(`<path d="M12 3 3 7.5 12 12l9-4.5z"/><path d="M3 12l9 4.5 9-4.5"/><path d="M3 16.5 12 21l9-4.5"/>`),
  snd: svg(`<path d="M4 9.5h3l5-4v13l-5-4H4z"/><path d="M15.5 9.2a4 4 0 0 1 0 5.6"/><path d="M18.4 6.6a7.6 7.6 0 0 1 0 10.8"/>`),
  sndoff: svg(`<path d="M4 9.5h3l5-4v13l-5-4H4z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>`),
  cycle: svg(`<rect x="2.5" y="2.5" width="9" height="7.5" rx="1.3"/><rect x="12.5" y="14" width="9" height="7.5" rx="1.3"/><path d="M14.5 5.5h2.5a3 3 0 0 1 3 3v2.5"/><path d="M18 9.5l2 2 2-2"/><path d="M9.5 18.5H7a3 3 0 0 1-3-3V13"/><path d="M2 14.5l2-2 2 2"/>`),
};
const SWIPES = [["off", "compare.swipe.off", "swipeOff"], ["x", "compare.dir.x", "swipeX"], ["y", "compare.dir.y", "swipeY"]];
// A layout as stored (prefs, a note) → {layout, swipe}: "swipe" (before 0.112, and what a note writes for
// Stack with Swipe on) is Stack with Swipe on; "stack" in a note is Stack with Swipe off; swipe null = keep.
function readLayout(v){
  if (v === "swipe") return { layout: "stack", swipe: true };
  if (v === "stack") return { layout: "stack", swipe: false };
  if (LAYOUTS.some(([k]) => k === v)) return { layout: v, swipe: null };
  return null;
}
const PREF_KEY = "sight.compare";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const isVideo = (a) => a.kind === "video";
// The controls are listed by helpGroups() in the "?" overlay (the bar carries no hint line since 0.175).
export const comparable = (a) => !!a && a.status !== "missing" && (a.kind === "image" || a.kind === "video" || a.ext === ".psd");

// How much one comparison may hold: every layer is a live <video> decoder or a full-size picture, all on screen at
// once, so a big selection (dozens of clips, heavy stills) would stall or crash the viewer. Sequence / Single show
// one file at a time and have no such limit. Videos: 8 "decoders", one above ~2.5 MP (QHD, 4K...) counts 2;
// pictures: 400 megapixels in all (an unknown size counts 12 MP); 16 layers at most.
export const CMP_LIMIT = { layers: 16, video: 8, mpix: 400 };
// The timeline's clip lanes: a row each (4 px lane + 1 px gap) from LANE_TOP; the track grows to LANE_ROWS rows,
// more clips scroll inside it.
const LANE_TOP = 3, LANE_PITCH = 5, LANE_ROWS = 6;
const vidCost = (a) => ((a.width || 0) * (a.height || 0) > 2.5e6 ? 2 : 1);
const picMp = (a) => (a.width && a.height ? (a.width * a.height) / 1e6 : 12);
// How many of `list` (in its order, after `have` already shown) fit; the rest are left out. At least one always fits.
export function cmpFit(list, have = []){
  let n = have.length, v = 0, mp = 0;
  for (const a of have){ if (isVideo(a)) v += vidCost(a); else mp += picMp(a); }
  let k = 0;
  for (const a of list){
    if (n + 1 > CMP_LIMIT.layers) break;
    if (isVideo(a) ? v + vidCost(a) > CMP_LIMIT.video : mp + picMp(a) > CMP_LIMIT.mpix){ if (n) break; }
    if (isVideo(a)) v += vidCost(a); else mp += picMp(a);
    n++; k++;
  }
  return k;
}

function fmtT(t, fps){
  const neg = t < 0;
  t = Math.abs(t);
  const m = Math.floor(t / 60), s = Math.floor(t % 60), f = Math.floor((t % 1) * fps + 1e-6);
  return `${neg ? "-" : ""}${m}:${String(s).padStart(2, "0")}:${String(f).padStart(2, "0")}`;
}

// A short message for places that have no toast of their own (the library grid).
let flashEl = null, flashT = 0;
export function flash(text, ms = 2400){
  if (!flashEl){
    injectStyles();
    flashEl = document.createElement("div");
    flashEl.className = "cmp-toast";
    document.body.appendChild(flashEl);
  }
  flashEl.textContent = text;
  flashEl.classList.add("on");
  clearTimeout(flashT);
  flashT = setTimeout(() => flashEl.classList.remove("on"), ms);
}

export function createCompare(host){
  injectStyles();
  // Strings by key (labels.js, compare.*): host.t(key, vars) answers them, or English (Sight passes none). Read at call time.
  const { t: T } = makeLabels((key, vars) => host.t?.(key, vars));
  const ea = (key, vars) => esc(T(key, vars)); // (an attribute / HTML text)
  let P = { layout: "stack", swipe: true, blend: "over", dir: "x", loop: true, thru: false, lpan: false };
  // (host.getSetting(key) → string | null, as the annotator's; without it localStorage, Sight's)
  try { P = { ...P, ...(JSON.parse(host.getSetting ? host.getSetting(PREF_KEY) : localStorage.getItem(PREF_KEY)) || {}) }; } catch {}
  {
    // (stored before 0.112: layout "swipe", no swipe key — that is Stack with Swipe on)
    const lay = P.layout === "stack" ? { layout: "stack", swipe: null } : readLayout(P.layout);
    P.layout = lay?.layout || "stack";
    P.swipe = lay?.swipe ?? (typeof P.swipe === "boolean" ? P.swipe : true);
  }
  // A comparison opened from a note shows the look it was made with (C.pBase = the preferences before it);
  // only what is changed here is saved, and the rest goes back when it closes.
  const PREF_LOOK = ["layout", "swipe", "blend", "dir"];
  const prefsToSave = () => {
    if (!C?.pBase) return { ...P };
    const out = { ...P };
    for (const k of PREF_LOOK) if (!C.userSet.has(k)) out[k] = C.pBase[k];
    return out;
  };
  const stacked = () => P.layout === "stack";
  const swiping = () => P.layout === "stack" && !!P.swipe; // the split lines are up
  const diffOn = () => P.layout === "stack" && P.blend === "difference"; // (Difference is a Stack option)
  // (Stack with Swipe on is stored as layout "swipe", as a note writes it, so an older Sight reading the same
  // settings still finds a layout it knows; readLayout maps it back.)
  const savePrefs = () => { try { const o = prefsToSave(); if (o.layout === "stack" && o.swipe) o.layout = "swipe"; host.putSetting(PREF_KEY, JSON.stringify(o)); } catch {} };
  let C = null; // the open session

  // ---- sound ------------------------------------------------------------------------------------
  // One clip is heard: C.sound, picked with a chip's 🔈 (the file compare was opened from, at first) — in playback and
  // while scrubbing, so a drag sounds like the lane playback plays. The settings are the lightbox's (scrub-audio.js
  // loadSound: localStorage "sight.vsnd", read again at each open): volume, mute, sound while scrubbing. The timeline's
  // sound button is the video bar's: click mutes / unmutes, drag up / down = volume, right-click / long press = sound
  // while scrubbing. A drag (timeline or picture) plays the sound clip's scrub audio at its own time
  // (createScrubAudio, host.store.video.scrubAudio — without it no scrub sound); nothing while that clip is hidden or the
  // playhead is outside it. Silenced when the drag ends, the sound clip changes or is removed, and on close.
  let snd = loadSound();
  const sndMuted = () => snd.muted || snd.vol < 0.02;
  const sndLane = () => { const l = C?.sound ? layer(C.sound) : null; return l && l.vis && isVideo(l.a) ? l : null; };
  // The sound clip's own time at the playhead, or null (no clip, or the playhead outside it).
  function sndLocal(){
    const l = sndLane();
    if (!l) return null;
    const t = C.T - l.start / C.fps;
    return t < 0 || (l.dur > 0 && t > l.dur) ? null : t;
  }
  const sa = host.store?.video?.scrubAudio ? createScrubAudio({
    ctl: () => C && { get scrubbing(){ return !!C?.scrub && sndLocal() != null; }, get scrubT(){ return C ? sndLocal() : null; } },
    store: host.store, flash: (s) => toast(s, 2400), t: (k, v) => host.t?.(k, v), sound: () => snd, muted: sndMuted,
  }) : null;
  function scrubSound(){
    if (!sa || !C) return;
    const l = sndLane(), t = l ? sndLocal() : null;
    if (t == null) sa.scrubSilence();
    else sa.scrubHear(l.id, t);
  }
  // Volume / mute onto the clips: only the sound clip's full-size element is ever unmuted.
  function applySnd(){
    if (!C) return;
    for (const l of C.layers) for (const m of l.media) if (m.tagName === "VIDEO"){
      m.muted = !(m._primary && l.id === C.sound) || sndMuted();
      try { m.volume = snd.vol; } catch {}
    }
    sa?.saApplyVol();
  }
  let vpopT = 0;
  function paintSnd(show){
    const box = C?.el.querySelector(".cmp-snd");
    if (!box) return;
    const b = box.querySelector("button"), pop = box.querySelector(".cmp-vpop");
    const off = sndMuted(), pct = Math.round((off ? 0 : snd.vol) * 100), l = C.sound ? layer(C.sound) : null;
    b.innerHTML = ICON[off ? "sndoff" : "snd"];
    b.classList.toggle("scrub", snd.scrub);
    b.title = T(l ? "compare.tl.sound" : "compare.tl.soundNone", {
      name: l?.a.name || "", level: off ? T("compare.tl.off") : T("compare.tl.pct", { n: pct }),
      action: T(off ? "compare.tl.unmute" : "compare.tl.mute"), scrub: T(snd.scrub ? "compare.tl.on" : "compare.tl.off"),
    });
    b.setAttribute("aria-label", b.title);
    pop.querySelector("i").style.height = pct + "%";
    pop.querySelector("b").textContent = String(pct);
    if (show){
      pop.hidden = false;
      clearTimeout(vpopT);
      vpopT = setTimeout(() => { pop.hidden = true; }, 900);
    }
  }
  function setVol(x){
    snd.vol = Math.round(clamp(x, 0, 1) * 100) / 100;
    snd.muted = snd.vol < 0.02;
    saveSound(snd); applySnd(); paintSnd(true);
  }
  function toggleMute(){
    if (sndMuted()){ snd.muted = false; if (snd.vol < 0.02) snd.vol = 1; } else snd.muted = true;
    saveSound(snd); applySnd(); paintSnd(true);
  }
  function toggleScrubSnd(){
    snd.scrub = !snd.scrub;
    saveSound(snd); paintSnd(false);
    toast(T(snd.scrub ? "compare.msg.scrubOn" : "compare.msg.scrubOff"));
    const l = sndLane();
    if (snd.scrub && l) sa?.scrubPrepare(l.id, sndLocal() ?? 0);
    else sa?.scrubAudioStop();
  }
  function bindSnd(){
    const b = C.el.querySelector(".cmp-sndb");
    let v0 = 1;
    pressGesture(b, {
      begin: () => { v0 = sndMuted() ? 0 : snd.vol; },
      move: (dy) => setVol(v0 - dy / 110),
      tap: () => toggleMute(),
      ctx: () => toggleScrubSnd(),
      wheel: (d) => setVol((sndMuted() ? 0 : snd.vol) + d * 0.05),
    });
    paintSnd(false);
  }

  // ---- host marks -------------------------------------------------------------------------------
  // A host's own marks on the shared timeline (Coreline's notes with a frame or a frame range), set with
  // setHostMarks([{ id, t, tEnd?, label?, lane?, color? }]) at any time (kept across open / close). t / tEnd: seconds —
  // the clip's own time when `lane` names a layer (its asset id: the mark follows the clip's offset, hidden with it),
  // else the shared timeline's. Drawn in a band of their own above the track (Sight's ticks stay in the track); each
  // target is >= 44 px wide and tall, and marks closer than that merge into one button with a count. A tap seeks to the
  // group's earliest mark (paused) and calls host.onHostMark(marks) with the host's own objects, earliest first.
  let hostMarks = [];
  function setHostMarks(list){
    hostMarks = [];
    for (const m of Array.isArray(list) ? list : []){
      const t = Number(m?.t);
      if (!m || !Number.isFinite(t)) continue;
      const e = Number(m.tEnd);
      const okColor = typeof m.color === "string" && !/[;{}<>"'\\]/.test(m.color) && (globalThis.CSS?.supports?.("color", m.color) ?? /^#[0-9a-f]{3,8}$/i.test(m.color));
      hostMarks.push({ m, t, tEnd: Number.isFinite(e) && e > t ? e : null, lane: m.lane ?? null,
        label: m.label != null ? String(m.label) : "", color: okColor ? m.color : "" });
    }
    if (C) paintHostMarks();
  }
  const FINGER = 44;
  function paintHostMarks(){
    const box = C?.el.querySelector(".cmp-hmks");
    if (!box) return;
    const W = C.el.querySelector(".cmp-track").clientWidth;
    const [lo, hi] = range(), span = hi - lo;
    const items = [];
    if (span > 0 && W > 0 && vids().length) for (const h of hostMarks){
      let off = 0, color = h.color;
      if (h.lane != null){
        const l = C.layers.find((x) => String(x.id) === String(h.lane)); // (a host's ids may be numbers)
        if (!l || !l.vis || !isVideo(l.a)) continue;
        off = l.start / C.fps; color = color || l.color;
      }
      const a = off + h.t, b = off + (h.tEnd ?? h.t);
      if (b < lo - 1e-6 || a > hi + 1e-6) continue;
      const x0 = (clamp(a, lo, hi) - lo) / span * W, x1 = (clamp(b, lo, hi) - lo) / span * W;
      // the finger's target: ± 22 px about the mark's start (a range's bar is drawn on its own, so marks inside a
      // range stay reachable)
      items.push({ h, T: a, x0, x1, color, g0: x0 - FINGER / 2, g1: x0 + FINGER / 2 });
    }
    items.sort((p, q) => p.g0 - q.g0 || p.T - q.T);
    const groups = [];
    for (const it of items){
      const g = groups[groups.length - 1];
      if (g && it.g0 < g.g1){ g.items.push(it); g.g1 = Math.max(g.g1, it.g1); }
      else groups.push({ items: [it], g0: it.g0, g1: it.g1 });
    }
    C.hmGroups = groups;
    box.hidden = !groups.length;
    C.el.querySelector(".cmp-tl").classList.toggle("hm", !!groups.length);
    box.innerHTML = groups.map((g, i) => {
      g.items.sort((p, q) => p.T - q.T);
      // kept inside the band (a mark at the very start / end of the timeline)
      const w = Math.min(g.g1 - g.g0, W), left = clamp(g.g0, 0, W - w);
      const mk = (it) => (it.color ? ";--mk:" + esc(it.color) : "");
      const pins = g.items.map((it) => (it.x1 - it.x0 >= 2 ? `<i class="rng" style="left:${(it.x0 - left).toFixed(1)}px;width:${(it.x1 - it.x0).toFixed(1)}px${mk(it)}"></i>` : "")
        + `<i class="pin" style="left:${(it.x0 - left).toFixed(1)}px${mk(it)}"></i>`).join("");
      const name = (it) => (it.h.label || it.h.m.id || "") + " — " + fmtT(it.h.t, C.fps);
      const title = g.items.length > 1
        ? T("compare.hmark.many", { n: g.items.length, list: g.items.map(name).join("\n") })
        : T("compare.hmark.one", { label: g.items[0].h.label || String(g.items[0].h.m.id ?? ""), time: fmtT(g.items[0].h.t, C.fps) });
      return `<button type="button" class="cmp-hmk" data-g="${i}" style="left:${left.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(title)}" aria-label="${esc(title)}">${pins}${g.items.length > 1 ? `<b>${g.items.length}</b>` : ""}</button>`;
    }).join("");
  }
  function hostMarkTap(i){
    const g = C?.hmGroups?.[i];
    if (!g) return;
    const first = g.items[0].h;
    const fl = first.lane != null ? C.layers.find((x) => String(x.id) === String(first.lane)) : null;
    if (fl) seekLayer(fl.id, first.t);
    else {
      dropClick();
      const [lo, hi] = range();
      C.playing = false;
      C.T = hi > lo ? clamp(first.t, lo, hi - 1e-3) : first.t;
      C.syncNow = true;
      C.focusDirty = true;
      paintTime();
    }
    try { host.onHostMark?.(g.items.map((it) => it.h.m)); } catch (e) { console.warn("Sight: onHostMark", e); }
  }

  // ---- open / close ----------------------------------------------------------------------------
  // session (optional): a comparison stored with a note — {ids, ref, sel, layout, blend, dir, starts: {id: frames}} (`ref` is ignored).
  // opts.layout: the layout to open in (the library's one Sequence / Compare button opens stills as Tiles); like a
  // note's look it is not saved as the preference unless changed here.
  async function open(ids, focusId, session, opts = {}){
    let assets = await resolve(ids);
    if (assets.length < 1) return false;
    if (session && assets.length < 2) return false; // a stored comparison with one file left is no comparison
    // Over the limit (CMP_LIMIT): the file it opens on first, then the rest in order, as many as fit.
    const f0 = assets.find((a) => a.id === focusId);
    if (f0 && !session) assets = [f0, ...assets.filter((a) => a !== f0)];
    const fit = Math.max(Math.min(2, assets.length), cmpFit(assets)); // (two always: one layer is no comparison)
    const cut = assets.length - fit;
    if (cut) assets = assets.slice(0, fit);
    if (C) close();
    const el = document.createElement("div");
    el.className = "cmp";
    // The right end of the bar is the lightbox's, in the same order and spacing (mode ▾, notes, eye, annotate, mirror, flip,
    // guides, ◱, ?, ✕), so switching Single / Sequence / Compare leaves every icon where it was. ◱ (the lightbox's mask)
    // has no meaning here: it stays as a disabled place-holder (hidden with a host that has no mode menu, like ⧉ is shown).
    el.innerHTML = `
      <div class="cmp-bar">
        <button class="btn ghost cmp-libb" data-a="lib" type="button" style="width:40px;padding:0" title="${ea("compare.lib.title")}" aria-label="${ea("compare.lib.aria")}" hidden>◧</button>
        <b>${ea("compare.title")}</b>
        <div class="cmp-dd" data-dd="layout"><button type="button" class="cmp-b cmp-ddb" aria-haspopup="menu" aria-expanded="false"></button><div class="cmp-ddpop" role="menu" hidden></div></div>
        <div class="cmp-dd" data-dd="swipe"><button type="button" class="cmp-b cmp-ddb" data-a="swipe" aria-haspopup="menu" aria-expanded="false" title="${ea("compare.swipe.title")}" aria-label="${ea("compare.swipe")}"></button><div class="cmp-ddpop" role="menu" hidden></div></div>
        <button type="button" class="cmp-b cmp-ib" data-a="flip" title="${ea("compare.flip.title")}" aria-label="${ea("compare.flip")}">${ICON.cycle}</button>
        <button type="button" class="cmp-b cmp-ib" data-a="thru" title="${ea("compare.thru.title")}" aria-label="${ea("compare.thru")}">${ICON.thru}</button>
        <button type="button" class="cmp-b cmp-ib" data-a="blend"></button>
        <span class="cmp-hint"></span>
        <div class="vm-anchor cmp-modes" hidden></div>
        <button class="btn ghost an-btn cmp-notesb" type="button" style="width:40px;padding:0" title="${ea("compare.notes.title")}" aria-label="${ea("compare.notes.aria")}" hidden><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/></svg><span class="an-badge" hidden></span></button>
        <button class="btn ghost cmp-eyeb" type="button" style="width:40px;padding:0" aria-label="${ea("compare.eye.aria")}" hidden></button>
        <button class="btn ghost cmp-lbtn on" data-a="close" type="button" style="width:40px;padding:0" title="${ea("compare.leave.title")}" aria-label="${ea("compare.leave.aria")}" aria-pressed="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="3" y="5" width="11" height="14" rx="1.5"/><path d="M14 8h5.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5H14"/><path d="M14 3v18" stroke-dasharray="2 2"/></svg></button>
        <button class="btn ghost an-btn cmp-annb" data-a="annot" type="button" style="width:40px;padding:0" title="${ea("compare.annot.title")}" aria-label="${ea("compare.annot.aria")}"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l1-4.5L16 4.5a2.1 2.1 0 0 1 3 3L8 18.5z"/><path d="M14 20h6"/></svg></button>
        <button class="btn ghost" id="mirBtn" type="button" style="width:40px;padding:0" title="${ea("compare.mirror.title")}" aria-label="${ea("compare.mirror.aria")}"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="M8 7 3 17h5z"/><path d="M16 7l5 10h-5z"/></svg></button>
        <button class="btn ghost" id="mirVBtn" type="button" style="width:40px;padding:0" title="${ea("compare.flipV.title")}" aria-label="${ea("compare.flipV.aria")}"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h18"/><path d="M7 8 17 3v5z"/><path d="M7 16l10 5v-5z"/></svg></button>
        <span class="gd-anchor">
          <button class="btn ghost" id="guidesBtn" type="button" style="width:40px;padding:0" title="${ea("compare.guides.title")}" aria-label="${ea("compare.guides.aria")}" aria-haspopup="menu" aria-expanded="false" aria-controls="guidesPop"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 3v18M3 4h18"/><path d="M4 8h2.2M4 12h2.2M4 16h2.2M8 4v2.2M12 4v2.2M16 4v2.2M20 4v2.2"/><path d="M12 8v12M8 14h12" stroke-dasharray="1.6 2.2"/></svg></button>
          <div class="top-pop gd-pop" id="guidesPop" hidden role="menu"></div>
        </span>
        <button class="btn ghost cmp-maskb" type="button" style="width:40px;padding:0" disabled tabindex="-1" aria-hidden="true" title="${ea("compare.mask.title")}">◱</button>
        <button class="btn ghost cmp-helpb" data-a="help" type="button" style="width:40px;padding:0" title="${ea("compare.helpBtn.title")}" aria-label="${ea("compare.helpBtn.aria")}">?</button>
        <button class="btn ghost" data-a="close" type="button" style="width:40px;padding:0" title="${ea("compare.close.title")}" aria-label="${ea("compare.close.aria")}">✕</button>
      </div>
      <div class="cmp-stage"></div>
      <div class="cmp-foot">
        <div class="v3d-panel cmp-lpan" hidden><div class="cmp-layers"></div></div>
        <div class="cmp-tl novid">
          <button type="button" class="tl-ib cmp-lpb" data-a="lpan" title="${ea("compare.layers.title")}" aria-label="${ea("compare.layers.aria")}" aria-expanded="false">${ICON.layers}</button>
          <button type="button" class="tl-fps" data-a="rate"></button>
          <span class="cmp-time tl-time"></span>
          <div class="cmp-trk"><div class="cmp-hmks" hidden></div><div class="cmp-track tline"><div class="cmp-spans"></div><div class="cmp-mks"></div><i class="cmp-head tl-head"></i></div></div>
          <span class="cmp-snd" data-a="vol"><button type="button" class="tl-ib cmp-sndb"></button><span class="cmp-vpop" hidden><i></i><b></b></span></span>
          <button type="button" class="tl-ib" data-a="loop"></button>
        </div>
      </div>
      <div class="cmp-menu" hidden></div>
      <div class="cmp-toast"></div>`;
    // host.container (an element): the compare fills it (position: absolute; inset: 0), so the host keeps its own top
    // bar around it; without one it is the fixed overlay over the whole window (Sight).
    const mount = host.container || document.body;
    if (host.container) el.classList.add("cmp-in");
    // Bar buttons a host does not back: ✎ without onAnnotButton, ? without showHelp, the guides with guides: false.
    el.querySelector(".cmp-annb").hidden = !host.onAnnotButton;
    el.querySelector(".cmp-helpb").hidden = !host.showHelp;
    el.querySelector(".cmp-libb").hidden = !host.toggleLib; // (the library beside the viewer: Sight's Tab)
    el.querySelector(".cmp-libb").classList.toggle("on", !!host.libOn?.());
    el.querySelector(".gd-anchor").hidden = host.guides === false;
    // A host with the mode menu (paintModes: Single / Sequence / Compare) leaves the comparison from there; the ⧉ button
    // is only for a host without one.
    el.querySelector(".cmp-lbtn").hidden = !!host.paintModes;
    el.querySelector(".cmp-maskb").hidden = !host.paintModes;
    mount.appendChild(el);
    window.sightTrackBarH?.(el, el.querySelector(".cmp-bar")); // (--bar-h: the annotate toolbar sits under the zoomed bar)
    C = {
      el, stage: el.querySelector(".cmp-stage"), layers: [], sel: null, sound: null, splits: [],
      view: { zoom: 1, cx: 0.5, cy: 0.5 }, T: 0, playing: false, last: 0, fps: 25, fpsKnown: false, rate: 1, raf: 0,
      candidates: [], built: "", viewWrap: null, viewMedia: null, viewLayer: null, snaps: {}, focusDirty: true, // post the split windows on the first tick, paused or not
    };
    C.cacheTimer = setInterval(pollCaches, 500);
    host.onOpen?.(el); // (the annotator mounts on the overlay before the first rebuild reports a viewer)
    assets.forEach((a) => addLayer(a));
    const focus = C.layers.find((l) => l.a.id === focusId) || C.layers[0];
    C.sel = focus.a.id; C.sound = focus.a.id;
    snd = loadSound(); // (the lightbox's sound button may have changed it)
    // A fresh compare puts the file it was opened from first: it sets the frame and is the top of a Stack, so the picture you came from stays what you see. A note's session
    // keeps its stored order (an old note's `ref` is ignored: the order is what the user arranged).
    if (!session) C.layers = [focus, ...C.layers.filter((l) => l !== focus)];
    const lay0 = !session && readLayout(opts.layout);
    if (lay0){ C.pBase = { ...P }; C.userSet = new Set(); P = { ...P, layout: lay0.layout }; if (lay0.swipe != null) P.swipe = lay0.swipe; }
    if (session){
      C.pBase = { ...P }; C.userSet = new Set();
      if (layer(session.sel)) C.sel = C.sound = session.sel;
      for (const l of C.layers){ const f = Number(session.starts?.[l.id]); if (Number.isFinite(f)) l.start = Math.round(f); }
      const lay = readLayout(session.layout);
      if (lay){ P = { ...P, layout: lay.layout }; if (lay.swipe != null) P.swipe = lay.swipe; }
      if (session.blend === "over" || session.blend === "difference") P = { ...P, blend: session.blend };
      if (session.dir === "x" || session.dir === "y") P = { ...P, dir: session.dir };
    }
    bindUi();
    {
      const a = document.activeElement;
      if (a && a !== document.body && !el.contains(a) && a.matches?.("input, textarea, select")) a.blur();
    }
    build();
    ensureScrubs();
    requestAnimationFrame(() => el.classList.add("on"));
    C.raf = requestAnimationFrame(tick);
    C.fpsReady = loadFps();
    loadCandidates(focus.a.id);
    // The panel opening / closing (annotating) or anything else that resizes the stage re-places the media.
    // (and the layers panel's height cap: the stage's own height, so a short window never puts it over the bar)
    C.ro = new ResizeObserver(() => { if (C) C.el.style.setProperty("--cmp-stage-h", C.stage.clientHeight + "px"); place(); paintHostMarks(); });
    C.ro.observe(C.stage);
    C.ro.observe(el.querySelector(".cmp-track")); // (host marks merge by px: a narrower track merges more)
    if (mount !== document.body) C.ro.observe(mount); // (a host's container resized: the stage follows it)
    if (cut) setTimeout(() => { if (C?.el === el) toast(T("compare.msg.limit", { n: fit, total: fit + cut }), 4000); }, 300);
    return true;
  }
  async function resolve(ids){
    const out = [];
    for (const id of ids){
      let a = null;
      try { a = await host.assetById?.(id); } catch { a = null; } // (a host's assetById may answer a promise)
      if (!a && host.api){ try { a = await host.api(`/api/assets/${id}`); } catch { a = null; } }
      if (comparable(a) && !out.some((x) => x.id === a.id)) out.push(a);
    }
    return out;
  }
  // Files dropped on an open comparison (the library beside it): new layers at the end, as many as CMP_LIMIT allows.
  // Answers { added, cut } (cut: comparable files left out by the limit).
  async function add(ids){
    if (!C) return { added: 0, cut: 0 };
    const c0 = C;
    const list = (await resolve(ids)).filter((a) => !C?.layers.some((l) => l.id === a.id));
    if (C !== c0 || !list.length) return { added: 0, cut: 0 };
    const fit = cmpFit(list, C.layers.map((l) => l.a));
    list.slice(0, fit).forEach((a) => addLayer(a));
    if (fit){ resetSplits(); retune(); ensureScrubs(); loadFps(); }
    const cut = list.length - fit;
    if (cut) toast(T("compare.msg.limit", { n: C.layers.length, total: C.layers.length + cut }), 4000);
    else toast(T("compare.msg.added", { n: fit }));
    return { added: fit, cut };
  }
  function close(){
    if (!C) return;
    cancelAnimationFrame(C.raf); // before onClose bumps the cache generation, so this tick cannot post the new one
    C.raf = 0;
    clearInterval(C.cacheTimer);
    // A drag registers window listeners that finish it. Drop them before C goes away, or the
    // release after a mid-drag close keeps the detached compare, and the next drag's listener leaks.
    C.input?.destroy(); // (ends a picture drag, forgets fingers still down: they never send a pointerup here)
    C.dropScrubListeners?.();
    C.scrub = null;
    sa?.scrubAudioStop();
    closeDd();
    host.onClose?.();
    C.ro?.disconnect();
    if (C.pBase) P = prefsToSave();
    if (C.onResize) window.removeEventListener("resize", C.onResize);
    for (const l of C.layers){ dropScrub(l); for (const m of l.media) releaseMedia(m); }
    C.el.remove();
    C = null;
  }
  function releaseMedia(m){
    if (m.tagName === "VIDEO"){ try { m.pause(); m.removeAttribute("src"); m.load(); } catch {} }
  }
  function addLayer(a){
    const used = new Set(C.layers.map((l) => l.color));
    const color = COLORS.find((c) => !used.has(c)) || COLORS[C.layers.length % COLORS.length];
    C.layers.push({ a, id: a.id, color, vis: true, start: 0, media: [], dur: isVideo(a) ? a.duration || 0 : 0, nw: a.width || 0, nh: a.height || 0, turn: host.loadTurn?.(a.id) || { rot: 0, mir: false, mirV: false } });
  }
  async function loadFps(){
    const v = C.layers.find((l) => isVideo(l.a));
    if (!v) return;
    try {
      const f = await host.store.fps(v.a); // (the video viewer's: the file's info rows)
      if (C && f > 0){ C.fps = f; C.fpsKnown = true; }
    } catch {}
    paintHostMarks(); // (lane marks sit at the lane's offset in frames / fps)
    paintTime();
    paintRateBtn();
  }
  // Versions of the focused asset that are not in the compare yet — the "+ Add" menu.
  async function loadCandidates(id){
    let list = [];
    try { list = (await host.versionsOf?.(id)) || []; } catch {}
    if (!C) return;
    C.candidates = list.filter(comparable);
    paintLayers();
  }

  // ---- layout ----------------------------------------------------------------------------------
  const visible = () => C.layers.filter((l) => l.vis);
  // The first visible chip: its picture sets the frame every layer is fitted to.
  const frameLayer = () => visible()[0] || C.layers[0];
  function resetSplits(){
    const n = visible().length;
    C.splits = Array.from({ length: Math.max(0, n - 1) }, (_, i) => (i + 1) / n);
  }
  function mkMedia(l, primary){
    const a = l.a;
    let m;
    if (isVideo(a)){
      m = document.createElement("video");
      m.preload = "auto";
      m.playsInline = true;
      m.muted = !(primary && C.sound === l.id) || sndMuted();
      try { m.volume = snd.vol; } catch {}
      m.loop = false;
      m.src = host.mediaSrc(a);
      m.addEventListener("loadedmetadata", () => {
        if (!C) return;
        C.focusDirty = true;
        if (primary){ l.nw = m.videoWidth || l.nw; l.nh = m.videoHeight || l.nh; if (Number.isFinite(m.duration)) l.dur = m.duration; }
        place(); paintTimeline();
      });
      // No picture from the file itself (a codec the browser cannot decode): play the server's copy.
      let asked = false;
      const fallback = async () => {
        if (asked || !C || !host.store.convertForPlayback) return; // (a store without playback copies: the file as it is)
        asked = true;
        const res = await host.store.convertForPlayback(a.id, null, () => !!C);
        if (res.ok && C) m.src = host.store.mediaUrl(a.id, { copy: true });
      };
      m.addEventListener("error", () => { if (m.getAttribute("src")) fallback(); });
      m.addEventListener("loadedmetadata", () => { if (!m.videoWidth) fallback(); });
      m.addEventListener("seeked", () => {
        pumpTime(m);
        if (m._primary && m._want == null && !m.seeking) settleScrub(m._layer, m);
      });
    } else {
      m = document.createElement("img");
      m.decoding = "async";
      m.src = host.mediaSrc(a);
      m.addEventListener("load", () => { if (!C) return; if (primary){ l.nw = m.naturalWidth || l.nw; l.nh = m.naturalHeight || l.nh; } place(); });
    }
    m.className = "cmp-m";
    m.draggable = false;
    m._layer = l;
    m._primary = primary;
    l.media.push(m);
    return m;
  }
  // One seek in flight per element. A drag that moves again before "seeked" keeps the latest time
  // and sends it when the seek lands — it never restarts a seek, so the last painted frame stays.
  function pumpTime(m){
    if (!m || m._want == null || m.seeking || m.readyState < 1) return;
    const t = m._want;
    m._want = null;
    m._seekGen = m._wantGen;
    if (Math.abs(m.currentTime - t) > 0.001) m.currentTime = t;
    else if (m.classList.contains("cmp-scrub")) revealScrub(m);
    else if (m._primary) settleScrub(m._layer, m);
  }
  function wantTime(m, t, gen){
    const dur = m.duration;
    if (Number.isFinite(dur)) t = Math.min(Math.max(0, dur - 1e-3), Math.max(0, t));
    else t = Math.max(0, t);
    m._want = t;
    if (gen != null) m._wantGen = gen;
    pumpTime(m);
  }
  function revealScrub(v){
    if (!C?.scrub || v.seeking || v._want != null || v._seekGen !== C.scrubGen) return;
    v.hidden = false;
  }
  // Where this clip sits on the shared playhead: frame 0 before it starts, its last frame after it
  // ends, otherwise the playhead itself.
  function clipLocal(l){
    const local = C.T - l.start / C.fps;
    if (local < -1e-4) return 0;
    if (l.dur && local >= l.dur) return Math.max(0, l.dur - 1e-3);
    return local;
  }
  // True when the element is on the shared playhead (the 0.1 frame syncVideos adds is the same point).
  // Outside the span, the release parks on the same edge wantTime will clamp to, not the raw playhead.
  function atPlayhead(l, m){
    const tol = 0.5 / C.fps;
    const local = C.T - l.start / C.fps;
    const inside = local >= -1e-4 && (!l.dur || local < l.dur);
    if (inside){
      return Math.abs(m.currentTime - local) <= tol || Math.abs(m.currentTime - (local + 0.1 / C.fps)) <= tol;
    }
    let edge = clipLocal(l) + 0.1 / C.fps;
    const dur = m.duration;
    if (Number.isFinite(dur)) edge = Math.min(Math.max(0, dur - 1e-3), Math.max(0, edge));
    return Math.abs(m.currentTime - edge) <= tol;
  }
  // The proxy stays up until the full file has presented the frame the drag ended on.
  // A seek that was already in flight (queued before the proxy existed) must not count:
  // its "seeked" is an older frame, and hiding on it uncovers that frame for the real seek.
  function settleScrub(l, m){
    const sc = l?.scrub;
    if (!C || C.scrub || !sc || sc.hidden || sc._settle || l.br) return; // (a fast start hands over itself)
    if (m.seeking || m._want != null || !atPlayhead(l, m)) return;
    // A newer drag bumps the token, so this hand-off cannot hide the proxy the next drag is showing.
    const token = ++sc._settleToken;
    const armed = m.currentTime;
    sc._settle = true;
    let done = false;
    const hide = () => {
      if (done) return;
      done = true;
      if (sc._settleToken !== token) return;
      sc._settle = false;
      if (!C || C.scrub || m.seeking || m._want != null) return;
      // Playback may have moved a few frames. A paused jump to a different frame is another seek.
      const jumped = Math.abs(m.currentTime - armed) > Math.max(0.35, 8 / C.fps);
      if (jumped && m.paused) return;
      sc.hidden = true;
      releaseScrubDecoder(sc);
    };
    if (m.requestVideoFrameCallback) m.requestVideoFrameCallback(hide);
    setTimeout(hide, 250);
  }
  // Pointer-up: every clip remembers the release time, even if a seek is already in flight.
  // The playing path used to drop that time while `seeking`, then treat the old "seeked" as the hand-off.
  function queueRelease(){
    if (!C) return;
    for (const l of C.layers){
      // A hidden clip stays where it was. Seeking it here holds the visible ones on that seek,
      // and a decoder under display:none is a decoder the clips on screen do not get.
      if (!isVideo(l.a) || !l.vis) continue;
      // Before this clip: frame 0. Past it: the last frame. The drag already showed that edge.
      const want = clipLocal(l) + 0.1 / C.fps;
      for (const m of l.media){
        if (m.tagName !== "VIDEO" || m.readyState < 1 || m.error) continue;
        wantTime(m, want);
      }
    }
  }
  function dropScrub(l){
    const v = l?.scrub;
    if (!v) return;
    try { v.pause(); v.removeAttribute("src"); v.load(); } catch {}
    v.remove();
    l.scrub = null;
  }
  function mountScrubs(){
    if (!C) return;
    for (const l of C.layers){
      const sc = l.scrub;
      if (!sc) continue;
      const host = l.media.find((m) => m.tagName === "VIDEO" && m._primary);
      if (!host?.parentElement){ sc.remove(); continue; }
      if (sc.previousElementSibling !== host) host.after(sc);
    }
  }
  // A short-GOP proxy per clip, asked as soon as the compare opens (the server encodes a few at once).
  // Clips under 3 s seek from their own keyframes, as in the viewer.
  function ensureScrubs(){
    if (!C || !host.store.convertForPlayback || !host.store.video?.scrubUrl) return; // (no scrub copies: a drag seeks the files)
    for (const l of C.layers){
      if (!isVideo(l.a) || l.scrubAsked) continue;
      const known = l.a.duration || l.dur || 0;
      if (known > 0 && known < 3) continue;
      l.scrubAsked = true;
      const id = l.id;
      host.store.convertForPlayback(id, null, () => !!C && C.layers.some((x) => x.id === id), "scrub").then((res) => {
        if (!res.ok || !C) return;
        const layer = C.layers.find((x) => x.id === id);
        if (!layer || layer.scrub) return;
        const v = document.createElement("video");
        v.className = "cmp-m cmp-scrub";
        v.muted = true; v.playsInline = true; v.preload = "auto"; v.hidden = true;
        v.draggable = false;
        v._layer = layer;
        // No src yet. A hidden proxy that is already decoding holds a hardware decoder, and Windows
        // then stops painting one of the clips that are actually on screen (or fails that seek).
        v.addEventListener("seeked", () => { pumpTime(v); revealScrub(v); });
        v.addEventListener("error", () => {
          if (!v.getAttribute("src")) return; // dropping the decoder fires error too
          v.hidden = true;
          releaseScrubDecoder(v);
          if (layer.scrub === v) layer.scrub = null;
        });
        layer.scrubReady = true;
        layer.scrub = v;
        mountScrubs();
        place();
        if (C.scrub) armScrubs();
      });
    }
  }
  // Point the proxies at their files. Called when a drag starts (and when a copy finishes mid-drag).
  function armScrubs(){
    if (!C) return;
    for (const l of C.layers){
      const v = l.scrub;
      // A hidden layer is not on screen: giving its proxy a src keeps a hardware decoder for nothing.
      if (!v || !l.vis || !l.scrubReady || v.getAttribute("src")) continue;
      v.src = host.store.video.scrubUrl(l.id);
    }
  }
  // Playback needs those decoders. The proxy is no longer the picture: hide it first, then drop
  // its src. Clearing src alone leaves it on top (z-index 2) with no frame, covering the file.
  function releaseScrubDecoder(v){
    if (!v) return;
    v.hidden = true;
    v._want = null;
    if (!v.getAttribute("src")) return;
    try { v.pause(); v.removeAttribute("src"); v.load(); } catch {}
  }
  // What forces a new stage skeleton: the layout, whether Swipe is on, and the chip order. Visibility and
  // Over / Difference are painted onto that skeleton (applyLook) — they do not reload a clip.
  const structureKey = () => P.layout + ":" + (P.swipe ? 1 : 0) + ":" + C.layers.map((l) => l.id).join(",");
  const q = (root, sel, id) => root?.querySelector(`${sel}[data-id="${CSS.escape(String(id))}"]`) || null;
  // The layer's picture element, made once. Taken out of the stage and put back: its decoder and frame stay.
  function ensurePrimary(l){
    const m = l.media.find((x) => x._primary);
    if (m){ m.remove(); return m; }
    return mkMedia(l, true);
  }
  // Layout, Swipe or the chip order changed: a new skeleton. Every layer is mounted, hidden ones included,
  // so the next hide / show only toggles a class. Media nodes are moved, not recreated.
  function build(){
    for (const l of C.layers){
      // A fast start ends here: the copy is unmounted below, and a target queued for the parked full file is
      // dropped (the next tick seeks or bridges it again from the clock).
      // The copy stays up, paused on its frame (the full file is parked ahead, a frame the clock has not reached);
      // brJumped makes the next tick start a new bridge on it or hide it — never leave it frozen over a running clock.
      if (l.br){ endBridge(l, false); l.brJumped = true; for (const m of l.media) m._want = null; }
      if (l.scrub?.isConnected) l.scrub.remove();
    }
    const st = C.stage;
    const curs = [...st.classList].filter((c) => c.startsWith("cur-"));
    st.innerHTML = "";
    // (prefixed: a bare "row" is the sidebar's menu-row class, whose fixed height flattened the Row layout to nothing)
    st.className = "cmp-stage lay-" + P.layout + curs.map((c) => " " + c).join(""); // (cursors.js keeps its classes)
    setCursor(st, "base", vids().length ? null : "grab"); // pictures only: a left drag pans
    host.paintModes?.(C.el.querySelector(".cmp-modes"), C.layers.map((l) => l.a)); // (the mode menu: Single / Sequence / Compare)
    setCursor(st, "hover", null); // (the splits are rebuilt: the next pointer move finds one again)
    const name = (l) => `<i style="background:${l.color}"></i>${esc(l.a.name)}`;
    if (stacked()){
      // One stack, the last chip at the bottom and the first on top, each layer on its own level (as Open RV) —
      // the same DOM order with Swipe on or off. Over: a layer covers the ones below it (opaque unless See-through).
      // Difference: each layer is blended with everything below it, the bottom one plain — the difference of the
      // whole visible stack; hiding a layer takes it out. Swipe cuts layers, it does not change the stack: like an
      // RV wipe, layer i keeps only the part of the view before its split line, so region i shows layer i over
      // everything below it, and the bottom layer is never cut. The first (top) visible layer sets the frame.
      // Which layer is bottom / cut / blended is applyLook's (hiding a layer changes it without a rebuild).
      const box = document.createElement("div");
      box.className = "cmp-box" + (P.thru ? " thru" : "");
      const stack = document.createElement("div");
      stack.className = "cmp-stack"; // blend stays inside here; each layer's drawings live in `.cmp-ly` so Swipe clips them
      box.appendChild(stack);
      st.appendChild(box);
      for (const l of [...C.layers].reverse()){
        const w = document.createElement("div");
        w.className = "cmp-ly";
        w.dataset.id = l.id;
        w.appendChild(ensurePrimary(l));
        stack.appendChild(w);
        const lb = document.createElement("div");
        lb.className = "cmp-lbl";
        lb.dataset.id = l.id;
        lb.innerHTML = name(l);
        box.appendChild(lb);
      }
    } else {
      // (no blend in cells: Over / Difference are Stack options)
      for (const l of C.layers){
        const cell = document.createElement("div");
        cell.className = "cmp-cell";
        cell.dataset.id = l.id;
        const w = document.createElement("div");
        w.className = "cmp-ly";
        w.dataset.id = l.id;
        w.appendChild(ensurePrimary(l));
        cell.appendChild(w);
        const lb = document.createElement("div");
        lb.className = "cmp-lbl";
        lb.innerHTML = name(l);
        cell.appendChild(lb);
        st.appendChild(cell);
      }
    }
    C.built = structureKey();
    // The surface node changed: the annotator must bind the new one (a later retune with the same node does not).
    C.viewWrap = null; C.viewMedia = null; C.viewLayer = null;
    mountScrubs();
    applyLook();
    C.syncNow = true;
    place();
    paintAll();
    reportView();
  }
  // Hide / show, Over / Difference, labels, swipe regions and the tile grid — on the skeleton build() left.
  // A hidden layer keeps its element (class off); showing it does not decode the file again.
  function applyLook(){
    const vis = visible(), diff = diffOn();
    const box = C.stage.querySelector(".cmp-box");
    if (stacked() && box){
      // The bottom is the last visible chip: never cut, never blended. Every other visible layer is blended in
      // Difference, and with Swipe cut at its split line (data-i = its region, place() sets the clip-path).
      const sw = !!P.swipe, idx = new Map(vis.map((l, i) => [l.id, i])), n = vis.length;
      for (const l of C.layers){
        const w = q(box, ".cmp-ly", l.id);
        if (!w) continue;
        const i = idx.get(l.id), on = i != null, bottom = on && i === n - 1;
        w.classList.toggle("off", !on);
        w.classList.toggle("base", bottom);
        w.style.mixBlendMode = diff && on && !bottom ? "difference" : "";
        if (sw && on && !bottom) w.dataset.i = String(i);
        else { delete w.dataset.i; w.style.clipPath = ""; }
      }
      // Names. Swipe: one per region (place() lays them out). Off: top layer first — Over shows only the one on
      // top (the one you see), Difference every visible one.
      let j = 0;
      for (const l of C.layers){
        const lb = q(box, ".cmp-lbl", l.id);
        if (!lb) continue;
        const i = idx.get(l.id);
        if (sw){
          lb.classList.toggle("off", i == null);
          if (i == null) delete lb.dataset.i; else lb.dataset.i = String(i);
        }
      }
      if (!sw){
        for (const l of C.layers) q(box, ".cmp-lbl", l.id)?.classList.add("off");
        for (const l of vis){
          const lb = q(box, ".cmp-lbl", l.id);
          if (!lb || !(diff || l === vis[0])) continue;
          lb.classList.remove("off");
          lb.style.top = `${10 + j * 26}px`;
          j++;
        }
        box.querySelectorAll(".cmp-split").forEach((h) => h.remove());
        return;
      }
      const need = Math.max(0, vis.length - 1);
      if (C.splits.length !== need) resetSplits();
      const handles = [...box.querySelectorAll(".cmp-split")];
      while (handles.length > need) handles.pop().remove();
      while (handles.length < need){
        const h = document.createElement("div");
        h.className = "cmp-split";
        h.innerHTML = "<b></b>";
        box.appendChild(h);
        handles.push(h);
      }
      handles.forEach((h, i) => { h.dataset.k = String(i); });
    } else {
      const n = Math.max(1, vis.length);
      let cols = n, rows = 1;
      if (P.layout === "col"){ cols = 1; rows = n; }
      else if (P.layout === "grid"){ cols = Math.ceil(Math.sqrt(n)); rows = Math.ceil(n / cols); }
      C.stage.style.setProperty("--cols", cols);
      C.stage.style.setProperty("--rows", rows);
      for (const l of C.layers){
        const cell = q(C.stage, ".cmp-cell", l.id);
        if (!cell) continue;
        cell.classList.toggle("off", !l.vis);
        cell.classList.toggle("sel", l.id === C.sel);
      }
    }
  }
  // Visibility or blend changed, or the skeleton is stale (layout, Swipe, order, a layer added or removed).
  function retune(){
    if (!C) return;
    if (C.built !== structureKey()){ build(); return; }
    applyLook();
    place();
    paintAll();
    reportView();
  }
  // The selected layer's viewer for the annotator: wrap is the pointer surface (Stack: the box, tiles: the
  // cell); layerHost is that layer's `.cmp-ly`, so the drawings sit inside the swipe clip-path. Geometry is
  // object-fit: contain inside the media element's box. The same wrap + media + layerHost is not reported
  // again: hiding another layer or switching Over / Difference must not rebuild it.
  function reportView(){
    if (!host.onView) return;
    const l = layer(C.sel);
    let wrap = null, media = null, layerHost = null;
    if (l && l.vis){
      if (stacked()){
        wrap = C.stage.querySelector(".cmp-box");
        media = l.media.find((m) => m._primary && wrap?.contains(m)) || null;
        layerHost = wrap ? q(wrap, ".cmp-ly", l.id) : null;
      } else {
        wrap = q(C.stage, ".cmp-cell", l.id);
        media = l.media.find((m) => m._primary && wrap?.contains(m)) || null;
        layerHost = wrap ? q(wrap, ".cmp-ly", l.id) : null;
      }
    }
    paintViewBtns(!!(wrap && media));
    if (wrap === C.viewWrap && media === C.viewMedia && layerHost === C.viewLayer) return;
    C.viewWrap = wrap;
    C.viewMedia = media;
    C.viewLayer = layerHost;
    if (!wrap || !media){ host.onView(null); paintViewBtns(false); paintMirBtns(); paintDraws(); return; } // (again: onView(null) stopped annotating)
    const geom = () => {
      const x = parseFloat(media.style.left) || 0, y = parseFloat(media.style.top) || 0;
      const w = parseFloat(media.style.width) || 1, h = parseFloat(media.style.height) || 1;
      const nw = l.nw || w, nh = l.nh || h, s = Math.min(w / nw, h / nh);
      const t = l.turn || { rot: 0, mir: false, mirV: false };
      const cx = x + w / 2, cy = y + h / 2;
      const turn = (!t.rot && !t.mir && !t.mirV) ? "" :
        `translate(${cx}px,${cy}px) rotate(${t.rot}deg) scale(${t.mir ? -1 : 1},${t.mirV ? -1 : 1}) translate(${-cx}px,${-cy}px) `;
      return { x0: x + (w - nw * s) / 2, y0: y + (h - nh * s) / 2, s, w: nw, h: nh, turn };
    };
    const unturn = (x, y) => {
      const t = l.turn || { rot: 0, mir: false, mirV: false };
      if (!t.rot && !t.mir && !t.mirV) return [x, y];
      const mx = parseFloat(media.style.left) || 0, my = parseFloat(media.style.top) || 0;
      const w = parseFloat(media.style.width) || 1, h = parseFloat(media.style.height) || 1;
      const cx = mx + w / 2, cy = my + h / 2, r = -t.rot * Math.PI / 180;
      const dx = x - cx, dy = y - cy;
      let ux = dx * Math.cos(r) - dy * Math.sin(r), uy = dx * Math.sin(r) + dy * Math.cos(r);
      if (t.mir) ux = -ux;
      if (t.mirV) uy = -uy;
      return [cx + ux, cy + uy];
    };
    host.onView({ asset: l.a, wrap, media, isVid: isVideo(l.a), geom, unturn, layerHost });
    paintMirBtns();
    paintDraws();
  }
  // Guides and ✎ need the selected layer on show (a hidden one has no picture to draw on): disabled, not hidden, so
  // the bar keeps its shape. (✎ stays live while annotating: it is how drawing is turned off.)
  function paintViewBtns(on){
    const gb = C.el.querySelector("#guidesBtn");
    if (gb) gb.disabled = !on; // (its menu: the host's guides close it on onView(null))
    const ab = C.el.querySelector(".cmp-annb");
    if (ab) ab.disabled = !on && !host.annotating?.();
  }
  // Positions every media element (shared zoom / pan, the frame layer's size) and the swipe regions.
  function place(){
    if (!C) return;
    const ref = frameLayer();
    const rw = ref.nw || 1600, rh = ref.nh || 900;
    const boxes = stacked() ? [...C.stage.querySelectorAll(".cmp-box")] : [...C.stage.querySelectorAll(".cmp-cell")];
    for (const box of boxes){
      const W = box.clientWidth, H = box.clientHeight;
      const s = Math.min(W / rw, H / rh) * C.view.zoom;
      const w = rw * s, h = rh * s;
      const x = W / 2 - C.view.cx * w, y = H / 2 - C.view.cy * h;
      for (const m of box.querySelectorAll(".cmp-m")){
        Object.assign(m.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px" });
        const t = m._layer?.turn || { rot: 0, mir: false, mirV: false };
        m.style.transformOrigin = "center center";
        m.style.transform = (t.rot || t.mir || t.mirV) ? `rotate(${t.rot}deg) scale(${t.mir ? -1 : 1},${t.mirV ? -1 : 1})` : "";
      }
    }
    host.onPlaced?.();
    if (swiping()){
      const box = boxes[0];
      if (box){
        const edges = [0, ...C.splits, 1], horiz = P.dir === "x";
        // An RV wipe: layer i keeps the view up to its split line (everything before it); what lies past the line
        // is the layers below.
        for (const w of box.querySelectorAll(".cmp-ly[data-i]")){
          const i = Number(w.dataset.i), b = (1 - edges[i + 1]) * 100;
          w.style.clipPath = horiz ? `inset(0 ${b}% 0 0)` : `inset(0 0 ${b}% 0)`;
        }
        for (const lb of box.querySelectorAll(".cmp-lbl:not(.off)")){
          const i = Number(lb.dataset.i);
          if (horiz){ lb.style.left = `calc(${edges[i] * 100}% + 10px)`; lb.style.top = "10px"; lb.style.maxWidth = `calc(${(edges[i + 1] - edges[i]) * 100}% - 20px)`; }
          else { lb.style.left = "10px"; lb.style.top = `calc(${edges[i] * 100}% + 10px)`; lb.style.maxWidth = ""; }
          lb.hidden = edges[i + 1] - edges[i] < 0.02;
        }
        for (const h of box.querySelectorAll(".cmp-split")){
          const p = C.splits[Number(h.dataset.k)] * 100;
          h.className = "cmp-split " + (horiz ? "x" : "y");
          h.style.left = horiz ? p + "%" : "0";
          h.style.top = horiz ? "0" : p + "%";
        }
      }
    }
    paintDraws();
  }

  // ---- time ------------------------------------------------------------------------------------
  const vids = () => C.layers.filter((l) => isVideo(l.a));
  function range(){
    const v = vids().filter((l) => l.vis);
    if (!v.length) return [0, 0];
    const lo = Math.min(...v.map((l) => l.start / C.fps));
    const hi = Math.max(...v.map((l) => l.start / C.fps + (l.dur || 0)));
    return [lo, Math.max(lo, hi)];
  }
  const snapT = (t) => Math.round(t * C.fps) / C.fps;
  function setT(t, keepPlaying){
    const [lo, hi] = range();
    C.T = clamp(t, lo, Math.max(lo, hi - 1 / C.fps));
    if (!keepPlaying){ C.playing = false; C.T = snapT(C.T); }
    C.syncNow = true;
    C.focusDirty = true;
    paintTime();
  }
  function step(n){ setT(snapT(C.T) + n / C.fps); }
  // A click on the picture toggles at once and for 250 ms a second click undoes it (a double-click: viewer-input.js
  // instantClick). Anything else that plays, pauses or seeks first (Space, a pinch, the annotator) ends that window,
  // or the next click would undo it instead of toggling.
  function dropClick(){ C?.input?.dropClick(); }
  // undo: a double-click's second click (viewer-input.js instantClick) — a play the first one started goes back to
  // the time it started from.
  function togglePlay(undo){
    dropClick();
    if (!vids().length) return;
    if (undo === true && C.clickT != null && C.playing){ const t = C.clickT; C.clickT = null; setT(t); return; }
    C.clickT = !C.playing ? C.T : null;
    const [lo, hi] = range();
    if (!C.playing && C.T >= hi - 1.5 / C.fps) C.T = lo;
    C.playing = !C.playing;
    C.last = performance.now();
    if (!C.playing) C.T = snapT(C.T);
    C.wait = false;
    C.syncNow = true;
    C.focusDirty = true;
    paintTime();
  }
  function tick(now){
    if (!C) return;
    C.raf = requestAnimationFrame(tick);
    // The clock stands while a clip is still seeking / buffering (C.wait) or the playhead is being dragged.
    if (C.playing && !C.wait && !C.scrub){
      const dt = Math.min(0.25, (now - C.last) / 1000);
      C.T += dt * C.rate;
      const [lo, hi] = range();
      if (C.T >= hi){
        if (P.loop) C.T = lo;
        else { C.T = snapT(hi - 1 / C.fps); C.playing = false; }
        C.syncNow = true;
      }
      paintTime();
    }
    C.last = now;
    syncVideos(now);
    pushFocus(now);
  }
  // Keeps every video element on the shared clock. Playing: a clip that is seeking, buffering or more than
  // 0.3 s off holds the clock — the others pause on their frame — and a far-off one is seeked to the clock,
  // which does not move meanwhile, so the seek lands where the others wait. (Seeking towards a clock that
  // ran on was the desync: a 4K / long-GOP clip took longer to seek than the 0.25 s it was allowed to lag,
  // landed behind again and was seeked again, forever.) When every clip can play they start together;
  // small drift is corrected with playbackRate. Paused or scrubbing: one seek per clip at a time, the
  // latest time queued behind it. A drag uses the short-GOP proxy when it is ready and leaves the full
  // file on its last frame until the pointer goes up.
  // Fast start (0.116): a jump while playing (a click / drag on the timeline, the loop wrapping, a stall) needs
  // a seek of every full file, and a long-GOP file decodes from its previous keyframe first — ~0.5 s for 1080p
  // with a 10 s GOP, seconds for 4K. The RAM cache does not help there: the bytes are in memory, the decode
  // is not. So playback starts on the clip's short-GOP scrub copy (960 px, it seeks in a frame or two) at once,
  // while the full file seeks to a point a little ahead (`lead`, from how long its last seek took) and waits
  // there, paused; when the clock reaches that point the full file plays and the copy is hidden. If the clock
  // gets there first, the full file is aimed further ahead (the lead grows). l.br = {target, t0} while it runs.
  // Clips without a copy (under 3 s, still encoding) keep the old way: the clock waits for their seek.
  // How far off (clip seconds) a playing clip may drift before it is seeked: 0.3 s at ×1, more when faster (a tick
  // moves the clock dt × C.rate, a play() start lags the clock C.rate times as far).
  const slack = () => 0.3 * Math.max(1, C.rate);
  const fullEnd = (l, m) => (Number.isFinite(m.duration) ? m.duration : l.dur) - 1e-3;
  function leadOf(l, miss){
    return Math.min(6, Math.max(0.3, (l.seekCost || 0.6) * 1.5 + 0.15) * 1.5 ** (miss || 0));
  }
  // Sends the full file to `local + lead` and parks it there, paused. A seek already in flight (the release's)
  // is not restarted: the target is queued behind it (one seek per element, pumpTime sends it on "seeked").
  function aimFull(l, m, local, now){
    const b = l.br;
    b.target = Math.max(0, Math.min(fullEnd(l, m), local + leadOf(l, b.miss)));
    b.t0 = now; b.landed = false;
    if (!m.paused) m.pause();
    wantTime(m, b.target);
    b.queued = m._want != null; // (behind a seek in flight: its time is not this seek's — timed from when it is sent)
  }
  function endBridge(l, hide){
    const sc = l.scrub;
    l.br = null;
    if (!sc) return;
    if (!sc.paused) sc.pause();
    if (hide){ sc.hidden = true; releaseScrubDecoder(sc); }
  }
  // Returns null when the clip plays the old way, "wait" while the copy is not ready to go, "go" otherwise.
  function bridge(l, m, local, now){
    let sc = l.scrub;
    // Back to the old way: a copy armed by the press but not used is dropped (its decoder is wanted), and a copy
    // left on screen is hidden (paused over a running clock it would freeze the picture).
    const giveBack = () => {
      if (l.br) endBridge(l, true);
      else if (sc && sc.getAttribute("src") && !C.scrub && (sc.hidden || l.brJumped)){ sc.hidden = true; releaseScrubDecoder(sc); }
      l.brJumped = false;
      return null;
    };
    // A bridge that cannot go on: its copy failed / is gone (the queued target is dropped too), or the clock
    // jumped (a click, the loop wrapping, a big offset change) — then it starts over from there. A tick moves the
    // clock at most 0.25 s, so a bigger step is a jump.
    if (l.br && (!sc || sc.error)){ m._want = null; endBridge(l, true); return null; }
    if (l.br && Math.abs(local - l.br.last) > slack()){ endBridge(l, false); l.brJumped = true; } // (the copy stays up for a new bridge)
    if (!l.br){
      const far = m.seeking || m._want != null || Math.abs(m.currentTime - local) > slack();
      // (no bridge where the full file could not be parked ahead of the clock before the clip's end)
      if (!far || !sc || !l.scrubReady || sc.error || !(fullEnd(l, m) - local > leadOf(l, 0) + 0.3)) return giveBack();
      if (!sc.getAttribute("src")) sc.src = host.store.video.scrubUrl(l.id);
      sc._settle = false;
      sc._settleToken = (sc._settleToken || 0) + 1; // (a hide still waiting from a drag must not take it now)
      sc._want = null;
      l.brJumped = false;
      l.br = { target: 0, t0: now, landed: false, miss: 0, last: local };
      aimFull(l, m, local, now);
    }
    const b = l.br;
    b.last = local;
    if (b.queued && m._want == null){ b.queued = false; b.t0 = now; } // (pumpTime has just sent the target)
    // The full file: parked ahead, then it takes over.
    if (m.seeking || m._want != null){
      if (m.seeking && now - b.t0 > 8000){ b.t0 = now; m.currentTime = b.target; } // (a dropped seek, as below)
    } else {
      if (!b.landed){ b.landed = true; const c = Math.min(4, (now - b.t0) / 1000); l.seekCost = l.seekCost ? (l.seekCost + c) / 2 : c; }
      const roomAhead = fullEnd(l, m) - local > leadOf(l, b.miss + 1) + 0.3;
      if (m.paused && local > b.target + 0.25){
        // The clock got there first: aim further ahead, or near the end give the clip back to the old way.
        if (!roomAhead) return giveBack();
        b.miss++; aimFull(l, m, local, now);
      } else if (local >= b.target - 0.5 / C.fps){
        if (C.wait){ if (!m.paused) m.pause(); }
        else if (m.paused){ m.playbackRate = C.rate; m.play().catch(() => {}); }
        // Playing near the clock: it presents its own frames now — hand over (the normal path trims the drift).
        else if (m.currentTime > b.target + 0.5 / C.fps && Math.abs(m.currentTime - local) < 0.15){ endBridge(l, true); return "go"; }
        // Playing but late (a slow start after a paused seek): a bigger lead would not help — hand over, the normal
        // path closes the gap (playbackRate, or a seek that holds the clock). A full file that does not move: re-aim.
        else if (local > b.target + 1.5){
          if (m.currentTime > b.target + 0.5 / C.fps){ endBridge(l, true); return null; }
          m.pause(); if (!roomAhead) return giveBack(); b.miss++; aimFull(l, m, local, now);
        }
      } else if (!m.paused) m.pause();
    }
    // The copy follows the clock, as a full file would.
    sc = l.scrub;
    if (sc.readyState < 1 || sc.seeking) return "wait";
    const ds = sc.currentTime - local;
    if (Math.abs(ds) > slack()){ sc.currentTime = local; return "wait"; }
    if (!canGo(sc, l, local)) return "wait";
    sc.hidden = false;
    if (C.wait){ if (!sc.paused) sc.pause(); return "go"; }
    sc.playbackRate = C.rate * clamp(1 - ds * 2, 0.85, 1.15);
    if (sc.paused) sc.play().catch(() => {});
    return "go";
  }
  function canGo(m, l, local){
    if (m.readyState >= 3) return true; // HAVE_FUTURE_DATA
    if (m.readyState < 2 || !m.paused) return false;
    const t = m.currentTime, need = Math.min(0.4, Math.max(0, (l.dur || Infinity) - local - 0.05));
    const b = m.buffered;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 1e-3 && b.end(i) >= t + need) return true;
    return false;
  }
  function syncVideos(now){
    const force = C.syncNow;
    C.syncNow = false;
    const run = C.playing && !C.scrub;
    let waiting = false;
    for (const l of C.layers){
      if (!isVideo(l.a)) continue;
      // A hidden layer stays loaded but does not play or seek: showing it again is one seek, not a new file.
      if (!l.vis){
        // Drop a queued seek and the scrub proxy's decoder. The file element stays loaded;
        // showing the layer seeks it once (_catch). A fast start in progress ends (its copy is not on screen).
        l.br = null; l.brJumped = false;
        if (l.scrub){ l.scrub._want = null; if (!l.scrub.paused) l.scrub.pause(); releaseScrubDecoder(l.scrub); }
        for (const m of l.media) if (m.tagName === "VIDEO"){ m._want = null; if (!m.paused) m.pause(); }
        continue;
      }
      // Shown again after being hidden: one seek onto the clock. Left set while the element is still
      // loading or a scrub is holding the picture, so a blend change (no _catch) does not seek anyone.
      let catchUp = !!l._catch;
      l._catch = false;
      const local = C.T - l.start / C.fps;
      const inside = local >= -1e-4 && (!l.dur || local < l.dur);
      // Keep a visible proxy paused. Do not hide it here once the drag has ended, including when
      // the playhead has left the clip. settleScrub hides it after the full file has presented the
      // edge (frame 0, the playhead, or the last frame) and then drops the decoder. Hiding first
      // uncovers the pre-drag picture and leaves that decoder running.
      if (l.scrub && !l.scrub.paused && !l.br) l.scrub.pause(); // (a fast start plays its copy)
      // A copy armed by a press but left hidden holds a decoder that playback needs: dropped (a clip in its span
      // while playing decides in bridge(), which may still use it).
      if (!C.scrub && !l.br && l.scrub?.hidden && l.scrub.getAttribute("src") && !(run && inside)) releaseScrubDecoder(l.scrub);
      for (const m of l.media){
        // (also mid-drag: `.out` changes only a clip-path (See-through hides the clip with inset(50%)), never the
        // opacity — an opacity going back to 1 promoted the clip to a hardware overlay and Windows cancelled the drag)
        m.parentElement?.classList.toggle("out", !inside);
        if (m.tagName !== "VIDEO") continue;
        if (!inside){
          catchUp = false; // the edge-frame park below owns this picture
          if (!m.paused) m.pause();
          if (l.br) endBridge(l, true); // (it ran past its end on the copy: the full file parks on its edge below)
          if (C.scrub){
            const sc = l.scrub;
            const edge = local < 0 ? 0 : Math.max(0, (l.dur || 0) - 1e-3);
            if (sc && sc.readyState >= 1 && !sc.error){
              m._want = null;
              wantTime(sc, edge + 0.1 / C.fps, C.scrubGen);
            } else {
              // Until the copy can show, the full file still parks on the edge (lightbox: seek until ready).
              wantTime(m, clipLocal(l) + 0.1 / C.fps);
              if (sc) wantTime(sc, edge + 0.1 / C.fps, C.scrubGen);
            }
          } else if (m.readyState >= 1 && !m.error && !m.seeking && m._want == null && !atPlayhead(l, m)){
            // Parked on its edge frame (frame 0 before it starts, the last frame after it ends): a rebuilt element
            // starts at 0 and a jump (End, a key) does not play it there, and the layer is drawn opaque.
            wantTime(m, clipLocal(l) + 0.1 / C.fps);
          }
          continue;
        }
        // (no metadata yet — still loading, converting for playback or broken: nothing to wait for; it joins
        // with a seek once it can)
        if (m.readyState < 1 || m.error) continue;
        if (!run){
          m._low = 0;
          if (!m.paused) m.pause();
          // (stopped mid fast start: the copy stays on the frame until the full file has it — settleScrub)
          if (l.br){ endBridge(l, !!l.scrub?.hidden); m._want = null; }
          const sc = l.scrub;
          const want = local + 0.1 / C.fps;
          // The proxy follows the pointer. Until it can show a frame the full file is still seeked
          // (one in flight), as in the lightbox — a green RAM bar is not a fast long-GOP seek.
          if (C.scrub && sc && sc.readyState >= 1 && !sc.error){
            m._want = null;
            if (!sc.paused) sc.pause();
            wantTime(sc, want, C.scrubGen);
            continue;
          }
          if (C.scrub){
            if (sc){ sc.hidden = true; wantTime(sc, want, C.scrubGen); }
            wantTime(m, want);
            continue;
          }
          if (force || catchUp || Math.abs(m.currentTime - want) > 0.45 / C.fps) wantTime(m, want);
          else if (l.scrub && !l.scrub.hidden) settleScrub(l, m); // (a copy left up by a fast start, already matched)
          catchUp = false;
          continue;
        }
        const br = bridge(l, m, local, now);
        // (a layer shown again while playing starts on its copy too; the bridge owns its catch-up, so a hand-over
        // a few frames off is not seeked again by the catch-up below)
        if (br){ catchUp = false; if (br === "wait") waiting = true; continue; }
        // A seek in flight: wait for it to land, never restart it — unless it has hung for 8 s (an overloaded
        // decoder can drop one): asked again. (Sooner would restart honest slow seeks: 4K, long GOP.)
        if (m.seeking){
          waiting = true;
          m._low = 0; // (the held-without-data timer starts when the seek has landed)
          m._stuck = m._stuck || now;
          if (now - m._stuck > 8000){ m._stuck = now; m.currentTime = local; }
          continue;
        }
        m._stuck = 0;
        const d = m.currentTime - local;
        if (force || catchUp || Math.abs(d) > slack()){
          if (Math.abs(d) > 0.5 / C.fps){ m.currentTime = local; m._low = 0; waiting = true; }
          m.playbackRate = C.rate;
          catchUp = false;
          if (waiting) continue;
        } else catchUp = false;
        // At its own end (a clip running a little ahead, or one a hair shorter than its listed length): it stays
        // on its last frame — play() would restart it from 0 — and holds nobody.
        if (m.ended || (Number.isFinite(m.duration) && m.currentTime >= m.duration - 1e-3)){ m._low = 0; continue; }
        // Not enough data to go on: held, unless it is a momentary dip while playing (< 150 ms). A paused clip is
        // ready with its frame decoded and 0.4 s buffered ahead (or up to its end): a paused element need not
        // report "future data" (Chromium can stay at HAVE_CURRENT_DATA until it plays).
        if (!canGo(m, l, local)){
          m._low = m._low || now;
          if (!m.paused){ if (now - m._low > 150) waiting = true; }
          else {
            waiting = true;
            // Held on a frame that does not fill up (a paused element may stop loading / decoding): a seek to
            // the clock restarts its pipeline.
            if (now - m._low > 1500){ m._low = now; m.currentTime = local; }
          }
          continue;
        }
        m._low = 0;
        if (C.wait){ if (!m.paused) m.pause(); continue; } // ready: waits for the others
        m.playbackRate = C.rate * clamp(1 - d * 2, 0.85, 1.15);
        if (m.paused) m.play().catch(() => {});
      }
      if (catchUp) l._catch = true;
    }
    if (run){
      // After the seeks above: a proxy still showing the drag, and a clip already on that frame
      // (no "seeked" will fire), hands back now. A seek still in flight hands back from "seeked".
      for (const l of C.layers){
        if (!l.vis || !l.scrub || l.scrub.hidden) continue;
        const m = l.media.find((x) => x._primary && x.tagName === "VIDEO");
        if (m) settleScrub(l, m);
      }
    }
    const was = !!C.wait;
    if (!run) C.wait = false;
    else if (waiting && !was){
      C.wait = true;
      for (const l of C.layers) for (const m of l.media) if (m.tagName === "VIDEO" && !m.paused) m.pause();
    } else if (!waiting && was){
      C.wait = false; // every clip can play: they start together on the next frame
      C.last = now;
    }
    if (was !== !!C.wait) paintTime();
  }
  // Tell the server where every clip's playhead is, so its RAM window (split between the clips) follows them.
  // Posted as soon as the comparison opens (paused too), again when a duration arrives or the playhead jumps,
  // and about once a second while playing. `gen` is this client's cache generation: a lightbox post already
  // in flight carries an older one and the server leaves these windows alone.
  function pushFocus(now){
    const v = vids().filter((l) => l.vis && l.dur > 0 && l.media.some((m) => m.tagName === "VIDEO"));
    if (!v.length || !host.store.video?.focus) return; // (a store without RAM windows)
    const due = C.focusDirty ? 150 : C.playing ? 1000 : Infinity;
    if (now - (C.focusAt || 0) < due) return;
    C.focusAt = now;
    C.focusDirty = false;
    const body = { items: v.map((l) => ({ id: l.id, t: clamp(C.T - l.start / C.fps, 0, l.dur), duration: l.dur })) };
    const mb = host.cacheMb?.(), ahead = host.cacheAhead?.();
    if (mb != null) body.mb = mb; // 0 = Auto (server: available RAM minus 2 GB)
    if (ahead) body.ahead = ahead;
    if (host.cacheGen) body.gen = host.cacheGen();
    const gen = C;
    host.store.video.focus(body)
      .then((r) => r.json())
      .then((j) => {
        if (C !== gen || !j?.clips) return;
        C.snaps = Object.assign(C.snaps || {}, j.clips);
        paintCmpCaches();
      }).catch(() => {});
  }
  // While the windows fill, each lane's green is re-read. A paused compare does not post again until the
  // playhead moves or a clip's duration arrives; the poll is what keeps the green growing meanwhile.
  function pollCaches(){
    if (!C) return;
    const gen = C;
    const ids = vids().map((l) => l.id);
    if (!ids.length || !host.store.video?.cache) return;
    host.store.video.cache(ids.slice(0, 64))
      .then((r) => r.json())
      .then((j) => {
        if (C !== gen || !j?.files) return;
        C.snaps = j.files;
        paintCmpCaches();
      }).catch(() => {});
  }

  // ---- painting --------------------------------------------------------------------------------
  function paintAll(){ paintBar(); paintLayers(); paintLayerPanel(); paintTimeline(); }
  function paintBar(){
    const el = C.el;
    // The layout drop-down: the current layout's icon; its menu names them (1–4).
    paintDd("layout", ICON[P.layout] || ICON.stack, false, T("compare.layout.btn", { name: T(layOf(P.layout)[1]) }),
      LAYOUTS.map(([k, n, combo]) => ({ v: k, icon: ICON[k], label: T(n), key: combo.replace("Digit", ""), on: k === P.layout })), false);
    // Swipe, See-through and Over / Difference are Stack options: in Tile / Row / Column they stay, disabled (the bar
    // keeps its shape; the blend is kept for Stack). The swipe drop-down is Off / Side by side / Top / bottom, as the
    // guides button is Off / Grid / Perspective.
    const sv = P.swipe ? P.dir : "off";
    paintDd("swipe", ICON[SWIPES.find((x) => x[0] === sv)[2]], !!P.swipe, T("compare.swipe.title"),
      SWIPES.map(([k, n, ic]) => ({ v: k, icon: ICON[ic], label: T(n), key: k === "off" ? "S" : "V", on: k === sv })), !stacked());
    // Over / Difference: one button showing the blend in use; a click toggles it (D).
    const bl = el.querySelector("[data-a=blend]");
    if (bl.dataset.v !== P.blend){
      bl.dataset.v = P.blend;
      bl.innerHTML = ICON[P.blend] || ICON.over;
      bl.title = T(`compare.blend.${P.blend}.title`);
      bl.setAttribute("aria-label", T("compare.blend", { name: T(`compare.blend.${P.blend}`) }));
    }
    bl.classList.toggle("on", P.blend === "difference");
    bl.setAttribute("aria-pressed", P.blend === "difference" ? "true" : "false");
    bl.disabled = !stacked();
    const fl = el.querySelector("[data-a=flip]");
    fl.disabled = !flipOn();
    const th = el.querySelector("[data-a=thru]");
    th.disabled = !stacked();
    th.classList.toggle("on", !!P.thru);
    th.setAttribute("aria-pressed", P.thru ? "true" : "false");
    paintMirBtns();
  }
  const layOf = (k) => LAYOUTS.find((x) => x[0] === k) || LAYOUTS[0];
  // A bar drop-down (layout, swipe): its button shows `icon` (+ ▾), "on" when the option is in use; its menu rows
  // {v, icon, label, key, on}. Rewritten only when it changed, so an open menu keeps its focus.
  function paintDd(name, icon, on, title, rows, disabled){
    const dd = C.el.querySelector(`.cmp-dd[data-dd="${name}"]`);
    if (!dd) return;
    const btn = dd.firstElementChild, pop = dd.lastElementChild;
    const bh = icon + `<span class="car" aria-hidden="true">▾</span>`;
    if (btn._h !== bh){ btn._h = bh; btn.innerHTML = bh; }
    btn.classList.toggle("on", !!on);
    btn.title = title;
    if (name === "layout") btn.setAttribute("aria-label", title);
    btn.disabled = !!disabled;
    if (disabled && !pop.hidden) closeDd();
    const ph = rows.map((r) => `<button type="button" role="menuitemradio" aria-checked="${r.on}" data-v="${r.v}" class="${r.on ? "on" : ""}"><span class="chk">${r.on ? "✓" : ""}</span>${r.icon}<span class="nm">${esc(r.label)}</span>${r.key ? `<kbd>${esc(r.key)}</kbd>` : ""}</button>`).join("");
    if (pop._h !== ph){
      const fv = pop.contains(document.activeElement) ? document.activeElement.dataset.v : null;
      pop._h = ph; pop.innerHTML = ph;
      if (fv) pop.querySelector(`[data-v="${fv}"]`)?.focus({ preventScroll: true });
    }
  }
  // One drop-down open at a time; a press outside it or Esc (onKey) closes it.
  function openDd(dd){
    closeDd();
    const btn = dd.firstElementChild, pop = dd.lastElementChild;
    if (btn.disabled) return;
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    dd.classList.add("open");
    // Under the button, left-aligned; flipped to its right edge when it would run off the window.
    pop.style.left = pop.style.right = "";
    if (pop.getBoundingClientRect().right > window.innerWidth - 8){ pop.style.left = "auto"; pop.style.right = "0"; }
    (pop.querySelector("button.on") || pop.querySelector("button"))?.focus({ preventScroll: true });
    C.ddOut = (e) => { if (!dd.contains(e.target)) closeDd(); };
    document.addEventListener("pointerdown", C.ddOut, true);
  }
  function closeDd(){
    if (!C) return;
    if (C.ddOut){ document.removeEventListener("pointerdown", C.ddOut, true); C.ddOut = null; }
    for (const dd of C.el.querySelectorAll(".cmp-dd.open")){
      dd.classList.remove("open");
      dd.lastElementChild.hidden = true;
      dd.firstElementChild.setAttribute("aria-expanded", "false");
    }
  }
  const ddOpen = () => !!C?.el.querySelector(".cmp-dd.open");
  function pickDd(name, v){
    closeDd();
    if (name === "layout"){ setPref("layout", v); return; }
    if (v === "off"){ if (P.swipe) setPref("swipe", false); return; }
    if (P.dir !== v){ P.dir = v; C.userSet?.add("dir"); }
    if (!P.swipe) setPref("swipe", true);
    else setPref("dir", v);
  }
  function paintLayers(){
    const box = C.el.querySelector(".cmp-layers");
    const more = C.candidates.filter((a) => !C.layers.some((l) => l.id === a.id));
    box.innerHTML = C.layers.map((l) => {
      const v = isVideo(l.a);
      return `<div class="cmp-chip${l.id === C.sel ? " sel" : ""}${l.vis ? "" : " off"}" data-id="${l.id}" draggable="true" title="${ea("compare.chip.title", { name: l.a.path || l.a.name })}">
        <i class="cmp-dot" style="background:${l.color}"></i>
        <span class="cmp-nm">${esc(l.a.name)}</span>
        ${v ? `<span class="cmp-off" title="${ea("compare.chip.offset")}"><em data-a="ov">${l.start > 0 ? "+" : ""}${l.start}f</em></span>
          <button type="button" data-a="snd" class="${C.sound === l.id ? "on" : ""}" title="${ea(C.sound === l.id ? "compare.chip.soundOn" : "compare.chip.soundOff")}">${C.sound === l.id ? "🔊" : "🔈"}</button>` : ""}
        <button type="button" data-a="lb" title="${ea("compare.chip.open")}">⤢</button>
        <button type="button" data-a="rm" title="${ea("compare.chip.remove")}">×</button>
      </div>`;
    }).join("") + (more.length ? `<button type="button" class="cmp-b cmp-addb" data-a="add" title="${ea("compare.add.title")}">${ea("compare.add")}</button>` : "");
  }
  // Green on a lane: cacheBarHtml (video-cache-bar.js), the same painter as the lightbox.
  // The faint colour is only where the clip sits. Bytes map like the playhead (size · t / duration).
  function paintCmpCaches(){
    const box = C?.el.querySelector(".cmp-spans");
    if (!box) return;
    box.querySelectorAll(".cmp-lane").forEach((lane) => {
      const el = lane.querySelector(".cmp-caches");
      if (!el) return;
      const html = cacheBarHtml(C.snaps?.[lane.dataset.id]);
      if (el._html === html) return;
      el._html = html;
      el.innerHTML = html;
    });
  }
  // Lanes scrolled out of the track: a fade on the edge that has more (the scrollbar is hidden — it would narrow the
  // lanes against the playhead and marks, which span the whole track).
  function paintLaneFade(){
    const sp = C?.el.querySelector(".cmp-spans");
    if (!sp) return;
    const more = sp.scrollHeight - sp.clientHeight;
    sp.classList.toggle("up", more > 1 && sp.scrollTop > 1);
    sp.classList.toggle("dn", more > 1 && sp.scrollTop < more - 1);
  }
  // The layers panel (the files of the comparison as a vertical stack, the first on top), over the picture; its
  // button sits left of the timeline. Open / closed is a preference.
  function paintLayerPanel(){
    const pan = C?.el.querySelector(".cmp-lpan"), b = C?.el.querySelector(".cmp-lpb");
    if (!pan) return;
    pan.hidden = !P.lpan;
    b.classList.toggle("on", !!P.lpan);
    b.setAttribute("aria-expanded", P.lpan ? "true" : "false");
  }
  function paintTimeline(){
    const tl = C.el.querySelector(".cmp-tl");
    const v = vids();
    // (stills only: the row keeps just the layers panel's button)
    tl.classList.toggle("novid", !v.length);
    if (!v.length) return;
    const [lo, hi] = range(), span = Math.max(1e-6, hi - lo);
    const shown = v.filter((l) => l.vis);
    let mks = "";
    // Frames with drawings / a note's picture (annotate.js marks()): a tick in the layer's colour where the frame
    // sits on the shared timeline (the layer's offset + the clip's own time); taller for a note's frame.
    for (const l of shown){
      if (l.marks === undefined) loadMarks(l);
      for (const m of l.marks || []){
        if (l.dur > 0 && m.t > l.dur + 1e-3) continue;
        const x = (l.start / C.fps + m.t - lo) / span * 100;
        if (x < -0.01 || x > 100.01) continue;
        mks += markHtml({ x, note: m.note, color: l.color, cls: "cmp-mk" + (m.txt ? " txt" : ""), attrs: `data-id="${l.id}" data-t="${m.t}"`, title: T(m.note ? "compare.mark.note" : m.txt && !m.draw ? "compare.mark.text" : "compare.mark.drawing", { name: l.a.name, time: fmtT(m.t, C.fps) }) + (m.txt ? "\n" + m.txt.slice(0, 200) : "") });
      }
    }
    // One row per shown clip (LANE_PITCH px each); the track grows up to LANE_ROWS rows, then the lanes scroll
    // inside it (wheel, middle-drag, a vertical touch swipe on the track) under the fixed marks and playhead.
    const spans = C.el.querySelector(".cmp-spans");
    spans.innerHTML = shown.map((l, i) => {
      const a = (l.start / C.fps - lo) / span * 100, w = (l.dur || 0) / span * 100;
      return laneHtml({ left: a, width: w, color: l.color, cls: "cmp-lane", cachesCls: "cmp-caches", attrs: `data-id="${l.id}"`, title: T("compare.lane", { name: l.a.name }) });
    }).join("") + `<i class="cmp-lsz" style="top:${LANE_TOP + shown.length * LANE_PITCH}px"></i>`;
    spans.querySelectorAll(".cmp-lane").forEach((el, i) => { el.style.top = (LANE_TOP + i * LANE_PITCH) + "px"; });
    const rows = Math.min(LANE_ROWS, Math.max(4, shown.length));
    C.el.querySelector(".cmp-track").style.height = (LANE_TOP * 2 + rows * LANE_PITCH) + "px";
    C.el.querySelector(".cmp-mks").innerHTML = mks;
    paintHostMarks();
    paintSnd(false);
    paintLaneFade();
    paintLoop(C.el.querySelector("[data-a=loop]"), P.loop, T(P.loop ? "compare.tl.loop" : "compare.tl.once"));
    paintRateBtn();
    paintCmpCaches();
    paintTime();
  }
  // A layer's timeline marks from its rows (the rule of index.html seqLoadMarks: a drawing's `ctx.t`, a note's
  // "t:<s>" caption frames; note = a note's frame). The annotated layer's live marks replace them (setMarks).
  async function loadMarks(l){
    l.marks = null; // (asked: not again)
    let rows = [];
    try { rows = await host.store.loadRows("asset", l.id); } catch { return; }
    if (!C || !C.layers.includes(l)) return; // closed or removed
    const out = [];
    const add = (t, note) => {
      if (!(t >= 0)) return;
      const m = out.find((x) => Math.abs(x.t - t) < 0.0015);
      if (m) m.note = m.note || note; else out.push({ t, note });
    };
    const draws = [];
    const noteIds = new Set();
    for (const r of rows || []){
      if (r.kind === "status" || r.data?.deleted) continue;
      if (r.kind !== "note") add(Number(r.data?.ctx?.t), !!r.data?.note);
      else {
        noteIds.add(r.id);
        for (const key of Object.keys(r.data?.captions || {})) if (key.startsWith("t:")) add(Number(key.slice(2)), true);
      }
      if (r.kind === "note") continue;
      const it = { id: r.id, kind: r.kind, sub: r.shape_kind || null, z: r.z_index || 0, data: r.data || {} };
      if (RC.validItem(it)) draws.push(it);
    }
    if (!Array.isArray(l.marks)) l.marks = out; // live marks from the annotator win
    if (!l.draws){ l.draws = draws; l.noteIds = noteIds; }
    paintTimeline();
    paintDraws();
    host.onDraws?.();
  }
  // The annotator's own marks for a layer's file ([{t, note}]), as they change.
  function setMarks(id, marks){
    if (!C) return;
    let hit = false;
    for (const l of C.layers) if (l.id === id && isVideo(l.a)){ l.marks = marks.map((m) => ({ t: m.t, note: !!m.note, txt: m.txt || "", draw: m.draw !== false })); hit = true; }
    if (hit) paintTimeline();
  }
  function setDraws(id, items, noteIds){
    const l = C && layer(id);
    if (!l) return;
    l.draws = items || [];
    l.noteIds = noteIds instanceof Set ? noteIds : new Set(noteIds || []);
    paintDraws();
    host.onDraws?.();
  }
  function layersHaveDraws(){
    if (!C) return false;
    return C.layers.some((l) => l.vis && (l.draws || []).length);
  }
  function selTime(){
    if (!C) return null;
    const l = layer(C.sel);
    if (!l || !isVideo(l.a)) return null;
    return Math.max(0, C.T - l.start / C.fps);
  }
  function lyOf(l){
    const box = stacked() ? C.stage.querySelector(".cmp-box") : q(C.stage, ".cmp-cell", l.id);
    return box ? q(box, ".cmp-ly", l.id) : null;
  }
  function localFrame(l){
    const fd = 1 / (C.fps || 25);
    const t = Math.max(0, C.T - l.start / C.fps);
    const fs = Math.round((Math.floor(t / fd + 1e-6) + 0.01) * fd * 1000) / 1000;
    return { t: fs, fps: C.fps };
  }
  function visibleDraws(l){
    const notes = l.noteIds || new Set();
    const at = isVideo(l.a) ? localFrame(l) : { pg: null };   // (a picture: its main drawing sheet, FORMAT ctx.pg)
    const list = [];
    for (const it of l.draws || []){
      if (it.kind === "note" || it.kind === "status") continue;
      if (it.data?.deleted) continue;
      if (it.data?.note && !notes.has(it.data.note)) continue;
      if (!RC.ctxVisible(it.data?.ctx, at)) continue;
      list.push(it);
    }
    return list;
  }
  function pinNums(items){
    const m = new Map();
    let n = 0;
    for (const it of items.slice().sort((a, b) => (a.z || 0) - (b.z || 0))){
      if (RC.typeOf(it) === "pin") m.set(it.id, ++n);
    }
    return (it) => m.get(it.id) || 0;
  }
  function layerDrawGeom(l, media, hostEl){
    const x = parseFloat(media.style.left) || 0, y = parseFloat(media.style.top) || 0;
    const w = parseFloat(media.style.width) || 1, h = parseFloat(media.style.height) || 1;
    const nw = l.nw || media.videoWidth || media.naturalWidth || w;
    const nh = l.nh || media.videoHeight || media.naturalHeight || h;
    const s = Math.min(w / nw, h / nh) || 1;
    const t = l.turn || { rot: 0, mir: false, mirV: false };
    const cx = x + w / 2, cy = y + h / 2;
    const turn = (t.rot || t.mir || t.mirV)
      ? `translate(${cx}px,${cy}px) rotate(${t.rot || 0}deg) scale(${t.mir ? -1 : 1},${t.mirV ? -1 : 1}) translate(${-cx}px,${-cy}px)`
      : "";
    return { ox: x + (w - nw * s) / 2, oy: y + (h - nh * s) / 2, s, w: hostEl.clientWidth || w, h: hostEl.clientHeight || h, turn };
  }
  // Other layers' drawings (the selected layer's are the annotator's `.an-layer` on that `.cmp-ly`).
  // Inside the layer so Swipe's clip-path cuts them with the video.
  function paintDraws(){
    if (!C) return;
    try { paintDrawsInner(); } catch (e) { console.warn("Sight: compare drawings", e); }
  }
  function paintDrawsInner(){
    const hide = !!host.drawingsHidden?.();
    for (const l of C.layers){
      const w = lyOf(l);
      if (!w) continue;
      let el = w.querySelector(":scope > .cmp-draws");
      const skip = hide || !l.vis || (l.id === C.sel && host.annotPaintsSel?.());
      const items = skip ? [] : visibleDraws(l);
      if (!items.length){ el?.remove(); continue; }
      const media = l.media.find((m) => m._primary && w.contains(m));
      if (!media){ el?.remove(); continue; }
      const g = layerDrawGeom(l, media, w);
      const html = RC.svgMarkup(items, pinNums(items));
      const vb = `${RC.r2(-g.ox / g.s)} ${RC.r2(-g.oy / g.s)} ${RC.r2(g.w / g.s)} ${RC.r2(g.h / g.s)}`;
      const sig = vb + "|" + g.turn + "|" + html;
      if (!el){
        el = document.createElement("div");
        el.className = "cmp-draws";
        el.innerHTML = `<svg class="cmp-draws-svg" xmlns="http://www.w3.org/2000/svg"></svg>`;
        w.appendChild(el);
      }
      if (el.dataset.sig === sig) continue;
      el.dataset.sig = sig;
      el.style.transformOrigin = "0 0";
      el.style.transform = g.turn;
      const svg = el.firstElementChild;
      svg.setAttribute("viewBox", vb);
      svg.innerHTML = html;
    }
  }
  function paintTime(){
    if (!C) return;
    const [lo, hi] = range(), span = Math.max(1e-6, hi - lo);
    const head = C.el.querySelector(".cmp-head");
    if (head) head.style.left = ((C.T - lo) / span * 100) + "%";
    const t = C.el.querySelector(".cmp-time");
    if (t) t.textContent = T(C.wait ? "compare.timeLoading" : "compare.time", { time: fmtT(C.T, C.fps), frame: Math.round(C.T * C.fps) });
    host.onTime?.();
    paintDraws();
  }
  // The speed button (video-timeline.js): the first clip's frame rate × the speed every clip plays at.
  function paintRateBtn(){
    if (!C) return;
    paintRate(C.el.querySelector("[data-a=rate]"), C.fps, C.fpsKnown, C.rate,
      (r) => T("compare.tl.rate", { x: r === 1 ? T("compare.tl.rateOwn") : "×" + Math.round(r * 100) / 100 }));
  }
  function setRate(r){
    if (!C) return;
    C.rate = r; // (the playing clips take it on the next tick: syncVideos sets every playbackRate; no forced sync —
    // that would seek every clip a frame off and hold the clock at each step of a drag)
    paintRateBtn();
  }
  let toastT = 0;
  function toast(text, ms = 1600){
    const el = C?.el.querySelector(".cmp-toast");
    if (!el) return;
    el.textContent = text;
    el.classList.add("on");
    clearTimeout(toastT);
    toastT = setTimeout(() => el.classList.remove("on"), ms);
  }

  // ---- layer operations ------------------------------------------------------------------------
  const layer = (id) => C.layers.find((l) => l.id === id);
  function shift(id, n){
    const l = layer(id);
    if (!l || !isVideo(l.a)){ toast(T("compare.msg.offsetsVideo")); return; }
    l.start += n;
    C.syncNow = true;
    paintLayers(); paintTimeline();
  }
  function toggleVis(id){
    const l = layer(id);
    if (!l) return;
    if (l.vis && visible().length === 1){ toast(T("compare.msg.oneVisible")); return; }
    l.vis = !l.vis;
    if (l.vis) l._catch = true; // it was not seeking while hidden: land on the clock once
    if (l.vis && C.scrub) armScrubs(); // shown mid-drag: its proxy follows the pointer too
    C.focusDirty = true;
    retune();
  }
  // Cycle (X, the bar's round-arrows button): the layer order turns round — the first visible chip goes to the end and
  // the next one comes first (on top in Stack, the first region / tile otherwise); Shift (Shift+X, Shift+click, right-click
  // or long-press on the button) the other way. Nothing is hidden or shown: hidden layers keep their places and only
  // the visible ones turn (all of them when fewer than two are visible). The selection stays (as a chip drag).
  const flipOn = () => C.layers.length > 1;
  function flip(back){
    if (!flipOn()) return;
    const vis = visible(), pool = vis.length > 1 ? vis : [...C.layers];
    const slots = pool.map((l) => C.layers.indexOf(l));
    const turned = back ? [pool[pool.length - 1], ...pool.slice(0, -1)] : [...pool.slice(1), pool[0]];
    slots.forEach((s, i) => { C.layers[s] = turned[i]; });
    C.focusDirty = true;
    retune();
  }
  // Ctrl+click: this layer alone, or every layer when it already is. The clicked layer ends up selected.
  function solo(id){
    const l = layer(id);
    if (!l) return;
    const alone = l.vis && C.layers.every((x) => x === l || !x.vis);
    for (const x of C.layers){
      const on = alone || x === l;
      if (on && !x.vis) x._catch = true;
      x.vis = on;
    }
    C.sel = id; // before retune, so a layer that just became the only one stays the annotator's viewer
    if (C.scrub) armScrubs(); // (a layer shown mid-drag gets its proxy)
    C.focusDirty = true;
    retune();
  }
  // A removed layer (middle-click / its ×) is forgotten by the host too (host.onRemove: the viewer's set); the
  // last file left goes on alone in the host's single viewer (host.openInLight), else the comparison closes.
  function remove(id){
    const gone = layer(id);
    if (!gone) return;
    host.onRemove?.(id);
    if (C.layers.length <= 2){
      const rest = C.layers.find((l) => l.id !== id);
      close();
      if (rest) host.openInLight?.(rest.a, [rest.a]);
      return;
    }
    dropScrub(gone);
    for (const m of gone?.media || []) releaseMedia(m);
    C.layers = C.layers.filter((l) => l.id !== id);
    if (!visible().length) C.layers[0].vis = true;
    if (C.sel === id) C.sel = frameLayer().id; // (a visible one: the annotator keeps a viewer)
    if (C.sound === id){ C.sound = frameLayer().id; sa?.scrubSilence(); applySnd(); paintSnd(false); }
    C.focusDirty = true;
    retune();
  }
  function setSound(id){
    C.sound = C.sound === id ? null : id;
    sa?.scrubSilence(); // (the lane heard changed: the next drag position starts the new one)
    applySnd();
    paintLayers();
    paintSnd(false);
  }
  function stashDraws(id){
    const pack = host.drawList?.();
    const l = id && layer(id);
    if (!l || !pack) return;
    l.draws = pack.items || [];
    l.noteIds = new Set(pack.noteIds || []);
  }
  function select(id){
    const changed = C.sel !== id;
    if (changed) stashDraws(C.sel);
    C.sel = id;
    C.stage.querySelectorAll(".cmp-cell").forEach((c) => c.classList.toggle("sel", c.dataset.id === id));
    paintLayers();
    if (changed) reportView();
    else paintMirBtns();
  }
  function paintMirBtns(){
    const t = layer(C.sel)?.turn || { mir: false, mirV: false };
    C.el.querySelector("#mirBtn")?.classList.toggle("on", !!t.mir);
    C.el.querySelector("#mirVBtn")?.classList.toggle("on", !!t.mirV);
  }
  // The lightbox's per-file turn / mirror, on the selected layer (Shift+M / Shift+V, the bar buttons).
  function toggleMir(axis){
    const l = layer(C.sel);
    if (!l) return;
    l.turn = { rot: l.turn?.rot || 0, mir: !!l.turn?.mir, mirV: !!l.turn?.mirV };
    if (axis === "x") l.turn.mir = !l.turn.mir;
    else l.turn.mirV = !l.turn.mirV;
    host.saveTurn?.(l.id, l.turn);
    place();
    paintMirBtns();
  }
  function selectStep(d){
    const i = C.layers.findIndex((l) => l.id === C.sel);
    const n = C.layers[(i + d + C.layers.length) % C.layers.length];
    if (n) select(n.id);
  }
  function moveLayer(id, beforeId){
    const from = C.layers.findIndex((l) => l.id === id);
    if (from < 0 || id === beforeId) return;
    const [l] = C.layers.splice(from, 1);
    const to = beforeId ? C.layers.findIndex((x) => x.id === beforeId) : -1;
    if (to < 0) C.layers.push(l); else C.layers.splice(to, 0, l);
    retune();
  }
  function setPref(k, v){
    P[k] = v;
    C?.userSet?.add(k);
    savePrefs();
    if (k === "loop"){ paintTimeline(); return; }
    if (k === "lpan"){ paintLayerPanel(); return; }
    if (k === "dir"){ paintBar(); place(); return; }
    if (k === "thru"){ paintBar(); C?.stage.querySelectorAll(".cmp-box").forEach((b) => b.classList.toggle("thru", !!P.thru)); return; } // (no rebuild: only the look)
    retune(); // blend / swipe / layout: blend only restyles; a real skeleton change goes through build()
  }
  function fit(){ C.view = { zoom: 1, cx: 0.5, cy: 0.5 }; place(); }
  function editOffset(id, em){
    const l = layer(id);
    if (!l) return;
    const inp = document.createElement("input");
    inp.className = "cmp-offin";
    inp.value = String(l.start);
    em.replaceWith(inp);
    inp.focus(); inp.select();
    let ended = false;
    const done = (ok) => {
      if (ended || !inp.isConnected) return;
      ended = true;
      const n = parseInt(inp.value, 10);
      if (ok && Number.isFinite(n)){ l.start = n; C.syncNow = true; }
      paintLayers(); paintTimeline();
    };
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (hotkey(e, "Enter")){ e.preventDefault(); done(true); }
      else if (hotkey(e, "Escape")){ e.preventDefault(); done(false); }
    });
    inp.addEventListener("blur", () => done(true));
  }
  function showAddMenu(btn){
    const menu = C.el.querySelector(".cmp-menu");
    const more = C.candidates.filter((a) => !C.layers.some((l) => l.id === a.id));
    if (!more.length){ menu.hidden = true; return; }
    menu.innerHTML = more.map((a) => `<button type="button" data-id="${a.id}">${esc(a.name)}</button>`).join("");
    const r = btn.getBoundingClientRect();
    if (C.el.classList.contains("cmp-in")){
      // In a host's container: placed inside the overlay (padding box), no taller than the room above the button.
      const E = C.el.getBoundingClientRect();
      menu.style.left = (r.left - E.left - C.el.clientLeft) + "px";
      menu.style.bottom = (E.top + C.el.clientTop + C.el.clientHeight - r.top + 6) + "px";
      menu.style.maxHeight = Math.max(80, r.top - E.top - 12) + "px";
    } else {
      menu.style.left = r.left + "px";
      menu.style.bottom = (innerHeight - r.top + 6) + "px";
    }
    menu.hidden = false;
  }

  // ---- input -----------------------------------------------------------------------------------
  // Scrubbing (mouse, finger or pen), from the timeline or a drag on the picture: every clip shows the playhead's
  // frame while it moves; playback that was running goes on from where it is let go, all clips together (the clock
  // holds until each has landed there). timeAt(ev) — the playhead for this pointer position.
  // scrubBegin / scrubEnd: the shared part (the timeline's own drag below, the picture's through viewer-input).
  function scrubBegin(pid){
    if (!C || C.scrub) return false;
    C.scrubGen = (C.scrubGen || 0) + 1;
    armScrubs();
    for (const l of C.layers) if (l.scrub){
      // A fast start in progress: the drag takes its copy. A copy on screen stays up (the full file is parked
      // ahead, a frame the user has not reached) until the drag's first seek of it lands.
      const keep = !!l.br && !l.scrub.hidden;
      l.br = null;
      if (!keep) l.scrub.hidden = true;
      l.scrub._settle = false;
      l.scrub._settleToken = (l.scrub._settleToken || 0) + 1; // drops a hand-off still waiting to hide it
    }
    C.scrub = { pid };
    const sl = snd.scrub && sndLane();
    if (sl && sa) sa.scrubPrepare(sl.id, sndLocal() ?? 0); // (the sound clip's PCM, fetched while the drag starts)
    return true;
  }
  function scrubTo(t){
    setT(t, true);
    C.T = snapT(C.T);
    scrubSound();
  }
  // Ctrl held: the nearest annotated frame on any visible clip (the ticks), as the lightbox's
  // scrubSnap / seqSnap. Selected layer lands through the annotator (a quarter into the frame).
  function snapPlayhead(T, tolS){
    let best = null, bd = tolS;
    for (const l of vids().filter((x) => x.vis)){
      if (l.marks === undefined) loadMarks(l);
      for (const m of l.marks || []){
        const mt = l.start / C.fps + m.t, d = Math.abs(mt - T);
        if (d <= bd){ bd = d; best = { l, t: m.t, mt }; }
      }
    }
    if (!best) return T;
    if (best.l.id === C.sel){
      const local = host.snapTime?.(best.t, 1e-6);
      if (local != null) return best.l.start / C.fps + local;
    }
    return best.mt + 0.001;
  }
  function maybeSnap(t, ev, width){
    if (!host.scrubSnapped?.(ev)) return t;
    const [lo, hi] = range();
    return snapPlayhead(t, (host.snapPx?.() || 22) / Math.max(1, width) * Math.max(1e-6, hi - lo) * (ev.shiftKey ? FINE_SCRUB : 1));
  }
  function scrubEnd(){
    C.scrub = null;
    sa?.scrubSilence();
    queueRelease();
    // Hold the clock while a clip still has the release time queued behind a seek already in flight.
    C.wait = false;
    for (const l of C.layers){
      // A hidden clip's seek must not hold the clock, and its proxy must not keep decoding.
      if (!l.vis){
        if (l.scrub) releaseScrubDecoder(l.scrub);
        for (const m of l.media) if (m.tagName === "VIDEO") m._want = null;
        continue;
      }
      // (playing: a copy armed by the press is kept — the fast start plays on it; bridge() drops it if unused)
      if (l.scrub && l.scrub.hidden && !C.playing) releaseScrubDecoder(l.scrub);
      for (const m of l.media){
        if (m.tagName === "VIDEO" && (m.seeking || m._want != null)) C.wait = true;
      }
    }
    C.last = performance.now();
    C.syncNow = true;
    paintTime();
  }
  // The timeline's drag (absolute: the playhead goes where the pointer is). The picture's goes through viewer-input.
  function startScrub(e, cap, timeAt){
    if (!scrubBegin(e.pointerId)) return false;
    try { cap.setPointerCapture(e.pointerId); } catch {}
    const scrub = (ev) => {
      if (!C || ev.pointerId !== C.scrub?.pid) return;
      scrubTo(timeAt(ev));
    };
    let onWin = null;
    const detach = () => {
      cap.removeEventListener("pointermove", scrub);
      cap.removeEventListener("pointerup", end);
      cap.removeEventListener("pointercancel", end);
      cap.removeEventListener("lostpointercapture", retake);
    };
    const dropWin = () => {
      detach();
      if (!onWin) return;
      window.removeEventListener("pointerup", onWin);
      window.removeEventListener("pointercancel", onWin);
      onWin = null;
      if (C && C.dropScrubListeners === dropWin) C.dropScrubListeners = null;
    };
    function end(ev){
      // Compare already closed: the listeners must still come off (close() usually did this).
      if (!C){ dropWin(); return; }
      if (ev.pointerId !== C.scrub?.pid) return;
      dropWin();
      scrubEnd();
    }
    // A hardware overlay drops capture while the button is still down (and reports no buttons).
    // That is not a release — the pointerup still comes. Take capture back so the drag follows.
    let took = 0;
    function retake(ev){
      if (!C?.scrub || ev.pointerId !== C.scrub.pid || took > 3) return;
      took++;
      try { cap.setPointerCapture(ev.pointerId); } catch {}
    }
    scrub(e);
    cap.addEventListener("pointermove", scrub);
    cap.addEventListener("pointerup", end);
    cap.addEventListener("pointercancel", end);
    cap.addEventListener("lostpointercapture", retake);
    onWin = (ev) => end(ev);
    C.dropScrubListeners = dropWin;
    window.addEventListener("pointerup", onWin);
    window.addEventListener("pointercancel", onWin);
    return true;
  }
  // A floating copy of a layer chip (the drag picture of a reorder), in the document so it keeps the chip's look.
  function chipGhost(chip){
    const r = chip.getBoundingClientRect();
    const g = chip.cloneNode(true);
    g.classList.remove("lift", "dnd-a", "dnd-b");
    g.classList.add("cmp-ghost");
    g.removeAttribute("draggable");
    g.style.width = r.width + "px";
    g.style.height = r.height + "px";
    C.el.appendChild(g);
    return g;
  }
  function bindUi(){
    const el = C.el;
    el.querySelector(".cmp-bar").addEventListener("click", (e) => {
      if (!C) return; // (the host's mode menu in the bar may have closed the comparison on this very click)
      if (C.scrub){ C.dropScrubListeners?.(); scrubEnd(); }
      const b = e.target.closest("button");
      if (!b) return;
      const dd = b.closest(".cmp-dd");
      if (dd){
        if (b.classList.contains("cmp-ddb")){ if (dd.classList.contains("open")){ closeDd(); if (e.detail) b.blur(); } else openDd(dd); }
        else if (b.dataset.v) pickDd(dd.dataset.dd, b.dataset.v);
        return;
      }
      const a = b.dataset.a;
      if (a === "close") close();
      else if (a === "annot") host.onAnnotButton?.();
      else if (a === "lib") host.toggleLib?.();
      else if (a === "help") host.showHelp?.();
      else if (a === "thru") setPref("thru", !P.thru);
      else if (a === "flip") flip(e.shiftKey);
      else if (a === "blend") setPref("blend", P.blend === "difference" ? "over" : "difference");
    });
    // Cycle the other way without a keyboard: right-click, or a long-press on touch (contextmenu).
    el.querySelector("[data-a=flip]").addEventListener("contextmenu", (e) => { e.preventDefault(); if (!e.target.closest("button").disabled) flip(true); });
    el.querySelector("#mirBtn").onclick = () => toggleMir("x");
    el.querySelector("#mirVBtn").onclick = () => toggleMir("y");
    el.querySelector("[data-a=loop]").addEventListener("click", () => setPref("loop", !P.loop));
    bindSnd();
    // Host marks: a tap seeks and tells the host (paintHostMarks). Not the track's scrub: the band sits above it.
    const hm = el.querySelector(".cmp-hmks");
    hm.addEventListener("pointerdown", (e) => { if (e.target.closest(".cmp-hmk")) e.stopPropagation(); });
    hm.addEventListener("click", (e) => { const b = e.target.closest(".cmp-hmk"); if (b && C) hostMarkTap(Number(b.dataset.g)); });
    el.querySelector("[data-a=lpan]").addEventListener("click", () => setPref("lpan", !P.lpan));
    // Both scroll like the lightbox's panels: the wheel (native) and middle-drag (Sight's attachPanScroll).
    host.panScroll?.(el.querySelector(".cmp-lpan"));
    const spans = el.querySelector(".cmp-spans");
    host.panScroll?.(spans);
    spans.addEventListener("scroll", () => paintLaneFade(), { passive: true });
    bindRate(el.querySelector("[data-a=rate]"), { fps: () => C?.fps || 25, rate: () => C?.rate || 1, set: (r) => setRate(r) });
    const track = el.querySelector(".cmp-track");
    // The timeline: the playhead goes where the pointer is; with Shift held it moves a tenth as fast from there.
    track.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || C.scrub) return;
      // A mark: the playhead goes exactly to its frame (the layer's clip time).
      const mk = e.target.closest?.(".cmp-mk");
      if (mk){ e.preventDefault(); seekLayer(mk.dataset.id, Number(mk.dataset.t)); return; }
      const d = { x: 0, T0: 0, fine: false, rel: false };
      const abs = (ev) => { const r = track.getBoundingClientRect(), [lo, hi] = range(); return lo + clamp((ev.clientX - r.left) / r.width, 0, 1) * (hi - lo); };
      // Lanes scrolled inside the track, on touch: a drag that starts mostly vertical (8 px) scrolls them and leaves
      // the playhead where the press put it; sideways it scrubs as always.
      const tv = { x: e.clientX, y: e.clientY, st: spans.scrollTop, t: null, mode: e.pointerType === "mouse" || spans.scrollHeight <= spans.clientHeight + 1 ? "x" : null };
      startScrub(e, track, (ev) => {
        if (tv.mode !== "x"){
          const dx = ev.clientX - tv.x, dy = ev.clientY - tv.y;
          if (!tv.mode && Math.hypot(dx, dy) >= 8) tv.mode = Math.abs(dy) > Math.abs(dx) ? "y" : "x";
          if (tv.mode === "y"){ spans.scrollTop = tv.st - dy; return tv.t; }
        }
        return (tv.t = scrubAt(ev));
      });
      function scrubAt(ev){
        // Once Shift has been used the drag stays relative (letting go of Shift must not jump to the pointer).
        if (ev.shiftKey !== d.fine){ d.fine = ev.shiftKey; d.x = ev.clientX; d.T0 = C.T; if (d.fine) d.rel = true; }
        let t;
        if (!d.rel) t = abs(ev);
        else {
          const [lo, hi] = range();
          t = d.T0 + (ev.clientX - d.x) / Math.max(1, track.clientWidth) * (hi - lo) * (d.fine ? 0.1 : 1);
        }
        return maybeSnap(t, ev, track.clientWidth);
      }
    });
    const layers = el.querySelector(".cmp-layers");
    layers.addEventListener("click", (e) => {
      const b = e.target.closest("button, em");
      const chip = e.target.closest(".cmp-chip");
      if (b?.dataset.a === "add"){ showAddMenu(b); return; }
      if (!chip || performance.now() - offDragAt < 300) return; // (the click that ends an offset slide)
      const id = chip.dataset.id, a = b?.dataset.a;
      if (a === "ov") editOffset(id, b);
      else if (a === "snd") setSound(id);
      else if (a === "lb"){ const l = layer(id), files = C.layers.map((x) => x.a); close(); host.openInLight?.(l.a, files); }
      else if (a === "rm") remove(id);
      else {
        // A plain click on the clip shows / hides it; one it brings back becomes the selected layer.
        // While annotating a click picks the layer to draw on instead (the picture and ↑ / ↓ are the annotator's).
        const l = layer(id);
        if (!l) return;
        if (e.target.closest(".cmp-off")) return; // (the offset field's padding)
        if (e.ctrlKey || e.metaKey){ solo(id); return; }
        if (host.annotating?.()){ if (!l.vis) toggleVis(id); if (C && layer(id)?.vis) select(id); return; }
        toggleVis(id);
        if (C && layer(id)?.vis) select(id);
      }
    });
    // Middle-click on a clip removes it from the comparison (touch: its ×).
    layers.addEventListener("auxclick", (e) => {
      if (e.button !== 1) return;
      const chip = e.target.closest(".cmp-chip");
      if (!chip) return;
      e.preventDefault();
      remove(chip.dataset.id);
    });
    // The offset field: drag sideways slides the clip on the timeline frame by frame, live (Shift slower);
    // a click without a move types a number (click handler above).
    let offDragAt = -1e9;
    layers.addEventListener("pointerdown", (e) => {
      if (e.button === 1 && e.target.closest(".cmp-chip")){ e.preventDefault(); e._panScroll = true; return; } // (no autoscroll, no panel scroll: a middle-click removes)
      const em = e.target.closest("em[data-a=ov]");
      if (!em || e.button !== 0) return;
      const chip = em.closest(".cmp-chip"), l = layer(chip?.dataset.id);
      if (!l) return;
      e.preventDefault();
      e.stopPropagation(); // (not the chip's hold-to-reorder)
      chip.draggable = false;
      try { em.setPointerCapture(e.pointerId); } catch {}
      const d = { pid: e.pointerId, x: e.clientX, f0: l.start, fine: e.shiftKey, on: false };
      const PX = 6; // px per frame (Shift: five times that)
      const move = (ev) => {
        if (ev.pointerId !== d.pid || !C) return;
        if (ev.pointerType === "mouse" && !ev.buttons){ up(ev); return; } // released outside the window: no pointerup came
        if (!d.on){ if (Math.abs(ev.clientX - d.x) < 4) return; d.on = true; d.x = ev.clientX; em.classList.add("drag"); }
        if (ev.shiftKey !== d.fine){ d.fine = ev.shiftKey; d.x = ev.clientX; d.f0 = l.start; } // no jump when Shift changes
        const n = d.f0 + Math.round((ev.clientX - d.x) / (PX * (d.fine ? 5 : 1)));
        if (n === l.start) return;
        l.start = n;
        C.syncNow = true;
        em.textContent = `${n > 0 ? "+" : ""}${n}f`;
        paintTimeline();
      };
      const up = (ev) => {
        if (ev.pointerId !== d.pid) return;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
        em.classList.remove("drag");
        if (d.on){ offDragAt = performance.now(); if (C) paintLayers(); }
      };
      // (on window: a repaint of the chips mid-drag detaches the field, and its own listeners would go quiet)
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
    }, true);
    layers.addEventListener("dragstart", (e) => {
      const chip = e.target.closest(".cmp-chip");
      if (!chip) return;
      e.dataTransfer.setData("text/x-cmp", chip.dataset.id);
      e.dataTransfer.effectAllowed = "move";
      // The whole chip is the drag picture (the browser's own showed only its text).
      const r = chip.getBoundingClientRect();
      const g = chipGhost(chip); // (rendered over the chip itself for this one frame: an off-screen node can paint empty)
      g.style.left = r.left + "px"; g.style.top = r.top + "px";
      try { e.dataTransfer.setDragImage(g, e.clientX - r.left, e.clientY - r.top); } catch {}
      setTimeout(() => g.remove(), 0);
    });
    layers.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("text/x-cmp")) e.preventDefault(); });
    layers.addEventListener("drop", (e) => {
      const id = e.dataTransfer.getData("text/x-cmp");
      if (!id) return;
      e.preventDefault();
      const chip = e.target.closest(".cmp-chip");
      let before = chip?.dataset.id || null;
      if (chip){
        const r = chip.getBoundingClientRect();
        if (e.clientY > r.top + r.height / 2){ // (a vertical list: the lower half drops after it)
          const i = C.layers.findIndex((l) => l.id === before);
          before = C.layers[i + 1]?.id || null;
          if (before === id) before = C.layers[i + 2]?.id || null;
        }
      }
      moveLayer(id, before);
    });
    // Touch / pen: hold a chip (400 ms), then drag it to its new place — the same reorder as the mouse's drag and
    // drop (which stays the browser's: chips are draggable only under a mouse).
    let hold = null, heldAt = -1e9;
    const dropAt = (x, y, id) => {
      const over = document.elementFromPoint(x, y)?.closest(".cmp-chip");
      if (!over || over.dataset.id === id) return { over: null, before: undefined };
      const r = over.getBoundingClientRect(), after = y > r.top + r.height / 2;
      const i = C.layers.findIndex((l) => l.id === over.dataset.id);
      let before = after ? C.layers[i + 1]?.id || null : over.dataset.id;
      if (before === id) before = C.layers[i + 2]?.id || null;
      return { over, after, before };
    };
    const clearMarks = () => layers.querySelectorAll(".cmp-chip.dnd-b, .cmp-chip.dnd-a, .cmp-chip.lift").forEach((c) => c.classList.remove("dnd-b", "dnd-a", "lift"));
    layers.addEventListener("pointerdown", (e) => {
      const chip = e.target.closest(".cmp-chip");
      if (!chip) return;
      chip.draggable = e.pointerType === "mouse";
      if (e.pointerType === "mouse" || hold) return;
      const h = { id: chip.dataset.id, pid: e.pointerId, x: e.clientX, y: e.clientY, on: false, chip };
      h.timer = setTimeout(() => {
        if (hold !== h || !C) return;
        h.on = true;
        try { layers.setPointerCapture(h.pid); } catch {}
        chip.classList.add("lift");
        // The chip follows the finger as a whole block.
        const r = chip.getBoundingClientRect();
        h.dx = h.x - r.left; h.dy = h.y - r.top;
        h.ghost = chipGhost(chip);
        h.ghost.style.left = r.left + "px"; h.ghost.style.top = r.top + "px";
        navigator.vibrate?.(15);
      }, 400);
      hold = h;
    });
    layers.addEventListener("pointermove", (e) => {
      const h = hold;
      if (!h || e.pointerId !== h.pid) return;
      if (!h.on){ if (Math.hypot(e.clientX - h.x, e.clientY - h.y) > 10){ clearTimeout(h.timer); hold = null; } return; }
      e.preventDefault();
      if (h.ghost){ h.ghost.style.left = (e.clientX - h.dx) + "px"; h.ghost.style.top = (e.clientY - h.dy) + "px"; }
      layers.querySelectorAll(".cmp-chip.dnd-b, .cmp-chip.dnd-a").forEach((c) => c.classList.remove("dnd-b", "dnd-a"));
      const d = dropAt(e.clientX, e.clientY, h.id);
      d.over?.classList.add(d.after ? "dnd-a" : "dnd-b");
    });
    const endHold = (e) => {
      const h = hold;
      if (!h || e.pointerId !== h.pid) return;
      clearTimeout(h.timer);
      hold = null;
      h.ghost?.remove();
      if (!h.on) return;
      heldAt = performance.now();
      clearMarks();
      // (the click that follows the release must not also select / toggle what is under the finger)
      const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
      layers.addEventListener("click", eat, { capture: true, once: true });
      setTimeout(() => layers.removeEventListener("click", eat, { capture: true }), 400);
      if (e.type === "pointerup"){ const d = dropAt(e.clientX, e.clientY, h.id); if (d.before !== undefined) moveLayer(h.id, d.before); }
    };
    // A held chip is being moved: the panel must not scroll under the finger (the chips allow a vertical pan so the
    // list scrolls on touch; only a cancelled touchmove stops that once the hold has begun).
    layers.addEventListener("touchmove", (e) => { if (hold?.on && e.cancelable) e.preventDefault(); }, { passive: false });
    layers.addEventListener("pointerup", endHold);
    layers.addEventListener("pointercancel", endHold);
    // (a long press is ours — Windows touch sends its press-and-hold menu after the release)
    layers.addEventListener("contextmenu", (e) => { if (hold || performance.now() - heldAt < 800) e.preventDefault(); });
    const menu = el.querySelector(".cmp-menu");
    menu.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-id]");
      menu.hidden = true;
      const a = b && C.candidates.find((x) => x.id === b.dataset.id);
      if (!a) return;
      if (!cmpFit([a], C.layers.map((l) => l.a))){ toast(T("compare.msg.full"), 4000); return; }
      addLayer(a);
      resetSplits();
      retune();
      ensureScrubs();
      loadFps();
    });
    el.addEventListener("pointerdown", (e) => { if (!menu.hidden && !e.target.closest(".cmp-menu, [data-a=add]")) menu.hidden = true; }, true);
    el.querySelector(".cmp-lpan").addEventListener("scroll", () => { menu.hidden = true; }, { passive: true }); // (+ Add's menu: its button moved)
    const st = C.stage;
    C.input = bindStageInput(st);
    st.addEventListener("pointermove", (e) => { if (C && !C.input.busy() && !C.scrub) hoverCursor(e); });
    st.addEventListener("contextmenu", (e) => e.preventDefault());
    C.onResize = () => place();
    window.addEventListener("resize", C.onResize);
  }
  function boxOf(e){ return e.target.closest(".cmp-box, .cmp-cell"); }
  // The split a press grabs: only one within reach of the pointer (a mouse needs to be close, a finger less so).
  // -1: none, the press is the picture's (scrub / play).
  function splitNear(e){
    if (!C || !swiping() || !C.splits.length) return -1;
    const box = C.stage.querySelector(".cmp-box");
    if (!box) return -1;
    const r = box.getBoundingClientRect(), horiz = P.dir === "x";
    const px = horiz ? e.clientX - r.left : e.clientY - r.top, span = horiz ? r.width : r.height;
    const reach = e.pointerType === "touch" || e.pointerType === "pen" ? 24 : 10;
    let k = -1, best = reach;
    C.splits.forEach((p, i) => { const d = Math.abs(p * span - px); if (d <= best){ best = d; k = i; } });
    return k;
  }
  // While annotating (the annotator asks first, host.passThrough): in swipe Alt+left is the viewer's own press (as
  // Alt scrubs a video in the lightbox while drawing) — the same as a plain press outside annotating: a split right
  // under it moves, anywhere else it scrubs / plays; a finger or pen moves the split it lands on — drawing is
  // skipped then.
  function wantsPress(e){
    if (!C || !swiping() || !C.splits.length || e.button !== 0) return false;
    if (e.altKey) return true;
    if (e.pointerType !== "touch" && e.pointerType !== "pen") return false;
    return splitNear(e) >= 0;
  }
  // The layer a press lands on: a tile's own, or in swipe the region under the pointer. A stack without splits:
  // Over — the layer on top (the one you see); Difference — none (the selection stays: every layer is in view).
  function layerAt(e, box){
    if (box.classList.contains("cmp-cell")) return box.dataset.id;
    const vis = visible();
    if (!vis.length) return null;
    if (!swiping()) return P.blend === "difference" ? null : vis[0].id;
    const r = box.getBoundingClientRect(), horiz = P.dir === "x";
    const f = horiz ? (e.clientX - r.left) / r.width : (e.clientY - r.top) / r.height;
    const edges = [0, ...C.splits, 1];
    for (let i = 0; i < vis.length; i++) if (f < edges[i + 1] || i === vis.length - 1) return vis[i].id;
    return null;
  }
  // Pointer on the picture, the same as the viewer (viewer-input.js): a click plays / pauses, a left drag scrubs
  // every clip (the stage's width is the timeline, Shift a tenth; pictures only: it pans), a right drag zooms,
  // a middle drag (or Alt+left) pans; in swipe a left press right on a split moves that split. Two fingers
  // pinch-zoom and pan.
  // The box a gesture measures: the pressed one, or after a rebuild mid-drag (a layout / visibility key) any
  // (a detached box measures 0 and the view would go NaN).
  function liveBox(down){
    const b = down?.target?.closest?.(".cmp-box, .cmp-cell");
    return b && b.isConnected ? b : C.stage.querySelector(".cmp-box, .cmp-cell:not(.off)");
  }
  function bindStageInput(st){
    let s = null; // the picture scrub: the playhead it started from
    return attachViewerInput(st, {
      canStart: (e) => !!C && !!boxOf(e),
      claim: (e) => {
        const box = boxOf(e);
        // A left press picks the layer under it. Middle (pan) and right (zoom) must not: that rebinding
        // rebuilt the annotation layer and left a copy of every drawing, and the brush circle stuck.
        if (e.button === 0){
          const id = layerAt(e, box);
          if (id && id !== C.sel) select(id);
        }
        // A timeline scrub is running (another finger): this press does nothing, it must not pan the picture.
        // A leftover C.scrub from a lost pointer (no up) would freeze the stage and the bar: drop it.
        if (C.scrub && C.scrub.pid !== e.pointerId){
          C.dropScrubListeners?.();
          scrubEnd();
        }
        if (C.scrub) return {};
        // (Alt+left pans, except while annotating: there Alt+left is a plain press, see wantsPress.)
        if (e.button === 0 && e.altKey && !host.annotating?.()) return "pan";
        if (e.button !== 0) return null;
        const k = splitNear(e);
        return k >= 0 ? splitDrag(e, box, k) : null;
      },
      click: (undo) => { if (C) togglePlay(undo); },
      instantClick: true, // (at once; a double-click's second click undoes it, then fits)
      dblclick: () => { if (C) fit(); },
      scrub: {
        begin: (e) => {
          if (!C || !vids().length || !scrubBegin(e.pointerId)) return false;
          s = { T0: C.T };
          return true;
        },
        to: (frac, ev) => {
          if (!C || !s) return;
          const [lo, hi] = range();
          scrubTo(maybeSnap(s.T0 + frac * (hi - lo), ev, C.stage.clientWidth));
        },
        end: () => { s = null; if (C?.scrub) scrubEnd(); },
      },
      scrubWidth: () => C?.stage.clientWidth || 1,
      pan: (dx, dy, down) => {
        if (!C) return;
        const box = liveBox(down);
        if (!box) return;
        const ref = frameLayer(), rw = ref.nw || 1600, rh = ref.nh || 900;
        const sc = Math.min(box.clientWidth / rw, box.clientHeight / rh) * C.view.zoom;
        if (!(sc > 0)) return;
        C.view.cx -= dx / (rw * sc);
        C.view.cy -= dy / (rh * sc);
        place();
      },
      zoom: (f, x, y, down) => {
        if (!C) return;
        const box = liveBox(down);
        if (!box || !box.clientWidth) return;
        const r = box.getBoundingClientRect();
        zoomAt(box, C.view.zoom * f, x - r.left, y - r.top);
      },
      zoomSettings: () => host.getZoomSettings?.() || {},
      // (the gesture cursors — grabbing, zoom-in / -out, ew-resize, a split's resize — are viewer-input.js's)
      // A second finger: the annotator's stroke is dropped, a timeline scrub ends where it is.
      abortOthers: () => {
        host.abortAnnot?.();
        if (C?.scrub) window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: C.scrub.pid }));
      },
    });
  }
  // A split drag, relative to the press: the split does not jump to the pointer, and Shift moves it slower
  // from where it is.
  function splitDrag(e, box, k){
    const r = box.getBoundingClientRect(), horiz = P.dir === "x";
    const d = { p0: C.splits[k], at: horiz ? e.clientX : e.clientY, span: horiz ? r.width : r.height, fine: e.shiftKey };
    return {
      cursor: horiz ? "resize-x" : "resize-y",
      move: (ev) => {
        if (!C || !box.isConnected || k >= C.splits.length) return; // (rebuilt mid-drag: the split is gone)
        const at = P.dir === "x" ? ev.clientX : ev.clientY;
        if (ev.shiftKey !== d.fine){ d.fine = ev.shiftKey; d.p0 = C.splits[k]; d.at = at; }
        const lo = k ? C.splits[k - 1] : 0, hi = k < C.splits.length - 1 ? C.splits[k + 1] : 1;
        C.splits[k] = clamp(d.p0 + (at - d.at) / Math.max(1, d.span) * (d.fine ? 0.1 : 1), lo, hi);
        place();
      },
    };
  }
  // Zoom to z keeping the box point (mx, my) — px from the box's top-left — where it is.
  function zoomAt(box, z, mx, my, base){
    const ref = frameLayer(), W = box.clientWidth, H = box.clientHeight;
    const rw = ref.nw || 1600, rh = ref.nh || 900, s0 = Math.min(W / rw, H / rh);
    const b = base || C.view;
    const ox = mx - W / 2, oy = my - H / 2;
    const u = b.cx + ox / (rw * s0 * b.zoom), v = b.cy + oy / (rh * s0 * b.zoom);
    z = clamp(z, 0.1, 64);
    C.view.zoom = z;
    C.view.cx = u - ox / (rw * s0 * z);
    C.view.cy = v - oy / (rh * s0 * z);
    place();
  }
  function hoverCursor(e){
    const k = e.pointerType === "mouse" && !host.annotating?.() ? splitNear(e) : -1;
    setCursor(C.stage, "hover", k < 0 ? null : P.dir === "x" ? "resize-x" : "resize-y");
  }
  // 100 % of the frame layer's (first visible chip's) own pixels.
  function actual(){
    const ref = frameLayer(), box = C.stage.querySelector(".cmp-box, .cmp-cell:not(.off)"); // (a hidden cell measures 0)
    if (!box || !ref.nw) return;
    C.view.zoom = 1 / Math.min(box.clientWidth / ref.nw, box.clientHeight / ref.nh);
    place();
  }

  // An open bar drop-down owns the keyboard (the host asks first, before its annotator / library keys): Esc and Tab
  // close it (not the comparison), ↑ / ↓ walk its rows, Space / Enter pick the focused one. True when used.
  function ddKey(e){
    if (!ddOpen()) return false;
    // (focus went elsewhere without a press — `/` to the library search: the menu closes, the field keeps its keys)
    const ae = document.activeElement;
    if (ae && ae !== document.body && !C.el.contains(ae)){ closeDd(); return false; }
    const dd = C.el.querySelector(".cmp-dd.open"), pop = dd.lastElementChild;
    if (hotkey(e, "Escape") || hotkey(e, "Tab") || hotkey(e, "Shift+Tab")){
      e.preventDefault(); closeDd(); dd.firstElementChild.focus({ preventScroll: true }); return true;
    }
    const down = hotkey(e, "ArrowDown");
    if (down || hotkey(e, "ArrowUp")){
      e.preventDefault();
      const bs = [...pop.querySelectorAll("button")], i = bs.indexOf(document.activeElement);
      bs[i < 0 ? (down ? 0 : bs.length - 1) : (i + (down ? 1 : bs.length - 1)) % bs.length]?.focus({ preventScroll: true });
      return true;
    }
    if ((hotkey(e, "Space") || hotkey(e, "Enter")) && pop.contains(document.activeElement)){
      e.preventDefault();
      if (!e.repeat) document.activeElement.click();
      return true;
    }
    return false;
  }
  function onKey(e){
    if (!C) return false;
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA"){
      // A field still focused under the overlay (library search, a closed pop) swallowed every key
      // and looked like compare had died. Only a visible field in this overlay owns the keyboard.
      const alive = C.el.contains(e.target) && e.target.offsetParent;
      if (alive) return true;
      try { e.target.blur(); } catch {}
    }
    if (ddKey(e)) return true;
    runHotkeys(e, [
      ["Escape", () => close()], ["KeyK", () => close()],
      ["Space", () => { if (!e.repeat) togglePlay(); }],
      ["Comma", () => step(-1)], ["Period", () => step(1)], ["ArrowLeft", () => step(-1)], ["ArrowRight", () => step(1)],
      ["Shift+Comma", () => step(-10)], ["Shift+Period", () => step(10)], ["Shift+ArrowLeft", () => step(-10)], ["Shift+ArrowRight", () => step(10)],
      ["Home", () => setT(range()[0])], ["End", () => setT(range()[1])],
      ["BracketLeft", () => shift(C.sel, -1)], ["BracketRight", () => shift(C.sel, 1)],
      ["Shift+BracketLeft", () => shift(C.sel, -10)], ["Shift+BracketRight", () => shift(C.sel, 10)],
      ["ArrowUp", () => selectStep(-1)], ["ArrowDown", () => selectStep(1)],
      ...LAYOUTS.map(([k, , combo]) => [combo, () => setPref("layout", k)]),
      ["KeyD", () => { if (stacked()) setPref("blend", P.blend === "difference" ? "over" : "difference"); else toast(T("compare.msg.blendStack")); }],
      ["KeyS", () => { if (stacked()) setPref("swipe", !P.swipe); else toast(T("compare.msg.swipeStack")); }],
      ["KeyT", () => { if (stacked()) setPref("thru", !P.thru); else toast(T("compare.msg.thruStack")); }],
      ["KeyV", () => { if (swiping()) setPref("dir", P.dir === "x" ? "y" : "x"); }],
      ["KeyX", () => { if (!e.repeat) flip(false); }], ["Shift+KeyX", () => { if (!e.repeat) flip(true); }], // (held: one turn, not a strobe)
      ["KeyF", () => fit()], ["Digit0", () => actual()],
      ["KeyH", () => toggleVis(C.sel)],
      ["Shift+KeyM", () => toggleMir("x")], ["Shift+KeyV", () => toggleMir("y")],
      ["KeyL", () => setPref("loop", !P.loop)],
    ]);
    // Everything else stays inside the compare view (the library / lightbox keys underneath
    // must not fire while it is on top), except the command palette.
    return !hotkey(e, "Ctrl+KeyK");
  }

  // What a note made here remembers (FORMAT.md `compare`): the files, their order (the first is on top), selected layer,
  // look and each clip's offset.
  function session(){
    if (!C) return null;
    const starts = {};
    for (const l of C.layers) if (isVideo(l.a) && l.start) starts[l.id] = l.start;
    // (Stack is written as "swipe" / "stack" — Swipe on / off — so an older Sight still opens the swipe look)
    const layout = stacked() ? (P.swipe ? "swipe" : "stack") : P.layout;
    // (`ref` = the first id, read only by a Sight before 0.114, which still has a reference layer: there it
    // makes the same layer the frame; this Sight ignores it)
    const ids = C.layers.map((l) => l.id);
    return { ids, ref: ids[0], sel: C.sel, layout, blend: P.blend, dir: P.dir, starts };
  }
  // The annotator stops: on the frame the selected clip is showing (its drawing is stored at that element
  // time), not the clock's snapped / drifted one.
  function pause(){
    dropClick();
    if (!C || !C.playing) return;
    C.playing = false;
    const l = layer(C.sel);
    // (a fast start: the copy has the frame on screen; the full file is parked ahead)
    // (a hidden layer's element is parked where it was hidden: not the clock)
    const m = !l || !l.vis || !isVideo(l.a) ? null : l.br ? (l.scrub && !l.scrub.hidden ? l.scrub : null) : l.media.find((x) => x._primary);
    // (minus the 0.1 frame syncVideos adds back, so a stop late in a frame does not move on to the next one)
    if (m && m.readyState >= 1 && !m.parentElement?.classList.contains("out")) C.T = l.start / C.fps + Math.max(0, m.currentTime - 0.1 / C.fps);
    else C.T = snapT(C.T);
    C.wait = false;
    C.syncNow = true;
    C.focusDirty = true;
    paintTime();
  }
  // The annotator moves the selected clip to its local time t (a note's frame, a frame step): the shared clock
  // follows, unsnapped (the clip's own frame grid can differ from compare's fps). Not clamped while the clips'
  // lengths are still unknown (a comparison just opened from a note).
  function seekLayer(id, t){
    const l = C && layer(id);
    if (!l) return;
    dropClick();
    const T = t + (isVideo(l.a) ? l.start / C.fps : 0);
    const [lo, hi] = range();
    C.playing = false;
    C.T = hi > lo ? clamp(T, lo, hi - 1e-3) : T; // (exactly at the end the clip counts as out and dims)
    C.syncNow = true;
    C.focusDirty = true;
    paintTime();
  }
  // (also on annotating on / off: a split's hover cursor is not the annotator's — the next move sets it again)
  function relayout(){ if (C){ setCursor(C.stage, "hover", null); requestAnimationFrame(() => place()); } }
  // The view on screen as a picture, for the annotator's screenshot: every visible layer where and how it is
  // shown (stacked layers or swipe regions, tiles, Difference, dimmed clips outside their span), split lines and
  // name labels. Stack: the box; tiles: the whole stage. ox / oy: the annotated surface's place in it (CSS px).
  function captureView(dpr){
    if (!C) return null;
    const root = stacked() ? C.stage.querySelector(".cmp-box") : C.stage;
    if (!root) return null;
    const R = root.getBoundingClientRect();
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(R.width * dpr)); cv.height = Math.max(1, Math.round(R.height * dpr));
    const cx = cv.getContext("2d");
    cx.fillStyle = "#000";
    cx.fillRect(0, 0, cv.width, cv.height);
    const rel = (el) => { const b = el.getBoundingClientRect(); return { x: b.left - R.left, y: b.top - R.top, w: b.width, h: b.height }; };
    const boxes = stacked() ? [root] : [...root.querySelectorAll(".cmp-cell")];
    for (const box of boxes){
      if (box.classList.contains("off")) continue;
      const B = rel(box);
      cx.save();
      cx.beginPath(); cx.rect(B.x * dpr, B.y * dpr, B.w * dpr, B.h * dpr); cx.clip();
      for (const ly of box.querySelectorAll(".cmp-ly")){
        if (ly.classList.contains("off")) continue;
        const m = ly.querySelector(".cmp-scrub:not([hidden])") || ly.querySelector(".cmp-m:not(.cmp-scrub)");
        if (!m) continue;
        cx.save();
        const cp = /inset\(([^)]*)\)/.exec(ly.style.clipPath || "");
        if (cp){
          const v = cp[1].trim().split(/\s+/).map((x) => parseFloat(x) / 100 || 0); // top right bottom left, in %
          const [t, r, b, l] = v.length === 4 ? v : [v[0], v[1] ?? v[0], v[2] ?? v[0], v[3] ?? v[1] ?? v[0]];
          cx.beginPath();
          cx.rect((B.x + l * B.w) * dpr, (B.y + t * B.h) * dpr, (1 - l - r) * B.w * dpr, (1 - t - b) * B.h * dpr);
          cx.clip();
        }
        if (ly.style.mixBlendMode === "difference") cx.globalCompositeOperation = "difference";
        const thru = box.classList.contains("thru");
        if (thru && ly.classList.contains("out")){ cx.restore(); continue; } // (not drawn, as on screen)
        const x = parseFloat(m.style.left) || 0, y = parseFloat(m.style.top) || 0, w = parseFloat(m.style.width) || 0, h = parseFloat(m.style.height) || 0;
        const nw = m.videoWidth || m.naturalWidth || w, nh = m.videoHeight || m.naturalHeight || h;
        // An opaque Stack layer is a group on screen: its picture over black, then blended. Drawn the same way
        // (a black layer first, then composited), so alpha pixels in Difference match the screen.
        let dst = cx, off = null;
        if (stacked() && !thru){
          off = document.createElement("canvas"); off.width = cv.width; off.height = cv.height;
          dst = off.getContext("2d");
          dst.fillStyle = "#000"; dst.fillRect(B.x * dpr, B.y * dpr, B.w * dpr, B.h * dpr);
        }
        if (nw && nh && w && h){
          const s = Math.min(w / nw, h / nh);
          try { dst.drawImage(m, (B.x + x + (w - nw * s) / 2) * dpr, (B.y + y + (h - nh * s) / 2) * dpr, nw * s * dpr, nh * s * dpr); } catch {}
        }
        if (off) cx.drawImage(off, 0, 0);
        cx.restore();
      }
      cx.restore();
    }
    cx.fillStyle = "rgba(255,255,255,.85)";
    for (const sp of root.querySelectorAll(".cmp-split")){
      const S = rel(sp), horiz = sp.classList.contains("x");
      if (horiz) cx.fillRect((S.x + S.w / 2 - 1) * dpr, 0, 2 * dpr, cv.height);
      else cx.fillRect(0, (S.y + S.h / 2 - 1) * dpr, cv.width, 2 * dpr);
    }
    cx.font = `${11 * dpr}px system-ui, sans-serif`;
    cx.textBaseline = "middle";
    for (const lb of root.querySelectorAll(".cmp-lbl")){
      if (lb.hidden || lb.classList.contains("off")) continue;
      const L = rel(lb), text = lb.textContent.trim();
      if (!L.w || !text) continue;
      cx.fillStyle = "rgba(0,0,0,.6)";
      cx.fillRect(L.x * dpr, L.y * dpr, L.w * dpr, L.h * dpr);
      const dot = lb.querySelector("i");
      if (dot){ const D = rel(dot); cx.fillStyle = dot.style.background || "#fff"; cx.beginPath(); cx.arc((D.x + D.w / 2) * dpr, (D.y + D.h / 2) * dpr, D.w / 2 * dpr, 0, Math.PI * 2); cx.fill(); }
      cx.fillStyle = "#fff";
      cx.fillText(text, (L.x + (dot ? rel(dot).w + 12 : 8)) * dpr, (L.y + L.h / 2) * dpr, Math.max(1, L.w - 20) * dpr);
    }
    const W = C.viewWrap ? rel(C.viewWrap) : { x: 0, y: 0 };
    return { cv, ox: W.x, oy: W.y };
  }
  // The "?" overlay's list (index.html shows it with key-help.js): the compare's own keys from onKey above, its mouse
  // and touch controls; with pictures only (no video) a left drag pans and the video rows are left out.
  function helpGroups(){
    const vid = !!C && vids().length > 0;
    const k = (key) => T("compare.help.key." + key), h = (key) => T("compare.help." + key);
    const midZoom = dragButtons(host.getZoomSettings?.() || {}).zoom === 1; // (the host's Zoom button setting)
    const zd = midZoom ? "middleDrag" : "rightDrag", pd = midZoom ? "rightDrag" : "middleDrag";
    return [
      { group: h("group.layout"), rows: [
        ...LAYOUTS.map(([, n, combo]) => [[combo.replace("Digit", "")], T(n)]),
        [["S"], h("swipe")],
        [["V"], h("dir")],
        [["D"], h("blend")],
        [["T"], h("thru")],
      ] },
      { group: h("group.layers"), rows: [
        [[k("layersBtn")], h("layersPanel")],
        [["↑", "↓"], h("selStep")],
        [["H"], h("hideSel")],
        [["X", "Shift+X"], h("flip")],
        [[k("clickChip")], h("clickChip")],
        [[k("ctrlClickChip")], h("solo")],
        [[k("middleClickChip"), "×"], h("remove")],
        [[k("dragChip")], h("reorder")],
        [["⤢"], h("open")],
        [[T("compare.add")], h("add")],
      ] },
      { group: h("group.view"), rows: [
        [[k("wheel"), k(zd)], h("zoom")],
        [vid ? [k(pd), k("altDrag")] : [k("drag"), k(pd)], h("pan")],
        [[k("doubleClick"), "F"], h("fit")],
        [["0"], h("actual")],
        [["Shift+M"], h("mirror")],
        [["Shift+V"], h("flipV")],
        ...(host.guides === false ? [] : [[[k("guides")], h("guides")]]),
        [[k("dragSplit")], h("split")],
        [[k("shiftHeld")], h("slow")],
        [[k("pinch")], h("pinch")],
      ] },
      ...(vid ? [{ group: h("group.video"), rows: [
        [["Space", k("click")], h("play")],
        [[k("drag")], h("scrub")],
        [[k("ctrlHeld")], h("snap")],
        [[",", "."], h("step")],
        [["Shift+,", "Shift+."], h("step10")],
        [["Home", "End"], h("ends")],
        [["L", k("loopBtn")], h("loop")],
        [[k("fpsBtn")], h("rate")],
        [["[", "]"], h("offset")],
        [[k("dragOffset")], h("dragOffset")],
        [[k("clickTick")], h("tick")],
      ] }] : []),
      { group: h("group.gen"), rows: [
        ...(host.showHelp ? [[["?"], h("toggle")]] : []),
        ...(host.onAnnotButton ? [[["A"], h("annotate")], [["C"], h("notes")], [["Shift+H"], h("eye")]] : []),
        [["Esc", "K"], h("close")],
        ...(host.paintModes ? [[[k("mode")], h("mode")]] : []),
        ...(host.toggleLib ? [[["Tab", "◧"], h("lib")]] : []),
        [["Ctrl+K"], h("palette")],
      ] },
    ];
  }

  return { open, add, close, isOpen: () => !!C, onKey, helpGroups, session, pause, seekLayer, relayout, setMarks, setDraws, setHostMarks, selectedId: () => C?.sel || null, wantsPress, captureView,
    selTime, layersHaveDraws, syncDraws: paintDraws, isPlaying: () => !!C?.playing,
    ready: () => C?.fpsReady || Promise.resolve(), ddKey: (e) => !!C && ddKey(e) };
}

let injected = false;
function injectStyles(){
  if (injected) return;
  injected = true;
  const st = document.createElement("style");
  st.textContent = `
.cmp { position: fixed; inset: 0; z-index: 60; display: flex; flex-direction: column; background: #050506; color: var(--fg); opacity: 0; transition: opacity 140ms ease; font-size: 12px; }
.cmp.on { opacity: 1; }
/* host.container: the compare fills the host's element (its top bar stays the host's) */
.cmp.cmp-in { position: absolute; inset: 0; }
.cmp-bar { display: flex; align-items: center; gap: 12px; padding: 8px 16px; border-bottom: 1px solid var(--border); background: var(--surface, #1b1c20); flex: none; flex-wrap: wrap; }
/* (a narrow compare — beside the library — wraps its bar instead of squeezing the buttons' labels; --bar-h follows) */
.cmp-bar > * { flex-shrink: 0; }
.cmp-bar > .cmp-hint { flex-shrink: 1; }
.cmp-bar > b { font-size: 13px; margin-right: 4px; }
.cmp-hint { flex: 1; min-width: 0; color: var(--subtle); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: right; }
.cmp-b { height: 28px; min-width: 28px; padding: 0 9px; border-radius: 7px; color: var(--muted); background: var(--surface-2); font-size: 12px; white-space: nowrap; }
.cmp-b:hover { color: var(--fg); }
.cmp-b.on { color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
.cmp-b[hidden] { display: none; }
.cmp-b:disabled { opacity: .4; cursor: default; color: var(--muted); }
.cmp-b:disabled.on { box-shadow: none; }
.cmp-ib { display: inline-flex; align-items: center; justify-content: center; }
.cmp-b.cmp-ib { padding: 0 5px; }
/* Bar drop-downs (layout, swipe): an icon + ▾; the menu names the options. */
.cmp-dd { position: relative; display: inline-flex; flex: none; }
.cmp-ddb { display: inline-flex; align-items: center; gap: 3px; padding: 0 5px 0 6px; }
.cmp-ddb .car { font-size: 9px; color: var(--muted); }
.cmp-dd.open > .cmp-ddb { color: var(--fg); box-shadow: inset 0 0 0 1px var(--border); }
.cmp-dd.open > .cmp-ddb.on { color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
.cmp-ddpop { position: absolute; top: calc(100% + 4px); left: 0; z-index: 130; min-width: 190px; display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: var(--surface, #1b1c20); border: 1px solid var(--border); border-radius: 9px; box-shadow: 0 10px 28px rgba(0,0,0,.45); }
.cmp-ddpop button { display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 10px 0 6px; border-radius: 6px; color: var(--fg); background: none; font-size: 12px; text-align: left; white-space: nowrap; }
.cmp-ddpop button:hover, .cmp-ddpop button:focus-visible { background: var(--surface-2); outline: none; }
.cmp-ddpop button.on { color: var(--accent); }
.cmp-ddpop .chk { width: 12px; flex: none; text-align: center; }
.cmp-ddpop svg { flex: none; }
.cmp-ddpop .nm { flex: 1; }
.cmp-ddpop kbd { margin-left: 12px; color: var(--subtle, var(--muted)); font: 11px var(--font, inherit); }
@media (pointer: coarse) { .cmp-ddpop button { height: 44px; } }
.cmp-bar [hidden] { display: none !important; } /* (a host's own .btn rules must not show a button the compare hid) */
.cmp-stage { flex: 1; min-height: 0; position: relative; overflow: hidden; display: grid; gap: 2px; background: #000; touch-action: none; user-select: none; }
.cmp-stage.lay-grid, .cmp-stage.lay-row, .cmp-stage.lay-col { grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); grid-template-rows: repeat(var(--rows), minmax(0, 1fr)); background: #19191c; }
.cmp-box, .cmp-cell { position: relative; overflow: hidden; background: #000; isolation: isolate; min-width: 0; min-height: 0; }
/* Blend stays in the stack. Each layer's drawings (.an-layer / .cmp-draws) live in .cmp-ly. */
.cmp-stack { position: absolute; inset: 0; isolation: isolate; z-index: 0; }
.cmp-ly.off, .cmp-cell.off, .cmp-lbl.off { display: none !important; }
.cmp-cell.sel { box-shadow: inset 0 0 0 1px var(--accent); }
/* isolation: the scrub proxy is z-index 2 so it paints over its own file. The bottom layer is not
   clipped. Without a stacking context here its proxy joins the box and covers every other swipe
   region, so a drag shows only the bottom layer. */
.cmp-ly { position: absolute; inset: 0; pointer-events: none; isolation: isolate; }
.cmp-draws { position: absolute; inset: 0; pointer-events: none; z-index: 3; overflow: hidden; }
.cmp-draws svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
/* Stack: a layer covers the ones below it whole (black past its picture / under its alpha) unless See-through
   is on; then a clip outside its span is not drawn. Tile cells: an out clip just shows its edge frame. */
.cmp-box:not(.thru) .cmp-ly { background: #000; }
.cmp-box.thru .cmp-ly.out .cmp-m { clip-path: inset(50%); } /* (a clip-path, not opacity: see syncVideos) */
.cmp-box.thru .cmp-ly.out .cmp-draws, .cmp-box.thru .cmp-ly.out .an-layer { visibility: hidden; }
.cmp-m { position: absolute; object-fit: contain; max-width: none; image-rendering: auto;
  /* Windows promotes a plain <video> to a hardware overlay. Only a couple of those exist, so the
     clips that do not get one keep their old picture until playback stops. The overlay is also a
     window of its own: in Column it lands on the timeline and the drag is cancelled. A clip on the
     element keeps every clip on the normal compositor. */
  clip-path: inset(0); }
.cmp-scrub { z-index: 2; pointer-events: none; }
.cmp-lbl { position: absolute; left: 10px; top: 10px; z-index: 4; display: flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px; background: rgb(0 0 0 / .62); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; }
.cmp-lbl[hidden] { display: none; }
.cmp-lbl i, .cmp-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; display: inline-block; }
.cmp-split { position: absolute; z-index: 5; pointer-events: none; }
.cmp-split.x { top: 0; bottom: 0; width: 0; border-left: 1.5px solid rgb(255 255 255 / .9); box-shadow: 0 0 0 .5px rgb(0 0 0 / .6); }
.cmp-split.y { left: 0; right: 0; height: 0; border-top: 1.5px solid rgb(255 255 255 / .9); box-shadow: 0 0 0 .5px rgb(0 0 0 / .6); }
.cmp-split b { position: absolute; width: 14px; height: 30px; border-radius: 7px; background: #fff; box-shadow: 0 1px 6px rgb(0 0 0 / .6); }
.cmp-split.x b { left: -8px; top: calc(50% - 15px); }
.cmp-split.y b { top: -8px; left: calc(50% - 15px); width: 30px; height: 14px; }
.cmp-stage.lay-stack { grid-template: minmax(0, 1fr) / minmax(0, 1fr); }
.cmp-empty { display: grid; place-items: center; color: var(--subtle); }
.cmp-foot { flex: none; position: relative; border-top: 1px solid var(--border); background: var(--surface, #1b1c20); padding: 8px 16px; display: flex; flex-direction: column; gap: 8px; }
.cmp-tl { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; } /* (a narrow frame, e.g. a phone: the track wraps onto a row of its own) */
.cmp-tl.novid > :not(.cmp-lpb) { display: none; } /* (stills: only the layers panel's button) */
.cmp-time { min-width: 150px; text-align: center; }
/* The track, its lanes / marks / playhead, the clock text and the loop / speed buttons: video-timeline.js (.tline,
   .tl-*), the same as the lightbox's video bar. */
.cmp-trk { flex: 1 1 240px; min-width: 0; display: flex; flex-direction: column; }
.cmp-tl.hm { align-items: flex-end; }
/* host marks (setHostMarks): a band of its own above the track; each button a finger wide and tall */
.cmp-hmks { position: relative; height: 44px; }
.cmp-hmks[hidden] { display: none; }
.cmp-hmk { position: absolute; top: 0; height: 44px; min-width: 44px; padding: 0; border: 0; background: transparent; cursor: pointer; touch-action: manipulation; }
.cmp-hmk:hover, .cmp-hmk:focus-visible { background: rgb(255 255 255 / .06); border-radius: 6px; outline: none; }
.cmp-hmk .pin { position: absolute; bottom: 0; width: 12px; height: 18px; margin-left: -6px; background: var(--mk, var(--accent, #4c9aff)); clip-path: polygon(0 0, 100% 0, 100% 62%, 50% 100%, 0 62%); }
.cmp-hmk .rng { position: absolute; bottom: 0; height: 8px; pointer-events: none; /* (past the button: never a target) */ min-width: 2px; border-radius: 3px 3px 0 0; background: var(--mk, var(--accent, #4c9aff)); opacity: .85; }
.cmp-hmk b { position: absolute; top: 2px; left: 50%; transform: translateX(-50%); min-width: 16px; padding: 0 4px; border-radius: 8px; font: 600 10px/16px var(--font, sans-serif); color: #111; background: var(--fg, #e9eaec); }
.cmp-snd { position: relative; flex: none; display: inline-flex; }
.cmp-sndb.scrub { color: var(--accent, #4c9aff); }
.cmp-vpop { position: absolute; left: 50%; bottom: calc(100% + 8px); width: 30px; height: 112px; transform: translateX(-50%); border-radius: 8px; background: var(--surface-2, #26272c); border: 1px solid var(--border, #333); box-shadow: 0 8px 24px rgb(0 0 0 / .4); overflow: hidden; pointer-events: none; z-index: 5; }
.cmp-vpop[hidden] { display: none; }
.cmp-vpop i { position: absolute; left: 0; right: 0; bottom: 0; background: var(--accent, #4c9aff); opacity: .85; }
.cmp-vpop b { position: absolute; left: 0; right: 0; top: 4px; text-align: center; font-size: 10px; font-weight: 500; color: var(--fg, #e9eaec); mix-blend-mode: difference; }
/* The lanes scroll inside the track (paintTimeline sets each lane's top and the track's height); the marks and the
   playhead stay over the whole track. touch-action: none again — a scroller resets the inherited one (Chromium), and a
   finger's native pan would cancel the scrub; the touch lane scroll is the track's own (track pointerdown). No scrollbar (it would narrow the lanes): a fade on the edge with more. */
.tline .cmp-spans { position: absolute; inset: 0; touch-action: none; overflow: hidden auto; scrollbar-width: none; overscroll-behavior: contain; }
.tline .cmp-spans::-webkit-scrollbar { display: none; }
.tline .cmp-spans.dn { -webkit-mask-image: linear-gradient(#000 calc(100% - 7px), transparent); mask-image: linear-gradient(#000 calc(100% - 7px), transparent); }
.tline .cmp-spans.up { -webkit-mask-image: linear-gradient(transparent, #000 7px); mask-image: linear-gradient(transparent, #000 7px); }
.tline .cmp-spans.up.dn { -webkit-mask-image: linear-gradient(transparent, #000 7px, #000 calc(100% - 7px), transparent); mask-image: linear-gradient(transparent, #000 7px, #000 calc(100% - 7px), transparent); }
.tline .cmp-spans > .tl-lane.cmp-lane { height: 4px; }
.cmp-lsz { position: absolute; left: 0; width: 1px; height: 3px; pointer-events: none; }
.cmp-mks { position: absolute; inset: 0; pointer-events: none; }
/* The layers panel: Sight's lightbox panel (.v3d-panel: look, max height, scrolls when it overflows), over the
   picture above the timeline's left end; the chips are a vertical stack, the first (top of the stack) first. */
.cmp-foot > .cmp-lpan { position: absolute; left: 16px; right: auto; top: auto; bottom: calc(100% + 8px); width: max-content; min-width: 260px; max-width: min(460px, calc(100% - 32px)); max-height: min(520px, calc(var(--cmp-stage-h, 60vh) - 16px)); overflow: auto; z-index: 6; padding: 6px; border-radius: 12px; background: rgb(18 18 20 / .92); border: 1px solid var(--border); box-shadow: 0 24px 64px rgb(0 0 0 / .5); }
.cmp-foot > .cmp-lpan[hidden] { display: none; }
.cmp-layers { display: flex; flex-direction: column; gap: 4px; align-items: stretch; }
.cmp-chip { display: flex; align-items: center; gap: 4px; height: 30px; flex: none; padding: 0 6px 0 9px; border-radius: 8px; background: var(--surface-2); border: 1px solid transparent; cursor: pointer; }
.cmp-chip .cmp-nm { flex: 1; max-width: none; }
.cmp-layers > .cmp-addb { align-self: flex-start; }
.cmp-chip.sel { border-color: var(--accent); }
.cmp-chip { touch-action: pan-y; -webkit-touch-callout: none; user-select: none; } /* (pan-y: the panel scrolls on touch; a held chip cancels it) */
.cmp-chip.lift { opacity: .7; transform: scale(1.04); box-shadow: 0 6px 18px rgb(0 0 0 / .5); }
.cmp-chip.dnd-b { box-shadow: inset 0 3px 0 var(--accent); }
.cmp-chip.dnd-a { box-shadow: inset 0 -3px 0 var(--accent); }
.cmp-chip.off { opacity: .5; }
.cmp-nm { min-width: 0; max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-right: 2px; }
.cmp-chip button { height: 22px; min-width: 20px; padding: 0 3px; border-radius: 5px; color: var(--muted); font-size: 12px; }
.cmp-chip button:hover { color: var(--fg); background: var(--surface-3, #2a2b31); }
.cmp-chip button.on { color: #ffd60a; }
.cmp-off { display: inline-flex; align-items: center; gap: 1px; padding: 0 2px; border-radius: 5px; background: rgb(0 0 0 / .25); }
.cmp-off em { font-style: normal; min-width: 38px; padding: 0 3px; text-align: center; font-variant-numeric: tabular-nums; cursor: ew-resize; touch-action: none; }
.cmp-off em.drag { color: var(--accent); }
.cmp-bar .btn.on { color: var(--accent); border-color: var(--accent); }
.cmp-bar .an-btn { position: relative; }
.cmp-ghost { position: fixed; z-index: 70; pointer-events: none; opacity: .92; box-shadow: 0 8px 22px rgb(0 0 0 / .55); background: var(--surface-2, #26272c); border-color: var(--accent) !important; }
.cmp-offin { width: 44px; font: inherit; color: var(--fg); background: var(--bg, #111); border: 1px solid var(--accent); border-radius: 4px; padding: 0 3px; outline: none; }
.cmp-menu { position: fixed; z-index: 61; display: flex; flex-direction: column; padding: 4px; min-width: 220px; max-height: 50vh; overflow: auto; border-radius: 10px; background: rgb(22 22 25 / .97); border: 1px solid var(--border); box-shadow: 0 20px 50px rgb(0 0 0 / .5); }
.cmp-menu[hidden] { display: none; }
.cmp-menu button { text-align: left; padding: 7px 10px; border-radius: 6px; color: var(--fg); font-size: 12px; }
.cmp-menu button:hover { background: var(--surface-2); }
.cmp-toast { position: fixed; left: 50%; bottom: 120px; transform: translateX(-50%); z-index: 62; padding: 7px 14px; border-radius: 999px; background: rgb(10 10 11 / .85); border: 1px solid var(--border); pointer-events: none; opacity: 0; transition: opacity 160ms ease; }
.cmp-toast.on { opacity: 1; }
/* host.container: the menu and the compare's toast inside it (Sight: fixed on the window, also beside the library) */
.cmp-in > .cmp-menu, .cmp-in > .cmp-toast { position: absolute; }
`;
  document.head.appendChild(st);
}
