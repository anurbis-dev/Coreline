import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL_EXT_LOADERS } from "../vendor/sight/viewers/model3d.js";
import { MODEL3D_EXT } from "./review-store.js";
import { ARCHIVE_MODEL_EXT, isUnsignedMedia, mtlTextures, pickMainModel, pickMtl, DEFAULT_V3D, MAX_MODELS, cacheLimitBytes, createModelPrefs, createReview3d, makeInspector, parseV3d } from "./review-3d.js";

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
  // .zip is an archive of them (its main model is one of these; ADR-0040).
  for (const ext of MODEL3D_EXT) if (ext !== ".zip") assert.ok(MODEL_EXT_LOADERS.has(ext), ext);
  for (const ext of ARCHIVE_MODEL_EXT) assert.ok(MODEL_EXT_LOADERS.has(ext), ext);
});

test("a sibling a loader derives from the model's signed URL is told apart from the model itself", () => {
  assert.equal(isUnsignedMedia("http://h/api/media/7/original?exp=1&sig=abc"), false);
  assert.equal(isUnsignedMedia("http://h/api/media/7/tex.png"), true);
  assert.equal(isUnsignedMedia("http://h/api/media/7/textures/a.jpg?x=1"), true);
  assert.equal(isUnsignedMedia("blob:http://h/1234"), false);
  assert.equal(isUnsignedMedia("https://bucket.example.com/key?X-Amz-Signature=1"), false);
});

test("an archive opens with its main model: the best format, the shallowest, the one named like the archive", () => {
  const m = (/** @type {string[]} */ ...paths) => paths.map((path) => ({ path, size: 1 }));
  assert.equal(pickMainModel(m("car/textures/a.png", "car/car.obj", "car/car.mtl", "car/car.fbx"), "car.zip"), "car/car.fbx");
  assert.equal(pickMainModel(m("lod/car.gltf", "car.gltf", "other.gltf"), "car.zip"), "car.gltf");
  assert.equal(pickMainModel(m("a.gltf", "car.gltf"), "Car.zip"), "car.gltf");
  assert.equal(pickMainModel(m("__MACOSX/car.glb", "x/car.obj"), "car.zip"), "x/car.obj");
  assert.equal(pickMainModel(m("readme.txt", "a.png"), "car.zip"), null);
});

test("an OBJ's .mtl and the textures it names", () => {
  const m = (/** @type {string[]} */ ...paths) => paths.map((path) => ({ path, size: 1 }));
  assert.equal(pickMtl(m("a/car.obj", "a/CAR.mtl", "b/other.mtl"), "a/car.obj"), "a/CAR.mtl");
  assert.equal(pickMtl(m("a/car.obj", "b/any.mtl"), "a/car.obj"), "b/any.mtl");
  assert.equal(pickMtl(m("a/car.obj", "b/one.mtl", "b/two.mtl"), "a/car.obj"), null);
  assert.deepEqual(mtlTextures("map_Kd -clamp on -imfchan r -o 0 0 a.png\nnorm -bm 1 n.png"), [
    { slot: "map", file: "a.png" },
    { slot: "normalMap", file: "n.png" },
  ]);
  const mtl = ["newmtl paint", "Kd 1 1 1", "map_Kd -s 1 1 1 tex\\paint color.png", "map_Bump -bm 0.5 C:\\work\\bump.png", "bump other.png", "map_d alpha.png"].join("\r\n");
  assert.deepEqual(mtlTextures(mtl), [
    { slot: "map", file: "tex/paint color.png" },
    { slot: "bumpMap", file: "bump.png" },
    { slot: "alphaMap", file: "alpha.png" },
  ]);
});

