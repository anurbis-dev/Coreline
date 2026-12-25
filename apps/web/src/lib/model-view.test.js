import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanView, DESKTOP_MODEL_LIMIT, drawingsAtView, MAX_VIEW_HIDDEN, modelLimit, PHONE_MODEL_LIMIT, viewOfDrawing, viewParam, viewToParam } from "./model-view.js";
import "../vendor/sight/review-core.js";

const VIEW = { cam: { p: [1.5, 2, 3.25], t: [0, 0.5, 0], fov: 45, turns: 1 }, hidden: [3, 1, 3], explode: 0.25, anim: { clip: 0, t: 1.2 } };

test("a view is kept in the server's form (clients/feedback.ts modelView)", () => {
  assert.deepEqual(cleanView(VIEW), { cam: { p: [1.5, 2, 3.25], t: [0, 0.5, 0], fov: 45, turns: 1 }, hidden: [1, 3], explode: 0.25, anim: { clip: 0, t: 1.2 } });
  assert.deepEqual(cleanView({ cam: { p: [0, 0, 1], t: [0, 0, 0] } }), { cam: { p: [0, 0, 1], t: [0, 0, 0], fov: 50, turns: 0 } });
  for (const bad of [null, [], { cam: { p: [0, 0], t: [0, 0, 0] } }, { cam: { p: [0, 0, 1], t: [0, 0, 0], fov: 200 } }, { cam: { p: [0, 0, 1], t: [0, 0, 0], turns: 4 } }, { cam: { p: [0, 0, NaN], t: [0, 0, 0] } }]) {
    assert.equal(cleanView(bad), null, JSON.stringify(bad));
  }
  // A part the server would refuse is dropped, so the note still carries the camera.
  const long = cleanView({ cam: VIEW.cam, hidden: Array.from({ length: MAX_VIEW_HIDDEN + 1 }, (_, i) => i), explode: 7, anim: { clip: -1, t: 0 } });
  assert.deepEqual(long, { cam: VIEW.cam });
});

test("the review screen's view parameter goes there and back, and refuses anything else", () => {
  const view = /** @type {any} */ (cleanView(VIEW));
  const param = viewToParam(view);
  assert.match(param, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(viewParam(`?view=${param}`), view);
  assert.deepEqual(viewParam(`?t=1&view=${param}&x=2`), view);
  assert.equal(viewParam(""), null);
  assert.equal(viewParam("?view=%3Cscript%3E"), null);
  assert.equal(viewParam(`?view=${viewToParam(/** @type {any} */ ({ cam: { p: [0], t: [0, 0, 0] } }))}`), null);
  assert.equal(viewParam("?view=bm90IGpzb24"), null, "not JSON");
});

test("a phone opens smaller models than a computer; a narrow desktop window is not a phone", () => {
  const media = (/** @type {Record<string, boolean>} */ m) => ({ matchMedia: (/** @type {string} */ q) => ({ matches: !!m[q] }) });
  assert.deepEqual(modelLimit(media({ "(pointer: coarse)": true })), { bytes: PHONE_MODEL_LIMIT, phone: true });
  assert.deepEqual(modelLimit(media({ "(pointer: coarse)": true, "(any-pointer: fine)": true })), { bytes: DESKTOP_MODEL_LIMIT, phone: false });
  assert.deepEqual(modelLimit(media({})), { bytes: DESKTOP_MODEL_LIMIT, phone: false });
  assert.deepEqual(modelLimit({}), { bytes: DESKTOP_MODEL_LIMIT, phone: false });
});

test("the drawings on screen are those made at this camera, meshes and pose", () => {
  const cam = { p: [0, 0, 10], t: [0, 0, 0], fov: 50, turns: 0 };
  const at = (/** @type {any} */ ctx) => ({ id: JSON.stringify(ctx), kind: "shape", data: { ctx } });
  const here = at({ vk: "a", cam });
  const near = at({ vk: "b", cam: { ...cam, p: [0, 0, 10.01] } });
  const away = at({ vk: "c", cam: { ...cam, p: [0, 5, 10] } });
  const hiddenOther = at({ vk: "d", cam, hidden: [1] });
  const posed = at({ vk: "e", cam, anim: { clip: 0, t: 2 } });
  const plain = at(null);
  const items = [here, near, away, hiddenOther, posed, plain];
  assert.deepEqual(drawingsAtView(items, { cam, hidden: [], anim: { clip: 0, t: 1 } }), [here, near]);
  assert.deepEqual(drawingsAtView(items, { cam, anim: { clip: 0, t: 2 } }), [here, near, hiddenOther, posed], "no hidden list known: any matches");
  assert.deepEqual(drawingsAtView(items, null), []);
  assert.deepEqual(viewOfDrawing(hiddenOther), { cam, hidden: [1] });
  assert.equal(viewOfDrawing(plain), null);
});
