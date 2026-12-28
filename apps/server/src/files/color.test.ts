import { test } from "node:test";
import assert from "node:assert/strict";
import { cinespaceLut, convertPixel, decode, filmic, isProjectColor, resolveColor, srgbEncode, toRec709, type ColorSettings } from "./color.ts";

const near = (actual: readonly number[], expected: readonly number[], tolerance: number, message?: string) =>
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]!) <= tolerance, `${message ?? ""} [${i}] ${v} vs ${expected[i]}`));

test("matrices to linear Rec.709 match the ACES OCIO config's (Bradford D60 to D65)", () => {
  // ACEScg to Linear Rec.709 (sRGB), as the ACES studio config and colour-science give it.
  near(toRec709("acescg"), [1.70505, -0.62179, -0.08326, -0.13026, 1.1408, -0.01055, -0.024, -0.12897, 1.15297], 2e-5, "AP1");
  near(toRec709("aces2065"), [2.52169, -1.13413, -0.38756, -0.27648, 1.37272, -0.09624, -0.01538, -0.15298, 1.16835], 2e-5, "AP0");
  near(toRec709("lin_rec2020"), [1.66049, -0.58764, -0.07285, -0.12455, 1.1329, -0.00835, -0.01815, -0.10058, 1.11873], 2e-5, "Rec.2020");
  near(toRec709("lin_rec709"), [1, 0, 0, 0, 1, 0, 0, 0, 1], 1e-12, "identity");
});

test("log curves decode middle grey to 0.18", () => {
  assert.ok(Math.abs(decode("acescct", 0.4135884) - 0.18) < 1e-5);
  assert.ok(Math.abs(decode("logc3", 0.391007) - 0.18) < 1e-4);
  assert.ok(Math.abs(decode("acescct", 0.1) - (0.1 - 0.0729055341958355) / 10.5402377416545) < 1e-12, "the linear toe");
});

test("scene-linear values land on the expected sRGB code values", () => {
  const plan = { space: "lin_rec709", view: "standard", display: "srgb" } as const;
  const code = (v: number) => Math.round(convertPixel(plan, [v, v, v])[0] * 255);
  assert.deepEqual([0, 0.01, 0.18, 0.5, 1, 4].map(code), [0, 25, 118, 188, 255, 255]);
  // ACEScg middle grey is the same grey; a pure AP1 red leaves Rec.709 and is clipped there.
  near(convertPixel({ space: "acescg", view: "standard", display: "srgb" }, [0.18, 0.18, 0.18]), [0.4614, 0.4614, 0.4614], 2e-4);
  near(convertPixel({ space: "acescg", view: "standard", display: "srgb" }, [0.18, 0, 0]).map((v) => Math.round(v * 255)), [150, 0, 0], 0);
  // Rec.709 display: gamma 2.4.
  assert.ok(Math.abs(convertPixel({ space: "lin_rec709", view: "standard", display: "rec709" }, [0.18, 0.18, 0.18])[0] - 0.18 ** (1 / 2.4)) < 1e-12);
});

test("the filmic view rolls highlights off instead of clipping them", () => {
  assert.ok(Math.abs(filmic(0.18) - 0.1401) < 1e-3);
  assert.ok(filmic(1) < filmic(2) && filmic(2) < filmic(8) && filmic(8) < 1, "still rising above 1");
  assert.equal(filmic(-1), 0);
  assert.equal(srgbEncode(0), 0);
});

const settings = (over: Partial<ColorSettings> = {}): ColorSettings => ({
  "media.linearColorSpace": "lin_rec709",
  "media.colorView": "standard",
  "media.colorDisplay": "srgb",
  "media.projectColor": {},
  ...over,
});

test("the input space: the file's own, else the project's or the studio's for linear sources; display sources stay as they are", () => {
  assert.deepEqual(resolveColor({ override: null, project: null, sourceLinear: true, settings: settings() }), { space: "lin_rec709", view: "standard", display: "srgb" });
  assert.equal(resolveColor({ override: null, project: null, sourceLinear: false, settings: settings() }), null, "a JPEG or a video");
  assert.equal(resolveColor({ override: null, project: null, sourceLinear: true, settings: settings({ "media.linearColorSpace": "srgb" }) }), null, "conversion off");
  assert.equal(resolveColor({ override: "srgb", project: null, sourceLinear: true, settings: settings() }), null, "a file that says it is sRGB");
  assert.deepEqual(resolveColor({ override: "logc3", project: null, sourceLinear: false, settings: settings() }), { space: "logc3", view: "standard", display: "srgb" }, "a log video");
  const projects = settings({ "media.projectColor": { "7": { linearColorSpace: "acescg", colorView: "filmic" } }, "media.colorDisplay": "rec709" });
  assert.deepEqual(resolveColor({ override: null, project: 7, sourceLinear: true, settings: projects }), { space: "acescg", view: "filmic", display: "rec709" });
  assert.deepEqual(resolveColor({ override: null, project: 8, sourceLinear: true, settings: projects }), { space: "lin_rec709", view: "standard", display: "rec709" });
  assert.deepEqual(resolveColor({ override: "aces2065", project: 7, sourceLinear: true, settings: projects }), { space: "aces2065", view: "filmic", display: "rec709" }, "the file wins over the project");
});

test("project overrides are checked", () => {
  assert.equal(isProjectColor({}), true);
  assert.equal(isProjectColor({ "3": { linearColorSpace: "acescg" } }), true);
  assert.equal(isProjectColor({ "3": { linearColorSpace: "nope" } }), false);
  assert.equal(isProjectColor({ abc: {} }), false);
  assert.equal(isProjectColor({ "3": { other: "x" } }), false);
  assert.equal(isProjectColor([]), false);
});

test("the cinespace LUT has a shaper per channel and a cube, red fastest", () => {
  const lines = cinespaceLut({ space: "acescg", view: "standard", display: "srgb" }, 3).trimEnd().split("\n");
  assert.equal(lines[0], "CSPLUTV100");
  assert.equal(lines[1], "3D");
  const cube = lines.indexOf("3 3 3");
  assert.ok(cube > 0);
  assert.equal(lines.length - cube - 1, 27);
  // The second entry is the red axis' middle node: red only.
  const [r, g, b] = lines[cube + 2]!.split(" ").map(Number);
  assert.ok(r! > 0 && g === 0 && b === 0);
  // A log input gets an identity shaper.
  assert.ok(cinespaceLut({ space: "acescct", view: "standard", display: "srgb" }, 2).includes("\n2\n0 1\n0 1\n"));
});
