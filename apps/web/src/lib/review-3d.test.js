import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL_EXT_LOADERS } from "../vendor/sight/viewers/model3d.js";
import { MODEL3D_EXT } from "./review-store.js";
import { isUnsignedMedia, DEFAULT_V3D, MAX_MODELS, cacheLimitBytes, createModelPrefs, createReview3d, makeInspector, parseV3d } from "./review-3d.js";

test("the 3D look: stored values over Sight's defaults, wrong types and unknown keys dropped", () => {
  assert.deepEqual(parseV3d(null), { ...DEFAULT_V3D });
  assert.deepEqual(parseV3d("not json"), { ...DEFAULT_V3D });
  const v = parseV3d(JSON.stringify({ wireOn: true, camFov: "wide", shadeBase: "solid", explode: 3, evil: 1 }));
  assert.equal(v.wireOn, true);
  assert.equal(v.camFov, DEFAULT_V3D.camFov);
  assert.equal(v.shadeBase, "solid");
  assert.equal(v.explode, 1);
  assert.equal("evil" in v, false);
  assert.equal(parseV3d(JSON.stringify({ shadeBase: "chrome" })).shadeBase, "textured");
});

test("turns and saved views per file, kept for the most recently changed files", () => {
  let text = /** @type {string | null} */ (null);
  const prefs = createModelPrefs({ read: () => text, write: (s) => void (text = s) });
  assert.equal(prefs.turns("a@1"), 0);
  prefs.setTurns("a@1", 5);
  assert.equal(prefs.turns("a@1"), 1);
  prefs.setCam("a@1", 3, { p: [1, 2, 3], t: [0, 0, 0], turns: 1 });
  assert.deepEqual(prefs.cam("a@1", "3"), { p: [1, 2, 3], t: [0, 0, 0], turns: 1 });
  assert.equal(prefs.cam("a@2", 3), null, "another file of the same review starts fresh");
  // Nothing left for a file: its entry goes.
  prefs.setTurns("a@1", 0);
  prefs.setCam("a@1", 3, null);
  assert.deepEqual(JSON.parse(String(text)), {});
  for (let i = 0; i < MAX_MODELS + 5; i++) prefs.setTurns(`f@${i}`, 1);
  const kept = Object.keys(JSON.parse(String(text)));
  assert.equal(kept.length, MAX_MODELS);
  assert.equal(kept[0], "f@5");
  assert.equal(prefs.turns("f@0"), 0);
  // A broken value reads as empty.
  text = "[";
  assert.equal(prefs.turns("f@6"), 0);
});

test("the inspector lists meshes in the given order and boxes only the visible ones", () => {
  class Box3 {
    /** @type {string[]} */ in = [];
    /** @param {{ name: string }} o */
    expandByObject(o) {
      this.in.push(o.name);
      return this;
    }
    isEmpty() {
      return this.in.length === 0;
    }
  }
  const a = { name: "a", visible: true };
  const b = { name: "b", visible: false };
  const ins = makeInspector("r/1/f", [a, b], { Box3 });
  assert.deepEqual(ins.meshes.map((m) => m.c.name), ["a", "b"]);
  assert.deepEqual(/** @type {any} */ (ins.modelBox()).in, ["a"]);
  a.visible = false;
  assert.equal(ins.modelBox(), null);
});

test("the frame's hooks: store ties, the model cache key, the inspector, and clearing the 3D state", async () => {
  const file = { id: 42, urls: { original: "/api/media/42/original?exp=1&sig=x", thumb: "/t.webp" } };
  /** @type {any} */
  let host = null;
  const r3d = createReview3d({
    store: { mediaUrl: () => file.urls.original, file: () => file },
    annot: { isOn: () => false },
    t: () => undefined,
    createModel3d: (h) => ((host = h), { mountModel3d: () => ({}) }),
    meshOrder: (obj) => obj.meshes,
  });
  assert.equal(r3d.host, host);
  assert.equal(host.store.mediaUrl("r/1/f"), file.urls.original);
  assert.deepEqual(await host.store.model.companions("r/1/f"), []);
  assert.equal(host.store.model.resUrl("r/1/f", "tex.png"), "tex.png");
  assert.equal(host.assetById("r/1/f").mtime, "42");
  assert.equal(host.thumbSrc({ id: "r/1/f" }), "/t.webp");
  assert.ok(host.cacheLimitBytes() >= 64 * 1024 * 1024);
  const ins = host.makeInspector({ Box3: class {} }, null, null, { meshes: [{ visible: true }] }, null, "r/1/f");
  assert.equal(ins.aid, "r/1/f");
  assert.equal(ins.meshes.length, 1);
  let halted = 0;
  let disposed = 0;
  host.v3dCam = { halt: () => halted++ };
  host.v3dAnim = { a: { dispose: () => disposed++ } };
  host.camKeys.add("KeyW");
  host.clearLight3d();
  assert.deepEqual([halted, disposed, host.v3dCam, host.v3dAnim, host.camKeys.size], [1, 1, null, null, 0]);
  // No screen open: keys are not taken.
  assert.equal(r3d.onKey(/** @type {any} */ ({ code: "KeyF", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })), false);
});

test("the parsed-model budget stays between 64 and 512 MB", () => {
  const n = cacheLimitBytes();
  assert.ok(n >= 64 * 1024 * 1024 && n <= 512 * 1024 * 1024);
});

test("every extension the review screen opens in 3D is one Sight's viewer loads", () => {
  for (const ext of MODEL3D_EXT) assert.ok(MODEL_EXT_LOADERS.has(ext), ext);
});

test("a sibling a loader derives from the model's signed URL is told apart from the model itself", () => {
  assert.equal(isUnsignedMedia("http://h/api/media/7/original?exp=1&sig=abc"), false);
  assert.equal(isUnsignedMedia("http://h/api/media/7/tex.png"), true);
  assert.equal(isUnsignedMedia("http://h/api/media/7/textures/a.jpg?x=1"), true);
  assert.equal(isUnsignedMedia("blob:http://h/1234"), false);
  assert.equal(isUnsignedMedia("https://bucket.example.com/key?X-Amz-Signature=1"), false);
});
