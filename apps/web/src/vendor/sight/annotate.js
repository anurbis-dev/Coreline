// Annotations / review session for the lightbox — vector drawings on top of an image, a video frame
// or a 3D view, plus a side panel of review notes with screenshots, exportable as PDF or as a
// .srev review package (see app/review.py).
//
// Self-contained ES module (zero-build): index.html creates one annotator with createAnnotator()
// and drives it from the lightbox (mount/unmount, setAsset, bind2d/bind3d, onKey). Compare binds
// `layerHost` to the selected `.cmp-ly` and `videoTime` to the shared clock so drawings follow the
// playhead during a scrub and sit inside the swipe.
//
// Board mode (host.board, S.kind "board"): a second annotator drives the Canvas board view (canvas.js). The
// "asset" is the board ({id, kind: "board", name}), drawings are FREE in world coordinates (rows scope='board',
// board_id), the notes panel works as in the lightbox; everything that needs a picture (screenshots, versions,
// review state, frame stamp, exports, note previews) is skipped.
//
// Data: one row of the `annotations` table per object (scope='asset', target_asset_id = the asset),
// written through /api/annotations. Client ids are 16 hex chars so undo can revive a deleted row
// under the same id and drawings can point at their note (data.note).
//   kind 'stroke'  shape_kind brush | pencil | marker   data.pts = [x, y, pressure, ...]
//   kind 'shape'   shape_kind rect | ellipse | line | arrow
//   kind 'text', kind 'pin' (numbered callout), kind 'note' (the review comment itself)
// Geometry lives in "doc" units: image/video pixels; for 3D, screen space normalised to a viewport
// 1000 units high, centred (a perspective camera keeps its vertical fov, so this survives resizes).
// Context (data.ctx): video {t, hold} — visible around time t; 3D {vk, cam} — visible while the
// camera matches that view; images: none (always visible).

// Host-neutral (docs/ARCHITECTURE.md "Annotator store"): everything from the server goes through host.store
// (Sight's: sight-store.js), settings through host.getSetting / putSetting, the author through host.author.
// Imports are relative, so the module works from any URL prefix.
import { hotkey, runHotkeys } from "./keys.js";
import { buildKeyHelp, helpKey, keyName } from "./key-help.js";
import { setCursor, zoomCursor } from "./cursors.js";
import { attachViewerInput, dragButtons, zoomFactorDrag } from "./viewer-input.js";
// Primitives, rendering, hit tests and the merge rules are shared with the HTML page and the
// mobile app (review-core.js, a plain script that sets globalThis.SightReviewCore; docs/FORMAT.md).
import "./review-core.js";
import { createPlate } from "./caption-plate.js";
// UI strings (R0e): every user-facing text by key, the host's i18n through host.t (labels.js).
import { makeLabels, defaultT } from "./labels.js";
const RC = globalThis.SightReviewCore;
const { STROKE_TOOLS, FONTS, uid, clamp, r2, hyp, typeOf, esc, fontStack, textLayout,
  primsOf, primSvg, boundsOf, hitTest, transformItem, validItem } = RC;

const SVGNS = "http://www.w3.org/2000/svg";
const ico = (body) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICON = {
  select: ico(`<path d="M5 3l13 7.5-5.6 1.6L9.6 18z"/><path d="M12.4 12.1 17 19"/>`),
  brush: ico(`<path d="M19.5 3.5a2.1 2.1 0 0 1 3 3L13 16l-3-3z"/><path d="M10 13c-3 0-4.5 2-4.5 4.2 0 1.4-1 2.3-2.5 2.8 5 1.2 9.5-.2 9.5-4.3z"/>`),
  pencil: ico(`<path d="M4 20l1-4.5L16 4.5a2.1 2.1 0 0 1 3 3L8 18.5z"/><path d="M14 6.5l3 3"/>`),
  marker: ico(`<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>`),
  eraser: ico(`<path d="M8 20h12"/><path d="M5.2 14.8 14 6a2 2 0 0 1 2.8 0l2.8 2.8a2 2 0 0 1 0 2.8L11.2 20H8.4l-3.2-3.2a1.4 1.4 0 0 1 0-2z"/><path d="m9.5 10.5 5 5"/>`),
  arrow: ico(`<path d="M5 19 19 5"/><path d="M10 5h9v9"/>`),
  lasso: ico(RC.TOOL_ICONS.lasso),
  arrows: ico(RC.TOOL_ICONS.arrows),
  // Colour correction: a half-filled circle (the area's look changes) inside a dashed area.
  grade: ico(`<path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="8.5" stroke-dasharray="2.6 2.4"/>`),
  gLasso: ico(RC.TOOL_ICONS.lasso),
  gBrush: ico(`<path d="M19.5 3.5a2.1 2.1 0 0 1 3 3L13 16l-3-3z"/><path d="M10 13c-3 0-4.5 2-4.5 4.2 0 1.4-1 2.3-2.5 2.8 5 1.2 9.5-.2 9.5-4.3z"/>`),
  gLines: ico(`<rect x="4" y="5" width="16" height="14" rx="2" stroke-dasharray="3 2.4"/>`),
  gAdd: ico(`<circle cx="10" cy="12" r="6.5" stroke-dasharray="2.4 2.2"/><path d="M18 5v6M15 8h6"/>`),
  gSub: ico(`<circle cx="10" cy="12" r="6.5" stroke-dasharray="2.4 2.2"/><path d="M15 8h6"/>`),
  rect: ico(`<rect x="4" y="6" width="16" height="12" rx="2"/>`),
  ellipse: ico(`<ellipse cx="12" cy="12" rx="8.5" ry="6.5"/>`),
  text: ico(`<path d="M5 7V5h14v2"/><path d="M12 5v14"/><path d="M9 19h6"/>`),
  pin: ico(`<circle cx="14" cy="10" r="6.5"/><path d="M13 7.5h1.5v5"/><path d="M9.4 14.6 4 20"/>`),
  undo: ico(`<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>`),
  redo: ico(`<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>`),
  shot: ico(`<path d="M14.5 5h-5L8 7H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3.5"/>`),
  region: ico(`<path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/><rect x="8" y="8" width="8" height="8" rx="1" stroke-dasharray="2 2"/>`),
  eye: ico(`<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>`),
  eyeOff: ico(`<path d="M3 3l18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>`),
  panel: ico(`<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/><path d="M17.5 8h1M17.5 11h1"/>`),
  stamp: ico(`<rect x="3" y="5" width="18" height="14" rx="2"/><rect x="5.5" y="7.5" width="7" height="3.5" rx="1" fill="currentColor" stroke="none"/>`),
  onion: ico(`<circle cx="8" cy="12" r="5" opacity=".45"/><circle cx="16" cy="12" r="5" opacity=".45"/><circle cx="12" cy="12" r="5"/>`),
  annotate: ico(`<path d="M4 20l1-4.5L16 4.5a2.1 2.1 0 0 1 3 3L8 18.5z"/><path d="M14 20h6"/>`),
  help: ico(`<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.8.4-1.1 1-1.1 1.8"/><path d="M12 17h.01"/>`),
  close: ico(`<path d="M6 6l12 12M18 6 6 18"/>`),
  plus: ico(`<path d="M12 5v14M5 12h14"/>`),
  check: ico(`<path d="m5 12.5 4.5 4.5L19 7.5"/>`),
  prog: ico(`<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>`),
  trash: ico(`<path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13"/>`),
  reply: ico(`<path d="M10 8 5 12.5l5 4.5"/><path d="M5 12.5h9a5 5 0 0 1 5 5V19"/>`),
  view: ico(`<path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><circle cx="12" cy="12" r="3"/>`),
  image: ico(`<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.8"/><path d="m21 16-5-5-9 9"/>`),
};

// [id, combo, label, icon]
const TOOLS = [
  ["select", "KeyV", "tool.select", ICON.select],
  ["brush", "KeyB", "tool.brush", ICON.brush],
  ["pencil", "KeyP", "tool.pencil", ICON.pencil],
  ["marker", "KeyM", "tool.marker", ICON.marker],
  ["lasso", "KeyL", "tool.lasso", ICON.lasso],
  ["eraser", "KeyE", "tool.eraser", ICON.eraser],
  ["grade", "KeyG", "tool.grade", ICON.grade],
  null,
  ["arrow", "KeyW", "tool.arrow", ICON.arrow],
  ["arrows", "Shift+KeyW", "tool.arrows", ICON.arrows],
  ["rect", "KeyR", "tool.rect", ICON.rect],
  ["text", "KeyT", "tool.text", ICON.text],
  ["pin", "KeyN", "tool.pin", ICON.pin],
  ["image", "Shift+KeyI", "tool.image", ICON.image],
];
// The frame stamp (a device preference, not review data): where / how the frame label sits over the video and on
// report pictures. `size` is a percentage of the picture's width; the defaults are the look the label always had.
const STAMP_DEFAULT = { mode: "both", size: 2.2, color: "#ffffff", bg: "#000000", bgOp: 0.6, font: "normal", pos: "tl" };
const STAMP_POS = ["tl", "t", "tr", "l", null, "r", "bl", "b", "br"];
const STAMP_ARROW = { tl: "↖", t: "↑", tr: "↗", l: "←", r: "→", bl: "↙", b: "↓", br: "↘" };
const SWATCHES = ["#ff3b30", "#ff9500", "#ffd60a", "#34c759", "#32ade6", "#3478f6", "#af52de", "#ffffff", "#111111"];
const HEADS = [["none", "—"], ["triangle", "▶"], ["open", "›"], ["diamond", "◆"], ["dot", "●"], ["bar", "|"]];
const BODIES = [["straight", "opt.body.straight"], ["curve", "opt.body.curve"], ["elbow", "opt.body.elbow"]];
const DASHES = [["solid", "opt.dash.solid"], ["dashed", "opt.dash.dashed"], ["dotted", "opt.dash.dotted"]];
const HOLDS = [[0, "opt.hold.frame"], [0.5, "opt.hold.half"], [1, "opt.hold.1s"], [2, "opt.hold.2s"], [-1, "opt.hold.clip"]];

// Sizes in tool styles are screen pixels at the moment of drawing (what you see is what you get);
// they are converted to doc units when an object is created.
const DEFAULT_STYLES = {
  brush: { color: "#ff3b30", size: 8, opacity: 1, pressure: true, smooth: 0.5 },
  // A brush stroke that closes (data.close) and fills; hatchWidth 0 = auto (follows the spacing).
  lasso: { color: "#ff3b30", size: 4, opacity: 1, pressure: true, smooth: 0.5, pattern: "diag", fill: "#ff3b30", fillOpacity: 0.5, gap: 10, hatchWidth: 0 },
  pencil: { color: "#ff3b30", size: 2.5, opacity: 1, pressure: true, smooth: 0.15 },
  marker: { color: "#ffd60a", size: 26, opacity: 0.4, smooth: 0.5 },
  eraser: { size: 26, mode: "object" },
  line: { color: "#ff3b30", width: 4, opacity: 1, dash: "solid", head0: "none", head1: "none", body: "straight", headSize: 1 },
  arrow: { color: "#ff3b30", width: 4, opacity: 1, dash: "solid", head0: "none", head1: "triangle", body: "straight", headSize: 1 },
  // Arrows along a freehand stroke (kind stroke, shape_kind "arrows").
  arrows: { color: "#ff3b30", width: 4, opacity: 1, dash: "solid", head1: "triangle", headSize: 1, step: 40, len: 24, dir: "out", side: "left", guide: true },
  rect: { shape: "rect", color: "#ff3b30", strokeOn: true, width: 4, dash: "solid", fillOn: false, fill: "#ff3b30", fillOpacity: 0.5, radius: 0, opacity: 1 },
  ellipse: { color: "#ff3b30", strokeOn: true, width: 4, dash: "solid", fillOn: false, fill: "#ff3b30", fillOpacity: 0.5, opacity: 1 },
  text: { font: "sans", size: 28, color: "#ffffff", bold: false, italic: false, underline: false, align: "left", bgOn: true, bg: "#000000", bgOpacity: 0.6, outline: 0, outlineColor: "#000000", opacity: 1 },
  pin: { color: "#ff3b30", size: 30 },
  image: { border: 0, borderColor: "#ffffff", shadow: 0, opacity: 1 },
  // Colour correction area (kind "grade"): drawn as a lasso outline or a brush stroke `size` wide; `feather` softens
  // the edge. hue in degrees, the rest −100…100 (0 = unchanged). A new area takes the last values set.
  grade: { mode: "lasso", size: 60, feather: 6, hue: 0, sat: 0, bright: 0, contrast: 0 },
};
// The correction values of a grade area (a change to a selected area also becomes the tool's, for the next one).
const GRADE_KEYS = new Set(["hue", "sat", "bright", "contrast", "feather"]);
// Keys whose value is a length (converted between screen px and doc units).
const LEN_KEYS = new Set(["size", "width", "radius", "outline", "border", "gap", "step", "len", "hatchWidth", "feather"]);
// Fill patterns of a lasso (review-core PATTERNS, its names and icons — the same set as the drawing canvas's);
// "random" (the tool only) picks one per stroke.
// (names: labels.js "pattern.<id>", the same texts as RC.PATTERN_LABELS)
const PATTERN_OPTS = RC.PATTERNS.map((id) => [id, "pattern." + id, ico(RC.patternIcon(id))]);
const RANDOM_PATTERNS = RC.PATTERNS.filter((id) => id !== "none" && id !== "solid");
const hatched = (g) => !["none", "solid"].includes(g("pattern"));

// Props bar descriptors per object type.
//   t: color | num | toggle | select | seg   create: only while drawing (hidden for a selection)
//   edit: only for a selection   when(get): shown while true (get(key) reads the tool's / selection's value)
const P = {
  color: { k: "color", t: "color", label: "prop.color" },
  size: { k: "size", t: "num", label: "prop.size", min: 0.5, max: 400, exp: true, unit: "px" },
  opacity: { k: "opacity", t: "num", label: "prop.opacity", min: 0.05, max: 1, pct: true },
  pressure: { k: "pressure", t: "toggle", label: "prop.pressure", title: "prop.pressure.title" },
  smooth: { k: "smooth", t: "num", label: "prop.smooth", min: 0, max: 1, pct: true, create: true },
  width: { k: "width", t: "num", label: "prop.width", min: 0.5, max: 200, exp: true, unit: "px" },
  dash: { k: "dash", t: "select", label: "prop.dash", options: DASHES },
  head0: { k: "head0", t: "select", label: "prop.head0", options: HEADS },
  head1: { k: "head1", t: "select", label: "prop.head1", options: HEADS },
  body: { k: "body", t: "select", label: "prop.body", options: BODIES },
  headSize: { k: "headSize", t: "num", label: "prop.headSize", min: 0.3, max: 4, exp: true, unit: "×" },
  shape: { k: "shape", t: "seg", label: "prop.shape", options: [["rect", "▭"], ["ellipse", "◯"]], create: true },
  fillOn: { k: "fillOn", t: "toggle", label: "prop.fillOn" },
  fill: { k: "fill", t: "color", label: "prop.fill" },
  fillOpacity: { k: "fillOpacity", t: "num", label: "prop.fillOpacity", min: 0, max: 1, pct: true },
  radius: { k: "radius", t: "num", label: "prop.radius", min: 0, max: 400, exp: false, unit: "px" },
  font: { k: "font", t: "select", label: "prop.font", options: FONTS.map(([id]) => [id, "font." + id]) },
  tsize: { k: "size", t: "num", label: "prop.size", min: 4, max: 600, exp: true, unit: "px" },
  bold: { k: "bold", t: "toggle", label: "prop.bold", title: "prop.bold.title", cls: "b" },
  italic: { k: "italic", t: "toggle", label: "prop.italic", title: "prop.italic.title", cls: "i" },
  underline: { k: "underline", t: "toggle", label: "prop.underline", title: "prop.underline.title", cls: "u" },
  align: { k: "align", t: "seg", label: "prop.align", options: [["left", "⇤"], ["center", "↔"], ["right", "⇥"]] },
  bgOn: { k: "bgOn", t: "toggle", label: "prop.bgOn", title: "prop.bgOn.title" },
  bg: { k: "bg", t: "color", label: "prop.bg" },
  bgOpacity: { k: "bgOpacity", t: "num", label: "prop.bgOpacity", min: 0, max: 1, pct: true },
  outline: { k: "outline", t: "num", label: "prop.outline", min: 0, max: 40, exp: false, unit: "px" },
  outlineColor: { k: "outlineColor", t: "color", label: "prop.outlineColor" },
  psize: { k: "size", t: "num", label: "prop.size", min: 10, max: 200, exp: true, unit: "px" },
  esize: { k: "size", t: "num", label: "prop.size", min: 2, max: 400, exp: true, unit: "px" },
  emode: { k: "mode", t: "seg", label: "prop.erase", options: [["object", "opt.erase.object"], ["partial", "opt.erase.partial"]] },
  border: { k: "border", t: "num", label: "prop.border", min: 0, max: 200, exp: false, unit: "px" },
  borderColor: { k: "borderColor", t: "color", label: "prop.borderColor" },
  shadow: { k: "shadow", t: "num", label: "prop.shadow", min: 0, max: 1, pct: true },
  // Lasso (a closed brush stroke): its fill, an icon row (the tool also offers Random; a drawn one keeps the real
  // pattern), the pattern's colour / opacity / spacing and the hatch lines' width (the dots' size); 0 = Auto.
  pattern: { k: "pattern", t: "seg", label: "prop.pattern", options: [...PATTERN_OPTS, ["random", "pattern.random", ico(RC.patternIcon("random"))]], create: true },
  ipattern: { k: "pattern", t: "seg", label: "prop.pattern", options: PATTERN_OPTS, edit: true },
  bfill: { k: "fill", t: "color", label: "prop.fill", when: (g) => g("pattern") !== "none" },
  bfillOpacity: { k: "fillOpacity", t: "num", label: "prop.fillOpacity", min: 0, max: 1, pct: true, when: (g) => g("pattern") !== "none" },
  gap: { k: "gap", t: "num", label: "prop.gap", title: "prop.gap.title", min: 2, max: 200, exp: true, unit: "px", when: hatched },
  // (auto: 0 means Auto — RC.hatchMetrics' width, which a drag / scroll from Auto starts at.)
  hatchWidth: { k: "hatchWidth", t: "num", label: "prop.hatchWidth", title: "prop.hatchWidth.title", min: 0.1, max: 100, exp: true, unit: "px", when: hatched, auto: true },
  // Stroke arrows: arrows along a freehand stroke, turned to its normal.
  ahead: { k: "head1", t: "select", label: "prop.tip", options: HEADS },
  step: { k: "step", t: "num", label: "prop.step", title: "prop.step.title", min: 4, max: 1000, exp: true, unit: "px" },
  alen: { k: "len", t: "num", label: "prop.len", title: "prop.len.title", min: 2, max: 600, exp: true, unit: "px" },
  adir: { k: "dir", t: "cycle", label: "prop.dir", options: [
    ["out", "opt.dir.out", ico(`<path d="M3 20h18"/><path d="M12 16V4M8 8l4-4 4 4"/>`)],
    ["in", "opt.dir.in", ico(`<path d="M3 20h18"/><path d="M12 4v12M8 12l4 4 4-4"/>`)]] },
  // Sides are relative to the direction the stroke was drawn in (the icons draw it left → right).
  aside: { k: "side", t: "cycle", label: "prop.side", options: [
    ["left", "opt.side.left", ico(`<path d="M3 16h17M17 13l3 3-3 3"/><path d="M8 12V5M14 12V5"/>`)],
    ["right", "opt.side.right", ico(`<path d="M3 8h17M17 5l3 3-3 3"/><path d="M8 12v7M14 12v7"/>`)],
    ["both", "opt.side.both", ico(`<path d="M3 12h17M17 9l3 3-3 3"/><path d="M8 9V3M14 9V3M8 15v6M14 15v6"/>`)]] },
  // Colour correction (grade): how the area is drawn (the tool only), the brush's width, the soft edge, the correction.
  gmode: { k: "mode", t: "seg", label: "prop.area", options: [["lasso", "opt.area.lasso", ICON.gLasso], ["brush", "opt.area.brush", ICON.gBrush]], create: true },
  gsize: { k: "size", t: "num", label: "prop.size", min: 2, max: 800, exp: true, unit: "px", when: (g) => g("mode") === "brush" },
  feather: { k: "feather", t: "num", label: "prop.feather", title: "prop.feather.title", min: 0, max: 300, exp: false, unit: "px" },
  hue: { k: "hue", t: "num", label: "prop.hue", title: "prop.hue.title", min: -180, max: 180, int: true, signed: true, unit: "°" },
  sat: { k: "sat", t: "num", label: "prop.sat", title: "prop.sat.title", min: -100, max: 100, int: true, signed: true },
  bright: { k: "bright", t: "num", label: "prop.bright", title: "prop.bright.title", min: -100, max: 100, int: true, signed: true },
  contrast: { k: "contrast", t: "num", label: "prop.contrast", title: "prop.contrast.title", min: -100, max: 100, int: true, signed: true },
  guide: { k: "guide", t: "toggle", label: "prop.guide", title: "prop.guide.title", ico: ico(`<path d="M3 15c3-6 6 6 9 0s6-6 9 0"/>`) },
};
const ARROWS_PROPS = [P.color, P.width, P.opacity, P.ahead, P.headSize, P.step, P.alen, P.adir, P.aside, P.guide, { ...P.dash, when: (g) => g("guide") !== false }];
const PROPS = {
  brush: [P.color, P.size, P.opacity, P.pressure, P.smooth],
  // The lasso tool, and a selected closed brush stroke (propType).
  lasso: [P.color, P.size, P.opacity, P.pressure, P.smooth, P.pattern, P.ipattern, P.bfill, P.bfillOpacity, P.gap, P.hatchWidth],
  pencil: [P.color, P.size, P.opacity, P.pressure, P.smooth],
  marker: [P.color, P.size, P.opacity, P.smooth],
  eraser: [P.esize, P.emode],
  line: [P.color, P.width, P.opacity, P.dash, P.head0, P.head1, P.body, P.headSize],
  arrow: [P.color, P.width, P.opacity, P.dash, P.head0, P.head1, P.body, P.headSize],
  // The stroke arrows tool, and a selected arrows stroke.
  arrows: ARROWS_PROPS,
  // The shape tool (id "rect") draws either; a selected shape keeps its kind. No stroke switch: the outline is
  // always drawn (shapes made with it off keep it off).
  rect: [P.shape, P.color, P.width, P.dash, P.fillOn, P.fill, P.fillOpacity, P.radius, P.opacity],
  ellipse: [P.color, P.width, P.dash, P.fillOn, P.fill, P.fillOpacity, P.opacity],
  text: [P.font, P.tsize, P.color, P.bold, P.italic, P.underline, P.align, P.bgOn, P.bg, P.bgOpacity, P.outline, P.outlineColor, P.opacity],
  pin: [P.color, P.psize],
  image: [P.border, P.borderColor, P.shadow, P.opacity],
  grade: [P.gmode, P.gsize, P.feather, P.hue, P.sat, P.bright, P.contrast],
  select: [],
};

// ---- the tool preview -------------------------------------------------------------------------------
// While a tool's settings change, a card under the props bar shows a sample drawn with them through review-core's own
// primitives (so it looks as the drawing will), at screen scale like the settings themselves — shrunk only when the
// sample does not fit the card (its scale is shown then).
const PV_W = 168, PV_H = 84;
// The stand-in picture (reference images, colour correction): sky, sun, hills — colours that show a correction.
const PV_PIC = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100"><defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3d7bd9"/><stop offset="1" stop-color="#a9d4f5"/></linearGradient></defs><rect width="200" height="100" fill="url(#s)"/><circle cx="148" cy="28" r="13" fill="#ffd66b"/><path d="M0 74 52 40l38 28 28-18 82 50H0z" fill="#4f9b5a"/><path d="M0 100V82l62-20 50 22 38-10 50 26z" fill="#2c6b3a"/><path d="M14 100l10-30 10 30z" fill="#c0392b"/></svg>`);
// A sample stroke as a hand draws it: base(t) for t 0…1 with a little steady jitter, smoothed as onMove smooths a
// drawn stroke (so Smoothing shows), with a pen's pressure rising and falling along it (else 0.5, as a mouse).
function pvHand(base, smooth, pen){
  const n = 120, a = 1 - (Number(smooth) || 0) * 0.82, pts = [];
  let sm = null;
  for (let i = 0; i <= n; i++){
    const t = i / n, [bx, by] = base(t);
    const x = bx + 1.2 * Math.sin(i * 2.3 + 0.4), y = by + 1.8 * (Math.sin(i * 1.9) + Math.sin(i * 4.3 + 0.7)) / 2;
    sm = sm ? [sm[0] + (x - sm[0]) * a, sm[1] + (y - sm[1]) * a] : [x, y];
    if (pts.length && Math.hypot(sm[0] - pts[pts.length - 3], sm[1] - pts[pts.length - 2]) < 0.75) continue;
    pts.push(Math.round(sm[0] * 100) / 100, Math.round(sm[1] * 100) / 100, pen ? Math.round((0.15 + 0.85 * Math.sin(Math.PI * t)) * 100) / 100 : 0.5);
  }
  return pts;
}
const pvWave = (t) => [18 + t * (PV_W - 36), PV_H / 2 - Math.sin(t * Math.PI * 2) * PV_H * 0.2];
const pvLoop = (t) => { const a = t * Math.PI * 2, r = 1 + 0.07 * Math.sin(a * 3); return [PV_W / 2 + Math.cos(a) * PV_W * 0.28 * r, PV_H / 2 + Math.sin(a) * PV_H * 0.3 * r]; };
// The sample of tool t with its style st (screen px): { items, extra: [x0, y0, x1, y1] boxes beyond the items',
// pic: true = the stand-in picture under it all, over: markup on top }, or null (a tool with nothing to show).
// o.pen: the last drawing was made with a pen (Pressure then shows; a mouse stroke has none), o.gradeLines: the
// correction areas' outlines are on.
function pvSample(t, st, text, o = {}){
  const mk = (kind, sub, data) => ({ id: "pv-" + t, kind, sub, z: 1, data });
  const pen = st.pressure !== false && !!o.pen;
  if (t === "brush" || t === "pencil" || t === "marker"){
    return { items: [mk("stroke", t, { color: st.color, size: st.size, opacity: st.opacity, pressure: pen, pen: t !== "marker" && pen, pts: pvHand(pvWave, st.smooth, t !== "marker" && pen) })] };
  }
  if (t === "lasso"){
    // (Random: one of its patterns stands for them.)
    const pattern = st.pattern === "random" ? RANDOM_PATTERNS[0] : st.pattern;
    return { items: [mk("stroke", "brush", { color: st.color, size: st.size, opacity: st.opacity, pressure: pen, pen, close: true, pattern, fill: st.fill, fillOpacity: st.fillOpacity, gap: st.gap,
      ...(st.hatchWidth > 0 ? { hatchWidth: st.hatchWidth } : {}), pts: pvHand(pvLoop, st.smooth, pen) })] };
  }
  if (t === "arrows"){
    return { items: [mk("stroke", "arrows", { color: st.color, width: st.width, opacity: st.opacity, dash: st.dash, head1: st.head1, headSize: st.headSize, step: st.step, len: st.len, dir: st.dir, side: st.side, guide: st.guide !== false, pts: pvHand(pvWave, 0.5, false) })] };
  }
  if (t === "line" || t === "arrow"){
    return { items: [mk("shape", t, { color: st.color, width: st.width, opacity: st.opacity, dash: st.dash, head0: st.head0, head1: st.head1, body: st.body, headSize: st.headSize, pts: [26, PV_H - 20, PV_W - 26, 20] })] };
  }
  if (t === "rect" || t === "ellipse"){
    const ell = t === "ellipse" || st.shape === "ellipse";
    return { items: [mk("shape", ell ? "ellipse" : "rect", { color: st.color, strokeOn: st.strokeOn, width: st.width, dash: st.dash, fillOn: st.fillOn, fill: st.fill, fillOpacity: st.fillOpacity, radius: ell ? 0 : st.radius || 0, opacity: st.opacity, x: 34, y: 16, w: PV_W - 68, h: PV_H - 32, rot: 0 })] };
  }
  if (t === "text"){
    // Centred on the card: laid out at 0, 0, then moved by its box.
    const d = { ...st, text, x: 0, y: 0, rot: 0 }, b = RC.textLayout(d).box, o = Math.max(0, st.outline || 0);
    d.x = PV_W / 2 - (b[0] + b[2] / 2); d.y = PV_H / 2 - (b[1] + b[3] / 2);
    return { items: [mk("text", null, d)], extra: [[d.x + b[0] - o, d.y + b[1] - o, d.x + b[0] + b[2] + o, d.y + b[1] + b[3] + o]] };
  }
  if (t === "pin") return { items: [mk("pin", null, { color: st.color, size: st.size, x: PV_W / 2, y: PV_H / 2, label: "1" })] };
  if (t === "image"){
    const w = 92, h = 46, x = (PV_W - w) / 2, y = (PV_H - h) / 2 - 3, bw = Math.max(0, st.border || 0), sp = Math.min(w, h) * 0.05 + bw;
    return { items: [mk("image", null, { shot: "pv", x, y, w, h, rot: 0, crop: null, iw: 200, ih: 100, border: st.border, borderColor: st.borderColor, shadow: st.shadow, opacity: st.opacity })],
      extra: [[x - bw - sp, y - bw - sp, x + w + bw + sp * 2, y + h + bw + sp * 2]] };
  }
  if (t === "eraser"){
    // A stroke under the eraser's circle: Object takes the whole stroke (shown faded), Partial cuts the circle out.
    const r = Math.max(1, (st.size || 0) / 2), cx = PV_W / 2, cy = PV_H / 2, pts = pvHand(pvWave, 0.5, false), runs = [[]];
    for (let i = 0; i < pts.length; i += 3){
      const inside = Math.hypot(pts[i] - cx, pts[i + 1] - cy) < r + 3;
      if (st.mode === "partial" && inside){ if (runs[runs.length - 1].length) runs.push([]); continue; }
      runs[runs.length - 1].push(pts[i], pts[i + 1], pts[i + 2]);
    }
    const op = st.mode === "partial" ? 1 : 0.3;
    const items = runs.filter((p) => p.length >= 6).map((p, i) => ({ ...mk("stroke", "brush", { color: "#d0d4da", size: 6, opacity: op, pressure: false, pen: false, pts: p }), id: "pv-er" + i }));
    const c = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#000" stroke-opacity=".6" stroke-width="3"/><circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#fff" stroke-width="1.5"/>`;
    return { items, extra: [[cx - r - 2, cy - r - 2, cx + r + 2, cy + r + 2]], over: c };
  }
  if (t === "grade"){
    const brush = st.mode === "brush";
    const it = mk("grade", null, { mode: brush ? "brush" : "lasso", ...(brush ? { size: st.size } : {}), feather: st.feather || 0, hue: st.hue || 0, sat: st.sat || 0, bright: st.bright || 0, contrast: st.contrast || 0,
      pts: pvHand(brush ? pvWave : pvLoop, 0.5, false) });
    return { items: [it], pic: true, noPrims: o.gradeLines === false };
  }
  return null;
}
// The card's markup for tool t: { svg, scale } (scale < 1: the sample was shrunk to fit), or null.
function pvMarkup(t, st, text, o){
  const s = pvSample(t, st, text, o);
  if (!s || (!s.items.length && !s.over)) return null;
  let b = [0, 0, PV_W, PV_H];
  for (const bb of [...s.items.map((it) => RC.boundsOf(it)), ...(s.extra || [])]){
    if (!bb.every(Number.isFinite)) continue;
    b = [Math.min(b[0], bb[0] - 4), Math.min(b[1], bb[1] - 4), Math.max(b[2], bb[2] + 4), Math.max(b[3], bb[3] + 4)];
  }
  // (Grown to the card's proportions about the sample's middle, so the sample is not stretched.)
  let w = b[2] - b[0], h = b[3] - b[1];
  const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
  if (w / h < PV_W / PV_H) w = h * PV_W / PV_H; else h = w * PV_H / PV_W;
  const vb = [cx - w / 2, cy - h / 2, w, h].map((v) => Math.round(v * 100) / 100);
  let body = "";
  if (s.pic){
    body += `<image href="${PV_PIC}" x="${vb[0]}" y="${vb[1]}" width="${vb[2]}" height="${vb[3]}" preserveAspectRatio="none"/>`;
    body += RC.gradeSvgMarkup(s.items, { href: PV_PIC, vb });
  }
  // (Pictures: the stand-in, not a shot.)
  if (!s.noPrims) for (const it of s.items) body += RC.primsOf(it, null).map((p) => RC.primSvg(p.img !== undefined ? { ...p, src: PV_PIC } : p)).join("");
  body += s.over || "";
  return { svg: `<svg viewBox="${vb.join(" ")}" width="${PV_W}" height="${PV_H}" preserveAspectRatio="xMidYMid meet">${body}</svg>`, scale: PV_W / w };
}

const isDrawing = (it) => it.kind !== "note";
// The props a drawing shows / takes: a closed brush stroke is a lasso (the lasso tool makes them; FORMAT.md keeps them
// brush strokes with data.close).
const propType = (it) => { const t = typeOf(it); return t === "brush" && it.data?.close ? "lasso" : t; };
// Tools that draw a freehand stroke (the brush circle follows the pointer).
const freehand = (t) => STROKE_TOOLS.has(t) || t === "lasso";
// Reference images (kind "image") show the store's shots: RC.setImageSource(store.shotSrc), set by obStart.
// Pictures a reference image is made from: anything the browser decodes. Kept at most REF_MAX px on the long side.
const REF_MAX = 2048;
const REF_RE = /\.(jpe?g|png|gif|webp|bmp|avif|svg)$/i;
const refAlpha = (typeOrName) => /png|gif|webp|svg|avif/i.test(String(typeOrName || ""));
// A reference image's crop frame: the whole source picture in doc units — origin O (its top-left), axes u / v
// (the drawing's rotation) and the doc units per picture width / height (sx, sy). Cropping moves the box, never
// the picture, so every crop gesture works from the frame taken when it started.
function cropFrame(d){
  const c = RC.imgCrop(d), sx = d.w / c[2], sy = d.h / c[3];
  const a = (d.rot || 0) * Math.PI / 180, u = [Math.cos(a), Math.sin(a)], v = [-Math.sin(a), Math.cos(a)];
  const tlx = d.x + d.w / 2 - u[0] * d.w / 2 - v[0] * d.h / 2, tly = d.y + d.h / 2 - u[1] * d.w / 2 - v[1] * d.h / 2;
  return { O: [tlx - u[0] * c[0] * sx - v[0] * c[1] * sy, tly - u[1] * c[0] * sx - v[1] * c[1] * sy], u, v, sx, sy };
}
const toImg = (F, x, y) => { const dx = x - F.O[0], dy = y - F.O[1]; return [(dx * F.u[0] + dy * F.u[1]) / F.sx, (dx * F.v[0] + dy * F.v[1]) / F.sy]; };
const fromImg = (F, nx, ny) => [F.O[0] + F.u[0] * nx * F.sx + F.v[0] * ny * F.sy, F.O[1] + F.u[1] * nx * F.sx + F.v[1] * ny * F.sy];
// Sets the crop window c (0…1 of the picture) and the box that shows it, the picture staying where frame F has it.
function applyCrop(d, F, c){
  d.w = c[2] * F.sx; d.h = c[3] * F.sy;
  const tl = fromImg(F, c[0], c[1]);
  const cx = tl[0] + F.u[0] * d.w / 2 + F.v[0] * d.h / 2, cy = tl[1] + F.u[1] * d.w / 2 + F.v[1] * d.h / 2;
  d.x = cx - d.w / 2; d.y = cy - d.h / 2;
  d.crop = c[0] <= 1e-4 && c[1] <= 1e-4 && c[2] >= 1 - 1e-4 && c[3] >= 1 - 1e-4 ? null : c.map((v) => Math.round(v * 1e5) / 1e5);
}
// Elements that already carry this module's pointer listeners (a board view keeps one viewport for ever).
const wired = new WeakSet();

function fmtTime(t, fps){
  if (!Number.isFinite(t)) return "";
  const f = Math.round((t % 1) * (fps || 25));
  const s = Math.floor(t) % 60, m = Math.floor(t / 60) % 60, h = Math.floor(t / 3600);
  const p = (n) => String(n).padStart(2, "0");
  return (h ? h + ":" + p(m) : m) + ":" + p(s) + "." + p(Math.min(f, Math.round(fps || 25) - 1));
}
// An audio note's time: m:ss.d (h:mm:ss.d past an hour).
function fmtClock(t){
  if (!Number.isFinite(t) || t < 0) return "";
  const d = Math.floor(t * 10 + 1e-6), s = Math.floor(d / 10) % 60, m = Math.floor(d / 600) % 60, h = Math.floor(d / 36000);
  const p = (n) => String(n).padStart(2, "0");
  return (h ? h + ":" + p(m) : m) + ":" + p(s) + "." + (d % 10);
}
function fmtDate(ms){
  try { return new Date(ms).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
  catch { return ""; }
}

// ---- durable write queue (shared by every annotator) ----------------------------------------------
// Every row write goes through this one queue, never straight to fetch(): one entry per row id (the
// newest wins: {op: "put", body, create} or {op: "del"}, `key` = the asset / board it belongs to), kept
// in localStorage until the server has it, retried with backoff while it fails, sent with keepalive when
// the page goes away. Writes are therefore never tied to the annotator's current asset: switching clips
// mid-save, a failed request or a closed window used to drop notes and replies (0.87.1).
// Storage: one key per window (the store's queue prefix + window id = {ts, entries}), refreshed while it holds entries;
// a start adopts the keys of windows that stopped refreshing theirs (closed / crashed). The prefix is
// outside "sight.*" on purpose: hydrateSettings() drops sight.* keys the server lacks.
// The prefix is the store's (`store.queue.prefix`; Sight's: "sight-annot-outbox:v2:", which also adopts the v1 key),
// so one host's or one user's queue is never replayed through another (Coreline: "coreline:<host>:<user>:…").
const OB_PREFIX_DEFAULT = (store) => `annot-outbox:${store.kind || "store"}:`;
// OB_STALE: background tabs run timers about once a minute, so a live window may refresh its key late.
const OB_STALE = 180000, OB_TIMEOUT = 20000, OB_RECENT = 30000;
const OB = {
  store: null, // the host's store (createAnnotator; the first one): the queue's transport (store.writeRow) and its keys
  prefix: "", legacy: [], // this store's key prefix and its older single keys (obStart)
  map: new Map(), busy: false, gone: false, timer: 0, fails: 0, batchFails: 0, waiters: [], badge: null, note: "", noteTimer: 0,
  key: "", // this window's key: prefix + a window id (obStart)
  // Writes that landed lately (id -> {e, at, sentAt}): a load() whose GET raced them still shows them (obOverlay).
  recent: new Map(),
  inflight: new Set(), // row ids with a request on the way (obBeacon leaves them alone)
  // When the newest write of each row that landed from this window was made (entry.at): an adopted entry made
  // before it is older than what the server has and is skipped (obAdopt).
  landedAt: new Map(),
  handed: new Set(), // rows whose queued writes went to another window: the next write here is an upsert
  stored: false, // the last obSave() wrote this window's key (so a missing key means another window adopted it)
  // Every annotator's "commit what is open and queue it" (settle), for the page going away.
  settlers: new Set(),
};
const OB_ID = /^[0-9a-f]{16}$/;
function obValid(id, e){
  return typeof id === "string" && OB_ID.test(id) && e && typeof e === "object"
    && (e.op === "del" || (e.op === "put" && e.body && typeof e.body === "object" && e.body.id === id));
}
function obSave(){
  try {
    // ts 0 once the page is going away: the next start (a reload, the next launch) adopts it straight away.
    if (OB.map.size) localStorage.setItem(OB.key, JSON.stringify({ ts: OB.gone ? 0 : Date.now(), entries: [...OB.map] }));
    else localStorage.removeItem(OB.key);
    OB.stored = OB.map.size > 0;
  } catch {
    // A stale copy would replay old rows over newer ones at the next start: better none at all.
    OB.stored = false;
    try { localStorage.removeItem(OB.key); } catch {}
  }
}
// Entries of windows that are gone (their key not refreshed for OB_STALE), plus the v1 single key.
function obAdopt(){
  try {
    const now = Date.now(), keys = [];
    for (let i = 0; i < localStorage.length; i++){
      const k = localStorage.key(i);
      // (a window id never holds ":": a longer prefix that starts with this one — another user's — is not ours)
      if (k && (OB.legacy.includes(k) || (k.startsWith(OB.prefix) && k !== OB.key && !k.slice(OB.prefix.length).includes(":")))) keys.push(k);
    }
    for (const k of keys){
      let v = null;
      try { v = JSON.parse(localStorage.getItem(k)); } catch {}
      const entries = Array.isArray(v) ? v : v && Array.isArray(v.entries) ? v.entries : null;
      if (v && !Array.isArray(v) && now - (Number(v.ts) || 0) < OB_STALE) continue; // a live window's queue
      if (entries) for (const item of entries){
        if (!Array.isArray(item)) continue;
        const [id, e] = item;
        // Not over a newer write of this window (queued, or landed after the adopted one was made).
        if (obValid(id, e) && !OB.map.has(id) && (Number(e.at) || 0) > (OB.landedAt.get(id) ?? -1)) OB.map.set(id, e);
      }
      localStorage.removeItem(k);
    }
  } catch {}
  obSave();
}
// Frozen too long (App Nap, a suspended tab, bfcache) and another window adopted this queue: that window sends
// it, this one drops its copy. Checked before anything here writes or sends (`ignoreGone`: from pageshow).
function obHandedOff(ignoreGone){
  let gone = false;
  try { gone = OB.stored && (ignoreGone || !OB.gone) && localStorage.getItem(OB.key) === null; } catch {}
  if (!gone) return false;
  for (const id of OB.map.keys()) OB.handed.add(id);
  OB.map.clear(); OB.stored = false; obPaint();
  return true;
}
function obPut(body, create){
  obHandedOff();
  const prev = OB.map.get(body.id);
  // A row whose create (or revive after a delete) has not landed yet still needs the POST (an upsert).
  const mustCreate = !!create || prev?.op === "del" || (prev?.op === "put" && prev.create) || OB.handed.delete(body.id);
  // A copy: the row as it is now, whatever happens to the live item afterwards. Its updated_at is the write's own
  // time (entry.at): a stale entry replayed later carries its old time, so a merging store keeps a newer row.
  const at = Date.now(), copy = structuredClone(body);
  copy.updated_at = at;
  OB.map.set(body.id, { op: "put", body: copy, create: mustCreate, key: body.target_asset_id || body.board_id || null, at });
  obSave();
  obKick(0);
}
function obDel(id, key){
  obHandedOff();
  OB.map.set(id, { op: "del", key: key || null, at: Date.now() });
  obSave();
  obKick(0);
}
function obKick(ms){
  if (OB.busy) return; // the running pass re-reads the map before it ends
  clearTimeout(OB.timer);
  OB.timer = setTimeout(obDrain, ms);
}
// Rows of `key` with the writes laid over them that the server may not show yet: queued ones, and ones that
// landed lately while the GET may have read the database before them. A landed write counts only where the row
// the GET returned is older than the request (updated_at < sentAt; same machine, same clock) — or, for a create,
// missing — so a change made on the server since (an import, another window, the phone) is never hidden.
function obOverlay(rows, key){
  const out = new Map(rows.map((r) => [r.id, r]));
  const now = Date.now();
  const lay = (id, e) => {
    if (e.op === "del") out.delete(id);
    else {
      const row = { ...(out.get(id) || {}), id, kind: e.body.kind, shape_kind: e.body.shape_kind, z_index: e.body.z_index, data: structuredClone(e.body.data) };
      if (row.created_at == null && e.body.created_at != null) row.created_at = e.body.created_at;  // (a create not landed yet)
      out.set(id, row);
    }
  };
  for (const [id, r] of OB.recent){
    if (now - r.at > OB_RECENT){ OB.recent.delete(id); continue; }
    if (r.e.key !== key || OB.map.has(id)) continue;
    const row = out.get(id), older = row && (Number(row.updated_at) || 0) < r.sentAt;
    if (r.e.op === "del" ? older : (older || (!row && r.e.create))) lay(id, r.e);
  }
  for (const [id, e] of OB.map) if (e.key === key) lay(id, e);
  return [...out.values()];
}
// The rows of `key` are about to be read after a server-side change (an import, a reload): no landed write may
// stand in for them.
function obForget(key){ for (const [id, r] of OB.recent) if (r.e.key === key) OB.recent.delete(id); }
// 4xx (except 408 / 429) = the server refuses this row for good: retrying cannot help, keep the rest moving.
class ObRefused extends Error {}
// One write through the store (req: see obReq). Its error message is "<op> <id>: <status>" for an HTTP answer
// (obDrain tells those from "no answer at all" by that shape).
async function obFetch(req){
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), OB_TIMEOUT); // a hung request must not stall the queue for good
  try {
    const r = await OB.store.writeRow(req, { signal: ctl.signal });
    if (r.ok) return;
    const msg = `${req.op} ${req.id || "rows"}: ${r.status}`;
    if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) throw new ObRefused(msg);
    throw new Error(msg);
  } finally { clearTimeout(t); }
}
// The store contract's row writes (docs/ARCHITECTURE.md "Annotator store"): a create (an upsert: the full row),
// a patch of obFields (a row gone on the server is skipped, never revived), a delete, a batch of patches.
const obReq = (id, e) => e.op === "del" ? { op: "delete", id, at: Number(e.at) || null }
  : e.create ? { op: "create", id, body: e.body }
  : { op: "patch", id, body: obFields(e.body) };
function obFields(b){ return { data: b.data, z_index: b.z_index, color: b.color, x: b.x, y: b.y, w: b.w, h: b.h, shape_kind: b.shape_kind, updated_at: b.updated_at }; }
// Removes `e` once sent, unless a newer write for the row came in meanwhile (that one is sent next).
// `refused`: the server did not take it; it must not show (OB.recent) nor count as landed.
function obDone(id, e, sentAt, refused){
  if (OB.map.get(id) !== e) return;
  OB.map.delete(id);
  if (!refused){
    OB.recent.set(id, { e, at: Date.now(), sentAt: sentAt || 0 });
    OB.landedAt.set(id, Number(e.at) || Date.now());
  }
  obSave();
}
async function obDrain(){
  if (OB.busy || !OB.store) return;  // (defensive: nothing is queued before the first store starts the queue)
  obHandedOff();
  OB.busy = true;
  clearTimeout(OB.timer);
  let failed = false;
  try {
    // Each pass sends what the map holds; rows that failed wait for the next timer, the others keep going.
    for (let pass = 0; OB.map.size && pass < 50; pass++){
      const batch = [...OB.map], failedNow = new Set();
      let down = false; // no answer at all (network error / timeout): the other rows would only wait too
      const one = async (id, e) => {
        if (down){ failedNow.add(id); return; }
        const sentAt = Date.now();
        OB.inflight.add(id);
        try { await obFetch(obReq(id, e)); obDone(id, e, sentAt); }
        catch (err){
          if (err instanceof ObRefused){ console.warn("annotation write refused", err); obDone(id, e, 0, true); obRefusedNote(); }
          else { failedNow.add(id); down = !/^\w+ \S+: \d+$/.test(err.message || ""); console.warn("annotation save failed, will retry", err); }
        }
        finally { OB.inflight.delete(id); }
      };
      // Creates and deletes one by one; plain updates in one batch, or one by one (PATCH: a row gone on the
      // server is skipped, never revived) once the batch failed twice or was refused.
      const updates = batch.filter(([, e]) => e.op === "put" && !e.create && !e.single);
      for (const [id, e] of batch) if (e.op === "del" || e.create || e.single) await one(id, e);
      if (updates.length && down) for (const [id] of updates) failedNow.add(id);
      else if (updates.length){
        const sentAt = Date.now();
        for (const [id] of updates) OB.inflight.add(id);
        try {
          await obFetch({ op: "batch", items: updates.map(([id, e]) => ({ id, ...obFields(e.body) })) });
          for (const [id, e] of updates) obDone(id, e, sentAt);
          OB.batchFails = 0;
        } catch (err){
          console.warn("annotation batch failed", err);
          if (err instanceof ObRefused || ++OB.batchFails >= 2) for (const [id, e] of updates) if (OB.map.get(id) === e) e.single = true;
          if (!(err instanceof ObRefused)) for (const [id] of updates) failedNow.add(id);
        } finally { for (const [id] of updates) OB.inflight.delete(id); }
      }
      if (failedNow.size){ failed = true; break; }
    }
  } finally {
    OB.busy = false;
    obSave();
  }
  OB.fails = failed ? OB.fails + 1 : 0;
  obPaint();
  if (OB.map.size) OB.timer = setTimeout(obDrain, failed ? Math.min(30000, 1000 * 2 ** Math.min(OB.fails - 1, 5)) : 0);
  // A waiter is done once the entries it waited for are gone (sent, or replaced by newer ones), or on a failure.
  OB.waiters = OB.waiters.filter((w) => {
    const left = w.of.some(([id, e]) => OB.map.get(id) === e);
    if (left && !failed) return true;
    w.res(!left);
    return false;
  });
}
// Resolves once every write queued so far has landed (true), or an attempt failed (false; retries go on).
function obFlush(){
  if (!OB.map.size) return Promise.resolve(true);
  const p = new Promise((res) => OB.waiters.push({ of: [...OB.map], res }));
  if (!OB.busy) obDrain();
  return p;
}
// The page is going away: every request at once (the page may not live to see one answer), keepalive, within
// its 64 KB budget. Whatever does not fit or fails stays stored for the next start.
function obBeacon(){
  if (!OB.store) return;
  let budget = 60000;
  for (const [id, e] of OB.map){
    if (OB.inflight.has(id)) continue; // an older request for the row is on the way: never race it (stays stored)
    const req = obReq(id, e.op === "put" && !e.create && !e.single ? { ...e, single: true } : e);
    const size = (req.body ? JSON.stringify(req.body) : "").length + 200;
    if (size > budget) continue;
    budget -= size;
    const sentAt = Date.now();
    OB.inflight.add(id);
    let sent;
    try { sent = OB.store.writeRow(req, { keepalive: true }); } catch (err){ sent = Promise.reject(err); }  // (now: the page is going away)
    Promise.resolve(sent).then((r) => { if (r.ok) obDone(id, e, sentAt); }).catch(() => {})
      .finally(() => OB.inflight.delete(id));
  }
}
function obRefusedNote(){
  OB.note = OBT()("queue.refused");
  clearTimeout(OB.noteTimer);
  OB.noteTimer = setTimeout(() => { OB.note = ""; obPaint(); }, 8000);
}
// A failing or refused save is shown until it goes through: a fixed badge (tap / click = retry now), on every screen.
// The queue's labels: the first annotator's (obStart), Sight's English before that.
const OBT = () => OB.t || defaultT;
function obPaint(){
  const show = (OB.fails && OB.map.size) || OB.note;
  if (!show && !OB.badge) return;
  if (!OB.badge){
    const b = document.createElement("button");
    b.type = "button";
    b.className = "an-outbox";
    b.title = OBT()("queue.badgeTitle");
    b.addEventListener("click", () => { OB.note = ""; OB.fails = 0; obPaint(); obKick(0); });
    document.body.appendChild(b);
    OB.badge = b;
  }
  const n = OB.map.size;
  OB.badge.hidden = !show;
  OB.badge.textContent = OB.fails && n ? OBT()("queue.unsaved", { count: n }) : OB.note;
}
// Starts the page's one queue on the first store (createAnnotator): its keys, the page listeners, adopting the writes
// left over by closed windows of the same store. A later annotator must bring the same queue (one per page).
// The prefix ends with ":" and its parts hold no ":" of their own (a host encodes them, e.g. encodeURIComponent).
function obStart(store, t){
  if (!OB.t && t) OB.t = t;
  if (OB.store){
    if (store !== OB.store) throw new Error("createAnnotator: one write queue per page, so one store per page (pass the same store object)");
    return;
  }
  const prefix = String(store.queue?.prefix || OB_PREFIX_DEFAULT(store));
  if (!prefix.endsWith(":")) throw new Error(`createAnnotator: store.queue.prefix must end with ":" ("${prefix}")`);
  OB.store = store;
  OB.prefix = prefix;
  OB.legacy = Array.isArray(store.queue?.legacy) ? store.queue.legacy.map(String) : [];
  OB.key = prefix + Math.random().toString(16).slice(2) + Date.now().toString(16);
  // Writes left over from a closed window or the last session (the server was gone): send them now.
  obAdopt();
  if (OB.map.size) setTimeout(obDrain, 1500);
  // Reference images show this store's shots.
  RC.setImageSource((id) => store.shotSrc(id));
}
// The page listeners are added on import (before the host's own: the pagehide beacon goes out before any other
// keepalive request takes the page's budget), and do nothing until a store started the queue.
if (typeof window !== "undefined"){
  // Going away for good: open editors commit too. Only hidden (minimized, another app): queue what is
  // committed, leave a field being typed in alone.
  const away = (full) => { for (const s of OB.settlers){ try { (full ? s.settle : s.stage)(); } catch (e){ console.warn(e); } } };
  window.addEventListener("pagehide", () => { if (!OB.store) return; away(true); OB.gone = true; obSave(); if (OB.map.size) obBeacon(); });
  document.addEventListener("visibilitychange", () => { if (OB.store && document.hidden){ away(false); obSave(); if (OB.map.size) obKick(0); } });
  window.addEventListener("pageshow", (e) => { if (!e.persisted || !OB.store) return; obHandedOff(true); OB.gone = false; obSave(); if (OB.map.size) obKick(0); });
  // Keeps this window's stored queue marked as alive, so another window's start does not adopt it.
  setInterval(() => {
    if (!OB.map.size || obHandedOff()) return;
    obSave();
  }, 5000);
  // A window that crashed while this one ran: its queue turns stale later and is picked up here.
  setInterval(() => { if (!OB.store) return; const n = OB.map.size; obAdopt(); if (OB.map.size > n) obKick(0); }, 60000);
}

// =================================================================================================

// One copy for the lightbox, the board and compare. Each used to keep its own and the last one to
// save won, so a colour set on a picture could come back as the default on the next file.
// The tool in hand is not one of these: annotation mode always starts on the brush.
let sharedStyles = null, sharedStamp = null;
const styleWatchers = new Set();
function pokeStyles(){ for (const fn of styleWatchers){ try { fn(); } catch {} } }

// Shared by every annotator of the page (the lightbox's, the compare view's): the files a tracker sync runs on now,
// and the "aid|key" pairs already synced on opening this session (trkCheck) — two annotators on one file must not
// sync it twice at once.
const TRK_SYNCING = new Set(), TRK_AUTO = new Set();
export function createAnnotator(host){
  // Every server call goes through the store (docs/ARCHITECTURE.md "Annotator store"; Sight's: sight-store.js).
  const store = host.store;
  if (!store) throw new Error("createAnnotator: host.store is required");
  // UI strings: T plain text, TH html (labels.js); host.t is read at call time (a host may switch languages).
  const { t: T, th: TH, has: hasLabel } = makeLabels((key, vars) => host.t?.(key, vars));
  // An option's name: a label key, or a glyph shown as it is (arrow heads, alignment).
  const optName = (n) => (hasLabel(n) ? T(n) : n);
  obStart(store, T);
  injectStyles();
  // The notes panel's on / off is remembered per host; on a board it starts closed (the view is often narrow).
  const panelKey = host.board ? "sight.annotate.panel.board" : "sight.annotate.panel";
  // The notes panel (S.readOn): notes, replies, a click on a picture goes there; the composer shows while drawing.
  // One switch whether drawing or not (togglePanel); S.panelOn serves only a host without a reading panel.
  const readKey = host.board ? "sight.annotate.read.board" : "sight.annotate.read";
  const S = {
    on: false, panelOn: readJSON(panelKey, host.board ? false : true), readOn: !!readJSON(readKey, false), hidden: false, onion: !!readJSON("sight.annotate.onion", false), hiddenReplies: new Set(),
    tool: "brush", gradeLines: readJSON("sight.annotate.gradeLines", true) !== false, styles: loadStyles(), stamp: loadStamp(), stampVideos: readJSON("sight.annotate.stamp.videos", {}) || {}, stampDrag: false, stampKey: "", hold: readJSON("sight.annotate.hold", 0),
    asset: null, kind: null, au: null, items: new Map(), saved: new Set(), loading: null, createdAt: new Map(), seenAt: new Map(), applyQ: null, statusBusy: 0,
    sel: new Set(), crop: null, lastPtr: "mouse", undo: [], redo: [], clip: null, clipCut: false,
    light: null, bar: null, ui: null, b2: null, b3: null, layer: null,
    drag: null, hover: null, edit: null, region: null, pending: [], cleanPic: false, altHeld: false,
    anchors: {}, // last point of each drawing tool, for Shift+click (a straight line from there)
    fps: 25, raf: 0, lastSig: "", dirty: new Set(), saveTimer: 0, views: new Map(), curVk: null,
    status: "", versions: [], prevOpen: null, filter: readJSON("sight.annotate.filter", "all"),
    plate: null, shotView: null, shotFit: null, adopt: new Set(), dict: null, dictTa: null,
    // Picture texts typed before the note exists (saveDraft): key -> {pic, text, at, view}; capKey: the key the
    // composer's second field shows; capStash: asset id -> its drafts while another file is set (this session).
    capDrafts: new Map(), capKey: null, capStash: new Map(),
    editId: null,  // the note card in edit mode (editNote): its text field, × on its pictures, the + block
    curPg: null,   // picture / PSD: the drawing sheet of the picked note on screen (curSheet; FORMAT ctx.pg)
    pgNew: null,   // the empty sheet the + block of the note in edit mode just opened (shown on its card until drawn on)
  };

  // Board mode: the Canvas view's annotator (see the header). Every board-specific branch below goes through this.
  const isBoard = () => S.kind === "board";
  // Settings: read through the host (host.getSetting(key) → the stored string or null), written through putSetting.
  // (A function declaration: S's initializer above reads settings before this line runs.)
  function getSetting(k){ return host.getSetting ? host.getSetting(k) : localStorage.getItem(k); }
  function readJSON(k, dflt){ try { const v = JSON.parse(getSetting(k)); return v ?? dflt; } catch { return dflt; } }
  function writeJSON(k, v){ try { host.putSetting(k, JSON.stringify(v)); } catch {} }
  function loadStyles(){
    if (sharedStyles) return sharedStyles;
    const saved = readJSON("sight.annotate.styles", {}) || {};
    const out = {};
    for (const [k, v] of Object.entries(DEFAULT_STYLES)) out[k] = { ...v, ...(saved[k] || {}) };
    // 0.109: the brush's Close switch and the arrow tool's Stroke mode became the Lasso and Stroke arrows tools —
    // their settings move over once (while the new tool has none saved) and leave the old tools.
    const moveKeys = (from, to, keys) => {
      const src = saved[from] || {};
      if (!saved[to]) for (const key of keys) if (src[key] !== undefined) out[to][key] = src[key];
      for (const key of keys) if (!(key in DEFAULT_STYLES[from])) delete out[from][key];
    };
    moveKeys("brush", "lasso", ["pattern", "fill", "fillOpacity", "gap"]);
    delete out.brush.close;
    moveKeys("arrow", "arrows", ["step", "len", "dir", "side", "guide"]);
    delete out.arrow.mode;
    // The stroke switch is gone: a tool saved with it off would draw invisible outlines. The old fill default
    // (20 %) gives way to the new one.
    const mig = !readJSON("sight.annotate.fill50", false);  // once: a 20 % chosen later stays
    for (const t of ["rect", "ellipse"]){ out[t].strokeOn = true; if (mig && out[t].fillOpacity === 0.2) out[t].fillOpacity = 0.5; }
    // The migrated styles are saved with the marker (the other annotators — board, compare — read them back).
    if (mig){ writeJSON("sight.annotate.styles", out); writeJSON("sight.annotate.fill50", true); }
    if (out.rect.shape !== "ellipse") out.rect.shape = "rect";
    sharedStyles = out;
    return out;
  }
  function loadStamp(){
    if (sharedStamp) return sharedStamp;
    const v = readJSON("sight.annotate.stamp", {}) || {}, d = STAMP_DEFAULT, hex = (x, f) => typeof x === "string" && /^#[0-9a-f]{6}$/i.test(x) ? x : f;
    const num = (x, lo, hi, f) => Number.isFinite(Number(x)) && x !== null && x !== "" ? Math.min(hi, Math.max(lo, Number(x))) : f;
    sharedStamp = {
      mode: ["both", "frame", "time"].includes(v.mode) ? v.mode : d.mode, size: num(v.size, 1, 8, d.size),
      color: hex(v.color, d.color), bg: hex(v.bg, d.bg), bgOp: num(v.bgOp, 0, 1, d.bgOp),
      font: ["normal", "bold", "mono"].includes(v.font) ? v.font : d.font, pos: STAMP_POS.includes(v.pos) && v.pos ? v.pos : d.pos,
    };
    return sharedStamp;
  }
  // Reset replaces fields in place: the lightbox, the board and compare hold this one object.
  function fillStamp(src){
    for (const k of Object.keys(S.stamp)) delete S.stamp[k];
    Object.assign(S.stamp, src);
  }
  // On / off belongs to the VIDEO, and it is ON by default: sight.annotate.stamp.videos is { assetId: false } for the
  // videos where it was switched off (the key goes when it is switched on again). On, it shows and is burned on every
  // frame of that video. The look above stays one device preference. (A global `on` saved by 0.60 / 0.61.1 is
  // ignored and dropped at the next save.)
  const stampOn = (aid = S.asset?.id) => !!aid && S.stampVideos[aid] !== false;
  function setStampOn(aid, on){
    if (!aid) return;
    if (on) delete S.stampVideos[aid]; else S.stampVideos[aid] = false;
    writeJSON("sight.annotate.stamp.videos", S.stampVideos);
  }
  let stampTimer = 0;
  function flushStamp(){ clearTimeout(stampTimer); stampTimer = 0; writeJSON("sight.annotate.stamp", S.stamp); }
  function saveStamp(){ clearTimeout(stampTimer); stampTimer = setTimeout(flushStamp, 300); }
  let styleTimer = 0;
  function flushStyles(){ clearTimeout(styleTimer); styleTimer = 0; writeJSON("sight.annotate.styles", S.styles); }
  function saveStyles(){ clearTimeout(styleTimer); styleTimer = setTimeout(flushStyles, 400); }
  function flushPrefs(){ flushStyles(); flushStamp(); }
  // Capture, so this runs before index.html's pagehide pushes settings.json. A colour changed inside
  // the debounce would otherwise stay only in memory: the next start replaces localStorage with the server copy.
  window.addEventListener("pagehide", flushPrefs, true);
  // A reset on one toolbar repaints the others (they share the style and stamp objects).
  styleWatchers.add(() => {
    if (!S.bar) return;
    paintBar(); renderProps();
    try { paintStamp(true); paintStampPop(); } catch {}
  });
  // The author of notes, replies, state events and the review state (Sight: the typed reviewer name).
  // Who writes: on a file linked to a tracker signed in with the user's own account, that user's name there (trkAuthor);
  // else the name typed in (the You panel — local reviews)
  const reviewer = () => trkAuthor() || host.author?.() || "";
  // The export kinds the store offers ("pdf" | "html" | "zip" | "package"): every one when it has exportReview and
  // names no exportKinds (Sight), only the listed ones when it does (Coreline: ["package"]), none without exportReview.
  const exportKind = (k) => !!store.exportReview && (!Array.isArray(store.exportKinds) || store.exportKinds.includes(k));
  const picExports = () => ["pdf", "html", "zip"].some(exportKind);   // (the backdrop is for these: a rendered picture)
  // Permissions (docs/ARCHITECTURE.md "Annotator store" → "Permissions"): host.can(cap) → boolean, asked at call time.
  // "write": draw, notes, replies, edit / delete, reference images, picture texts, import, carry-over, tracker sync;
  // "noteState": a note's state; "reviewState": the file's review state. No hook, or any answer but false = allowed
  // (Sight passes none); a throw = refused. The host calls refreshCaps() when its answers change.
  let canWarned = false;  // (a throwing hook is reported once: can() runs on every repaint)
  function can(cap){
    if (!host.can) return true;
    try { return host.can(cap) !== false; } catch (e){ if (!canWarned){ canWarned = true; console.warn(e); } return false; }
  }
  function allowed(cap){
    if (can(cap)) return true;
    toast(TH("msg.notAllowed"));
    return false;
  }

  // ---- toast ---------------------------------------------------------------------------------
  let toastTimer = 0;
  function toast(text, ms = 1800){
    const el = S.light?.querySelector(".an-toast");
    if (!el){ host.toast?.(text, ms); return; }
    el.innerHTML = text;
    el.classList.add("on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("on"), ms);
  }

  // ---- persistence ---------------------------------------------------------------------------
  function rowBody(it){
    const b = boundsOf(it);
    const where = isBoard() ? { scope: "board", board_id: S.asset.id } : { scope: "asset", target_asset_id: S.asset.id };
    // created_at: the row's (as loaded), or the time this client first wrote it. updated_at is set by obPut.
    if (!S.createdAt.has(it.id)) S.createdAt.set(it.id, Date.now());
    return {
      id: it.id, ...where, kind: it.kind, shape_kind: it.sub || null, created_at: S.createdAt.get(it.id),
      z_index: it.z | 0, data: it.data, color: it.data.color || null,
      x: isDrawing(it) ? r2(b[0]) : null, y: isDrawing(it) ? r2(b[1]) : null,
      w: isDrawing(it) ? r2(b[2] - b[0]) : null, h: isDrawing(it) ? r2(b[3] - b[1]) : null,
    };
  }
  // Writes go into the shared queue (OB above) as full rows built NOW, from the asset they belong to, so
  // nothing that happens afterwards (another clip opened, the items cleared) can change or drop them.
  function serverCreate(it){
    S.dirty.delete(it.id);
    S.saved.add(it.id);
    obPut(rowBody(it), true);
  }
  function serverUpdate(id){ S.dirty.add(id); clearTimeout(S.saveTimer); S.saveTimer = setTimeout(flush, 300); }
  // Synchronous: the debounced updates go into the queue with this asset's rows.
  function stage(){
    clearTimeout(S.saveTimer);
    if (S.asset) for (const id of S.dirty){
      const it = S.items.get(id);
      if (!it) continue;
      obPut(rowBody(it), !S.saved.has(id));
      S.saved.add(id);
    }
    S.dirty.clear();
  }
  // Resolves once the queue has reached the server (or the attempt failed; the queue keeps retrying).
  function flush(){ stage(); return obFlush(); }
  function serverDelete(id){
    S.dirty.delete(id);
    if (!S.saved.has(id)) return;
    S.saved.delete(id);
    obDel(id, S.asset?.id);
  }
  // Before the annotator leaves this asset: an editor still open (a note / reply / caption field in the panel,
  // text on the picture, a pin number) commits into THIS asset's rows, then they go into the queue.
  function settle(){
    const ae = document.activeElement;
    if (ae && S.ui?.contains(ae) && ae.matches?.("textarea, input")) ae.blur();
    finishEdit();
    stage();
  }
  OB.settlers.add({ settle, stage });

  // The tracker link popover's state (see "Trackers" below) — kind: the tracker it is open for; per file: msg / picking
  // belong to the file they were made for; projects to the site they were read from; busy: the kind syncing ("" none)
  const trkState = { key: "", busy: "", busyAid: "", msg: "", picking: false, projects: null, projSite: "", aid: "" };   // key: the tracker key whose popover is open
  const TRKCHK = { aid: "", gen: 0, remote: new Map(), linked: new Set() };   // the tracker's notes on the open file (trkCheck); linked: its tracker keys
  async function load(a){
    const token = {};
    S.loading = token;
    // the tracker link popover belongs to the file it was opened on; a sync of this file repaints it itself
    if (trkState.aid && trkState.aid !== a.id){ const pop = S.ui?.querySelector(".an-trk"); if (pop) pop.hidden = true; }
    let rows = [], failed = false;
    try { rows = await store.loadRows(isBoard() ? "board" : "asset", a.id); }
    catch (e){ console.warn(e); failed = true; if (S.asset?.id === a.id) toast(TH("msg.loadFailed")); }
    if (S.loading !== token || S.asset?.id !== a.id) return;
    S.loading = null;
    S.loadFailed = failed;   // (no notes read is not "no notes": trkCheck does not sync on opening then)
    rows = obOverlay(rows, a.id);  // writes still queued for this file count (re-opened before they landed)
    S.items.clear(); S.saved.clear(); S.createdAt.clear(); S.seenAt.clear();
    // The review state is a row of its own (kind 'status', newest wins) — not an editable item.
    const st = rows.filter((r) => r.kind === "status").sort((x, y) => (y.updated_at || 0) - (x.updated_at || 0))[0];
    S.status = st?.data?.state || "";
    S.statusAt = Number(st?.updated_at) || 0;
    // Rows from 0.17.0 have no history: their current state is the one entry.
    S.statusHist = Array.isArray(st?.data?.history) ? st.data.history
      : st?.data?.state ? [{ state: st.data.state, author: st.data.author || "", at: st.data.at || st.updated_at }] : [];
    for (const r of rows){
      if (r.kind === "status") continue;
      const it = { id: r.id, kind: r.kind, sub: r.shape_kind || null, z: r.z_index || 0, data: r.data || {} };
      if (!validItem(it)) continue;
      S.items.set(it.id, it);
      S.saved.add(it.id);
      if (Number.isFinite(Number(r.created_at)) && r.created_at != null) S.createdAt.set(it.id, Number(r.created_at));
      if (Number(r.updated_at)) S.seenAt.set(it.id, Number(r.updated_at));
    }
    notesSig = noteSig();  // the baseline: deleting the last note must differ from it and refresh the card's chip
    looseSig = isBoard() ? null : pendingDrawings().length;  // same for the red dot: a drawing added or cleared after this
    rebuildViews();
    renderAll();
    renderPanel();
    renderMarks();
    paintBadge();
    loadVersions(a);
    focusPending();
    trkCheck();   // (the tracker's notes on its media entity: sync at once or mark the link button)
  }
  // Rows that changed elsewhere (a live update: Coreline's journal deltas), applied by id to the open file without a
  // reload, so undo / redo survive. `rows`: whole rows as loadRows gives them (ms stamps); one with deleted_at set
  // removes it; a `status` row sets the review state. Returns the ids changed now. Rows that cannot be applied safely
  // now wait and are applied as soon as they can (S.applyQ): while the file loads, during a gesture (a stroke, a drag,
  // the eraser), while an editor is open (text / pin on the picture, a note / reply / caption field), or while this
  // window's review-state write is on the way. Left alone: rows of another asset / board; a row older than the copy
  // held here (updated_at below the newest seen, or below a write of this window that landed since); a row with a
  // write of this window queued or being typed (the store merges that write; a tombstone still removes the row and
  // drops a queued patch). An undo / redo step that touches a changed row is dropped: replaying it would write the
  // old copy back over the new one. Unused by Sight (no live updates; reload() re-reads instead).
  function applyBusy(){
    if (S.loading || S.drag || S.edit || S.pinEdit || S.statusBusy) return true;
    // (a note card in edit mode only while its text field has the focus: left, the field has saved, and edit mode may
    // last a long while — editNote)
    const ned = S.ui?.querySelector(".an-list textarea[data-ned]");
    if (ned && document.activeElement === ned) return true;
    return !!(S.ui?.querySelector(".an-list textarea:not([data-ned]), .an-list input") || S.light?.querySelector(".scp.editing"));
  }
  function applyRows(rows){
    const a = S.asset;
    if (!a || !supported() || !Array.isArray(rows)) return [];
    const field = isBoard() ? "board_id" : "target_asset_id";
    const mine = rows.filter((r) => r && typeof r.id === "string" && r[field] === a.id);
    if (!mine.length) return [];
    if (applyBusy()){
      const q = S.applyQ || (S.applyQ = { aid: a.id, rows: [], timer: 0 });
      if (q.aid !== a.id){ q.aid = a.id; q.rows = []; }
      q.rows.push(...mine);
      clearTimeout(q.timer);
      q.timer = setTimeout(applyLater, 250);
      return [];
    }
    return applyNow(mine);
  }
  function applyLater(){
    const q = S.applyQ;
    if (!q) return;
    if (S.asset?.id !== q.aid){ S.applyQ = null; return; }
    if (applyBusy()){ q.timer = setTimeout(applyLater, 250); return; }
    S.applyQ = null;
    applyNow(q.rows);
  }
  // Newest updated_at of each row as this window last saw it (loaded / applied): an older copy is not applied.
  const seenAt = (id) => Math.max(S.seenAt.get(id) || 0, (() => { const r = OB.recent.get(id); return r ? r.sentAt || 0 : 0; })());
  function applyNow(rows){
    const changed = new Set();
    let status = null;
    for (const r of rows){
      const upd = Number(r.updated_at) || 0;
      if (r.kind === "status"){ if (!status || upd >= (Number(status.updated_at) || 0)) status = r; continue; }
      if (upd && upd < seenAt(r.id)) continue;
      const queued = OB.map.get(r.id);
      if (r.deleted_at){
        if (queued && (queued.op === "del" || queued.create)) continue;  // our own delete, or our create / revive on the way
        if (queued){ OB.map.delete(r.id); obSave(); }  // a patch of a gone row: the server would skip it anyway
        S.dirty.delete(r.id);
        if (S.items.has(r.id)){ S.items.delete(r.id); S.sel.delete(r.id); changed.add(r.id); }
        S.saved.delete(r.id);
        if (upd) S.seenAt.set(r.id, upd);
        continue;
      }
      if (queued || S.dirty.has(r.id)) continue;
      if (upd) S.seenAt.set(r.id, upd);
      if (Number.isFinite(Number(r.created_at)) && r.created_at != null) S.createdAt.set(r.id, Number(r.created_at));
      const it = { id: r.id, kind: r.kind, sub: r.shape_kind || null, z: r.z_index || 0, data: r.data || {} };
      const prev = S.items.get(r.id);
      if (!validItem(it)){  // a version this client cannot show: not the stale copy either
        if (prev){ S.items.delete(r.id); S.sel.delete(r.id); changed.add(r.id); }
        continue;
      }
      S.saved.add(r.id);
      if (prev && prev.kind === it.kind && prev.sub === it.sub && prev.z === it.z && RC.same(prev.data, it.data)) continue;
      S.items.set(r.id, it);
      changed.add(r.id);
    }
    // (the review state: not older than the one held — loaded, applied, or written by this window)
    if (status && (Number(status.updated_at) || 0) < (S.statusAt || 0)) status = null;
    if (status){
      S.statusAt = Number(status.updated_at) || S.statusAt;
      const d = status.deleted_at ? {} : status.data || {};
      S.status = d.state || "";
      S.statusHist = Array.isArray(d.history) ? d.history : d.state ? [{ state: d.state, author: d.author || "", at: d.at || status.updated_at }] : [];
      paintStatus();
    }
    if (!changed.size) return [];
    const touches = (e) => [...e.before.keys(), ...e.after.keys()].some((id) => changed.has(id));
    S.undo = S.undo.filter((e) => !touches(e));
    S.redo = S.redo.filter((e) => !touches(e));
    for (const id of changed) if (!S.items.has(id)) S.adopt.delete(id);
    afterChange();
    paintBar();
    return [...changed];
  }
  // ---- versions / review state ------------------------------------------------------------------
  async function loadVersions(a){
    S.versions = []; S.prevOpen = null;
    if (S.kind === "model3d" || S.kind === "audio" || isBoard()){ renderVersions(); return; }
    let list = [];
    try { list = (store.versions ? await store.versions(a.id) : null) || []; } catch {}
    if (S.asset?.id !== a.id) return;
    S.versions = list;
    host.onVersions?.(a.id, list); // (the lightbox's compare button: enabled with 2+ versions)
    const i = list.findIndex((x) => x.id === a.id);
    const prev = i > 0 ? list[i - 1] : null;
    if (prev){
      try {
        const rows = await store.loadRows("asset", prev.id);
        if (S.asset?.id !== a.id) return;
        S.prevOpen = { asset: prev, rows };
      } catch {}
    }
    renderVersions();
  }
  // Open notes of the previous version that have not been brought over yet.
  function carryCandidates(){
    const p = S.prevOpen;
    if (!p) return [];
    const have = new Set([...S.items.values()].map((it) => it.data.from?.id).filter(Boolean));
    return p.rows.filter((r) => r.kind === "note" && r.data?.status !== "done" && !have.has(r.id));
  }
  function renderVersions(){
    const el = S.ui?.querySelector(".an-vers");
    if (!el) return;
    const list = S.versions, i = list.findIndex((x) => x.id === S.asset?.id);
    if (list.length < 2 || i < 0){ el.hidden = true; el.innerHTML = ""; return; }
    const cand = can("write") ? carryCandidates() : [];
    el.hidden = false;
    el.innerHTML = `<div class="an-vrow"><span>${TH("ver.of", { n: `<b>${i + 1}</b>`, total: list.length })}</span>
        <button type="button" class="an-ib sm" data-ver="-1" title="${TH("ver.prev")}"${i ? "" : " disabled"}>‹</button>
        <button type="button" class="an-ib sm" data-ver="1" title="${TH("ver.next")}"${i < list.length - 1 ? "" : " disabled"}>›</button></div>
      ${cand.length ? `<div class="an-vrow carry"><span>${TH("ver.carryHas", { name: `<b>${esc(S.prevOpen.asset.name)}</b>`, count: cand.length })}</span><button type="button" class="an-ib" data-act="carry" title="${TH("ver.carry.title")}">${TH("ver.carry")}</button></div>` : ""}`;
    el.querySelectorAll("[data-ver]").forEach((b) => { b.onclick = () => { const t = list[i + Number(b.dataset.ver)]; if (t) host.openAsset?.(t.id); }; });
    const cb = el.querySelector("[data-act=carry]");
    if (cb) cb.onclick = () => carryOver();
  }
  // Copies the previous version's open notes and their drawings here (new ids, data.from points
  // at the original), scaled when the two versions differ in size. Video times and 3D views are
  // kept as they are.
  function carryOver(){
    if (!allowed("write")) return;
    const p = S.prevOpen, notes = carryCandidates();
    if (!p || !notes.length) return;
    const g = geom();
    const fx = g?.nw && p.asset.width ? g.nw / p.asset.width : 1;
    const fy = g?.nh && p.asset.height ? g.nh / p.asset.height : 1;
    const noteIds = new Set(notes.map((n) => n.id)), map = new Map();
    const src = p.rows.filter((r) => noteIds.has(r.id) || (r.kind !== "note" && r.kind !== "status" && noteIds.has(r.data?.note)));
    for (const r of src) map.set(r.id, uid());
    const made = [];
    for (const r of src){
      const it = { id: map.get(r.id), kind: r.kind, sub: r.shape_kind || null, z: r.z_index || 0, data: structuredClone(r.data || {}) };
      if (it.kind === "note"){
        it.data.from = { id: r.id, asset: p.asset.id, name: p.asset.name };
        it.data.shots = it.data.shots || [];
        // a copy is a new note: not the ShotGrid note of the old version (docs/SHOTGRID.md)
        delete it.data.sg;
        if (Array.isArray(it.data.replies)) it.data.replies = it.data.replies.map((x) => { if (x && x.sg){ const y = { ...x }; delete y.sg; return y; } return x; });
      } else {
        it.data.note = map.get(r.data.note);
        if (!validItem(it)) continue;
        if (Math.abs(fx - 1) > 1e-3 || Math.abs(fy - 1) > 1e-3){
          const snapIt = structuredClone(it);
          transformItem(it, snapIt, (x, y) => [x * fx, y * fy], { k: Math.sqrt(fx * fy), sx: fx, sy: fy });
        }
      }
      made.push(it);
    }
    commit(made.map((it) => it.id), () => { for (const it of made) S.items.set(it.id, it); });
    toast(TH("ver.carried", { count: notes.length, name: `<b>${esc(p.asset.name)}</b>` }), 3000);
    renderVersions();
  }
  async function setStatus(state){
    if (!S.asset || !allowed("reviewState")) return;
    const a = S.asset, was = S.status, wasAt = S.statusAt;
    S.status = state;
    paintStatus();
    S.statusBusy++;  // (applyRows waits meanwhile, and takes no state row older than this write)
    S.statusAt = Math.max(S.statusAt || 0, Date.now());
    try {
      const res = await store.setReviewState(a.id, state, reviewer());
      if (S.asset?.id === a.id && Array.isArray(res?.history)){ S.statusHist = res.history; paintStatus(); }
      host.onReviewChanged?.(a.id);
    } catch (e){
      console.warn(e);
      if (S.asset?.id === a.id){ S.status = was; S.statusAt = wasAt; paintStatus(); }
      toast(TH("msg.stateFailed"));
    } finally { S.statusBusy--; }
  }
  const STATE_LABEL = { review: "state.review", changes: "state.changes", approved: "state.approved" };
  const stateName = (s) => (STATE_LABEL[s] ? T(STATE_LABEL[s]) : "");
  const histLine = (h) => T(h.author ? "state.histBy" : "state.hist", { state: stateName(h.state) || T("state.cleared"), author: h.author || "", date: fmtDate(h.at) });
  // The review state's history ({state, author, at} per change, see Library.set_review_status):
  // the latest change under the switch, the whole list on click.
  function paintStatus(){
    const rs = can("reviewState");
    S.ui?.querySelectorAll("[data-rs]").forEach((b) => { b.classList.toggle("on", b.dataset.rs === S.status); b.disabled = !rs; });
    const el = S.ui?.querySelector(".an-rsh");
    if (!el) return;
    const h = S.statusHist || [];
    el.hidden = !h.length;
    if (!h.length) return;
    const list = S.histOpen ? [...h].reverse() : [h[h.length - 1]];
    el.innerHTML = list.map((x) => `<div>${esc(histLine(x))}</div>`).join("")
      + (h.length > 1 ? `<button type="button" class="an-rsh-more">${S.histOpen ? TH("state.less") : TH("state.history", { count: h.length })}</button>` : "");
    el.querySelector(".an-rsh-more")?.addEventListener("click", () => { S.histOpen = !S.histOpen; paintStatus(); });
  }
  // ---- undo ----------------------------------------------------------------------------------
  const snap = (it) => (it ? structuredClone(it) : null);
  // Runs `mutate` and records one undo step for the objects in `ids` (new objects created inside
  // mutate must be listed too). `merge`: a key — consecutive commits with the same key within
  // 700 ms fold into one step (slider drags, nudges).
  function commit(ids, mutate, merge, cap = "write"){
    // Refused: nothing changes (the callers restore a live preview before they commit), the screen is repainted.
    if (!allowed(cap)){ afterChange(); return false; }
    const before = new Map(ids.map((id) => [id, snap(S.items.get(id))]));
    mutate();
    const after = new Map(ids.map((id) => [id, snap(S.items.get(id))]));
    const last = S.undo[S.undo.length - 1];
    const now = performance.now();
    if (merge && last && last.merge === merge && last.cap === cap && now - last.at < 700 && ids.every((id) => last.after.has(id))){
      for (const [id, v] of after) last.after.set(id, v);
      last.at = now;
    } else {
      S.undo.push({ before, after, merge, at: now, cap });
      if (S.undo.length > 200) S.undo.shift();
    }
    S.redo.length = 0;
    for (const id of ids) persist(id, before.get(id), after.get(id));
    afterChange();
    return true;
  }
  function persist(id, before, after){
    if (!after){ S.items.delete(id); S.sel.delete(id); serverDelete(id); return; }
    if (!before || !S.saved.has(id)) serverCreate(S.items.get(id));
    else serverUpdate(id);
  }
  // A drawing that an undo / redo takes off its note (its note: null again) goes into S.adopt: it counts as part of
  // the note being made (the compose mode, viewMode), as when it was drawn. (The next note takes it anyway: every
  // loose drawing goes in, pendingDrawings.)
  function applyStates(states){
    for (const [id, v] of states){
      const had = S.items.has(id);
      if (v && v.kind !== "note" && !v.data?.note && S.items.get(id)?.data?.note) S.adopt.add(id);
      if (!v){ if (had){ S.items.delete(id); S.sel.delete(id); serverDelete(id); } continue; }
      const copy = structuredClone(v);
      // Sight's store restores the old stamps, so an undone copy never wins a later .srev merge against someone's
      // newer edit. A store that merges on the server gets the restored note stamped now, field by field as the
      // merge judges it (undoStamp); other rows: updated_at = the write's time (obPut). docs/PLAN-coreline.md R0a.
      if (store.mergesOnServer && copy.kind === "note") undoStamp(copy.data, S.items.get(id)?.data || null, Date.now());
      S.items.set(id, copy);
      if (!S.saved.has(id)) serverCreate(S.items.get(id));
      else serverUpdate(id);
    }
  }
  // An undo / redo of a note for a merging store (review-core mergeRows): what the restored copy `d` changes against
  // the note now (`cur`, null = it comes back from a delete) gets the stamp `now`, each part by its own rule —
  // the content (text, captions, pictures…) by edited_at, the state by status_at, a reply by its `edited` (a reply
  // the copy drops becomes a tombstone, `deleted`, since replies merge as a union). State entries in the thread are
  // never deleted (statusEvent): one the copy drops is kept.
  function undoStamp(d, cur, now){
    // (RC.same: deep equality, key order does not count)
    const rest = (x) => { const o = { ...x }; for (const k of ["status", "status_at", "replies", "edited_at"]) delete o[k]; return o; };
    if (!cur || !RC.same(rest(d), rest(cur))) d.edited_at = now;
    if (!cur || (d.status || "") !== (cur.status || "")) d.status_at = now;
    if (!cur) return;
    const mine = new Map((d.replies || []).map((r) => [r.id, r]));
    const body = (r) => { const o = { ...r }; delete o.edited; return o; };
    const out = (d.replies || []).map((r) => {
      const c = (cur.replies || []).find((x) => x.id === r.id);
      return c && !RC.same(body(c), body(r)) ? { ...r, edited: now } : r;
    });
    for (const c of cur.replies || []){
      if (mine.has(c.id)) continue;
      out.push(c.event || c.deleted ? c : { id: c.id, created: c.created, deleted: now });
    }
    if (out.length || d.replies) d.replies = out.sort((a, b) => (Number(a.created) || 0) - (Number(b.created) || 0));
  }
  function undo(){
    const e = S.undo[S.undo.length - 1];
    if (!e){ toast(TH("msg.noUndo")); return; }
    if (!allowed(e.cap || "write")) return;  // (an undo writes the rows back)
    S.undo.pop();
    applyStates(e.before);
    // Undoing "add note": its screenshots and words go back to the composer, its drawings wait for the next note.
    if (e.added) composerBack(e.added, true);
    S.redo.push(e);
    afterChange();
  }
  function redo(){
    const e = S.redo[S.redo.length - 1];
    if (!e){ toast(TH("msg.noRedo")); return; }
    if (!allowed(e.cap || "write")) return;
    S.redo.pop();
    applyStates(e.after);
    if (e.added){
      composerBack(e.added, false);
      for (const id of e.after.keys()) S.adopt.delete(id);
      S.cleanPic = true;  // as when the note was added: its drawings are on its card
    }
    S.undo.push(e);
    afterChange();
  }
  // a: {text, caps, shots} of a note made by addNote (caps: the picture texts' drafts, [key, {pic, text, at}]).
  // back = true: into the composer (a field / picture already typed in gets it on a new line, so nothing is lost);
  // false (redo): out of it again when the field / picture still holds it.
  function composerBack(a, back){
    const f = S.ui?.querySelector(".an-compose .an-input"), v = a.text || "";
    if (back){
      for (const sid of a.shots) if (!S.pending.some((p) => p.id === sid)) S.pending.push({ id: sid, url: store.shotUrl(sid) });
      if (f && v){ f.value = f.value.trim() ? f.value.trimEnd() + "\n" + v : v; f.style.height = "auto"; f.style.height = Math.min(160, f.scrollHeight + 2) + "px"; }
      for (const [k, d] of a.caps || []){
        const was = S.capDrafts.get(k)?.text || "";
        S.capDrafts.set(k, { ...d, text: was.trim() ? was.trimEnd() + "\n" + d.text : d.text });
      }
    } else {
      S.pending = S.pending.filter((p) => !a.shots.includes(p.id));
      if (f && v && f.value.trim() === v){ f.value = ""; f.style.height = ""; }
      for (const [k, d] of a.caps || []) if (S.capDrafts.get(k)?.text.trim() === d.text.trim()) S.capDrafts.delete(k);
    }
    S.capKey = null;  // the field shows the draft of the picture on screen again (syncDraft, from renderPending)
    renderPending();
  }
  let notesSig = "", notesTimer = 0, looseSig = null;
  const noteSig = () => [...S.items.values()].filter((it) => it.kind === "note").map((n) => n.id + (n.data.status || "")).join();
  function afterChange(){
    modeCache = null;
    const sig = noteSig();
    const notesChanged = sig !== notesSig;
    if (notesChanged) notesSig = sig;
    // A loose drawing is not a note, so the card's red dot (and the Reviews "Has drawings" row) used to
    // wait for a full reload. Tell the library as soon as the count changes; the save follows.
    let looseChanged = false;
    if (!S.loading && !isBoard() && S.asset && looseSig !== null){
      const n = pendingDrawings().length;
      if (n !== looseSig){ looseSig = n; looseChanged = true; host.onLooseDrawings?.(S.asset.id, n); }
    }
    if (notesChanged || looseChanged){
      const id = S.asset?.id;
      clearTimeout(notesTimer);
      notesTimer = setTimeout(() => { flush().then(() => host.onReviewChanged?.(id)); }, notesChanged ? 600 : 80);
    }
    rebuildViews();
    renderAll();
    renderSel();
    renderPanel();
    renderMarks();
    renderProps();
    paintBadge();
  }

  // ---- context (video time / 3D view / audio time) ---------------------------------------------
  const video = () => S.b2?.isVid ? S.b2.media : null;
  // An audio file (notes only, no drawings): the host's player (bindAudio), its time is the note's place.
  const audioEl = () => (S.kind === "audio" && S.au?.el?.isConnected ? S.au.el : null);
  // A host with its own clock (the version compare: every clip follows a shared playhead) moves and stops the
  // video itself; the lightbox lets the annotator drive the element directly.
  const vidPause = (v) => { if (host.pauseVideo) host.pauseVideo(); else if (!v.paused) v.pause(); };
  const vidSeek = (v, t) => { if (host.seekVideo) host.seekVideo(t); else v.currentTime = t; };
  // The frame the drawings follow: the host's playhead while a scrub / shared clock is ahead of the
  // element's currentTime (compare's C.T, the lightbox's scrubT while the copy is the picture).
  function vidNow(){
    const hinted = host.videoTime?.();
    if (hinted != null && Number.isFinite(Number(hinted))) return Number(hinted);
    return video()?.currentTime || 0;
  }
  const frameDur = () => 1 / (S.fps || 25);
  // The frame on screen at time t is the one that started at or before it. A note / drawing made
  // there is stored at that frame's start + a hair (where stepping lands), so ctxVisible shows it on
  // exactly that frame and every client numbers it the same (same rule in mobile/js/app.js). With
  // the frame rate not known yet, the raw time is kept rather than snapped to a guessed rate.
  const frameStart = (t) => {
    if (!S.fpsKnown) return Math.round(t * 1000) / 1000;
    return Math.round((frameIndex(t) + 0.01) * frameDur() * 1000) / 1000;
  };
  // The frame t falls in. A stored time ((n + 0.01)·fd to 3 dp) can round a hair below n·fd at
  // 23.976 / 29.97 / 60 fps, so one is recognised and kept on its frame; others are floored (same
  // rule as mobile/js/model.js frameIndex). A frame's bare start n·fd rounded to 3 dp (a caption key
  // "t:1.783" of a note pulled from ShotGrid before 0.149.1 at 107/60 = 1.78333) also counts as frame n.
  function frameIndex(t){
    const fd = frameDur(), k = Math.round(t / fd - 0.01);
    // Only a time with exactly 3 decimals can be a stored one (a player's own time never is).
    if (Math.abs(t * 1000 - Math.round(t * 1000)) < 1e-6){
      if (Math.abs(t - Math.round((k + 0.01) * fd * 1000) / 1000) < 6e-4) return Math.max(0, k);
      const b = Math.round(t / fd);
      if (t < b * fd && b * fd - t < 5e-4 + 1e-9) return Math.max(0, b);   // (3-dp rounding moves at most 0.5 ms)
    }
    return Math.floor(t / fd + 1e-6);
  }
  // Two stored times on the same frame (one may predate the known frame rate).
  const sameFrame = (a, b) => S.fpsKnown ? frameIndex(a) === frameIndex(b) : Math.abs(a - b) < 5e-4;
  // Where the player goes to show the frame of a stored time: a quarter into that frame (a stored
  // 0.100 at 29.97 fps is just before frame 3's start and would show frame 2).
  const landAt = (t) => S.fpsKnown ? (frameIndex(t) + 0.25) * frameDur() : t;
  const camMatch = RC.camMatch;  // shared with the phone app (review-core.js)
  // A view is a camera plus the meshes shown or hidden there: {vk, cam, hidden, v3d, explode, anim, created}.
  // anim is the animation pose ({clip, t}) of an animated model the view was made at (null: a static model or
  // an older file — any pose matches); like hidden it is fixed when the view is made.
  // hidden is the mesh indices hidden (null when the file predates it: any mesh state matches). The views
  // are kept in the order they were first made, so the number a view shows (viewNumber, the chips, the
  // pictures of a note, the report) does not depend on the order the items load in.
  // explode is the explode amount the view was last at: set by the slider (explodeChanged, kept in EXPL
  // for this session) or read from the newest new row made there (a row's ctx.explode). Older rows have
  // none. The newer of the two wins.
  const EXPL = new Map();      // vk -> {v, at}: the slider's last value at that view
  const EXP_TOL = 0.001;       // two explode amounts count as the same below this
  function rebuildViews(){
    const made = new Map(), prev = new Map(S.views), added = new Set();
    for (const it of S.items.values()){
      if (it.data?.ctx?.vk && (it.kind === "note" || it.data.note)) added.add(it.data.ctx.vk);
      const c = it.data.ctx;
      if (!c || !c.vk || !c.cam) continue;
      const at = it.data.created || 0;
      let v = made.get(c.vk);
      if (!v){ v = { vk: c.vk, cam: c.cam, hidden: null, v3d: null, explode: null, explodeAt: 0, anim: null, created: at }; made.set(c.vk, v); }
      if (!v.anim && c.anim && typeof c.anim === "object") v.anim = { clip: c.anim.clip | 0, t: Number(c.anim.t) || 0 };
      v.created = Math.min(v.created, at);
      if (Array.isArray(c.hidden) && (v.hidden == null || it.kind === "note")) v.hidden = c.hidden;
      // A note's display settings win over a drawing's bare camera (the last note's, as before).
      if (it.kind === "note" && c.v3d) v.v3d = c.v3d;
      // A note from before 0.42 has no row explode, but the viewer settings it was written with carry its amount.
      const e = typeof c.explode === "number" ? c.explode : (it.kind === "note" && typeof c.v3d?.explode === "number" ? c.v3d.explode : undefined);
      if (e !== undefined && at >= v.explodeAt){ v.explode = e; v.explodeAt = at; }
    }
    for (const v of made.values()){
      const r = EXPL.get(v.vk);
      if (r && r.at >= v.explodeAt){ v.explode = r.v; v.explodeAt = r.at; }
      // A view that holds added work keeps the amount it had (explodeChanged refuses to move it): a newer
      // row, e.g. a note just added, must not move the older notes on it (legacy ones have no explode of their own).
      const old = prev.get(v.vk);
      if (old && old.explode != null && added.has(v.vk)){ v.explode = old.explode; v.explodeAt = old.explodeAt; }
    }
    // A view a picture text was typed at (saveDraft made it) has no row yet: it stays while the text waits.
    for (const d of S.capDrafts.values()) if (d.view && !made.has(d.view.vk)) made.set(d.view.vk, d.view);
    S.views.clear();
    for (const v of [...made.values()].sort((a, b) => a.created - b.created)) S.views.set(v.vk, v);
  }
  // The slider (or Ctrl+right-drag) moved at the view the camera is on: that view takes the amount, unless
  // it holds added work (a note, or a drawing attached to one) — those keep the amount they were made at.
  // A drawing not yet added takes the amount when its note is added (addNote). Only a user change lands
  // here; restoring a view or a note sets the amount without calling this.
  function explodeChanged(val){
    if (!S.b3 || typeof val !== "number") return;
    // The current view when it is the camera's (two views may share a camera, one per amount), else the camera's.
    const cam = curCam(), hid = curHidden();
    // No current view (the slider is on no view's amount): nothing to move, and a view is not picked by camera
    // alone, which would give it the new amount.
    const vk = viewMatches(S.views.get(S.curVk), cam, hid) ? S.curVk : null;
    if (!vk || viewCommitted(vk)) return;
    // The amount is another view's already (same camera): the slider moves onto that view, this one keeps its own.
    const other = findVk(cam, hid, val);
    if (other && other !== vk) return;
    const at = Date.now();
    EXPL.set(vk, { v: val, at });
    const v = S.views.get(vk);
    if (v){ v.explode = val; v.explodeAt = at; }
  }
  // Added work on a view: a note, or a drawing attached to one.
  function viewCommitted(vk){
    for (const it of S.items.values()) if (it.data?.ctx?.vk === vk && (it.kind === "note" || it.data.note)) return true;
    return false;
  }
  // Going to a view puts its explode back, replacing the current one. Exception: when a row on that view
  // was made at the current amount (not yet attached, or a note), the current amount stays.
  function viewExplode(vk){
    const v = S.views.get(vk);
    if (!v || v.explode == null) return;
    const cur = host.getV3D?.()?.explode ?? 0;
    if (Math.abs(cur - v.explode) < EXP_TOL) return;
    for (const it of S.items.values()){
      const c = it.data?.ctx;
      if (c && c.vk === vk && typeof c.explode === "number" && Math.abs(c.explode - cur) < EXP_TOL) return;
    }
    host.setV3D?.({ explode: v.explode });
  }
  // The settings a picture or export is shown with: the given shading / lights (a note's), and the explode
  // `ex` it is taken at (the note's or its drawing's own, see explodeOf; the look's own when none is given).
  function viewLook(look, ex){
    const { explode, ...rest } = look || {};
    const e = ex ?? explode;
    return e != null ? { ...rest, explode: e } : rest;
  }
  // The explode a note's picture of a view is taken at: the one its own rows on that view were made at, so
  // an added note keeps its look whatever the slider says now. A note from before 0.42 has no row explode,
  // but its viewer settings (v3d) were saved with the explode it was made at. undefined when neither is
  // there (the view's amount is used then).
  function explodeOf(vk, rows){
    for (const it of rows){
      const c = it.data?.ctx;
      if (!c || c.vk !== vk) continue;
      if (typeof c.explode === "number") return c.explode;
      if (it.kind === "note" && typeof c.v3d?.explode === "number") return c.v3d.explode;
    }
    return undefined;
  }
  function curCam(){ return S.b3?.getCam?.() || null; }
  // The meshes hidden right now (sorted indices), null with no 3D host or no inspector.
  function curHidden(){ return S.b3?.getHidden?.() ?? null; }
  // The animation pose now ({clip, t}), null for a model without animation.
  function curAnim(){ return S.b3?.getAnim?.() ?? null; }
  // Two mesh states match; an unknown one (null) matches any.
  const sameHidden = (a, b) => a == null || b == null || (a.length === b.length && a.every((x, i) => x === b[i]));
  const viewMatches = (v, cam, hid, an = curAnim()) => !!v && camMatch(cam, v.cam) && sameHidden(v.hidden, hid) && RC.animMatch(v.anim, an);
  // Another explode amount is another view: a view with no amount (or a call with none) matches any.
  const explodeSame = (v, ex) => v.explode == null || typeof ex !== "number" || Math.abs(v.explode - ex) < EXP_TOL;
  // `ex` is the explode amount to match; undefined matches the camera and meshes only.
  // An exact amount wins over a view with no amount (a legacy one), whatever the order they were made in.
  function findVk(cam, hid = curHidden(), ex){
    if (!cam) return null;
    let loose = null;
    for (const v of S.views.values()){
      if (!viewMatches(v, cam, hid) || (ex !== undefined && !explodeSame(v, ex))) continue;
      if (ex === undefined || v.explode != null) return v.vk;
      if (loose == null) loose = v.vk;
    }
    return loose;
  }
  // The context a new object gets right now. `make` is set only where an object is really created:
  // showing the context (the panel's pending line, which runs on every camera move) must not register
  // a view, or each camera position would become a "View N" with no drawing in it.
  function ctxNow(forNote, make = false){
    // A board note keeps where the camera was (bv: the board rectangle on screen, world units — the 3D view's
    // counterpart): its picture shows that rectangle, a click on it flies the camera back. Drawings need none.
    if (isBoard()){
      const r = forNote ? host.boardView?.() : null;
      return r ? { bv: r } : null;
    }
    if (S.kind === "video"){
      const v = video();
      if (!v) return null;
      return { t: frameStart(v.currentTime), hold: S.hold };
    }
    if (S.kind === "audio"){
      const a = audioEl();
      return a ? { t: Math.round((a.currentTime || 0) * 1000) / 1000 } : null;
    }
    if (S.kind === "model3d"){
      const cam = curCam();
      if (!cam) return null;
      const hid = curHidden();
      // A view is a camera, its hidden meshes and an explode amount: a new row at another amount is another view.
      const live = host.getV3D?.() || null;
      const ex = typeof live?.explode === "number" ? live.explode : undefined;
      const cur = S.views.get(S.curVk);
      let vk = viewMatches(cur, cam, hid) && explodeSame(cur, ex) ? S.curVk : findVk(cam, hid, ex);
      if (!vk){
        if (!make) return { vk: null, cam };
        vk = uid(); S.views.set(vk, { vk, cam, hidden: hid, v3d: null, explode: ex ?? null, explodeAt: 0, anim: curAnim(), created: Date.now() }); S.curVk = vk;
      }
      const view = S.views.get(vk);
      const c = { vk, cam: view.cam };
      if (view.hidden) c.hidden = view.hidden;
      if (view.anim) c.anim = { clip: view.anim.clip, t: view.anim.t };
      // A new row records the explode it was made at (old rows have none, and keep none).
      if (ex !== undefined) c.explode = ex;
      if (forNote) c.v3d = live;
      return c;
    }
    // A picture: a drawing on another sheet than the main one carries it (a note keeps none: its sheets are its drawings').
    // (Only in edit mode: outside it a new drawing is for a new note, on the main sheet — leaveSheet.)
    const pg = forNote || !(S.editId && S.pinFocus === S.editId) ? null : curSheet();
    return pg ? { pg } : null;
  }
  // A drawing made on a reply (data.reply, FORMAT.md) goes with that reply: it disappears when the
  // reply is deleted (here or in a merged review file) and while its eye toggle is off.
  function replyGone(it){
    const rid = it.data.reply;
    if (!rid) return false;
    const r = (S.items.get(it.data.note)?.data.replies || []).find((x) => x.id === rid);
    return !!r?.deleted;
  }
  // The base rule: the drawing's frame / view is on screen, its reply is neither hidden nor
  // deleted, and its note (if it has one) still exists — a drawing of a deleted note never shows.
  function ctxShown(it){
    if (it.data.reply && (S.hiddenReplies.has(it.data.reply) || replyGone(it))) return false;
    if (it.data.note && S.items.get(it.data.note)?.kind !== "note") return false;
    return RC.ctxVisible(it.data.ctx, frameNow());
  }
  // What the media shows besides that (viewMode, worked out once per change):
  //   compose — a new note is being made (its field focused or filled, a drawing being drawn, or
  //             drawings / screenshots waiting for it): only what goes with the new note, a clean
  //             picture otherwise;
  //   pin     — a note picked in the panel (a click on its card or a preview frame): only its drawings.
  // Hovering a card changes nothing on the picture.
  let modeCache = null;
  function viewMode(){
    if (modeCache) return modeCache;
    const inp = S.ui && !S.ui.hidden ? S.ui.querySelector(".an-compose .an-input") : null, D = S.drag;
    const cin = S.ui && !S.ui.hidden ? S.ui.querySelector(".an-cin") : null;
    // Loose drawings from before (never attached to a note) do not count: only the ones drawn since
    // this file was opened are a new note in the making.
    const compose = !!(inp && (document.activeElement === inp || inp.value.trim())) || !!(cin && (document.activeElement === cin || cin.value.trim())) || !!(D && (D.stroke || D.shape)) || !!(S.edit && S.edit.isNew)
      || S.pending.length > 0 || S.capDrafts.size > 0 || [...S.items.values()].some((it) => isDrawing(it) && !it.data.note && ((it.data.created || 0) >= S.composeSince || S.adopt.has(it.id)));
    const note = (id) => (id && S.items.get(id)?.kind === "note" ? id : null);
    // With onion skin on, a picked note does not narrow what shows (its frame is sought, every drawing keeps its
    // ghost): picking notes in the panel must not break the onion view.
    const pin = note(S.pinFocus);
    // (While a new note is in the making the pick still narrows: the picked note's drawings must show then.)
    modeCache = { compose, pin: onionOn() && !compose ? null : pin };
    // S.cleanPic (set by addNote) lasts until the next compose or pick.
    if (compose || pin) S.cleanPic = false;
    queueMicrotask(() => { modeCache = null; });
    return modeCache;
  }
  function modeAllows(it){
    if (!it.data.note) return true;
    const m = viewMode();
    if (!S.on && !isBoard()) return m.pin ? it.data.note === m.pin : true;   // just watching: all, or the picked note's
    // A board shows every drawing all the time (no "clean picture" while a note is made); only a picked note
    // narrows it to that note's drawings.
    if (isBoard()) return m.pin ? it.data.note === m.pin : true;
    // Right after a note is made the picture is clean: its drawings are on its card. A note's drawings
    // come back only when that note is picked (a click).
    if (S.cleanPic && m.pin !== it.data.note) return false;
    // A picked note's drawings show even while a new note is being drawn (the pick is what the user asked for).
    if (m.pin) return it.data.note === m.pin;
    return !m.compose;
  }
  function visibleNow(it){ return ctxShown(it) && modeAllows(it); }
  // The view mode may have changed (typing started, a note picked): repaint what shows.
  function modeChanged(){ modeCache = null; if (!S.layer) return; paintVisibility(); renderSel(); renderPending(); }
  // The frame on screen, as review-core's ctxVisible takes it.
  // The frame on screen is the one that started at or before the time (frameStart), the same time a new
  // drawing is stored at. The raw time would sit in the frame's second half after a timeline scrub, and
  // ctxVisible's window (centred on the stored time) would then hide that frame's drawings until the
  // time moved again.
  function frameNow(){
    if (S.kind === "video"){ return video() || host.videoTime ? { t: frameStart(vidNow()), fps: S.fps } : null; }
    if (S.kind === "model3d") return { vk: S.curVk || null };
    if (isPic()) return { pg: curSheet() };
    return null;
  }
  // Drawing sheets (picture / PSD, FORMAT ctx.pg, 0.179): a note on a still picture may hold several drawings, each on
  // a sheet of its own — the picture's video frames / 3D views. The main sheet (null) holds every drawing with no pg,
  // the loose ones and older files' included; another sheet shows only while its note is picked (S.curPg, set by
  // goNote / a click on the note's picture), so outside a pick the picture shows the main sheet as before.
  const isPic = () => !isBoard() && (S.kind === "image" || S.kind === "psd");
  const pgOf = (it) => it.data.ctx?.pg || null;
  const curSheet = () => isPic() && S.curPg && S.pinFocus && S.items.get(S.pinFocus)?.kind === "note" ? S.curPg : null;
  // Note n's sheets, in order: the main one (when it has drawings there), then the others by their first drawing, the
  // ones with only a picture text, and the empty one its + block just opened (edit mode).
  function noteSheets(n){
    const own = [...S.items.values()].filter((it) => isDrawing(it) && it.data.note === n.id && !it.data.reply)
      .sort((a, b) => (a.data.created || 0) - (b.data.created || 0));
    const out = [];
    if (own.some((it) => !pgOf(it))) out.push(null);
    for (const it of own){ const pg = pgOf(it); if (pg && !out.includes(pg)) out.push(pg); }
    for (const k of Object.keys(n.data.captions || {})) if (k.startsWith("pg:") && RC.captionOf(n.data, { pg: k.slice(3) }) && !out.includes(k.slice(3))) out.push(k.slice(3));
    if (S.editId === n.id && S.pgNew && S.curPg === S.pgNew && !out.includes(S.pgNew)) out.push(S.pgNew);
    return out;
  }
  // A drawing made while a picture's note is in edit mode goes straight into that note (on the sheet on screen): the
  // + block opens an empty sheet to draw on, and a drawing left loose there would vanish with the pick.
  // 3D (0.179.4) the same: a drawing made in edit mode joins the note on the view on screen (ctxNow's, made when none matches), so its
  // card's pictures follow the drawing as it goes (before, it stayed loose until the + block).
  // A drawing made outside edit mode while another sheet of a picked note is on screen: the pick lets go first (the
  // drawing is for a new note, on the main sheet), as a stroke does (beginMark).
  function leaveSheet(){
    if (curSheet() && S.pinFocus !== S.editId){ S.pinFocus = null; paintVisibility(); renderPanel(); }
  }
  // A picture's drawing sheet on screen (the picked note's; null = the main one).
  function showSheet(pg){
    if (!isPic()) return;
    S.curPg = pg || null;
    S.sel = new Set();
    renderSel(); renderProps(); paintVisibility(); renderPanel();
  }
  function sheetAttach(d){
    if ((isPic() || (S.kind === "model3d" && d.ctx?.vk)) && S.editId && S.pinFocus === S.editId && S.items.get(S.editId)?.kind === "note"){ d.note = S.editId; d.reply = null; }
    return d;
  }
  // Onion skin (video; toggled on the eye — right-click / long-press — kept with the settings): between two frames that carry drawings, the last one's drawings fade out and
  // the next one's fade in as the playhead moves from one to the other (a cross-fade over the gap). Before the first /
  // after the last annotated frame the drawings fade in / out over ONION_EDGE seconds. Returns id → opacity (0..1)
  // for the drawings not on screen by their own frame; null when onion skin is off.
  const ONION_EDGE = 1.0;
  const onionOn = () => S.onion && S.kind === "video" && !!video() && host.showWhileWatching !== false;
  function onionFade(){
    if (!onionOn()) return null;
    const fd = 1 / (S.fps || 25), t = frameStart(vidNow()), eps = fd / 2;
    const spans = [];
    for (const it of S.items.values()){
      if (!isDrawing(it)) continue;
      const c = it.data.ctx;
      if (!c || c.t == null || c.hold === -1) continue;   // (a drawing held for the whole clip is always on)
      if (it.data.reply && (S.hiddenReplies.has(it.data.reply) || replyGone(it))) continue;
      if (it.data.note && S.items.get(it.data.note)?.kind !== "note") continue;
      if (!modeAllows(it)) continue;
      spans.push({ id: it.id, s: c.t, e: c.t + Math.max(c.hold || 0, fd) });
    }
    // Groups by start frame, in time order. The group that started last (k) is the "current" one: while one of its
    // drawings is on its own frame it shows as usual; after its own span it fades out towards group k+1, which fades
    // in once the whole group k is over (or k fades over ONION_EDGE when it is the last). Before the first group,
    // that one fades in over ONION_EDGE. Earlier groups are done: a later start ends their ghosts.
    const groups = [];
    for (const x of spans.sort((a, b) => a.s - b.s)){
      const g = groups[groups.length - 1];
      if (g && Math.abs(x.s - g.s) <= eps){ g.list.push(x); g.e = Math.max(g.e, x.e); }
      else groups.push({ s: x.s, e: x.e, list: [x] });
    }
    const out = new Map();
    if (!groups.length) return out;
    const clamp01 = (v) => Math.min(1, Math.max(0, v));
    let k = -1;
    for (let i = 0; i < groups.length; i++) if (groups[i].s <= t + eps) k = i;
    if (k < 0){   // before the first annotated frame
      const p = clamp01(1 - (groups[0].s - t) / (ONION_EDGE + fd));
      for (const x of groups[0].list) out.set(x.id, p);
      return out;
    }
    const cur = groups[k], next = groups[k + 1];
    // How far from an end (seconds after it, counted in frames) to the next group / the edge, 0..1.
    const prog = (end) => clamp01((t + fd - end) / ((next ? next.s - end : ONION_EDGE) + fd));
    for (const x of cur.list) if (x.e <= t + eps) out.set(x.id, 1 - prog(x.e));
    // A drawing of an earlier group held past the current group's start fades out from its own end too (over the
    // edge time) instead of vanishing when its hold runs out.
    for (const g of groups.slice(0, k)) for (const x of g.list){
      if (x.e > cur.s + eps && x.e <= t + eps){ const p = clamp01((t + fd - x.e) / (ONION_EDGE + fd)); if (p < 1) out.set(x.id, 1 - p); }
    }
    if (next && cur.e <= t + eps){ const p = prog(cur.e); for (const x of next.list) out.set(x.id, p); }
    return out;
  }
  function ctxLabel(c){
    if (!c) return "";
    if (c.t != null && S.kind === "audio") return fmtClock(c.t);
    if (c.t != null) return T("ctx.frame", { time: fmtTime(c.t, S.fps), frame: Math.round(c.t * S.fps) });
    if (c.vk) return T("ctx.view", { n: viewNumber(c.vk) || "" });
    return "";
  }
  function viewNumber(vk){ return [...S.views.keys()].indexOf(vk) + 1; }
  // The frames a video note stands on (RC.noteTimes, 0.47+): its own drawings' frames and the frames
  // with a picture text of it — not the frame it was written on (a text-only note keeps that one when
  // `fallback`, so it is still on the timeline).
  function noteFrames(n, fallback = true){
    const ts = [];
    for (const it of S.items.values()) if (isDrawing(it) && it.data.note === n.id && !it.data.reply && it.data.ctx?.t != null) ts.push(it.data.ctx.t);
    return RC.noteTimes(n.data, ts, sameFrame, fallback);
  }
  // Where a note's card points: its first frame (video), else its own place (3D view).
  function noteCtx(n){
    if (S.kind !== "video") return n.data.ctx || null;
    const t = noteFrames(n)[0];
    return t != null ? { t } : null;
  }

  function notesSorted(){
    const notes = [...S.items.values()].filter((it) => it.kind === "note");
    // By when they were made, videos too (not by frame): a new note always lands at the end, and
    // the phone app / HTML page number them the same (mobile/js/model.js notesSorted).
    notes.sort((a, b) => (a.data.created || 0) - (b.data.created || 0));
    return notes;
  }
  function numOf(it){
    // Not attached yet: the number its note will get (a new note always lands at the end).
    // (addNote takes every loose drawing, old ones too, so each loose pin is the next note's.)
    if (!it.data.note) return it.data.reply ? "" : notesSorted().length + 1;
    const i = notesSorted().findIndex((n) => n.id === it.data.note);
    return i >= 0 ? i + 1 : "";
  }

  // ---- surface (doc <-> screen) --------------------------------------------------------------
  function geom(){
    if (S.b2){
      const g = S.b2.geom();
      return { ox: g.x0, oy: g.y0, s: g.s || 1, w: S.b2.wrap.clientWidth, h: S.b2.wrap.clientHeight, nw: g.w, nh: g.h };
    }
    if (S.b3){
      const w = S.b3.host.clientWidth, h = S.b3.host.clientHeight;
      return { ox: w / 2, oy: h / 2, s: h / 1000 || 1, w, h };
    }
    return null;
  }
  const surfaceEl = () => S.b2?.wrap || S.b3?.host || null;
  // The pointer in the surface's px, in the viewer's unturned frame (the lightbox can turn /
  // mirror the view; the layer turns with the picture, so everything below works unturned).
  function local(e){
    const [x, y] = rawLocal(e);
    return S.b2?.unturn ? S.b2.unturn(x, y) : [x, y];
  }
  // The pointer in the surface's px as on screen (not unturned): the marquee box lives here, so it stays
  // upright on screen however the picture is turned / mirrored.
  function rawLocal(e){
    const r = surfaceEl().getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  // A screen box [x0, y0, x1, y1] as its four corners in the unturned frame (the layer's own px).
  function boxQuad(m){
    const x0 = Math.min(m[0], m[2]), x1 = Math.max(m[0], m[2]), y0 = Math.min(m[1], m[3]), y1 = Math.max(m[1], m[3]);
    const un = S.b2?.unturn || ((x, y) => [x, y]);
    return [un(x0, y0), un(x1, y0), un(x1, y1), un(x0, y1)];
  }
  // Does the doc-space box b [x0, y0, x1, y1] touch the convex quad q (separating axes: the box's two and q's edges)?
  function boxMeetsQuad(b, q){
    const bc = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
    const axes = [[1, 0], [0, 1]];
    for (let i = 0; i < 4; i++){ const a = q[i], c = q[(i + 1) % 4]; axes.push([c[1] - a[1], a[0] - c[0]]); }
    for (const [ax, ay] of axes){
      let p0 = Infinity, p1 = -Infinity, r0 = Infinity, r1 = -Infinity;
      for (const [x, y] of q){ const d = x * ax + y * ay; p0 = Math.min(p0, d); p1 = Math.max(p1, d); }
      for (const [x, y] of bc){ const d = x * ax + y * ay; r0 = Math.min(r0, d); r1 = Math.max(r1, d); }
      if (p1 < r0 || r1 < p0) return false;
    }
    return true;
  }
  // Is the point inside the convex quad q (either winding: a mirror flips it)?
  function inQuad(x, y, q){
    let pos = false, neg = false;
    for (let i = 0; i < 4; i++){
      const a = q[i], c = q[(i + 1) % 4], z = (c[0] - a[0]) * (y - a[1]) - (c[1] - a[1]) * (x - a[0]);
      if (z > 1e-9) pos = true; else if (z < -1e-9) neg = true;
    }
    return !(pos && neg);
  }
  function toDoc(e){
    const g = geom(), [x, y] = local(e);
    return [(x - g.ox) / g.s, (y - g.oy) / g.s];
  }
  function toScreen(x, y){ const g = geom(); return [g.ox + x * g.s, g.oy + y * g.s]; }
  const k = () => 1 / (geom()?.s || 1); // doc units per screen px

  // ---- layers ---------------------------------------------------------------------------------
  function layerHost(){ return S.b2?.layerHost || surfaceEl(); }
  function ensureLayer(){
    const el = layerHost();
    if (!el) return null;
    if (S.layer?.root?.isConnected && S.layer.root.parentNode === el) return S.layer;
    S.layer?.root.remove();
    // A rebind that dropped S.layer without removing the node left a second copy of every drawing.
    el.querySelectorAll(":scope > .an-layer").forEach((n) => n.remove());
    surfaceEl()?.querySelectorAll(":scope > .an-layer").forEach((n) => n.remove());
    const root = document.createElement("div");
    root.className = "an-layer";
    // .an-grades: the colour correction areas (backdrop-filter over the media, under every drawing).
    root.innerHTML = `<div class="an-grades"></div><svg class="an-doc" xmlns="${SVGNS}"></svg><svg class="an-ui" xmlns="${SVGNS}"></svg>`;
    el.appendChild(root);
    S.layer = { root, grades: root.firstElementChild, doc: root.children[1], ui: root.lastElementChild, els: new Map(), gr: new Map() };
    paintGradeLines();
    return S.layer;
  }
  function syncViewBox(){
    const L = S.layer, g = geom();
    if (!L || !g) return;
    L.doc.setAttribute("viewBox", `${r2(-g.ox / g.s)} ${r2(-g.oy / g.s)} ${r2(g.w / g.s)} ${r2(g.h / g.s)}`);
    L.ui.setAttribute("viewBox", `0 0 ${g.w} ${g.h}`);
    const tc = S.b2 ? S.b2.geom().turn || "" : "";
    if (L.root.style.transform !== tc){ L.root.style.transformOrigin = "0 0"; L.root.style.transform = tc; }
    for (const [id, div] of L.gr){ const it = S.items.get(id); if (it) placeGrade(it, div, g); }
  }
  function renderItem(it){
    const L = S.layer;
    if (!L) return;
    let g = L.els.get(it.id);
    if (!g){ g = document.createElementNS(SVGNS, "g"); g.dataset.id = it.id; L.els.set(it.id, g); }
    if (typeOf(it) === "grade"){ g.innerHTML = gradeSvg(it); renderGrade(it); }
    else g.innerHTML = primsOf(it, numOf).map(primSvg).join("");
    g.__z = it.z;
  }
  // ---- colour correction areas (kind "grade") -----------------------------------------------------
  // On screen an area is a div over its bounds in .an-grades: backdrop-filter = its correction (RC.gradeFilter), masked
  // by an SVG of the area (feathered) in doc units — so a pan / zoom only moves the div (placeGrade), the mask is
  // remade when the area's shape changes. In .an-doc it has only a dashed outline (a mask hides the outline's inner
  // half and the lines where a brush stroke crosses itself, so the dashes run along the area's edge).
  function gradeSvg(it){
    // (The margin holds the outer half of the 4 px outline at 1/8 of today's zoom too: zooming does not re-render.)
    // Added / cut parts (data.parts, while one is drawn): every visible line is a real edge (masks below); a cut
    // reaching past the area draws no line out there.
    const d = it.data, sh = RC.gradeShapes(d), ps = sh.map((s) => RC.gradePath(s)), b = boundsOf(it), m = 32 * k() + 2;
    const sel = S.sel.has(it.id) ? " on" : "";
    const mb = `maskUnits="userSpaceOnUse" x="${r2(b[0] - m)}" y="${r2(b[1] - m)}" width="${r2(b[2] - b[0] + 2 * m)}" height="${r2(b[3] - b[1] + 2 * m)}"`;
    const lines = (p) => `<path d="${p}" fill="none" stroke="#000" stroke-opacity=".6" stroke-width="4" stroke-linejoin="round" vector-effect="non-scaling-stroke"/><path class="an-ants" d="${p}" fill="none" stroke="#fff" stroke-width="2.4" stroke-dasharray="5 4" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
    // (These masks assume one part at a time — beginGradePart / finishGradePart bake each on release.)
    // An added shape's lines show their outer half (outside every shape: inside a cut they are no edge any more); a
    // cut's lines show their half inside the final area — so a brush cut's own overlapping outlines, which lie inside
    // the cut, stay hidden while it is drawn.
    const outer = ps.map((p) => `<path d="${p}" fill="#000"/>`).join("");
    const addP = ps.filter((_, i) => sh[i].op !== "sub").join(" "), subP = ps.filter((_, i) => sh[i].op === "sub").join(" ");
    const subMask = subP ? `<mask id="angs-${it.id}" ${mb}>${sh.map((s, i) => `<path d="${ps[i]}" fill="${s.op === "sub" ? "#000" : "#fff"}"/>`).join("")}</mask>` : "";
    return `<g class="an-gline${sel}"><mask id="angm-${it.id}" ${mb}><rect x="${r2(b[0] - m)}" y="${r2(b[1] - m)}" width="${r2(b[2] - b[0] + 2 * m)}" height="${r2(b[3] - b[1] + 2 * m)}" fill="#fff"/>${outer}</mask>${subMask}<g mask="url(#angm-${it.id})">${lines(addP)}</g>${subP ? `<g mask="url(#angs-${it.id})">${lines(subP)}</g>` : ""}</g>`;
  }
  function renderGrade(it){
    const L = S.layer;
    if (!L) return;
    let div = L.gr.get(it.id);
    if (!div){ div = document.createElement("div"); div.className = "an-grade"; L.gr.set(it.id, div); }
    // (The mask markup and the padded box are review-core's, shared with the HTML page / phone SVG correction.)
    const d = it.data, box = RC.gradePadBox(it);
    const f = Math.max(0, Number(d.feather) || 0), sh = RC.gradeShapes(d), paths = sh.map((s) => RC.gradePath(s));
    const key = box.join() + "|" + f + "|" + sh.map((s, i) => s.op + paths[i]).join("|");
    if (div.__key !== key){
      div.__key = key;
      const svg = `<svg xmlns="${SVGNS}" viewBox="${box.join(" ")}" preserveAspectRatio="none">${RC.gradeMaskSvg(d, box, "")}</svg>`;
      const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
      div.style.maskImage = div.style.webkitMaskImage = url;
    }
    div.__box = box;
    const fl = RC.gradeIdentity(d) ? "none" : RC.gradeFilter(d);
    if (div.style.backdropFilter !== fl) div.style.backdropFilter = div.style.webkitBackdropFilter = fl;
    div.classList.toggle("id", fl === "none");
    placeGrade(it, div, geom());
  }
  function placeGrade(it, div, g){
    const b = div.__box;
    if (!b || !g) return;
    div.style.left = r2(g.ox + b[0] * g.s) + "px"; div.style.top = r2(g.oy + b[1] * g.s) + "px";
    div.style.width = r2(Math.max(0, b[2] * g.s)) + "px"; div.style.height = r2(Math.max(0, b[3] * g.s)) + "px";
  }
  // Drawings stay on show (not editable) with annotating off: always on a board; on a picture / video during
  // ordinary viewing / playback unless the eye (S.hidden) hides them. 3D too (the camera moves them: followOff ticks).
  // The version compare shows them the same way (its eye in the compare bar).
  const shownOff = () => isBoard() || (host.showWhileWatching !== false && ((!!S.b2 && (S.kind === "image" || S.kind === "video" || S.kind === "psd")) || (!!S.b3 && S.kind === "model3d")));
  // Drawings that can show at all (a deleted / hidden reply's or a deleted note's never do): the eye's subject.
  const hasDrawings = () => {
    for (const it of S.items.values()){
      if (!isDrawing(it) || (it.data.reply && (S.hiddenReplies.has(it.data.reply) || replyGone(it)))) continue;
      if (it.data.note && S.items.get(it.data.note)?.kind !== "note") continue;
      return true;
    }
    return false;
  };
  // A playing video's drawings follow its frame with the mode off: the tick runs only then (a paused one restarts
  // it on play / seek — bind2d). A still picture or a board follows the view through viewChanged.
  const followOff = () => !S.on && !isBoard() && shownOff() && !S.hidden && !!S.layer?.els.size && (!!S.b3 || (!!S.b2?.isVid && !S.b2.media.paused && !S.b2.media._blip));   // _blip: index.html's scrub-audio run, no playback
  function renderAll(){
    const L = S.on || shownOff() ? ensureLayer() : S.layer;
    if (!L) return;
    syncViewBox();
    const list = [...S.items.values()].filter(isDrawing).sort((a, b) => a.z - b.z);
    const keep = new Set(list.map((it) => it.id));
    for (const [id, g] of L.els) if (!keep.has(id)){ g.remove(); L.els.delete(id); }
    for (const [id, div] of L.gr) if (!keep.has(id) || typeOf(S.items.get(id)) !== "grade"){ div.remove(); L.gr.delete(id); }
    for (const it of list){
      renderItem(it); L.doc.appendChild(L.els.get(it.id));
      if (L.gr.has(it.id)) L.grades.appendChild(L.gr.get(it.id));
    }
    paintVisibility();
    L.root.hidden = !S.on && !shownOff();  // shown, not editable, while annotation is off (shownOff)
    L.root.classList.toggle("an-edit", !!S.on);  // colour correction outlines only while drawing
    paintStamp();
    paintBadge();
    if (followOff()) startTick();   // a playing video's drawings follow its frame
  }
  function paintVisibility(){
    const L = S.layer;
    if (!L) return;
    modeCache = null;
    const m = viewMode();
    // Onion skin is a way of viewing the drawings (the eye's right-click / long-press): drawing or watching.
    const fade = !S.hidden ? onionFade() : null;
    for (const [id, g] of L.els){
      const it = S.items.get(id);
      if (!it) continue;
      const vis = !S.hidden && visibleNow(it);
      const op = !vis && fade ? fade.get(id) : undefined;
      const ghost = op != null && op > 0.02;
      g.style.display = vis || ghost ? "" : "none";
      g.style.opacity = ghost ? String(Math.round(op * 100) / 100) : "";
      const gd = L.gr.get(id);
      // (Another frame's correction is not faded in by the onion skin: only its outline is.)
      if (gd) gd.style.display = vis ? "" : "none";
    }
    // What the view mode hides must not stay selected: Delete / nudge / copy would act on it unseen.
    let unsel = false;
    for (const id of S.sel){ const it = S.items.get(id); if (!it || !visibleNow(it)){ S.sel.delete(id); unsel = true; } }
    if (unsel && !S.drag){ renderSel(); renderProps(); }
    if (!S.on) paintPlate();
  }
  const visibleDrawings = () => [...S.items.values()].filter((it) => isDrawing(it) && visibleNow(it));
  // "On screen" for Select all / Clear: a picture / frame / view shows all of its drawings; a board is bigger than
  // the window, so only the drawings that touch the visible part of it count.
  function shownDrawings(){
    const list = visibleDrawings();
    const g = isBoard() ? geom() : null;
    if (!g) return list;
    const x0 = -g.ox / g.s, y0 = -g.oy / g.s, x1 = x0 + g.w / g.s, y1 = y0 + g.h / g.s;
    return list.filter((it) => { const b = boundsOf(it); return b[2] >= x0 && b[0] <= x1 && b[3] >= y0 && b[1] <= y1; });
  }
  // The one gate for "may this drawing be edited?". 0.45.0 locked every drawing added to a note; 0.46.1 lifted
  // that: every drawing is editable again. A future lock (an artist may not edit a supervisor's notes, only answer
  // with their own; nothing of a resolved note changes) goes here: a `baked` drawing can still be selected and
  // deleted from the frame, but not moved, reshaped, restyled, nudged, reordered, partly erased or retyped
  // (onDown, editSel, eraseAt, nudge, reorder, setProp, the text tool and dblclick all ask `editable`).
  const baked = (_it) => false;
  const editable = (it) => !!it && !baked(it);

  // ---- selection overlay ----------------------------------------------------------------------
  // The selected objects on screen now: the ones the handles (review-core xf*) work on.
  const selVisible = () => [...S.sel].map((id) => S.items.get(id)).filter((it) => it && visibleNow(it));
  // The selected drawings that may be edited (no handles on a baked one).
  const editSel = () => selVisible().filter(editable);
  // The ones that get the transform frame: with the colour correction tool its areas only show their marching outline
  // (the frame's handles work only with the select tool; the grade tool keeps the new area selected for its bar).
  const xfSel = () => S.tool === "grade" ? editSel().filter((it) => typeOf(it) !== "grade") : editSel();
  // Handles in screen px: [id, x, y] (review-core xfHandles, mapped from doc units).
  function handles(){
    if (cropItem()) return [];  // a reference image being cropped has the crop grips instead (cropHandles)
    return RC.xfHandles(xfSel(), k(), S.drag?.xf).map(([id, x, y]) => [id, ...toScreen(x, y)]);
  }
  function renderSel(){
    const L = S.layer;
    if (!L) return;
    syncViewBox();
    // Handles and the box are for the editable selection; a baked drawing (selected for Delete) gets a dashed outline.
    const ci = cropItem();
    let html = ci ? cropSvg(ci) : RC.xfSvg(xfSel(), { px: k(), u: 1, map: toScreen, D: S.drag?.xf });
    for (const it of selVisible()){
      if (!baked(it)) continue;
      const b = boundsOf(it), a = toScreen(b[0], b[1]), c = toScreen(b[2], b[3]);
      html += `<rect fill="none" stroke="#4c9aff" stroke-width="1" stroke-dasharray="3 3" x="${r2(Math.min(a[0], c[0]))}" y="${r2(Math.min(a[1], c[1]))}" width="${r2(Math.abs(c[0] - a[0]))}" height="${r2(Math.abs(c[1] - a[1]))}"/>`;
    }
    if (S.drag?.marquee){
      // (drawn in the turned layer as the unturned corners of the screen box, so it shows upright)
      html += `<polygon class="an-marquee" points="${boxQuad(S.drag.marquee).map(([px, py]) => `${r2(px)},${r2(py)}`).join(" ")}"/>`;
    }
    if (S.region?.rect){
      const m = S.region.rect, g = geom();
      const x = Math.min(m[0], m[2]), y = Math.min(m[1], m[3]), w = Math.abs(m[2] - m[0]), h = Math.abs(m[3] - m[1]);
      html += `<path class="an-regionshade" d="M0 0H${g.w}V${g.h}H0Z M${x} ${y}v${h}h${w}v${-h}Z"/><rect class="an-region" x="${x}" y="${y}" width="${w}" height="${h}"/><text class="an-regionlbl" x="${x + 4}" y="${y - 6}">${Math.round(w)} × ${Math.round(h)}</text>`;
    }
    // The brush circle: shown while drawing too (it follows the pointer), hidden while Alt moves the camera.
    if (S.drag?.sizeOp) html += sizeOpSvg(S.drag);
    else if (S.hover && !S.region && !altCam()){
      const t = effTool(), st = S.styles[t];
      if (!S.drag?.eraser && (freehand(t) || t === "eraser" || (t === "grade" && st.mode === "brush"))){
        const r = Math.max(1, (st.size ?? st.width ?? 2) / 2);
        html += `<circle class="an-cursor${t === "eraser" ? " er" : ""}" cx="${r2(S.hover[0])}" cy="${r2(S.hover[1])}" r="${r2(r)}"/>`;
        // Colour correction brush adding to / cutting from an area: a + / − in the middle (as Photoshop's brush).
        const op = t === "grade" ? gradeOpNow() : "";
        if (op){
          const [hx, hy] = S.hover, dd = `M${r2(hx - 4)} ${r2(hy)}h8${op === "add" ? `M${r2(hx)} ${r2(hy - 4)}v8` : ""}`;
          html += `<path class="an-gsign" d="${dd}" fill="none" stroke="#000" stroke-width="3.6" stroke-linecap="round"/><path class="an-gsign" d="${dd}" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>`;
        }
      }
    }
    if (S.drag?.eraser && S.hover && !altCam()){
      html += `<circle class="an-cursor er" cx="${r2(S.hover[0])}" cy="${r2(S.hover[1])}" r="${r2(Math.max(1, S.styles.eraser.size / 2))}"/>`;
    }
    L.ui.innerHTML = html;
    // A selected colour correction area's outline marches.
    for (const [id, g] of L.els){ const gl = g.firstElementChild; if (gl?.classList.contains("an-gline")) gl.classList.toggle("on", S.sel.has(id)); }
  }

  // ---- pointer input --------------------------------------------------------------------------
  function hitAt(x, y, tolPx = 6){
    const tol = tolPx * k();
    const list = visibleDrawings().sort((a, b) => b.z - a.z);
    // A colour correction area is under every drawing on screen (whatever its z): a mark inside it is picked first.
    return list.find((it) => typeOf(it) !== "grade" && hitTest(it, x, y, tol)) || list.find((it) => typeOf(it) === "grade" && hitTest(it, x, y, tol)) || null;
  }
  function handleAt(sx, sy){
    for (const [id, x, y] of handles()) if (hyp(sx - x, sy - y) <= 8) return id;
    return null;
  }
  const nextZ = () => Math.max(0, ...[...S.items.values()].map((it) => it.z || 0)) + 1;

  function newItem(kind, sub, data){
    return { id: uid(), kind, sub, z: nextZ(), data: sheetAttach({ ...data, ctx: ctxNow(false, true), note: null, created: Date.now() }) };
  }
  function styleDoc(t){
    // Tool style converted to doc units.
    const st = { ...S.styles[t] }, kk = k();
    for (const key of LEN_KEYS) if (key in st) st[key] = st[key] * kk;
    return st;
  }

  // ---- reference images: adding, cropping ------------------------------------------------------
  // The reference image being cropped (S.crop: its id) — only while it is the one selected, visible and editable.
  function cropItem(){
    const it = S.crop ? S.items.get(S.crop) : null;
    return it && typeOf(it) === "image" && S.sel.size === 1 && S.sel.has(it.id) && visibleNow(it) && editable(it) ? it : null;
  }
  function startCrop(){
    const sel = editSel();
    if (sel.length !== 1 || typeOf(sel[0]) !== "image") return false;
    if (S.tool !== "select") setTool("select");
    S.crop = sel[0].id;
    toast(TH("msg.cropHint"), 2600);
    renderSel(); renderProps();
    if (S.hover) updateCursor(...S.hover);
    return true;
  }
  function endCrop(){
    if (!S.crop) return false;
    S.crop = null;
    renderSel(); renderProps();
    if (S.hover) updateCursor(...S.hover);
    return true;
  }
  // [handle, sx, sy] of the crop window's corners and edges, in screen px.
  function cropHandles(it){
    const F = cropFrame(it.data), c = RC.imgCrop(it.data), l = c[0], t = c[1], r = c[0] + c[2], b = c[1] + c[3], mx = (l + r) / 2, my = (t + b) / 2;
    return [["nw", l, t], ["n", mx, t], ["ne", r, t], ["e", r, my], ["se", r, b], ["s", mx, b], ["sw", l, b], ["w", l, my]]
      .map(([h, nx, ny]) => [h, ...toScreen(...fromImg(F, nx, ny))]);
  }
  // What a press at (sx, sy) screen / (x, y) doc does to the image being cropped: a grip, "pan" (inside), or null.
  function cropAt(it, sx, sy, x, y){
    const fing = S.lastPtr === "touch" ? 18 : 10;
    const h = cropHandles(it).find(([, hx, hy]) => hyp(sx - hx, sy - hy) <= fing);
    if (h) return h[0];
    const [nx, ny] = toImg(cropFrame(it.data), x, y), c = RC.imgCrop(it.data);
    return nx >= c[0] && nx <= c[0] + c[2] && ny >= c[1] && ny <= c[1] + c[3] ? "pan" : null;
  }
  // The crop overlay: the whole picture dimmed, the kept part at full strength, its outline and grips.
  function cropSvg(it){
    const d = it.data, F = cropFrame(d), c = RC.imgCrop(d), u = RC.imageUrl(d.shot);
    const P = (nx, ny) => toScreen(...fromImg(F, nx, ny));
    const p0 = P(0, 0), p1 = P(1, 0), p2 = P(0, 1);
    const m = `matrix(${[p1[0] - p0[0], p1[1] - p0[1], p2[0] - p0[0], p2[1] - p0[1], p0[0], p0[1]].map((v) => Math.round(v * 1000) / 1000).join(" ")})`;
    const vb = c.map((v) => Math.round(v * 1e5) / 1e5).join(" ");
    let h = "";
    if (u){
      h += `<g transform="${m}" opacity="0.38"><image href="${esc(u)}" x="0" y="0" width="1" height="1" preserveAspectRatio="none"/></g>`;
      h += `<g transform="${m}"><svg x="${c[0]}" y="${c[1]}" width="${c[2]}" height="${c[3]}" viewBox="${vb}" preserveAspectRatio="none" overflow="hidden"><image href="${esc(u)}" x="0" y="0" width="1" height="1" preserveAspectRatio="none"/></svg></g>`;
    }
    const poly = (pts, extra) => `<polygon points="${pts.map((q) => r2(q[0]) + "," + r2(q[1])).join(" ")}" fill="none" stroke="#4c9aff" ${extra}/>`;
    h += poly([P(0, 0), P(1, 0), P(1, 1), P(0, 1)], 'stroke-width="1" stroke-dasharray="4 3"');
    h += poly([P(c[0], c[1]), P(c[0] + c[2], c[1]), P(c[0] + c[2], c[1] + c[3]), P(c[0], c[1] + c[3])], 'stroke-width="1.5"');
    const z = S.lastPtr === "touch" ? 1.6 : 1;
    for (const [, x, y] of cropHandles(it)) h += `<rect x="${r2(x - 5 * z)}" y="${r2(y - 5 * z)}" width="${r2(10 * z)}" height="${r2(10 * z)}" fill="#fff" stroke="#4c9aff" stroke-width="1.5"/>`;
    return h;
  }
  // A crop gesture: a grip moves that edge of the window (the picture stays put), "pan" slides the picture
  // inside the window (the box stays put). Both from the frame / window the gesture started with.
  function cropDrag(D, x, y){
    const it = S.items.get(D.id);
    if (!it) return;
    const [nx, ny] = toImg(D.F, x, y), c = D.c0;
    if (!D.moved && hyp((nx - D.n0[0]) * D.F.sx, (ny - D.n0[1]) * D.F.sy) / k() < 2) return;  // a click is not a crop
    D.moved = true;
    if (D.crop === "pan"){
      const l = clamp(c[0] - (nx - D.n0[0]), 0, 1 - c[2]), t = clamp(c[1] - (ny - D.n0[1]), 0, 1 - c[3]);
      it.data.crop = [l, t, c[2], c[3]].map((v) => Math.round(v * 1e5) / 1e5);
      if (!(l > 1e-4 || t > 1e-4 || c[2] < 1 - 1e-4 || c[3] < 1 - 1e-4)) it.data.crop = null;
    } else {
      const h = D.crop, mx = 12 * k() / D.F.sx, my = 12 * k() / D.F.sy;
      let l = c[0], t = c[1], r = c[0] + c[2], b = c[1] + c[3];
      if (h.includes("w")) l = clamp(nx, 0, r - mx);
      if (h.includes("e")) r = clamp(nx, l + mx, 1);
      if (h.includes("n")) t = clamp(ny, 0, b - my);
      if (h.includes("s")) b = clamp(ny, t + my, 1);
      applyCrop(it.data, D.F, [l, t, r - l, b - t]);
    }
    renderItem(it);
    renderSel();
  }
  function resetCrop(){
    const it = editSel().find((x) => typeOf(x) === "image" && x.data.crop);
    if (!it) return;
    commit([it.id], () => { const d = it.data; applyCrop(d, cropFrame(d), [0, 0, 1, 1]); });
  }
  // One picture (a File / Blob, or a URL of the library's own file) scaled to REF_MAX and stored as a shot.
  async function storeRef(src, alpha){
    const url = typeof src === "string" ? src : URL.createObjectURL(src);
    try {
      const im = new Image();
      im.decoding = "async";
      im.src = url;
      await im.decode();
      let nw = im.naturalWidth || im.width, nh = im.naturalHeight || im.height;
      if (!nw || !nh){ nw = 1024; nh = 1024; }  // an SVG with only a viewBox has no size of its own
      const sc = Math.min(1, REF_MAX / Math.max(nw, nh));
      const cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.round(nw * sc)); cv.height = Math.max(1, Math.round(nh * sc));
      cv.getContext("2d").drawImage(im, 0, 0, cv.width, cv.height);
      const type = alpha ? "image/png" : "image/jpeg";
      const blob = await new Promise((res) => cv.toBlob(res, type, 0.9));
      if (!blob) throw new Error("encode failed");
      const r = await store.putShot(blob, type);
      return { id: r.id, w: cv.width, h: cv.height };
    } finally {
      if (typeof src !== "string") URL.revokeObjectURL(url);
    }
  }
  const refsAllowed = () => supported() && !isBoard() && host.refImages !== false;
  // Adds pictures to the frame / view on screen as reference images, centred on `at` (doc units; null = the
  // middle of the view), each one fitted into a third of the view. srcs: [{src: File | URL, alpha}].
  async function addRefs(srcs, at){
    if (!allowed("write")) return;
    if (!srcs.length || !refsAllowed() || !surfaceEl()) return;
    if (!S.on && !toggle(true)) return;
    finishEdit();
    if (S.kind === "video"){ const v = video(); if (v) vidPause(v); }  // they belong to the frame they were dropped on
    if (S.b3) S.b3.pauseAnim?.();
    leaveSheet();
    const aid = S.asset?.id, ctx = ctxNow(false, true);  // the frame / view they were dropped on, whatever happens meanwhile
    toast(srcs.length > 1 ? TH("ref.adding", { count: srcs.length }) : TH("ref.addingOne"), 8000);
    const made = [];
    for (const x of srcs){ try { made.push(await storeRef(x.src, x.alpha)); } catch (e){ console.warn(e); } }
    if (S.asset?.id !== aid || !surfaceEl() || !S.on) return;   // another file / the mode left meanwhile
    if (!made.length){ toast(TH("ref.unreadable")); return; }
    const g = geom(), vw = g.w / g.s, vh = g.h / g.s;
    let [cx, cy] = at || [(g.w / 2 - g.ox) / g.s, (g.h / 2 - g.oy) / g.s];
    const st = styleDoc("image"), its = [];
    for (const m of made){
      const f = Math.min(vw * 0.34 / m.w, vh * 0.34 / m.h), w = m.w * f, h = m.h * f;
      its.push(newItem("image", null, { shot: m.id, x: cx - w / 2, y: cy - h / 2, w, h, rot: 0, crop: null, iw: m.w, ih: m.h, border: st.border, borderColor: st.borderColor, shadow: st.shadow, opacity: st.opacity }));
      cx += 24 * k(); cy += 24 * k();
    }
    for (const it of its) it.data.ctx = ctx && typeof ctx === "object" ? structuredClone(ctx) : ctx;
    if (S.pinFocus && S.pinFocus !== S.editId){ S.pinFocus = null; renderPanel(); }   // (a note in edit mode stays picked: + adds these)
    if (!commit(its.map((it) => it.id), () => { for (const it of its) S.items.set(it.id, it); })) return;
    setTool("select");
    S.sel = new Set(its.map((it) => it.id));
    renderSel(); renderProps();
    toast(made.length < srcs.length ? TH("ref.addedSome", { count: made.length, total: srcs.length }) : made.length > 1 ? TH("ref.added", { count: made.length }) : TH("ref.addedOne"), 1600);
  }
  function pickRefs(at){
    if (!refsAllowed()) return;
    const inp = document.createElement("input");
    inp.type = "file"; inp.accept = "image/*"; inp.multiple = true;
    inp.onchange = () => { const fs = [...(inp.files || [])]; if (fs.length) addRefs(fs.map((f) => ({ src: f, alpha: refAlpha(f.type || f.name) })), at); };
    inp.click();
  }
  // The pictures selected in the library (the grid beside the lightbox: Tab) — the touch way to bring them in.
  function addSelectedRefs(){
    const list = host.selectedPictures?.() || [];
    if (!list.length){ toast(TH(host.toggleLibrary ? "ref.selectFirst" : "ref.nothingSelected")); return; }
    addRefs(list, null);
  }
  // A drag over the surface that may carry pictures: files from outside, or library files (the grid's drag).
  function refDrag(e){
    const t = e.dataTransfer?.types;
    return !!t && refsAllowed() && !!surfaceEl() && ([...t].includes("Files") || [...t].includes("application/x-sight-ids"));
  }
  // A drop becomes reference images only while annotating. Otherwise library files go to the host's comparison
  // stack (host.dropForCompare: the lightbox compares the open file with them) and nothing turns annotating on.
  function onRefDrop(e){
    if (!refDrag(e)) return;
    const files = [...(e.dataTransfer.files || [])].filter((f) => /^image\//.test(f.type) || REF_RE.test(f.name));
    let ids = [];
    if (!files.length){
      try { ids = JSON.parse(e.dataTransfer.getData("application/x-sight-ids") || "[]"); } catch {}
      if (!Array.isArray(ids)) ids = [];
    }
    // Folders in the same drop are sources (index.html capture-phase window handler). Do not
    // stopPropagation when a directory is present, so a mixed folder+pictures drop still adds them.
    let hasDir = false;
    for (const it of [...(e.dataTransfer.items || [])]){
      if (it.kind === "file" && it.webkitGetAsEntry?.()?.isDirectory){ hasDir = true; break; }
    }
    if (!S.on){
      if (ids.length && host.dropForCompare){ e.preventDefault(); if (!hasDir) e.stopPropagation(); host.dropForCompare(ids); return; }
      // Files from outside: with a host viewer (dropForCompare) the page's window drop handler already handed them to
      // the viewer (Compare / Sequence), so no "turn annotating on" hint; hosts without one (review page) keep it.
      if (files.length){ e.preventDefault(); if (!hasDir) e.stopPropagation(); if (!host.dropForCompare) toast(TH(can("write") ? "ref.turnOn" : "msg.notAllowed")); }
      return;
    }
    const srcs = files.length ? files.map((f) => ({ src: f, alpha: refAlpha(f.type || f.name) })) : ids.length ? host.pictureSources?.(ids) || [] : [];
    // Library files while annotating: the pictures become reference images; the rest (videos, or every file where the
    // host gives no picture sources: the compare) join the viewer's set / sequence / comparison (host.dropForCompare).
    // Only a drop that was all references undoes its drag's selection (nothing was compared).
    if (ids.length){
      const rest = host.pictureSources ? ids.filter((id) => !(host.pictureSources([id]) || []).length) : ids;
      e.preventDefault();
      if (!hasDir) e.stopPropagation();
      if (rest.length && host.dropForCompare) host.dropForCompare(rest);
      else host.refsDropped?.();
      if (srcs.length) addRefs(srcs, toDoc(e));
      return;
    }
    if (!srcs.length) return;  // a review file (.srev) and the like: the page's own drop handler takes it
    e.preventDefault();
    if (!hasDir) e.stopPropagation();
    addRefs(srcs, toDoc(e));
  }

  let suppressClick = false;
  function onDown(e){
    if (!S.on || !surfaceEl()) return;  // (a board switch nulls the surface while the listeners stay wired)
    // A board's rows are still loading: a stroke now would be wiped by load()'s S.items.clear().
    if (isBoard() && S.loading){ release(e); return; }
    // A second finger while a marquee runs: ignored (it would restart the box and steal the first finger's moves).
    if (S.drag?.marquee && S.drag.pid !== e.pointerId){ release(e); return; }
    // Another pointer during an Ctrl + right-drag: ignored too (it would drop the drag uncommitted).
    if (S.drag?.sizeOp && S.drag.sizeOp.pid !== e.pointerId){ release(e); return; }
    if (!e.altKey && e.target.closest?.(".an-stamp")) return;  // the frame stamp has its own drag
    if (e.target.closest?.(".scp")) return;  // the text plate (caption-plate.js) has its own gestures
    if (S.edit){ if (e.button === 0){ finishEdit(); release(e); } return; }
    if (S.pinEdit){
      // A press on the pin being numbered (a double-click) leaves the field open; elsewhere it sets the number,
      // and with the pin tool goes on to place the next pin.
      if (e.button !== 0) return;
      const [qx, qy] = toDoc(e);
      if (hitAt(qx, qy)?.id === S.pinEdit.it.id){ release(e); S.pinEdit.inp.focus(); return; }
      finishPinEdit();
      if (S.tool !== "pin"){ release(e); return; }
    }
    const pen = e.pointerType === "pen";
    S.lastPtr = e.pointerType;
    // Ctrl + right-drag: the tool's (or the selection's) size sideways, opacity up / down — ahead of the host's own
    // right-button meanings (the viewer's right-drag zoom, the 3D view's Ctrl + right-drag explode). Not Alt: Alt hands
    // the press to the viewer (altCam).
    if (e.button === 2 && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !S.region && startSizeOp(e)) return;
    const penEraser = pen && (e.buttons & 32 || e.button === 5);
    // The host's own control under the press (compare: a split under the finger, Alt+drag) — not while an area is
    // being picked, with the pen's eraser end, or Alt with the select tool (its duplicate-drag).
    if (!S.region && !penEraser && !(e.altKey && S.tool === "select") && host.passThrough?.(e)) return;
    if (altCam() && e.button === 0) return; // Alt held: the viewer's own press (orbit, scrub), not ours
    if (e.button !== 0 && !penEraser) return; // middle / right: the viewer's pan / zoom
    if (S.kind === "video"){ const v = video(); if (v) vidPause(v); }
    // A playing model stops too: a drawing belongs to the pose it is made at (ctx.anim).
    if (S.b3) S.b3.pauseAnim?.();
    const el = surfaceEl();
    const [x, y] = toDoc(e);
    const [sx, sy] = local(e);
    // Colour correction: Shift (or the bar's +) pressed inside an area adds the stroke to it, Ctrl (or −) cuts it out
    // of it, for as long as the drag goes on. Ctrl / − outside any area is the eraser, as with every tool.
    const gop = S.tool === "grade" && !penEraser && !S.region && !e.altKey ? (e.ctrlKey && !e.metaKey ? "sub" : e.shiftKey ? "add" : S.gradeOp || "") : "";
    const gTarget = gop ? gradeTargetAt(x, y, gop) : null;
    if (gTarget){ grab(e); beginGradePart(gTarget, gop, x, y); return; }
    // Ctrl held: the eraser for this stroke (the select tool keeps Ctrl+click for the selection).
    const tool = penEraser || gop === "sub" || (e.ctrlKey && !e.metaKey && S.tool !== "select" && !S.region) ? "eraser" : S.tool;

    if (S.region){
      grab(e);
      S.region.rect = [sx, sy, sx, sy];
      S.drag = { region: true };
      renderSel();
      return;
    }
    if (tool === "select"){
      const ci = cropItem();
      if (ci){
        const ch = cropAt(ci, sx, sy, x, y);
        if (ch){
          grab(e);
          const [nx, ny] = toImg(cropFrame(ci.data), x, y);
          S.drag = { crop: ch, id: ci.id, F: cropFrame(ci.data), c0: RC.imgCrop(ci.data).slice(), n0: [nx, ny], ids: [ci.id], src: new Map([[ci.id, snap(ci)]]), moved: false };
          return;
        }
        endCrop();  // a press elsewhere ends cropping and then does what it always does
      }
      const ctrl = e.ctrlKey || e.metaKey;
      // (a Ctrl-press is a selection toggle / box, never a handle drag: a small drawing or a line's ends are mostly handles)
      const h = S.sel.size && !(ctrl && !e.shiftKey) ? handleAt(sx, sy) : null;
      if (h){ grab(e); startHandleDrag(h, x, y, e); return; }
      const hit = hitAt(x, y);
      // Ctrl held = box-select mode, as in the library grid (index.html combineSelection): the drag draws a
      // marquee even over a drawing (Ctrl = toggle against the selection it started from, Ctrl+Shift = add); a
      // Ctrl-click without a drag toggles the drawing under it (onUp). In 3D it is the only way to box-select with
      // a mouse (plain empty space orbits), the Box button is touch's.
      if (ctrl && !e.altKey){
        grab(e);
        const [rx, ry] = rawLocal(e);
        S.drag = { marquee: [rx, ry, rx, ry], base: new Set(S.sel), toggle: !e.shiftKey, hit: hit?.id || null, boxed: false, pid: e.pointerId };
        renderSel(); renderProps();
        return;
      }
      if (hit){
        grab(e);
        if (e.shiftKey) S.sel.add(hit.id);  // Shift adds (Ctrl toggles: the box branch above), as in the grid
        else if (!S.sel.has(hit.id)){ S.sel.clear(); S.sel.add(hit.id); }
        if (baked(hit)){ renderSel(); renderProps(); return; }  // selected for Delete; not dragged
        if (e.altKey && S.sel.has(hit.id)) duplicateSelection(0, true);
        const ids = [...S.sel].filter((id) => editable(S.items.get(id)));
        S.drag = { move: true, x, y, ids, src: new Map(ids.map((id) => [id, snap(S.items.get(id))])), moved: false, hit: hit.id, plain: !(e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) };
        renderSel(); renderProps();
        return;
      }
      if (S.kind === "model3d" && !S.box3d){ // empty space in 3D: let the orbit controls have it
        if (S.sel.size){ S.sel.clear(); renderSel(); renderProps(); }
        return;
      }
      // Alt on empty space: the viewer's Alt-drag (scrub a video, pan a picture; with R held, turn it), as with the drawing
      // tools (altCam). Alt on a drawing keeps its duplicate-drag above; a marquee has no Alt meaning.
      if (e.altKey) return;
      grab(e);
      if (!e.shiftKey) S.sel.clear();  // Shift: the box adds (Ctrl took the branch above)
      const [rx, ry] = rawLocal(e);
      S.drag = { marquee: [rx, ry, rx, ry], base: new Set(S.sel), toggle: false, pid: e.pointerId };
      renderSel(); renderProps();
      return;
    }
    grab(e);
    if (S.sel.size){ S.sel.clear(); renderProps(); }
    // Shift+click: a straight line from this tool's last point (Photoshop). Nothing is drawn until the
    // pointer comes up still, so a move becomes the usual constrained drag from this press.
    if (e.shiftKey && !e.altKey && lineTool(tool)){
      S.drag = { shiftClick: true, tool, x, y, sx, sy };
      return;
    }
    beginMark(tool, x, y, sx, sy, e);
  }
  // The colour correction area a Shift / Ctrl press at (x, y) works on: a selected one under it first, else the top one.
  // An add may also start in one of its holes (to fill it back).
  function gradeTargetAt(x, y, op){
    const list = visibleDrawings().filter((g) => typeOf(g) === "grade" && editable(g) && !baked(g) && (hitTest(g, x, y, 2 * k()) || (op === "add" && RC.gradeInRings(g.data, x, y))));
    return list.find((g) => S.sel.has(g.id)) || list.sort((a, b) => b.z - a.z)[0] || null;
  }
  // Starts a part of an area (data.parts, FORMAT.md): drawn like a new area (the tool's lasso or brush) straight into
  // the area, so the screen shows the result live; onUp keeps it as one undo step, a click leaves the area as it was.
  function beginGradePart(target, op, x, y){
    const st = styleDoc("grade"), brush = st.mode === "brush";
    const part = { op, mode: brush ? "brush" : "lasso", ...(brush ? { size: r2(st.size) } : {}), pts: [r2(x), r2(y), 0.5] };
    const before = snap(target);
    target.data.parts = [...(Array.isArray(target.data.parts) ? target.data.parts : []), part];
    S.sel = new Set([target.id]);
    // (D.stroke is a stand-in that holds only the part: onMove adds points to it like to any stroke.)
    S.drag = { stroke: { id: target.id, data: part }, part: { target, before }, sm: [x, y], smooth: 0.5, start: [x, y], minStep: 0.75 * k(), toolName: "grade", press: [x, y] };
    renderItem(target); renderSel(); renderProps();
  }
  function finishGradePart(D){
    const { target, before } = D.part, part = D.stroke.data, d = part, np = d.pts.length / 3;
    let len = 0;
    for (let i = 3; i < d.pts.length; i += 3) len += hyp(d.pts[i] - d.pts[i - 3], d.pts[i + 1] - d.pts[i - 2]);
    let area = 0;
    for (let i = 0; i < np; i++){ const j = (i + 1) % np; area += d.pts[i * 3] * d.pts[j * 3 + 1] - d.pts[j * 3] * d.pts[i * 3 + 1]; }
    // The stroke is baked into the area's outline (new rings, RC.gradeBake on a grid of half a screen pixel); the
    // stroke itself is never stored. Then back to the state before the press, and the change as one commit (undo).
    const tiny = len / k() < 3 || (d.mode !== "brush" && (np < 3 || Math.abs(area) / 2 / (k() * k()) < 16));
    const res = tiny ? undefined : RC.gradeBake(target.data, 0.5 * k());
    S.items.set(target.id, structuredClone(before));
    if (res === undefined){
      // a click / a scribble with no inside (or no canvas to bake on): nothing changes, the area stays picked
      renderAll(); renderSel(); renderProps();
      return;
    }
    if (!res){  // everything cut away: the area goes
      commit([target.id], () => S.items.delete(target.id));
      S.sel.delete(target.id); renderSel(); renderProps();
      return;
    }
    const final = { ...structuredClone(before.data), mode: "lasso", pts: res.pts };
    delete final.size; delete final.parts; delete final.rings;
    if (res.rings.length > 1) final.rings = res.rings;
    commit([target.id], () => { S.items.get(target.id).data = final; });
    S.sel = new Set([target.id]); renderSel(); renderProps();
  }
  // Brush, pencil, marker, lasso, stroke arrows, line, arrow, eraser: Shift+click joins clicks.
  const lineTool = (t) => freehand(t) || t === "arrows" || t === "line" || t === "arrow" || t === "eraser";
  function beginMark(tool, x, y, sx, sy, e){
    const pen = e.pointerType === "pen";
    if (tool === "eraser"){
      S.drag = { eraser: true, before: new Map(), partial: S.styles.eraser.mode === "partial", toolName: tool };
      eraseAt(x, y);
      return;
    }
    // Drawing starts a new note: a note picked in the panel lets go (the media shows the new one). Not a note in edit
    // mode: what is drawn now joins it on a picture / 3D model (sheetAttach), on a video it is for its + block (editNote)
    // and the loose drawings show beside its own.
    if (S.pinFocus && S.pinFocus !== S.editId){ S.pinFocus = null; renderPanel(); if (isPic()) paintVisibility(); }   // (a picture: back to its main sheet)
    if (tool === "arrows"){
      // Arrows along a freehand stroke: drawn like a brush stroke, the arrows follow it (review-core arrowsPrims).
      const st = styleDoc(tool);
      const it = newItem("stroke", "arrows", { color: st.color, width: st.width, opacity: st.opacity, dash: st.dash, head1: st.head1, headSize: st.headSize, step: st.step, len: st.len, dir: st.dir, side: st.side, guide: st.guide !== false, pts: [r2(x), r2(y), 0.5] });
      S.items.set(it.id, it);
      S.drag = { stroke: it, sm: [x, y], smooth: 0.5, start: [x, y], minStep: 0.75 * k(), toolName: tool };
      renderAll();
      return;
    }
    if (tool === "grade"){
      // A colour correction area, drawn like a stroke: the lasso's outline or the brush's path (no pressure).
      // A click (no drag) inside an area picks it instead (onUp).
      const st = styleDoc(tool), brush = st.mode === "brush";
      const it = newItem("grade", null, { mode: brush ? "brush" : "lasso", ...(brush ? { size: r2(st.size) } : {}), feather: r2(st.feather || 0),
        hue: st.hue || 0, sat: st.sat || 0, bright: st.bright || 0, contrast: st.contrast || 0, pts: [r2(x), r2(y), 0.5] });
      S.items.set(it.id, it);
      S.drag = { stroke: it, sm: [x, y], smooth: 0.5, start: [x, y], minStep: 0.75 * k(), toolName: tool, grade: true, press: [x, y] };
      renderAll();
      return;
    }
    if (freehand(tool)){
      const st = styleDoc(tool);
      const p = pen ? clamp(e.pressure || 0.5, 0, 1) : 0.5;
      // The lasso: a brush stroke that closes and fills ("random" picks the pattern now; hatchWidth 0 = auto, not stored).
      const fillKeys = tool === "lasso" ? { close: true, pattern: st.pattern === "random" ? RANDOM_PATTERNS[Math.floor(Math.random() * RANDOM_PATTERNS.length)] : st.pattern, fill: st.fill, fillOpacity: st.fillOpacity, gap: st.gap,
        ...(st.hatchWidth > 0 ? { hatchWidth: st.hatchWidth } : {}) } : {};
      const it = newItem("stroke", tool === "lasso" ? "brush" : tool, { color: st.color, size: st.size, opacity: st.opacity, pressure: st.pressure !== false, pen, ...fillKeys, pts: [r2(x), r2(y), r2(p)] });
      S.items.set(it.id, it);
      S.drag = { stroke: it, sm: [x, y], smooth: st.smooth ?? 0, start: [x, y], minStep: 0.75 * k(), toolName: tool };
      renderAll();
      return;
    }
    if (tool === "line" || tool === "arrow"){
      const st = styleDoc(tool);
      const it = newItem("shape", tool, { color: st.color, width: st.width, opacity: st.opacity, dash: st.dash, head0: st.head0, head1: st.head1, body: st.body, headSize: st.headSize, pts: [x, y, x, y] });
      S.items.set(it.id, it);
      S.drag = { shape: it, x, y, toolName: tool };
      renderAll();
      return;
    }
    if (tool === "rect"){
      const st = styleDoc(tool);
      const it = newItem("shape", st.shape === "ellipse" ? "ellipse" : "rect", { color: st.color, strokeOn: st.strokeOn, width: st.width, dash: st.dash, fillOn: st.fillOn, fill: st.fill, fillOpacity: st.fillOpacity, radius: st.shape === "ellipse" ? 0 : st.radius || 0, opacity: st.opacity, x, y, w: 0, h: 0, rot: 0 });
      S.items.set(it.id, it);
      S.drag = { shape: it, x, y };
      renderAll();
      return;
    }
    if (tool === "text"){
      const hit = hitAt(x, y);
      if (hit && typeOf(hit) === "text" && editable(hit)){ release(e); editText(hit); return; }
      release(e);
      const st = styleDoc("text");
      const it = newItem("text", null, { ...st, text: "", x, y: y - st.size * 0.6, rot: 0 });
      editText(it, true);
      return;
    }
    if (tool === "image"){
      release(e);
      pickRefs([x, y]);
      return;
    }
    if (tool === "pin"){
      // A click: a circle here; a drag: a leader line from here, the circle where it is let go. The number is
      // typed after (editPin). A click on a pin (no drag) edits its number instead.
      const hit = hitAt(x, y);
      const st = styleDoc("pin");
      const it = newItem("pin", null, { color: st.color, size: st.size, x, y, label: nextPinNumber() });
      S.items.set(it.id, it);
      S.drag = { pin: it, x, y, sx, sy, hit: hit && typeOf(hit) === "pin" && editable(hit) ? hit : null, moved: false };
      renderAll();
      return;
    }
  }
  function grab(e){
    e.preventDefault();
    e.stopImmediatePropagation();
    suppressClick = true;
    try { surfaceEl().setPointerCapture(e.pointerId); } catch {}
  }
  function release(e){
    e.preventDefault();
    e.stopImmediatePropagation();
    suppressClick = true;
  }

  function onMove(e){
    if (!S.on) return;
    const el = surfaceEl();
    if (!el) return;
    const [sx, sy] = local(e);
    S.hover = [sx, sy];
    if (S.ctrlHeld !== e.ctrlKey && !S.drag) S.ctrlHeld = e.ctrlKey;
    if (!S.drag){ S.shiftHeld = e.shiftKey; S.metaHeld = e.metaKey; }
    const D = S.drag;
    if (!D){ updateCursor(sx, sy); renderSel(); return; }
    // Still a Shift+click until the pointer actually moves: then the usual drag from the press (H/V, square).
    if (D.shiftClick){
      if (hyp(sx - D.sx, sy - D.sy) < 4){ updateCursor(sx, sy); renderSel(); return; }
      beginMark(D.tool, D.x, D.y, D.sx, D.sy, e);
      if (!S.drag || S.drag.shiftClick) return;
      return onMove(e);
    }
    e.preventDefault();
    if (D.sizeOp){ moveSizeOp(D, e); return; }
    if (D.region){ S.region.rect[2] = sx; S.region.rect[3] = sy; renderSel(); return; }
    const [x, y] = toDoc(e);
    if (D.stroke){
      const it = D.stroke, d = it.data;
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      if (e.shiftKey && !D.part){  // (an area's part: Shift is "add", held all through the drag)
        // Shift: straight stroke from where it started, horizontal or vertical.
        const [ex, ey] = snapAngle(D.start[0], D.start[1], x, y);
        const n = Math.max(2, Math.ceil(hyp(ex - D.start[0], ey - D.start[1]) / Math.max(D.minStep * 4, (d.size || d.width * 2 || 24 * k()) / 3)));
        d.pts = [];
        for (let i = 0; i <= n; i++) d.pts.push(r2(D.start[0] + (ex - D.start[0]) * i / n), r2(D.start[1] + (ey - D.start[1]) * i / n), 1);
        D.straight = true;
      } else {
        if (D.straight){ d.pts = d.pts.slice(0, 3); D.sm = D.start.slice(); D.straight = false; }
        for (const ce of evs.length ? evs : [e]){
          const [cx, cy] = toDoc(ce);
          const a = 1 - D.smooth * 0.82;
          D.sm = [D.sm[0] + (cx - D.sm[0]) * a, D.sm[1] + (cy - D.sm[1]) * a];
          const n = d.pts.length;
          if (hyp(D.sm[0] - d.pts[n - 3], D.sm[1] - d.pts[n - 2]) < D.minStep) continue;
          const p = d.pen ? clamp(ce.pressure || 0, 0, 1) : 0.5;
          d.pts.push(r2(D.sm[0]), r2(D.sm[1]), r2(p));
        }
        D.last = [x, y, d.pen ? clamp(e.pressure || 0, 0, 1) : 0.5];
      }
      renderItem(D.part ? D.part.target : it);
      renderSel();  // the brush circle follows the pointer while the stroke is drawn
      return;
    }
    if (D.shape){
      const it = D.shape, d = it.data, t = typeOf(it);
      if (t === "line" || t === "arrow"){
        const [ex, ey] = e.shiftKey ? snapAngle(D.x, D.y, x, y) : [x, y];
        d.pts = [D.x, D.y, ex, ey];
      } else {
        let w = x - D.x, h = y - D.y;
        if (e.shiftKey){ const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
        d.x = D.x; d.y = D.y; d.w = w; d.h = h;
      }
      renderItem(it);
      return;
    }
    if (D.pin){
      const d = D.pin.data;
      if (!D.moved && hyp(sx - D.sx, sy - D.sy) < 6) return;
      D.moved = true;
      const [ex, ey] = e.shiftKey ? snapAngle(D.x, D.y, x, y) : [x, y];
      d.ax = D.x; d.ay = D.y; d.x = ex; d.y = ey;
      renderItem(D.pin);
      return;
    }
    if (D.eraser){ eraseAt(x, y); renderSel(); return; }
    if (D.marquee){
      if (D.pid !== e.pointerId) return;
      const [rx, ry] = rawLocal(e);  // (screen px: the box stays upright on screen whatever the picture's turn)
      if (!D.boxed && hyp(rx - D.marquee[0], ry - D.marquee[1]) <= 4) return;  // a click so far (onUp)
      D.boxed = true;
      D.marquee[2] = rx; D.marquee[3] = ry;
      const q = boxQuad(D.marquee).map(([qx, qy]) => toDocS(qx, qy));  // the box in doc units (a turned quad)
      // A colour correction area only when the box holds all of it (a box round marks inside a big area leaves it out).
      const inBox = new Set(visibleDrawings().filter((it) => { const b = boundsOf(it); return typeOf(it) === "grade" ? [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].every(([px, py]) => inQuad(px, py, q)) : boxMeetsQuad(b, q); }).map((it) => it.id));
      S.sel = new Set(D.base);
      for (const id of inBox){ if (D.toggle && D.base.has(id)) S.sel.delete(id); else S.sel.add(id); }
      renderSel();
      return;
    }
    if (D.move){
      let dx = x - D.x, dy = y - D.y;
      if (e.shiftKey){ if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      if (!D.moved && hyp(dx, dy) / k() < 2) return;
      D.moved = true;
      for (const id of D.ids){
        const it = S.items.get(id), src = D.src.get(id);
        if (it && src) transformItem(it, src, (px, py) => [px + dx, py + dy]);
        renderItem(it);
      }
      renderSel();
      return;
    }
    if (D.crop){ cropDrag(D, x, y); return; }
    if (D.handle){ dragHandle(D, x, y, e); return; }
  }
  const toDocS = (sx, sy) => { const g = geom(); return [(sx - g.ox) / g.s, (sy - g.oy) / g.s]; };

  function onUp(e){
    const D = S.drag;
    if (!D) return;
    if (D.marquee && D.pid !== e.pointerId) return;  // another finger lifting: the box goes on
    if (D.sizeOp && D.sizeOp.pid !== e.pointerId) return;  // the same for an Ctrl + right-drag
    S.drag = null;
    // (Ctrl / Shift released during the drag were not followed: the cursor / brush sign catch up now.)
    if (e.pointerType === "mouse"){ S.ctrlHeld = e.ctrlKey; S.shiftHeld = e.shiftKey; S.metaHeld = e.metaKey; if (S.hover) updateCursor(...S.hover); }
    try { surfaceEl()?.releasePointerCapture(e.pointerId); } catch {}
    if (D.shiftClick){
      if (e.type === "pointercancel" || e.type === "lostpointercapture") return;
      const tool = D.tool, x = D.x, y = D.y, a = S.anchors[tool];
      // Screen pixels, same 3 px as a kept stroke: a zoomed-in click is a small document distance.
      if (a && hyp(x - a[0], y - a[1]) / k() >= 3) commitShiftLine(tool, a, [x, y]);
      else if (freehand(tool) || tool === "eraser"){
        beginMark(tool, x, y, D.sx, D.sy, e);
        if (S.drag) onUp({ pointerId: e.pointerId, type: "pointerup", clientX: e.clientX, clientY: e.clientY });
      }
      S.anchors[tool] = [x, y];
      renderSel();
      return;
    }
    if (D.sizeOp){ endSizeOp(D, e.type === "pointercancel" || e.type === "lostpointercapture"); return; }
    if (D.region){ finishRegion(); return; }
    if (D.stroke){
      const it = D.stroke;
      if (D.last && !D.straight){
        const d = it.data, n = d.pts.length;
        if (hyp(D.last[0] - d.pts[n - 3], D.last[1] - d.pts[n - 2]) > 0.01) d.pts.push(r2(D.last[0]), r2(D.last[1]), r2(D.last[2]));
      }
      if (D.part){ finishGradePart(D); return; }  // (it is a stand-in: the area itself stays)
      S.items.delete(it.id);
      const dEnd = it.data, nEnd = dEnd.pts.length;
      const end = nEnd >= 3 ? [dEnd.pts[nEnd - 3], dEnd.pts[nEnd - 2]] : null;
      if (D.grade){
        // A colour correction area: a click picks the area under it (else nothing); a lasso needs a real outline.
        const d = it.data, np = d.pts.length / 3;
        let len = 0;
        for (let i = 3; i < d.pts.length; i += 3) len += hyp(d.pts[i] - d.pts[i - 3], d.pts[i + 1] - d.pts[i - 2]);
        const b = boundsOf(it), small = Math.max(b[2] - b[0], b[3] - b[1]) / k();
        let area = 0;  // (shoelace: a Shift-straight lasso has none)
        for (let i = 0; i < np; i++){ const j = (i + 1) % np; area += d.pts[i * 3] * d.pts[j * 3 + 1] - d.pts[j * 3] * d.pts[i * 3 + 1]; }
        if (len / k() < 3 || (d.mode !== "brush" && (np < 3 || small < 4 || Math.abs(area) / 2 / (k() * k()) < 16))){
          renderAll();
          const hit = len / k() < 3 ? visibleDrawings().filter((g) => typeOf(g) === "grade").sort((a, b2) => b2.z - a.z).find((g) => hitTest(g, D.press[0], D.press[1], 4 * k())) : null;
          if (hit){ S.sel = new Set([hit.id]); renderSel(); renderProps(); }
          return;
        }
        commit([it.id], () => S.items.set(it.id, it));
        // The new area stays selected: the bar shows its correction to tune at once.
        S.sel = new Set([it.id]); renderSel(); renderProps();
        return;
      }
      if (typeOf(it) === "arrows"){
        // An arrows stroke needs some length (a click would leave a dot with no arrows).
        let len = 0;
        const d = it.data;
        for (let i = 3; i < d.pts.length; i += 3) len += hyp(d.pts[i] - d.pts[i - 3], d.pts[i + 1] - d.pts[i - 2]);
        if (len / k() < 3){ renderAll(); if (D.toolName && end) S.anchors[D.toolName] = end; return; }
      }
      commit([it.id], () => S.items.set(it.id, it));
      if (D.toolName && end) S.anchors[D.toolName] = end;
      return;
    }
    if (D.shape){
      const it = D.shape, d = it.data, t = typeOf(it);
      S.items.delete(it.id);
      const tiny = t === "line" || t === "arrow" ? hyp(d.pts[2] - d.pts[0], d.pts[3] - d.pts[1]) / k() < 3 : Math.abs(d.w) / k() < 3 && Math.abs(d.h) / k() < 3;
      // A click leaves no mark, but it is still this tool's point: the next Shift+click starts here.
      if (tiny){
        if ((t === "line" || t === "arrow") && D.toolName && d.pts?.length >= 2)
          S.anchors[D.toolName] = d.pts.length >= 4 ? [d.pts[2], d.pts[3]] : [d.pts[0], d.pts[1]];
        renderAll();
        return;
      }
      if (t === "rect" || t === "ellipse"){ if (d.w < 0){ d.x += d.w; d.w = -d.w; } if (d.h < 0){ d.y += d.h; d.h = -d.h; } }
      commit([it.id], () => S.items.set(it.id, it));
      if ((t === "line" || t === "arrow") && D.toolName) S.anchors[D.toolName] = [d.pts[2], d.pts[3]];
      return;
    }
    if (D.pin){
      const it = D.pin, d = it.data;
      const click = !D.moved || hyp(d.x - D.x, d.y - D.y) <= d.size / 2;  // no line: a circle where it was pressed
      if (click){ delete d.ax; delete d.ay; d.x = D.x; d.y = D.y; }
      if (click && D.hit){ S.items.delete(it.id); renderAll(); editPin(D.hit, false); return; }
      renderItem(it);
      editPin(it, true);
      return;
    }
    if (D.eraser){
      finishEraser(D);
      if (e.clientX != null && surfaceEl()){ const [x, y] = toDoc(e); S.anchors.eraser = [x, y]; }
      return;
    }
    if (D.marquee){
      if (e.type === "pointercancel" || e.type === "lostpointercapture"){ /* the pointer was taken: not a click */ }
      else if (!D.boxed && D.hit){ if (D.toggle && S.sel.has(D.hit)) S.sel.delete(D.hit); else S.sel.add(D.hit); }  // Ctrl(+Shift)-click
      // A click on empty space in 3D is still the viewer's mesh pick / clear (the press never reached it):
      // Ctrl = pick, anything else only clears (as the viewer's own pointerup).
      else if (!D.boxed && S.kind === "model3d") S.b3?.pickMesh?.(e.clientX, e.clientY, !!D.toggle);
      renderSel(); renderProps(); return;
    }
    if (D.move || D.handle || D.crop){
      if (!D.moved){
        if (D.move && D.plain && S.sel.size > 1){ S.sel = new Set([D.hit]); renderProps(); }
        renderSel();
        return;
      }
      if (!allowed("write")){ revertDrag(D); return; }
      const ids = D.ids;
      const after = new Map(ids.map((id) => [id, snap(S.items.get(id))]));
      S.undo.push({ before: D.src, after, at: performance.now() });
      S.redo.length = 0;
      for (const id of ids) serverUpdate(id);
      afterChange();
    }
  }

  // ---- Ctrl + right-drag: size / opacity ---------------------------------------------------------
  // The same gesture as the drawing canvas's press-and-hold drag (review-draw.js), maths shared in RC.sizeOpDrag:
  // sideways the size / width as a ratio of what it had (right = bigger), up / down the opacity (up = more
  // solid), one axis per drag. A drawing tool changes its style (the props bar follows on release); the select
  // tool changes the selection (one undo step). A circle at the press shows the size and opacity.
  // The size descriptor (Size / Width, its range in screen px) of a tool / an item type, or null.
  const sizeProp = (type) => (PROPS[type] || []).find((p) => p.t === "num" && (p.k === "size" || p.k === "width")) || null;
  const hasOpacity = (type) => !!PROPS[type]?.some((p) => p.k === "opacity");
  function startSizeOp(e){
    const t = S.tool, [sx, sy] = local(e);
    const G = { axis: null, x: e.clientX, y: e.clientY, at: [sx, sy], pid: e.pointerId };
    if (t !== "select"){
      const sp = sizeProp(t), st = S.styles[t];
      if (!sp || !st) return false;
      Object.assign(G, { tool: t, key: sp.k, min: sp.min, max: sp.max, s0: st[sp.k], o0: st.opacity, op: hasOpacity(t) });
      grab(e);
      S.drag = { sizeOp: G };
    } else {
      const ids = editSel().map((it) => it.id).filter((id) => { const ty = propType(S.items.get(id)); return sizeProp(ty) || hasOpacity(ty); });
      if (!ids.length) return false;
      G.op = ids.some((id) => hasOpacity(propType(S.items.get(id))));
      grab(e);
      S.drag = { sizeOp: G, ids, src: new Map(ids.map((id) => [id, snap(S.items.get(id))])), moved: false };
    }
    suppressClick = false;  // (grab's flag: a right press brings no click to eat, the next left click would go)
    renderSel();
    return true;
  }
  function moveSizeOp(D, e){
    const G = D.sizeOp;
    if (e.pointerId !== G.pid) return;  // another pointer (a finger, the pen) does not steer it
    const r = surfaceEl().getBoundingClientRect();
    const m = RC.sizeOpDrag(G, e.clientX - G.x, e.clientY - G.y, r.width, r.height);
    if (!m) return;
    if (G.tool){
      const st = S.styles[G.tool];
      if (m.f) st[G.key] = Math.round(clamp(G.s0 * m.f, G.min, G.max) * 10) / 10;
      else if (G.op) st.opacity = RC.opAfter(G.o0, m.dOp);
    } else {
      const kk = k();
      for (const id of D.ids){
        const it = S.items.get(id), src = D.src.get(id);
        if (!it || !src) continue;
        const ty = propType(it), sp = sizeProp(ty), b = src.data, d = it.data;
        if (m.f && sp && typeof b[sp.k] === "number" && b[sp.k] > 0){
          // (the range widened to the value it had: one already outside the props bar's px range at this zoom
          // must not jump to its edge)
          d[sp.k] = clamp(b[sp.k] * m.f, Math.min(b[sp.k], sp.min * kk), Math.max(b[sp.k], sp.max * kk));
          const g = d[sp.k] / b[sp.k];
          // (A lasso's fill — gap, hatchWidth — does not follow the outline: old data without a gap keeps its look by
          // having the size-derived gap written down first.)
          if (RC.isFillStroke(b)){ if (!(Number(b.gap) > 0)) d.gap = RC.hatchMetrics(b).gap0; }
          else for (const x of ["gap", "step", "len", "hatchWidth"]) if (typeof b[x] === "number") d[x] = b[x] * g;  // lengths that follow the width
        }
        if (m.dOp != null && hasOpacity(ty)) d.opacity = RC.opAfter(b.opacity, m.dOp);
        renderItem(it);
      }
      D.moved = true;
    }
    renderSel();
  }
  function endSizeOp(D, cancel){
    const G = D.sizeOp;
    if (G.tool){
      const st = S.styles[G.tool];
      if (cancel){ st[G.key] = G.s0; if (G.o0 !== undefined) st.opacity = G.o0; }
      else saveStyles();
    } else if (cancel || !D.moved || !allowed("write")){
      for (const [id, src] of D.src) if (src && S.items.has(id)){ S.items.set(id, structuredClone(src)); renderItem(S.items.get(id)); }
    } else {
      const ids = D.ids.filter((id) => S.items.has(id));
      const after = new Map(ids.map((id) => [id, snap(S.items.get(id))]));
      S.undo.push({ before: new Map(ids.map((id) => [id, D.src.get(id)])), after, at: performance.now() });
      S.redo.length = 0;
      for (const id of ids) serverUpdate(id);
      afterChange();
    }
    renderSel(); renderProps();
  }
  // The circle (the size, filled at the opacity) and value at the press of an Ctrl + right-drag.
  function sizeOpSvg(D){
    const G = D.sizeOp;
    let size, op, color;
    if (G.tool){
      const st = S.styles[G.tool];
      size = st[G.key]; op = G.op ? st.opacity ?? 1 : null; color = G.tool === "eraser" ? "none" : st.color || "#fff";
    } else {
      const it = S.items.get(D.ids[0]);
      if (!it) return "";
      const sp = sizeProp(propType(it)), d = it.data;
      size = sp && typeof d[sp.k] === "number" ? d[sp.k] / k() : null; op = hasOpacity(propType(it)) ? d.opacity ?? 1 : null; color = d.color || "#fff";
    }
    const [cx, cy] = G.at, r = Math.max(1, (size || 0) / 2);
    const label = [size != null ? fmtNum({ unit: "px" }, size) + " px" : "", op != null ? Math.round(op * 100) + " %" : ""].filter(Boolean).join(" · ");
    let h = "";
    if (size != null) h += `<circle class="an-cursor" cx="${r2(cx)}" cy="${r2(cy)}" r="${r2(r)}" style="fill:${esc(color)};fill-opacity:${op ?? 1}"${G.tool === "eraser" ? ` stroke-dasharray="3 2"` : ""}/>`;
    return h + `<text class="an-regionlbl" x="${r2(cx)}" y="${r2(cy + r + 16)}" text-anchor="middle">${esc(label)}</text>`;
  }

  // A move / handle / crop drag that may not be saved: the drawings as they were.
  function revertDrag(D){
    for (const [id, src] of D.src) if (src) S.items.set(id, structuredClone(src));
    renderAll(); renderSel(); renderProps();
  }
  // A second finger came down (the board's pinch / pan, canvas.js): the stroke / shape / move the first finger began
  // is dropped (an eraser pass keeps what it erased), so a pinch never leaves a mark.
  function abortGesture(){
    const D = S.drag;
    if (!D) return;
    if (D.eraser){ onUp({ pointerId: -1 }); return; }
    S.drag = null;
    if (D.sizeOp){ endSizeOp(D, true); return; }
    if (D.part) S.items.set(D.part.target.id, structuredClone(D.part.before));  // an area's part: the area as it was
    else if (D.stroke || D.shape || D.pin) S.items.delete((D.stroke || D.shape || D.pin).id);
    else if (D.src) for (const [id, src] of D.src) if (src) S.items.set(id, structuredClone(src));
    renderAll();
    renderSel(); renderProps();
  }

  // Shift while dragging: horizontal or vertical (a stroke, a line, an arrow, a pin leader). Shift+click, with no
  // move, draws a straight line from this tool's last point instead (commitShiftLine).
  const snapAngle = RC.snapHV;
  function finishEraser(D){
    if (!D?.before?.size) return;
    // Items were already changed live: refused, they come back as they were.
    if (!allowed("write")){
      for (const [id, b] of D.before){ if (b) S.items.set(id, structuredClone(b)); else S.items.delete(id); }
      afterChange();
      return;
    }
    const after = new Map([...D.before.keys()].map((id) => [id, snap(S.items.get(id))]));
    // Items were already changed live; record the step and persist.
    S.undo.push({ before: D.before, after, at: performance.now() });
    S.redo.length = 0;
    for (const [id, b] of D.before) persist(id, b, after.get(id));
    afterChange();
  }
  // A straight mark from the previous point of this tool to this click.
  function commitShiftLine(tool, a, b){
    const [x0, y0] = a, [x1, y1] = b;
    if (tool === "eraser"){
      const rad = Math.max(S.styles.eraser.size / 2 * k(), 0.5);
      const n = Math.max(1, Math.ceil(hyp(x1 - x0, y1 - y0) / (rad * 0.5)));
      S.drag = { eraser: true, before: new Map(), partial: S.styles.eraser.mode === "partial", toolName: "eraser" };
      for (let i = 0; i <= n; i++) eraseAt(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n);
      const D = S.drag;
      S.drag = null;
      finishEraser(D);
      return;
    }
    if (hyp(x1 - x0, y1 - y0) / k() < 3) return;
    leaveSheet();
    if (tool === "line" || tool === "arrow"){
      const st = styleDoc(tool);
      const it = newItem("shape", tool, { color: st.color, width: st.width, opacity: st.opacity, dash: st.dash, head0: st.head0, head1: st.head1, body: st.body, headSize: st.headSize, pts: [x0, y0, x1, y1] });
      commit([it.id], () => S.items.set(it.id, it));
      return;
    }
    const st = styleDoc(tool);
    const step = Math.max(0.75 * k() * 4, ((st.size || st.width * 2) || 4) / 3);
    const n = Math.max(1, Math.ceil(hyp(x1 - x0, y1 - y0) / step));
    const pts = [];
    for (let i = 0; i <= n; i++) pts.push(r2(x0 + (x1 - x0) * i / n), r2(y0 + (y1 - y0) * i / n), 1);
    if (tool === "arrows"){
      const it = newItem("stroke", "arrows", { color: st.color, width: st.width, opacity: st.opacity, dash: st.dash, head1: st.head1, headSize: st.headSize, step: st.step, len: st.len, dir: st.dir, side: st.side, guide: st.guide !== false, pts });
      commit([it.id], () => S.items.set(it.id, it));
      return;
    }
    const fillKeys = tool === "lasso" ? { close: true, pattern: st.pattern === "random" ? RANDOM_PATTERNS[Math.floor(Math.random() * RANDOM_PATTERNS.length)] : st.pattern, fill: st.fill, fillOpacity: st.fillOpacity, gap: st.gap,
      ...(st.hatchWidth > 0 ? { hatchWidth: st.hatchWidth } : {}) } : {};
    const it = newItem("stroke", tool === "lasso" ? "brush" : tool, { color: st.color, size: st.size, opacity: st.opacity, pressure: st.pressure !== false, pen: false, ...fillKeys, pts });
    commit([it.id], () => S.items.set(it.id, it));
  }


  // A drawing's elements off the layer at once (its outline and, for a colour correction area, its correction).
  function dropEls(id){
    S.layer?.els.get(id)?.remove(); S.layer?.els.delete(id);
    S.layer?.gr.get(id)?.remove(); S.layer?.gr.delete(id);
  }
  function eraseAt(x, y){
    const D = S.drag, rad = S.styles.eraser.size / 2 * k();
    for (const it of visibleDrawings()){
      if (!hitTest(it, x, y, rad)) continue;
      const t = typeOf(it);
      // A colour correction area goes only when the eraser touches its edge: erasing a mark inside it keeps it.
      if (t === "grade" && !RC.gradeEdgeAny(it.data, x, y, rad)) continue;
      // A baked drawing is removed whole (a deletion) but never cut into pieces (an edit).
      if (D.partial && STROKE_TOOLS.has(t) && !baked(it)){
        const pts = it.data.pts, keep = [];
        let cur = [], cut = false;
        for (let i = 0; i < pts.length; i += 3){
          if (hyp(pts[i] - x, pts[i + 1] - y) <= rad + (it.data.size || it.data.width || 0) * 0.25){ if (cur.length) keep.push(cur); cur = []; cut = true; }
          else cur.push(pts[i], pts[i + 1], pts[i + 2]);
        }
        if (!cut) continue;  // (within reach as a whole — the arrows, the fill — but no point of the stroke was hit)
        // A cut lasso is open (its pieces lose the fill); its first and last runs met at the seam — one piece.
        if (it.data.close){
          if (keep.length && cur.length && keep[0][0] === pts[0] && keep[0][1] === pts[1]) keep[0] = cur.concat(keep[0]);
          else if (cur.length) keep.push(cur);
        } else if (cur.length) keep.push(cur);
        if (!D.before.has(it.id)) D.before.set(it.id, snap(it));
        if (it.data.close) it.data.close = false;
        if (!keep.length){ S.items.delete(it.id); dropEls(it.id); continue; }
        it.data.pts = keep[0];
        renderItem(it);
        for (const piece of keep.slice(1)){
          const n = { ...structuredClone(it), id: uid(), z: nextZ() };
          n.data.pts = piece;
          S.items.set(n.id, n);
          D.before.set(n.id, null);
          renderItem(n);
          S.layer?.doc.appendChild(S.layer.els.get(n.id));
        }
      } else {
        if (!D.before.has(it.id)) D.before.set(it.id, snap(it));
        S.items.delete(it.id);
        dropEls(it.id);
      }
    }
  }

  // Scale / rotate / line-end handles: review-core xfStart / xfDrag (shared with the HTML page's
  // and the phone app's drawing canvas). The rotate handle follows the pointer out from the pivot.
  function startHandleDrag(h, x, y, e){
    const list = editSel(), ids = list.map((it) => it.id);
    S.drag = { handle: h, xf: RC.xfStart(h, list, x, y), ids, src: new Map(ids.map((id) => [id, snap(S.items.get(id))])), moved: false };
  }
  function dragHandle(D, x, y, e){
    // (as a move: under 2 screen px is a click, not a drag — a pin's handle would otherwise make a stub line)
    if (!D.moved && hyp(x - D.xf.x, y - D.xf.y) / k() < 2) return;
    D.moved = true;
    RC.xfDrag(D.xf, x, y, { shift: e.shiftKey, alt: e.altKey });
    for (const it of D.xf.items) renderItem(it);
    renderSel();
  }

  function updateCursor(sx, sy){
    const el = surfaceEl();
    if (!el) return;
    let c = "crosshair";
    if (altCam()) c = "";
    else if (S.region) c = "crosshair";
    else if (S.tool === "select" && cropItem()){
      const [x, y] = toDocS(sx, sy), ch = cropAt(cropItem(), sx, sy, x, y);
      c = ch === "pan" ? "grab" : ch ? RC.XF_CURSOR[ch] : "default";
    } else if (S.tool === "select"){
      const h = S.sel.size ? handleAt(sx, sy) : null;
      if (h) c = RC.XF_CURSOR[h];
      else {
        const [x, y] = toDocS(sx, sy);
        c = S.ctrlHeld ? "default" : hitAt(x, y) ? "move" : S.kind === "model3d" && !S.box3d ? "" : "default";
      }
    } else if (freehand(effTool()) || effTool() === "eraser" || (effTool() === "grade" && S.styles.grade.mode === "brush")) c = "none";
    else if (S.tool === "grade"){
      // The lasso (with + / − while a press adds to / cuts from the area under it); a plain hover over an area: a
      // click picks it.
      const [x, y] = toDocS(sx, sy), op = gradeOpNow();
      c = !op && !S.ctrlHeld && !S.shiftHeld && !S.gradeOp && visibleDrawings().some((g) => typeOf(g) === "grade" && hitTest(g, x, y, 4 * k())) ? "pointer" : lassoCursor(op);
    }
    else if (S.tool === "text") c = "text";
    else if (S.tool === "image") c = "copy";
    // The "tool" layer (cursors.js): a running view gesture (pan / zoom / turn) still shows its own cursor over it.
    setCursor(el, "tool", c || null);
  }
  // The tool a press would use now: Ctrl held turns any drawing tool into the eraser.
  // (Not with the colour correction tool over an area, or while a part of one is drawn: Ctrl there cuts the area.)
  const effTool = () => {
    if (S.drag?.part) return S.tool;
    if (S.tool === "grade" && !S.region && ((S.ctrlHeld && !S.metaHeld) || (S.gradeOp === "sub" && !S.shiftHeld))){
      if (S.hover && gradeTargetAt(...toDocS(...S.hover))) return S.tool;
      return "eraser";
    }
    return S.ctrlHeld && !S.metaHeld && S.tool !== "select" && !S.region ? "eraser" : S.tool;
  };
  // What a colour correction press at the pointer would do to an area: "add" / "sub" (Shift / Ctrl or the bar's + / −,
  // over an area: as onDown), or "" (a new area; Ctrl / − outside every area is the eraser). While a part is drawn: its op.
  function gradeOpNow(){
    if (S.drag?.part) return S.drag.stroke.data.op || "";
    if (S.tool !== "grade" || S.region || !S.hover || altCam() || S.drag) return "";
    const op = S.ctrlHeld && !S.metaHeld ? "sub" : S.shiftHeld ? "add" : S.gradeOp || "";
    return op && gradeTargetAt(...toDocS(...S.hover), op) ? op : "";
  }
  // The colour correction lasso cursor (white over black, hotspot at the tail's tip), with a + / − badge.
  const LASSO_CUR = {};
  function lassoCursor(op){
    if (LASSO_CUR[op]) return LASSO_CUR[op];
    const d = "M5.6 11.2A8.5 5.5 0 1 1 8.8 13.3M8.8 13.3C7 15 9 16.5 7 18S3.5 20.5 2 22" + (op === "add" ? "M16.5 19h6M19.5 16v6" : op === "sub" ? "M16.5 19h6" : "");
    const svg = `<svg xmlns="${SVGNS}" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="${d}" stroke="#000" stroke-width="3.6"/><path d="${d}" stroke="#fff" stroke-width="1.6"/></svg>`;
    return (LASSO_CUR[op] = `url("data:image/svg+xml,${encodeURIComponent(svg)}") 2 22, crosshair`);
  }
  function ctrlChanged(on){
    if (S.ctrlHeld === on) return;
    S.ctrlHeld = on;
    if (S.on && S.hover && !S.drag){ updateCursor(...S.hover); renderSel(); }
  }
  // Shift held: the colour correction tool's add (its cursor shows it before the press).
  function shiftChanged(on){
    if (!!S.shiftHeld === on) return;
    S.shiftHeld = on;
    if (S.on && S.hover && !S.drag){ updateCursor(...S.hover); renderSel(); }
  }
  // Alt held over a drawing tool (altCam): the press goes to the viewer (orbit, video scrub on the picture)
  // and the bar and notes panel let the pointer through, so the camera / picture moves without switching
  // to the select tool. Select keeps Alt for its duplicate-drag. A state flag, like Ctrl above.
  const altCam = () => !!S.altHeld && S.on && S.tool !== "select" && !S.region;
  function paintAlt(){
    S.light?.classList.toggle("an-alt", altCam());
    if (S.on && S.hover && !S.drag) updateCursor(...S.hover);
    if (S.on && S.hover) renderSel();  // the brush circle shows or goes with Alt
  }
  function altChanged(on){
    if (!!S.altHeld === on) return;
    S.altHeld = on;
    paintAlt();
  }
  // (Ctrl / Shift: not during a drag — onMove leaves S.ctrlHeld alone then too, the press already decided.)
  const modKey = (e, on) => {
    if (e.key === "Alt") altChanged(on);
    else if (S.drag) return;
    else if (e.key === "Control") ctrlChanged(on);
    else if (e.key === "Shift") shiftChanged(on);
  };
  document.addEventListener("keydown", (e) => modKey(e, true), true);
  document.addEventListener("keyup", (e) => modKey(e, false), true);
  window.addEventListener("blur", () => { ctrlChanged(false); shiftChanged(false); altChanged(false); });

  // ---- text editing ---------------------------------------------------------------------------
  function editText(it, isNew){
    finishEdit();
    const el = surfaceEl();
    if (!el) return;
    const ta = document.createElement("textarea");
    ta.className = "an-textedit";
    ta.spellcheck = false;
    ta.value = it.data.text || "";
    // In the layer, so it turns / mirrors with the picture.
    (S.b2 && S.layer ? S.layer.root : el).appendChild(ta);
    ta.style.pointerEvents = "auto";
    S.edit = { it, ta, isNew, before: isNew ? null : snap(it) };
    if (!isNew){ S.items.set(it.id, it); S.layer?.els.get(it.id)?.setAttribute("opacity", "0"); }
    const place = () => {
      const d = it.data, g = geom(), L = textLayout({ ...d, text: ta.value || " " });
      const [sx, sy] = toScreen(d.x, d.y);
      const fs = d.size * g.s;
      Object.assign(ta.style, {
        left: sx + "px", top: sy + "px", width: Math.max(fs * 2, L.w * g.s + fs) + "px", height: (L.h * g.s + 4) + "px",
        font: `${d.italic ? "italic " : ""}${d.bold ? 700 : 400} ${fs}px/${1.25} ${fontStack(d.font)}`,
        color: d.color, textAlign: d.align || "left", textDecoration: d.underline ? "underline" : "none",
        transform: d.rot ? `rotate(${d.rot}deg)` : "", transformOrigin: "0 0",
        background: d.bgOn ? hexA(d.bg, d.bgOpacity ?? 0.6) : "rgb(0 0 0 / .25)",
        WebkitTextStroke: d.outline ? `${d.outline * g.s}px ${d.outlineColor}` : "",
      });
    };
    S.edit.place = place;
    place();
    ta.addEventListener("input", () => { it.data.text = ta.value; place(); });
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (hotkey(e, "Escape") || hotkey(e, "Ctrl+Enter")){ e.preventDefault(); finishEdit(); }
    });
    ta.addEventListener("blur", (e) => {
      // Styling the text from the props bar keeps the editor open (focus comes back to it).
      if (e.relatedTarget && S.bar?.contains(e.relatedTarget)) return;
      setTimeout(() => { if (S.edit?.ta === ta && document.activeElement !== ta && !S.bar?.contains(document.activeElement)) finishEdit(); }, 0);
    });
    ta.addEventListener("pointerdown", (e) => e.stopPropagation());
    // Focus at once: keys typed before the next frame would otherwise hit the tool shortcuts.
    // (pointerdown was preventDefault-ed, so no mousedown comes along to move the focus away.)
    ta.focus();
    ta.select();
    requestAnimationFrame(() => { if (S.edit?.ta === ta && document.activeElement !== ta) ta.focus(); });
    renderProps();
  }
  function finishEdit(){
    finishPinEdit();
    const E = S.edit;
    if (!E) return;
    S.edit = null;
    E.ta.remove();
    const it = E.it;
    S.layer?.els.get(it.id)?.removeAttribute("opacity"); // hidden under the editor while it was open
    it.data.text = E.ta.value.replace(/\s+$/, "");
    if (!it.data.text){
      if (!E.isNew){ S.items.set(it.id, structuredClone(E.before)); commit([it.id], () => S.items.delete(it.id)); }
      else S.items.delete(it.id);
      afterChange();
      return;
    }
    if (E.isNew) commit([it.id], () => S.items.set(it.id, it));
    else {
      const after = snap(it);
      S.items.set(it.id, structuredClone(E.before));
      commit([it.id], () => S.items.set(it.id, after));
    }
    S.sel = new Set([it.id]);
    afterChange();
  }
  // ---- pin number ------------------------------------------------------------------------------
  // The smallest number no pin of this media shows yet (older pins show their note's number).
  function nextPinNumber(skip){
    const used = new Set();
    for (const it of S.items.values()) if (typeOf(it) === "pin" && it.id !== skip) used.add(String(it.data.label || numOf(it) || ""));
    let n = 1;
    while (used.has(String(n))) n++;
    return String(n);
  }
  // A small field over the pin: type its number, Enter (or a tap elsewhere) sets it — empty = the next free
  // number; Esc drops a new pin / keeps an old one's number. Keys typed there never reach the tool shortcuts,
  // and the focus leaves it once it is done (so the hotkeys work again with the pin tool still in hand).
  function editPin(it, isNew){
    finishEdit();
    const el = surfaceEl();
    if (!el){ if (isNew) S.items.delete(it.id); return; }
    const inp = document.createElement("input");
    inp.className = "an-pinedit";
    inp.type = "text";
    inp.inputMode = isNew ? "numeric" : "text";  // a new pin: a number; an old one may get any short text
    inp.maxLength = 4;
    inp.spellcheck = false;
    inp.autocomplete = "off";
    inp.value = isNew ? "" : it.data.label || "";
    inp.placeholder = isNew ? String(it.data.label || nextPinNumber(it.id)) : String(it.data.label || numOf(it) || "");
    inp.setAttribute("aria-label", T("pin.number"));
    (S.b2 && S.layer ? S.layer.root : el).appendChild(inp);
    inp.style.pointerEvents = "auto";
    S.pinEdit = { it, inp, isNew, before: isNew ? null : snap(it) };
    const place = () => {
      const d = it.data, g = geom(), [cx, cy] = toScreen(d.x, d.y), w = Math.max(44, d.size * g.s * 1.4), h = Math.max(30, d.size * g.s);
      Object.assign(inp.style, { left: (cx - w / 2) + "px", top: (cy - h / 2) + "px", width: w + "px", height: h + "px", fontSize: Math.max(14, d.size * g.s * 0.5) + "px" });
    };
    S.pinEdit.place = place;
    place();
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (hotkey(e, "Enter")){ e.preventDefault(); finishPinEdit(); }
      else if (hotkey(e, "Escape")){ e.preventDefault(); finishPinEdit(true); }
    });
    inp.addEventListener("blur", () => setTimeout(() => { if (S.pinEdit?.inp === inp && document.activeElement !== inp) finishPinEdit(); }, 0));
    inp.addEventListener("pointerdown", (e) => e.stopPropagation());
    inp.focus();
    inp.select();
    requestAnimationFrame(() => { if (S.pinEdit?.inp === inp && document.activeElement !== inp) inp.focus(); });
  }
  function finishPinEdit(cancel){
    const E = S.pinEdit;
    if (!E) return;
    S.pinEdit = null;
    E.inp.remove();
    const it = E.it;
    if (cancel){
      if (E.isNew) S.items.delete(it.id);
      renderAll();
      return;
    }
    // Empty: a new pin takes the next free number; an old one keeps what it shows.
    const label = E.inp.value.trim() || (E.isNew ? E.inp.placeholder || nextPinNumber(it.id) : E.before.data.label || "");
    if (E.isNew){
      it.data.label = label;
      S.items.delete(it.id);
      commit([it.id], () => S.items.set(it.id, it));
    } else if (label !== (E.before.data.label || "")){
      const after = structuredClone(E.before);
      after.data.label = label;
      commit([it.id], () => S.items.set(it.id, after));
    }
    afterChange();
  }
  function hexA(hex, a){
    const n = parseInt(String(hex || "#000000").slice(1), 16);
    return `rgb(${n >> 16 & 255} ${n >> 8 & 255} ${n & 255} / ${a})`;
  }

  // ---- selection commands ---------------------------------------------------------------------
  // Removes every drawing on screen now, in one undo step: while a new note is being made that is
  // its drawings, with a note picked that note's, else all on this frame / picture / view.
  function clearShown(){
    if (S.hidden){ toast(TH("msg.drawingsHidden")); return; }
    finishEdit();
    const ids = shownDrawings().map((it) => it.id);
    if (!ids.length){ toast(TH("msg.noDrawings")); return; }
    commit(ids, () => { for (const id of ids) S.items.delete(id); });
    toast(TH("msg.cleared", { count: ids.length }), 2600);
  }
  // Ctrl+click on the bin (or a long press on it, for touch; Ctrl+Delete): removes every drawing of this file
  // that is not attached to a note, on every frame of a video / every view of a model, in one undo step. A note's
  // drawings and its replies' drawings (data.note set) stay, and so do reference pictures (not drawings to the user).
  // A note being written loses its drawings too (they have no note yet). A board is all loose drawings, mostly off
  // screen: there it is the plain clear of what is on screen.
  function clearLoose(){
    if (isBoard()) return clearShown();
    if (S.hidden){ toast(TH("msg.drawingsHidden")); return; }
    finishEdit();
    const ids = [...S.items.values()].filter((it) => isDrawing(it) && !it.data.note && typeOf(it) !== "image").map((it) => it.id);
    if (!ids.length){ toast(TH("msg.noLoose")); return; }
    commit(ids, () => { for (const id of ids) S.items.delete(id); });
    toast(TH("msg.deletedLoose", { count: ids.length }), 2600);
  }
  function deleteSelection(){
    const ids = [...S.sel].filter((id) => S.items.has(id));
    if (!ids.length) return false;
    commit(ids, () => { for (const id of ids) S.items.delete(id); });
    S.sel.clear();
    afterChange();
    return true;
  }
  function duplicateSelection(offset = 16, inPlace){
    const src = [...S.sel].map((id) => S.items.get(id)).filter(Boolean);
    if (!src.length) return false;
    leaveSheet();
    const off = offset * k();
    const fresh = src.map((it) => {
      const n = structuredClone(it);
      n.id = uid(); n.z = nextZ() + src.indexOf(it);
      transformItem(n, it, (x, y) => [x + off, y + off]);
      n.data.note = null; n.data.reply = null; n.data.created = Date.now(); n.data.ctx = ctxNow(false, true) || (isPic() ? null : n.data.ctx);
      sheetAttach(n.data);
      return n;
    });
    if (!commit(fresh.map((n) => n.id), () => { for (const n of fresh) S.items.set(n.id, n); })) return true;
    if (inPlace){
      // Alt+drag: the originals stay put, the copies are the ones being dragged.
      S.sel = new Set(fresh.map((n) => n.id));
    } else S.sel = new Set(fresh.map((n) => n.id));
    afterChange();
    return true;
  }
  function copySelection(){
    const src = [...S.sel].map((id) => S.items.get(id)).filter(Boolean).sort((a, b) => (a.z || 0) - (b.z || 0));
    if (!src.length) return false;
    S.clip = src.map(snap); S.clipCut = false;
    toast(TH("msg.copiedN", { count: src.length }));
    return true;
  }
  // Ctrl+X: copy, then delete (one undo step). Ctrl+V pastes what was cut in its own place first,
  // copies 20 px down-right (each paste steps on from the last one).
  function cutSelection(){
    const src = [...S.sel].map((id) => S.items.get(id)).filter(Boolean).sort((a, b) => (a.z || 0) - (b.z || 0));
    if (!src.length) return false;
    S.clip = src.map(snap); S.clipCut = true;
    deleteSelection();
    toast(TH("msg.cutN", { count: src.length }));
    return true;
  }
  function paste(){
    if (!S.clip?.length) return false;
    leaveSheet();
    // In place after a cut — unless an undo brought the cut drawings back (the clip keeps their ids).
    const off = S.clipCut && !S.clip.some((it) => S.items.has(it.id)) ? 0 : 20 * k();
    S.clipCut = false;
    const fresh = S.clip.map((it, i) => {
      const n = structuredClone(it);
      n.id = uid(); n.z = nextZ() + i;
      transformItem(n, it, (x, y) => [x + off, y + off]);
      n.data.note = null; n.data.reply = null; n.data.ctx = ctxNow(false, true); n.data.created = Date.now();
      sheetAttach(n.data);
      return n;
    });
    const clip = fresh.map(snap);
    if (!commit(fresh.map((n) => n.id), () => { for (const n of fresh) S.items.set(n.id, n); })) return true;
    S.clip = clip;
    S.sel = new Set(fresh.map((n) => n.id));
    afterChange();
    return true;
  }
  function nudge(dx, dy){
    const ids = [...S.sel].filter((id) => editable(S.items.get(id)));
    if (!ids.length) return false;
    const kk = k();
    commit(ids, () => {
      for (const id of ids){ const it = S.items.get(id), src = snap(it); transformItem(it, src, (x, y) => [x + dx * kk, y + dy * kk]); }
    }, "nudge");
    return true;
  }
  function reorder(dir){
    // Only editable drawings get a new z (a locked one, see `baked`, keeps its own). Front goes above every drawing, back below
    // every drawing, so the values stay unique. The selection keeps its order among itself.
    const all = [...S.items.values()].filter(isDrawing);
    const sel = all.filter((it) => S.sel.has(it.id) && editable(it)).sort((a, b) => a.z - b.z);
    if (!sel.length) return false;
    const zs = all.map((it) => it.z || 0), top = Math.max(...zs), bottom = Math.min(...zs);
    commit(sel.map((it) => it.id), () => sel.forEach((it, i) => { it.z = dir > 0 ? top + 1 + i : bottom - sel.length + i; }));
    return true;
  }
  function selectAll(){
    S.sel = new Set(shownDrawings().map((it) => it.id));
    renderSel(); renderProps();
    return true;
  }

  // ---- toolbar / props ------------------------------------------------------------------------
  function buildBar(lightEl){
    const bar = document.createElement("div");
    bar.className = "an-top";
    bar.hidden = true;
    bar.innerHTML = `
      <div class="an-bar">
        ${TOOLS.map((t) => t ? `<button type="button" class="an-tool" data-tool="${t[0]}" title="${TH(DEFAULT_STYLES[t[0]] ? "bar.toolResettable" : "bar.tool", { tool: esc(T(t[2])), key: esc(t[1].replace("Key", "")) })}">${t[3]}</button>` : `<span class="an-sep"></span>`).join("")}
        <span class="an-sep"></span>
        <button type="button" class="an-tool" data-act="undo" title="${TH("bar.undo")}">${ICON.undo}</button>
        <button type="button" class="an-tool" data-act="redo" title="${TH("bar.redo")}">${ICON.redo}</button>
        <button type="button" class="an-tool" data-act="clear" title="${TH("bar.clear")}">${ICON.trash}</button>
        <span class="an-sep"></span>
        <button type="button" class="an-tool" data-act="stamp" title="${TH("bar.stamp")}">${ICON.stamp}</button><button type="button" class="an-tool an-chev" data-act="stampset" title="${TH("bar.stampSettings")}">▾</button>
        <button type="button" class="an-tool" data-act="panel" title="${TH("bar.panel")}">${ICON.panel}</button>
        <button type="button" class="an-tool" data-act="help" title="${TH("bar.help")}">${ICON.help}</button>
      </div>
      <div class="an-props"></div>
      <div class="an-pv" hidden aria-hidden="true"></div>`;
    bar.addEventListener("pointerdown", (e) => e.stopPropagation());
    // The tool preview stays while a mouse rests on the props bar (touch has no hover: it goes after the last change;
    // a tap leaves :hover stuck, so only a mouse's entry counts — and the bar must still be :hover, see pvLater).
    const propsEl = bar.querySelector(".an-props");
    propsEl.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") pvHover = true; });
    propsEl.addEventListener("pointerleave", () => { pvHover = false; });
    // While a text is being edited, the bar's buttons must not take the focus from it.
    bar.addEventListener("mousedown", (e) => { if (S.edit && !e.target.closest("input, select")) e.preventDefault(); });
    bar.querySelectorAll("[data-tool]").forEach((b) => {
      // Right-click resets this tool's own settings. A finger or a pen has no right button: the timer does it.
      // Windows also fires contextmenu on that release — mouse only here, or the reset runs twice and the
      // click still switches the tool (same split as the eye's onion toggle).
      let lp = 0, longed = false, lastPT = "mouse", x = 0, y = 0;
      const cancel = () => { clearTimeout(lp); lp = 0; };
      b.addEventListener("pointerdown", (e) => {
        longed = false; x = e.clientX; y = e.clientY;
        lastPT = e.button === 2 ? "mouse" : (e.pointerType || "mouse");
        cancel();
        if (lastPT === "mouse") return;
        lp = setTimeout(() => { lp = 0; longed = true; resetTool(b.dataset.tool); }, 550);
      });
      b.addEventListener("pointermove", (e) => { if (lp && Math.hypot(e.clientX - x, e.clientY - y) > 10) cancel(); });
      for (const ev of ["pointerup", "pointercancel", "pointerleave"]) b.addEventListener(ev, cancel);
      b.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (lastPT !== "mouse") return;
        longed = true; // a click after this menu must not also switch the tool
        resetTool(b.dataset.tool);
      });
      b.onclick = () => { if (longed){ longed = false; return; } setTool(b.dataset.tool); };
    });
    bar.querySelector("[data-act=undo]").onclick = () => undo();
    bar.querySelector("[data-act=redo]").onclick = () => redo();
    {
      // Plain click: what is on screen; Ctrl (Cmd) + click: every loose drawing. Touch has no Ctrl: a long press
      // does it — touch / pen only (as the eye's long press), so a slow mouse click stays a plain clear.
      const bin = bar.querySelector("[data-act=clear]");
      let lp = null, lpDone = false, macCtrl = false, menuDone = false;
      const lpStop = () => { clearTimeout(lp); lp = null; };
      bin.addEventListener("pointerdown", (e) => {
        lpDone = false; menuDone = false; lpStop();
        macCtrl = e.ctrlKey && e.button === 0 && e.pointerType === "mouse";
        if (e.button || e.pointerType === "mouse") return;
        lp = setTimeout(() => { lp = null; lpDone = true; clearLoose(); }, 600);
      });
      for (const ev of ["pointerup", "pointercancel", "pointerleave"]) bin.addEventListener(ev, lpStop);
      // (not on pointerup: Windows sends the menu on release; a press dragged off leaves no stale Ctrl for the Menu key)
      for (const ev of ["pointercancel", "pointerleave"]) bin.addEventListener(ev, () => { macCtrl = false; });
      bin.addEventListener("contextmenu", (e) => {
        // macOS turns Ctrl+click into a context menu (no click follows): take it as the Ctrl+click.
        // (the press is what counts: some browsers report the menu event itself as button 2)
        if (macCtrl){ macCtrl = false; menuDone = true; e.preventDefault(); clearLoose(); return; }
        if (lp || lpDone) e.preventDefault();
      });
      bin.onclick = (e) => {
        // (a click from the keyboard, detail 0, is never the tail of a long press)
        macCtrl = false;
        if (menuDone){ menuDone = false; if (e.detail) return; }   // (a browser that also clicks after that menu)
        if (lpDone){ lpDone = false; if (e.detail) return; }
        if (e.ctrlKey || e.metaKey) clearLoose(); else clearShown();
      };
    }
    bar.querySelector("[data-act=stamp]").onclick = () => toggleStamp();
    bar.querySelector("[data-act=stampset]").onclick = () => toggleStampPop();
    buildStampPop(lightEl, bar);
    bar.querySelector("[data-act=panel]").onclick = () => togglePanel();
    bar.querySelector("[data-act=help]").onclick = () => toggleHelp();
    lightEl.appendChild(bar);
    return bar;
  }
  function paintBar(){
    const bar = S.bar;
    if (!bar) return;
    bar.querySelectorAll("[data-tool]").forEach((b) => b.classList.toggle("on", b.dataset.tool === S.tool));
    const sb = bar.querySelector("[data-tool=rect]"), sk = S.styles.rect.shape === "ellipse" ? "ellipse" : "rect";
    if (sb.dataset.shape !== sk){ sb.dataset.shape = sk; sb.innerHTML = ICON[sk]; }
    bar.querySelector("[data-tool=image]").hidden = isBoard() || host.refImages === false;  // a board places pictures itself
    bar.querySelector("[data-act=stamp]").hidden = bar.querySelector("[data-act=stampset]").hidden = S.kind !== "video";
    bar.querySelector("[data-act=stamp]").classList.toggle("on", stampOn());
    if (S.kind !== "video") closeStampPop();
    paintEye();
    const pb = bar.querySelector("[data-act=panel]");
    pb.hidden = readable();  // the lightbox / board have their own notes button
    pb.classList.toggle("on", S.panelOn);
  }
  // The shape tool's kind: R / O, the bar's Shape switch. (Old names still arrive: "ellipse".)
  function setShape(kind){ S.styles.rect.shape = kind; saveStyles(); setTool("rect"); }
  // Right-click on the annotate button (a long-press with a finger or a pen): every toolbar preference
  // back to its default — each tool's colours / sizes / options, the hold time, the frame stamp's look —
  // and the brush is the tool in hand. The drawings, notes and the per-video stamp on / off stay.
  function resetPrefs(quiet){
    const fresh = structuredClone(DEFAULT_STYLES);
    for (const k of Object.keys(S.styles)) delete S.styles[k];
    Object.assign(S.styles, fresh);
    fillStamp({ ...STAMP_DEFAULT });
    S.hold = 0;
    clearTimeout(styleTimer); clearTimeout(stampTimer);
    writeJSON("sight.annotate.styles", S.styles); writeJSON("sight.annotate.stamp", S.stamp); writeJSON("sight.annotate.hold", S.hold);
    S.tool = "brush";
    if (S.on) setTool("brush");
    else pokeStyles();
    if (!quiet) toast(TH("msg.barReset"));
  }
  // Right-click on one tool's icon: only that tool's settings. The shape tool is `rect` (ellipse is its
  // kind); the old ellipse slot is reset with it so a selected ellipse does not keep a stale default.
  function resetTool(id){
    if (id === "line") id = "arrow";
    const dflt = DEFAULT_STYLES[id];
    if (!dflt || !S.styles[id]) return;
    const put = (key, src) => {
      const slot = S.styles[key];
      for (const k of Object.keys(slot)) delete slot[k];
      Object.assign(slot, structuredClone(src));
    };
    put(id, dflt);
    if (id === "rect") put("ellipse", DEFAULT_STYLES.ellipse);
    clearTimeout(styleTimer); styleTimer = 0;
    writeJSON("sight.annotate.styles", S.styles);
    pokeStyles();
    if (S.on && id === S.tool) pokePreview();  // (the tool in hand: its defaults, shown)
    const name = hasLabel("toolName." + id) ? T("toolName." + id) : id;
    toast(TH("msg.toolReset", { name: esc(name) }));
  }
  function setTool(t){
    if (t === "ellipse"){ setShape("ellipse"); return; }
    if (t === "line") t = "arrow";
    if (!PROPS[t] || (t === "image" && !refsAllowed())) return;  // (Shift+I on a board: no such tool there)
    finishEdit();
    S.crop = null;
    S.tool = t;
    if (t !== "select" && S.sel.size){ S.sel.clear(); renderSel(); }
    paintAlt();
    paintBar();
    renderProps();
    if (S.hover) updateCursor(...S.hover);
    renderSel();
  }

  // The props bar shows the selection's properties when something is selected, else the tool's.
  function propsTarget(){
    const sel = [...S.sel].map((id) => S.items.get(id)).filter(Boolean);
    if (S.edit) return { items: [S.edit.it], type: "text" };
    if (sel.length){
      const types = [...new Set(sel.map(propType))];
      return { items: sel, type: types.length === 1 ? types[0] : null, types };
    }
    return { items: null, type: S.tool };
  }
  // The props a target shows: its type's; a mixed selection gets the ones every type has (the same descriptor:
  // a lasso + a brush keep Size / Pressure, a rectangle + an ellipse their outline and fill; at least Colour).
  function propList(tg){
    if (tg.type) return PROPS[tg.type] || [];
    const [first = [], ...rest] = (tg.types || []).map((t) => PROPS[t] || []);
    return first.filter((p) => rest.every((l) => l.includes(p)));
  }
  // The Lines control's maximum for what it edits (RC.hatchMetrics' cap of the spacing; the smallest of a selection's),
  // in the control's px: a width stored above it (the spacing was reduced) shows and edits as the cap.
  function hatchCap(tg){
    if (!tg.items){ const st = S.styles[tg.type] || {}; return RC.hatchMetrics({ pattern: st.pattern, gap: st.gap, size: st.size }).cap; }
    return Math.min(...tg.items.map((it) => RC.hatchMetrics(it.data).capStored)) / k();
  }
  function propValue(tg, p){
    if (!tg.items){
      const v = S.styles[tg.type][p.k];
      return p.k === "hatchWidth" && v > 0 ? Math.min(v, hatchCap(tg)) : v;
    }
    let v = tg.items[0].data[p.k];
    if (p.k === "hatchWidth" && v > 0) return Math.min(v / k(), hatchCap(tg));
    return LEN_KEYS.has(p.k) && typeof v === "number" ? v / k() : v;
  }
  // numDrag: a value is being dragged in the bar. A change to a selected drawing re-renders the bar (commit →
  // afterChange), which would replace the dragged control and drop its pointer capture — the drag then ended as
  // soon as the pointer left the field. The bar waits until the drag ends. It holds the dragged control: a control
  // no longer in the page (the lightbox closed mid-drag) does not hold the bar back.
  let numDrag = null;
  function renderProps(){
    const el = S.bar?.querySelector(".an-props");
    if (!el || numDrag?.isConnected) return;
    if (S.crop && !cropItem()) S.crop = null;  // cropping ends with the image's selection
    const tg = propsTarget();
    let list = propList(tg);
    if (tg.items) list = list.filter((p) => !p.create);
    else list = list.filter((p) => !p.edit);
    list = list.filter((p) => !p.when || p.when((key) => propValue(tg, { k: key })));
    if (!tg.items && tg.type === "rect" && S.styles.rect.shape === "ellipse") list = list.filter((p) => p.k !== "radius");
    let html = "";
    if (tg.items) html += `<span class="an-pl">${tg.items.length > 1 ? TH("props.selected", { count: tg.items.length }) : tg.type ? (hasLabel("type." + tg.type) ? TH("type." + tg.type) : esc(tg.type)) : ""}</span>`;
    for (const p of list){
      const v = propValue(tg, p);
      if (p.t === "color"){
        html += `<label class="an-pc" title="${TH(p.label)}"><input type="color" data-k="${p.k}" value="${esc(v || "#000000")}"></label>`;
        if (p.k === "color") html += `<span class="an-sw">${SWATCHES.map((c) => `<i data-sw="${c}" style="background:${c}" title="${c}"></i>`).join("")}</span>`;
      } else if (p.t === "num"){
        html += `<span class="an-num" data-k="${p.k}" data-p="${list.indexOf(p)}" title="${TH("props.numTitle")}"><b>${TH(p.label)}</b><em>${esc(fmtNum(p, v))}</em></span>`;
      } else if (p.t === "toggle"){
        html += `<button type="button" class="an-tg${p.cls ? " " + p.cls : ""}${v ? " on" : ""}" data-k="${p.k}" title="${TH(p.title || p.label)}">${p.ico || TH(p.label)}</button>`;
      } else if (p.t === "cycle"){
        // One button for a few choices: it shows the current one's icon, a click / tap moves to the next.
        const i = Math.max(0, p.options.findIndex(([id]) => id === v)), nx = p.options[(i + 1) % p.options.length];
        if (p.fixed) html += `<button type="button" class="an-tg${i ? " on" : ""}" data-k="${p.k}" data-cyc title="${TH(i ? "props.cycleOn" : "props.cycleOff", { name: esc(optName(p.options[1][1])) })}">${p.options[1][2]}</button>`;
        else html += `<button type="button" class="an-tg" data-k="${p.k}" data-cyc title="${TH("props.cycle", { label: esc(T(p.label)), value: esc(optName(p.options[i][1])), next: esc(optName(nx[1]).toLowerCase()) })}">${p.options[i][2]}</button>`;
      } else if (p.t === "select"){
        html += `<label class="an-psel" title="${TH(p.label)}"><span>${TH(p.label)}</span><select data-k="${p.k}">${p.options.map(([id, n]) => `<option value="${id}"${id === v ? " selected" : ""}>${esc(optName(n))}</option>`).join("")}</select></label>`;
      } else if (p.t === "seg"){
        // Options with an icon ([id, name, icon]: the lasso's patterns) show it, the name as the tooltip.
        const icons = p.options.some((o) => o[2]);
        html += `<span class="an-seg${icons ? " ico" : ""}" role="group" title="${TH(p.label)}" aria-label="${TH(p.label)}">${p.options.map(([id, n, ic]) => `<button type="button" data-k="${p.k}" data-v="${id}" class="${id === v ? "on" : ""}"${ic ? ` title="${esc(optName(n))}" aria-label="${esc(optName(n))}"` : ""} aria-pressed="${id === v}">${ic || esc(optName(n))}</button>`).join("")}</span>`;
      }
    }
    if (S.kind === "video" && !tg.items && S.tool !== "select" && S.tool !== "eraser"){
      html += `<label class="an-psel" title="${TH("props.holdNew")}"><span>${TH("props.hold")}</span><select data-hold>${HOLDS.map(([v, n]) => `<option value="${v}"${v === S.hold ? " selected" : ""}>${TH(n)}</option>`).join("")}</select></label>`;
    }
    if (tg.items && tg.items.some((it) => editable(it) && S.kind === "video" && it.data.ctx?.t != null)){
      const h = tg.items.find((it) => editable(it) && it.data.ctx?.t != null).data.ctx?.hold ?? 0;
      html += `<label class="an-psel" title="${TH("props.holdSel")}"><span>${TH("props.hold")}</span><select data-shold>${HOLDS.map(([v, n]) => `<option value="${v}"${v === h ? " selected" : ""}>${TH(n)}</option>`).join("")}</select></label>`;
    }
    // Reference images: where pictures come from (the tool), crop (one selected picture).
    if (!tg.items && S.tool === "image" && refsAllowed()){
      html += `<span class="an-sep"></span><button type="button" class="an-tg" data-cmd="refdisk" title="${TH("props.refDisk.title")}">${TH("props.refDisk")}</button>`;
      if (host.toggleLibrary) html += `<button type="button" class="an-tg" data-cmd="reflib" title="${TH("props.refLib.title")}">${TH("props.refLib")}</button><button type="button" class="an-tg" data-cmd="refsel" title="${TH("props.refSel.title")}">${TH("props.refSel")}</button>`;
    }
    if (tg.type === "grade"){
      // + / −: what a drag that starts inside an area does (touch has no Shift / Ctrl; on: every drag until turned off).
      // Only with this tool in hand (the select tool has no use for them).
      if (S.tool === "grade") html += `<button type="button" class="an-tg${S.gradeOp === "add" ? " on" : ""}" data-cmd="gadd" title="${TH("props.gradeAdd.title")}">${ICON.gAdd}</button><button type="button" class="an-tg${S.gradeOp === "sub" ? " on" : ""}" data-cmd="gsub" title="${TH("props.gradeSub.title")}">${ICON.gSub}</button>`;
      html += `<button type="button" class="an-tg" data-cmd="greset" title="${TH("props.gradeReset.title")}">${TH("props.gradeReset")}</button><button type="button" class="an-tg${S.gradeLines ? " on" : ""}" data-cmd="glines" title="${TH("props.gradeLines.title")}">${ICON.gLines}</button>`;
    }
    // One pin: its number (touch has no double-click; a double-click on the pin does the same).
    if (tg.items && tg.type === "pin" && tg.items.length === 1 && editable(tg.items[0])){
      html += `<span class="an-sep"></span><button type="button" class="an-tg" data-cmd="pinnum" title="${TH("props.pinNumber.title")}">${TH("props.pinNumber")}</button>`;
    }
    if (tg.items && tg.type === "image" && tg.items.length === 1 && editable(tg.items[0])){
      html += `<span class="an-sep"></span><button type="button" class="an-tg${cropItem() ? " on" : ""}" data-cmd="crop" title="${TH("props.crop.title")}">${TH("props.crop")}</button>`;
      if (tg.items[0].data.crop) html += `<button type="button" class="an-tg" data-cmd="uncrop" title="${TH("props.uncrop.title")}">${TH("props.uncrop")}</button>`;
    }
    if (tg.items){
      html += `<span class="an-sep"></span><button type="button" class="an-tg" data-cmd="front" title="${TH("props.front.title")}">${TH("props.front")}</button><button type="button" class="an-tg" data-cmd="back" title="${TH("props.back.title")}">${TH("props.back")}</button><button type="button" class="an-tg" data-cmd="del" title="${TH("props.delete.title")}">${ICON.trash}</button>`;
    }
    // 3D: plain empty-space drags orbit, so touch (no Ctrl) gets a switch that makes them draw a marquee.
    if (S.kind === "model3d" && S.tool === "select"){
      html += `<span class="an-sep"></span><button type="button" class="an-tg${S.box3d ? " on" : ""}" data-cmd="box3d" title="${TH("props.box3d.title")}">${TH("props.box3d")}</button>`;
      if (!tg.items) html += `<span class="an-pl">${TH(S.box3d ? "props.hint3dBox" : "props.hint3d")}</span>`;
    }
    if (!html) html = `<span class="an-pl">${S.tool === "select" ? TH("props.hintSelect") : ""}</span>`;
    el.innerHTML = html;
    el.hidden = !html;
    bindProps(el, tg, list);
    // An open preview follows the tool's values (undo of a reset, a style changed elsewhere); a selection or another
    // tool closes it.
    if (pvShown()){ if (tg.items || pvEl().dataset.tool !== tg.type) hidePreview(); else pokePreview(false); }
  }
  // ---- the tool preview (pvMarkup): shown by a change to the tool's settings, gone PV_HOLD ms after the last one —
  // kept while a value is dragged or a mouse rests on the props bar. Never for a selection: the drawing itself shows it.
  const PV_HOLD = 1500;
  let pvTimer = 0, pvHover = false;
  const pvEl = () => S.bar?.querySelector(".an-pv");
  const pvShown = () => { const el = pvEl(); return !!el && !el.hidden; };
  // (One paint per frame: a dragged value changes on every pointermove, and renderProps after a click repaints too.)
  let pvRaf = 0;
  // (hold false: a repaint only — renderProps keeping an open card current does not keep it longer.)
  let pvHold = false;
  // Settings → Drawing → Tool preview (`sight.annotate.preview`, default on): read at each change, so the switch works
  // without a reload in every annotator of the page.
  const pvEnabled = () => readJSON("sight.annotate.preview", true) !== false;
  function pokePreview(hold = true){
    if (!pvEnabled()){ hidePreview(); return; }
    pvHold = pvHold || hold;
    if (pvRaf) return;
    pvRaf = requestAnimationFrame(() => { pvRaf = 0; const h = pvHold; pvHold = false; if (paintPreview() && h) pvLater(); });
  }
  function paintPreview(){
    const el = pvEl(), tg = propsTarget();
    const m = el && !tg.items && S.styles[tg.type] ? pvMarkup(tg.type, S.styles[tg.type], T("preview.text"), { pen: S.lastPtr === "pen", gradeLines: S.gradeLines }) : null;
    if (!m){ hidePreview(); return false; }
    el.innerHTML = m.svg + (m.scale < 0.98 ? `<span class="an-pvk" title="${TH("preview.scale")}">${Math.max(1, Math.round(m.scale * 100))}%</span>` : "");
    el.dataset.tool = tg.type;
    el.hidden = false;
    return true;
  }
  function pvLater(){
    clearTimeout(pvTimer);
    // (pvHover alone could stick: a bar taken away under a still mouse — the lightbox closed by a key — gets no
    // pointerleave. The live :hover settles it.)
    pvTimer = setTimeout(() => {
      if (numDrag?.isConnected || (pvHover && S.bar?.isConnected && !S.bar.hidden && S.bar.querySelector(".an-props:hover"))) pvLater();
      else { pvHover = false; hidePreview(); }
    }, PV_HOLD);
  }
  function hidePreview(){
    clearTimeout(pvTimer); pvTimer = 0;
    cancelAnimationFrame(pvRaf); pvRaf = 0; pvHold = false;
    const el = pvEl();
    if (el && !el.hidden){ el.hidden = true; el.innerHTML = ""; }
  }
  function fmtNum(p, v){
    if (p.auto && !(v > 0)) return T("props.auto");
    if (v == null || Number.isNaN(v)) return p.int ? "0" + (p.unit || "") : "—";
    if (p.int) return (p.signed && v > 0 ? "+" : "") + Math.round(v) + (p.unit || "");
    if (p.pct) return Math.round(v * 100) + "%";
    if (p.unit === "×") return (Math.round(v * 10) / 10) + "×";
    return (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10) + (p.unit === "px" ? "" : p.unit || "");
  }
  function setProp(p, v, merge){
    const tg = propsTarget();
    if (!tg.items){
      S.styles[tg.type][p.k] = v;
      saveStyles();
      if (p.k === "shape") paintBar();  // the shape tool's icon follows its kind
      pokePreview();
      return;
    }
    const ids = tg.items.map((it) => it.id).filter((id) => S.items.has(id) && editable(S.items.get(id)));
    const dv = LEN_KEYS.has(p.k) && typeof v === "number" ? v * k() : v;
    if (S.edit){ S.edit.it.data[p.k] = dv; S.edit.place(); if (p.t !== "color") S.edit.ta.focus(); return; }
    if (!ids.length) return;
    // (An Auto value — hatchWidth 0 — is not stored: the field goes.)
    commit(ids, () => { for (const id of ids){ const it = S.items.get(id); if (PROPS[propType(it)]?.some((q) => q.k === p.k)){ if (p.auto && !(dv > 0)) delete it.data[p.k]; else it.data[p.k] = dv; } } }, merge ? "prop:" + p.k : null);
    // A colour correction set on an area is the tool's too: the next area starts from it.
    if (tg.type === "grade" && GRADE_KEYS.has(p.k)){ S.styles.grade[p.k] = v; saveStyles(); }
  }
  // Colour correction: every value of the tool / the selected areas back to 0 (one undo step).
  function resetGrade(){
    const tg = propsTarget(), keys = ["hue", "sat", "bright", "contrast"];
    for (const key of keys) S.styles.grade[key] = 0;
    saveStyles();
    if (tg.items){
      const ids = tg.items.filter((it) => typeOf(it) === "grade" && editable(it)).map((it) => it.id);
      if (ids.length) commit(ids, () => { for (const id of ids){ const d = S.items.get(id).data; for (const key of keys) d[key] = 0; } });
    }
    renderProps();
    if (!tg.items) pokePreview();
  }
  // The areas' dashed outlines on / off while drawing (a device preference): to judge the correction without them.
  function toggleGradeLines(){
    S.gradeLines = !S.gradeLines;
    writeJSON("sight.annotate.gradeLines", S.gradeLines);
    paintGradeLines();
    renderProps();
  }
  function paintGradeLines(){ S.layer?.root.classList.toggle("an-nogl", !S.gradeLines); }
  function bindProps(el, tg, list){
    el.querySelectorAll("input[type=color][data-k]").forEach((inp) => {
      const p = list.find((q) => q.k === inp.dataset.k && q.t === "color");
      inp.addEventListener("input", () => setProp(p, inp.value, true));
    });
    el.querySelectorAll("[data-sw]").forEach((sw) => {
      sw.onclick = () => { setProp(P.color, sw.dataset.sw, false); renderProps(); };
    });
    el.querySelectorAll("button[data-cyc]").forEach((b) => {
      const p = list.find((q) => q.k === b.dataset.k);
      b.onclick = () => {
        const i = Math.max(0, p.options.findIndex(([id]) => id === propValue(propsTarget(), p)));
        setProp(p, p.options[(i + 1) % p.options.length][0], false);
        renderProps();
      };
    });
    el.querySelectorAll("button[data-k]:not([data-v]):not([data-cyc])").forEach((b) => {
      const p = list.find((q) => q.k === b.dataset.k);
      b.onclick = () => { setProp(p, !propValue(propsTarget(), p), false); renderProps(); };
    });
    el.querySelectorAll("button[data-v]").forEach((b) => {
      const p = list.find((q) => q.k === b.dataset.k);
      b.onclick = () => { setProp(p, b.dataset.v, false); renderProps(); };
    });
    el.querySelectorAll("select[data-k]").forEach((s) => {
      const p = list.find((q) => q.k === s.dataset.k);
      s.addEventListener("change", () => { setProp(p, s.value, false); renderProps(); });
    });
    el.querySelector("select[data-hold]")?.addEventListener("change", (e) => { S.hold = Number(e.target.value); writeJSON("sight.annotate.hold", S.hold); });
    el.querySelector("select[data-shold]")?.addEventListener("change", (e) => {
      const v = Number(e.target.value), ids = tg.items.filter(editable).map((it) => it.id);
      if (!ids.length) return;
      commit(ids, () => { for (const id of ids){ const c = S.items.get(id).data.ctx; if (c && c.t != null) c.hold = v; } });
    });
    el.querySelector("[data-cmd=front]")?.addEventListener("click", () => reorder(1));
    el.querySelector("[data-cmd=back]")?.addEventListener("click", () => reorder(-1));
    el.querySelector("[data-cmd=del]")?.addEventListener("click", () => deleteSelection());
    el.querySelector("[data-cmd=box3d]")?.addEventListener("click", () => { S.box3d = !S.box3d; renderProps(); });
    el.querySelector("[data-cmd=refdisk]")?.addEventListener("click", () => pickRefs(null));
    el.querySelector("[data-cmd=reflib]")?.addEventListener("click", () => host.toggleLibrary?.());
    el.querySelector("[data-cmd=refsel]")?.addEventListener("click", () => addSelectedRefs());
    el.querySelector("[data-cmd=crop]")?.addEventListener("click", () => { if (!endCrop()) startCrop(); });
    el.querySelector("[data-cmd=pinnum]")?.addEventListener("click", () => { const it = S.items.get(tg.items?.[0]?.id); if (it) editPin(it, false); });
    el.querySelector("[data-cmd=uncrop]")?.addEventListener("click", () => { resetCrop(); renderProps(); });
    el.querySelector("[data-cmd=greset]")?.addEventListener("click", () => resetGrade());
    for (const op of ["add", "sub"]) el.querySelector(`[data-cmd=g${op}]`)?.addEventListener("click", () => { S.gradeOp = S.gradeOp === op ? "" : op; renderProps(); if (S.hover) updateCursor(...S.hover); renderSel(); });
    el.querySelector("[data-cmd=glines]")?.addEventListener("click", () => toggleGradeLines());
    el.querySelectorAll(".an-num").forEach((n) => bindNum(n, list[Number(n.dataset.p)]));
  }
  // Compact number control: drag sideways, scroll, or click to type.
  function bindNum(el, p){
    const em = el.querySelector("em");
    const get = () => Number(propValue(propsTarget(), p)) || 0;
    // An Auto value (0) starts a drag / scroll from the hatchWidth that draws what Auto draws (RC.hatchMetrics: a
    // selected lasso's autoStored — hatchWidth is relative to the uncapped spacing; the tool's, in screen px).
    const autoNow = () => {
      const tg = propsTarget();
      if (tg.items) return RC.hatchMetrics(tg.items[0].data).autoStored / k();
      const st = S.styles[tg.type] || {};
      return RC.hatchMetrics({ pattern: st.pattern, gap: st.gap, size: st.size }).auto;
    };
    const cur = () => get() || (p.auto ? autoNow() : 0);
    const set = (v, merge) => {
      v = p.auto && !(v > 0) ? 0 : clamp(v, p.min, p.k === "hatchWidth" ? Math.max(p.min, hatchCap(propsTarget())) : p.max);
      if (p.int) v = Math.round(v);
      else if (!p.pct && p.unit !== "×") v = v >= 10 ? Math.round(v) : Math.round(v * 10) / 10;
      else if (p.pct) v = Math.round(v * 100) / 100;
      if (p.k === "hatchWidth" && v > 0) v = Math.min(v, Math.max(p.min, hatchCap(propsTarget())));  // (rounding must not step over the cap)
      setProp(p, v, merge);
      em.textContent = fmtNum(p, v);
    };
    const stepBy = (v, n) => p.exp ? v * Math.exp(n * 0.012) : v + n * (p.pct ? 0.005 : (p.max - p.min) / 300);
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const x0 = e.clientX, v0 = cur();
      let moved = false;
      numDrag = el;
      // What the drag changes: the selection (or the tool) it started on. Another one (Esc, Delete, a tool key,
      // undo mid-drag) ends the drag rather than writing the value into it.
      const tgKey = () => { const t = propsTarget(); return t.items ? t.items.map((it) => it.id).join() : "tool:" + S.tool; };
      const key0 = tgKey();
      const mv = (ev) => {
        if (tgKey() !== key0){ up(); return; }
        const dx = ev.clientX - x0;
        if (!moved && Math.abs(dx) < 3) return;
        moved = true;
        set(stepBy(v0 || (p.exp ? p.min : 0), dx * (ev.shiftKey ? 0.2 : 1)), true);
      };
      const up = () => {
        el.removeEventListener("pointermove", mv);
        el.removeEventListener("pointerup", up);
        el.removeEventListener("pointercancel", up);
        el.removeEventListener("lostpointercapture", up);
        if (numDrag !== el) return;  // (pointerup, then lostpointercapture: once)
        numDrag = null;
        try { el.releasePointerCapture(e.pointerId); } catch {}
        if (!moved && tgKey() === key0 && el.isConnected) typeNum(el, p, get(), (v) => set(v, false));
        else renderProps();
      };
      el.addEventListener("pointermove", mv);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
      el.addEventListener("lostpointercapture", up);  // whatever ends the capture ends the drag (numDrag never sticks)
    });
    el.addEventListener("wheel", (e) => { e.preventDefault(); e.stopPropagation(); set(stepBy(cur(), (e.deltaY < 0 ? 8 : -8)), true); }, { passive: false });
    // Right-click: the default — for a selection each drawing its own type's (a brush and a highlighter selected
    // together: opacity 1 and 0.4).
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const tg = propsTarget();
      if (!tg.items || S.edit){ const dflt = (DEFAULT_STYLES[tg.type] || {})[p.k]; if (dflt != null) set(dflt, false); return; }
      const ids = tg.items.map((it) => it.id).filter((id) => S.items.has(id) && editable(S.items.get(id)));
      if (!ids.length) return;
      commit(ids, () => {
        for (const id of ids){
          const it = S.items.get(id), ty = propType(it), dflt = (DEFAULT_STYLES[ty] || {})[p.k];
          if (dflt == null || !PROPS[ty]?.some((q) => q.k === p.k)) continue;
          if (p.auto && !(dflt > 0)) delete it.data[p.k];
          else it.data[p.k] = LEN_KEYS.has(p.k) && typeof dflt === "number" ? dflt * k() : dflt;
          if (ty === "grade" && GRADE_KEYS.has(p.k)){ S.styles.grade[p.k] = dflt; saveStyles(); }
        }
      });
      renderProps();
    });
  }
  function typeNum(el, p, v, done){
    const em = el.querySelector("em");
    if (!em) return;  // (already being typed into: a double-click's second click)
    const inp = document.createElement("input");
    inp.className = "an-numedit";
    inp.value = p.pct ? Math.round(v * 100) : Math.round(v * 10) / 10;
    em.replaceWith(inp);
    inp.focus(); inp.select();
    // (Once: replacing the focused field fires its blur, which would end it a second time mid-replace.)
    let ended = false;
    const end = (ok) => {
      if (ended || !inp.isConnected) return;
      ended = true;
      const n = parseFloat(inp.value.replace(",", "."));
      inp.replaceWith(em);
      if (ok && Number.isFinite(n)) done(p.pct ? n / 100 : n);
    };
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (hotkey(e, "Enter")){ e.preventDefault(); end(true); }
      else if (hotkey(e, "Escape")){ e.preventDefault(); end(false); }
    });
    inp.addEventListener("blur", () => end(true));
  }

  // ---- review panel ---------------------------------------------------------------------------
  // The panel's left edge is a handle: drag it to set the width (kept with the settings), double-click for the default.
  // The width is the host's --an-pw (the CSS lays the bar, toasts and the picture out around it).
  const PW = [240, 900, 320];  // min, max, default (px)
  let panelW = readJSON("sight.annotate.panelw", 0);
  // (the room: at most 80% of the window, 62% on a board — the picture / board must stay usable)
  const panelRoom = (hostEl) => Math.min(PW[1], (hostEl.clientWidth || 1200) * (host.board ? 0.62 : 0.8));
  function applyPanelW(hostEl){
    // --an-pwk: the same width inside Sight's zoomed .an-top (screen px ÷ --ui-k)
    if (!panelW){ hostEl.style.removeProperty("--an-pw"); hostEl.style.removeProperty("--an-pwk"); return; }
    const w = Math.round(Math.min(panelRoom(hostEl), Math.max(PW[0], panelW)));
    hostEl.style.setProperty("--an-pw", w + "px");
    hostEl.style.setProperty("--an-pwk", `calc(${w}px / var(--an-ui-k, var(--ui-k, 1)))`);
  }
  // ---- narrow layout (R0d, docs/PLAN-coreline.md decision 6) ----
  // Below the breakpoint (host.narrowAt, default NARROW px of the HOST's own width, so an embedding page's container
  // decides, not the window) the panel goes under the player: the host gets .an-narrow and --an-ph (the panel's
  // height, a share of the host's height kept as sight.annotate.panelh; its top edge is the handle). A board
  // (host.board) keeps its overlay on the right. host.narrowAt = 0: never narrow.
  const NARROW = 600;
  const PH = [0.2, 0.75, 0.45];  // min, max, default share of the host's height
  let panelH = readJSON("sight.annotate.panelh", 0);
  const narrowAt = () => host.board ? 0 : Number(host.narrowAt ?? NARROW) || 0;
  const isNarrow = (hostEl) => !!hostEl?.classList.contains("an-narrow");
  // (the height the share is taken of: capped by the window, so a host whose height follows its content — the
  // panel's own padding adds to it — cannot grow without end)
  const phBase = (hostEl) => Math.max(1, Math.min(hostEl.clientHeight || window.innerHeight, window.innerHeight || 800));
  const phOf = (f) => Math.min(PH[1], Math.max(PH[0], f || PH[2]));
  function applyNarrow(hostEl){
    const w = hostEl.clientWidth, on = w > 0 && w < narrowAt();
    if (hostEl.classList.contains("an-narrow") !== on) hostEl.classList.toggle("an-narrow", on);
    if (!on){ if (hostEl.style.getPropertyValue("--an-ph")) hostEl.style.removeProperty("--an-ph"); return; }
    const ph = Math.round(phBase(hostEl) * phOf(panelH)) + "px";
    if (hostEl.style.getPropertyValue("--an-ph") !== ph) hostEl.style.setProperty("--an-ph", ph);  // (no write, no new resize)
  }
  function bindPanelEdge(el, hostEl){
    const h = document.createElement("div");
    h.className = "an-edge";
    h.title = T("panel.resize.title");
    el.append(h);
    applyPanelW(hostEl);
    if (!hostEl.isConnected || !hostEl._anPwWired){ hostEl._anPwWired = true; window.addEventListener("resize", () => { if (hostEl.isConnected) applyPanelW(hostEl); }); }  // (a saved width is re-fitted to a smaller window; one listener per host)
    let drag = null;
    h.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      panelW = Number(readJSON("sight.annotate.panelw", panelW)) || 0;  // (another annotator instance may have set it)
      panelH = Number(readJSON("sight.annotate.panelh", panelH)) || 0;
      const r = el.getBoundingClientRect();
      // (narrow: the top edge sets the height; the layout is fixed for the gesture)
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, w: r.width, h: r.height, narrow: isNarrow(hostEl) };
      h.classList.add("on");
      try { h.setPointerCapture(e.pointerId); } catch {}
    });
    h.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      if (drag.narrow){
        panelH = Math.round(phOf((drag.h + drag.y - e.clientY) / phBase(hostEl)) * 1000) / 1000;
        applyNarrow(hostEl);
        return;
      }
      panelW = Math.round(Math.min(panelRoom(hostEl), Math.max(PW[0], drag.w + drag.x - e.clientX)));
      applyPanelW(hostEl);
    });
    let tapAt = 0;
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const moved = drag.narrow ? Math.abs(e.clientY - drag.y) > 3 : Math.abs(e.clientX - drag.x) > 3;
      const narrow = drag.narrow;
      drag = null; h.classList.remove("on");
      if (narrow) writeJSON("sight.annotate.panelh", panelH);
      else writeJSON("sight.annotate.panelw", panelW);
      // A double tap resets on touch (touch-action: none swallows the browser's dblclick there).
      if (!moved && e.type === "pointerup" && e.pointerType !== "mouse"){ if (Date.now() - tapAt < 400){ tapAt = 0; h.dispatchEvent(new MouseEvent("dblclick")); } else tapAt = Date.now(); }
    };
    h.addEventListener("pointerup", end); h.addEventListener("pointercancel", end);
    h.addEventListener("dblclick", () => {
      if (isNarrow(hostEl)){ panelH = 0; applyNarrow(hostEl); writeJSON("sight.annotate.panelh", 0); return; }
      panelW = 0; applyPanelW(hostEl); writeJSON("sight.annotate.panelw", 0);
    });
  }
  function buildPanel(lightEl){
    const el = document.createElement("aside");
    el.className = "an-panel";
    el.hidden = true;
    el.innerHTML = `
      <div class="an-ph">
        <b>${TH("panel.title")}</b>
        <button type="button" class="an-ib an-user" data-userbtn data-act="user" title="${TH("panel.user.title")}"></button>
        <span class="an-trks"></span>
        <button type="button" class="an-ib" data-act="export" title="${TH("panel.export.title")}">${TH("panel.export")}</button>
        <button type="button" class="an-ib" data-act="close" title="${TH("panel.close.title")}">${ICON.close}</button>
      </div>
      <div class="an-lock" hidden></div>
      <div class="an-syncov" hidden role="status"><span class="ld ld-col">${TH("trk.syncing")}</span></div>
      <div class="an-menu" hidden>
        <button type="button" data-ex="pdf">${TH("ex.pdf")}</button>
        <button type="button" data-ex="html" title="${TH("ex.html.title")}">${TH("ex.html")}</button>
        <button type="button" data-ex="pkg">${TH("ex.pkg")}</button>
        <button type="button" data-ex="zip" title="${TH("ex.zip.title")}">${TH("ex.zip")}</button>
        <button type="button" data-ex="text">${TH("ex.text")}</button>
        <div class="an-mseq" hidden>
          <hr><div class="an-mlbl">${TH("ex.all")}</div>
          <button type="button" data-exall="pdf" title="${TH("ex.allPdf.title")}">${TH("ex.allPdf")}</button>
          <button type="button" data-exall="zip" title="${TH("ex.allZip.title")}">${TH("ex.allZip")}</button>
          <button type="button" data-exall="html" title="${TH("ex.allHtml.title")}">${TH("ex.allHtml")}</button>
          <button type="button" data-exall="pkg" title="${TH("ex.allPkg.title")}">${TH("ex.allPkg")}</button>
        </div>
        <hr>
        <button type="button" data-ex="import">${TH("ex.import")}</button>
        <div class="an-mbg"><hr><div class="an-mlbl" title="${TH("ex.bg.title")}">${TH("ex.bg")}</div>
          <div class="an-mbgrow"><span class="an-seg"><button type="button" data-xbg="auto" title="${TH("ex.bgAuto.title")}">${TH("ex.bgAuto")}</button><button type="button" data-xbg="color" title="${TH("ex.bgColor.title")}">${TH("ex.bgColor")}</button></span><input type="color" class="an-xbgc" title="${TH("ex.bgPick.title")}"></div></div>
      </div>
      <div class="an-menu an-trk" hidden></div>
      <div class="an-rs"><span>${TH("rs.label")}</span><div class="an-seg">
        <button type="button" data-rs="" title="${TH("rs.none.title")}">—</button>
        <button type="button" data-rs="review" title="${TH("rs.review.title")}">${TH("rs.review")}</button>
        <button type="button" data-rs="changes" title="${TH("rs.changes.title")}">${TH("rs.changes")}</button>
        <button type="button" data-rs="approved" title="${TH("rs.approved")}">${TH("rs.approved")}</button></div></div>
      <div class="an-rsh" hidden></div>
      <div class="an-vers" hidden></div>
      <div class="an-filt an-seg"></div>
      <div class="an-list"></div>
      <div class="an-compose">
        <div class="an-pend"></div>
        <div class="an-views" hidden></div>
        <textarea class="an-input" data-dict rows="2" placeholder="${TH("compose.placeholder")}"></textarea>
        <textarea class="an-input an-cin" data-dict rows="1" placeholder="${TH("compose.capPicture")}"></textarea>
        <div class="an-crow">
          <button type="button" class="an-ib" data-act="shot" title="${TH("compose.shot.title")}">${ICON.shot}</button>
          <button type="button" class="an-ib" data-act="region" title="${TH("compose.region.title")}">${ICON.region}</button>
          <button type="button" class="an-ib" data-act="dict"></button>
          <span class="an-ctx"></span>
          <button type="button" class="btn an-add" data-act="add">${TH("compose.add")}</button>
        </div>
      </div>
      <input type="file" class="an-file" accept=".srev,.sightreview,application/json" hidden>`;
    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    el.addEventListener("error", (e) => { if (e.target?.dataset?.np) npMissing(e.target); }, true);  // a stored preview gone
    // The reviewer name lives in the user panel (index.html openUserPanel), the same one as the sidebar's person button.
    // A host with no user panel (its author is the signed-in user: Coreline) gets no person button.
    const who = el.querySelector(".an-user");
    who.hidden = !host.userPanel;
    who.onclick = () => host.userPanel?.(who);
    host.paintUserBtns?.(el);  // (not in the page yet)
    const menu = el.querySelector(".an-menu:not(.an-trk)"), exBtn = el.querySelector("[data-act=export]");
    exBtn.onclick = () => {
      menu.hidden = !menu.hidden;
      if (!menu.hidden){ paintXbg(); menu.querySelector(".an-mbg").hidden = isBoard() || S.kind === "model3d" || S.kind === "audio" || !picExports(); }  // (2D pictures only)
      // A sequence: the same exports for every clip of it that has notes (the host walks the clips).
      if (!menu.hidden) menu.querySelector(".an-mseq").hidden = !(host.seqClips?.() > 1) || isBoard() || !menu.querySelector(".an-mseq [data-exall]");
      if (!menu.hidden) menu.querySelectorAll("[data-ex=import]").forEach((x) => { x.hidden = isBoard() || !can("write"); });
    };
    // Export backdrop past the frame: Auto, or a colour (the swatch also switches to Colour when one is picked).
    const xbgc = menu.querySelector(".an-xbgc");
    const paintXbg = () => {
      const v = exportBgSetting();
      menu.querySelectorAll("[data-xbg]").forEach((b) => b.classList.toggle("on", (b.dataset.xbg === "auto") === (v === "auto")));
      if (v !== "auto") xbgc.value = v;
    };
    xbgc.value = readJSON("sight.annotate.exportBgColor", "#000000");
    menu.querySelectorAll("[data-xbg]").forEach((b) => { b.onclick = () => { writeJSON("sight.annotate.exportBg", b.dataset.xbg === "auto" ? "auto" : xbgc.value); paintXbg(); }; });
    xbgc.addEventListener("input", () => { writeJSON("sight.annotate.exportBg", xbgc.value); writeJSON("sight.annotate.exportBgColor", xbgc.value); paintXbg(); });
    paintXbg();
    menu.querySelectorAll("[data-exall]").forEach((b) => { b.onclick = () => { menu.hidden = true; host.seqExport?.(b.dataset.exall); }; });
    host.registerAutoClose?.(menu, () => { menu.hidden = true; }, exBtn);
    menu.querySelectorAll("[data-ex]").forEach((b) => {
      b.onclick = () => {
        menu.hidden = true;
        const x = b.dataset.ex;
        if (x === "pdf") exportPdf();
        else if (x === "html") exportHtml();
        else if (x === "pkg") exportPackage();
        else if (x === "zip") exportZip();
        else if (x === "text") copyText();
        else if (x === "import") el.querySelector(".an-file").click();
      };
    });
    el.querySelector(".an-file").addEventListener("change", (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) importFile(f); });
    // What the store cannot do is not offered: exports (and their backdrop), the import, the mic. store.exportKinds
    // narrows the exports (per file and for a sequence's clips); the backdrop goes with the last picture export.
    const EXK = { pdf: "pdf", html: "html", pkg: "package", zip: "zip" };
    menu.querySelectorAll("[data-ex], .an-mseq [data-exall]").forEach((x) => { const k = EXK[x.dataset.ex ?? x.dataset.exall]; if (k && !exportKind(k)) x.remove(); });
    if (!store.importReview) menu.querySelectorAll("[data-ex=import]").forEach((x) => x.remove());
    if (!S.dict) el.querySelector("[data-act=dict]").hidden = true;
    el.querySelector("[data-act=close]").onclick = () => togglePanel(false);
    el.querySelectorAll("[data-rs]").forEach((b) => { b.onclick = () => setStatus(b.dataset.rs); });
    el.querySelector(".an-compose [data-act=shot]").onclick = () => screenshot(false);
    el.querySelector(".an-compose [data-act=region]").onclick = () => screenshot(true);
    el.querySelector("[data-act=add]").onclick = () => addNote();
    // Dictation: the mic dictates into the composer field that was focused last (the note by default).
    el.addEventListener("focusin", (e) => { if (e.target.matches?.(".an-compose textarea")) S.dictTa = e.target; });
    S.dict?.mic(el.querySelector("[data-act=dict]"), () => { const t = S.dictTa; return t && t.isConnected ? t : el.querySelector(".an-compose .an-input"); });
    const inp = el.querySelector(".an-compose .an-input");
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (hotkey(e, "Ctrl+KeyC") && inp.selectionStart === inp.selectionEnd && copyHoveredText()){ e.preventDefault(); return; }  // nothing selected here: the hovered text
      if (hotkey(e, "Enter")){ e.preventDefault(); addNote(); }
      else if (hotkey(e, "Escape")){ e.preventDefault(); inp.blur(); }
    });
    inp.addEventListener("input", () => { inp.style.height = "auto"; inp.style.height = Math.min(160, inp.scrollHeight + 2) + "px"; modeChanged(); });
    // Typing a new note shows the clean picture (with only the new note's drawings).
    inp.addEventListener("focus", modeChanged);
    inp.addEventListener("blur", modeChanged);
    // The second field: the text of the picture the note is made on (this frame / this view), FORMAT.md
    // captions. The note's own text is the topic. Same keys as the note field.
    const cin = el.querySelector(".an-cin");
    cin.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (hotkey(e, "Ctrl+KeyC") && cin.selectionStart === cin.selectionEnd && copyHoveredText()){ e.preventDefault(); return; }  // nothing selected here: the hovered text
      if (hotkey(e, "Enter")){ e.preventDefault(); addNote(); }
      else if (hotkey(e, "Escape")){ e.preventDefault(); cin.blur(); }
    });
    cin.addEventListener("input", () => { cin.style.height = "auto"; cin.style.height = Math.min(120, cin.scrollHeight + 2) + "px"; saveDraft(); modeChanged(); });
    cin.addEventListener("focus", () => { syncDraft(true); modeChanged(); });   // (the picture on screen's text, before typing)
    cin.addEventListener("blur", () => { syncDraft(); modeChanged(); if (S.kind === "video") renderMarks(); });
    el.querySelector(".an-filt").addEventListener("click", (e) => {
      const b = e.target.closest?.("[data-filt]");
      if (!b) return;
      S.filter = b.dataset.filt;
      writeJSON("sight.annotate.filter", S.filter);
      renderPanel();
    });
    // Scrolls like the other lightbox panels: the wheel (native) and middle-drag (index.html attachPanScroll).
    host.panScroll?.(el.querySelector(".an-list"));
    el.querySelector(".an-list").addEventListener("click", onListClick);
    el.querySelector(".an-list").addEventListener("dblclick", onListDblClick);
    // A button on a card in edit mode keeps the text field focused: its blur would save and rebuild the list between
    // the press and the click, and the click would land on a node no longer there.
    el.querySelector(".an-list").addEventListener("mousedown", (e) => {
      if (e.button === 0 && e.target.closest?.(".an-note.editing button, .an-note.editing a[href], [data-edit]")) e.preventDefault();
    });
    bindThumbZoom(el, el.querySelector(".an-list"));
    el.querySelector(".an-pend").addEventListener("click", (e) => {
      const x = e.target.closest?.("[data-rm]");
      if (x){ S.pending.splice(Number(x.dataset.rm), 1); renderPending(); return; }
      const im = e.target.closest?.("img[data-src]");
      if (im) showShot(im.dataset.src);
    });
    lightEl.appendChild(el);
    bindPanelEdge(el, lightEl);  // (after the innerHTML above, which would wipe it)
    return el;
  }
  function focusComposer(){
    if (!panelShown()) togglePanel(true);
    requestAnimationFrame(() => S.ui?.querySelector(".an-compose .an-input")?.focus());
  }
  function dictateNote(){
    if (!panelShown()) togglePanel(true);
    requestAnimationFrame(() => { const t = S.dictTa?.isConnected ? S.dictTa : S.ui?.querySelector(".an-compose .an-input"); if (t) S.dict?.toggle(t); });
  }
  // The notes panel is one switch (S.readOn: the notes button, C), whether drawing or not — the drawing mode
  // neither opens nor closes it. A host without a reading panel (the version compare, host.readPanel false) shows
  // it only while drawing, per S.panelOn (the toolbar's panel button, shown there only).
  function togglePanel(force){
    if (readable()){
      S.readOn = force ?? !S.readOn; writeJSON(readKey, S.readOn);
      // Closing the panel while just watching lets go of the picked note: all the drawings show again.
      if (!S.readOn && !S.on && S.pinFocus){ S.pinFocus = null; paintVisibility(); }
    } else if (S.on){ S.panelOn = force ?? !S.panelOn; writeJSON(panelKey, S.panelOn); }
    syncPanel();
  }
  const readable = () => host.readPanel !== false;
  // A tracker check in flight for a file, or its outcome still to settle (setLock, from index.html openTrkItem): per
  // file id; while that file is open the drawing mode stays off and the panel is covered. `actions` make the banner
  // a question, and the panel opens to ask it (it can be closed; C / the notes button bring it back).
  const LOCKS = new Map();
  const lockOf = () => (S.asset ? LOCKS.get(S.asset.id) : null) || null;
  const locked = () => !!lockOf();
  const panelShown = () => !!S.ui && supported() && (readable() ? S.readOn : S.on && S.panelOn);
  function setLock(aid, text, actions){
    const was = LOCKS.has(aid);
    if (text) LOCKS.set(aid, { text, actions: actions || null });
    else LOCKS.delete(aid);
    if (was && !text && aid === S.asset?.id && !S.loading) setTimeout(trkCheck, 0);   // (trkCheck waits while locked)
    if (locked()){
      if (S.on) toggle(false);
      S.ui?.querySelectorAll(".an-menu").forEach((m) => { m.hidden = true; });
      if (actions?.length && readable() && aid === S.asset?.id) S.readOn = true;   // (not stored: the reader's own choice stays)
    }
    syncPanel();
  }
  function paintLock(){
    const el = S.ui?.querySelector(".an-lock");
    if (!el) return;
    const L = lockOf(), acts = L?.actions || [];
    S.ui.classList.toggle("an-locked", !!L);
    // The CSS only stops the mouse; inert also takes the covered parts out of the keyboard's reach (Tab + Space).
    // A tracker sync running (paintSyncing) shuts the same parts, the lock's own actions too.
    const busy = syncingHere();
    for (const c of [...S.ui.children].filter((c) => !c.classList.contains("an-ph") && !c.classList.contains("an-syncov"))
      .concat([...S.ui.querySelectorAll(".an-ph > button:not([data-act=close]), .an-trks")])) c.inert = busy || (!!L && !c.classList.contains("an-lock"));
    el.hidden = !L;
    el.innerHTML = !L ? "" : `<p>${esc(L.text)}</p>` + (acts.length ? `<div class="an-lock-acts">${acts.map((a, i) =>
      `<button type="button" class="an-ib" data-lockact="${i}">${esc(a.label)}</button>`).join("")}</div>` : "");
    el.querySelectorAll("[data-lockact]").forEach((b) => b.addEventListener("click", (e) => { e.stopPropagation(); acts[+b.dataset.lockact]?.run(); }));
  }
  function syncPanel(){
    const show = panelShown();
    if (S.ui){ S.ui.hidden = !show; S.ui.classList.toggle("an-read", !S.on && !(S.kind === "audio" && can("write"))); }
    paintSyncing();   // (and paintLock)
    paintBadge();
    S.light?.classList.toggle("an-panel-on", show);
    if (show && S.light){
      panelW = Number(readJSON("sight.annotate.panelw", panelW)) || 0; applyPanelW(S.light);  // (the width another annotator instance set)
      panelH = Number(readJSON("sight.annotate.panelh", panelH)) || 0; applyNarrow(S.light);
    }
    paintBar();
    paintBoardPanel();
    if (show) renderPanel();
    else if (S.kind === "audio") renderAudioMarks();   // (closing let go of the picked note)
  }
  // A board has no picture: the panel drops the review state, the picture text, screenshots and every export but
  // "Copy notes as text" (the .srev / PDF / page / ZIP / import formats are per asset, see docs/FORMAT.md).
  function paintBoardPanel(){
    const el = S.ui;
    if (!el) return;
    const b = isBoard();
    el.classList.toggle("an-board", b);
    el.querySelectorAll("[data-ex]:not([data-ex=text])").forEach((x) => { x.hidden = b; });
    el.querySelector(".an-menu:not(.an-trk) > hr").hidden = b;
    el.querySelector(".an-mbg").hidden = b || !picExports();
    // Audio (.an-audio, CSS): no picture — no picture text, screenshot or region, no rendered exports (PDF / page / ZIP), no tracker
    // link (its sync sends pictured frames). The .srev, the text copy and import stay.
    const au = S.kind === "audio";
    el.classList.toggle("an-audio", au);
    if (au){
      el.querySelectorAll("[data-ex=pdf], [data-ex=html], [data-ex=zip]").forEach((x) => { x.hidden = true; });
      el.querySelector(".an-mbg").hidden = true;
    }
    // a link ▾ per connected tracker, none on a board (no media entity) (docs/PLAN-trackers.md decisions 10, 11)
    paintTrkBtns(b || au);
    paintTrkStale();
  }
  // a tracker connected / disconnected in Settings → Trackers (index.html refreshTrackers): its link ▾ comes / goes live
  window.addEventListener("sight-trackers", () => { if (S.ui) paintBoardPanel(); if (S.asset && !S.loading) trkCheck(); });

  // ---- Trackers (docs/ARCHITECTURE.md "Tracker adapters"; ShotGrid: docs/SHOTGRID.md) -------------------------------
  // A link ▾ per connected tracker in the panel header (its adapter's short name: ShotGrid's reads "SG ▾"). Its popover:
  // link this file to one of the tracker's media entities (project + search, or the one its notes already name), then
  // Sync — the adapter's sync pulls the tracker's notes / replies / pictures (merged by /api/review/import), sends the
  // notes written here (pictures = the report's frames with drawings burned in) and stamps the tracker's ids on the
  // rows. Credentials stay on the host's server (Sight: app/trackers.py); this side only talks to store.trackers (one link ▾
  // per connected site, several of one kind included). A store without `trackers` shows no link ▾. The registry
  // (globalThis.SightTrackers) and its adapters are imported by the host (index.html), not here.
  const TRK = () => globalThis.SightTrackers;
  const trkAdapter = (key) => TRK()?.adapter(TRK().split(key)?.kind) || null;
  // a per-site setting (the last project picked): "<the kind's name>@<host>", read falling back to the kind's own
  const trkStoreName = (A, key, n) => TRK().storeName(A, n, undefined, TRK().split(key)?.host);
  const trkStored = (A, key, n) => TRK().readStored((k) => getSetting(k), A, n, undefined, TRK().split(key)?.host);
  // (key: the tracker key; p: "status", "link/<asset id>")
  const trkApi = (key, p, opts) => store.trackers.api(key, p, opts);
  // the connected trackers this page has an adapter for (index.html refreshTrackers → host.trackers)
  const trkConnected = () => store.trackers ? (host.trackers?.() || []).filter((t) => t && TRK()?.adapterOf(t)) : [];
  async function trkClient(key){
    const A = trkAdapter(key);
    const st = await trkApi(key, "status");
    if (!st.configured) throw new Error(`${A.name} is not connected: Settings → Trackers`);
    return { st, A, client: A.serverClient(st.site, key) };
  }
  // The author on a file linked to a tracker signed in with the user's own account (its /api/trackers entry carries the
  // login only then): the user's name there (adapter.userName, once per site and login), the login until it is known.
  const TRK_ME = new Map();   // "<key>|<login>" -> name ("" = none / not known yet)
  function trkMe(t){
    const k = t.key + "|" + t.login;
    if (!TRK_ME.has(k)){
      TRK_ME.set(k, (async () => {
        try { const { A, client } = await trkClient(t.key); const nm = A.userName ? await A.userName(client, t.login) : ""; TRK_ME.set(k, nm); return nm; }
        catch { TRK_ME.delete(k); return ""; }   // (asked again next time)
      })());
    }
    const v = TRK_ME.get(k);
    return typeof v === "string" ? Promise.resolve(v) : v;
  }
  function trkAuthor(){
    if (!S.asset || TRKCHK.aid !== S.asset.id || !TRKCHK.linked.size) return "";
    for (const t of trkConnected()){
      if (!t.login || !TRKCHK.linked.has(t.key)) continue;
      const v = TRK_ME.get(t.key + "|" + t.login);
      if (typeof v !== "string") trkMe(t);
      return (typeof v === "string" && v) || t.login;
    }
    return "";
  }
  // A tracker web page as a link (opens in the browser; a click on it is not a click on its note card: onListClick).
  const extLink = (url, label, bold) => `<a class="an-ext" href="${esc(url)}" target="_blank" rel="noopener">${bold ? `<b>${esc(label)}</b>` : esc(label)}</a>`;
  // Note / reply authors as links to their tracker user pages (the adapter's optional userPages): only on a note synced
  // with a connected site (its data.sg.site), resolved once per site and name ("" = not a user there / not reachable;
  // no connected site yet: asked again at the next paint). A name not known yet is a span (.an-au) that the batch's
  // answer turns into the link in place — no repaint, so a reply or text being typed is left alone.
  const trkUsers = new Map();   // site host -> {map: name -> url | "", want: Set, busy}
  function authorHtml(n, name){
    if (!name) return "";
    const site = n?.data?.sg?.site;
    if (!site || !store.trackers) return esc(name);
    let c = trkUsers.get(site);
    if (!c){ c = { map: new Map(), want: new Set(), busy: false }; trkUsers.set(site, c); }
    if (c.map.has(name)) return c.map.get(name) ? extLink(c.map.get(name), name) : esc(name);
    c.want.add(name);
    if (!c.busy){ c.busy = true; queueMicrotask(() => trkResolveUsers(site, c)); }
    return `<span class="an-au" data-site="${esc(site)}" data-au="${esc(name)}">${esc(name)}</span>`;
  }
  async function trkResolveUsers(site, c){
    let found = false;
    while (c.want.size){
      const names = [...c.want];
      c.want.clear();
      const t = trkConnected().find((t) => { const A = TRK()?.adapterOf(t); return A?.userPages && A.siteHost(t.host || TRK().split(t.key)?.host || "") === site; });
      if (!t) continue;   // (not cached: the trackers list may not be read yet, or the site is connected later)
      let got = new Map();
      try { const { A, client } = await trkClient(t.key); got = await A.userPages(client, names); } catch {}
      names.forEach((nm) => { const u = got.get(nm) || ""; c.map.set(nm, u); if (u) found = true; });
    }
    c.busy = false;
    if (found) S.ui?.querySelectorAll(".an-au").forEach((sp) => {
      const u = sp.dataset.site === site && c.map.get(sp.dataset.au);
      if (u) sp.outerHTML = extLink(u, sp.dataset.au);
    });
  }
  // The header's link buttons, one per connected tracker (none on a board: no media entity to link).
  function paintTrkBtns(board){
    const box = S.ui?.querySelector(".an-trks");
    if (!box) return;
    const list = board || !can("write") ? [] : trkConnected();
    const sig = list.map((t) => t.key).join(" ");
    if (box.dataset.sig !== sig){
      box.dataset.sig = sig;
      box.innerHTML = list.map((t) => { const A = TRK().adapterOf(t);
        return `<button type="button" class="an-ib" data-act="trk" data-tracker="${esc(t.key)}" data-kind="${esc(t.kind)}" title="${TH(t.host ? "trk.btnHost" : "trk.btn", { tracker: esc(A.name), host: esc(t.host || ""), media: esc(A.media.one) })}">${esc(A.short)}${TRK().siteLabel(t, list) ? " · " + esc(TRK().siteLabel(t, list)) : ""} ▾</button>`; }).join("");
      box.querySelectorAll("[data-act=trk]").forEach((b) => { b.onclick = () => openTrk(b.dataset.tracker, b); });
    }
    if (!list.some((t) => t.key === trkState.key)){ const pop = S.ui.querySelector(".an-trk"); if (pop) pop.hidden = true; }
  }
  function openTrk(key, btn){
    const pop = S.ui?.querySelector(".an-trk");
    if (!pop) return;
    if (!pop.hidden && trkState.key === key){ pop.hidden = true; return; }
    if (trkState.key !== key){ Object.assign(trkState, { key, msg: "", picking: false, projects: null, projSite: "" }); }
    // one auto-close entry for the popover, anchored at the button that opened it this time (the buttons are
    // re-made when the trackers change: a gone anchor closes it)
    const ent = host.registerAutoClose?.(pop, () => { pop.hidden = true; }, btn);
    if (ent){ ent.anchor = btn; ent.armed = false; }
    pop.hidden = false;
    S.ui.querySelector(".an-menu:not(.an-trk)").hidden = true;
    trkPaint();
  }
  async function trkPaint(){
    const box = S.ui?.querySelector(".an-trk");
    if (!box || box.hidden || !S.asset) return;
    const key = trkState.key, A = trkAdapter(key);
    if (!A){ box.hidden = true; return; }
    const aid = S.asset.id;
    if (trkState.aid !== aid){ trkState.aid = aid; trkState.msg = ""; trkState.picking = false; }
    let st, cur;
    try { [st, cur] = await Promise.all([trkApi(key, "status"), trkApi(key, `link/${encodeURIComponent(aid)}`)]); }
    catch (e){ if (trkState.key === key) box.innerHTML = `<div class="an-mlbl">${esc(e.message)}</div>`; return; }
    if (S.asset?.id !== aid || trkState.key !== key) return;
    const msg = trkState.msg ? `<div class="an-trkmsg">${trkState.msg}</div>` : "";
    if (!st.configured){ box.innerHTML = `<div class="an-mlbl">${TH("trk.notConnected", { tracker: esc(A.name) })}</div>`; return; }
    const L = cur.link, busy = trkState.busy === key;
    if (L && !trkState.picking){
      const last = cur.state?.last ? fmtDate(cur.state.last) : T("trk.never");
      // (the media entity, the entity it is on and the project open their tracker pages when the adapter has them)
      const pages = A.linkPages?.(L) || [], pg = (k) => pages.find((p) => p.kind === k);
      const media = pg("media") ? extLink(pg("media").url, pg("media").label, true) : `<b>${esc(A.linkLabel(L))}</b>`;
      const rest = pages.length ? pages.filter((p) => p.kind !== "media").map((p) => extLink(p.url, p.label))
        : A.linkProject(L) ? [esc(A.linkProject(L))] : [];
      box.innerHTML = `<div class="an-mlbl">${TH("trk.linkedTo", { name: media })}${rest.map((h) => " · " + h).join("")}<br>${TH("trk.lastSync", { date: esc(last) })}</div>
        <button type="button" data-trk="sync" ${trkState.busy ? "disabled" : ""}>${busy ? `<span class="ld">${TH("trk.syncing")}</span>` : TH("trk.sync")}</button>
        <button type="button" data-trk="pick">${TH("trk.relink", { media: esc(A.media.one) })}</button>
        <button type="button" data-trk="unlink">${TH("trk.unlink")}</button>${msg}`;
      box.querySelector("[data-trk=sync]").classList.toggle("stale", trkStale(key));
    } else {
      // Pick: the media entity the notes already name (sent from another machine / the phone), or project + search.
      const known = A.linkedIdOf(S.items ? [...S.items.values()] : [], A.siteHost(st.site));
      const stem = (S.asset.name || "").replace(/\.[^.]+$/, "");
      box.innerHTML = `<div class="an-mlbl">${TH("trk.linkFile", { name: `<b>${esc(S.asset.name)}</b>`, tracker: esc(A.name), media: esc(A.media.one) })}</div>
        ${known ? `<button type="button" data-trk="known">${TH("trk.known", { media: esc(A.media.one), id: esc(known) })}</button>` : ""}
        <select class="an-trkproj"><option value="">${TH("trk.loadingProjects")}</option></select>
        <input class="an-trkq" type="search" placeholder="${TH("trk.search", { media: esc(A.media.one) })}" value="${esc(stem)}" spellcheck="false">
        <div class="an-trklist"></div>
        ${L ? `<button type="button" data-trk="back">${TH("trk.cancel")}</button>` : ""}${msg}`;
      const sel = box.querySelector(".an-trkproj"), q = box.querySelector(".an-trkq"), list = box.querySelector(".an-trklist");
      q.addEventListener("keydown", (e) => { e.stopPropagation(); if (hotkey(e, "Enter")) find(); });
      let timer = 0;
      q.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(find, 400); });
      sel.onchange = () => { try { host.putSetting(trkStoreName(A, key, "project"), sel.value); } catch {} find(); };
      async function find(){
        if (!sel.value){ list.innerHTML = ""; return; }
        list.innerHTML = `<div class="an-mlbl"><span class="ld">${TH("trk.searching")}</span></div>`;
        try {
          const { client } = await trkClient(key);
          let vs = await A.findMedia(client, sel.value, q.value.trim());
          if (!vs.length && q.value.trim()){ const short = q.value.trim().replace(/[_. -]*v\d+$/i, ""); if (short !== q.value.trim()) vs = await A.findMedia(client, sel.value, short); }
          list.innerHTML = vs.length ? vs.map((v) => `<button type="button" data-rec="${esc(A.recordId(v))}">${esc(A.recordName(v))}${A.recordSub(v) ? ` <small>${esc(A.recordSub(v))}</small>` : ""}</button>`).join("")
            : `<div class="an-mlbl">${TH("trk.noneFound", { media: esc(A.media.one) })}</div>`;
          list.querySelectorAll("[data-rec]").forEach((b) => { b.onclick = () => trkLink(key, b.dataset.rec); });
        } catch (e){ list.innerHTML = `<div class="an-mlbl">${esc(e.message)}</div>`; }
      }
      try {
        const { client } = await trkClient(key);
        if (trkState.projSite !== st.site){ trkState.projects = null; trkState.projSite = st.site; }
        const ps = trkState.projects || (trkState.projects = await A.projects(client));
        if (S.asset?.id !== aid || trkState.key !== key) return;
        let want = ""; try { want = trkStored(A, key, "project") || ""; } catch {}
        sel.innerHTML = `<option value="">${TH("trk.project")}</option>` + ps.map((p) => `<option value="${esc(p.id)}">${esc(p.name || "#" + p.id)}</option>`).join("");
        if (ps.some((p) => String(p.id) === want)){ sel.value = want; find(); }
      } catch (e){ sel.innerHTML = `<option value="">${esc(e.message)}</option>`; }
    }
    box.querySelectorAll("[data-trk]").forEach((b) => {
      b.onclick = () => {
        const a = b.dataset.trk;
        if (a === "sync") trkSync(key);
        else if (a === "pick"){ trkState.picking = true; trkState.msg = ""; trkPaint(); }
        else if (a === "back"){ trkState.picking = false; trkPaint(); }
        else if (a === "known") trkLink(key, A.linkedIdOf([...S.items.values()], A.siteHost(st.site)));
        else if (a === "unlink") trkApi(key, `link/${encodeURIComponent(aid)}`, { method: "DELETE" }).then(() => { if (TRKCHK.aid === aid) TRKCHK.linked.delete(key); trkState.msg = ""; trkPaint(); });
      };
    });
  }
  async function trkLink(key, id){
    const aid = S.asset?.id;   // (the file the pick was made on: another one opened meanwhile is not linked)
    try {
      if (!aid) return;
      const { client, A } = await trkClient(key);
      const link = await A.loadLink(client, id);
      await trkApi(key, `link/${encodeURIComponent(aid)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ link }) });
      if (TRKCHK.aid === aid && S.asset?.id === aid){ TRKCHK.linked.add(key); const t = trkConnected().find((x) => x.key === key); if (t?.login) trkMe(t); }
      if (trkState.key === key){ trkState.picking = false; trkState.msg = TH("trk.linked", { name: `<b>${esc(A.linkLabel(link))}</b>` }); }
    } catch (e){ if (trkState.key === key) trkState.msg = esc(e.message); }
    trkPaint();
  }
  // The notes' pictures for the tracker: the report's frames / views with the drawings burned in, then attached pictures.
  async function trkPictures(ids, opt){
    const want = new Set(ids), out = new Map(), skip = opt?.skipShots || new Set();
    const rep = await gatherReport(false, true);
    const blob = async (u) => (await fetch(u)).blob();
    for (const n of rep.notes){
      if (!want.has(n.id)) continue;
      const list = [];
      if (n.frame) list.push({ blob: await blob(n.frame), name: n.frameFile || "frame" });
      for (const m of n.more || []) if (m.frame) list.push({ blob: await blob(m.frame), name: m.file || "frame" });
      for (const sid of n.shots || []){ if (skip.has(sid)) continue; try { list.push({ blob: await store.shotBlob(sid), name: sid }); } catch {} }
      out.set(n.id, list);
    }
    return out;
  }
  async function trkSync(key){
    if (!S.asset || trkState.busy || TRK_SYNCING.has(S.asset.id) || exportBusy() || !allowed("write")) return;
    const a = S.asset, aid = a.id, A = trkAdapter(key);
    TRK_SYNCING.add(aid);
    trkState.busy = key; trkState.busyAid = aid; trkState.msg = ""; trkPaint(); paintSyncing();
    const say = (m) => { if (trkState.key === key) trkState.msg = m; };
    try {
      await flush();
      const { st, client } = await trkClient(key);
      const cur = await trkApi(key, `link/${encodeURIComponent(aid)}`);
      if (!cur.link) throw new Error(T("trk.notLinked", { media: A.media.one }));
      const asset = { id: a.id, name: a.name, path: a.path, ext: a.ext, kind: a.kind, size: a.size, mtime: a.mtime, width: a.width, height: a.height, duration: a.duration };
      const res = await A.sync({
        client, link: cur.link, asset, fps: S.fps, state: cur.state, settings: st,
        getRows: () => store.trackers.rows(aid),  // tombstones: a note deleted here stays deleted
        importPackage: (pkg) => store.trackers.importPackage(pkg),
        pictures: (ids, opt) => S.asset?.id === aid ? trkPictures(ids, opt) : new Map(),
        progress: (t) => toast(`<span class="ld" style="--ld-d:${-Math.round(performance.now())}ms">${esc(t)}</span>`, 60000),  // (the phase: .ld in index.html)
      });
      if (TRKCHK.aid === aid) TRKCHK.remote.delete(key);   // (read again by load() below: the old read would paint it amber meanwhile)
      await trkApi(key, `link/${encodeURIComponent(aid)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ state: res.state }) });
      const p = res.pulled, q = res.pushed, from = A.name;
      const parts = [p.added && T("trk.pulledNew", { count: p.added, tracker: from }), p.updated && T("trk.pulledUpd", { count: p.updated, tracker: from }), q.notes && T("trk.sent", { count: q.notes }),
        q.updated && T("trk.pushedUpd", { count: q.updated, tracker: from }), q.replies && T("trk.repliesSent", { count: q.replies }), q.pictures && T("trk.picsSent", { count: q.pictures })].filter(Boolean);
      if (res.skipped) parts.push(T("trk.skipped", { count: res.skipped, media: A.media.one }));
      say((parts.map(esc).join(" · ") || TH("trk.upToDate")) + (res.errors.length ? `<br><span class="an-trkerr">${res.errors.map(esc).join("<br>")}</span>` : ""));
      toast(res.errors.length ? TH("trk.problems", { tracker: esc(A.name), count: res.errors.length, short: esc(A.short) }) : TH("trk.done", { tracker: esc(A.name), parts: esc(parts.join(" · ") || T("trk.upToDateLc")) }), 4000);
      if (S.asset?.id === aid){ S.undo = []; S.redo = []; obForget(aid); await load(S.asset); }
      host.onReviewChanged?.(aid, { tracker: key });   // (the tracker's side may have changed too: Sight's tracker tiles)
    } catch (e){
      console.warn(e);
      if (S.asset?.id === aid) trkCheck();   // (a sync that failed half way: compare again)
      host.onReviewChanged?.(aid, { tracker: key });   // (a sync that failed half way may have sent some of it)
      say(`<span class="an-trkerr">${esc(e.message || T("trk.syncFailed"))}</span>`);
      toast(TH("trk.failed", { tracker: esc(A.name) }), 3000);
    } finally {
      TRK_SYNCING.delete(aid);
      trkState.busy = ""; trkState.busyAid = ""; trkPaint(); paintSyncing();
      if (S.asset && S.asset.id !== aid) trkCheck();   // (the file open now may have waited for this sync to sync itself)
    }
  }
  // While a sync runs the panel is shut (inert, dimmed) under a "Syncing…" cover: its notes are about to be replaced
  // by the merged ones (load() after the sync), so an edit made meanwhile would be lost. The header's close stays live.
  // (busy for the file shown: a sync of another file, left meanwhile, does not shut this one)
  function syncingHere(){ return !!trkState.busy && trkState.busyAid === S.asset?.id; }
  function paintSyncing(){
    const el = S.ui;
    if (!el) return;
    const on = syncingHere();
    el.classList.toggle("an-syncing", on);
    const cov = el.querySelector(".an-syncov");
    if (cov){ cov.hidden = !on; if (on) cov.style.top = (el.querySelector(".an-ph")?.offsetHeight || 45) + "px"; }
    paintLock();   // (sets inert for the lock and the sync alike)
  }
  // ---- Out of sync with the tracker (owner, 2026-12-02) ---------------------------------------------------------------
  // A tile's "N open" chip counts the tracker's notes (adapter.openNotes), but the file holds them only once synced, so
  // the lightbox could show none. When a linked file opens: the tracker's notes on its media entity are read once
  // (TRKCHK.remote, per tracker key), then
  //   - the file has no notes here and the tracker has some → synced at once (once per file and tracker a session:
  //     a sync that brings nothing in must not loop through load());
  //   - otherwise, while they differ (a note on one side only, or open on one and done on the other) the tracker's
  //     link button is painted amber (.stale, its title says so) and Sync in its popover is marked, until a sync.
  // The comparison is local after the read (paintTrkStale on every panel render), so a note written here turns it amber
  // at once. Keys: adapter.noteKey, as the tiles' openCount; a note deleted here (a tombstone: it stays deleted, the
  // sync does not bring it back) is not counted as missing.
  // Not while the file is locked (index.html openTrkItem: a tracker copy being checked / replaced, or gone from the
  // tracker) — setLock checks again when the lock goes. The read waits a moment: flipping through files reads only
  // the one stopped on.
  async function trkCheck(){
    const a = S.asset, gen = ++TRKCHK.gen;
    if (!a || isBoard() || S.kind === "audio" || !can("write") || !store.trackers || locked()){ TRKCHK.aid = a?.id || ""; TRKCHK.remote = new Map(); TRKCHK.linked = new Set(); paintTrkStale(); return; }
    const aid = a.id;
    if (TRKCHK.aid !== aid){ TRKCHK.aid = aid; TRKCHK.remote = new Map(); TRKCHK.linked = new Set(); paintTrkStale(); }
    const list = trkConnected().filter((t) => trkAdapter(t.key)?.openNotes && trkAdapter(t.key)?.noteKey);
    if (!list.length) return;
    await new Promise((r) => setTimeout(r, 300));
    if (gen !== TRKCHK.gen || S.asset?.id !== aid) return;
    for (const t of list){
      const key = t.key, A = trkAdapter(key);
      if (!A?.openNotes || !A.noteKey) continue;
      let cur, st, remote, rows;
      try {
        cur = await trkApi(key, `link/${encodeURIComponent(aid)}`);
        if (gen !== TRKCHK.gen) return;
        if (!cur?.link){ TRKCHK.remote.delete(key); TRKCHK.linked.delete(key); continue; }
        TRKCHK.linked.add(key);
        if (t.login) await trkMe(t);   // (the author's name ready before a note is written: reviewer())
        const c = await trkClient(key);
        st = c.st;
        const id = A.linkId(cur.link);
        const m = await A.openNotes(c.client, [id], { settings: st });
        remote = m.get(id) ?? m.get(Number(id)) ?? m.get(String(id));
        rows = remote ? await store.trackers.rows(aid) : null;
      } catch (e){ console.warn(e); continue; }
      if (gen !== TRKCHK.gen || S.asset?.id !== aid) return;
      if (!Array.isArray(remote)){ TRKCHK.remote.delete(key); continue; }   // the tracker could not answer for it
      const site = A.siteHost(st.site), state = cur.state || {};   // (not `host`: that is the page's host object)
      const goneKeys = (Array.isArray(rows) ? rows : []).filter((r) => r && r.kind === "note" && r.deleted_at != null)
        .map((r) => A.noteKey({ id: r.id, open: false, data: r.data || {} }, state, site));
      const gone = new Set(goneKeys.filter((k) => k != null && k !== false));
      // a deleted copy of a tracker note another file holds (key false): it stays deleted, so it covers one missing note
      const goneCopies = goneKeys.filter((k) => k === false).length;
      TRKCHK.remote.set(key, { list: remote, state, host: site, gone, goneCopies });
      if (!notesSorted().length && remote.some((n) => !gone.has(n.key)) && !TRK_AUTO.has(aid + "|" + key) && !trkState.busy && !TRK_SYNCING.has(aid)
          && !S.loading && !S.loadFailed && !locked() && !S.gathering && !host.exportBusy?.()){
        TRK_AUTO.add(aid + "|" + key);
        paintTrkStale();
        trkSync(key);   // (its load() checks again)
        return;
      }
    }
    paintTrkStale();
  }
  // Does this file's review differ from what tracker `key` has? (false: not read / not linked)
  function trkStale(key){
    const r = TRKCHK.remote.get(key), A = trkAdapter(key);
    if (!r || !A || TRKCHK.aid !== S.asset?.id) return false;
    const rk = new Map(r.list.filter((n) => !r.gone.has(n.key)).map((n) => [n.key, !!n.open])), seen = new Set();
    let copies = r.goneCopies || 0;
    for (const n of notesSorted()){
      const open = (n.data.status || "open") !== "done";
      const k = A.noteKey({ id: n.id, open, data: n.data }, r.state, r.host);
      // a copy of a tracker note another linked file holds (Coreline's state.foreign: its source key is not kept, so
      // the copies only cover as many of the tracker's notes missing here as there are copies)
      if (k === false){ copies++; continue; }
      if (k == null || !rk.has(k) || rk.get(k) !== open) return true;
      seen.add(k);
    }
    let missing = 0;
    for (const k of rk.keys()) if (!seen.has(k)) missing++;
    return missing > copies;
  }
  function paintTrkStale(){
    const box = S.ui?.querySelector(".an-trks");
    if (!box) return;
    for (const b of box.querySelectorAll("[data-tracker]")){
      const on = trkStale(b.dataset.tracker);
      if (b.classList.contains("stale") === on) continue;
      b.classList.toggle("stale", on);
      if (on){ b.dataset.title0 = b.title; b.title = T("trk.stale") + "\n" + b.title; }
      else if (b.dataset.title0 != null){ b.title = b.dataset.title0; delete b.dataset.title0; }
    }
    const sync = S.ui.querySelector(".an-trk:not([hidden]) [data-trk=sync]");
    if (sync) sync.classList.toggle("stale", trkStale(trkState.key));
  }
  // Drawings a new note picks up: every drawing not attached to a note yet, on any frame / view and from any
  // time — a note may hold drawings on several frames of a video or views of a 3D model (each keeps its own ctx),
  // and nothing is left hanging loose: a sketch left from an earlier opening of the file (drawn, never added) or
  // one an undo took off its note goes into the next note too (0.46.3). The panel's line counts the ones off
  // screen ("on other frames / views"). (The compose mode still counts only the recent ones: S.composeSince,
  // S.adopt — an old sketch alone does not keep the picture clean.)
  const pendingDrawings = () => [...S.items.values()].filter((it) => isDrawing(it) && !it.data.note);
  function renderPanel(){
    if (S.kind === "audio") renderAudioMarks();   // (the picked note's ring: Esc, a click on the empty list, closing)
    const el = S.ui;
    if (!el || el.hidden) return;
    const all = notesSorted(), num = new Map(all.map((n, i) => [n.id, i + 1]));
    const stOf = (n) => n.data.status === "done" ? "done" : n.data.status === "progress" ? "progress" : "open";
    const tally = { all: all.length, open: 0, progress: 0, done: 0 };
    for (const n of all) tally[stOf(n)]++;
    if (!(S.filter in tally)) S.filter = "all";
    const filt = el.querySelector(".an-filt");
    filt.hidden = !all.length;
    filt.innerHTML = [["all", "filter.all"], ["open", "filter.open"], ["progress", "filter.progress"], ["done", "filter.done"]].map(([k, l]) =>
      `<button type="button" data-filt="${k}" class="${S.filter === k ? "on" : ""}">${TH(l)}<i class="an-fc ${k}${tally[k] ? "" : " zero"}">${tally[k]}</i></button>`).join("");
    const notes = S.filter === "all" ? all : all.filter((n) => stOf(n) === S.filter);
    // Without "write" the panel is read-only (no edit / reply / delete); without "noteState" the state switches are off.
    const W = can("write"), NS = can("noteState") ? "" : " disabled";
    const list = el.querySelector(".an-list");
    const scroll = list.scrollTop;
    // Edit mode (editNote) lasts while its note is picked and writable. The live text field is carried over into the
    // new card (caret and focus kept), so a change made meanwhile (a × here, a drawing added) does not end the typing.
    const ned = list.querySelector("textarea.an-nedit[data-ned]");
    if (S.editId && (!W || S.pinFocus !== S.editId || S.items.get(S.editId)?.kind !== "note")){
      // (a text typed and not saved yet is saved after this render: the field still has the focus, so its blur has
      // not saved it; an unfocused field saved on its blur — saving it again could undo a live update)
      if (ned && ned.dataset.ned === S.editId && !ned.dataset.ended && document.activeElement === ned){ const id = S.editId, v = ned.value; ned.dataset.ended = "1"; queueMicrotask(() => saveNoteText(id, v)); }
      S.editId = null;
    }
    // (only while it has the focus: left, it saved on its blur, and a new one shows the note's text as it is now —
    // a live update may have changed it)
    const nedKeep = ned && S.editId && ned.dataset.ned === S.editId && !ned.dataset.ended && document.activeElement === ned ? ned : null;
    const nedFocus = !!nedKeep, nedSel = nedKeep ? [nedKeep.selectionStart, nedKeep.selectionEnd] : null;
    NED.rendering = true;   // (removing a focused field may fire its blur: not a save, not the end of editing)
    try {
    list.innerHTML = !all.length ? "" : !notes.length ? `<div class="an-hint"><p>${TH(S.filter === "done" ? "notes.noneDone" : S.filter === "progress" ? "notes.noneProgress" : "notes.noneOpen")}</p></div>` : notes.map((n) => {
      const i = num.get(n.id) - 1;
      const d = n.data, done = d.status === "done", prog = d.status === "progress";
      const shots = (d.shots || []).map((sid) => { const ct = RC.captionOf(d, { shot: sid }); return `<span class="an-shotw${ct ? " an-hascap" : ""}" data-src="${store.shotUrl(sid)}" data-shot="${sid}" title="${ct ? esc(ct) : TH("note.shot.title")}"><img src="${store.shotUrl(sid)}" alt="" loading="lazy" draggable="false"></span>`; }).join("");
      const ctx = ctxLabel(noteCtx(n));
      return `<div class="an-note${done ? " done" : prog ? " prog" : ""}${S.pinFocus === n.id ? " on" : ""}${S.editId === n.id ? " editing" : ""}" data-id="${n.id}">
        <div class="an-nh"><span class="an-nn">${i + 1}</span>${ctx ? `<button type="button" class="an-nctx" data-go="${n.id}" title="${TH("note.goTo")}">${S.kind === "model3d" ? ICON.view : ""}${esc(ctx)}</button>` : ""}<span class="an-nwho">${authorHtml(n, d.author)}${d.author ? " · " : ""}${esc(fmtDate(d.created))}</span>
          ${W ? `<button type="button" class="an-ib sm an-nedb${S.editId === n.id ? " on" : ""}" data-edit="${n.id}" title="${TH(S.editId === n.id ? "note.editDone.title" : "note.edit.title")}">${ICON.pencil}</button>
          <button type="button" class="an-ib sm" data-reply="${n.id}" title="${TH("note.reply.title")}">${ICON.reply}</button>` : ""}
          <button type="button" class="an-ib sm${prog ? " on" : ""}" data-prog="${n.id}" title="${TH(prog ? "note.unprog.title" : "note.prog.title")}"${NS}>${ICON.prog}</button>
          <button type="button" class="an-ib sm${done ? " on" : ""}" data-done="${n.id}" title="${TH(done ? "note.reopen.title" : "note.resolve.title")}"${NS}>${ICON.check}</button>
          ${W ? `<button type="button" class="an-ib sm" data-del="${n.id}" title="${TH("note.del.title")}">${ICON.trash}</button>` : ""}</div>
        ${S.editId === n.id ? `<div class="an-ned-slot"></div>` : `<div class="an-nt" title="${TH("note.text.title")}">${esc(d.text || "") || `<i class="an-empty">${TH("note.empty")}</i>`}</div>`}
        ${picGrid(notePreview(n) + shots)}
        ${captionsHtml(n)}
        ${d.from ? `<div class="an-nmeta">${TH("note.from", { name: esc(d.from.name || T("note.prevVersion")) })}</div>` : ""}
        ${Array.isArray(d.compare?.ids) && d.compare.ids.length > 1 && host.openCompareSession ? `<div class="an-nmeta"><button type="button" class="an-cmpb" data-cmp="${n.id}" title="${TH("note.compare.title")}">${TH("note.compare", { count: d.compare.ids.length })}</button></div>` : ""}
        ${repliesHtml(n)}
      </div>`;
    }).join("");
    if (!all.length && isBoard()) list.innerHTML = `<div class="an-hint"><p>${TH("notes.none")}</p><p>${TH("notes.hintBoard")}</p><p>${TH("notes.hintKeys", { key: "<b>?</b>" })}</p></div>`;
    else if (!all.length) list.innerHTML = `<div class="an-hint"><p>${TH("notes.none")}</p><p>${TH(S.kind === "model3d" ? "notes.hint3d" : S.kind === "video" ? "notes.hintVideo" : S.kind === "audio" ? "notes.hintAudio" : "notes.hintPicture")}</p><p>${TH("notes.hintKeys", { key: "<b>?</b>" })}</p></div>`;
    paintNoteEdit(list, nedKeep, nedFocus, nedSel);
    } finally { NED.rendering = false; }
    list.scrollTop = scroll;
    renderViews();
    renderPending();
    renderVersions();
    paintStatus();
    paintTrkStale();
  }
  // ---- note previews: the clean picture / video frame with the note's drawings over it (vector,
  // nothing burned in) ---------------------------------------------------------------------------
  // A video note drawn on several frames: one preview per frame, in time order (each with its frame
  // number in the corner).
  // 3D: a note's pictures are a still of the view from each camera its drawings were made from (the note's
  // own view first), the drawings over it, as a video note's frames. A still is taken once per view and
  // kept (cleared with the video previews, resetPF); the camera goes back right after. A still does not
  // follow the lights: changing the shading does not re-render it (the lights are the viewer's at the
  // moment the still is first taken). The still is taken at the view's own explode (the live one when the
  // view has none), so it matches the drawings made there whatever the slider says now. Explode changes
  // the geometry, so it is in the key; lights are not. PIC3 maps asset + view + camera + hidden meshes +
  // explode to the data URL.
  const PIC3 = new Map();
  function view3dPic(vk, explode){
    const v = S.views.get(vk);
    if (!v || !S.b3) return null;
    const ex = explode ?? v.explode ?? host.getV3D?.()?.explode ?? 0;
    const id = S.asset?.id + "|" + vk + "|" + JSON.stringify(v.cam) + "|" + JSON.stringify(v.hidden) + "|x" + ex + "|a" + JSON.stringify(v.anim);
    const tok = "m" + npHash(id);  // its stored copy (PF.disk, npPut)
    pfAsset();
    if (PF.collect){ PF.collect.add(tok); return null; }
    const hit = PIC3.get(id);
    if (hit) return hit;
    if (PF.disk?.has(tok)){ const u = npUrl(tok); PIC3.set(id, u); return u; }
    // No camera move while a drag (orbit, stroke) is on; the picture comes with the next refresh.
    if (S.drag) return null;
    const save = curCam();
    if (!save) return null;
    const same = camMatch(save, v.cam);
    // The view's meshes (hidden ones stay hidden in its picture), then the live ones back.
    const saveHid = curHidden(), moveMeshes = v.hidden != null && !sameHidden(v.hidden, saveHid) && !!S.b3.setHidden;
    if (!same) S.b3.setCam(v.cam);
    if (moveMeshes) S.b3.setHidden(v.hidden);
    // The view's animation pose for the still only (withAnim puts the live pose back, playing or not).
    const src = v.anim && S.b3.withAnim ? S.b3.withAnim(v.anim, () => S.b3.capture(ex)) : S.b3.capture(ex);
    if (moveMeshes) S.b3.setHidden(saveHid);
    let url = null;
    if (src?.width && src?.height){
      const sc = Math.min(1, NP_SIDE / Math.max(src.width, src.height));
      const cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.round(src.width * sc)); cv.height = Math.max(1, Math.round(src.height * sc));
      cv.getContext("2d").drawImage(src, 0, 0, cv.width, cv.height);
      url = cv.toDataURL("image/jpeg", 0.82);
      npPut(tok, cv);
    }
    if (!same) S.b3.setCam(save);
    if (url) PIC3.set(id, url);
    return url;
  }
  // A 3D note's views: its own view (vk0, the big picture, the export's main frame) first when it has a drawing, the rest in the order they
  // got their drawings (each view by the note's first drawing there), so a view added later (the + block, a drawing in
  // edit mode) comes last (0.179.4; was view-number order, which put a lower-numbered view first). Views with no drawing
  // of the note (a picture text only) follow, by view number. Sorts in place.
  function viewsByDrawn(vks, own, vk0){
    const first = new Map();
    for (const it of own){ const k = it.data.ctx?.vk || vk0, c = it.data.created || 0; if (k && !(first.get(k) <= c)) first.set(k, c); }
    const at = (k) => (k === vk0 && first.has(k) ? -Infinity : first.has(k) ? first.get(k) : Infinity);
    return vks.sort((a, b) => (at(a) === at(b) ? 0 : at(a) - at(b)) || viewNumber(a) - viewNumber(b));
  }
  function view3dPreviews(n){
    if (!S.b3) return "";
    const own = [...S.items.values()].filter((it) => isDrawing(it) && it.data.note === n.id && !it.data.reply);
    const vk0 = n.data.ctx?.vk || null, vks = [];
    own.forEach((it) => { const k = it.data.ctx?.vk || vk0; if (k && !vks.includes(k)) vks.push(k); });
    viewsByDrawn(vks, own, vk0);
    return vks.map((vk) => view3dBox(n, own.filter((it) => (it.data.ctx?.vk || vk0) === vk), vk === vk0 ? "" : " sm", vk === vk0 ? null : vk)).join("");
  }
  // One picture: the render from `vk`, drawn over in the 3D host's units (1000 high, origin at the
  // centre); `goVk` (another view than the note's own) makes a click go there.
  function view3dBox(n, list, cls, goVk){
    const g = geom();
    if (!list.length || !g?.w || !g?.h) return "";
    const vk = goVk || n.data.ctx?.vk || null;
    const url = view3dPic(vk, explodeOf(vk, [n, ...list]));
    const vw = g.w * 1000 / g.h;
    const img = url ? `<img src="${url}"${npAttr(url)} alt="">` : "";
    const ct = RC.captionOf(n.data, { vk });
    return `<div class="an-nprev${cls}${ct ? " an-hascap" : ""}"${goVk ? ` data-vk="${goVk}"` : ""} style="aspect-ratio:${g.w} / ${g.h}" title="${ct ? esc(ct) : TH(goVk ? "prev.goView" : "prev.show")}">${img}<svg viewBox="${-vw / 2} -500 ${vw} 1000" preserveAspectRatio="xMidYMid slice">${RC.svgMarkup(list, numOf)}</svg></div>`;
  }
  function notePreview(n){
    // A comparison note's picture is the screenshot of the comparison. The selected file's frame would show one layer.
    if (n.data?.compare && (n.data.shots || []).length) return "";
    if (S.kind === "model3d") return view3dPreviews(n);
    if (isBoard()) return boardPreview(n);
    if (!S.b2 || (S.kind !== "image" && S.kind !== "psd" && S.kind !== "video")) return "";
    const own = [...S.items.values()].filter((it) => isDrawing(it) && it.data.note === n.id && !it.data.reply);
    // A picture: one per drawing sheet of the note (the main one, the ones its + block added).
    if (S.kind !== "video"){
      const cur = S.pinFocus === n.id ? curSheet() : undefined;
      return noteSheets(n).map((pg) => previewBox(n, own.filter((it) => pgOf(it) === pg), pg === cur ? " an-curpg" : "", null, !!pg, pg)).join("");
    }
    // (A frame with only a picture text shows too: keep.) No fallback frame (0.178): a note whose drawings are all
    // gone, or a text-only one, shows no clean frame — as a picture note without drawings shows nothing, and as each
    // other frame's picture goes with its last drawing. Its place on the timeline still comes from noteFrames().
    return noteFrames(n, false).map((t) => previewBox(n, own.filter((it) => it.data.ctx?.t != null && sameFrame(it.data.ctx.t, t)), "", t, true)).join("");
  }
  // A note's / reply's pictures (its frames with the drawings, attached pictures): one grid of equal
  // squares, each cut to fill (as the phone app shows them), as many to a row as fit at the size
  // set by the zoom drag on the list — the library grid's thumbnail zoom (host.zoomSettings(): the Zoom button,
  // any direction, Speed, Invert; without it the right button), kept with the settings ("sight.annotate.thumb").
  // A board note's picture: the board rectangle it was written at (ctx.bv; an older note: its drawings' bounds)
  // with its drawings in it, vector, over the board's colour. A click flies the camera there (flyToNote).
  function boardPreview(n){
    const own = [...S.items.values()].filter((it) => isDrawing(it) && it.data.note === n.id && !it.data.reply);
    let r = n.data.ctx?.bv;
    if (!(r?.w > 0 && r?.h > 0)){
      if (!own.length) return "";
      let b = null;
      for (const it of own){ const x = boundsOf(it); b = b ? [Math.min(b[0], x[0]), Math.min(b[1], x[1]), Math.max(b[2], x[2]), Math.max(b[3], x[3])] : x.slice(); }
      const p = Math.max(20, 0.08 * Math.max(b[2] - b[0], b[3] - b[1]));
      r = { x: b[0] - p, y: b[1] - p, w: b[2] - b[0] + 2 * p, h: b[3] - b[1] + 2 * p };
    }
    return `<div class="an-nprev an-bprev" data-bv="${esc(n.id)}" style="aspect-ratio:${r2(r.w)} / ${r2(r.h)}" title="${TH("prev.goBoard")}"><svg viewBox="${r2(r.x)} ${r2(r.y)} ${r2(r.w)} ${r2(r.h)}" preserveAspectRatio="xMidYMid meet">${RC.svgMarkup(own, numOf)}</svg></div>`;
  }
  const picGrid = (html) => html ? `<div class="an-pics">${html}</div>` : "";
  const THUMB = [40, 320, 62];  // min, max, default (px): four to a row in the panel
  const clampThumb = (n) => Math.round(Math.min(THUMB[1], Math.max(THUMB[0], Number(n) || THUMB[2])));
  let noteThumb = clampThumb(readJSON("sight.annotate.thumb", THUMB[2])), thumbSave = 0;
  function bindThumbZoom(panel, list){
    const apply = () => panel.style.setProperty("--an-thumb", noteThumb + "px");
    apply();
    let drag = null;
    const zs = () => host.zoomSettings?.() || {};
    const BIT = { 1: 4, 2: 2 }; // PointerEvent.button → its bit in .buttons
    // Capture phase: with the zoom on the middle button this press is ours, not the panel's middle-drag scroll
    // (host.panScroll, bound earlier on the list); _panScroll tells that one to leave it.
    list.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "mouse") return;
      const b = dragButtons(zs());
      const zoom = e.button === b.zoom, pan = e.button === b.pan && b.pan === 2; // (a middle pan is the panel's scroll)
      if (!zoom && !pan) return;
      e._panScroll = true;
      e.preventDefault();
      drag = { id: e.pointerId, bit: BIT[e.button], zoom, x: e.clientX, y: e.clientY, size: noteThumb, fine: e.shiftKey, st: list.scrollTop, moved: false };
      try { list.setPointerCapture(e.pointerId); } catch {}
    }, true);
    list.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      if (!(e.buttons & drag.bit)){ end(e); return; }  // let go outside the window
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 3) return;
      drag.moved = true;
      if (!drag.zoom){ list.scrollTop = drag.st - dy; setCursor(list, "gesture", "pan"); return; }
      // The viewers' zoom drag (Shift slower, rebased without a jump), as a factor on the size at the press.
      const f = zoomFactorDrag(dx, dy, zs(), drag.fine);
      if (f !== 1) setCursor(list, "gesture", zoomCursor(f));
      const n = clampThumb(drag.size * f);
      // (Shift changed, or the size hit its limit: rebase here — no dead zone to drag back through past the limit)
      if (e.shiftKey !== drag.fine || Math.abs(n - drag.size * f) > 0.5) Object.assign(drag, { fine: e.shiftKey, x: e.clientX, y: e.clientY, size: n });
      if (n === noteThumb) return;
      noteThumb = n; apply();
      clearTimeout(thumbSave); thumbSave = setTimeout(() => writeJSON("sight.annotate.thumb", noteThumb), 300);
    });
    const end = (e) => { if (drag && e.pointerId === drag.id){ drag = null; setCursor(list, "gesture", null); } };
    list.addEventListener("pointerup", end); list.addEventListener("pointercancel", end);
  }
  // A reply's drawings (made on the HTML page or the phone) on the note's picture, under the reply.
  function replyPreview(n, r){
    if (S.hiddenReplies.has(r.id)) return "";
    const list = replyDrawings(n.id, r.id);
    if (S.kind !== "video") return previewBox(n, list, " sm");
    // Video: one picture per frame the reply drew on (a drawing with no time: the note's frame).
    const tOf = (it) => it.data.ctx?.t ?? n.data.ctx?.t, ts = [];
    list.forEach((it) => { const t = tOf(it); if (t != null && !ts.some((x) => sameFrame(x, t))) ts.push(t); });
    return ts.sort((a, b) => a - b).map((t) => previewBox(n, list.filter((it) => sameFrame(tOf(it), t)), " sm", t)).join("");
  }
  // keep: shown with no drawings too (a note's frame that has only a picture text).
  // pg: a note's own picture of a still picture, its drawing sheet (null: the main one; data-pg, a click shows it).
  function previewBox(n, list, cls, at, keep, pg){
    if (!S.b2 || (S.kind !== "image" && S.kind !== "psd" && S.kind !== "video")) return "";
    const g = geom();
    if ((!list.length && !keep) || !g?.nw || !g?.nh) return "";
    let img, pt = "";
    if (S.kind === "video"){
      const t = at ?? n.data.ctx?.t;
      if (t == null) return "";
      if (at != null) pt = ` data-pt="${t}"`;
      const url = previewFrame(t);
      img = (url ? `<img src="${url}"${npAttr(url)} alt="">` : `<img data-ft="${Number(t).toFixed(3)}" alt="">`) + (at != null ? `<span class="an-fno">f${frameNo(t)}</span>` : "");
    } else {
      img = `<img src="${esc(stillPic())}" data-still alt="">`;
      if (pg !== undefined) pt = ` data-pg="${esc(pg || "")}"`;
    }
    // A note's own picture with a text of its own gets a mark (a reply's picture: list = its drawings, at = null).
    const tt = S.kind === "video" ? at ?? n.data.ctx?.t : null;
    const ct = list.some((it) => it.data.reply) ? "" : RC.captionOf(n.data, tt != null ? { t: tt } : pg ? { pg } : {}, sameFrame);
    return `<div class="an-nprev${cls}${ct ? " an-hascap" : ""}"${pt} style="aspect-ratio:${g.nw} / ${g.nh}" title="${ct ? esc(ct) : TH(pt && S.kind === "video" ? "prev.goFrame" : "prev.show")}">${img}<svg viewBox="0 0 ${g.nw} ${g.nh}" preserveAspectRatio="xMidYMid slice">${RC.svgMarkup(list, numOf)}</svg></div>`;
  }
  // A still picture's previews: one copy of the open picture, scaled down (short side STILL_SIDE, long side at most
  // STILL_MAX), shared by every card. Before, each card's <img> was the full file, so a large picture (6 MB, 8K) was
  // scaled down again for every card each time the panel was drawn — the panel took seconds. Made once per picture
  // URL, from the lightbox's own decoded <img>, as a JPEG over black (the card's background); until it is ready the
  // cards show the file itself and are switched over (img[data-still]) when it is.
  const STILL_SIDE = 720, STILL_MAX = 2400;
  const STILL = { src: "", url: "", blob: "", busy: false };
  function stillPic(){
    const m = S.b2?.media, src = m?.currentSrc || m?.src || "";
    if (!src || S.b2?.isVid) return src;
    if (STILL.src !== src){
      if (STILL.blob) URL.revokeObjectURL(STILL.blob);
      Object.assign(STILL, { src, url: "", blob: "", busy: false });
      // Not decoded yet: made when it is (the cards drawn meanwhile are switched over then).
      if (!(m.complete && m.naturalWidth > 0)) m.addEventListener("load", () => { if (STILL.src === src) stillPic(); }, { once: true });
    }
    if (STILL.url) return STILL.url;
    if (!STILL.busy && m.complete && m.naturalWidth > 0){
      STILL.busy = true;
      // Off the current render (the panel's HTML is being built now).
      setTimeout(() => makeStill(m, src), 0);
    }
    return src;
  }
  function makeStill(m, src){
    if (STILL.src !== src) return;
    const w0 = m.naturalWidth, h0 = m.naturalHeight;
    const sc = Math.min(1, STILL_SIDE / Math.max(1, Math.min(w0, h0)), STILL_MAX / Math.max(1, w0, h0));
    const done = (url, blob) => {
      if (STILL.src !== src){ if (blob) URL.revokeObjectURL(blob); return; }
      STILL.url = url; STILL.blob = blob || "";
      if (url === src) return;
      for (const im of S.ui?.querySelectorAll(".an-nprev img[data-still]") || []) if (im.getAttribute("src") === src) im.src = url;
    };
    if (sc > 0.8){ done(src); return; }  // small already: the file itself
    try {
      const cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.round(w0 * sc)); cv.height = Math.max(1, Math.round(h0 * sc));
      const cx = cv.getContext("2d");
      cx.fillStyle = "#000"; cx.fillRect(0, 0, cv.width, cv.height);
      cx.imageSmoothingQuality = "high";
      cx.drawImage(m, 0, 0, cv.width, cv.height);
      cv.toBlob((b) => { if (b){ const u = URL.createObjectURL(b); done(u, u); } else done(src); }, "image/jpeg", 0.86);
    } catch { done(src); }  // (a canvas that cannot be read: keep the file)
  }
  // Video frames for the previews: a second, hidden player of the same file, one seek at a time,
  // kept per time for the open asset.
  // failed: the asset whose clip no player could show (the file and its server copy both failed); its
  // frames are not asked for again until the asset is reset.
  // Stored previews (0.113): every frame / 3D still made here is also sent to the server (PUT
  // /api/review/nprev/<aid>/<key>, Library.note_previews) as a small JPEG (NP_SIDE), so the next opening of the
  // panel loads files instead of seeking / rendering again. disk: the keys stored for PF.aid (null until the list
  // is in), diskV: their version (the file's stamp, in the URL). Keys: "f<t.3>" a video frame, "m<hash>" a 3D
  // still (pic3Id). collect: a Set while previewKeys() gathers the keys the live notes show (nothing is made then).
  const NP_SIDE = 360;
  const PF = { aid: null, v: null, cache: new Map(), want: [], busy: false, gen: 0, tries: new Map(), failed: null, disk: null, diskV: "", diskP: null, collect: null };
  function resetPF(){
    if (PF.v){ PF.v.removeAttribute("src"); PF.v.load(); PF.v.remove(); }
    PF.v = null; PF.aid = null; PF.cache.clear(); PF.want = []; PF.busy = false; PF.gen++; PF.tries = new Map(); PF.failed = null;
    PF.disk = null; PF.diskV = ""; PF.diskP = null;
    clearTimeout(pruneTimer);
    PIC3.clear();
  }
  // PF follows the open asset (a new one resets it and starts loading its stored keys).
  function pfAsset(){
    if (PF.aid !== (S.asset?.id || null)){ resetPF(); PF.aid = S.asset?.id || null; }
    if (PF.aid && !PF.diskP && !isBoard()){
      const aid = PF.aid, gen = PF.gen;
      // (a store without stored previews: none on disk, every preview is made here)
      PF.diskP = (store.previews ? store.previews.list(aid) : Promise.reject(new Error("no stored previews"))).then((r) => {
        if (PF.gen !== gen) return;
        PF.disk = new Set(r?.keys || []); PF.diskV = r?.v || "";
      }, () => { if (PF.gen === gen) PF.disk = new Set(); });
    }
    return PF.diskP || Promise.resolve();
  }
  const npUrl = (tok) => store.previews.url(PF.aid, tok, PF.diskV);
  // Stores a preview made here (best effort: a failed upload only means it is made again next time).
  // The upload carries the file version it listed (diskV): the server refuses it if the file changed since.
  // (A 3D still is often taken before the list is in: it waits for it, so it knows the version.)
  function npPut(tok, cv){
    const aid = PF.aid, gen = PF.gen;
    if (!aid) return;
    if (!PF.diskV){ pfAsset().then(() => { if (PF.gen === gen && PF.diskV) npPut(tok, cv); }); return; }
    const ver = PF.diskV;
    if (PF.disk?.has(tok)) return;
    cv.toBlob((b) => {
      if (!b || PF.gen !== gen) return;
      store.previews.put(aid, tok, ver, b)
        .then(() => { if (PF.gen === gen) PF.disk?.add(tok); }, () => {});
    }, "image/jpeg", 0.82);
  }
  // A stored preview that is gone (another window pruned it, the file changed): forget it and make it again.
  function npMissing(img){
    const tok = img.dataset.np;
    if (!tok || PF.aid !== S.asset?.id) return;
    img.removeAttribute("data-np");
    PF.disk?.delete(tok);
    if (tok[0] === "f"){
      const key = tok.slice(1);
      PF.cache.delete(key);
      img.removeAttribute("src"); img.dataset.ft = key;
      if (!PF.want.includes(key)) PF.want.push(key);
      queueMicrotask(pumpPF);
    } else {
      for (const [id, u] of PIC3) if (u.includes(`/${tok}.jpg`)) PIC3.delete(id);
      if (panelShown()) renderPanel();
    }
  }
  const npTok = (url) => { const m = /^\/api\/review\/nprev\/[^/]+\/([A-Za-z0-9.-]+)\.jpg/.exec(url || ""); return m ? m[1] : ""; };
  const npAttr = (url) => { const t = npTok(url); return t ? ` data-np="${t}"` : ""; };
  // A short stable token for a long key (cyrb53: 53 bits, as hex).
  function npHash(str){
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++){ const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
  }
  function previewFrame(t){
    const key = Number(t).toFixed(3), tok = "f" + key;
    pfAsset();
    if (PF.collect){ PF.collect.add(tok); return null; }
    const hit = PF.cache.get(key);
    if (hit) return hit;
    if (PF.disk?.has(tok)){ const u = npUrl(tok); PF.cache.set(key, u); return u; }
    if (!PF.want.includes(key)) PF.want.push(key);
    queueMicrotask(pumpPF);
    return null;
  }
  // The keys of every preview the live notes and replies show (rendering them with PF.collect on: no frame is
  // sought, no still taken), and the server told to drop the rest. Run after a note / reply is deleted.
  let pruneTimer = 0;
  function schedulePrune(){
    clearTimeout(pruneTimer);
    pruneTimer = setTimeout(prunePreviews, 1500);
  }
  function prunePreviews(){
    // Only on a fully loaded view: a missing player / 3D host / geometry would collect no keys and drop them all.
    if (!PF.aid || PF.aid !== S.asset?.id || isBoard() || !PF.disk || !geom()?.w) return;
    if (!(S.kind === "video" ? S.b2 && geom()?.nw : S.kind === "model3d" && S.b3)) return;
    const keep = new Set(), hid = S.hiddenReplies;
    PF.collect = keep; S.hiddenReplies = new Set();
    try {
      for (const n of notesSorted()){ notePreview(n); for (const r of liveReplies(n)) if (!r.event) replyPreview(n, r); }
    } finally { PF.collect = null; S.hiddenReplies = hid; }
    if (![...PF.disk].some((k) => !keep.has(k))) return;
    const aid = PF.aid, gen = PF.gen;
    store.previews.prune(aid, [...keep])
      .then(() => {
        if (PF.gen !== gen || !PF.disk) return;
        for (const k of [...PF.disk]){
          if (keep.has(k)) continue;
          PF.disk.delete(k);
          // (an undo brings the note back: its picture is made and stored again, not read from a deleted file)
          if (k[0] === "f") PF.cache.delete(k.slice(1));
          else for (const [id, u] of PIC3) if (u.includes(`/${k}.jpg`)) PIC3.delete(id);
        }
      }, () => {});
  }
  // The player has its first picture, or `ms` has passed: a browser that does not decode the file
  // may stay silent, and the pump must not wait on it for ever (it then stops for good).
  function pfLoad(v, ms){
    return new Promise((ok, no) => {
      let to = 0;
      const fin = (good) => { clearTimeout(to); v.removeEventListener("loadeddata", onOk); v.removeEventListener("error", onErr); good ? ok() : no(new Error("video")); };
      const onOk = () => fin(true), onErr = () => fin(false);
      to = setTimeout(() => fin(false), ms);
      v.addEventListener("loadeddata", onOk);
      v.addEventListener("error", onErr);
    });
  }
  // Seeks the preview player to t and waits until that picture is presented: "seeked" can come before
  // the new picture is decoded (WebKit), and drawImage would then copy nothing. Four seconds at most.
  // Resolves true only when the player sits on the wanted time with its seek over. A timeout, or a
  // "seeked" left over from an earlier seek, is no picture of t: the caller asks again instead of
  // caching whatever picture the element still shows.
  function pfSeek(v, t){
    return new Promise((ok) => {
      let to = 0, done = false;
      const fin = (good) => {
        if (done) return;
        done = true;
        clearTimeout(to);
        v.removeEventListener("seeked", onSeeked);
        ok(!!good && !v.seeking && Math.abs(v.currentTime - t) < 0.05);
      };
      const onSeeked = () => {
        clearTimeout(to);
        if (typeof v.requestVideoFrameCallback === "function"){ v.requestVideoFrameCallback(() => fin(true)); to = setTimeout(() => fin(true), 1500); }
        else fin(true);
      };
      v.addEventListener("seeked", onSeeked);
      to = setTimeout(() => fin(false), 4000);
      v.currentTime = t;
    });
  }
  async function pumpPF(){
    if (PF.busy || !PF.want.length || !PF.aid) return;
    PF.busy = true;
    // A reset (another asset, or the same one reopened) ends this run: its generation is gone.
    const aid = PF.aid, gen = PF.gen;
    const show = (key, url) => {
      PF.cache.set(key, url);
      S.ui?.querySelectorAll(`img[data-ft="${key}"]`).forEach((im) => { const t = npTok(url); if (t) im.dataset.np = t; im.src = url; im.removeAttribute("data-ft"); });
    };
    try {
      await pfAsset();  // the stored frames first: they need no player
      if (PF.gen !== gen) return;
      while (PF.want.length && PF.gen === gen){
        const key = PF.want.shift(), tok = "f" + key;
        if (PF.disk?.has(tok)){ show(key, npUrl(tok)); continue; }
        if (PF.failed === aid) continue;
        if (!PF.v){
          const nv = document.createElement("video");
          nv.muted = true; nv.preload = "auto"; nv.playsInline = true;
          // Kept in the document, hidden as a 1 px box: a video that is not in the page is not decoded by
          // every browser (WebKit on macOS gave no picture for its seeks), so the seeks showed nothing.
          nv.style.cssText = "position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
          document.body.appendChild(nv);
          PF.v = nv;
          nv.src = store.mediaUrl(aid);
          // No picture from the file itself (a codec the browser cannot decode): play the server's copy.
          let playable = await pfLoad(nv, 8000).then(() => !!nv.videoWidth, () => false);
          if (!playable && store.convertForPlayback){
            const res = await store.convertForPlayback(aid, null, () => PF.gen === gen);
            if (res.ok && PF.gen === gen){
              nv.src = store.mediaUrl(aid, { copy: true });
              playable = await pfLoad(nv, 8000).then(() => !!nv.videoWidth, () => false);
            }
          }
          if (PF.gen !== gen) return;
          if (!playable){
            // Nothing can show this clip: drop the player and give up on its unstored frames (no 4 s-per-frame retries).
            PF.failed = aid; PF.tries = new Map();
            nv.removeAttribute("src"); nv.load(); nv.remove(); PF.v = null;
            continue;
          }
        }
        const v = PF.v;
        const landed = await pfSeek(v, landAt(Number(key)));
        if (PF.gen !== gen) break;
        if (!landed || !v.videoWidth || v.readyState < 2){
          // No picture yet: asked again up to three times, then left to the next render.
          const n = (PF.tries.get(key) || 0) + 1;
          PF.tries.set(key, n);
          if (n < 3) PF.want.push(key);
          continue;
        }
        const sc = Math.min(1, NP_SIDE / Math.max(v.videoWidth, v.videoHeight));
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(v.videoWidth * sc)); c.height = Math.max(1, Math.round(v.videoHeight * sc));
        c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
        show(key, c.toDataURL("image/jpeg", 0.82));
        npPut(tok, c);
      }
    } catch (e){
      if (PF.gen !== gen) return; // a reset ended this run; its failure is expected
      console.warn("note frame", e);
      // A player that failed to load is dropped (and stops fetching), so the next request makes a new one.
      if (PF.v){ PF.v.removeAttribute("src"); PF.v.load(); PF.v.remove(); PF.v = null; }
    }
    finally { if (PF.gen === gen) PF.busy = false; }
  }
  const liveReplies = (n) => (n.data.replies || []).filter((r) => !r.deleted);
  // A note is open, in progress (someone took it) or done. Every change also leaves an entry in
  // the note's thread (`{id, event: "done"|"progress"|"open", author, created}`), so the history
  // shows who changed the state and when. These entries merge like replies (by id) and are never
  // edited or deleted. Replies may carry pictures (`shots: [id]`, review_shots like a note's).
  const statusEvent = (state) => ({ id: uid(), event: state, author: reviewer(), created: Date.now() });
  const EVENT = { done: ["✓", "event.done"], progress: ["▸", "event.progress"], open: ["↺", "event.open"] };
  const eventLabel = (r) => T((EVENT[r.event] || EVENT.open)[1]);
  const eventIcon = (r) => (EVENT[r.event] || EVENT.open)[0];
  // Eye + count for a reply that carries drawings: shows / hides them on the picture.
  function rdrawChip(n, r){
    const c = replyDrawings(n.id, r.id).length;
    if (!c) return "";
    const off = S.hiddenReplies.has(r.id);
    return `<button type="button" class="an-rdraw${off ? " off" : ""}" data-rdraw="${esc(r.id)}" title="${TH(off ? "reply.showDrawings" : "reply.hideDrawings", { count: c })}">${off ? ICON.eyeOff : ICON.eye}${c}</button>`;
  }
  function repliesHtml(n){
    const list = liveReplies(n);
    if (!list.length) return "";
    return `<div class="an-replies">${list.map((r) => r.event ? `<div class="an-rep an-rev ${r.event === "done" ? "done" : r.event === "progress" ? "prog" : ""}" data-rid="${esc(r.id)}">
      <span>${eventIcon(r)} ${TH(r.author ? "event.lineBy" : "event.line", { event: esc(eventLabel(r)), author: esc(r.author || ""), date: esc(fmtDate(r.created)) })}</span></div>` : `<div class="an-rep" data-rid="${esc(r.id)}">
      <div class="an-rh"><span>${authorHtml(n, r.author)}${r.author ? " · " : ""}${esc(fmtDate(r.created))}${r.edited ? TH("reply.edited") : ""}</span>${rdrawChip(n, r)}${can("write") ? `<button type="button" class="an-ib sm" data-rdel="${esc(r.id)}" title="${TH("reply.del.title")}">${ICON.close}</button>` : ""}</div>
      ${r.text ? `<div class="an-rt" title="${TH("reply.text.title")}">${esc(r.text)}</div>` : ""}
      ${picGrid(replyPreview(n, r) + (r.shots || []).map((sid) => `<img src="${esc(store.shotUrl(sid))}" data-rshot="${esc(store.shotUrl(sid))}" alt="" loading="lazy">`).join(""))}</div>`).join("")}</div>`;
  }
  // Inline editor under a note card (new reply) or in place of a reply's text (edit).
  function replyEditor(card, anchor, initial, done){
    const ta = document.createElement("textarea");
    ta.className = "an-input an-redit";
    ta.rows = 1;
    ta.placeholder = T("reply.placeholder");
    ta.value = initial;
    if (anchor) anchor.replaceWith(ta); else card.appendChild(ta);
    ta.style.height = Math.min(160, ta.scrollHeight + 2) + "px";
    ta.focus();
    ta.addEventListener("click", (e) => e.stopPropagation());
    ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(160, ta.scrollHeight + 2) + "px"; });
    let ended = false; // removing the field blurs it, which calls end() a second time
    const end = (ok) => {
      if (ended || !ta.isConnected) return;
      ended = true;
      const v = ta.value.trim();
      ta.remove();
      if (ok && v && v !== initial) done(v); else renderPanel();
    };
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (hotkey(ev, "Enter")){ ev.preventDefault(); end(true); }
      else if (hotkey(ev, "Escape")){ ev.preventDefault(); end(false); }
    });
    ta.addEventListener("blur", () => end(true));
  }
  function startReply(id){
    if (!can("write")) return;
    const card = S.ui?.querySelector(`.an-note[data-id="${id}"]`);
    if (!card || card.querySelector(".an-redit")) return;
    replyEditor(card, null, "", (text) => {
      commit([id], () => {
        const d = S.items.get(id).data;
        d.replies = [...(d.replies || []), { id: uid(), text, author: reviewer(), created: Date.now() }];
      });
    });
  }
  function editReply(id, rid, el){
    if (!can("write")) return;
    const r = (S.items.get(id)?.data.replies || []).find((x) => x.id === rid);
    if (!r) return;
    replyEditor(el.closest(".an-note"), el, r.text || "", (text) => {
      commit([id], () => {
        const d = S.items.get(id).data;
        d.replies = d.replies.map((x) => (x.id === rid ? { ...x, text, edited: Date.now() } : x));
      });
    });
  }
  // A deleted reply stays as a tombstone so merging a review file from before the delete
  // does not bring it back (see Library.merge_replies).
  // Its drawings (data.reply) go with it, in the same undo step.
  function deleteReply(id, rid){
    const drawn = replyDrawings(id, rid).map((it) => it.id);
    commit([id, ...drawn], () => {
      const d = S.items.get(id).data;
      d.replies = (d.replies || []).map((x) => (x.id === rid ? { id: x.id, created: x.created, deleted: Date.now() } : x));
      for (const x of drawn) S.items.delete(x);
    });
    S.hiddenReplies.delete(rid);
    schedulePrune();
  }
  const replyDrawings = (id, rid) => [...S.items.values()].filter((it) => isDrawing(it) && it.data.note === id && it.data.reply === rid);
  function renderPending(){
    const el = S.ui;
    if (!el) return;
    const pend = el.querySelector(".an-pend");
    pend.innerHTML = S.pending.map((p, i) => `<span class="an-pshot"><img src="${p.url}" data-src="${p.url}" alt="" draggable="false"><button type="button" data-rm="${i}" title="${TH("compose.remove.title")}">×</button></span>`).join("");
    pend.hidden = !S.pending.length;
    const n = pendingDrawings().length;
    const c = ctxLabel(ctxNow(false));
    const away = pendingDrawings().filter((it) => !ctxShown(it)).length;
    const cin = el.querySelector(".an-cin");
    if (cin) cin.placeholder = T(S.kind === "video" ? "compose.capFrame" : S.kind === "model3d" ? "compose.capView" : "compose.capPicture");
    syncDraft();
    const texts = [...S.capDrafts.keys()].filter((k) => k !== S.capKey && S.capDrafts.get(k).text.trim()).length;
    el.querySelector(".an-ctx").textContent = [c, n ? T("compose.drawings", { count: n }) + (away ? T(S.kind === "model3d" ? "compose.awayViews" : "compose.awayFrames", { count: away }) : "") : "",
      texts ? T(S.kind === "model3d" ? "compose.textsViews" : "compose.textsFrames", { count: texts }) : ""].filter(Boolean).join("  ·  ");
    renderViews();
  }
  // 3D view numbers, right above the composer's field: the views holding drawings or picture texts not added to a
  // note yet — always (0.179.2), the 3D counterpart of a video's loose-drawing marks on the timeline; the one on screen
  // is outlined. Nothing else: a view that is only the camera on screen (0.46.2–0.181.0 listed it while a note was
  // being made, so a click on an added note's picture showed that note's view as a chip) or a view of an added note
  // gets none (0.181.1, the owner: chips are for drawings not in a note). A chip restores its view, turning drawing
  // on as a timeline mark does (renderMarks). Added notes show their views on their cards (the previews).
  function renderViews(){
    const el = S.ui?.querySelector(".an-views");
    if (!el) return;
    let html = "";
    if (S.kind === "model3d" && S.b3){
      const compose = viewMode().compose, vks = [];
      for (const it of pendingDrawings()){ const k = it.data.ctx?.vk; if (k && S.views.has(k) && !vks.includes(k)) vks.push(k); }
      for (const d of S.capDrafts.values()){ const k = d.pic?.vk; if (k && d.text.trim() && S.views.has(k) && !vks.includes(k)) vks.push(k); }
      const cur = ctxNow(false)?.vk || null, here = vks.includes(cur) ? cur : null;
      vks.sort((a, b) => viewNumber(a) - viewNumber(b));
      if (vks.length){
        html = `<span>${TH(compose ? "views.label" : "views.loose")}</span>` + vks.map((vk) => {
          const v = S.views.get(vk), txt = S.capDrafts.get("vk:" + vk)?.text.trim() || "";
          const tip = TH(v.v3d ? (v.hidden?.length ? "views.restoreAllHidden" : "views.restoreAll") : v.hidden?.length ? "views.restoreHidden" : "views.restore") + (txt ? "\n" + esc(txt) : "");
          return `<button type="button" class="an-vchip${vk === here ? " on" : ""}${txt ? " txt" : ""}" data-vk="${vk}" title="${tip}">${viewNumber(vk)}</button>`;
        }).join("");
      }
    }
    // The chips' markup is kept on the element (a new panel starts empty), rebuilt only on a change: a chip
    // under the pointer stays clickable.
    if (!html){ el.hidden = true; if (el.dataset.sig){ el.innerHTML = ""; el.dataset.sig = ""; } return; }
    el.hidden = false;
    if (html === el.dataset.sig) return;
    el.dataset.sig = html;
    el.innerHTML = html;
    el.querySelectorAll("[data-vk]").forEach((b) => {
      b.onmousedown = (e) => e.preventDefault();  // the note's field keeps the focus (and the compose mode)
      b.onclick = () => { const vk = b.dataset.vk; if (!S.on) toggle(true); goView(vk); };
    });
  }
  function onListClick(e){
    if (e.target.closest?.("a[href]")) return;   // (an author's tracker page: the browser opens it, the card stays as it is)
    // A note in edit mode: × on a picture, the + block (before the picture's own click: enlarge / go to its frame).
    const xb = e.target.closest?.("[data-xpic],[data-addf]");
    if (xb){
      const id = xb.closest(".an-note")?.dataset.id;
      if (!id || id !== S.editId || !allowed("write")) return;
      if (xb.dataset.xpic) removeNotePic(id, xb.dataset.xpic); else addFrameToNote(id);
      return;
    }
    const t = e.target.closest?.("[data-cmp],[data-go],[data-done],[data-prog],[data-del],[data-reply],[data-edit],[data-rdel],[data-rdraw],[data-shot],img[data-rshot],.an-rep,.an-cap,.an-note");
    if (!t){
      // A click on the empty list drops the picked note (as Esc does). Not when it ends a text selection
      // dragged out of a card: the click then lands on the list, the common ancestor of the two presses.
      const sl = window.getSelection?.();
      if (sl && !sl.isCollapsed) return;
      if (S.pinFocus){ S.pinFocus = null; paintVisibility(); renderPanel(); }
      return;
    }
    if (t.dataset.rdraw){
      const rid = t.dataset.rdraw;
      if (S.hiddenReplies.has(rid)) S.hiddenReplies.delete(rid);
      else {
        S.hiddenReplies.add(rid);
        // Hidden drawings must not stay selected: Delete would remove them unseen.
        for (const it of S.items.values()) if (it.data.reply === rid) S.sel.delete(it.id);
        renderProps();
      }
      paintVisibility(); renderSel(); renderPanel();
      return;
    }
    if (t.dataset.go && t.dataset.go === S.editId){
      // "Go to" on the card in edit mode: to its first frame / its view, the pick (and edit mode) kept.
      const n = S.items.get(t.dataset.go), c = n?.data.ctx, t0 = n && S.kind === "video" ? noteFrames(n)[0] : null;
      if (t0 != null){ const v = video(); if (v){ vidPause(v); vidSeek(v, landAt(t0)); } }
      if (S.kind === "audio" && c?.t != null){ const a = audioEl(); if (a) a.currentTime = Math.max(0, Number(c.t) || 0); }
      if (c?.vk) goView(c.vk, c.v3d, c.explode);
      return;
    }
    if (t.dataset.cmp){ const n = S.items.get(t.dataset.cmp); if (n?.data.compare) host.openCompareSession?.(n.data.compare, n); return; }
    if ((t.dataset.reply || t.dataset.edit || t.dataset.rdel || t.dataset.del) && !allowed("write")) return;
    if (t.dataset.reply){
      // From a card in edit mode: the typing is saved first (its blur would rebuild the list under the new reply field).
      const ae = document.activeElement;
      if (ae?.matches?.("textarea.an-nedit[data-ned]")) ae.blur();
      startReply(t.dataset.reply);
      return;
    }
    if (t.dataset.edit){ editNote(t.dataset.edit); return; }
    if (t.dataset.rdel){ deleteReply(t.closest(".an-note").dataset.id, t.dataset.rdel); return; }
    if (t.dataset.rshot){ showShot(t.dataset.rshot); return; }
    if (t.classList.contains("an-rep")){
      // A reply's frame picture: the note picked, the clip on that frame.
      const rp = e.target.closest?.(".an-nprev[data-pt]"), card = t.closest(".an-note");
      if (rp && card){
        if (S.pinFocus !== card.dataset.id) goNote(card.dataset.id);
        const v = video(); if (v){ vidPause(v); vidSeek(v, landAt(Number(rp.dataset.pt))); }
      }
      return;
    }
    if (t.classList.contains("an-cap")){
      // A picture's text: the note picked (a second click does not drop it: double-click edits), the
      // clip / camera on that picture.
      const id = t.closest(".an-note").dataset.id, p = picOfKey(t.dataset.cap);
      if (S.pinFocus !== id) goNote(id);
      if (p.shot != null){ showShot(store.shotUrl(p.shot), { note: id, shot: p.shot }); return; }
      if (p.t != null){ const v = video(); if (v){ vidPause(v); vidSeek(v, landAt(p.t)); } }
      else if (p.vk && S.views.has(p.vk) && p.vk !== S.curVk) goView(p.vk);
      else if (isPic()) showSheet(p.pg || null);
      return;
    }
    if (t.dataset.done || t.dataset.prog){
      const id = t.dataset.done || t.dataset.prog, want = t.dataset.done ? "done" : "progress";
      commit([id], () => {
        const d = S.items.get(id).data;
        d.status = d.status === want ? "open" : want;
        d.status_at = Date.now();
        d.replies = [...(d.replies || []), statusEvent(d.status)];
      }, null, "noteState");
      return;
    }
    if (t.dataset.del){
      const id = t.dataset.del;
      const ids = [id, ...[...S.items.values()].filter((it) => it.data.note === id).map((it) => it.id)];
      commit(ids, () => { for (const x of ids) S.items.delete(x); });
      if (S.pinFocus === id) S.pinFocus = null;
      schedulePrune();  // its stored previews that no other note shows
      return;
    }
    if (t.dataset.shot){
      if (e.altKey){
        if (!allowed("write")) return;
        const card = t.closest(".an-note"), id = card.dataset.id, sid = t.dataset.shot;
        commit([id], () => { const d = S.items.get(id).data; d.shots = (d.shots || []).filter((x) => x !== sid); d.edited_at = Date.now(); });
        return;
      }
      showShot(t.dataset.src, { note: t.closest(".an-note").dataset.id, shot: t.dataset.shot });
      return;
    }
    const card = t.closest(".an-note");
    // Another frame the note was drawn on: the note picked, the clip on that frame.
    const bp = e.target.closest?.(".an-nprev[data-bv]");
    if (card && bp){
      // A board note's picture: the note picked, the camera flies to where it was written.
      if (S.pinFocus !== card.dataset.id) goNote(card.dataset.id); else flyToNote(card.dataset.id);
      return;
    }
    const sp = e.target.closest?.(".an-nprev[data-pg]");
    if (card && sp && isPic()){
      // A drawing sheet of a picture's note: the note picked, that sheet on screen (a click on the sheet already shown
      // lets go of the note, as a click on the card does — not in edit mode).
      const id = card.dataset.id, pg = sp.dataset.pg || null;
      if (S.pinFocus === id && curSheet() === pg && S.editId !== id){ goNote(id); return; }
      if (S.pinFocus !== id) goNote(id);
      showSheet(pg);
      return;
    }
    const pv = e.target.closest?.(".an-nprev[data-pt], .an-nprev[data-vk]");
    if (card && pv?.dataset.vk){
      // Another view the note was drawn from: the note picked, the camera on that view.
      if (S.pinFocus !== card.dataset.id) goNote(card.dataset.id);
      goView(pv.dataset.vk);
      return;
    }
    // 3D: the picture of the note's own view while the note is picked but the camera has moved off that view: back to the
    // view, the note stays picked (goNote would toggle it off — the view came back without its drawings).
    const own3 = S.kind === "model3d" && card && e.target.closest?.(".an-nprev:not([data-vk])") ? S.items.get(card.dataset.id)?.data.ctx : null;
    if (own3?.vk && S.views.has(own3.vk) && S.pinFocus === card.dataset.id && S.curVk !== own3.vk){
      goView(own3.vk, own3.v3d, own3.explode);
      renderSel(); renderPanel(); paintVisibility();
      return;
    }
    if (card && pv){
      if (S.pinFocus !== card.dataset.id) goNote(card.dataset.id);
      const v = video(); if (v){ vidPause(v); vidSeek(v, landAt(Number(pv.dataset.pt))); }
      return;
    }
    // A double-click on the text of the note already picked: its first click let go of it and rebuilt the list, so the
    // dblclick event goes to a detached node — the second click edits instead (it lands on the rebuilt card).
    if (card && e.detail === 2 && e.target.closest?.(".an-nt") && S.editId !== card.dataset.id && can("write")){
      if (S.pinFocus !== card.dataset.id) goNote(card.dataset.id);
      editNote(card.dataset.id);
      return;
    }
    // The second click of a double-click (which edits the text) keeps the note picked; so does a click on the card in
    // edit mode (dropping the pick would end it: the pencil, Enter or Esc do).
    if (card && !(e.detail > 1 && S.pinFocus === card.dataset.id) && S.editId !== card.dataset.id) goNote(card.dataset.id);
  }
  function onListDblClick(e){
    if (!can("write")) return;  // read-only: a double-click only selects the word
    const cp = e.target.closest?.(".an-cap");
    if (cp){ editCaption(cp); return; }
    const rt = e.target.closest?.(".an-rt");
    if (rt){ editReply(rt.closest(".an-note").dataset.id, rt.closest(".an-rep").dataset.rid, rt); return; }
    const nt = e.target.closest?.(".an-nt"), nid = nt?.closest(".an-note")?.dataset.id;
    if (nid && S.editId !== nid) editNote(nid);   // (the second click may have opened it already: onListClick)
  }
  // A note card in edit mode (double-click on its text, or the card's pencil; the pencil again leaves it): its text is
  // a field (Enter saves and leaves, Esc drops the unsaved typing and leaves, leaving the field saves and stays), each
  // of its own pictures has a × (a frame / view / the picture: its drawings and its text go; an attached picture: off
  // the note), and a + block adds the frame / view on screen (addFrameToNote). The mode lasts while the note is picked
  // (picking another note or Esc on the list ends it, renderPanel) — so the clip can be moved and drawn on meanwhile.
  // The card is rebuilt by renderPanel (S.editId), the live field carried over (paintNoteEdit).
  const NED = { rendering: false };
  function editNote(id){
    const it = S.items.get(id);
    if (!it || it.kind !== "note" || !can("write")) return;
    if (S.editId === id){ endNoteEdit(true); return; }
    if (S.editId) endNoteEdit(true);
    if (S.pinFocus !== id) goNote(id);
    S.editId = id;
    renderPanel();
    const ta = S.ui?.querySelector(`.an-note[data-id="${id}"] textarea.an-nedit`);
    if (ta){ ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  }
  // edited_at: the note's content stamp — merging a review file compares it, not the row's updated_at (which replies
  // and resolving also move; see Library._content_at). True when it committed (the panel is repainted then).
  function saveNoteText(id, value){
    const it = S.items.get(id);
    const v = String(value ?? "").trim();
    if (!it || it.kind !== "note" || v === (it.data.text || "")) return false;
    return commit([id], () => { const d = S.items.get(id).data; d.text = v; d.edited_at = Date.now(); });
  }
  function endNoteEdit(save){
    const id = S.editId;
    if (!id) return;
    const ta = S.ui?.querySelector(`textarea.an-nedit[data-ned="${id}"]`);
    S.editId = null;
    if (ta) ta.dataset.ended = "1";
    if (!(save && ta && saveNoteText(id, ta.value))) renderPanel();
  }
  function noteEditor(n){
    const ta = document.createElement("textarea");
    ta.className = "an-nedit";   // (not .an-input: that is the composer's field, looked up by that class)
    ta.dataset.ned = n.id;
    ta.value = n.data.text || "";
    const fit = () => { ta.style.height = "auto"; ta.style.height = Math.min(220, ta.scrollHeight + 4) + "px"; };
    ta.addEventListener("input", fit);
    ta.addEventListener("click", (e) => e.stopPropagation());   // (the card's click would drop the pick)
    ta.addEventListener("dblclick", (e) => e.stopPropagation());
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (hotkey(ev, "Enter")){ ev.preventDefault(); if (S.editId === n.id) endNoteEdit(true); }
      else if (hotkey(ev, "Escape")){ ev.preventDefault(); if (S.editId === n.id) endNoteEdit(false); }
    });
    ta.addEventListener("blur", () => {
      if (NED.rendering || ta.dataset.ended || S.editId !== n.id) return;
      saveNoteText(n.id, ta.value);
    });
    ta._fit = fit;
    return ta;
  }
  // After the list is built: the editing card's text field (the live one carried over, or a new one), a × on each of
  // its own pictures, the + block.
  function paintNoteEdit(list, keep, focus, sel){
    const slot = S.editId ? list.querySelector(".an-ned-slot") : null;
    if (!slot){
      // The card is not listed (the status filter hides it now): the typing is saved, edit mode ends.
      if (keep && !keep.dataset.ended){ const id = keep.dataset.ned, v = keep.value; keep.dataset.ended = "1"; queueMicrotask(() => saveNoteText(id, v)); }
      S.editId = null;
      return;
    }
    const card = slot.closest(".an-note"), n = S.items.get(S.editId);
    if (!card || !n) return;
    const ta = keep || noteEditor(n);
    slot.replaceWith(ta);
    ta._fit?.();
    if (focus){ ta.focus({ preventScroll: true }); if (sel) try { ta.setSelectionRange(sel[0], sel[1]); } catch {} }
    let grid = card.querySelector(":scope > .an-pics");
    const xb = (key) => `<button type="button" class="an-xpic" data-xpic="${esc(key)}" title="${TH(key.startsWith("shot:") ? "note.xshot.title" : "note.xpic.title")}">${ICON.close}</button>`;
    for (const box of grid ? grid.children : []){
      let key = null;
      if (box.dataset.shot) key = "shot:" + box.dataset.shot;
      else if (box.classList.contains("an-nprev") && !box.dataset.bv){
        if (box.dataset.pg != null) key = box.dataset.pg ? "pg:" + box.dataset.pg : "pic";
        else if (box.dataset.pt != null) key = "t:" + box.dataset.pt;
        else if (S.kind === "model3d"){ const vk = box.dataset.vk || n.data.ctx?.vk; if (vk) key = "vk:" + vk; }
        else if (S.kind !== "video") key = "pic";
      }
      if (key) box.insertAdjacentHTML("beforeend", xb(key));
    }
    if (!addFrameKind()) return;
    if (!grid){
      grid = document.createElement("div");
      grid.className = "an-pics";
      ta.after(grid);
    }
    grid.insertAdjacentHTML("beforeend", `<button type="button" class="an-addf" data-addf="${esc(n.id)}" title="${TH(S.kind === "model3d" ? "note.addView.title" : S.kind === "video" ? "note.addFrame.title" : "note.addPic.title")}">${ICON.plus}</button>`);
  }
  // Where the + block is offered: a picture / PSD / video / 3D model on screen (a board's notes are places on the board,
  // audio has no picture).
  const addFrameKind = () => !isBoard() && ((S.b2 && (S.kind === "image" || S.kind === "psd" || S.kind === "video")) || (S.b3 && S.kind === "model3d"));
  // A × on a picture of a note in edit mode: an attached picture leaves the note (its text with it); a frame / view /
  // the picture itself loses the note's own drawings there (not replies') and its text — the picture goes with them.
  function removeNotePic(id, key){
    const n = S.items.get(id);
    if (!n || n.kind !== "note" || !allowed("write")) return;
    const pic = key === "pic" ? {} : picOfKey(key);
    const dropCap = (d) => {
      if (!RC.captionOf(d, pic, sameFrame)) return false;
      const caps = RC.withCaption(d, pic, "", sameFrame);
      if (caps) d.captions = caps; else delete d.captions;
      return true;
    };
    if (pic.shot != null){
      commit([id], () => { const d = S.items.get(id).data; d.shots = (d.shots || []).filter((x) => x !== pic.shot); dropCap(d); d.edited_at = Date.now(); });
      return;
    }
    if (key !== "pic" && pic.t == null && !pic.vk && !pic.pg) return;
    const vk0 = n.data.ctx?.vk || null;
    // (a picture: "pic" is its main sheet, "pg:<key>" another sheet)
    const ids = [...S.items.values()].filter((it) => isDrawing(it) && it.data.note === id && !it.data.reply
      && (pic.t != null ? it.data.ctx?.t != null && sameFrame(it.data.ctx.t, pic.t) : pic.vk ? (it.data.ctx?.vk || vk0) === pic.vk
        : isPic() ? pgOf(it) === (pic.pg || null) : true)).map((it) => it.id);
    const gone = pic.pg || null, wasCur = isPic() && curSheet() === gone;
    if (gone && gone === S.pgNew) S.pgNew = null;   // (the empty sheet just opened: it only leaves the card)
    if (ids.length || RC.captionOf(n.data, pic, sameFrame)){
      commit([id, ...ids], () => {
        for (const x of ids) S.items.delete(x);
        const d = S.items.get(id).data;
        if (dropCap(d)) d.edited_at = Date.now();   // (the drawings are rows of their own; the text is the note's content)
      });
    }
    for (const x of ids) S.sel.delete(x);
    // The sheet on screen went: the note's first sheet left shows instead.
    if (wasCur && S.items.get(id)?.kind === "note"){ S.curPg = noteSheets(S.items.get(id))[0] ?? null; paintVisibility(); renderPanel(); }
    renderSel(); renderProps();
    schedulePrune();
  }
  // The + block of a note in edit mode: the loose drawings on the frame / view on screen go into the note (vector, as a
  // new note takes them); with none drawn there, the frame / view as shown is attached as a picture.
  async function addFrameToNote(id){
    const n = S.items.get(id);
    if (!n || n.kind !== "note" || !allowed("write") || !addFrameKind()) return;
    const here = pendingDrawings().filter(ctxShown);
    if (here.length){
      // 3D: the drawings go on the view on screen (a new one is made when the camera is on none), as in addNote.
      const ctx = S.kind === "model3d" ? ctxNow(true, true) : null;
      commit([id, ...here.map((it) => it.id)], () => {
        for (const it of here){
          it.data.note = id;
          if (!ctx?.vk) continue;
          const pv = it.data.ctx?.vk ? S.views.get(it.data.ctx.vk) : null;
          if (!it.data.ctx?.vk || (pv && camMatch(pv.cam, ctx.cam) && sameHidden(pv.hidden, ctx.hidden ?? null) && explodeSame(pv, ctx.explode) && RC.animMatch(pv.anim, ctx.anim ?? null))){
            it.data.ctx = { ...(it.data.ctx || {}), vk: ctx.vk };
            if (ctx.explode != null) it.data.ctx.explode = ctx.explode;
          }
        }
      });
      for (const it of here) S.adopt.delete(it.id);
      if (!isPic()) return;
    }
    // A picture: the + opens an empty drawing sheet of the note (what is drawn now goes into it, sheetAttach) — the
    // current drawing leaves the screen and stays on its own picture in the card.
    if (isPic()){
      S.curPg = S.pgNew = uid();
      S.sel = new Set();
      renderSel(); renderProps(); paintVisibility(); renderPanel();
      return;
    }
    // Nothing drawn here and the note already has this frame / view / picture: a capture would only be a flat copy of
    // its own drawings.
    const own = [...S.items.values()].filter((it) => isDrawing(it) && it.data.note === id && !it.data.reply);
    const f = frameNow();
    const have = S.kind === "video" ? !!f && noteFrames(n, false).some((t) => sameFrame(t, f.t))
      : S.kind === "model3d" ? !!S.curVk && own.some((it) => (it.data.ctx?.vk || n.data.ctx?.vk) === S.curVk)
      : own.length > 0;
    if (have){ toast(TH("note.addFrame.have")); return; }
    if (!surfaceEl()){ toast(TH("shot.nothing")); return; }
    const aid = S.asset?.id;
    try {
      const res = await composeView();
      if (!res) return;
      const r = await uploadCanvas(res.cv);
      if (S.asset?.id !== aid || S.items.get(id)?.kind !== "note"){ toast(TH("note.addFrame.gone")); return; }
      commit([id], () => { const d = S.items.get(id).data; d.shots = [...(d.shots || []), r.id]; d.edited_at = Date.now(); });
      toast(TH("shot.added"));
    } catch (e){ console.warn(e); toast(TH("shot.failed")); }
  }
  // A picture's text in a note card, edited in place (Enter saves, Esc cancels, an empty text removes it).
  function editCaption(row){
    if (!can("write")) return;
    const id = row.closest(".an-note")?.dataset.id, n = id && S.items.get(id);
    if (!n) return;
    const pic = picOfKey(row.dataset.cap), was = RC.captionOf(n.data, pic, sameFrame);
    const ta = document.createElement("textarea");
    ta.className = "an-input an-nedit";
    ta.value = was;
    ta.placeholder = T("pic.edit", { name: picLabel(n, pic) });
    row.replaceWith(ta);
    ta.style.height = Math.min(160, ta.scrollHeight + 4) + "px";
    ta.focus();
    let ended = false;
    const end = (ok) => {
      if (ended || !ta.isConnected) return;
      ended = true;
      const v = ta.value.trim();
      ta.remove();
      if (ok && v !== was) setCaptionFor(id, pic, v); else renderPanel();
    };
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (hotkey(ev, "Enter")){ ev.preventDefault(); end(true); }
      else if (hotkey(ev, "Escape")){ ev.preventDefault(); end(false); }
    });
    ta.addEventListener("blur", () => end(true));
  }
  function goNote(id){
    const n = S.items.get(id);
    if (!n) return;
    S.pinFocus = S.pinFocus === id ? null : id;
    const c = n.data.ctx, t0 = S.kind === "video" ? noteFrames(n)[0] : null;
    if (t0 != null){ const v = video(); if (v){ vidPause(v); vidSeek(v, landAt(t0)); } }
    if (S.kind === "audio" && c?.t != null){ const a = audioEl(); if (a) a.currentTime = Math.max(0, Number(c.t) || 0); }
    if (c?.vk) goView(c.vk, c.v3d, c.explode);
    // A picture: the note's first drawing sheet (the main one when it has drawings there).
    if (isPic()) S.curPg = S.pinFocus ? noteSheets(n)[0] ?? null : null;
    S.sel = new Set();
    renderSel(); renderProps(); renderPanel(); paintVisibility();
    if (S.kind === "audio") renderAudioMarks();
    if (isBoard() && S.pinFocus === id) flyToNote(id);
  }
  // Host hook focusNote(id, assetId?) (Coreline's "Open in review"): opens the notes panel, picks the note (as a click on
  // its card: seek / frame / 3D view) and scrolls it into view; a reply's id picks its note and scrolls to the reply (its
  // drawings shown). Returns a Promise<boolean>. While the file's rows are still loading, no viewer is bound yet or an
  // export is gathering (also before setAsset; with assetId, until that file is set), the request waits and runs once all
  // is there. It settles false at once when the annotator is not mounted, the file kind has no review, or the panel
  // cannot show (a host without a reading panel, not drawing); later when the id is not among the loaded rows, another
  // file is set first, the annotator unmounts, or a newer focusNote replaces it. docs/ARCHITECTURE.md "Annotator store".
  let focusWant = null;   // { id, aid (null: the next file set), done(ok) }
  function focusTarget(id){
    const n = S.items.get(id);
    if (n?.kind === "note") return { note: id, rid: null };
    for (const it of S.items.values())
      if (it.kind === "note" && liveReplies(it).some((r) => r.id === id)) return { note: it.id, rid: id };
    return null;
  }
  const focusReady = () => !!S.ui && !!S.asset && !S.loading && !S.gathering && !!(S.b2 || S.b3 || S.kind === "audio");
  function focusNow(id){
    const tg = focusTarget(String(id ?? ""));
    if (!tg) return false;
    if (!panelShown()) togglePanel(true);
    if (!panelShown()) return false;   // (no reading panel and not drawing: nothing to show the note in)
    // The status filter must not hide the card (a done note with the filter on "Open").
    const st = S.items.get(tg.note).data.status;
    if (S.filter !== "all" && S.filter !== (st === "done" || st === "progress" ? st : "open")){ S.filter = "all"; writeJSON("sight.annotate.filter", S.filter); }
    if (tg.rid && S.hiddenReplies.delete(tg.rid)) renderAll();
    S.pinFocus = null;   // goNote toggles: from null it always picks
    goNote(tg.note);
    const sel = `.an-note[data-id="${CSS.escape(tg.note)}"]`;
    requestAnimationFrame(() => {
      const card = S.ui?.querySelector(`.an-list ${sel}`);
      (tg.rid ? card?.querySelector(`[data-rid="${CSS.escape(tg.rid)}"]`) || card : card)?.scrollIntoView({ block: "nearest" });
    });
    return true;
  }
  function focusNote(id, assetId){
    focusWant?.done(false);
    focusWant = null;
    if (!S.ui) return Promise.resolve(false);
    const aid = assetId ?? null;
    if (S.asset && (aid == null || aid === S.asset.id)){
      if (!supported()) return Promise.resolve(false);
      if (focusReady()) return Promise.resolve(focusNow(id));
    }
    return new Promise((resolve) => {
      const w = { id, aid: aid ?? S.asset?.id ?? null, done: (ok) => { if (focusWant === w) focusWant = null; resolve(ok); } };
      focusWant = w;
    });
  }
  // Called when a file is set (aid) and whenever rows land, a viewer binds or an export ends: runs a waiting focusNote.
  function focusPending(aid){
    const w = focusWant;
    if (!w) return;
    if (aid !== undefined){
      if (w.aid == null) w.aid = aid;
      if (w.aid !== aid || !supported()) w.done(false);
      return;
    }
    if (S.asset?.id === w.aid && focusReady()) w.done(focusNow(w.id));
  }
  // Board: back to where the note was written (ctx.bv), else to its drawings — gliding, not jumping.
  function flyToNote(id){
    const bv = S.items.get(id)?.data.ctx?.bv;
    if (bv && bv.w > 0 && bv.h > 0) host.frameRect?.(bv.x, bv.y, bv.x + bv.w, bv.y + bv.h, { smooth: true, pad: 0 });
    else frameNote(id);
  }
  // Board: the camera goes to the picked note's drawings (the host's frameRect moves the board view).
  function frameNote(id){
    let box = null;
    for (const it of S.items.values()){
      if (!isDrawing(it) || it.data.note !== id || !visibleNow(it)) continue;
      const b = boundsOf(it);
      box = box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])] : b.slice();
    }
    if (box) host.frameRect?.(box[0], box[1], box[2], box[3], { smooth: true });
  }
  function goView(vk, v3d, ex){
    const v = S.views.get(vk);
    if (!v || !S.b3) return;
    // Shading, lights and the rest come from the note (or the view's last note); explode from the note it
    // was made at (ex), else from the view.
    const look = v3d || v.v3d;
    if (look){ const { explode, ...rest } = look; host.setV3D?.(rest); }
    if (typeof ex === "number") host.setV3D?.({ explode: ex });
    else viewExplode(vk);
    // The meshes the view was made with: hidden ones hidden, the rest shown (an empty list shows all).
    if (v.hidden) S.b3.setHidden?.(v.hidden);
    if (v.anim) S.b3.setAnim?.(v.anim);
    S.b3.setCam(v.cam);
    S.curVk = vk;
    afterChange();
  }
  // An attached picture, large. A note's own picture (from: {note, shot}) shows the text plate: the
  // note's text and the picture's own, editable there.
  // Zoom / pan as the viewer (viewer-input.js: wheel, right / middle drag, left drag pans, two fingers);
  // a click closes it, a double-click or F fits it again. The picture is not draggable (a native image
  // drag would light the window's file-drop zones as if a file came from outside).
  function showShot(src, from){
    const ov = document.createElement("div");
    ov.className = "an-shotview";
    ov.innerHTML = `<img src="${src}" alt="" draggable="false">`;
    closeShotView();
    const img = ov.firstChild;
    let plate = null, input = null, sc = 1, tx = 0, ty = 0;
    const apply = () => { img.style.transform = sc === 1 && !tx && !ty ? "" : `translate(${tx}px, ${ty}px) scale(${sc})`; };
    const fit = () => { sc = 1; tx = ty = 0; apply(); };
    const close = () => { input?.destroy(); plate?.destroy(); ov.remove(); if (S.shotView === close){ S.shotView = null; S.shotFit = null; } };
    S.shotView = close;
    S.shotFit = fit;
    // The lightbox / compare under it must not take these too (its own zoom, its fit, its context menu).
    for (const ev of ["pointerdown", "wheel", "dblclick", "contextmenu", "click"]) ov.addEventListener(ev, (e) => e.stopPropagation());
    ov.addEventListener("contextmenu", (e) => e.preventDefault());
    ov.addEventListener("dragstart", (e) => e.preventDefault());
    input = attachViewerInput(ov, {
      canStart: (e) => !e.target?.closest?.(".scp"),  // (the text plate keeps its own presses)
      click: close,
      dblclick: (e) => { if (!e.target?.closest?.(".scp")) fit(); },
      pan: (dx, dy) => { tx += dx; ty += dy; apply(); },
      zoom: (f, x, y) => {
        const r = ov.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const ns = Math.min(64, Math.max(0.05, sc * f)), k = ns / sc;
        tx = x - cx - k * (x - cx - tx); ty = y - cy - k * (y - cy - ty); sc = ns;
        apply();
      },
      zoomSettings: () => host.viewZoomSettings?.() || {},
    });
    S.light?.appendChild(ov);
    if (!from?.note) return;
    plate = createPlate(ov, { storeKey: "sight.annotate.plate", t: T });
    const pic = { shot: from.shot };
    const paint = () => {
      const n = S.items.get(from.note);
      if (!n || n.kind !== "note" || !ov.isConnected){ plate.set(null); return; }
      const k = (n.data.shots || []).indexOf(from.shot);
      plate.set({ key: n.id + "|" + RC.picKey(pic), num: numOfNote(n.id), cls: noteCls(n), label: k >= 0 && (n.data.shots || []).length > 1 ? T("pic.attachedN", { n: k + 1 }) : T("pic.attached"),
        theme: n.data.text || "", text: RC.captionOf(n.data, pic), placeholder: T("pic.noText"),
        onSave: can("write") ? (v) => { setCaptionFor(n.id, pic, v); paint(); } : undefined });
    };
    paint();
  }

  // The enlarged attached picture (and its plate), if one is open.
  function closeShotView(){ S.shotView?.(); }

  // ---- picture texts (FORMAT.md captions): the note's text is the topic, each picture may add its own -----
  // The picture a note context stands for: the image itself, the video frame, the 3D view.
  function picOfCtx(c){
    if (S.kind === "video") return c?.t != null ? { t: c.t } : {};
    if (S.kind === "model3d") return c?.vk ? { vk: c.vk } : {};
    return {};
  }
  // Picture texts typed in the composer before the note exists (0.182.0): the second field holds the text of the
  // picture on screen, and each picture keeps its own (S.capDrafts) as the frame / view changes, so a note's frames /
  // views get their texts typed one by one and the note is made with all of them in one go (addNote). Key: the
  // picture's caption key (RC.picKey: "t:<frame>", "vk:<view>"; a 3D camera that is no view yet becomes one as a
  // text is typed there); "here" for an image / PSD: the picture the note is made on. Drafts wait per file (capStash). Typing always saves under the key the field shows
  // (S.capKey); a frame / view change shows that picture's text (syncDraft, from renderPending).
  const noDrafts = () => S.kind === "audio" || isBoard();
  // The picture on screen: null for "here" (an image / PSD); undefined while a video / model is not bound yet (setAsset
  // runs before the viewer mounts: nothing to key by). 3D: make turns a camera that is no view yet into one (a text
  // typed there is that view's: it cannot drift to another camera); without make such a camera is "here" (no text).
  function draftPic(make = false){
    if (S.kind !== "video" && S.kind !== "model3d") return null;
    const c = ctxNow(false, make);
    if (!c) return undefined;
    if (S.kind === "video") return c.t != null ? { t: c.t } : undefined;
    return c.vk ? { vk: c.vk } : null;
  }
  function saveDraft(){
    const cin = S.ui?.querySelector(".an-cin");
    if (!cin || noDrafts()) return;
    const v = cin.value;
    let k = S.capKey;
    if (k == null || (k === "here" && S.kind === "model3d" && v.trim()) || (k.startsWith("vk:") && !S.views.has(k.slice(3)))){
      const p = draftPic(S.kind === "model3d" && !!v.trim());
      if (p === undefined) return;   // (not bound: the field keeps the text, saved with the next keystroke)
      k = S.capKey = p ? RC.picKey(p) : "here";
    }
    const was = draftMarksSig();
    if (v.trim()) S.capDrafts.set(k, { pic: k === "here" ? null : picOfKey(k), text: v, at: S.capDrafts.get(k)?.at || Date.now(), view: k.startsWith("vk:") ? S.views.get(k.slice(3)) || null : null });
    else S.capDrafts.delete(k);
    // A video: the frame's timeline mark comes / goes with its text (as a 3D view's chip); its title follows on blur.
    if (draftMarksSig() !== was) renderMarks();
  }
  // The field shows the text of the picture on screen. While it has the focus its key stays as long as the picture
  // moves by itself (a playing video / Compare clock, a playing 3D animation, a camera still gliding: the typing must
  // not scatter or be cut off); a move to another picture that then holds still for a moment (a chip, a mark, a frame
  // step, a seek) takes the focus off the field, so it shows that picture's text (the blur handler syncs it).
  let capSeen = null;   // {k, at}: the other picture the focused field saw, since when (it must hold still)
  function syncDraft(force = false){
    const cin = S.ui?.querySelector(".an-cin");
    if (!cin || noDrafts()) return;
    const p = draftPic();
    if (p === undefined) return;
    const k = p ? RC.picKey(p) : "here";
    if (!force && S.capKey != null && document.activeElement === cin){
      const m = S.b2?.isVid ? S.b2.media : null;
      const moving = host.isPlaying ? host.isPlaying() : (!!m && !m.paused && !m._blip);   // (_blip: a scrub's audio run)
      if (k === S.capKey || moving || S.b3?.getAnimState?.()?.playing){ capSeen = null; return; }
      const now = performance.now(), cam = S.kind === "model3d" ? curCam() : null;
      // (Re-checked: still means the key and the 3D camera both — a gliding camera keeps k "here" all the way.)
      if (capSeen?.k !== k || (cam && !(capSeen.cam && camMatch(capSeen.cam, cam)))){ capSeen = { k, at: now, cam: cam && JSON.parse(JSON.stringify(cam)) }; setTimeout(() => syncDraft(), 260); return; }
      if (now - capSeen.at < 250) return;
      capSeen = null;
      cin.blur();   // (the blur handler runs syncDraft again, unfocused)
      return;
    }
    capSeen = null;
    if (k === S.capKey) return;
    S.capKey = k;
    const want = S.capDrafts.get(k)?.text || "";
    if (cin.value !== want){ cin.value = want; cin.style.height = "auto"; cin.style.height = want ? Math.min(120, cin.scrollHeight + 2) + "px" : ""; }
  }
  const numOfNote = (id) => { const i = notesSorted().findIndex((n) => n.id === id); return i >= 0 ? i + 1 : ""; };
  const noteCls = (n) => n.data.status === "done" ? "done" : n.data.status === "progress" ? "progress" : "open";
  function setCaptionFor(id, pic, text){
    const n = S.items.get(id);
    if (!n || n.kind !== "note" || RC.captionOf(n.data, pic, sameFrame) === String(text || "").trim()) return;
    commit([id], () => {
      const d = S.items.get(id).data;
      const caps = RC.withCaption(d, pic, text, sameFrame);
      if (caps) d.captions = caps; else delete d.captions;
      d.edited_at = Date.now();  // the note's content stamp, as for its text
    });
  }
  // A caption key back to its picture (RC.picKey's forms).
  function picOfKey(k){
    if (k.startsWith("shot:")) return { shot: k.slice(5) };
    if (k.startsWith("vk:")) return { vk: k.slice(3) };
    if (k.startsWith("pg:") && k.length > 3) return { pg: k.slice(3) };
    if (k.startsWith("t:") && Number.isFinite(Number(k.slice(2)))) return { t: Number(k.slice(2)) };
    return {};
  }
  function picLabel(n, pic){
    if (pic.shot != null){ const sh = n.data.shots || [], k = sh.indexOf(pic.shot); return k >= 0 && sh.length > 1 ? T("pic.attachedN", { n: k + 1 }) : T("pic.attached"); }
    if (pic.vk) return T("ctx.view", { n: viewNumber(pic.vk) || "?" });
    if (pic.pg) return T("pic.sheet", { n: noteSheets(n).indexOf(pic.pg) + 1 || "?" });
    if (pic.t != null) return fmtTime(pic.t, S.fps);
    return T(S.kind === "video" ? "pic.frame" : S.kind === "model3d" ? "pic.view" : "pic.picture");
  }
  // Under a note's pictures: each picture's own text with which picture it is (frames in time order,
  // views in view order, attached pictures in their order). Double-click edits one.
  function captionsHtml(n){
    const caps = n.data.captions;
    if (!caps || typeof caps !== "object") return "";
    const shots = n.data.shots || [];
    const sheets = isPic() ? noteSheets(n) : [];
    const rank = (p) => p.shot != null ? [3, shots.indexOf(p.shot)] : p.vk ? [2, viewNumber(p.vk) || 1e9] : p.t != null ? [1, p.t] : p.pg ? [0, sheets.indexOf(p.pg) + 1 || 1e9] : [0, 0];
    const list = Object.entries(caps).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => ({ k, v, p: picOfKey(k) }))
      .sort((a, b) => { const x = rank(a.p), y = rank(b.p); return x[0] - y[0] || x[1] - y[1]; });
    if (!list.length) return "";
    return `<div class="an-caps">${list.map((c) => `<div class="an-cap" data-cap="${esc(c.k)}" title="${TH("pic.cap.title")}"><b>${esc(picLabel(n, c.p))}</b><span>${esc(c.v)}</span></div>`).join("")}</div>`;
  }
  // The picture of picked note n that is on screen, or null: the image itself; a video frame the note
  // is on (a frame it drew on, a frame with a text; a text-only note: the frame it was written on); a
  // 3D view of it.
  function platePic(n){
    if (S.kind === "image" || S.kind === "psd"){
      const pg = S.pinFocus === n.id ? curSheet() : null;
      return pg ? { pic: { pg }, label: picLabel(n, { pg }) } : { pic: {}, label: T("pic.picture") };
    }
    const own = [...S.items.values()].filter((it) => isDrawing(it) && it.data.note === n.id && !it.data.reply);
    const keys = Object.keys(n.data.captions || {}).map(picOfKey);
    if (S.kind === "video"){
      const f = frameNow();
      if (!f) return null;
      const hit = noteFrames(n).find((t) => sameFrame(t, f.t));
      return hit != null ? { pic: { t: Number(hit) }, label: ctxLabel({ t: Number(hit) }) } : null;
    }
    if (S.kind === "model3d"){
      const vk = S.curVk;
      if (!vk) return null;
      const vks = [n.data.ctx?.vk, ...own.map((it) => it.data.ctx?.vk || n.data.ctx?.vk), ...keys.map((p) => p.vk)];
      return vks.includes(vk) ? { pic: { vk }, label: T("ctx.view", { n: viewNumber(vk) || "" }) } : null;
    }
    return null;
  }
  function ensurePlate(){
    const el = surfaceEl();
    if (!el) return null;
    if (S.plate && S.plate.el.parentNode === el) return S.plate;
    S.plate?.destroy();
    S.plate = createPlate(el, { storeKey: "sight.annotate.plate", t: T });
    return S.plate;
  }
  // The plate over the picture. While annotating, only the picked note's (its text and the picture's own).
  // While just watching, the same text for every note that stands on the picture on screen — drawings
  // already stay up with the mode off (shownOff); the words used to vanish with it. Read-only then.
  function paintPlate(){
    if (S.on){
      const n = S.pinFocus ? S.items.get(S.pinFocus) : null;
      const cur = n && n.kind === "note" ? platePic(n) : null;
      if (!cur){ S.plate?.set(null); return; }
      const P = ensurePlate();
      if (!P) return;
      const id = n.id, pic = cur.pic;
      P.set({ key: id + "|" + RC.picKey(pic), num: numOfNote(id), cls: noteCls(n), label: cur.label,
        theme: n.data.text || "", text: RC.captionOf(n.data, pic, sameFrame), placeholder: T("pic.noText"),
        onSave: (v) => setCaptionFor(id, pic, v) });
      return;
    }
    if (!shownOff() || S.hidden){ S.plate?.set(null); return; }
    const pinned = S.pinFocus ? S.items.get(S.pinFocus) : null;
    const hits = [];
    for (const n of notesSorted()){
      if (pinned && pinned.kind === "note" && n.id !== pinned.id) continue;
      const cur = platePic(n);
      if (!cur) continue;
      const text = RC.captionOf(n.data, cur.pic, sameFrame);
      const theme = (n.data.text || "").trim();
      if (!text && !theme) continue;
      hits.push({ n, cur, text, theme });
    }
    if (!hits.length){ S.plate?.set(null); return; }
    const P = ensurePlate();
    if (!P) return;
    if (hits.length === 1){
      const h = hits[0];
      P.set({ key: "w|" + h.n.id + "|" + RC.picKey(h.cur.pic), num: numOfNote(h.n.id), cls: noteCls(h.n), label: h.cur.label, theme: h.theme, text: h.text });
      return;
    }
    const text = hits.map((h) => {
      const num = numOfNote(h.n.id);
      const head = [num ? String(num) + "." : "", h.theme].filter(Boolean).join(" ");
      return [head, h.text].filter(Boolean).join("\n");
    }).join("\n\n");
    P.set({ key: "w|" + hits.map((h) => h.n.id).join(",") + "|" + RC.picKey(hits[0].cur.pic), label: hits[0].cur.label, text });
  }

  async function addNote(){
    if (!allowed("write")) return;
    const inp = S.ui?.querySelector(".an-compose .an-input"), cin = S.ui?.querySelector(".an-cin");
    // The picture texts typed so far, each for its own picture (draftKey; the field on screen saved first).
    // (audio and boards have no picture text: the field is hidden, a text left in it from another file is not taken)
    saveDraft();
    const text = (inp?.value || "").trim(), drafts = noDrafts() ? [] : [...S.capDrafts].filter(([, d]) => d.text.trim()).map(([k, d]) => [k, { ...d }]);
    // Something of this note must be here: words, a screenshot, or a drawing on screen / just made. Old sketches on
    // other frames alone do not make an empty note (they go into the next real one).
    const fresh = (it) => ctxShown(it) || (it.data.created || 0) >= S.composeSince || S.adopt.has(it.id);
    if (!text && !drafts.length && !S.pending.length && !pendingDrawings().some(fresh)){ toast(TH("msg.emptyNote")); return; }
    // Compare: the picture is the comparison as shown. The frame and the file are read when that
    // picture is taken — the upload can take a while, and the playhead or the selected layer may move.
    const assetId = S.asset?.id || null;
    let ctx = null;
    if (host.captureView && surfaceEl()){
      try {
        const res = await composeView();
        if (!S.asset || S.asset.id !== assetId){ toast(TH("msg.layerChanged")); return; }
        ctx = ctxNow(true, true);
        if (res?.cv){
          const r = await uploadCanvas(res.cv);
          if (!S.asset || S.asset.id !== assetId){ toast(TH("msg.layerChanged")); return; }
          S.pending.unshift({ id: r.id, url: r.url });
        }
      } catch (e){ console.warn(e); }
    }
    if (!S.asset || S.asset.id !== assetId){ toast(TH("msg.layerChanged")); return; }
    if (!ctx) ctx = ctxNow(true, true);
    const note = { id: uid(), kind: "note", sub: null, z: 0, data: { text, author: reviewer(), created: Date.now(), status: "open", ctx, shots: S.pending.map((p) => p.id) } };
    // The host's context for the note (the version compare: the comparison it was written in, FORMAT.md `compare`).
    const extra = host.noteExtra?.();
    if (extra) Object.assign(note.data, extra);
    // Each picture text goes to its picture (a frame / view); the one typed where no picture key was known (an image,
    // a 3D camera that is no view yet) to the picture the note is made on. Two for one picture are joined.
    // A 3D view only a text was typed at (no row carries its camera: no drawing there, not the note's own view) would
    // be an unknown view after a reload ("View ?"): its text goes to the note's own picture too.
    // So does a view the note's own picture stands for (same camera, meshes, explode and pose under another key: its
    // drawings take the note's view below, so no row would keep that key).
    const rowView = (vk) => vk === ctx?.vk || [...S.items.values()].some((it) => it.data?.ctx?.vk === vk);
    const sameAsNote = (vk) => { const pv = S.views.get(vk); return !!(ctx?.cam && pv && camMatch(pv.cam, ctx.cam) && sameHidden(pv.hidden, ctx.hidden ?? null) && explodeSame(pv, ctx.explode) && RC.animMatch(pv.anim, ctx.anim ?? null)); };
    for (const [k, d] of drafts){
      const pic = k === "here" || (d.pic?.vk && (!rowView(d.pic.vk) || sameAsNote(d.pic.vk))) ? picOfCtx(ctx) : d.pic, was = RC.captionOf(note.data, pic, sameFrame);
      const caps = RC.withCaption(note.data, pic, was ? was + "\n" + d.text.trim() : d.text, sameFrame);
      if (caps) note.data.captions = caps;
    }
    const linked = pendingDrawings();
    // (refused — the rights changed while the pictures uploaded: the words and pictures stay in the composer)
    if (!commit([note.id, ...linked.map((it) => it.id)], () => {
      S.items.set(note.id, note);
      for (const it of linked){
        it.data.note = note.id;
        // A drawing not yet added, on the note's camera and meshes, is drawn over the picture the note is made
        // at: it takes the note's view and the amount now (drawings of other cameras keep theirs).
        const pv = it.data.ctx ? S.views.get(it.data.ctx.vk) : null;
        if (ctx && pv && camMatch(pv.cam, ctx.cam) && sameHidden(pv.hidden, ctx.hidden ?? null) && explodeSame(pv, ctx.explode) && RC.animMatch(pv.anim, ctx.anim ?? null)){
          it.data.ctx.vk = ctx.vk;
          if (ctx.explode != null) it.data.ctx.explode = ctx.explode;
        }
      }
    })) return;
    // Marks the step, so undoing it puts the screenshots and the words back into the composer.
    const step = S.undo[S.undo.length - 1];
    if (step) step.added = { text, caps: drafts, shots: note.data.shots.slice() };
    S.pending = [];
    S.capDrafts.clear(); S.capKey = null;
    for (const it of linked) S.adopt.delete(it.id);
    S.composeSince = Date.now();  // drawings made from here on count as the next note in the making (viewMode)
    S.cleanPic = true;            // the picture goes clean: the drawings are on the new note's card (modeAllows)
    // Leave the field so S / Shift+S / tool keys work again straight away.
    if (inp){ inp.value = ""; inp.style.height = ""; inp.blur(); }
    if (cin){ cin.value = ""; cin.style.height = ""; cin.blur(); }
    S.sel.clear();
    afterChange();
    const list = S.ui?.querySelector(".an-list");
    requestAnimationFrame(() => list?.querySelector(`[data-id="${note.id}"]`)?.scrollIntoView({ block: "nearest" }));
  }

  // ---- timeline markers -----------------------------------------------------------------------
  function renderMarks(){
    if (S.kind === "audio"){ renderAudioMarks(); return; }
    const track = S.bar && S.light?.querySelector(".vbar .vtrack");
    if (!track){ host.marksChanged?.(); return; } // (no bar of its own — compare: its shared timeline shows them)
    let box = track.querySelector(".an-marks");
    const v = S.kind === "video" ? video() : null;
    const dur = v && Number.isFinite(v.duration) ? v.duration : (S.asset?.duration || 0);
    if (!v || !dur){ box?.remove(); host.marksChanged?.(); return; }
    if (!box){
      box = document.createElement("div");
      box.className = "an-marks";
      track.appendChild(box);
      box.addEventListener("pointerdown", (e) => {
        const m = e.target.closest?.("[data-t]");
        if (!m) return;
        e.stopPropagation(); e.preventDefault();
        // The picture text field lets go first: while it has the focus it keeps its frame's text (syncDraft), so the
        // frame tapped would not show its own.
        const cf = S.ui?.querySelector(".an-cin");
        if (cf && document.activeElement === cf) cf.blur();
        const vid = video();
        if (!S.on) toggle(true);
        // The note first (it goes to its first frame), then this mark's frame: a note has a mark on each.
        if (m.dataset.note && S.pinFocus !== m.dataset.note) goNote(m.dataset.note);
        if (vid){ vidPause(vid); vidSeek(vid, landAt(Number(m.dataset.t))); }
      });
    }
    let html = "";
    // A mark sits where the playhead stands on its frame (landAt: a quarter into it), not at the frame's start: on a
    // short clip (10 frames) the start is a tenth of the bar from the next frame's and the mark looked one frame off.
    const at = (t) => (Math.min(1, Math.max(0, landAt(t) / dur)) * 100).toFixed(3);
    marks().forEach((m) => {
      const n = m.note, t = m.t;
      // (the compare's look, video-timeline.js .tl-mk: a tall tick for a note's frame, a short one for drawings, in the
      // track's --mk colour; an-mk / note / done / prog stay for the selectors; the dot CSS below skips .tl-mk through
      // :not(:where(…)), which adds no specificity: index.html's .wave-marks rules must still beat it)
      // A frame with a picture text waiting for the new note: a dot on its tick, the text in its title.
      const tx = m.txt ? " txt" : "", tt = m.txt ? "\n" + esc(m.txt.slice(0, 200)) : "";
      html += n ? `<i class="an-mk tl-mk note${n.data.status === "done" ? " done" : n.data.status === "progress" ? " prog" : ""}${tx}" data-t="${t}" data-note="${n.id}" style="left:${at(t)}%" title="${esc(m.num + ". " + (n.data.text || "").slice(0, 80))}${tt}"></i>`
        : `<i class="an-mk tl-mk${tx}" data-t="${t}" style="left:${at(t)}%" title="${m.txt && !hasDrawingAt(t) ? TH("mark.text", { time: esc(fmtTime(t, S.fps)) }) : TH("mark.drawing", { time: esc(fmtTime(t, S.fps)) })}${tt}"></i>`;
    });
    box.innerHTML = html;
    host.marksChanged?.(); // a sequence of clips (index.html) shows this clip's marks on its own bar too
  }
  // An audio file's notes as marks on its waveform (the host's box, bindAudio): a click / tap picks the note (the
  // panel opens) and plays from its time.
  function renderAudioMarks(){
    const box = S.au?.marks, a = audioEl();
    if (!box || !box.isConnected) return;
    const dur = a && Number.isFinite(a.duration) && a.duration > 0 ? a.duration : (Number(S.asset?.duration) || 0);
    if (!dur){ box.innerHTML = ""; return; }
    let html = "";
    notesSorted().forEach((n, i) => {
      const t = Number(n.data.ctx?.t);
      if (!Number.isFinite(t)) return;
      const cls = n.data.status === "done" ? " done" : n.data.status === "progress" ? " prog" : "";
      html += `<i class="an-mk note${cls}${S.pinFocus === n.id ? " pick" : ""}" data-note="${n.id}" style="left:${(Math.min(1, Math.max(0, t / dur)) * 100).toFixed(3)}%" title="${esc((i + 1) + ". " + fmtClock(t) + "  " + (n.data.text || "").slice(0, 80))}"><b>${i + 1}</b></i>`;
    });
    box.innerHTML = html;
  }
  // The host's audio player and the box for its marks (index.html mountWave); null unbinds.
  function bindAudio(el, marksBox){
    S.au = el ? { el, marks: marksBox || null } : null;
    if (!el) return;
    if (!vidWired.has(el)){
      vidWired.add(el);
      el.addEventListener("loadedmetadata", () => { if (S.au?.el === el) renderMarks(); });
      el.addEventListener("durationchange", () => { if (S.au?.el === el) renderMarks(); });
      // The composer's "at 1:23.4" follows the playhead.
      const moved = () => { if (S.au?.el === el && panelShown()) renderPending(); };
      el.addEventListener("timeupdate", moved); el.addEventListener("seeked", moved);
    }
    if (marksBox && !marksBox.dataset.anWired){
      marksBox.dataset.anWired = "1";
      marksBox.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;   // (the main button, a finger or a pen only)
        const m = e.target.closest?.("[data-note]");
        if (!m || S.au?.marks !== marksBox) return;
        e.stopPropagation(); e.preventDefault();
        const id = m.dataset.note;
        if (!panelShown()) togglePanel(true);
        if (S.pinFocus !== id) goNote(id);
        else { const n = S.items.get(id), au = audioEl(); if (au && n?.data.ctx?.t != null) au.currentTime = Number(n.data.ctx.t) || 0; }
        requestAnimationFrame(() => S.ui?.querySelector(`.an-list [data-id="${id}"]`)?.scrollIntoView({ block: "nearest" }));
      });
    }
    renderMarks();
    renderPending();
  }
  // The timeline's marks: {t, note?, num?, txt?}. A note has a mark on each frame it stands on (noteFrames:
  // its drawings' and its picture texts' frames — not the frame it was written on); a frame with only
  // loose drawings or a reply's has a plain one; so has a frame with a picture text typed for the note in the making
  // (S.capDrafts, 0.182.0: txt — the video counterpart of a 3D view chip with a text).
  function marks(){
    const out = [], seen = [];
    const has = (t) => seen.some((x) => sameFrame(x, t));
    notesSorted().forEach((n, i) => noteFrames(n).forEach((t) => {
      if (has(t)) return;
      seen.push(t); out.push({ t, note: n, num: i + 1 });
    }));
    for (const it of S.items.values()){
      const t = it.data.ctx?.t;
      if (!isDrawing(it) || t == null || has(t)) continue;
      seen.push(t); out.push({ t });
    }
    if (S.kind === "video") for (const d of S.capDrafts.values()){
      const t = d.pic?.t, txt = d.text.trim();
      if (t == null || !txt) continue;
      const m = out.find((x) => sameFrame(x.t, t));
      if (m) m.txt = txt; else { seen.push(t); out.push({ t, txt }); }
    }
    return out;
  }
  // The frames with a picture text waiting, as a signature: the marks are redrawn when it changes (saveDraft).
  const draftMarksSig = () => S.kind !== "video" ? "" : [...S.capDrafts.keys()].filter((k) => k.startsWith("t:") && S.capDrafts.get(k).text.trim()).sort().join();
  const hasDrawingAt = (t) => [...S.items.values()].some((it) => isDrawing(it) && it.data.ctx?.t != null && sameFrame(it.data.ctx.t, t));
  function markerTimes(){
    return marks().map((m) => m.t).sort((a, b) => a - b);
  }
  function stepFrame(n){
    const v = video();
    if (!v) return false;
    vidPause(v);
    if (!(v.duration > 0) || v.readyState < 1) return true; // no metadata yet: nothing to step (nor to cross)
    const fd = frameDur();
    // From the frame on screen (floor): rounding skipped a frame from its second half.
    const t = (Math.floor(v.currentTime / fd + 1e-6) + n) * fd + fd * 0.01;
    // A sequence of clips (index.html): past either end, the step moves into the neighbouring clip.
    if ((t < 0 || t > (v.duration || 0) - fd * 0.5) && host.seqEdge?.(n, fd)) return true;
    vidSeek(v, clamp(t, 0, v.duration || 0));
    return true;
  }
  function jumpMarker(dir){
    const v = video();
    if (!v) return false;
    const ts = markerTimes(), cur = v.currentTime, eps = frameDur() * 0.5;
    const t = dir > 0 ? ts.find((x) => x > cur + eps) : [...ts].reverse().find((x) => x < cur - eps);
    // A sequence of clips: the nearest marker in the clips after / before this one.
    if (t == null){ if (!host.seqMarker?.(dir)) toast(TH(dir > 0 ? "msg.noLaterMark" : "msg.noEarlierMark")); else v.pause(); return true; }
    vidPause(v);
    vidSeek(v, landAt(t));
    return true;
  }

  // ---- frame stamp ----------------------------------------------------------------------------
  // The frame on screen as a label over the video (not a drawing; annotation mode, video only). One icon toggles
  // it, the ▾ beside it (or a tap on the stamp) opens the settings, a drag - mouse, pen or finger - moves it and
  // snaps to the nearest of eight spots on release. While it is on, the same settings draw the label burned
  // into report pictures (bakeFrame), so both look alike: sizes are relative to the picture's width.
  function stampText(t, mode){
    const parts = RC.frameLabel(t, S.fps).split(" / ");  // "f128 / 0:05+3"
    return mode === "frame" ? parts[0] : mode === "time" ? parts[1] || parts[0] : parts.join(" / ");
  }
  let stampCx = null;
  // The label's box for a picture W px wide: font, padding, inset from the edge, and its size.
  function stampBox(text, W, st){
    const fs = Math.max(11, Math.round(W * st.size / 100)), pad = Math.round(fs * 0.4), m = Math.round(fs * 0.6);
    const font = `${st.font === "bold" ? 800 : 600} ${fs}px ${st.font === "mono" ? "ui-monospace, Consolas, monospace" : "system-ui, sans-serif"}`;
    const cx = stampCx || (stampCx = document.createElement("canvas").getContext("2d"));
    cx.font = font;
    return { fs, pad, m, font, text, w: Math.ceil(cx.measureText(text).width) + pad * 2, h: fs + pad * 2 };
  }
  // The box's top-left corner in a W x H picture for one of the eight spots.
  function stampXY(pos, W, H, b){
    return [pos.includes("l") ? b.m : pos.includes("r") ? W - b.m - b.w : (W - b.w) / 2,
      pos.includes("t") ? b.m : pos.includes("b") ? H - b.m - b.h : (H - b.h) / 2];
  }
  function paintStamp(force){
    const L = S.layer;
    if (!L) return;
    const g = geom(), v = video(), st = S.stamp, aOn = stampOn();
    const show = S.on && S.kind === "video" && aOn && g && g.nw && v;
    if (!show){ if (L.stamp) L.stamp.hidden = true; return; }
    if (!L.stamp){
      const el = document.createElement("div");
      el.className = "an-stamp";
      el.addEventListener("pointerdown", stampDown);
      for (const t of ["click", "dblclick"]) el.addEventListener(t, (ev) => ev.stopPropagation());  // not a play / pause of the viewer underneath
      L.root.appendChild(el);
      L.stamp = el;
      S.stampKey = ""; S.stampDrag = false;
    }
    if (S.stampDrag) return;
    const W = g.nw * g.s, H = g.nh * g.s, b = stampBox(stampText(frameStart(vidNow()), st.mode), W, st);
    const [x, y] = stampXY(st.pos, W, H, b);
    const key = [b.text, b.font, b.w, b.h, st.color, st.bg, st.bgOp, r2(g.ox + x), r2(g.oy + y)].join("|");
    L.stamp.hidden = false;
    if (key === S.stampKey && !force) return;
    S.stampKey = key;
    const e = L.stamp;
    e.textContent = b.text;
    e.style.cssText = `left:${g.ox + x}px;top:${g.oy + y}px;width:${b.w}px;height:${b.h}px;font:${b.font};line-height:${b.fs}px;padding:${b.pad}px 0;` +
      `color:${st.color};background:${st.bgOp > 0 ? hexA(st.bg, st.bgOp) : "transparent"}`;
  }
  function stampDown(e){
    if (e.altKey || e.button !== 0 || !S.on || S.stampDrag) return;  // Alt: the viewer's own press; a second pointer is ignored
    e.preventDefault(); e.stopPropagation();
    // (g is taken at pointerdown: a zoom in mid-drag uses stale values - accepted.)
    const el = e.currentTarget, g = geom(), [px, py] = local(e), x0 = el.offsetLeft, y0 = el.offsetTop;
    const W = g.nw * g.s, H = g.nh * g.s, w = el.offsetWidth, h = el.offsetHeight;
    let moved = false;
    S.stampDrag = true;
    try { el.setPointerCapture(e.pointerId); } catch {}
    const mv = (ev) => {
      const [cx, cy] = local(ev);
      if (!moved && Math.hypot(cx - px, cy - py) < 4) return;
      moved = true;
      el.style.left = clamp(x0 + cx - px, g.ox, g.ox + W - w) + "px";
      el.style.top = clamp(y0 + cy - py, g.oy, g.oy + H - h) + "px";
    };
    const end = (ev) => {
      el.removeEventListener("pointermove", mv); el.removeEventListener("pointerup", end); el.removeEventListener("pointercancel", end); el.removeEventListener("lostpointercapture", end);
      try { el.releasePointerCapture(e.pointerId); } catch {}
      S.stampDrag = false;
      if (moved && ev.type === "pointerup"){
        const cx = el.offsetLeft - g.ox + w / 2, cy = el.offsetTop - g.oy + h / 2, b = { m: Math.round(Math.max(11, Math.round(W * S.stamp.size / 100)) * 0.6), w, h };
        let best = null, bd = Infinity;
        for (const pos of STAMP_POS){
          if (!pos) continue;
          const [x, y] = stampXY(pos, W, H, b), d = Math.hypot(x + w / 2 - cx, y + h / 2 - cy);
          if (d < bd){ bd = d; best = pos; }
        }
        S.stamp.pos = best; saveStamp(); paintStampPop();
      } else if (!moved && ev.type === "pointerup") toggleStampPop(true);
      paintStamp(true);
    };
    el.addEventListener("pointermove", mv); el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end); el.addEventListener("lostpointercapture", end);
  }
  function toggleStamp(){
    if (S.kind !== "video" || !S.on) return false;  // Video-group rows also run outside annotation mode: let the key fall through there
    setStampOn(S.asset?.id, !stampOn());
    paintBar(); paintStamp(true); paintStampPop();
    toast(TH(stampOn() ? "stamp.on" : "stamp.off"));
    return true;
  }
  let stampPop = null;
  function buildStampPop(lightEl, bar){
    stampPop?.remove();
    const seg = (k, opts) => `<span class="an-seg">${opts.map(([id, n]) => `<button type="button" data-sk="${k}" data-sv="${id}">${TH(n)}</button>`).join("")}</span>`;
    const pop = document.createElement("div");
    pop.className = "an-stampop";
    pop.hidden = true;
    pop.innerHTML = `
      <div class="an-spr"><b>${TH("stamp.title")}</b><button type="button" class="an-ib" data-sx="close" title="${TH("stamp.close")}">${ICON.close}</button></div>
      <div class="an-spr"><span>${TH("stamp.show")}</span>${seg("mode", [["both", "stamp.mode.both"], ["frame", "stamp.mode.frame"], ["time", "stamp.mode.time"]])}</div>
      <div class="an-spr"><span>${TH("stamp.size")}</span><input type="range" data-sr="size" min="1" max="8" step="0.1"><em data-se="size"></em></div>
      <div class="an-spr"><span>${TH("stamp.text")}</span><label class="an-pc"><input type="color" data-sc="color"></label>
        <span>${TH("stamp.backdrop")}</span><label class="an-pc"><input type="color" data-sc="bg"></label></div>
      <div class="an-spr"><span>${TH("stamp.opacity")}</span><input type="range" data-sr="bgOp" min="0" max="1" step="0.05"><em data-se="bgOp"></em></div>
      <div class="an-spr"><span>${TH("stamp.font")}</span>${seg("font", [["normal", "stamp.font.normal"], ["bold", "stamp.font.bold"], ["mono", "stamp.font.mono"]])}</div>
      <div class="an-spr"><span>${TH("stamp.position")}</span><span class="an-spos">${STAMP_POS.map((p) => p ? `<button type="button" data-sk="pos" data-sv="${p}" title="${TH("stamp.pos." + p)}">${STAMP_ARROW[p]}</button>` : `<i></i>`).join("")}</span>
        <button type="button" class="an-ib" data-sx="reset" title="${TH("stamp.reset.title")}">${TH("stamp.reset")}</button></div>`;
    pop.addEventListener("pointerdown", (e) => e.stopPropagation());
    // Sliders / colour inputs keep their own keys; Escape still reaches onKey so it can close the popover.
    pop.addEventListener("keydown", (e) => { if (/^(INPUT|SELECT)$/.test(e.target.tagName) && !hotkey(e, "Escape")) e.stopPropagation(); });
    pop.addEventListener("click", (e) => e.target.closest?.("button")?.blur());  // a focused button must not swallow keys
    const set = (k, v) => { S.stamp[k] = v; saveStamp(); paintStamp(true); paintStampPop(); };
    pop.querySelectorAll("[data-sk]").forEach((b) => { b.onclick = () => set(b.dataset.sk, b.dataset.sv); });
    pop.querySelectorAll("[data-sr]").forEach((r) => r.addEventListener("input", () => set(r.dataset.sr, Number(r.value))));
    pop.querySelectorAll("[data-sc]").forEach((c) => c.addEventListener("input", () => set(c.dataset.sc, c.value)));
    pop.querySelector("[data-sx=close]").onclick = () => closeStampPop();
    pop.querySelector("[data-sx=reset]").onclick = () => { fillStamp({ ...STAMP_DEFAULT }); saveStamp(); paintStamp(true); paintStampPop(); };
    lightEl.appendChild(pop);
    stampPop = pop;
    host.registerAutoClose?.(pop, () => { pop.hidden = true; }, bar.querySelector("[data-act=stampset]"));
    paintStampPop();
  }
  function paintStampPop(){
    const pop = stampPop, st = S.stamp;
    if (!pop) return;
    pop.querySelectorAll("[data-sk]").forEach((b) => b.classList.toggle("on", String(st[b.dataset.sk]) === b.dataset.sv));
    pop.querySelectorAll("[data-sr]").forEach((r) => { r.value = st[r.dataset.sr]; });
    pop.querySelectorAll("[data-sc]").forEach((c) => { c.value = st[c.dataset.sc]; });
    pop.querySelector("[data-se=size]").textContent = st.size.toFixed(1) + "%";
    pop.querySelector("[data-se=bgOp]").textContent = Math.round(st.bgOp * 100) + "%";
  }
  function closeStampPop(){ if (stampPop) stampPop.hidden = true; }
  // force: open (a tap on the stamp); without: toggle (the ▾). Opening shows the stamp, so a change is seen at once.
  function toggleStampPop(force){
    const pop = stampPop, btn = S.bar?.querySelector("[data-act=stampset]");
    if (!pop || !btn || S.kind !== "video") return;
    if (!(force ?? pop.hidden)){ pop.hidden = true; return; }
    if (!stampOn()){ setStampOn(S.asset?.id, true); paintBar(); paintStamp(true); }
    pop.hidden = false;
    paintStampPop();
    const lr = S.light.getBoundingClientRect(), br = btn.getBoundingClientRect();
    pop.style.left = clamp(br.left - lr.left - pop.offsetWidth / 2, 8, Math.max(8, lr.width - pop.offsetWidth - 8)) + "px";
    pop.style.top = (br.bottom - lr.top + 8) + "px";
  }

  // ---- tick: follow video time / camera / viewport --------------------------------------------
  function tick(){
    S.raf = 0;
    if (!S.light) return;
    const g = geom();
    let sig = g ? `${r2(g.ox)},${r2(g.oy)},${r2(g.s)},${g.w},${g.h}` : "";
    const v = video();
    if (v || host.videoTime) sig += "|" + vidNow().toFixed(3);
    if (S.b3){
      const cam = curCam(), hid = curHidden();
      const ex = host.getV3D?.()?.explode;
      const vk = S.drag ? S.curVk : findVk(cam, hid, typeof ex === "number" ? ex : undefined);
      if (vk !== S.curVk && !S.drag){ S.curVk = vk; renderViews(); }
      if (cam) sig += "|" + cam.p.map((x) => x.toFixed(4)).join(",") + "|" + cam.t.map((x) => x.toFixed(4)).join(",");
      // A mesh shown or hidden (H, Ctrl+H, Alt+H) moves to another view like a camera move does.
      sig += "|h" + (hid ? hid.join(",") : "-");
      // The explode amount too: a view at another amount is another view (its drawings hide until it is the current one).
      sig += "|e" + (typeof ex === "number" ? ex.toFixed(4) : "-");
      // And the view itself (the animation pose decides it too): not the pose's time, which would repaint the
      // panel every frame while a model plays.
      sig += "|v" + (S.curVk || "-");
    }
    if (sig !== S.lastSig){
      S.lastSig = sig;
      if (!S.on && S.layer && shownOff()){ syncViewBox(); paintVisibility(); }
      if (!S.on && S.ui && !S.ui.hidden) syncDraft();   // (the composer shows with drawing off too: its picture text follows the frame)
      if (S.on){
        syncViewBox();
        paintVisibility();
        paintStamp();
        renderSel();
        if (S.edit) S.edit.place();
        if (S.pinEdit) S.pinEdit.place();
        if (S.ui && !S.ui.hidden) renderPending();
      }
    }
    if (S.on){ paintPlate(); S.raf = requestAnimationFrame(tick); }
    else if (followOff()) S.raf = requestAnimationFrame(tick);
  }
  function startTick(){ if (!S.raf) S.raf = requestAnimationFrame(tick); }
  // The playhead moved (a scrub, compare's shared clock) while the element may still be seeking:
  // repaint from vidNow() / host.videoTime, do not wait for "seeked" or mouseup.
  function followPlayhead(){
    if (!S.light || !(S.on || shownOff())) return;
    S.lastSig = "";
    startTick();
  }

  // ---- screenshots / compositing --------------------------------------------------------------
  const drawItems = (cx, items) => RC.drawCanvas(cx, items, numOf);
  // What is on screen right now (picture + visible drawings), at device resolution.
  async function composeView(){
    await RC.imagesReady(visibleDrawings());  // reference images decoded before they are drawn
    const g = geom();
    if (!g) return null;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cv = document.createElement("canvas");
    cv.width = Math.round(g.w * dpr); cv.height = Math.round(g.h * dpr);
    const cx = cv.getContext("2d");
    const bg = getComputedStyle(surfaceEl()).backgroundColor;
    cx.fillStyle = bg && bg !== "rgba(0, 0, 0, 0)" ? bg : ((cs) => cs.getPropertyValue("--an-bg").trim() || cs.getPropertyValue("--bg").trim())(getComputedStyle(document.body)) || "#151619";
    cx.fillRect(0, 0, cv.width, cv.height);
    // The host paints what is on screen itself (compare: every layer in its split / tile, blend mode, labels);
    // ox / oy: where this surface sits in that picture. The drawings go on top, in this surface's geometry.
    const hv = S.b2 && host.captureView?.(dpr);
    if (hv){
      const hx = hv.cv.getContext("2d");
      hx.save();
      hx.beginPath(); hx.rect(dpr * hv.ox, dpr * hv.oy, dpr * g.w, dpr * g.h); hx.clip(); // (on screen they stay in this surface)
      hx.setTransform(dpr * g.s, 0, 0, dpr * g.s, dpr * (g.ox + hv.ox), dpr * (g.oy + hv.oy));
      if (!S.hidden) drawItems(hx, visibleDrawings());
      hx.restore();
      return { cv: hv.cv, dpr, ox: hv.ox, oy: hv.oy };
    }
    if (S.b2){
      const m = S.b2.media;
      cx.setTransform(dpr * g.s, 0, 0, dpr * g.s, dpr * g.ox, dpr * g.oy);
      try { cx.drawImage(m, 0, 0, g.nw, g.nh); } catch {}
    } else if (S.b3){
      const c3 = S.b3.capture();
      if (c3) cx.drawImage(c3, 0, 0, cv.width, cv.height);
      cx.setTransform(dpr * g.s, 0, 0, dpr * g.s, dpr * g.ox, dpr * g.oy);
    }
    if (!S.hidden) drawItems(cx, visibleDrawings());
    cx.setTransform(1, 0, 0, 1, 0, 0);
    return { cv, dpr };
  }
  // The area an exported 2D picture covers, in native pixels: the frame, grown to every drawing that reaches past
  // its edge plus a margin of 3% of the frame's longer side on that side. Capped at three frames each way (a stray
  // drawing far away must not make a giant picture of nothing).
  function exportExtent(items, nw, nh){
    let x0 = 0, y0 = 0, x1 = nw, y1 = nh;
    for (const it of items){
      const b = boundsOf(it);
      if (!b.every(Number.isFinite) || (b[2] - b[0] <= 0 && b[3] - b[1] <= 0)) continue;
      x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]);
    }
    const pad = 0.03 * Math.max(nw, nh);
    if (x0 < 0) x0 = Math.max(-3 * nw, x0 - pad);
    if (y0 < 0) y0 = Math.max(-3 * nh, y0 - pad);
    if (x1 > nw) x1 = Math.min(4 * nw, x1 + pad);
    if (y1 > nh) y1 = Math.min(4 * nh, y1 + pad);
    return [Math.floor(x0), Math.floor(y0), Math.ceil(x1), Math.ceil(y1)];
  }
  // The backdrop of an exported picture where it reaches past the frame: a set colour, or "auto" = the mean
  // colour of the frame's outer edge, so the margin reads as the frame going on. Kept in the settings
  // ("sight.annotate.exportBg"); set in the Export menu.
  const exportBgSetting = () => { const v = readJSON("sight.annotate.exportBg", "auto"); return typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : "auto"; };
  function exportBackdrop(media){
    const v = exportBgSetting();
    if (v !== "auto") return v;
    try {
      const N = 32, c = document.createElement("canvas");
      c.width = N; c.height = N;
      const cx = c.getContext("2d", { willReadFrequently: true });
      cx.drawImage(media, 0, 0, N, N);
      const d = cx.getImageData(0, 0, N, N).data;
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++){
        if (x > 1 && x < N - 2 && y > 1 && y < N - 2) continue;  // the outer two-pixel ring of the frame only
        const i = (y * N + x) * 4, a = d[i + 3] / 255;
        r += d[i] * a; g += d[i + 1] * a; b += d[i + 2] * a; n++;  // a transparent edge counts as black
      }
      const h = (x) => Math.round(x / n).toString(16).padStart(2, "0");
      return "#" + h(r) + h(g) + h(b);
    } catch { return "#000000"; }
  }
  // The full frame at native resolution (images / video), or the 3D view as rendered — used for
  // the PDF. `filter(it)` picks the drawings.
  function composeNative(filter, maxSide = 2000){
    const g = geom();
    if (!g) return null;
    if (S.b2){
      const m = S.b2.media, nw = g.nw, nh = g.nh;
      if (!nw || !nh) return null;
      const items = [...S.items.values()].filter((it) => isDrawing(it) && filter(it));
      // Drawings past the frame's edge widen the picture to them (plus a small margin on that side), over the
      // export backdrop (exportBackdrop: a set colour, or Auto = the frame's edge colour). [x0, y0]: the frame's
      // top-left in the picture, in native pixels.
      const [x0, y0, x1, y1] = exportExtent(items, nw, nh), W = x1 - x0, H = y1 - y0;
      const s = Math.min(1, maxSide / Math.max(W, H));
      const cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.round(W * s)); cv.height = Math.max(1, Math.round(H * s));
      const cx = cv.getContext("2d");
      // The frame's rectangle in the picture's pixels: the margin strips around it get the backdrop (not under it,
      // so a see-through picture looks the same widened or not), and the frame stamp sits on it (bakeFrame).
      // Whole pixels, so the frame's edge meets the margin without a half-covered seam.
      const fx = Math.round(-x0 * s), fy = Math.round(-y0 * s);
      const fw = Math.max(1, Math.min(cv.width - fx, Math.round(nw * s))), fh = Math.max(1, Math.min(cv.height - fy, Math.round(nh * s)));
      cv.frameRect = [fx, fy, fw, fh];
      if (W > nw || H > nh){
        cx.fillStyle = exportBackdrop(m);
        const r = (x, y, w, h) => { if (w > 0 && h > 0) cx.fillRect(x, y, w, h); };
        r(0, 0, cv.width, fy); r(0, fy + fh, cv.width, cv.height - fy - fh);
        r(0, fy, fx, fh); r(fx + fw, fy, cv.width - fx - fw, fh);
      }
      try { cx.drawImage(m, fx, fy, fw, fh); } catch { return null; }
      cx.setTransform(fw / nw, 0, 0, fh / nh, fx, fy);
      drawItems(cx, items);
      return cv;
    }
    if (S.b3){
      const c3 = S.b3.capture();
      if (!c3) return null;
      const cv = document.createElement("canvas");
      cv.width = c3.width; cv.height = c3.height;
      const cx = cv.getContext("2d");
      cx.drawImage(c3, 0, 0);
      const sc = c3.height / 1000;
      cx.setTransform(sc, 0, 0, sc, c3.width / 2, c3.height / 2);
      drawItems(cx, [...S.items.values()].filter((it) => isDrawing(it) && filter(it)));
      return cv;
    }
    return null;
  }
  async function uploadCanvas(cv){
    const blob = await new Promise((res) => cv.toBlob(res, "image/png"));
    if (!blob) throw new Error("encode failed");
    const r = await store.putShot(blob, "image/png");
    return r;
  }
  async function screenshot(region){
    if (!allowed("write")) return;
    if (!S.on) toggle(true);
    if (!surfaceEl()){ toast(TH("shot.nothing")); return; }
    if (region){
      finishEdit();
      S.region = { rect: null };
      S.light.classList.add("an-regioning");
      toast(TH("shot.dragArea"), 2600);
      if (S.hover) updateCursor(...S.hover);
      renderSel();
      return;
    }
    await capture(null);
  }
  async function finishRegion(){
    const R = S.region;
    S.region = null;
    S.light?.classList.remove("an-regioning");
    renderSel();
    if (!R?.rect) return;
    const [a, b, c, d] = R.rect;
    const rect = [Math.min(a, c), Math.min(b, d), Math.abs(c - a), Math.abs(d - b)];
    if (rect[2] < 6 || rect[3] < 6){ toast(TH("shot.small")); return; }
    await capture(rect);
  }
  function cancelRegion(){
    if (!S.region) return false;
    S.region = null;
    S.light?.classList.remove("an-regioning");
    renderSel();
    return true;
  }
  async function capture(rect){
    try {
      const res = await composeView();
      if (!res) return;
      let cv = res.cv;
      if (rect){
        const c2 = document.createElement("canvas"), dpr = res.dpr;
        c2.width = Math.round(rect[2] * dpr); c2.height = Math.round(rect[3] * dpr);
        const ox = res.ox || 0, oy = res.oy || 0; // (rect is in this surface's pixels)
        c2.getContext("2d").drawImage(cv, (rect[0] + ox) * dpr, (rect[1] + oy) * dpr, c2.width, c2.height, 0, 0, c2.width, c2.height);
        cv = c2;
      }
      const r = await uploadCanvas(cv);
      S.pending.push({ id: r.id, url: r.url });
      modeChanged();  // a screenshot waiting for its note: the clean picture
      S.light?.querySelector(".an-flash")?.classList.remove("go");
      const fl = S.light?.querySelector(".an-flash");
      if (fl){ void fl.offsetWidth; fl.classList.add("go"); }
      if (S.on && !panelShown()) togglePanel(true);
      renderPending();
      toast(TH("shot.added"));
    } catch (e){
      console.warn(e);
      toast(TH("shot.failed"));
    }
  }

  // ---- export / import ------------------------------------------------------------------------
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  function seekTo(v, t){
    return new Promise((res) => {
      if (Math.abs(v.currentTime - t) < 1e-4 && v.readyState >= 2){ res(); return; }
      let ended = false;
      const done = () => { if (ended) return; ended = true; v.removeEventListener("seeked", done); setTimeout(res, 30); };
      v.addEventListener("seeked", done);
      vidSeek(v, t); // a host with its own clock (compare) moves it; its element seeks on the next frame
      setTimeout(done, 3000);
    });
  }
  // Renders what a report needs: the cover (picture with every drawing) and per note its frame /
  // view with the drawings burned in (PDF). `forPage` (the HTML reviewer page): the pictures are
  // clean — the page draws the drawings itself from the package rows with review-core (and lets the
  // reviewer draw on them), so it gets the cover / frames without drawings, their pixel sizes and
  // `media` (how pictures map to doc units); picture notes get no frame of their own (the page
  // shows the cover with the note's drawings).
  // Report pictures are named by their file (and, for a video frame, RC.frameLabel: the frame number the
  // panel shows, and the timecode). While the frame stamp is on, that label is also burned into the picture's
  // corner, so it stays with the picture once it is taken out of the report; stamp off = clean pictures.
  const frameNo = (t) => Math.round(t * S.fps);
  const frameTitle = (a, t) => `${a.name} · ${RC.frameLabel(t, S.fps)}`;
  const viewTitle = (a, vk) => `${a.name} · View ${viewNumber(vk) || ""}`.trimEnd();
  // The label takes the frame-stamp settings (position, text, size, colours, font); the defaults are the look it
  // always had (top-left, "f128 / 0:05+3", white on a 60% black backdrop). The stamp's own toggle decides
  // whether it is burned at all (0.62.0), per video: `aid` is the exported asset (a report may run over several).
  function bakeFrame(cv, t, aid){
    if (!cv || !stampOn(aid)) return;
    const st = S.stamp, text = stampText(t, st.mode);
    if (!text) return;
    // On the frame, sized to it, also when the picture was widened past it (composeNative frameRect).
    const [fx, fy, fw, fh] = cv.frameRect || [0, 0, cv.width, cv.height];
    const b = stampBox(text, fw, st), [sx, sy] = stampXY(st.pos, fw, fh, b), x = fx + sx, y = fy + sy, cx = cv.getContext("2d");
    cx.save();
    // composeNative leaves its downscale on the context: draw the label in device pixels.
    cx.setTransform(1, 0, 0, 1, 0, 0);
    cx.font = b.font;
    cx.textBaseline = "top";
    if (st.bgOp > 0){ cx.fillStyle = hexA(st.bg, st.bgOp); cx.fillRect(x, y, b.w, b.h); }
    cx.fillStyle = st.color;
    cx.fillText(text, x + b.pad, y + b.pad);
    cx.restore();
  }
  // everyNote (the notes ZIP): a note on a picture gets its own picture even when it is the only note.
  // Every picture also comes as {title, text, file}: which picture it is, its own text, and the file
  // name it gets in the ZIP / when downloaded from the page (RC.picFileName of the title).
  async function gatherReport(forPage, everyNote){
    S.gathering = true;
    try { return await gatherReport1(forPage, everyNote); } finally { S.gathering = false; focusPending(); }
  }
  // One export at a time: two would seek the same video under each other (and a sequence export switches clips).
  function exportBusy(){
    if (!S.gathering && !host.exportBusy?.()) return false;
    toast(TH("ex.busy"), 2500);
    return true;
  }
  async function gatherReport1(forPage, everyNote){
    await RC.imagesReady([...S.items.values()].filter(isDrawing));  // composeNative draws reference images synchronously
    const a = S.asset, notes = notesSorted();
    const toJpeg = (cv) => cv ? cv.toDataURL("image/jpeg", 0.9) : null;
    const out = [];
    const v = video();
    const keep = { t: v?.currentTime, playing: !!v && !v.paused, cam: curCam(), v3d: host.getV3D?.(), vk: S.curVk, hidden: S.hidden, hiddenReplies: S.hiddenReplies, anim: S.b3?.getAnimState?.() ?? null };
    // A playing model stops for the pictures (views without a pose would be taken wherever the clip is).
    if (S.b3) S.b3.pauseAnim?.();
    S.hidden = false; S.hiddenReplies = new Set();
    // A playing clip runs on after each seek: the frame would land late and miss its drawings.
    if (keep.playing) vidPause(v);
    let cover = null, coverSize = null;
    try {
      const pick = (f) => forPage ? () => false : f;
      // (a picture's cover: its main sheet — the drawings on other sheets are on their notes' pictures)
      let cv = S.b2 && !S.b2.isVid ? composeNative(pick((it) => !replyGone(it) && !pgOf(it))) : null;
      cover = toJpeg(cv);
      if (cv) coverSize = [cv.width, cv.height];
      for (const [i, n] of notes.entries()){
        const d = n.data, c = d.ctx || null;
        let frame = null, cap = "", size = null, frameCtx = null, ownPic = picOfCtx(c);
        const more = [];
        const own = (it) => it.data.note === n.id && !replyGone(it);
        // A video note's / 3D note's pictures are the frames / views it has drawings or a picture text on
        // (0.47+: not the frame / view it was written on — a note with nothing there but its words keeps
        // that one, unless it has attached pictures). The first is the note's `frame` (frameCtx: where it
        // is), the rest `more`: {frame, size, caption, ctx}, each with everything shown there (the page
        // draws over them by ctx).
        // (A reply's drawing counts when its reply lives: the phone lets a reply draw on a frame the note missed.)
        const mine = [...S.items.values()].filter((it) => isDrawing(it) && own(it));
        const pics = [];  // {cv, caption, title, text, ctx, pic}
        const picOf = (cv, title, p, ctx, file) => { const text = RC.captionOf(d, p, sameFrame); return { cv, caption: [title, text].filter(Boolean).join(" — "), title, text, file: RC.picFileName(file || title), ctx, pic: p }; };
        if (S.b2 && !S.b2.isVid){
          // One picture per drawing sheet (0.179). The main one: one note on a picture — its frame would just repeat
          // the cover. Another sheet always; the page (forPage) draws it over its cover by ctx {pg} (no copy here).
          for (const pg of noteSheets(n)){
            const on = (it) => own(it) && pgOf(it) === pg, has = mine.some((it) => pgOf(it) === pg);
            const title = pg ? `${a.name} · ${picLabel(n, { pg })}` : a.name, file = T("report.notePic", { name: a.name, n: i + 1 }) + (pg ? ` · ${picLabel(n, { pg })}` : "");
            if (!pg){ if (!forPage && (everyNote || notes.length > 1) && has){ const cv0 = composeNative(on, 1600); if (cv0) pics.push(picOf(cv0, title, {}, null, file)); } continue; }
            if (!has && !RC.captionOf(d, { pg })) continue;   // (the empty sheet the + just opened)
            if (forPage){ pics.push(picOf(null, title, { pg }, { pg }, file)); continue; }
            const cv1 = composeNative(on, 1600);
            if (cv1) pics.push(picOf(cv1, title, { pg }, { pg }, file));
          }
        } else if (v && c?.t != null){
          const fb = !(d.shots || []).length;
          for (const t of RC.noteTimes(d, mine.filter((it) => !it.data.reply).map((it) => it.data.ctx?.t), sameFrame, fb)){
            await seekTo(v, landAt(t));
            const cm = composeNative(pick((it) => ctxShown(it)), 1600);  // every drawing on that frame, whatever the panel shows
            if (cm){ bakeFrame(cm, t, a.id); pics.push(picOf(cm, frameTitle(a, t), { t }, { t, hold: 0 })); }
          }
        } else if (S.b3 && c?.vk){
          const vks = [];
          const addVk = (k) => { if (k && !vks.includes(k) && S.views.has(k)) vks.push(k); };
          mine.forEach((it) => { if (!it.data.reply) addVk(it.data.ctx?.vk || c.vk); });
          Object.keys(d.captions || {}).forEach((k) => { const p = picOfKey(k); if (p.vk && RC.captionOf(d, p)) addVk(p.vk); });
          if (!vks.length && !(d.shots || []).length) addVk(c.vk);
          viewsByDrawn(vks, mine.filter((it) => !it.data.reply), c.vk);   // (the card's order)
          for (const vk of vks){
            const view = S.views.get(vk);
            const look = vk === c.vk ? c.v3d || view.v3d : view.v3d || keep.v3d, ex = explodeOf(vk, vk === c.vk ? [n] : mine) ?? view.explode;
            if (look || ex != null) host.setV3D?.(viewLook(look, ex));
            if (view.anim) S.b3.setAnim?.(view.anim);
            S.b3.setCam(view.cam);
            S.curVk = vk;
            await nextFrame(); await nextFrame(); await nextFrame();
            const cm = composeNative(pick((it) => (it.data.ctx?.vk || (it.data.note === n.id ? c.vk : null)) === vk && !replyGone(it)));
            if (cm) pics.push(picOf(cm, viewTitle(a, vk), { vk }, { vk, cam: view.cam }));
          }
        }
        let own1 = null;
        pics.forEach((p, k) => {
          // (cv null: a picture's sheet for the page, which draws it over its cover)
          const sz = p.cv ? [p.cv.width, p.cv.height] : coverSize;
          if (k){ more.push({ frame: toJpeg(p.cv), size: sz, caption: p.caption, title: p.title, text: p.text, file: p.file, ctx: p.ctx }); return; }
          frame = toJpeg(p.cv); size = sz; cap = p.caption; frameCtx = p.ctx; ownPic = p.pic; own1 = p;
        });
        // Picture texts (FORMAT.md captions): under each picture, after which picture it is; a note with no
        // picture of its own (one note on an image: the cover is it) shows its picture's text under its words.
        const ownText = frame ? "" : RC.captionOf(d, ownPic, sameFrame);
        const shotCaptions = {}, shotFiles = {};
        (d.shots || []).forEach((sid, k) => {
          const t = RC.captionOf(d, { shot: sid }); if (t) shotCaptions[sid] = t;
          shotFiles[sid] = RC.picFileName(T("report.noteShot", { name: a.name, n: i + 1, k: k + 1 }));
        });
        out.push({ id: n.id, num: i + 1, ctx: ctxLabel(frameCtx || noteCtx(n)), author: d.author || "", date: fmtDate(d.created), text: d.text || "", status: d.status, frame, size, frameCtx,
          frameCaption: cap, frameTitle: own1?.title || "", frameText: own1?.text || "", frameFile: own1?.file || "",
          picText: ownText, shotCaptions, shotFiles, more, shots: d.shots || [],
          replies: liveReplies(n).map((r) => ({ id: r.id, author: r.author || "", date: fmtDate(r.created), text: r.text || "", event: r.event || "", shots: r.shots || [] })) });
      }
    } finally {
      if (v && keep.t != null) await seekTo(v, keep.t);
      if (keep.playing && !host.pauseVideo) v.play().catch(() => {}); // (a host clock stays paused)
      if (S.b3 && keep.cam){ if (keep.v3d) host.setV3D?.(keep.v3d); S.b3.setCam(keep.cam); }
      if (S.b3 && keep.anim) S.b3.setAnimState?.(keep.anim);  // (playing again if it was)
      if (S.b3) S.curVk = keep.vk;
      S.hidden = keep.hidden; S.hiddenReplies = keep.hiddenReplies;
      host.onHiddenChange?.(S.hidden);   // the lightbox guides may have been redrawn while the report showed everything
      paintVisibility();
    }
    const g = geom(), nw = g?.nw || a.width, nh = g?.nh || a.height;
    const dims = nw && nh ? `${nw} × ${nh}` : "";
    const stateLabel = stateName(S.status);
    return {
      asset_id: a.id,
      title: T("report.title", { name: a.name }),
      subtitle: a.path || "",
      meta: [[T("report.type"), (a.ext || "").replace(".", "").toUpperCase()], [T("report.size"), dims], [T("report.duration"), a.duration ? fmtTime(a.duration, S.fps) : ""], [T("report.state"), stateLabel], [T("report.reviewer"), reviewer()], [T("report.notes"), String(notes.length)], [T("report.open"), String(notes.filter((n) => n.data.status !== "done").length)], [T("report.progress"), String(notes.filter((n) => n.data.status === "progress").length || "")], [T("report.exported"), fmtDate(Date.now())]],
      cover, coverSize, notes: out,
      media: { kind: S.b3 ? "model3d" : S.b2?.isVid ? "video" : S.b2 ? "image" : null, w: nw || null, h: nh || null, fps: S.fps },
      footer: `Sight ${host.appVersion?.() || ""}`.trim(), reveal: true, author: reviewer(),
    };
  }
  async function exportPdf(){
    if (!S.asset || exportBusy()) return;
    await flush();
    toast(`<span class="ld">${TH("ex.buildingPdf")}</span>`, 60000);
    try {
      const payload = await gatherReport(false);
      const r = await store.exportReview("pdf", payload);
      toast(TH("ex.savedPdf", { name: `<b>${esc(r.name)}</b>`, count: r.pages }), 4000);
    } catch (e){
      console.warn(e);
      toast(TH("ex.pdfFailed"), 3000);
    }
  }
  async function exportHtml(){
    if (!S.asset || exportBusy()) return;
    await flush();
    toast(`<span class="ld">${TH("ex.buildingHtml")}</span>`, 60000);
    try {
      const payload = await gatherReport(true);
      const r = await store.exportReview("html", payload);
      toast(TH("ex.savedHtml", { name: `<b>${esc(r.name)}</b>` }), 5000);
    } catch (e){
      console.warn(e);
      toast(TH("ex.failed"), 3000);
    }
  }
  async function exportZip(){
    if (!S.asset || exportBusy()) return;
    await flush();
    toast(`<span class="ld">${TH("ex.buildingZip")}</span>`, 60000);
    try {
      const payload = await gatherReport(false, true);
      const r = await store.exportReview("zip", payload);
      toast(TH("ex.savedZip", { name: `<b>${esc(r.name)}</b>`, notes: esc(T("count.notes", { count: r.notes })), pictures: esc(T("count.pictures", { count: r.pictures })) }), 4000);
    } catch (e){
      console.warn(e);
      toast(TH("ex.zipFailed"), 3000);
    }
  }
  async function exportPackage(){
    if (!S.asset) return;
    await flush();
    try {
      const r = await store.exportReview("package", { asset_id: S.asset.id, author: reviewer(), reveal: true });
      toast(TH("ex.savedPkg", { name: `<b>${esc(r.name)}</b>` }), 4500);
    } catch (e){
      console.warn(e);
      toast(TH("ex.failed"), 3000);
    }
  }
  async function copyText(){
    const a = S.asset, notes = notesSorted();
    const lines = [T("report.title", { name: a.name }), a.path || "", ""];
    notes.forEach((n, i) => {
      const d = n.data, c = ctxLabel(d.ctx);
      lines.push(`${i + 1}.${c ? " [" + c + "]" : ""} ${d.text || T("text.noText")}${d.status === "done" ? T("text.resolved") : d.status === "progress" ? T("text.progress") : ""}`);
      const by = [d.author, fmtDate(d.created)].filter(Boolean).join(", ");
      if (by) lines.push("   — " + by);
      for (const r of liveReplies(n)){
        lines.push(r.event ? `   ${eventIcon(r)} ${T(r.author ? "text.eventBy" : "text.event", { event: eventLabel(r), author: r.author || "", date: fmtDate(r.created) })}`
          : `   ↳ ${r.author ? r.author + ": " : ""}${r.text || ""}${r.shots?.length ? T("text.replyPics", { count: r.shots.length }) : ""}`);
      }
    });
    try { await navigator.clipboard.writeText(lines.join("\n")); toast(TH("msg.copiedNotes", { count: notes.length })); }
    catch { toast(TH("msg.noClipboard")); }
  }
  async function importFile(file){
    if (!store.importReview || !allowed("write")) return;
    let r;
    await flush();
    const body = await file.arrayBuffer();
    const post = async (restore, before) => {
      try {
        const res = await store.importReview(body, restore ? { restore: true, before } : null);
        const r = await res.json().catch(() => ({}));
        if (res.status === 404){ toast(TH("imp.missing", { name: `<b>${esc(r.missing || "?")}</b>` }), 5000); return null; }
        if (!res.ok){ toast(esc(r.detail || T("imp.failed")), 3500); return null; }
        return r;
      } catch (e){
        console.warn(e);
        toast(TH("imp.failed"), 3000);
        return null;
      }
    };
    if (!(r = await post(false))) return;
    await importedResult(r, false);
    // Rows of the file that were deleted here after their last edit stay deleted by the merge rules
    // (FORMAT.md rule 5); the user may be importing the file precisely to get them back — offer it. On a bar,
    // not confirm(): a native dialog blocks the whole page, and after a file is dropped from the file manager
    // the window has no focus, so the dialog could sit unseen while thumbnails and clicks stopped working.
    const gone = r.bundle ? (r.results || []).reduce((s, x) => s + ((x.ok && x.deleted_here) | 0), 0) : r.deleted_here | 0;
    if (gone) offerRestore(gone, async () => {
      // Only rows deleted up to pass 1 (its `at`): one deleted here while the bar was up stays deleted.
      await flush();
      const again = await post(true, r.at);  // (pass 1 is committed either way)
      if (!again){ toast(TH("imp.restoreFailed"), 5000); return; }
      await importedResult(again, true);
    });
  }
  // The answer of one import pass: a toast, and the file opens (or reloads) with its notes. `restored`: the second
  // pass (?restore=1), which only revives rows deleted here — the file is already open from the first one.
  async function importedResult(r, restored){
    if (r.bundle){ await importedBundle(r, restored); return; }
    const parts = [["imp.new", r.added], ["imp.updated", r.updated], ["imp.deleted", r.deleted]].filter(([, n]) => n).map(([w, n]) => esc(T(w, { count: n })));
    toast(restored ? TH("imp.restored", { parts: parts.join(" · ") || esc(T("imp.nothing")) })
      : parts.length ? TH(r.author ? "imp.mergedBy" : "imp.merged", { author: `<b>${esc(r.author || "")}</b>`, parts: parts.join(" · ") }) : TH("imp.upToDate"), 3500);
    await host.openAsset?.(r.asset_id, { keep: restored });
    if (S.asset?.id === r.asset_id){
      // The rows changed underneath the undo history; it would restore pre-merge states.
      S.undo = []; S.redo = [];
      obForget(S.asset.id); await load(S.asset); toggle(true); togglePanel(true);
    }
    host.onReviewChanged?.(r.asset_id);
  }
  // A non-blocking question at the bottom of the window (above the lightbox and the compare): a button for the
  // mouse and touch alike; it goes away by itself, on ✕, or when the next offer replaces it.
  let offerEl = null;
  function offerRestore(n, run){
    offerEl?._close();
    const el = document.createElement("div");
    el.className = "an-offer";
    el.setAttribute("role", "alertdialog");
    // (it lives on <body>: under the host's top bar, whose height Sight keeps in the host's --bar-h)
    const bh = S.light ? ((cs) => cs.getPropertyValue("--an-bar-h").trim() || cs.getPropertyValue("--bar-h").trim())(getComputedStyle(S.light)) : "";
    if (bh) el.style.top = `calc(${bh} + 9px)`;
    el.innerHTML = `<span>${TH("imp.offer", { count: n })}</span>
      <button type="button" class="an-offer-go">${TH("imp.offerRestore")}</button><button type="button" class="an-offer-x" title="${TH("imp.offerKeep")}" aria-label="${TH("imp.offerKeep")}">${ICON.close}</button>`;
    let timer = 0;
    el._close = () => { clearTimeout(timer); el.remove(); if (offerEl === el) offerEl = null; };
    for (const t of ["pointerdown", "mousedown", "dblclick", "contextmenu", "wheel", "keydown"]) el.addEventListener(t, (e) => e.stopPropagation());
    el.querySelector(".an-offer-go").addEventListener("click", (e) => { e.stopPropagation(); el._close(); run(); });
    el.querySelector(".an-offer-x").addEventListener("click", (e) => { e.stopPropagation(); el._close(); });
    // Hovering (or touching) keeps it: the timer starts again when the pointer leaves.
    const arm = () => { clearTimeout(timer); timer = setTimeout(el._close, 15000); };
    el.addEventListener("pointerenter", () => clearTimeout(timer));
    el.addEventListener("pointerleave", arm);
    document.body.appendChild(el);
    offerEl = el;
    arm();
  }
  // A bundle (several clips' packages in one .srev, docs/FORMAT.md "Bundle"): one summary toast; an affected clip
  // that is open reloads (its undo history would restore pre-merge states); nothing new opens unless exactly one
  // clip was updated — then it opens as for a single package.
  async function importedBundle(r, restored = false){
    const res = Array.isArray(r.results) ? r.results : [];
    const ok = res.filter((x) => x.ok), changed = ok.filter((x) => x.added || x.updated || x.deleted);
    const names = (xs) => xs.map((x) => esc(x.name || "?")).join(", ");
    const missing = res.filter((x) => !x.ok && x.missing != null), bad = res.filter((x) => !x.ok && x.error);
    const dup = res.filter((x) => !x.ok && x.duplicate != null);
    const parts = [];
    if (changed.length) parts.push(TH("bundle.updated", { count: changed.length }));
    if (ok.length > changed.length) parts.push(TH("bundle.upToDate", { count: ok.length - changed.length }));
    if (missing.length) parts.push(TH("bundle.missing", { count: missing.length, names: `<b>${names(missing)}</b>` }));
    if (bad.length) parts.push(bad.some((x) => x.name) ? TH("bundle.damagedNames", { count: bad.length, names: names(bad.filter((x) => x.name)) }) : TH("bundle.damaged", { count: bad.length }));
    if (dup.length) parts.push(dup.map((x) => TH("bundle.dup", { name: esc(x.name || "?"), n: x.duplicate + 1 })).join(" · "));
    const head = TH((restored ? "bundle.restored" : "bundle.review") + (r.author ? "By" : ""), { count: res.length, author: `<b>${esc(r.author || "")}</b>` });
    toast(TH("bundle.toast", { head, parts: parts.join(" · ") || esc(T("bundle.nothing")) }), missing.length || bad.length || dup.length ? 7000 : 4000);
    if (changed.length === 1){
      const aid = changed[0].asset_id;
      await host.openAsset?.(aid, { keep: restored });
      if (S.asset?.id === aid){ S.undo = []; S.redo = []; obForget(S.asset.id); await load(S.asset); toggle(true); togglePanel(true); }
      host.onReviewChanged?.(aid);
      return;
    }
    for (const x of ok){
      if (S.asset?.id === x.asset_id){ S.undo = []; S.redo = []; obForget(S.asset.id); await load(S.asset); }
      host.onReviewChanged?.(x.asset_id);
    }
  }

  // ---- mode -----------------------------------------------------------------------------------
  // Audio has notes but nothing to draw on: the panel (its composer always open), no drawing mode.
  const supported = () => S.kind === "image" || S.kind === "video" || S.kind === "psd" || S.kind === "model3d" || S.kind === "board" || S.kind === "audio";
  const drawable = () => supported() && S.kind !== "audio";
  function toggle(force){
    const want = force ?? !S.on;
    if (want && !drawable()){ toast(TH("msg.unsupported")); return false; }
    if (want && locked()){ toast(esc(lockOf().text)); return false; }
    if (want && !S.on && !allowed("write")) return false;
    if (want === S.on) return true;
    S.on = want;
    if (want){ S.tool = "brush"; S.crop = null; }
    if (!want){
      closeHelp(); closeStampPop(); closeShotView(); S.stampDrag = false; finishEdit(); cancelRegion(); S.sel.clear(); S.crop = null; S.drag = null; S.pinFocus = null; flush();
      // A board keeps its drawings on show with the mode off: no hover circle, no "hidden" left over from the bar.
      S.hover = null;   // drawings stay on show (shownOff): no brush circle left over the picture
      if (isBoard()) S.hidden = false;
    }
    S.light?.classList.toggle("an-on", S.on);
    paintAlt();
    S.b3?.annotating?.(S.on);
    if (S.bar) S.bar.hidden = !S.on;
    const el = surfaceEl();
    if (el){ setCursor(el, "tool", null); el.classList.toggle("an-active", S.on); }
    if (S.on && S.kind === "video" && !S.fpsKnown) loadFps();
    renderAll();
    renderSel();
    paintBar();
    renderProps();
    syncPanel();
    paintBadge();
    paintPlate();
    host.onModeChange?.(S.on);
    startTick();
    return true;
  }
  // The eye's subject: the drawings, and the lightbox guides (index.html guides.js: host.hasGuides) — one hidden state.
  const eyeSubject = () => hasDrawings() || !!host.stackHasDrawings?.() || (!isBoard() && !!host.hasGuides?.());
  function toggleHidden(){
    S.hidden = !S.hidden; paintBar(); paintBadge(); paintVisibility(); renderSel(); if (followOff()) startTick();
    const what = hasDrawings() || !host.hasGuides?.() ? (host.hasGuides?.() ? "both" : "drawings") : "guides";
    toast(TH(`eye.${what}.${S.hidden ? "hidden" : "shown"}`));
    host.onHiddenChange?.(S.hidden);
  }
  // The notes button (index.html #notesBtn in the lightbox bar, #boardNotesBtn in the top bar for a board — host.notesBtn):
  // opens / closes the panel of the mode in use; its badge counts the notes.
  function paintNotesBtn(nb, n){
    if (!nb) return;
    nb.hidden = !supported() || host.notesBtnShown?.() === false;
    nb.classList.toggle("on", panelShown());
    nb.setAttribute("aria-pressed", panelShown() ? "true" : "false");
    const nbad = nb.querySelector(".an-badge");
    if (nbad){ nbad.textContent = n || ""; nbad.hidden = !n; }
    if (!nb.dataset.wired){ nb.dataset.wired = "1"; nb.addEventListener("click", () => { if (S.asset && supported()) togglePanel(); }); }
  }
  function paintBadge(){
    paintEye();
    if (host.notesBtn) paintNotesBtn(host.notesBtn(), [...S.items.values()].filter((it) => it.kind === "note").length);
    const b = S.light?.querySelector("#annoBtn");
    if (!b) return;
    b.classList.toggle("on", S.on);
    b.hidden = !drawable() || !can("write");
    const n = [...S.items.values()].filter((it) => it.kind === "note").length;
    const badge = b.querySelector(".an-badge");
    if (badge){ badge.textContent = n || ""; badge.hidden = !n; }
    paintNotesBtn(S.light.querySelector("#notesBtn"), n);
  }
  // The one eye (hide / show the drawings), in the top bar: index.html #drawEyeBtn in the lightbox bar, #boardEyeBtn for a
  // board (host.eyeBtn). Shown when there are drawings: while drawing (any file), or while just watching where they show
  // (shownOff: a picture / video; a board shows its drawings while watching and resets the eye when drawing ends).
  function paintEye(){
    const eye = host.eyeBtn ? host.eyeBtn() : S.light?.querySelector("#drawEyeBtn");
    if (!eye) return;
    // (While drawing, a hidden state carried over from another file shows even with nothing drawn yet: new strokes
    // would vanish without a sign.)
    eye.hidden = !S.asset || !supported() || !(eyeSubject() || (S.on && S.hidden)) || host.notesBtnShown?.() === false || !(S.on || (shownOff() && !isBoard()));
    const vid = S.kind === "video", onion = vid && S.onion;
    eye.innerHTML = S.hidden ? ICON.eyeOff : onion ? ICON.onion : ICON.eye;
    eye.classList.toggle("off", !!S.hidden);
    eye.classList.toggle("onion", onion);
    eye.title = T(`eye.${S.hidden ? "show" : "hide"}.${host.hasGuides?.() && !isBoard() ? (hasDrawings() ? "both" : "guides") : "drawings"}`)
      + (vid ? T(onion ? "eye.onionOff" : "eye.onionOn") : "");
    eye.setAttribute("aria-pressed", S.hidden ? "true" : "false");
    if (eye.dataset.wired) return;
    eye.dataset.wired = "1";
    let lp = 0, longed = false, lastPT = "mouse";
    eye.addEventListener("click", (e) => { if (longed){ longed = false; e.preventDefault(); return; } if (S.asset) toggleHidden(); });
    // A touch / pen long-press is the timer's; Android Chrome and Windows pens also fire contextmenu for it — not twice.
    eye.addEventListener("contextmenu", (e) => { e.preventDefault(); if (lastPT === "mouse") toggleOnion(); });
    // (A pen's barrel button comes as button 2: a right-click like the mouse's, its contextmenu toggles, no timer.)
    eye.addEventListener("pointerdown", (e) => { longed = false; lastPT = e.button === 2 ? "mouse" : e.pointerType || "mouse"; if (lastPT === "mouse") return; lp = setTimeout(() => { longed = true; toggleOnion(); }, 550); });
    const cancel = () => clearTimeout(lp);
    eye.addEventListener("pointerup", cancel); eye.addEventListener("pointercancel", cancel); eye.addEventListener("pointerleave", cancel);
  }
  // Onion skin: a way of viewing a video's drawings, not a tool — on the eye (right-click / long-press).
  function toggleOnion(){
    if (!S.asset || S.kind !== "video") return;
    S.onion = !S.onion;
    writeJSON("sight.annotate.onion", S.onion);
    if (S.onion && S.hidden){ S.hidden = false; paintBar(); host.onHiddenChange?.(false); }   // asking for the ghosts means showing the drawings
    paintBadge(); paintVisibility(); renderSel();
    if (followOff()) startTick();   // a playing video's drawings follow again (the tick stopped while they were hidden)
    toast(TH(S.onion ? "onion.on" : "onion.off"));
  }
  async function loadFps(){
    const a = S.asset;
    try {
      const f = await store.fps(a);  // (0: not known)
      if (f > 0 && S.asset?.id === a.id){ S.fps = f; S.fpsKnown = true; }
    } catch {}
    renderPanel();
  }

  // ---- keyboard -------------------------------------------------------------------------------
  // The one hotkey table: [combo, handler, label, group]. runHotkeys reads the first two; the help overlay
  // ("?") is rendered from the same rows (rows with the same label + group are shown as one line, so aliases
  // like Ctrl+Y / Ctrl+Shift+Z cannot drift from what actually fires). A row without a label is not listed.
  function keyTable(){
    const G = { tool: T("help.group.tool"), edit: T("help.group.edit"), notes: T("help.group.notes"), nav: T("help.group.nav"), video: T("help.group.video"), d3: T("help.group.d3"), gen: T("help.group.gen") };
    const rows = [
      ["Shift+Slash", (e) => e.repeat || toggleHelp(), T("help.toggle"), G.gen],
      ["Escape", () => { if (endCrop()) return; if (S.sel.size){ S.sel.clear(); renderSel(); renderProps(); return; } if (S.pinFocus){ S.pinFocus = null; paintVisibility(); renderPanel(); return; } toggle(false); }, T("help.escape"), G.gen],
      ["KeyA", () => toggle(false), T("help.leave"), G.gen], ["Shift+KeyA", (e) => e.repeat || toggle(false), T("help.leave"), G.gen],
      ["Ctrl+KeyZ", () => undo(), T("help.undo"), G.edit], ["Ctrl+Shift+KeyZ", () => redo(), T("help.redo"), G.edit], ["Ctrl+KeyY", () => redo(), T("help.redo"), G.edit],
      ["Delete", () => deleteSelection(), T("help.delete"), G.edit], ["Backspace", () => deleteSelection(), T("help.delete"), G.edit], ["KeyX", () => deleteSelection(), T("help.delete"), G.edit],
      ["Shift+Delete", (e) => e.repeat || clearShown(), T("help.clear"), G.edit],
      ["Ctrl+Delete", (e) => e.repeat || clearLoose(), T("help.clearLoose"), G.edit],
      ["Ctrl+KeyC", () => copySelection(), T("help.copy"), G.edit], ["Ctrl+KeyX", () => cutSelection(), T("help.cut"), G.edit], ["Ctrl+KeyV", () => paste(), T("help.paste"), G.edit], ["Ctrl+KeyD", () => duplicateSelection(), T("help.duplicate"), G.edit],
      ["Ctrl+KeyA", () => selectAll(), T("help.selectAll"), G.edit],
      ["Ctrl+BracketRight", () => reorder(1), T("help.forward"), G.edit], ["Ctrl+BracketLeft", () => reorder(-1), T("help.backward"), G.edit],
      ["BracketLeft", () => resizeTool(1 / 1.2), T("help.smaller"), G.tool], ["BracketRight", () => resizeTool(1.2), T("help.larger"), G.tool],
      ...TOOLS.filter(Boolean).map(([id, combo, label]) => [combo, () => (id === "rect" ? setShape("rect") : setTool(id)), id === "rect" ? T("help.rect") : T(label), G.tool]),
      ["KeyO", () => setShape("ellipse"), T("help.ellipse"), G.tool],
      ["KeyS", () => { screenshot(false); }, T("help.shot"), G.notes], ["Shift+KeyS", () => { screenshot(true); }, T("help.region"), G.notes],
      ["KeyC", () => togglePanel(), T("help.panel"), G.notes], ["Shift+KeyH", () => toggleHidden(), T("help.hide"), G.notes],
      ["Enter", () => { if (!endCrop()) focusComposer(); }, T("help.write"), G.notes],
      ["Alt+KeyM", () => dictateNote(), T("help.dictate"), G.notes],
      ["ArrowLeft", () => nudge(-1, 0), T("help.nudge1"), G.nav], ["ArrowRight", () => nudge(1, 0), T("help.nudge1"), G.nav], ["ArrowUp", () => nudge(0, -1), T("help.nudge1"), G.nav], ["ArrowDown", () => nudge(0, 1), T("help.nudge1"), G.nav],
      ["Shift+ArrowLeft", () => nudge(-10, 0), T("help.nudge10"), G.nav], ["Shift+ArrowRight", () => nudge(10, 0), T("help.nudge10"), G.nav], ["Shift+ArrowUp", () => nudge(0, -10), T("help.nudge10"), G.nav], ["Shift+ArrowDown", () => nudge(0, 10), T("help.nudge10"), G.nav],
      ["Comma", () => stepFrame(-1), T("help.prevFrame"), G.video], ["Period", () => stepFrame(1), T("help.nextFrame"), G.video],
      ["Shift+KeyF", () => toggleStamp(), T("help.stamp"), G.video],
      ["Shift+Comma", () => jumpMarker(-1), T("help.prevMark"), G.video], ["Shift+Period", () => jumpMarker(1), T("help.nextMark"), G.video],
      ["Ctrl+ArrowLeft", () => jumpMarker(-1), T("help.prevMark"), G.video], ["Ctrl+ArrowRight", () => jumpMarker(1), T("help.nextMark"), G.video],
      // 3D: D would still fly the camera (W/A/S are taken above) and move it off the drawings.
      ["KeyD", () => S.kind === "model3d", S.kind === "model3d" ? T("help.reservedD") : null, G.d3],
    ];
    // A board: A / S / video and 3D keys are not annotation keys there — A frames the whole board (canvas.js),
    // Shift+A leaves the mode (and enters it, from the canvas).
    if (!isBoard()) return rows;
    const off = new Set(["KeyA", "KeyS", "Shift+KeyS", "Comma", "Period", "Shift+Comma", "Shift+Period", "Ctrl+ArrowLeft", "Ctrl+ArrowRight", "Shift+KeyF", "KeyD"]);
    return rows.filter((r) => !off.has(r[0])).map((r) => (r[0] === "Shift+KeyA" ? [r[0], r[1], T("help.toggleMode"), r[3]] : r));
  }
  // What a combo looks like to a person: KeyV -> V, Ctrl+Shift+KeyZ -> Ctrl+Shift+Z, BracketLeft -> [.
  // (keyName: key-help.js — KeyV -> V, Ctrl+Shift+KeyZ -> Ctrl+Shift+Z, BracketLeft -> [)
  // [{ group, rows: [[keys[], label]] }] in table order.
  function helpGroups(){
    const groups = new Map();
    for (const [combo, , label, group] of keyTable()){
      if (!label) continue;
      if (!groups.has(group)) groups.set(group, new Map());
      const g = groups.get(group);
      if (!g.has(label)) g.set(label, []);
      g.get(label).push(keyName(combo));
    }
    // Mouse / touch things that are not hotkeys (static: they live in the pointer code, not in the table).
    const extra = {
      [T("help.group.tool")]: [[[T("help.key.ctrlHeld")], T("help.eraser")], [[T("help.key.shiftClick")], T("help.straight")], [[T("help.key.shiftHeld")], T("help.constrain")]],
      [T("help.group.gen")]: [[[T("help.key.altDrag")], isBoard() ? T("help.altBoard") : T("help.altViewer")],
        [[T("help.key.ctrlRight")], T("help.sizeDrag")]],
      ...(S.kind !== "model3d" ? {} : { [T("help.group.d3")]: [[["Shift+A"], T("help.toggleMode3d")], [["Alt+1–9"], T("help.saveCam")]] }),
    };
    for (const [group, rows] of Object.entries(extra)){
      if (!groups.has(group)) groups.set(group, new Map());
      for (const [keys, label] of rows) groups.get(group).set(label, keys);
    }
    return [...groups].map(([group, rows]) => ({ group, rows: [...rows].map(([label, keys]) => [keys, label]) }));
  }
  let help = null;
  function openHelp(){
    if (help || !S.light) return;
    document.activeElement?.blur?.();
    const el = buildKeyHelp({ title: T("help.title"), groups: helpGroups(), onClose: closeHelp,
      foot: T("help.foot"), closeTitle: T("help.close.title"), closeLabel: T("help.close") });
    S.light.appendChild(el);
    help = el;
    el.querySelector("[data-act=hclose]").focus({ preventScroll: true });
  }
  function closeHelp(){
    if (!help) return;
    help.remove(); help = null;
  }
  function toggleHelp(){ if (help) closeHelp(); else openHelp(); return true; }
  function onKey(e){
    if (!S.light) return false;
    // The help overlay owns the keyboard: only Esc (and ?) get through, everything else is swallowed so
    // neither the annotator nor the lightbox behind it acts. Browser shortcuts (Ctrl/Alt, F-keys) are left alone.
    if (help){ helpKey(e, closeHelp); return true; } // (Enter / Space still press the focused close button)
    // A Ctrl + right-drag in progress: Esc cancels it, other keys wait (Ctrl is already down: a stray Ctrl+Z / Ctrl+D
    // mid-drag would mix an undo or a copy into the drag's own step).
    if (S.drag?.sizeOp){ e.preventDefault(); if (hotkey(e, "Escape")) abortGesture(); return true; }
    if (stampPop && !stampPop.hidden && hotkey(e, "Escape")){ e.preventDefault(); closeStampPop(); return true; }
    // An enlarged screenshot closes first (before deselect / pin / leaving the mode would eat the Esc).
    if (S.shotView && hotkey(e, "Escape")){ e.preventDefault(); closeShotView(); return true; }
    if (S.shotView && hotkey(e, "KeyF") && !e.target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable=false])")){ e.preventDefault(); S.shotFit?.(); return true; }
    const tag = e.target?.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable;
    // Ctrl+C with the pointer over a note's / reply's / picture's text (the panel or the text plate): copies that text.
    // (Also from a focused field with nothing selected in it, e.g. the note composer kept focused.)
    const fieldSel = typing && typeof e.target.selectionStart === "number" && e.target.selectionStart !== e.target.selectionEnd;
    if (!fieldSel && !e.target?.isContentEditable && hotkey(e, "Ctrl+KeyC") && copyHoveredText()){ e.preventDefault(); return true; }
    if (!S.on){
      if (typing) return false;
      // The notes panel opens for reading without the drawing tools (C, or the notes button).
      if (supported() && readable() && hotkey(e, "KeyC") && !e.repeat){ e.preventDefault(); togglePanel(); return true; }
      if (S.pinFocus && hotkey(e, "Escape")){ e.preventDefault(); S.pinFocus = null; paintVisibility(); renderPanel(); return true; }
      // The eye works while just watching too (drawings are shown on playback).
      if (shownOff() && !isBoard() && eyeSubject() && hotkey(e, "Shift+KeyH")){ e.preventDefault(); if (!e.repeat) toggleHidden(); return true; }
      // Frame stepping works in any video, annotating or not.
      if (S.kind === "video") return runHotkeys(e, keyTable().filter((r) => r[3] === T("help.group.video")));
      return false;
    }
    if (typing) return false;
    if (S.region && hotkey(e, "Escape")){ e.preventDefault(); cancelRegion(); return true; }
    return runHotkeys(e, keyTable());
  }
  // The text under the pointer in the notes panel / the text plate (a note's text, a reply, a picture's text), copied
  // to the clipboard. Not when there is a real text selection (the browser copies that) or nothing is hovered.
  function copyHoveredText(){
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && String(sel).trim()) return false;
    const el = S.light?.querySelector(".an-nt:hover, .an-rt:hover, .an-cap:hover, .scp-theme:hover, .scp-text:hover");
    if (!el) return false;
    let text;
    if (el.classList.contains("an-nt")){
      const n = S.items.get(el.closest(".an-note")?.dataset.id);
      text = n?.kind === "note" ? n.data.text : "";
    } else if (el.classList.contains("an-cap")) text = el.querySelector("span")?.textContent;
    else text = el.textContent;
    if (!text || !String(text).trim()) return false;
    navigator.clipboard?.writeText(String(text)).then(() => toast(TH("msg.copied")), () => toast(TH("msg.noClipboard")))
      ?? toast(TH("msg.noClipboard"));
    return true;
  }
  function resizeTool(f){
    const tg = propsTarget();
    const p = propList(tg).find((q) => q.k === "size" || q.k === "width");
    if (!p) return false;
    const step = (v) => clamp(Math.round((Number(v) || 1) * f * 10) / 10, p.min, p.max);  // screen px
    if (!tg.items || S.edit) setProp(p, step(propValue(tg, p)), true);
    else {
      // A selection: each drawing from its own value (one selected: as the tool), one undo step per run of presses.
      const ids = tg.items.map((it) => it.id).filter((id) => S.items.has(id) && editable(S.items.get(id)));
      if (!ids.length) return false;
      const kk = k();
      commit(ids, () => {
        for (const id of ids){
          const it = S.items.get(id);
          if (PROPS[propType(it)]?.some((q) => q.k === p.k)) it.data[p.k] = step(it.data[p.k] / kk) * kk;
        }
      }, "prop:" + p.k);
    }
    renderProps(); renderSel();
    return true;
  }

  // ---- lifecycle ------------------------------------------------------------------------------
  function mount(lightEl){
    S.light = lightEl;
    lightEl.classList.add("an-host");  // the CSS below keys on this (the lightbox and a board view share it)
    if (host.board) lightEl.classList.add("an-bhost");
    applyNarrow(lightEl);
    // (the border box: the panel's padding on the host must not change what is watched — a resize loop otherwise)
    S.narrowRO?.disconnect(); S.narrowRO = null;
    if (!host.board && typeof ResizeObserver === "function"){
      S.narrowRO = new ResizeObserver(() => { if (S.light === lightEl) applyNarrow(lightEl); });
      S.narrowRO.observe(lightEl, { box: "border-box" });
    }
    S.dict = store.dictation ? store.dictation({ host: lightEl, registerAutoClose: host.registerAutoClose, floating: ".an-nedit, .an-redit, .scp-ta", toast,
      getEngine: () => readJSON("sight.dictation.engine", "webspeech"),
      getLang: () => readJSON("sight.dictation.lang", ""), setLang: (v) => writeJSON("sight.dictation.lang", v) }) : null;
    S.bar = buildBar(lightEl);
    S.ui = buildPanel(lightEl);
    const t = document.createElement("div");
    t.className = "an-toast";
    lightEl.appendChild(t);
    const fl = document.createElement("div");
    fl.className = "an-flash";
    lightEl.appendChild(fl);
    paintBar();
  }
  function unmount(){
    focusWant?.done(false);   // a focusNote still waiting: the review closed first
    closeHelp();
    // The plates first: an edit still open there saves into this asset's notes before the flush.
    S.plate?.destroy(); S.plate = null;
    S.dict?.destroy(); S.dict = S.dictTa = null;
    closeShotView();
    settle();
    obFlush();
    cancelAnimationFrame(S.raf);
    S.raf = 0;
    S.on = false; S.stampDrag = false;
    // (.an-narrow / --an-ph stay: the host fades out with the panel where it was; mount() sets them again)
    S.narrowRO?.disconnect(); S.narrowRO = null;
    S.light = S.bar = S.ui = null;
    S.b2 = S.b3 = null;
    S.layer = null;
    S.asset = null;
    S.items.clear(); S.saved.clear(); S.createdAt.clear(); S.sel.clear();
    S.undo = []; S.redo = []; S.pending = []; S.adopt.clear();
    S.capDrafts.clear(); S.capKey = null; S.capStash.clear();
    resetPF();
    host.onModeChange?.(false);
  }
  // The host's answers to can() changed (a role edited live): leave drawing without "write" (a drag in progress is
  // undone, an open editor is refused), repaint every control that depends on a capability.
  function refreshCaps(){
    if (!can("write")){
      // An editor open in the panel (a note, a reply, a picture text) ends first, refused; repainting the panel under
      // it would blur it mid-render.
      const ae = document.activeElement;
      if (ae && S.ui?.contains(ae) && ae.matches?.("textarea, input")) ae.blur();
      if (S.drag) abortGesture();
      if (S.on) toggle(false);
      if (S.shotView) closeShotView();  // (its text plate was editable)
    }
    paintBadge();
    paintPlate();
    syncPanel();
    paintStatus();
    renderVersions();  // (the carry-over button)
    const menu = S.ui?.querySelector(".an-menu:not(.an-trk)");
    if (menu) menu.querySelectorAll("[data-ex=import]").forEach((x) => { x.hidden = isBoard() || !can("write"); });
  }
  function setAsset(a){
    flushPrefs(); // a colour or stamp change in the last moment still has to be stored before the next file
    // The plates first (an open edit saves into the old asset's notes), then the flush.
    S.plate?.destroy(); S.plate = null;
    closeShotView();
    settle();
    obFlush();
    cancelRegion();
    // The picture texts typed on this file wait for it (a Compare layer switch sets another file each time).
    saveDraft();
    if (S.asset?.id != null){ if (S.capDrafts.size) S.capStash.set(S.asset.id, S.capDrafts); else S.capStash.delete(S.asset.id); }
    S.capDrafts = S.capStash.get(a.id) || new Map(); S.capStash.delete(a.id); S.capKey = null;
    { const cin = S.ui?.querySelector(".an-cin"); if (cin){ cin.value = ""; cin.style.height = ""; } }   // (syncDraft fills it once the file is bound)
    S.asset = a;
    S.kind = a.ext === ".psd" ? "psd" : a.kind;
    focusPending(a.id);   // a waiting focusNote: its file, or the next one set
    // Always drop the overlay. Compare reuses its viewer node; leaving the old layer painted a second copy.
    S.layer?.root.remove();
    (S.b2?.layerHost || S.b2?.wrap || S.b3?.host)?.querySelectorAll(":scope > .an-layer").forEach((n) => n.remove());
    S.b2?.wrap?.querySelectorAll(":scope > .an-layer").forEach((n) => n.remove());
    S.b2 = S.b3 = null;
    S.au = null;   // (the audio player binds itself after: index.html mountWave)
    S.layer = null;
    S.anchors = {};
    S.items.clear(); S.saved.clear(); S.createdAt.clear(); S.seenAt.clear(); S.sel.clear(); S.crop = null;
    S.undo = []; S.redo = []; S.pending = [];
    S.views.clear(); S.curVk = null; S.curPg = S.pgNew = null;
    S.pinFocus = null; S.editId = null; S.cleanPic = false; S.hiddenReplies.clear(); S.adopt.clear();
    S.openedAt = S.composeSince = Date.now();
    resetPF();
    S.status = ""; S.statusHist = []; S.versions = []; S.prevOpen = null;
    notesSig = "";
    looseSig = null;
    S.fps = 25; S.fpsKnown = false;
    S.lastSig = "";
    if (S.on && (!drawable() || locked())) toggle(false);   // (a file still locked by a tracker check: no drawing)
    if (S.on && !can("write")) toggle(false);  // (rights may differ per file)
    paintBadge();
    paintBar();
    renderProps();
    if (supported()) load(a);
    else { renderPanel(); }
    // Frame stepping (`,` / `.`) works without annotating too: it needs the clip's real rate.
    if (S.kind === "video") loadFps();
    if (S.on && S.kind === "video") loadFps();
    syncPanel();
  }
  function attachInput(el){
    if (wired.has(el)) return;  // a board view re-binds the same viewport for every board
    wired.add(el);
    el.addEventListener("pointerdown", onDown, true);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
    // A marquee whose pointer lost capture without an up / cancel reaching us ends here: otherwise the
    // second-pointer guard in onDown would swallow every later touch (new pointerIds) while it is stuck.
    el.addEventListener("lostpointercapture", (e) => { if ((S.drag?.marquee && S.drag.pid === e.pointerId) || S.drag?.sizeOp?.pid === e.pointerId) onUp(e); });
    el.addEventListener("pointerleave", (e) => {
      // A pan is captured by an ancestor (compare's stage). Leaving must not freeze the brush circle.
      if (e.buttons) return;
      S.hover = null;
      if (S.on && !S.drag) renderSel();
    });
    // Pictures dropped on the frame become reference images (files from outside, or files dragged from the library).
    el.addEventListener("dragover", (e) => { if (!refDrag(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
    el.addEventListener("drop", onRefDrop);
    // A drawing gesture must not also count as the viewer's click (video play/pause) or
    // double-click (frame / 100%).
    el.addEventListener("click", (e) => { if (suppressClick){ suppressClick = false; e.stopImmediatePropagation(); } }, true);
    el.addEventListener("dblclick", (e) => {
      if (!S.on || e.target.closest?.(".scp")) return;
      const [x, y] = toDoc(e);
      const hit = hitAt(x, y);
      if (hit && typeOf(hit) === "text" && editable(hit)){ e.stopImmediatePropagation(); e.preventDefault(); editText(hit); return; }
      // A pin: double-click edits its number (with the pin tool a single click does).
      if (S.tool !== "pin" && !S.pinEdit && hit && typeOf(hit) === "pin" && editable(hit)){ e.stopImmediatePropagation(); e.preventDefault(); editPin(hit, false); return; }
      // A reference image: double-click crops it (again, or on the empty frame: done).
      if (S.tool === "select" && hit && typeOf(hit) === "image" && editable(hit)){
        e.stopImmediatePropagation(); e.preventDefault();
        if (cropItem()?.id === hit.id){ endCrop(); return; }
        S.sel = new Set([hit.id]);
        startCrop();
        return;
      }
      if (S.tool !== "select"){ e.stopImmediatePropagation(); e.preventDefault(); }
    }, true);
  }
  // Images / video: the viewer's wrap, media element and geometry (x0, y0, scale, natural size).
  const vidWired = new WeakSet();
  function bind2d(view){
    if (!S.light || !S.asset) return;
    const hostEl = view.layerHost || view.wrap;
    const same = S.b2?.wrap === view.wrap && S.layer?.root?.isConnected && S.layer.root.parentNode === hostEl;
    S.b2 = view;
    S.b3 = null;
    if (!same){
      S.layer?.root.remove();
      hostEl.querySelectorAll(":scope > .an-layer").forEach((n) => n.remove());
      view.wrap.querySelectorAll(":scope > .an-layer").forEach((n) => n.remove());
      S.layer = null;
    }
    attachInput(view.wrap);
    if (S.on) view.wrap.classList.add("an-active");
    if (view.isVid && view.media && !vidWired.has(view.media)){
      vidWired.add(view.media);
      const v = view.media;
      v.addEventListener("loadedmetadata", () => renderMarks());
      // Watching with the mode off: playing / seeking moves the frame, the drawings follow (followOff).
      const wake = () => { if (!S.on && S.b2?.media === v && shownOff()){ S.lastSig = ""; startTick(); } };
      v.addEventListener("play", wake); v.addEventListener("seeked", wake);
      v.addEventListener("pause", wake); v.addEventListener("ended", wake);   // the frame it stopped on
      v.addEventListener("durationchange", () => renderMarks());
    }
    if (same){ syncViewBox(); if (S.on) renderSel(); startTick(); focusPending(); return; }
    renderAll();
    renderMarks();
    renderPanel();  // the note previews need the picture
    startTick();
    focusPending();
  }
  // A viewer module (app/static/viewers/viewer.js): its surface, media and geometry. The 2D kinds go through
  // bind2d (the board and compare still hand it their own view objects); the 3D viewer (viewers/model3d.js) carries
  // bind3d's hooks itself (aid, host = its surface, capture, getCam / setCam, …).
  function bind(viewer){
    if (!viewer) return;
    if (viewer.kind === "image" || viewer.kind === "video")
      bind2d({ wrap: viewer.surface, media: viewer.media, isVid: viewer.kind === "video", geom: viewer.geom, unturn: viewer.unturn });
    else if (viewer.kind === "model3d") bind3d(viewer);
  }
  // The viewer's view moved. A board keeps its drawings on show with the mode off, so its layer follows too.
  function viewChanged(){
    if (!S.layer || !(S.on || shownOff())) return;
    syncViewBox();
    if (S.on){ renderSel(); if (S.edit) S.edit.place(); if (S.pinEdit) S.pinEdit.place(); }
  }
  // 3D: host element, camera get/set, synchronous capture of the rendered frame.
  function bind3d(r){
    if (!S.light || !S.asset || S.asset.id !== r.aid) return;
    S.layer?.root.remove();
    r.host.querySelectorAll(":scope > .an-layer").forEach((n) => n.remove());
    S.b3 = r;
    S.b2 = null;
    S.layer = null;
    attachInput(r.host);
    if (S.on){ r.host.classList.add("an-active"); r.annotating?.(true); }
    renderAll();
    renderPanel();  // the note previews need the 3D stills (load() often ran while S.b3 was still null)
    startTick();
    focusPending();
  }

  // A pan captures an ancestor of the surface (compare's stage), so pointermove never reaches onMove and the
  // brush circle stayed where the drag started. Follow the pointer while it is over this host.
  function trackHover(e){
    if (!S.on || !S.light?.contains(e.target)) return;
    const el = surfaceEl();
    if (!el || el.contains(e.target)) return;
    const r = el.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
    if (!inside){
      if (!S.drag && S.hover){ S.hover = null; renderSel(); }
      return;
    }
    const [sx, sy] = local(e);
    if (S.hover && S.hover[0] === sx && S.hover[1] === sy) return;
    S.hover = [sx, sy];
    if (!S.drag) renderSel();
  }
  window.addEventListener("pointermove", trackHover, true);

  return {
    mount, unmount, setAsset, bind, bind2d, bind3d, viewChanged, toggle, onKey, helpOpen: () => !!help, shotOpen: () => !!S.shotView, toggleHelp, importFile, explodeChanged,
    followPlayhead,
    // Compare paints the other layers from this (the selected layer's live rows).
    drawList: () => ({
      items: [...S.items.values()].filter((it) => it.kind !== "note" && it.kind !== "status"),
      noteIds: [...S.items.values()].filter((it) => it.kind === "note").map((it) => it.id),
    }),
    isOn: () => S.on, resetPrefs,
    // lock(assetId, text, [{label, run}]) covers the notes panel of that file and keeps drawing off; lock(assetId) lifts it.
    lock: setLock,
    // Permissions (host.can): re-read them after the host's answers changed; can(cap) as the annotator sees it.
    refreshCaps, can,
    // The eye's state, shared with the lightbox guides (guides.js hides with it); setHidden(false) shows both again.
    hidden: () => !!S.hidden,
    setHidden: (v) => { if (!!v !== !!S.hidden && S.asset) toggleHidden(); },
    repaintEye: () => paintBadge(),
    supports: () => supported(),
    // The lightbox's audio player (index.html mountWave) and the box over its waveform for the notes' marks.
    bindAudio: (el, marksBox) => bindAudio(el, marksBox),
    // The open video's timeline marks: [{t, note}] (note: true for a note's frame), for a sequence's bar.
    marks: () => (S.kind === "video" ? marks().map((m) => ({ t: m.t, note: !!m.note, ...(m.txt ? { txt: m.txt, draw: !!m.note || hasDrawingAt(m.t) } : {}) })) : []),
    // Held R + Alt-drag turns the view while annotating (index.html rotHeld); a bare R also picked the rectangle
    // tool, so the viewer takes the tool before it (toolNow) and puts it back once the turn starts (restoreTool).
    toolNow: () => ({ tool: S.tool, shape: S.styles.rect.shape }),
    restoreTool: (st) => {
      if (!st || (S.tool === st.tool && S.styles.rect.shape === st.shape)) return;
      if (S.styles.rect.shape !== st.shape){ S.styles.rect.shape = st.shape; saveStyles(); }
      setTool(st.tool);
    },
    // A scrub with Ctrl held (index.html scrubSnap): where the player goes for the mark nearest t within tol s
    // (landAt: a quarter into its frame), or null — no mark that near, or not a video.
    snapTime: (t, tol) => {
      if (S.kind !== "video") return null;
      let best = null, bd = tol;
      for (const m of marks()){ const d = Math.abs(m.t - t); if (d <= bd){ bd = d; best = m.t; } }
      return best == null ? null : landAt(best);
    },
    // Open a note (or a reply's note) by id: panel open, picked, sought, scrolled to; waits for the rows (focusNote above).
    focusNote,
    loading: () => !!S.loading, // the open asset's rows are still being fetched (its marks are not known yet)
    // For the sequence export (index.html seqExportAll): which file is bound, is it ready to be pictured, its report.
    assetId: () => S.asset?.id || null,
    busy: () => !!S.gathering,
    ready: () => !!S.asset && !S.loading && !!(S.b2 || S.b3),
    fpsKnown: () => S.kind !== "video" || !!S.fpsKnown,
    fps: () => S.fps,   // the open video's frame rate (25 until fpsKnown), for the lightbox's position field
    report: async (kind) => { await flush(); return gatherReport(kind === "html", kind === "zip"); },
    toast: (text, ms) => toast(text, ms),
    // Re-read the open file's rows (edited elsewhere); undo / redo would write the old copies back over them.
    reload: () => {
      const a = S.asset;
      if (!a || !supported()) return;
      S.undo = []; S.redo = []; paintBar();
      Promise.resolve(flush()).then(() => { if (S.asset === a){ obForget(a.id); load(a); } }); // after its own pending save lands
    },
    applyRows,
    // For the board view (canvas.js): save pending edits, drop a half-drawn gesture, the drawings' bounds, modal state.
    flush: () => flush(), abortGesture, modal: () => !!help || !!stampPop && !stampPop.hidden,
    bounds: () => { let b = null; for (const it of S.items.values()){ if (!isDrawing(it)) continue; const x = boundsOf(it); b = b ? [Math.min(b[0], x[0]), Math.min(b[1], x[1]), Math.max(b[2], x[2]), Math.max(b[3], x[3])] : x.slice(); } return b; },
  };
}

// ---- styles -----------------------------------------------------------------------------------
let stylesInjected = false;
function injectStyles(){
  if (stylesInjected) return;
  stylesInjected = true;
  const st = document.createElement("style");
  st.textContent = `
.an-outbox { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 100000; max-width: calc(100vw - 32px);
  padding: 10px 16px; border-radius: 10px; border: 1px solid #c0392b; background: #2a1414; color: #ffd9d4; font: 13px/1.3 system-ui, sans-serif;
  cursor: pointer; box-shadow: 0 6px 24px rgba(0,0,0,.45); }
.an-outbox[hidden] { display: none; }
.an-layer { position: absolute; inset: 0; pointer-events: none; z-index: 3; isolation: isolate; }
.an-layer[hidden] { display: none; }
.an-layer > svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.an-grades { position: absolute; inset: 0; pointer-events: none; }
.an-grade { position: absolute; pointer-events: none; mask-size: 100% 100%; mask-repeat: no-repeat; -webkit-mask-size: 100% 100%; -webkit-mask-repeat: no-repeat; }
.an-grade.id { visibility: hidden; }
.an-layer:not(.an-edit) .an-gline, .an-layer.an-nogl .an-gline:not(.on) { display: none; }
.an-gline.on .an-ants { animation: an-ants .8s linear infinite; }
@keyframes an-ants { to { stroke-dashoffset: -18; } }
.an-active { touch-action: none; }
.an-ui .an-selbox { fill: none; stroke: #4c9aff; stroke-width: 1; stroke-dasharray: 3 3; }
.an-ui .an-selall { fill: none; stroke: #4c9aff; stroke-width: 1; }
.an-ui .an-handle { fill: #fff; stroke: #4c9aff; stroke-width: 1.5; }
.an-ui .an-handle.rot, .an-ui .an-handle.bend { fill: #4c9aff; stroke: #fff; }
.an-ui .an-rotline { stroke: #4c9aff; stroke-width: 1; }
.an-ui .an-marquee { fill: rgb(76 154 255 / .12); stroke: #4c9aff; stroke-width: 1; }
.an-ui .an-cursor { fill: none; stroke: #fff; stroke-width: 1; filter: drop-shadow(0 0 1px #000) drop-shadow(0 0 1px #000); }
.an-ui .an-cursor.er { stroke-dasharray: 3 2; }
.an-ui .an-regionshade { fill: rgb(0 0 0 / .45); fill-rule: evenodd; }
.an-ui .an-region { fill: none; stroke: #fff; stroke-width: 1; stroke-dasharray: 4 3; }
.an-ui .an-regionlbl { fill: #fff; font: 11px system-ui, sans-serif; paint-order: stroke; stroke: rgb(0 0 0 / .7); stroke-width: 3; }
.an-pinedit { position: absolute; z-index: 6; margin: 0; padding: 0 4px; box-sizing: border-box; border: 1px solid #4c9aff; border-radius: 8px; outline: none; background: rgb(20 20 24 / .9); color: #fff; font-weight: 700; text-align: center; font-family: system-ui, sans-serif; }
.an-pinedit::placeholder { color: rgb(255 255 255 / .55); }
.an-textedit { position: absolute; z-index: 6; margin: 0; padding: 0; border: 1px dashed #4c9aff; outline: none; resize: none; overflow: hidden; white-space: pre; min-width: 24px; box-sizing: content-box; }
.an-top { position: absolute; left: 50%; top: calc((var(--an-bar-h, var(--bar-h, 47px)) + 11px) / var(--an-ui-k, var(--ui-k, 1))); /* (Sight zooms it by --ui-k) */ transform: translateX(-50%); z-index: 13; display: flex; flex-direction: column; align-items: center; gap: 6px; pointer-events: none; max-width: calc(100% - 140px); }
.an-top[hidden] { display: none; }
.an-host.an-panel-on:where(:not(.an-narrow)) .an-top { left: calc(50% - var(--an-pwk, calc(320px / var(--an-ui-k, var(--ui-k, 1)))) / 2); max-width: calc(100% - var(--an-pwk, calc(320px / var(--an-ui-k, var(--ui-k, 1)))) - 140px / var(--an-ui-k, var(--ui-k, 1))); } /* (zoomed by --ui-k: --an-pwk / px are screen px ÷ k) */
.an-bar, .an-props { pointer-events: auto; display: flex; align-items: center; gap: 2px; padding: 4px; border-radius: 10px; background: rgb(14 14 16 / .78); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); border: 1px solid var(--an-border, var(--border)); box-shadow: 0 10px 30px rgb(0 0 0 / .35); flex-wrap: wrap; justify-content: center; }
.an-props { padding: 3px 6px; gap: 6px; font-size: 11px; color: var(--an-muted, var(--muted)); min-height: 28px; box-sizing: border-box; }
.an-props[hidden] { display: none; }
/* The tool preview: a sample under the props bar while the tool's settings change (pointer-events none: drawing goes through). */
.an-pv { position: relative; pointer-events: none; width: 168px; max-width: 100%; box-sizing: border-box; aspect-ratio: 2 / 1; height: auto; border-radius: 10px; overflow: hidden; border: 1px solid var(--an-border, var(--border)); box-shadow: 0 10px 30px rgb(0 0 0 / .35);
  background: #3a3b41 repeating-conic-gradient(#34353a 0 25%, #404147 0 50%) 0 0 / 16px 16px; }
.an-pv[hidden] { display: none; }
.an-pv svg { display: block; width: 100%; height: 100%; }
.an-pvk { position: absolute; right: 5px; bottom: 4px; padding: 0 4px; border-radius: 4px; font-size: 10px; line-height: 14px; color: var(--an-fg, var(--fg, #eee)); background: rgb(0 0 0 / .55); }
.an-tool { width: 30px; height: 30px; border-radius: 7px; display: grid; place-items: center; color: var(--an-muted, var(--muted)); }
.an-tool[hidden] { display: none; }
.an-tool:hover { background: var(--an-surface-2, var(--surface-2)); color: var(--an-fg, var(--fg)); }
.an-tool.on { background: var(--an-surface-3, var(--surface-3, #2a2b31)); color: var(--an-accent, var(--accent)); box-shadow: inset 0 0 0 1px var(--an-border-strong, var(--border-strong)); }
.an-sep { width: 1px; height: 18px; background: var(--an-border, var(--border)); margin: 0 3px; flex: none; }
.an-pl { color: var(--an-subtle, var(--subtle)); padding: 0 4px; text-transform: capitalize; white-space: nowrap; }
.an-pc { display: inline-flex; }
.an-pc input[type=color] { width: 22px; height: 22px; padding: 0; border: 1px solid var(--an-border-strong, var(--border-strong)); border-radius: 6px; background: none; cursor: pointer; }
.an-pc input[type=color]::-webkit-color-swatch-wrapper { padding: 0; }
.an-pc input[type=color]::-webkit-color-swatch { border: none; border-radius: 5px; }
.an-sw { display: inline-flex; gap: 3px; }
.an-sw i { width: 12px; height: 12px; border-radius: 50%; cursor: pointer; box-shadow: inset 0 0 0 1px rgb(255 255 255 / .25); }
.an-sw i:hover { transform: scale(1.25); }
.an-num { display: inline-flex; align-items: baseline; gap: 4px; padding: 3px 7px; border-radius: 6px; background: var(--an-surface-2, var(--surface-2)); cursor: ew-resize; user-select: none; white-space: nowrap; }
.an-num:hover { background: var(--an-surface-3, var(--surface-3, #2a2b31)); }
.an-num b { font-weight: 500; color: var(--an-subtle, var(--subtle)); }
.an-num em { font-style: normal; color: var(--an-fg, var(--fg)); font-variant-numeric: tabular-nums; min-width: 22px; text-align: right; }
.an-numedit { width: 44px; font: inherit; color: var(--an-fg, var(--fg)); background: var(--an-bg, var(--bg)); border: 1px solid var(--an-accent, var(--accent)); border-radius: 4px; padding: 0 3px; outline: none; }
.an-tg { height: 24px; min-width: 24px; padding: 0 7px; border-radius: 6px; color: var(--an-muted, var(--muted)); background: var(--an-surface-2, var(--surface-2)); font-size: 11px; display: inline-grid; place-items: center; }
.an-tg svg { width: 14px; height: 14px; }
.an-tg[data-cyc] svg, .an-tg[data-k] svg { width: 16px; height: 16px; }
.an-tg:hover { color: var(--an-fg, var(--fg)); }
.an-tg.on { color: var(--an-accent, var(--accent)); box-shadow: inset 0 0 0 1px var(--an-accent, var(--accent)); }
.an-tg.b { font-weight: 700; } .an-tg.i { font-style: italic; font-family: Georgia, serif; } .an-tg.u { text-decoration: underline; }
.an-psel { display: inline-flex; align-items: center; gap: 4px; }
.an-psel span { color: var(--an-subtle, var(--subtle)); }
.an-psel select { height: 24px; font-size: 11px; color: var(--an-fg, var(--fg)); background: var(--an-surface-2, var(--surface-2)); border: none; border-radius: 6px; padding: 0 4px; }
.an-seg { display: inline-flex; background: var(--an-surface-2, var(--surface-2)); border-radius: 6px; padding: 2px; gap: 1px; }
.an-seg button { height: 20px; padding: 0 7px; border-radius: 4px; color: var(--an-muted, var(--muted)); font-size: 11px; }
.an-seg button.on { background: var(--an-surface-3, var(--surface-3, #2a2b31)); color: var(--an-accent, var(--accent)); }
.an-seg.ico button { width: 24px; padding: 0; display: inline-grid; place-items: center; }
.an-seg.ico svg { width: 16px; height: 16px; }
@media (pointer: coarse) { .an-seg.ico button { width: 34px; height: 34px; } .an-seg.ico svg { width: 20px; height: 20px; } }
.an-toast { position: absolute; left: 50%; bottom: 84px; transform: translateX(-50%); z-index: 30; padding: 7px 14px; border-radius: 999px; font-size: 12px; color: var(--an-fg, var(--fg)); background: rgb(10 10 11 / .82); border: 1px solid var(--an-border, var(--border)); pointer-events: none; opacity: 0; transition: opacity 160ms ease; white-space: nowrap; max-width: 80%; overflow: hidden; text-overflow: ellipsis; }
.an-toast.on { opacity: 1; }
.an-host.an-panel-on:where(:not(.an-narrow)) .an-toast { left: calc(50% - var(--an-pw, 320px) / 2); }
.an-flash { position: absolute; inset: 0; z-index: 29; background: #fff; opacity: 0; pointer-events: none; }
.an-flash.go { animation: an-flash .35s ease-out; }
@keyframes an-flash { 0% { opacity: .35; } 100% { opacity: 0; } }
.light.an-panel-on:where(:not(.an-narrow)) { padding-right: var(--an-pw, 320px); --an-right: var(--an-pw, 320px); }
.light.an-panel-on:where(:not(.an-narrow)) .v3d-gear, .light.an-panel-on:where(:not(.an-narrow)) .v3d-panel, .light.an-panel-on:where(:not(.an-narrow)) .frame-pop { right: calc(var(--an-pw, 320px) + 16px); }
.an-edge { position: absolute; left: -3px; top: 0; bottom: 0; width: 9px; cursor: ew-resize; touch-action: none; z-index: 3; }
.an-edge::after { content: ""; position: absolute; left: 3px; top: 0; bottom: 0; width: 2px; background: var(--an-accent, var(--accent, #4c8dff)); opacity: 0; transition: opacity .12s; }
.an-edge:hover::after, .an-edge.on::after { opacity: .8; }
.an-panel { position: absolute; right: 0; top: 0; bottom: 0; width: var(--an-pw, 320px); z-index: 20; display: flex; flex-direction: column; background: var(--an-surface, var(--surface, #1b1c20)); border-left: 1px solid var(--an-border, var(--border)); box-sizing: border-box; font-size: 12px; color: var(--an-fg, var(--fg)); }
.an-panel[hidden] { display: none; }
.an-ph { display: flex; align-items: center; gap: 6px; padding: 10px 10px 8px 14px; border-bottom: 1px solid var(--an-border, var(--border)); }
.an-ph b { font-size: 13px; font-weight: 600; }
.an-user { margin-left: auto; width: 26px; height: 26px; border-radius: 50%; border: 1px solid var(--an-border, var(--border)); font-size: 11px; font-weight: 600; display: grid; place-items: center; padding: 0; }
.an-ib { height: 26px; min-width: 26px; padding: 0 6px; border-radius: 6px; color: var(--an-muted, var(--muted)); display: inline-grid; place-items: center; font-size: 11px; white-space: nowrap; }
.an-ib:hover { background: var(--an-surface-2, var(--surface-2)); color: var(--an-fg, var(--fg)); }
.an-ib.on { color: #34c759; }
.an-ph .an-ib[hidden] { display: none; }
.an-ph .an-user[hidden] + .an-trks, .an-ph .an-user[hidden] + .an-trks:empty + .an-ib { margin-left: auto; }   /* (no person button: the rest stays right) */
.an-trks { display: inline-flex; align-items: center; gap: 6px; }   /* (a link ▾ per connected tracker: paintTrkBtns) */
.an-trks:empty { display: none; }
/* Out of sync with the tracker (trkStale): amber link button, and Sync in its popover. */
.an-trks .an-ib.stale { color: #ffd60a; box-shadow: inset 0 0 0 1px rgb(255 214 10 / .7); background: rgb(255 214 10 / .1); }
.an-trk [data-trk=sync].stale:not(:disabled) { color: #ffd60a; }
/* A tracker sync running (paintSyncing): the panel below the header shut under a cover with the app's loading mark
   (.ld .ld-col, defined by the host page: index.html / mobile/index.html; never a generic spinner). */
.an-syncov { position: absolute; left: 0; right: 0; top: 45px; bottom: 0; z-index: 21; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; background: rgb(20 20 23 / .72); color: var(--an-fg, var(--fg)); font-size: 13px; }
.an-syncov[hidden] { display: none; }
.an-panel.an-syncing > :not(.an-ph):not(.an-syncov):not(.an-trk) { opacity: .45; }
.an-ib.sm { height: 22px; min-width: 22px; padding: 0; }
.an-ib.sm svg { width: 14px; height: 14px; }
.an-menu { position: absolute; right: 40px; top: 42px; z-index: 22; display: flex; flex-direction: column; padding: 4px; min-width: 210px; border-radius: 10px; background: rgb(22 22 25 / .97); border: 1px solid var(--an-border, var(--border)); box-shadow: 0 20px 50px rgb(0 0 0 / .5); }
.an-chev { width: 24px; margin-left: -4px; font-size: 10px; }
.an-stamp { position: absolute; z-index: 4; box-sizing: border-box; text-align: center; white-space: nowrap; overflow: hidden; pointer-events: auto; cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; }
.an-stamp[hidden] { display: none; }
.an-stamp:active { cursor: grabbing; }
.an-stampop { position: absolute; z-index: 22; display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; width: 280px; max-width: calc(100% - 16px); box-sizing: border-box; border-radius: 10px; background: rgb(22 22 25 / .97); border: 1px solid var(--an-border, var(--border)); box-shadow: 0 20px 50px rgb(0 0 0 / .5); color: var(--an-fg, var(--fg)); font-size: 11px; }
.an-stampop[hidden] { display: none; }
.an-spr { display: flex; align-items: center; gap: 8px; }
.an-spr > span:first-child, .an-spr > b { min-width: 50px; color: var(--an-muted, var(--muted)); }
.an-spr > b { color: var(--an-fg, var(--fg)); flex: 1; }
.an-spr input[type=range] { flex: 1; min-width: 0; accent-color: var(--an-accent, var(--accent)); }
.an-spr em { font-style: normal; min-width: 34px; text-align: right; color: var(--an-muted, var(--muted)); }
.an-spos { display: inline-grid; grid-template-columns: repeat(3, 26px); gap: 2px; flex: 1; }
.an-spos button { height: 22px; border-radius: 4px; background: var(--an-surface-2, var(--surface-2)); color: var(--an-muted, var(--muted)); }
.an-spos button.on { background: var(--an-surface-3, var(--surface-3, #2a2b31)); color: var(--an-accent, var(--accent)); box-shadow: inset 0 0 0 1px var(--an-border-strong, var(--border-strong)); }
.an-menu[hidden] { display: none; }
.an-trk { width: 280px; gap: 4px; }
.an-trk select, .an-trk input { width: 100%; padding: 6px 8px; border-radius: 6px; background: rgb(255 255 255 / .06); color: var(--an-fg, var(--fg)); border: 1px solid var(--an-border, var(--border)); font-size: 12px; }
.an-trklist { display: flex; flex-direction: column; max-height: 240px; overflow: auto; }
.an-trklist small { opacity: .6; margin-left: 4px; }
.an-trkmsg { padding: 6px 10px; font-size: 12px; opacity: .85; }
.an-trkerr { color: #ff8a80; }
.an-menu button { text-align: left; padding: 7px 10px; border-radius: 6px; color: var(--an-fg, var(--fg)); font-size: 12px; }
.an-menu button:hover { background: var(--an-surface-2, var(--surface-2)); }
.an-mlbl { padding: 4px 10px 2px; font-size: 10.5px; color: var(--an-muted, var(--muted)); }
.an-mseq[hidden], .an-mbg[hidden] { display: none; }
.an-mbgrow { display: flex; align-items: center; gap: 8px; padding: 2px 10px 6px; }
.an-mbgrow .an-seg button { text-align: center; padding: 0 9px; height: 26px; }
.an-xbgc { width: 34px; height: 26px; padding: 0; border: 1px solid var(--an-border, var(--border)); border-radius: 6px; background: none; }
.an-menu hr { border: none; border-top: 1px solid var(--an-border, var(--border)); margin: 4px 2px; }
.an-rs { display: flex; align-items: center; gap: 8px; padding: 8px 14px 0; color: var(--an-subtle, var(--subtle)); font-size: 11px; }
.an-rs .an-seg { flex: 1; display: flex; }
.an-rs .an-seg button { flex: 1; padding: 0 4px; white-space: nowrap; }
.an-rsh { padding: 4px 14px 0 50px; color: var(--an-subtle, var(--subtle)); font-size: 10px; line-height: 1.5; }
.an-rsh-more { border: 0; background: none; color: var(--an-accent, var(--accent, #4c9aff)); font: inherit; padding: 0; cursor: pointer; }
.an-rs [data-rs=review].on { color: #ff9f0a; } .an-rs [data-rs=changes].on { color: #ff453a; } .an-rs [data-rs=approved].on { color: #34c759; }
.an-vers { padding: 6px 14px 0; display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--an-subtle, var(--subtle)); }
.an-vers[hidden] { display: none; }
.an-vrow { display: flex; align-items: center; gap: 4px; }
.an-vrow > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.an-vrow b { color: var(--an-fg, var(--fg)); font-weight: 600; }
.an-vrow .an-ib[disabled] { opacity: .35; pointer-events: none; }
.an-vrow.carry { padding: 5px 4px 5px 8px; border-radius: 8px; background: rgb(255 159 10 / .12); color: var(--an-fg, var(--fg)); }
.an-views { display: flex; align-items: center; gap: 4px; padding: 0 0 6px; flex-wrap: wrap; color: var(--an-subtle, var(--subtle)); font-size: 11px; }
.an-views[hidden] { display: none; }
.an-views > span:first-child { margin-right: 4px; }
.an-vchip { min-width: 24px; height: 22px; border-radius: 6px; background: var(--an-surface-2, var(--surface-2)); color: var(--an-muted, var(--muted)); font-size: 11px; }
.an-vchip.on { color: var(--an-accent, var(--accent)); box-shadow: inset 0 0 0 1px var(--an-accent, var(--accent)); }
.an-vchip.txt { text-decoration: underline; text-underline-offset: 2px; }
.an-filt { display: flex; margin: 8px 14px 0; }
.an-filt[hidden] { display: none; }
.an-filt button { flex: 1; padding: 0 4px; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
.an-fc { font-style: normal; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 8px; background: var(--an-muted, var(--muted)); color: #fff; font-size: 9.5px; font-weight: 700; line-height: 15px; }
.an-fc.open { background: #ff453a; } .an-fc.progress { background: #ff9f0a; } .an-fc.done { background: #34c759; } .an-fc.zero { opacity: .4; }
.an-nprev { position: relative; width: 100%; margin: 6px 0 2px; border-radius: 6px; overflow: hidden; background: #000; }
.an-nprev.sm { margin-top: 4px; }
.an-nprev[data-pt] { display: inline-block; width: calc(50% - 3px); margin-right: 6px; vertical-align: top; cursor: pointer; }
.an-nprev[data-vk], .an-nprev[data-bv] { cursor: pointer; }
.an-nprev.an-bprev { background: var(--an-canvas-bg, var(--canvas-bg, #1b1c20)); background-image: radial-gradient(rgb(255 255 255 / .09) 1px, transparent 1px); background-size: 12px 12px; }
.an-nprev img, .an-nprev svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.an-nprev .an-fno { position: absolute; left: 3px; top: 3px; z-index: 1; padding: 0 4px; border-radius: 4px; background: rgb(0 0 0 / .6); color: #fff; font: 600 10px/15px system-ui, sans-serif; font-variant-numeric: tabular-nums; pointer-events: none; }
.an-list { flex: 1; min-height: 0; overflow: auto; padding: 8px 8px 12px; display: flex; flex-direction: column; gap: 6px; }
.an-offer { position: fixed; left: 50%; top: calc(var(--an-bar-h, var(--bar-h, 47px)) + 9px); transform: translateX(-50%); width: max-content; z-index: 130; display: flex; align-items: center; gap: 10px; box-sizing: border-box; max-width: calc(100% - 32px); padding: 8px 8px 8px 14px; border-radius: 12px; font-size: 13px; color: var(--an-fg, var(--fg)); background: rgb(10 10 11 / .92); border: 1px solid var(--an-border, var(--border)); box-shadow: 0 6px 24px rgb(0 0 0 / .45); }
.an-offer span { flex: 1 1 auto; min-width: 0; }
.an-offer button { flex: none; display: inline-grid; place-items: center; min-height: 32px; border-radius: 8px; color: var(--an-fg, var(--fg)); background: var(--an-surface-2, var(--surface-2)); border: 1px solid var(--an-border, var(--border)); cursor: pointer; }
.an-offer .an-offer-go { padding: 0 14px; color: var(--an-accent, var(--accent)); }
.an-offer .an-offer-x { width: 32px; padding: 0; color: var(--an-muted, var(--muted)); }
.an-hint { color: var(--an-subtle, var(--subtle)); padding: 10px 8px; line-height: 1.5; }
.an-hint p { margin: 0 0 8px; }
.an-note { padding: 8px 10px; border-radius: 10px; background: var(--an-surface-2, var(--surface-2)); border: 1px solid transparent; cursor: pointer; }
.an-note:hover { border-color: var(--an-border-strong, var(--border-strong)); }
.an-note.on { border-color: var(--an-accent, var(--accent)); }
/* A note's action icons show on hover only; on a touch screen (no hover) on the picked (tapped) note. */
.an-nh .an-ib { visibility: hidden; }
.an-note:hover .an-nh .an-ib, .an-note.on .an-nh .an-ib, .an-nh .an-ib:focus-visible { visibility: visible; }
@media (hover: none) { .an-note:hover:not(.on) .an-nh .an-ib { visibility: hidden; } }
.an-note.done { opacity: .6; }
.an-ext { color: inherit; text-decoration: none; } .an-ext:hover, .an-ext:focus-visible { text-decoration: underline; color: var(--an-accent, var(--accent)); }
.an-note.done .an-nt { text-decoration: line-through; text-decoration-color: rgb(255 255 255 / .35); }
.an-nh { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
.an-nn { flex: none; min-width: 18px; height: 18px; padding: 0 4px; box-sizing: border-box; border-radius: 9px; background: #d0342c; color: #fff; font-size: 10px; font-weight: 700; display: grid; place-items: center; }
.an-note.done .an-nn { background: #2f9d5b; }
.an-note.prog .an-nn { background: #e08a00; }
.an-nctx { display: inline-flex; align-items: center; gap: 3px; height: 18px; padding: 0 6px; border-radius: 5px; background: var(--an-surface-3, var(--surface-3, #2a2b31)); color: var(--an-accent, var(--accent)); font-size: 10px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.an-nctx svg { width: 12px; height: 12px; }
.an-nwho { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--an-subtle, var(--subtle)); font-size: 10px; }
.an-nt { white-space: pre-wrap; word-break: break-word; line-height: 1.45; user-select: text; }
.an-empty { color: var(--an-subtle, var(--subtle)); }
.an-shots { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 6px; }
.an-pics { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(var(--an-thumb, 62px), 100%), 1fr)); gap: 4px; margin: 6px 0 2px; }
.an-pics > .an-nprev, .an-pics > .an-nprev[data-pt] { aspect-ratio: 1 / 1 !important; display: block; width: 100%; margin: 0; border-radius: 5px; }
.an-pics > .an-nprev img { object-fit: cover; }
.an-pics > img { display: block; width: 100%; height: auto; aspect-ratio: 1 / 1; object-fit: cover; border-radius: 5px; border: 1px solid var(--an-border, var(--border)); cursor: zoom-in; }
.an-shots img { height: 54px; max-width: 100%; border-radius: 5px; object-fit: cover; border: 1px solid var(--an-border, var(--border)); cursor: zoom-in; }
.an-nmeta { margin-top: 4px; color: var(--an-subtle, var(--subtle)); font-size: 10px; }
.an-replies { margin-top: 6px; padding-left: 8px; border-left: 2px solid var(--an-border-strong, var(--border-strong)); display: flex; flex-direction: column; gap: 5px; }
.an-rep { cursor: default; }
.an-rh { display: flex; align-items: center; gap: 4px; color: var(--an-subtle, var(--subtle)); font-size: 10px; }
.an-rh span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.an-rh .an-ib { visibility: hidden; height: 16px; min-width: 16px; }
.an-rep:hover .an-rh .an-ib, .an-note.on .an-rh .an-ib, .an-rh .an-ib:focus-visible { visibility: visible; }
.an-rdraw { flex: none; display: inline-flex; align-items: center; gap: 2px; height: 16px; padding: 0 5px 0 3px; border: 0; border-radius: 8px; background: none; color: var(--an-subtle, var(--subtle)); font: inherit; font-size: 10px; cursor: pointer; }
.an-rdraw svg { width: 12px; height: 12px; }
.an-rdraw:hover { color: var(--an-fg, var(--fg)); background: rgb(127 127 127 / .18); }
.an-rdraw.off { opacity: .55; }
.an-rev { color: var(--an-subtle, var(--subtle)); font-size: 10px; }
.an-rev.done { color: var(--an-ok, var(--ok, #2f9d5b)); }
.an-rev.prog { color: #e0a030; }
.an-rt { white-space: pre-wrap; word-break: break-word; line-height: 1.4; user-select: text; }
.an-redit { margin-top: 6px; min-height: 30px; }
.an-compose { border-top: 1px solid var(--an-border, var(--border)); padding: 8px 10px 10px; display: flex; flex-direction: column; gap: 6px; }
/* Drawing off: no composer, but a 3D model's views with drawings not added stay listed (renderViews). */
.an-panel.an-read .an-compose:not(:has(> .an-views:not([hidden]))) { display: none; }
.an-panel.an-read .an-compose > :not(.an-views) { display: none; }
.an-panel.an-read .an-views { padding: 0; }
.an-lock { padding: 10px 12px; border-bottom: 1px solid var(--an-border, var(--border)); background: var(--an-surface2, rgba(127,127,127,.12)); line-height: 1.4; }
.an-lock[hidden] { display: none; }
.an-lock p { margin: 0; }
.an-lock-acts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.an-lock-acts .an-ib { padding: 0 10px; color: var(--an-fg, var(--fg)); border: 1px solid var(--an-border, var(--border)); }
.an-panel.an-locked > :not(.an-ph):not(.an-lock), .an-panel.an-locked .an-ph > button:not([data-act=close]), .an-panel.an-locked .an-trks { pointer-events: none; opacity: .45; }
.an-panel button:disabled { opacity: .4; cursor: default; }
.an-pend { display: flex; gap: 4px; flex-wrap: wrap; }
.an-pend[hidden] { display: none; }
.an-pshot { position: relative; }
.an-pshot img { width: 46px; height: 46px; object-fit: cover; border-radius: 5px; border: 1px solid var(--an-border, var(--border)); display: block; cursor: zoom-in; }
.an-pshot button { position: absolute; right: -5px; top: -5px; width: 16px; height: 16px; border-radius: 50%; background: #000; color: #fff; font-size: 11px; line-height: 1; border: 1px solid var(--an-border-strong, var(--border-strong)); }
.an-input, .an-nedit[data-ned] { width: 100%; box-sizing: border-box; resize: none; font: 12px/1.45 var(--an-font, var(--font, system-ui)); color: var(--an-fg, var(--fg)); background: var(--an-surface-2, var(--surface-2)); border: 1px solid var(--an-border, var(--border)); border-radius: 8px; padding: 7px 9px; outline: none; min-height: 40px; }
.an-input:focus, .an-nedit[data-ned]:focus { border-color: var(--an-border-strong, var(--border-strong)); }
.an-nedit { margin: 2px 0; }
.an-note.editing { border-color: var(--an-accent, var(--accent)); border-style: dashed; cursor: default; }
.an-pics > .an-shotw:has(.an-xpic), .an-pics > .an-nprev:has(.an-xpic) { cursor: pointer; }
/* Just the cross, no badge under it: a dark shadow keeps it readable on a light picture; the box stays 22px to tap. */
.an-xpic { position: absolute; right: 2px; top: 2px; z-index: 3; width: 22px; height: 22px; padding: 0; display: grid; place-items: center; background: none; color: #fff; border: 0; cursor: pointer; }
.an-xpic svg { position: static; width: 15px; height: 15px; stroke-width: 2.6; filter: drop-shadow(0 0 1px rgb(0 0 0 / .9)) drop-shadow(0 0 2px rgb(0 0 0 / .7)); }
.an-xpic:hover, .an-xpic:focus-visible { color: #ff4b3e; outline: none; }
.an-pics > .an-nprev.an-curpg { outline: 2px solid var(--an-accent, var(--accent)); outline-offset: -2px; }
.an-addf { display: grid; place-items: center; width: 100%; aspect-ratio: 1 / 1; padding: 0; border-radius: 5px; border: 1.5px dashed rgb(255 255 255 / .38); background: transparent; color: var(--an-muted, var(--muted)); cursor: pointer; }
.an-addf svg { width: 22px; height: 22px; }
.an-addf:hover, .an-addf:focus-visible { border-color: var(--an-accent, var(--accent)); color: var(--an-accent, var(--accent)); }
/* (a mouse: the + block while the pointer is over the card; touch has no hover: always) */
@media (hover: hover) and (pointer: fine) { .an-note.editing:not(:hover) .an-addf { visibility: hidden; } }
.an-crow { display: flex; align-items: center; gap: 4px; }
.an-ctx { flex: 1; min-width: 0; color: var(--an-subtle, var(--subtle)); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
.an-add { height: 28px; padding: 0 14px; }
.an-shotview { position: absolute; inset: 0; z-index: 40; display: grid; place-items: center; background: rgb(0 0 0 / .82); cursor: zoom-out; overflow: hidden; touch-action: none; }
.an-cin { margin-top: 4px; font-size: 12.5px; }
/* The text plate over the picture (caption-plate.js): clear of the zoom chip at the foot and of the
   tool bar at the top. */
.scp { --scp-b: 30px; --scp-t: 140px; }
.an-caps { margin: 4px 0 2px; display: flex; flex-direction: column; gap: 3px; }
.an-cap { font-size: 12.5px; line-height: 1.4; white-space: pre-wrap; word-break: break-word; padding: 3px 7px; border-radius: 5px; background: rgb(255 255 255 / .05); border-left: 2px solid rgb(255 255 255 / .25); cursor: pointer; user-select: text; }
.an-cap b { font-weight: 600; opacity: .7; margin-right: 6px; font-variant-numeric: tabular-nums; }
.an-nprev.an-hascap::after { content: ""; position: absolute; right: 3px; bottom: 3px; width: 15px; height: 15px; border-radius: 4px; background: rgb(0 0 0 / .65) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='2.6' stroke-linecap='round'%3E%3Cpath d='M5 7h14M5 12h14M5 17h9'/%3E%3C/svg%3E") center / 11px no-repeat; pointer-events: none; }
.an-pics > img.an-hascap, .an-pics > .an-shotw.an-hascap { outline: 2px solid rgb(255 255 255 / .55); outline-offset: -2px; }
/* A screenshot (a captured picture) among the note's drawing previews: a camera corner badge and a dashed edge. */
.an-pics > .an-shotw { position: relative; display: block; aspect-ratio: 1 / 1; border-radius: 5px; overflow: hidden; border: 1px dashed rgb(255 255 255 / .35); cursor: zoom-in; }
.an-shotw img { display: block; width: 100%; height: 100%; object-fit: cover; }
.an-shotw::before { content: ""; position: absolute; left: 3px; top: 3px; width: 15px; height: 15px; border-radius: 4px; background: rgb(0 0 0 / .65) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='2.2' stroke-linejoin='round'%3E%3Cpath d='M4 8h3l2-3h6l2 3h3v11H4z'/%3E%3Ccircle cx='12' cy='13' r='3.2'/%3E%3C/svg%3E") center / 11px no-repeat; pointer-events: none; }
.an-shotw.an-hascap::after { content: ""; position: absolute; right: 3px; bottom: 3px; width: 15px; height: 15px; border-radius: 4px; background: rgb(0 0 0 / .65) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='2.6' stroke-linecap='round'%3E%3Cpath d='M5 7h14M5 12h14M5 17h9'/%3E%3C/svg%3E") center / 11px no-repeat; pointer-events: none; }
.an-shotview img { max-width: 92%; max-height: 92%; border-radius: 6px; box-shadow: 0 20px 60px rgb(0 0 0 / .6); user-select: none; -webkit-user-drag: none; }
.vtrack .an-marks { position: absolute; inset: 0; pointer-events: none; }
.an-mk:not(:where(.tl-mk)) { position: absolute; top: 50%; width: 6px; height: 6px; margin: -3px 0 0 -3px; border-radius: 50%; background: #ffd60a; box-shadow: 0 0 0 1px rgb(0 0 0 / .5); pointer-events: auto; cursor: pointer; }
.an-mk.note:not(:where(.tl-mk)) { width: 10px; height: 10px; margin: -5px 0 0 -5px; background: #ff453a; box-shadow: 0 0 0 1.5px #fff; }
.an-mk.note.done:not(:where(.tl-mk)) { background: #34c759; }
.an-mk.note.prog:not(:where(.tl-mk)) { background: #ff9f0a; }
.an-mk:not(:where(.tl-mk)):hover { transform: scale(1.35); }
.an-cmpb { border: 1px solid var(--an-border-strong, var(--border-strong, #444)); background: transparent; color: inherit; border-radius: 6px; padding: 2px 8px; font: inherit; cursor: pointer; }
.an-cmpb:hover { border-color: var(--an-accent, var(--accent)); }
.cmp.an-panel-on:where(:not(.an-narrow)) { padding-right: var(--an-pw, 320px); --an-right: var(--an-pw, 320px); }
.cmp-annb.on { color: var(--an-accent, var(--accent)); }
.light-bar .an-btn { position: relative; }
.light-bar .an-btn.on { color: var(--an-accent, var(--accent)); }
.an-badge { position: absolute; right: 2px; top: 2px; min-width: 14px; height: 14px; padding: 0 3px; box-sizing: border-box; border-radius: 7px; background: #d0342c; color: #fff; font-size: 9px; font-weight: 700; line-height: 14px; text-align: center; }
.an-badge[hidden] { display: none; }
.an-host.an-regioning .an-top { opacity: .3; pointer-events: none; }
/* Alt held over a drawing tool (altCam): the bar and the notes panel do not take the pointer. */
.an-host.an-alt .an-top, .an-host.an-alt .an-panel { opacity: .5; }
.an-host.an-alt .an-panel, .an-host.an-alt .an-top *, .an-host.an-alt .an-panel * { pointer-events: none !important; }
/* Board mode (the Canvas view hosts the annotator): the bar sits at the top of the view, the panel overlays its
   right edge, and what needs a picture is not offered. */
.an-host.an-bhost { --an-pw: min(320px, 62%); --an-pwk: min(calc(320px / var(--an-ui-k, var(--ui-k, 1))), 62%); }
.an-host.an-bhost .an-top { top: calc(54px / var(--an-ui-k, var(--ui-k, 1))); max-width: calc(100% - 100px / var(--an-ui-k, var(--ui-k, 1))); }
.an-host.an-bhost.an-panel-on .an-top { left: calc(50% - var(--an-pwk) / 2); max-width: calc(100% - var(--an-pwk) - 24px / var(--an-ui-k, var(--ui-k, 1))); }
.an-host.an-bhost.an-panel-on .an-toast { left: calc((100% - var(--an-pw)) / 2); }
.an-host.an-bhost .an-panel { width: var(--an-pw); }
.an-host.an-bhost .an-bar, .an-host.an-bhost .an-props { flex-wrap: wrap; justify-content: center; }
.an-panel.an-board .an-rs, .an-panel.an-board .an-rsh, .an-panel.an-board .an-vers, .an-panel.an-board .an-cin,
.an-panel.an-board .an-crow [data-act=shot], .an-panel.an-board .an-crow [data-act=region] { display: none; }
.an-panel.an-audio .an-vers, .an-panel.an-audio .an-cin, .an-panel.an-audio .an-crow [data-act=shot], .an-panel.an-audio .an-crow [data-act=region] { display: none; }
/* Narrow layout (R0d; .an-narrow + --an-ph from annotate.js applyNarrow, never on a board): the panel sits under the
   player across the host's width, the host keeps the player above it (padding), its top edge is the handle (a
   grabber, taller for touch, never over the header's buttons at 10 px). The wide rules above are guarded with :where(:not(.an-narrow)) (no specificity). */
.an-host.an-narrow.an-panel-on { padding-bottom: var(--an-ph, 45vh); }
.an-host.an-narrow .an-panel { top: auto; left: 0; right: 0; width: auto; height: var(--an-ph, 45vh); border-left: 0; border-top: 1px solid var(--an-border, var(--border)); }
.an-host.an-narrow .an-edge { left: 0; right: 0; top: -7px; bottom: auto; width: auto; height: 14px; cursor: ns-resize; }
.an-host.an-narrow .an-edge::after { left: 50%; top: 5px; bottom: auto; width: 36px; height: 4px; margin-left: -18px; border-radius: 2px; background: var(--an-muted, var(--muted, #888)); opacity: .5; }
.an-host.an-narrow .an-edge:hover::after, .an-host.an-narrow .an-edge.on::after { background: var(--an-accent, var(--accent, #4c8dff)); opacity: .9; }
@media (pointer: coarse) { .an-host.an-narrow .an-edge { top: -8px; height: 18px; } .an-host.an-narrow .an-edge::after { top: 6px; } }
/* (the drawing bar spans the host, its rows centred: fewer rows over the picture on a phone — left: 50% with a
   translate would leave it half the width to wrap in) */
.an-host.an-narrow .an-top { left: calc(8px / var(--an-ui-k, var(--ui-k, 1))); right: calc(8px / var(--an-ui-k, var(--ui-k, 1))); max-width: none; transform: none; }
.an-host.an-narrow.an-panel-on .an-toast { bottom: calc(var(--an-ph, 45vh) + 84px); }
/* (the lightbox's 3D controls sit on its bottom edge: lifted above the panel) */
.light.an-narrow.an-panel-on :is(.v3d-gear, .v3d-shade, .v3d-anim, .v3d-panel) { translate: 0 calc(-1 * var(--an-ph, 45vh)); }
`;
  document.head.appendChild(st);
}
