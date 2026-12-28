// Colour management for review renditions (ADR-0106): scene-linear and log sources are turned into display-referred
// sRGB or Rec.709 pictures through one LUT that ffmpeg applies (`lut3d` with a cinespace file: a 1D shaper per
// channel, then a 3D cube). The LUT is computed here from published formulas, so no colour library is needed.
//
// Sources of the numbers: primaries and white points from ITU-R BT.709 and BT.2020, SMPTE ST 2065-1 (ACES AP0),
// AMPAS S-2014-004 (ACEScg, AP1) and S-2016-001 (ACEScct), ARRI's LogC3 white paper (EI 800, ALEXA Wide Gamut 3);
// the sRGB encoding from IEC 61966-2-1; the Bradford adaptation from D60 to D65 that the ACES OCIO configs use.

export type Matrix = [number, number, number, number, number, number, number, number, number];
type Xy = [number, number];

const D65: Xy = [0.3127, 0.329];
const ACES_WHITE: Xy = [0.32168, 0.33767];
const REC709: [Xy, Xy, Xy] = [[0.64, 0.33], [0.3, 0.6], [0.15, 0.06]];
const REC2020: [Xy, Xy, Xy] = [[0.708, 0.292], [0.17, 0.797], [0.131, 0.046]];
const AP0: [Xy, Xy, Xy] = [[0.7347, 0.2653], [0.0, 1.0], [0.0001, -0.077]];
const AP1: [Xy, Xy, Xy] = [[0.713, 0.293], [0.165, 0.83], [0.128, 0.044]];
const AWG3: [Xy, Xy, Xy] = [[0.684, 0.313], [0.221, 0.848], [0.0861, -0.102]];

type Transfer = "linear" | "acescct" | "logc3";

interface SpaceDef {
  /** Display-referred spaces are shown as they are: no conversion. */
  display?: true;
  primaries?: [Xy, Xy, Xy];
  white?: Xy;
  transfer?: Transfer;
  /** The OCIO colour space name of the ACES studio config that means the same, for studios moving to a config later. */
  ocio: string;
}

/** Input colour spaces a file can be in. The keys are stored in settings and on files; never rename one. */
export const COLOR_SPACES = {
  srgb: { display: true, ocio: "sRGB Encoded Rec.709 (sRGB)" },
  rec709: { display: true, ocio: "Gamma 2.4 Encoded Rec.709" },
  lin_rec709: { primaries: REC709, white: D65, transfer: "linear", ocio: "Linear Rec.709 (sRGB)" },
  lin_rec2020: { primaries: REC2020, white: D65, transfer: "linear", ocio: "Linear Rec.2020" },
  acescg: { primaries: AP1, white: ACES_WHITE, transfer: "linear", ocio: "ACEScg" },
  aces2065: { primaries: AP0, white: ACES_WHITE, transfer: "linear", ocio: "ACES2065-1" },
  acescct: { primaries: AP1, white: ACES_WHITE, transfer: "acescct", ocio: "ACEScct" },
  logc3: { primaries: AWG3, white: D65, transfer: "logc3", ocio: "ARRI LogC3 (EI800)" },
} as const satisfies Record<string, SpaceDef>;

export type ColorSpace = keyof typeof COLOR_SPACES;

/** How scene light becomes display light: clipped as it is, or rolled off with a filmic shoulder. */
export const COLOR_VIEWS = ["standard", "filmic"] as const;
export type ColorView = (typeof COLOR_VIEWS)[number];

/** The display the pictures are encoded for. Both have Rec.709 primaries and a D65 white. */
export const COLOR_DISPLAYS = ["srgb", "rec709"] as const;
export type ColorDisplay = (typeof COLOR_DISPLAYS)[number];

export const isColorSpace = (v: unknown): v is ColorSpace => typeof v === "string" && Object.hasOwn(COLOR_SPACES, v);
export const isColorView = (v: unknown): v is ColorView => typeof v === "string" && (COLOR_VIEWS as readonly string[]).includes(v);
export const isColorDisplay = (v: unknown): v is ColorDisplay => typeof v === "string" && (COLOR_DISPLAYS as readonly string[]).includes(v);

/** Per-project overrides of the studio's colour settings (`media.projectColor`). */
export type ProjectColor = Record<string, { linearColorSpace?: ColorSpace; colorView?: ColorView; colorDisplay?: ColorDisplay }>;