test("in an archive, the page's own blob: and data: URLs pass unchanged (a GLB's embedded textures)", () => {
  const r3d = createReview3d({
    store: { mediaUrl: () => "", file: () => ({ id: 1, urls: { zip: "/api/media/1/zip/9/s/" } }) },
    annot: {},
    t: () => undefined,
    createModel3d: () => ({}),
    meshOrder: () => [],
  });
  r3d.setArchive("r/1/f", { main: "car.glb", members: [{ path: "car.glb", size: 1 }] });
  const model = r3d.host.store.model;
  assert.equal(model.resUrl("r/1/f", "blob:http://h/0b1c"), "blob:http://h/0b1c");
  assert.equal(model.resUrl("r/1/f", "data:image/png;base64,AA=="), "data:image/png;base64,AA==");
  assert.equal(r3d.host.store.mediaUrl("r/1/f"), "/api/media/1/zip/9/s/car.glb");
  assert.equal(r3d.host.store.mediaUrl("r/1/f#zip:a/../../x/b c.png"), "/api/media/1/zip/9/s/a/x/b%20c.png");
  assert.equal(model.nameUrl("r/1/f", "Tex.png"), "/api/media/1/zip/9/s/Tex.png");
});

test("a 3D view through the frame (ADR-0102): read, set and captured from the viewer's binding, prefs where asked", async () => {
  /** @type {Record<string, string>} */
  const kept = {};
  /** @type {any[]} */
  const bound = [];
  /** @type {any} */
  let host = null;
  const r3d = createReview3d({
    store: { mediaUrl: () => "/m", file: () => ({ id: 1, urls: {} }) },
    annot: { isOn: () => false, bind: (/** @type {any} */ b) => bound.push(b), explodeChanged: () => {} },
    t: () => undefined,
    createModel3d: (h) => ((host = h), { mountModel3d: () => ({ destroy() {} }) }),
    meshOrder: (obj) => obj.meshes,
    prefs: { read: (k) => kept[k] ?? null, write: (k, v) => void (kept[k] = v) },
  });
  assert.equal(r3d.view(), null, "no model yet");
  assert.equal(r3d.goToView({ cam: { p: [0, 0, 1], t: [0, 0, 0] } }), false);
  const ready = r3d.whenReady("a1");
  let cam = { p: [1, 2, 3], t: [0, 0, 0], fov: 50, turns: 0 };
  /** @type {number[]} */
  let hidden = [2];
  /** @type {any} */
  let anim = null;
  const canvas = { width: 10, height: 5 };
  const binding = {
    aid: "a1",
    getCam: () => cam,
    setCam: (/** @type {any} */ c) => void (cam = c),
    getHidden: () => hidden,
    setHidden: (/** @type {number[]} */ l) => void (hidden = l),
    getAnim: () => anim,
    setAnim: (/** @type {any} */ a) => void (anim = a),
    capture: () => canvas,
  };
  // The viewer binds the frame's annotator; the binding reaches the real one and the frame keeps it.
  host.annot.bind(binding);
  assert.equal(bound[0], binding);
  assert.equal(await ready, binding);
  assert.deepEqual(r3d.view(), { cam, hidden: [2], explode: 0 });
  assert.equal(r3d.goToView({ cam: { p: [0, 0, 9], t: [0, 1, 0], fov: 40, turns: 1 }, hidden: [0, 1], explode: 0.5, anim: { clip: 1, t: 2 } }), true);
  assert.deepEqual([cam, hidden, anim, host.v3d().explode], [{ p: [0, 0, 9], t: [0, 1, 0], fov: 40, turns: 1 }, [0, 1], { clip: 1, t: 2 }, 0.5]);
  assert.deepEqual(r3d.view(), { cam, hidden: [0, 1], explode: 0.5, anim: { clip: 1, t: 2 } });
  assert.equal(r3d.capture(), canvas);
  // The explode a view shows is not saved as this device's look; the look goes to the prefs given.
  assert.equal(kept["coreline-review-v3d"], undefined);
  host.saveV3D();
  assert.ok(kept["coreline-review-v3d"]);
});
