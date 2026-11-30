// The text plate over a full-screen picture: a note's text (the topic) and the text of the picture
// shown (FORMAT.md `captions`), on a half-transparent plate. Shared by Sight's lightbox
// (annotate.js) and the phone app's viewer (mobile/js/app.js, published as core/caption-plate.js).
//
//   - Bottom centre, 80 % of the width; more than five lines scroll inside it, with no scrollbar: while
//     there is more text below, the last line shown fades out (a mask: the plate's size never changes with
//     the scroll). A host may move it:
//     --scp-bx / --scp-bw (left edge / width at the foot; the phone puts it at the left edge and
//     narrows it on small screens, clear of its pencil), --scp-lt (top of the plate on the left
//     side; the phone keeps it below its Back button),
//     --scp-rb (bottom of the plate on the right side; the phone lifts it over the pencil), --scp-rt
//     (the least room above it there; the reviewer page keeps it below its download button), and
//     --scp-b / --scp-t / --scp-l / --scp-r (distance from each side), --scp-bmax (the widest a resized bottom
//     plate may be; default the host less 24 px), --scp-bxmin (its leftmost edge; default 4 px).
//   - A tap on the plate folds it into a round icon at the same side; a tap on the icon opens it.
//   - Dragging the plate or the icon sticks it to the nearest of the four sides when let go. On the
//     left / right side the plate is 80 % high and 25 % wide. While the text is longer than the plate
//     shows, a drag on the text scrolls it and only the head (number / label) moves the plate.
//   - The text scrolls by the wheel, a drag on it (finger natively; mouse / pen move the words with the
//     pointer), or a middle-button drag anywhere on the plate (as Sight's other lightbox panels, index.html attachPanScroll) instead of the browser's
//     autoscroll.
//   - Resizable: a small bar just outside the middle of the plate's free edge (towards the picture's middle):
//     dragging it moves that edge and corner as the pointer goes — up / down sets a top / bottom plate's height
//     and sideways its width (it stays centred, so it grows on both sides); on a side plate sideways sets the
//     width, up / down the height. Never past the host's room (--scp-bmax: the widest a bottom plate may be). One size for
//     the top / bottom sides, one for left / right, in shares of the host (so it follows the window); a
//     double click / double tap on the grip puts the default size back.
//   - Side, folded state and size are a per-device convenience (localStorage, `storeKey`).
//
// createPlate(parent, {storeKey, t}) → {el, set(c), destroy(), editing()}. `parent` must be positioned; `t(key)` gives
// its texts (labels.js keys "plate.*"; the annotator passes its own, so a host's host.t reaches them too);
// the plate fills it (pointer-transparent except the plate / icon). c = null hides it, else
// {key, num, cls, label, theme, text, placeholder, onEdit() | onSave(text)}: num / cls — the note's
// number and state class (open / progress / done), label — which picture ("0:01.05", "View 2"),
// theme — the note's text, text — the picture's own text; onEdit: the host edits the text itself
// (the phone's sheet); onSave: the plate edits it in place (Enter saves, Shift+Enter new line, Esc
// cancels). `key` names the picture: a set() with the same content does nothing.

import { hotkey } from "./keys.js";
// Its texts: English defaults; the annotator passes opts.t (labels.js "plate.*", the same texts). No import of
// labels.js here: the review page and the phone app inline this file as a plain script (review.py plate_js).
const PLATE_TEXT = { "plate.edit": "Text for this picture", "plate.resize": "Drag to resize (double-click: default size)", "plate.show": "Show the text" };
const plateEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const SIDES = ["b", "t", "l", "r"];
const ICON_TEXT = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 11h16M4 16h10"/></svg>`;
const ICON_EDIT = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

