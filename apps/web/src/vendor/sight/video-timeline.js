// The video timeline and its controls — one look for every video viewer: the lightbox's bar (viewers/video-bar.js:
// a single clip, a sequence's clip) and the compare's timeline (compare.js).
//   - the track (.tline): a thin lane per clip (.tl-lane: the clip's colour faint, its RAM in green, .tl-caches),
//     a tick per frame with drawings (short) or a note (tall) in the lane's colour (.tl-mk[.note], colour --mk),
//     the playhead (.tl-head); laneHtml() / markHtml() write them
//   - the clock text (.tl-time) and the icon buttons (.tl-ib)
//   - the loop button's icon (loopIcon: loop / play once)
//   - the speed button (.tl-fps, bindRate / paintRate, as the phone app's): the frame rate it plays at;
//     drag up / down = speed (×0.1 … ×4), click = the nearest common frame rate, right-click / long press = the
//     clip's own rate, the wheel = the next / previous common rate.
// Relative imports only: Coreline vendors compare.js and what it imports (docs/ARCHITECTURE.md, Compare host).

export const LANE_COLORS = ["#4c9aff", "#ff9f0a", "#34c759", "#ff453a", "#af52de", "#32ade6", "#ffd60a", "#ff6482"];

const CSS = `
.tline { position: relative; min-width: 0; height: 26px; border-radius: 6px; background: var(--surface-2, #26272c); cursor: pointer; overflow: hidden; touch-action: none; }
.tline .tl-lane { position: absolute; height: 4px; border-radius: 2px; overflow: hidden; pointer-events: none; }
.tline .tl-lane:nth-child(1) { top: 3px; } .tline .tl-lane:nth-child(2) { top: 8px; } .tline .tl-lane:nth-child(3) { top: 13px; } .tline .tl-lane:nth-child(4) { top: 18px; }
.tline .tl-lane:nth-child(n+5) { top: 21px; height: 2px; }
.tline .tl-lane > i { position: absolute; inset: 0; opacity: .35; }
.tline .tl-caches { position: absolute; inset: 0; }
.tline .tl-caches i { position: absolute; top: 0; bottom: 0; background: #2f9d5b; }
.tline .tl-mk { position: absolute; top: 0; bottom: 0; width: 11px; margin-left: -5.5px; cursor: pointer; z-index: 1; pointer-events: auto; }
.tline .tl-mk::after { content: ""; position: absolute; left: 4.5px; width: 2px; top: 14px; bottom: 2px; border-radius: 1px; background: var(--mk, #f5c542); }
.tline .tl-mk.note::after { top: 8px; }
.tline .tl-mk.txt::before { content: ""; position: absolute; left: 3px; top: 1px; width: 5px; height: 5px; border-radius: 50%; background: var(--mk, #f5c542); }
.tline .tl-head { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: #fff; box-shadow: 0 0 3px rgb(0 0 0 / .8); pointer-events: none; z-index: 2; }
.tl-time { font-size: 13px; color: var(--fg, #e9eaec); font-variant-numeric: tabular-nums; white-space: nowrap; }
.tl-ib { position: relative; flex: none; width: 28px; height: 26px; padding: 0; display: grid; place-items: center; border: 0; border-radius: 6px; background: transparent; color: var(--subtle, #7b7c80); cursor: pointer; touch-action: none; }
.tl-ib:hover { color: var(--fg, #e9eaec); background: var(--surface-3, #303136); }
.tl-ib.on { color: var(--accent, #4c9aff); }
.tl-ib[hidden] { display: none; }
.tl-ib svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
.tl-fps { flex: none; height: 26px; min-width: 50px; padding: 0 5px; border: 0; border-radius: 6px; background: transparent; color: var(--muted, #a8a9ac); font: inherit; font-size: 13px; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; cursor: ns-resize; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.tl-fps small { font-size: 10px; margin-left: 2px; opacity: .75; }
.tl-fps:hover { color: var(--fg, #e9eaec); background: var(--surface-3, #303136); }
.tl-fps.on { color: var(--accent, #4c9aff); }
`;
export function ensureTimelineCss(){
  if (typeof document === "undefined" || document.getElementById("sight-tl-css")) return;
  const st = document.createElement("style");
  st.id = "sight-tl-css";
  st.textContent = CSS;
  document.head.append(st);
}
ensureTimelineCss();