export function isProjectColor(v: unknown): v is ProjectColor {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  return Object.entries(v).every(([id, o]) => {
    if (!/^[1-9][0-9]{0,17}$/.test(id) || !o || typeof o !== "object" || Array.isArray(o)) return false;
    const allowed: Record<string, (x: unknown) => boolean> = { linearColorSpace: isColorSpace, colorView: isColorView, colorDisplay: isColorDisplay };
    return Object.entries(o).every(([k, x]) => allowed[k]?.(x) ?? false);
  });
}

/** What the worker applies to one file: an input space turned into a display through a view. */
export interface ColorPlan {
  space: ColorSpace;
  view: ColorView;
  display: ColorDisplay;
}

export interface ColorSettings {
  "media.linearColorSpace": string;
  "media.colorView": string;
  "media.colorDisplay": string;
  "media.projectColor": unknown;
}

/**
 * The conversion for a file, or null to show it as it is. The input space is the file's own override, else, for a
 * scene-linear source (EXR, Radiance HDR), the project's or the studio's linear space. Other files (JPEG, PNG, video)
 * are display-referred unless a file says otherwise. View and display come from the project, else the studio.
 */
export function resolveColor(input: { override: string | null; project: number | null; sourceLinear: boolean; settings: ColorSettings }): ColorPlan | null {
  const s = input.settings;
  const projects = isProjectColor(s["media.projectColor"]) ? s["media.projectColor"] : {};
  const p = input.project === null ? {} : (projects[String(input.project)] ?? {});
  const studioLinear = isColorSpace(s["media.linearColorSpace"]) ? s["media.linearColorSpace"] : "lin_rec709";
  const space = isColorSpace(input.override) ? input.override : input.sourceLinear ? (p.linearColorSpace ?? studioLinear) : null;
  if (!space || "display" in COLOR_SPACES[space]) return null;
  const view = p.colorView ?? (isColorView(s["media.colorView"]) ? s["media.colorView"] : "standard");
  const display = p.colorDisplay ?? (isColorDisplay(s["media.colorDisplay"]) ? s["media.colorDisplay"] : "srgb");
  return { space, view, display };
}

// --- Matrices ---------------------------------------------------------------------------------------------------

export function mul(a: Matrix, b: Matrix): Matrix {
  const out: number[] = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out.push(a[r * 3]! * b[c]! + a[r * 3 + 1]! * b[3 + c]! + a[r * 3 + 2]! * b[6 + c]!);
  return out as Matrix;
}

export function invert(m: Matrix): Matrix {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

export const apply = (m: Matrix, [r, g, b]: [number, number, number]): [number, number, number] => [
  m[0] * r + m[1] * g + m[2] * b,
  m[3] * r + m[4] * g + m[5] * b,
  m[6] * r + m[7] * g + m[8] * b,
];

const xyz = ([x, y]: Xy): [number, number, number] => [x / y, 1, (1 - x - y) / y];

/** RGB to CIE XYZ for a set of primaries and a white point. */
export function rgbToXyz(primaries: [Xy, Xy, Xy], white: Xy): Matrix {
  const [r, g, b] = primaries.map(xyz) as [[number, number, number], [number, number, number], [number, number, number]];
  const p: Matrix = [r[0], g[0], b[0], r[1], g[1], b[1], r[2], g[2], b[2]];
  const [sr, sg, sb] = apply(invert(p), xyz(white));
  return [p[0] * sr, p[1] * sg, p[2] * sb, p[3] * sr, p[4] * sg, p[5] * sb, p[6] * sr, p[7] * sg, p[8] * sb];
}

const BRADFORD: Matrix = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];

/** Chromatic adaptation between two white points (Bradford). */
function adapt(from: Xy, to: Xy): Matrix {
  if (from[0] === to[0] && from[1] === to[1]) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const s = apply(BRADFORD, xyz(from));
  const d = apply(BRADFORD, xyz(to));
  return mul(invert(BRADFORD), mul([d[0] / s[0], 0, 0, 0, d[1] / s[1], 0, 0, 0, d[2] / s[2]], BRADFORD));
}

/** The matrix from a linear input space's RGB to linear Rec.709 / sRGB RGB (D65). */
export function toRec709(space: ColorSpace): Matrix {
  const def: SpaceDef = COLOR_SPACES[space];
  if (!def.primaries || !def.white) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  return mul(invert(rgbToXyz(REC709, D65)), mul(adapt(def.white, D65), rgbToXyz(def.primaries, def.white)));
}

// --- Curves -----------------------------------------------------------------------------------------------------