let styled = false;
function injectStyles(){
  if (styled) return;
  styled = true;
  const st = document.createElement("style");
  st.textContent = `
.scp { position: absolute; inset: 0; pointer-events: none; z-index: 6; --scp-a: .62; }
.scp[hidden] { display: none; }
.scp-plate, .scp-icon { position: absolute; pointer-events: auto; touch-action: none; user-select: none; -webkit-user-select: none; box-sizing: border-box; color: #fff; background: rgb(16 16 18 / var(--scp-a)); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); box-shadow: 0 4px 18px rgb(0 0 0 / .25); cursor: grab; }
.scp-drag { cursor: grabbing; transition: none !important; }
.scp-pan, .scp-pan * { cursor: grabbing !important; }
.scp-plate { display: flex; flex-direction: column; gap: 3px; padding: 7px 12px 9px; border-radius: 12px; font: 13.5px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif; }
.scp.b .scp-plate, .scp.t .scp-plate { left: 10%; width: 80%; }
.scp.b .scp-plate { left: var(--scp-bx, 10%); width: var(--scp-bw, 80%); }
.scp.b .scp-plate { bottom: var(--scp-b, 12px); }
.scp.t .scp-plate { top: var(--scp-t, 12px); }
.scp.l .scp-plate, .scp.r .scp-plate { top: 10%; height: 80%; width: 25%; min-width: 96px; }
.scp.l .scp-plate { left: var(--scp-l, 12px); top: var(--scp-lt, 10%); height: min(80%, calc(100% - var(--scp-lt, 10%) - 12px)); }
.scp.r .scp-plate { right: var(--scp-r, 12px); top: auto; bottom: var(--scp-rb, 10%); height: min(80%, calc(100% - var(--scp-rb, 10%) - var(--scp-rt, 12px))); }
.scp-head { display: flex; align-items: center; gap: 8px; min-height: 22px; font-size: 12px; opacity: .9; }
.scp-num { flex: none; min-width: 20px; height: 20px; padding: 0 5px; box-sizing: border-box; border-radius: 10px; display: grid; place-items: center; font-weight: 700; font-size: 11.5px; background: #ff453a; color: #fff; }
.scp-num.progress { background: #ff9f0a; color: #000; }
.scp-num.done { background: #30d158; color: #000; }
.scp-lab { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
.scp-edit { flex: none; width: 26px; height: 26px; margin: -3px -6px -3px 0; border: 0; border-radius: 13px; padding: 0; display: grid; place-items: center; background: transparent; color: inherit; cursor: pointer; }
.scp-edit:hover { background: rgb(255 255 255 / .16); }
.scp-body { overflow-y: auto; overscroll-behavior: contain; white-space: pre-wrap; overflow-wrap: anywhere; -webkit-overflow-scrolling: touch; scrollbar-width: none; }
.scp-body::-webkit-scrollbar { display: none; }
.scp-body.more { -webkit-mask-image: linear-gradient(#000 calc(100% - 1.2em), transparent); mask-image: linear-gradient(#000 calc(100% - 1.2em), transparent); }
.scp.b .scp-body, .scp.t .scp-body { max-height: calc(1.35em * 5); }
/* A size set by the grip (.sz; --scp-uw / --scp-uh, shares of the host), never past the host's room: a bottom
   plate at most --scp-bmax wide (the phone / reviewer page keep their pencil / button free) and clear of
   --scp-t above; a side plate leaves 90 px of the picture. */
.scp.b.sz .scp-plate { width: min(var(--scp-uw), var(--scp-bmax, calc(100% - 24px))); left: max(var(--scp-bxmin, 4px), calc(var(--scp-bx, 10%) + (var(--scp-bw, 80%) - min(var(--scp-uw), var(--scp-bmax, calc(100% - 24px)))) / 2)); height: min(var(--scp-uh), calc(100% - var(--scp-b, 12px) - var(--scp-t, 12px))); }
.scp.t.sz .scp-plate { width: min(var(--scp-uw), calc(100% - 2 * var(--scp-bxmin, 12px))); left: max(var(--scp-bxmin, 4px), calc(50% - min(var(--scp-uw), calc(100% - 2 * var(--scp-bxmin, 12px))) / 2)); height: min(var(--scp-uh), calc(100% - var(--scp-b, 12px) - var(--scp-t, 12px))); }
.scp.b.sz .scp-body, .scp.t.sz .scp-body { max-height: none; flex: 1 1 auto; min-height: 0; }
.scp.l.sz .scp-plate { width: min(var(--scp-uw), calc(100% - var(--scp-l, 12px) - 90px)); min-width: 0; height: min(var(--scp-uh), calc(100% - var(--scp-lt, 10%) - 12px)); }
.scp.r.sz .scp-plate { width: min(var(--scp-uw), calc(100% - var(--scp-r, 12px) - 90px)); min-width: 0; height: min(var(--scp-uh), calc(100% - var(--scp-rb, 10%) - var(--scp-rt, 12px))); }
/* While editing, the plate keeps the size it has (a sized one its size; an unsized one at least its height, pinned
   by startEdit) and the field fills it. */
.scp.editing .scp-body { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; max-height: none; }
.scp.editing .scp-ta { flex: 1 1 auto; max-height: none; }
.scp.sz.editing .scp-ta, .scp.l.editing .scp-ta, .scp.r.editing .scp-ta { min-height: 0; }
/* The grip: a small bar just outside the middle of the free edge (the head / text under it keep their taps). */
.scp-grip { position: absolute; touch-action: none; z-index: 1; }
.scp-grip::after { content: ""; position: absolute; left: 50%; top: 50%; border-radius: 2px; background: rgb(255 255 255 / .55); box-shadow: 0 0 0 1px rgb(0 0 0 / .25); transform: translate(-50%, -50%); }
.scp-grip:hover::after { background: rgb(255 255 255 / .9); }
.scp.b .scp-grip, .scp.t .scp-grip { left: calc(50% - 26px); width: 52px; height: 16px; cursor: ns-resize; }
.scp.b .scp-grip { top: -16px; }
.scp.t .scp-grip { bottom: -16px; }
.scp.b .scp-grip::after, .scp.t .scp-grip::after { width: 34px; height: 4px; }
.scp.l .scp-grip, .scp.r .scp-grip { top: calc(50% - 26px); height: 52px; width: 16px; cursor: ew-resize; }
.scp.l .scp-grip { right: -16px; }
.scp.r .scp-grip { left: -16px; }
.scp.l .scp-grip::after, .scp.r .scp-grip::after { width: 4px; height: 34px; }
@media (pointer: coarse) {
  .scp.b .scp-grip, .scp.t .scp-grip { height: 26px; }
  .scp.b .scp-grip { top: -26px; }
  .scp.t .scp-grip { bottom: -26px; }
  .scp.l .scp-grip, .scp.r .scp-grip { width: 26px; }
  .scp.l .scp-grip { right: -26px; }
  .scp.r .scp-grip { left: -26px; }
}
.scp.l .scp-body, .scp.r .scp-body { flex: 1 1 auto; min-height: 0; }
.scp-body.scroll { touch-action: pan-y; cursor: auto; }
.scp-theme { opacity: .78; }
.scp-theme.solo { opacity: 1; }
.scp-text { font-weight: 600; }
.scp-theme + .scp-text { margin-top: 4px; padding-top: 4px; border-top: 1px solid rgb(255 255 255 / .2); }
.scp-ph { opacity: .55; font-style: italic; }
.scp-ta { width: 100%; box-sizing: border-box; min-height: calc(1.35em * 3); max-height: calc(1.35em * 8); resize: none; font: inherit; color: #fff; background: rgb(255 255 255 / .1); border: 1px solid rgb(255 255 255 / .35); border-radius: 8px; padding: 5px 7px; outline: none; user-select: text; -webkit-user-select: text; touch-action: auto; }
.scp.l .scp-ta, .scp.r .scp-ta { max-height: none; flex: 1 1 auto; }
.scp-icon { width: 42px; height: 42px; border-radius: 21px; border: 1px solid rgb(255 255 255 / .25); padding: 0; display: grid; place-items: center; }
.scp-icon i { position: absolute; right: -3px; top: -3px; min-width: 16px; height: 16px; padding: 0 4px; box-sizing: border-box; border-radius: 8px; font: 700 10.5px/16px system-ui, sans-serif; font-style: normal; background: #ff453a; color: #fff; }
.scp-icon i.progress { background: #ff9f0a; color: #000; }
.scp-icon i.done { background: #30d158; color: #000; }
.scp-icon i:empty { display: none; }
.scp.b .scp-icon { left: calc(50% - 21px); bottom: var(--scp-b, 12px); }
.scp.t .scp-icon { left: calc(50% - 21px); top: var(--scp-t, 12px); }
.scp.l .scp-icon { top: calc(50% - 21px); left: var(--scp-l, 12px); }
.scp.r .scp-icon { top: calc(50% - 21px); right: var(--scp-r, 12px); }
.scp .scp-icon, .scp.min .scp-plate { display: none; }
.scp.min .scp-icon { display: grid; }
`;
  document.head.appendChild(st);
}