const attr = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// A clip's lane: left / width in % of the track, its colour, the RAM runs (video-cache-bar.js cacheBarHtml), the
// attributes it carries (e.g. data-id) and a tooltip. cls: extra classes (a viewer's own selector).
export function laneHtml({ left = 0, width = 100, color = LANE_COLORS[0], caches = "", cachesCls = "", title = "", attrs = "", cls = "" } = {}){
  return `<span class="tl-lane${cls ? " " + cls : ""}" ${attrs} style="left:${left}%;width:${Math.max(0, width)}%"${title ? ` title="${attr(title)}"` : ""}>` +
    `<i style="background:${color}"></i><span class="tl-caches${cachesCls ? " " + cachesCls : ""}">${caches}</span></span>`;
}
// A frame mark at x % of the track: a short tick (drawings) or a tall one (note), in `color` (else the inherited --mk);
// cls "txt" adds a dot on top: a picture text typed there for the note in the making (annotate.js marks()).
export function markHtml({ x, note = false, color = "", title = "", attrs = "", cls = "" }){
  return `<i class="tl-mk${note ? " note" : ""}${cls ? " " + cls : ""}" ${attrs} style="left:${Number(x).toFixed(4)}%${color ? `;--mk:${color}` : ""}"${title ? ` title="${attr(title)}"` : ""}></i>`;
}

const LOOP_SVG = {
  loop: '<path d="M17 3l3 3-3 3"/><path d="M4 11.5V10a4 4 0 0 1 4-4h12"/><path d="M7 21l-3-3 3-3"/><path d="M20 12.5V14a4 4 0 0 1-4 4H4"/>',
  once: '<path d="M3.5 12h12"/><path d="m11.5 7.5 4.5 4.5-4.5 4.5"/><path d="M20 6v12"/>',
};
// The loop button's icon: round arrows while looping, an arrow to a bar when it plays once and stops.
export const loopIcon = (on) => `<svg viewBox="0 0 24 24" aria-hidden="true">${LOOP_SVG[on ? "loop" : "once"]}</svg>`;
// Paints a loop button (b.dataset.ico caches the state): the icon, `on`, the tooltip.
export function paintLoop(b, on, title){
  if (!b) return;
  const k = on ? "loop" : "once";
  if (b.dataset.ico !== k){ b.dataset.ico = k; b.innerHTML = loopIcon(on); }
  b.classList.toggle("on", !!on);
  if (title && b.title !== title){ b.title = title; b.setAttribute("aria-label", title); }
}

// A press-and-drag / tap / right-click control on a small element. o: begin(), move(dy since the press), tap(e),
// ctx(x, y) (a mouse's right click, or a touch's long press), wheel(dir: 1 up, -1 down). It keeps the pointer to
// itself (the stage under it does not see it).
export function pressGesture(b, o){
  let st = null, mouse = false;
  b.style.touchAction = "none";
  b.addEventListener("contextmenu", (e) => { e.preventDefault(); if (mouse && o.ctx) o.ctx(e.clientX, e.clientY); });
  b.addEventListener("pointerdown", (e) => {
    mouse = e.pointerType === "mouse";
    if (e.button !== 0 || st) return;
    e.preventDefault(); e.stopPropagation();
    st = { id: e.pointerId, x: e.clientX, y: e.clientY, drag: false, held: false, far: false };
    try { b.setPointerCapture(e.pointerId); } catch {}
    if (!mouse && o.ctx) st.ht = setTimeout(() => { if (st && !st.drag && !st.far){ st.held = true; o.ctx(st.x, st.y); } }, 500);
    if (o.begin) o.begin();
  });
  b.addEventListener("pointermove", (e) => {
    if (!st || e.pointerId !== st.id) return;
    const dy = e.clientY - st.y;
    if (Math.hypot(e.clientX - st.x, dy) > 8){ st.far = true; clearTimeout(st.ht); }
    if (o.move && !st.drag && Math.abs(dy) > 6 && !st.held){ st.drag = true; clearTimeout(st.ht); }
    if (st.drag) o.move(dy);
  });
  const end = (e) => {
    if (!st || e.pointerId !== st.id) return;
    clearTimeout(st.ht);
    const s0 = st; st = null;
    if (e.type === "pointerup" && !s0.drag && !s0.held && !s0.far && o.tap) o.tap(e);
  };
  b.addEventListener("pointerup", end); b.addEventListener("pointercancel", end); b.addEventListener("lostpointercapture", end);
  b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); });
  if (o.wheel) b.addEventListener("wheel", (e) => { e.preventDefault(); o.wheel(e.deltaY < 0 ? 1 : -1); }, { passive: false });
}