/** An encoded value of a transfer back to scene-linear light. */
export function decode(transfer: Transfer, v: number): number {
  if (transfer === "acescct") {
    if (v <= 0.155251141552511) return (v - 0.0729055341958355) / 10.5402377416545;
    return Math.min(65504, 2 ** (v * 17.52 - 9.72));
  }
  if (transfer === "logc3") {
    // EI 800: cut 0.010591, a 5.555556, b 0.052272, c 0.247190, d 0.385537, e 5.367655, f 0.092809.
    return v > 5.367655 * 0.010591 + 0.092809 ? (10 ** ((v - 0.385537) / 0.24719) - 0.052272) / 5.555556 : (v - 0.092809) / 5.367655;
  }
  return v;
}

/** sRGB encoding (IEC 61966-2-1) of display-linear light in 0..1. */
export const srgbEncode = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);

/**
 * The filmic view: a curve fitted to the tone scale of the ACES 1.0 sRGB output transform (K. Narkowicz, 2016),
 * applied per channel with its 0.6 exposure. Middle grey 0.18 lands near 0.14 display-linear; highlights roll off
 * towards white instead of clipping. Not the ACES reference transform: an OCIO config gives that (ADR-0106).
 */
export function filmic(x: number): number {
  const v = Math.max(0, x) * 0.6;
  return Math.min(1, (v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14));
}

/** One scene-linear Rec.709 value through the view and the display encoding, 0..1. */
export function toDisplay(x: number, view: ColorView, display: ColorDisplay): number {
  const lin = view === "filmic" ? filmic(x) : Math.min(1, Math.max(0, x));
  return display === "srgb" ? srgbEncode(lin) : lin ** (1 / 2.4);
}

/** Converts one input pixel (encoded as the space stores it) to display code values in 0..1. */
export function convertPixel(plan: ColorPlan, rgb: [number, number, number]): [number, number, number] {
  const def: SpaceDef = COLOR_SPACES[plan.space];
  const t = def.transfer ?? "linear";
  const linear = apply(toRec709(plan.space), rgb.map((v) => decode(t, v)) as [number, number, number]);
  return linear.map((v) => toDisplay(v, plan.view, plan.display)) as [number, number, number];
}

// --- The LUT file -----------------------------------------------------------------------------------------------

/** Largest scene-linear value the shaper covers (about 8.5 stops over middle grey); brighter values are clipped to it. */
export const SHAPER_MAX = 64;
const SHAPER_STEEPNESS = 12;
const SHAPER_POINTS = 1024;
export const CUBE_SIZE = 33;

/** Shaper position (0..1) to scene-linear value: a log curve with a linear toe, so the darks get most of the cube. */
const unshape = (t: number) => ((2 ** (t * SHAPER_STEEPNESS) - 1) / (2 ** SHAPER_STEEPNESS - 1)) * SHAPER_MAX;

/**
 * A cinespace (`.csp`) LUT for a plan: a 1D shaper per channel, then a `CUBE_SIZE`³ cube, red fastest. Linear inputs
 * get a log shaper over 0..`SHAPER_MAX`; log inputs (already 0..1) an identity one. ffmpeg's `lut3d` reads it,
 * shaper included, and works on float pixels, so values above 1 are not clipped before the view sees them.
 */
export function cinespaceLut(plan: ColorPlan, size = CUBE_SIZE): string {
  const def: SpaceDef = COLOR_SPACES[plan.space];
  const linear = (def.transfer ?? "linear") === "linear";
  const shaperIn = linear ? Array.from({ length: SHAPER_POINTS }, (_, i) => unshape(i / (SHAPER_POINTS - 1))) : [0, 1];
  const shaperOut = linear ? Array.from({ length: SHAPER_POINTS }, (_, i) => i / (SHAPER_POINTS - 1)) : [0, 1];
  const node = (i: number) => (linear ? unshape(i / (size - 1)) : i / (size - 1));
  // No metadata block: ffmpeg 6.1 refuses a cinespace file that has one.
  const lines = ["CSPLUTV100", "3D", ""];
  const f = (v: number) => Number(v.toPrecision(9)).toString();
  for (let c = 0; c < 3; c++) lines.push(String(shaperIn.length), shaperIn.map(f).join(" "), shaperOut.map(f).join(" "), "");
  lines.push(`${size} ${size} ${size}`);
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) lines.push(convertPixel(plan, [node(r), node(g), node(b)]).map((v) => v.toFixed(6)).join(" "));
  return lines.join("\n") + "\n";
}

/** A short text for what was applied: "acescg → srgb (filmic)". */
export const describePlan = (p: ColorPlan) => `${p.space} → ${p.display} (${p.view})`;