function readState(key){
  try {
    const v = JSON.parse(localStorage.getItem(key));
    if (v && typeof v === "object") return { side: SIDES.includes(v.side) ? v.side : "b", min: !!v.min, hz: sizeOf(v.hz), vt: sizeOf(v.vt) };
  } catch {}
  return { side: "b", min: false, hz: null, vt: null };
}
// A stored size {w, h} (shares of the host), or null.
function sizeOf(v){
  const ok = (x) => typeof x === "number" && x > 0 && x <= 1;
  return v && ok(v.w) && ok(v.h) ? { w: v.w, h: v.h } : null;
}
function writeState(key, s){ try { localStorage.setItem(key, JSON.stringify(s)); } catch {} }

const sigOf = (c) => c ? [c.key, c.num, c.cls, c.label, c.theme, c.text, c.placeholder, !!c.onEdit, !!c.onSave].map((x) => x == null ? "" : String(x)).join("\u0001") : "";

export function createPlate(parent, opts = {}){
  injectStyles();
  const tx = (k) => (opts.t ? opts.t(k) : PLATE_TEXT[k]);
  const storeKey = opts.storeKey || "sight.captionPlate";
  const st = readState(storeKey);
  const root = document.createElement("div");
  root.className = "scp";
  root.hidden = true;
  root.innerHTML = `<div class="scp-plate"><div class="scp-head"><span class="scp-num"></span><span class="scp-lab"></span><button type="button" class="scp-edit" title="${plateEsc(tx("plate.edit"))}" aria-label="${plateEsc(tx("plate.edit"))}">${ICON_EDIT}</button></div><div class="scp-body"></div><span class="scp-grip" title="${plateEsc(tx("plate.resize"))}"></span></div><button type="button" class="scp-icon" title="${plateEsc(tx("plate.show"))}" aria-label="${plateEsc(tx("plate.show"))}">${ICON_TEXT}<i></i></button>`;
  const plate = root.querySelector(".scp-plate"), icon = root.querySelector(".scp-icon");
  const num = root.querySelector(".scp-num"), lab = root.querySelector(".scp-lab"), edit = root.querySelector(".scp-edit");
  const body = root.querySelector(".scp-body"), grip = root.querySelector(".scp-grip"), badge = icon.querySelector("i");
  parent.appendChild(root);
  let cur = null, sig = null, editor = null, gone = false, endedAt = 0;

  const orient = () => (st.side === "l" || st.side === "r" ? "vt" : "hz");
  const paintSize = () => {
    const z = st[orient()];
    root.classList.toggle("sz", !!z);
    if (z){ root.style.setProperty("--scp-uw", (z.w * 100).toFixed(2) + "%"); root.style.setProperty("--scp-uh", (z.h * 100).toFixed(2) + "%"); }
  };
  const paintState = () => {
    SIDES.forEach((s) => root.classList.toggle(s, s === st.side));
    root.classList.toggle("min", st.min);
    paintSize();
    paintScroll();
  };
  // A body with more text than it shows scrolls by a drag on it; otherwise the drag moves the plate.
  // No scrollbar: the last line shown fades out while there is more text below it.
  function paintScroll(){
    const over = body.scrollHeight > body.clientHeight + 1;
    body.classList.toggle("scroll", over);
    paintMore(over);
  }
  // (Only a mask on the body: nothing is added or removed, so the plate keeps its size while scrolling.)
  function paintMore(over = body.scrollHeight > body.clientHeight + 1){
    const hide = !over || !!editor || body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
    body.classList.toggle("more", !hide);
  }
  body.addEventListener("scroll", () => paintMore(), { passive: true });

  function render(){
    const c = cur;
    if (!c){ root.hidden = true; return; }
    root.hidden = false;
    num.textContent = c.num != null ? String(c.num) : "";
    num.hidden = c.num == null || c.num === "";
    num.className = "scp-num" + (c.cls ? " " + c.cls : "");
    badge.textContent = num.textContent;
    badge.className = c.cls || "";
    lab.textContent = c.label || "";
    edit.hidden = !(c.onEdit || c.onSave);
    body.textContent = "";
    const theme = (c.theme || "").trim(), text = (c.text || "").trim();
    if (theme){ const d = document.createElement("div"); d.className = "scp-theme" + (text ? "" : " solo"); d.textContent = theme; body.appendChild(d); }
    if (text){ const d = document.createElement("div"); d.className = "scp-text"; d.textContent = text; body.appendChild(d); }
    if (!theme && !text && (c.onEdit || c.onSave) && c.placeholder){ const d = document.createElement("div"); d.className = "scp-ph"; d.textContent = c.placeholder; body.appendChild(d); }
    body.scrollTop = 0;
    paintState();
  }
  function set(c){
    if (gone) return;
    const s = sigOf(c);
    cur = c || null;
    if (editor){ editor.pending = true; return; }  // the edit keeps its picture; the plate catches up when it ends
    if (s === sig) return;
    sig = s;
    render();
  }

  // ---- in-place edit (onSave) --------------------------------------------------------------------
  function startEdit(){
    const c = cur;
    if (!c) return;
    if (c.onEdit){ c.onEdit(); return; }
    if (!c.onSave || editor) return;
    if (st.min){ st.min = false; writeState(storeKey, st); paintState(); }
    // An unsized top / bottom plate fits its text: the field starts no smaller than the plate is now.
    if (!root.classList.contains("sz") && (st.side === "b" || st.side === "t")) plate.style.minHeight = plate.getBoundingClientRect().height + "px";
    const ta = document.createElement("textarea");
    ta.className = "scp-ta";
    ta.value = c.text || "";
    ta.placeholder = c.placeholder || tx("plate.edit");
    ta.rows = 3;
    body.textContent = "";
    body.appendChild(ta);
    editor = { ta, save: c.onSave, before: ta.value, pending: false };
    root.classList.add("editing");
    paintMore();
    ta.focus();
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (hotkey(e, "Enter")){ e.preventDefault(); endEdit(true); }
      else if (hotkey(e, "Escape")){ e.preventDefault(); endEdit(false); }
    });
    ta.addEventListener("blur", () => endEdit(true));
  }
  function endEdit(ok){
    const ed = editor;
    if (!ed) return;
    editor = null;
    root.classList.remove("editing");
    plate.style.minHeight = "";
    endedAt = performance.now();
    const v = ed.ta.value.trim();
    sig = null;  // the body was replaced: draw it again whatever the content
    if (ok && v !== ed.before.trim()) ed.save(v);
    if (!gone) render();
  }
  // A press on the pencil while editing blurs the field (which saves): that click must not open it again.
  edit.addEventListener("click", (e) => { e.stopPropagation(); if (performance.now() - endedAt > 400) startEdit(); });

  // ---- tap / drag ------------------------------------------------------------------------------
  let g = null, pan = null, lastGripTap = 0;
  const stop = (e) => e.stopPropagation();
  // Middle-button drag: the words follow the pointer (the open edit field's own when editing).
  function panDown(e){
    e.preventDefault();  // no browser autoscroll
    if (g || pan || e.currentTarget !== plate) return;
    const sc = editor ? editor.ta : body;
    pan = { id: e.pointerId, sc, y: e.clientY, top: sc.scrollTop };
    plate.classList.add("scp-pan");
    try { plate.setPointerCapture(e.pointerId); } catch {}
  }
  function panEnd(e){
    if (!pan || e.pointerId !== pan.id) return false;
    pan = null;
    plate.classList.remove("scp-pan");
    try { plate.releasePointerCapture(e.pointerId); } catch {}
    return true;
  }
  function down(e){
    e.stopPropagation();
    if (e.pointerType === "mouse" && e.button === 1){ panDown(e); return; }
    if (g || (e.pointerType === "mouse" && e.button !== 0)) return;
    if (e.target.closest(".scp-edit, .scp-ta") || editor) return;  // (editing: a press only ends the edit)
    const el = e.currentTarget;
    if (el === plate && e.target === grip){
      const r = plate.getBoundingClientRect(), h = root.getBoundingClientRect();
      // (Captured by the grip itself: its events still reach the plate's handlers.)
      const lh = parseFloat(getComputedStyle(body).lineHeight) || 18;
      const minH = plate.offsetHeight - body.offsetHeight + 2 * lh + 2;
      g = { id: e.pointerId, el: grip, x: e.clientX, y: e.clientY, moved: false, resize: { w: r.width, h: r.height, W: h.width || 1, H: h.height || 1, minH } };
      try { grip.setPointerCapture(e.pointerId); } catch {}
      return;
    }
    // On text that scrolls, a drag scrolls (a finger natively, by pan-y) and a tap still folds.
    // (A finger / pen pans natively only if .scroll was on when pressed: that class decides, not a fresh measure.)
    const scroll = el === plate && body.contains(e.target) &&
      (e.pointerType === "mouse" ? body.scrollHeight > body.clientHeight + 1 : body.classList.contains("scroll"));
    g = { id: e.pointerId, el, x: e.clientX, y: e.clientY, ly: e.clientY, moved: false, scroll };
    try { el.setPointerCapture(e.pointerId); } catch {}
  }
  function move(e){
    e.stopPropagation();
    if (pan && e.pointerId === pan.id){ pan.sc.scrollTop = pan.top - (e.clientY - pan.y); return; }
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (g.resize){
      if (!g.moved && Math.abs(dx) + Math.abs(dy) < (e.pointerType === "mouse" ? 3 : 8)) return;
      g.moved = true;
      // The grip's corner follows the pointer: a top / bottom plate is centred (its width grows on both sides).
      const z = g.resize, sd = st.side;
      const w = z.w + (sd === "b" || sd === "t" ? 2 * dx : sd === "l" ? dx : -dx);
      const hh = z.h + (sd === "b" || sd === "r" ? -dy : dy);
      // At least 120 px wide and the head + two lines high.
      const wf = Math.min(0.98, Math.max(Math.min(0.98, 120 / z.W), w / z.W)), hf = Math.min(0.95, Math.max(Math.min(0.95, z.minH / z.H), hh / z.H));
      st[orient()] = { w: wf, h: hf };
      paintSize();
      paintScroll();
      return;
    }
    if (!g.moved && Math.abs(dx) + Math.abs(dy) < 8) return;
    if (g.scroll){
      if (!g.moved){ g.moved = true; plate.classList.add("scp-pan"); }
      // Mouse only: a finger / pen pans natively (pan-y). By the step since the last move, so new text mid-drag doesn't jump.
      if (e.pointerType === "mouse") body.scrollTop -= e.clientY - g.ly;
      g.ly = e.clientY;
      return;
    }
    if (!g.moved){ g.moved = true; g.el.classList.add("scp-drag"); }
    g.el.style.transform = `translate(${dx}px,${dy}px)`;
  }
  function up(e){
    e.stopPropagation();
    if (panEnd(e)) return;
    if (!g || e.pointerId !== g.id) return;
    const d = g;
    g = null;
    try { d.el.releasePointerCapture(e.pointerId); } catch {}
    if (d.resize){
      if (d.moved) writeState(storeKey, st);
      else if (e.type === "pointerup"){
        // A second tap on the grip soon after the first: the default size.
        const t = performance.now();
        if (t - lastGripTap < 400){ st[orient()] = null; writeState(storeKey, st); paintState(); lastGripTap = 0; }
        else lastGripTap = t;
      }
      return;
    }
    if (d.scroll && d.moved){ plate.classList.remove("scp-pan"); return; }
    if (e.type === "pointercancel" || !d.moved){
      d.el.style.transform = ""; d.el.classList.remove("scp-drag");
      if (e.type === "pointerup" && !d.moved){
        // A tap: the plate folds, the icon opens.
        st.min = d.el === plate;
        writeState(storeKey, st);
        paintState();
      }
      return;
    }
    // Let go: the side nearest to the pointer (in shares of the width / height) takes it.
    const r = root.getBoundingClientRect();
    const fx = (e.clientX - r.left) / (r.width || 1), fy = (e.clientY - r.top) / (r.height || 1);
    const dist = { l: fx, r: 1 - fx, t: fy, b: 1 - fy };
    const side = SIDES.reduce((a, s) => dist[s] < dist[a] ? s : a, "b");
    const from = d.el.getBoundingClientRect();
    d.el.style.transform = "";
    st.side = side;
    writeState(storeKey, st);
    paintState();
    // From where it was let go to its place.
    const to = d.el.getBoundingClientRect();
    d.el.classList.remove("scp-drag");
    if (d.el.animate && to.width && to.height){
      const ox = from.left + from.width / 2 - (to.left + to.width / 2), oy = from.top + from.height / 2 - (to.top + to.height / 2);
      d.el.animate([{ transform: `translate(${ox}px,${oy}px)`, opacity: .85 }, { transform: "none", opacity: 1 }], { duration: 180, easing: "cubic-bezier(.25,.8,.3,1)" });
    }
  }
  for (const el of [plate, icon]){
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("lostpointercapture", (e) => {
      if (panEnd(e)) return;
      // The capture went without an up / cancel reaching us (the plate hidden mid-drag…): end the gesture, or
      // `g` would stay set and block every later one (a finger brings a new pointer id each time).
      if (!g || e.pointerId !== g.id) return;
      const d = g;
      g = null;
      plate.classList.remove("scp-pan");
      if (d.resize){ if (d.moved) writeState(storeKey, st); return; }
      if (!d.scroll){ d.el.style.transform = ""; d.el.classList.remove("scp-drag"); }
    });
    // A middle press while another button is held fires no pointerdown: its mousedown still must not autoscroll / paste.
    el.addEventListener("mousedown", (e) => { e.stopPropagation(); if (e.button === 1) e.preventDefault(); });
    el.addEventListener("auxclick", (e) => { e.stopPropagation(); if (e.button === 1) e.preventDefault(); });  // (no paste / new tab)
    // The host's own gestures (zoom, swipe, drawing, play / pause) stay off the plate; the body still
    // scrolls natively (wheel, finger).
    ["click", "dblclick", "wheel", "touchstart", "touchmove"].forEach((t) => el.addEventListener(t, stop, { passive: true }));
    el.addEventListener("contextmenu", (e) => { e.stopPropagation(); e.preventDefault(); });
  }
  const onResize = () => paintScroll();
  window.addEventListener("resize", onResize);
  // The body's size also changes with the host's layout / fonts / CSS vars, not only the window.
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
  ro?.observe(body);
  paintState();

  return {
    el: root,
    set,
    editing: () => !!editor,
    destroy(){
      gone = true;
      if (editor){ const ed = editor; editor = null; const v = ed.ta.value.trim(); if (v !== ed.before.trim()) ed.save(v); }
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
      root.remove();
    },
  };
}