// ---- speed -----------------------------------------------------------------------------------------------
// The speed is a playback rate (×0.1 … ×4) shown as the frame rate it plays at (the clip's fps × rate).
export const RATE_MIN = 0.1, RATE_MAX = 4;
export const COMMON_FPS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 12.5, 15, 20, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 72, 90, 100, 120];
export const clampRate = (r) => {
  r = Math.min(RATE_MAX, Math.max(RATE_MIN, Number(r) || 1));
  return Math.abs(r - 1) < 0.004 ? 1 : r;
};
const commonFor = (fps) => COMMON_FPS.filter((c) => c / fps >= RATE_MIN && c / fps <= RATE_MAX);
// The rate of the common frame rate nearest (by ratio) to the one it plays at; the clip's own fps → 1.
export function snapRate(fps, rate){
  const ok = commonFor(fps), f = fps * rate;
  if (!ok.length) return rate;
  const best = ok.reduce((a, c) => Math.abs(Math.log(c / f)) < Math.abs(Math.log(a / f)) ? c : a, ok[0]);
  return Math.abs(best - fps) / fps < 1e-3 ? 1 : best / fps;
}
// The next (dir 1) / previous (dir -1) common frame rate from the one it plays at.
export function stepRate(fps, rate, dir){
  const ok = commonFor(fps), f = fps * rate;
  const c = dir > 0 ? ok.find((x) => x > f * 1.001) : [...ok].reverse().find((x) => x < f * 0.999);
  if (c == null) return rate;
  return Math.abs(c - fps) / fps < 1e-3 ? 1 : c / fps;
}
export const fmtFps = (f) => Math.abs(f - Math.round(f)) < 0.005 ? String(Math.round(f)) : f < 10 ? f.toFixed(2).replace(/0$/, "") : String(Math.round(f * 100) / 100);
// Paints the speed button: "25 fps" ("≈25" while the clip's rate is a guess), accent while not the clip's own.
// title(rate) → the tooltip.
export function paintRate(b, fps, known, rate, title){
  if (!b) return;
  const txt = (known ? "" : "≈") + fmtFps(fps * rate);
  const k = `${txt}|${rate}`;
  if (b.dataset.v === k) return;
  b.dataset.v = k;
  b.textContent = txt;
  const sm = document.createElement("small");
  sm.textContent = "fps";
  b.append(sm);
  b.classList.toggle("on", rate !== 1);
  const tt = title ? title(rate) : "";
  b.title = tt;
  b.setAttribute("aria-label", tt);
}
// Wires a speed button. o: fps() → the clip's frame rate, rate() → the rate now, set(rate).
export function bindRate(b, o){
  let r0 = 1;
  pressGesture(b, {
    begin: () => { r0 = o.rate(); },
    move: (dy) => o.set(clampRate(r0 * Math.pow(2, -dy / 110))),
    tap: () => o.set(clampRate(snapRate(o.fps(), o.rate()))),
    ctx: () => o.set(1),
    wheel: (d) => o.set(clampRate(stepRate(o.fps(), o.rate(), d))),
  });
}
