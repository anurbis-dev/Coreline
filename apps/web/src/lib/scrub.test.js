import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubFraction, scrubFrame, scrubOf, scrubTile, touchIntent } from "./scrub.js";

const sprite = { url: "/api/media/1/scrub?exp=1&sig=x", frames: 60, columns: 10, rows: 6, tileWidth: 240, tileHeight: 135 };

test("the pointer's share of the width picks the frame, kept inside the clip", () => {
  assert.equal(scrubFrame(0, 120, 60), 0);
  assert.equal(scrubFrame(1.99, 120, 60), 0);
  assert.equal(scrubFrame(2, 120, 60), 1);
  assert.equal(scrubFrame(60, 120, 60), 30);
  assert.equal(scrubFrame(119.9, 120, 60), 59);
  assert.equal(scrubFrame(120, 120, 60), 59, "the right edge is the last frame");
  assert.equal(scrubFrame(-5, 120, 60), 0, "a pointer captured past the left edge stays on the first frame");
  assert.equal(scrubFrame(500, 120, 60), 59);
  assert.equal(scrubFrame(10, 0, 60), 0, "a box without width");
  assert.equal(scrubFrame(10, 100, 0), 0);
  assert.equal(scrubFrame(Number.NaN, 100, 10), 0);
  assert.equal(scrubFrame(50, 100, 1), 0, "a one-frame sprite");
  assert.equal(scrubFraction(0, 60), 0.5 / 60);
  assert.equal(scrubFraction(59, 60), 59.5 / 60);
  assert.equal(scrubFraction(99, 60), 59.5 / 60);
});

test("a sprite is used only when its layout is complete", () => {
  assert.deepEqual(scrubOf({ url: "/p", scrub: sprite }), sprite);
  assert.equal(scrubOf({ url: "/p" }), null);
  assert.equal(scrubOf(null), null);
  assert.equal(scrubOf({ processing: true }), null);
  assert.equal(scrubOf({ scrub: { ...sprite, url: "" } }), null);
  assert.equal(scrubOf({ scrub: { ...sprite, tileHeight: 0 } }), null);
  assert.equal(scrubOf({ scrub: { ...sprite, frames: 61 } }), null, "more frames than tiles");
  assert.equal(scrubOf({ scrub: { ...sprite, columns: 2.5 } }), null);
});

test("contain: the tile fills the poster's letterboxed area, at the frame's place in the sprite", () => {
  // A 16:9 tile in a 76x44 box: limited by width, 76 x 42.75, centred vertically.
  const t = scrubTile({ boxWidth: 76, boxHeight: 44, sprite, frame: 0 });
  const s = 76 / 240;
  assert.equal(t.left, 0);
  assert.equal(t.width, 76);
  assert.ok(Math.abs(t.top - (44 - 135 * s) / 2) < 1e-9);
  assert.ok(Math.abs(t.height - 135 * s) < 1e-9);
  assert.ok(Math.abs(t.backgroundWidth - 2400 * s) < 1e-9);
  assert.ok(Math.abs(t.backgroundHeight - 810 * s) < 1e-9);
  assert.equal(t.backgroundX, 0);
  assert.equal(t.backgroundY, 0);
  // Frame 23: column 3, row 2.
  const u = scrubTile({ boxWidth: 76, boxHeight: 44, sprite, frame: 23 });
  assert.ok(Math.abs(u.backgroundX - -3 * 240 * s) < 1e-9);
  assert.ok(Math.abs(u.backgroundY - -2 * 135 * s) < 1e-9);
  // A tall box: limited by height, centred sideways.
  const tall = scrubTile({ boxWidth: 100, boxHeight: 100, sprite: { ...sprite, tileWidth: 50, tileHeight: 100 }, frame: 0 });
  assert.deepEqual([tall.left, tall.top, tall.width, tall.height], [25, 0, 50, 100]);
});

test("cover: the tile is cropped to the box, never showing its neighbours", () => {
  // A 16:9 tile in a square box: limited by height, wider than the box.
  const t = scrubTile({ boxWidth: 100, boxHeight: 100, sprite, frame: 11, fit: "cover" });
  const s = 100 / 135;
  assert.deepEqual([t.left, t.top, t.width, t.height], [0, 0, 100, 100]);
  const drawnLeft = (100 - 240 * s) / 2;
  // Column 1, row 1, shifted by the crop.
  assert.ok(Math.abs(t.backgroundX - (drawnLeft - 240 * s)) < 1e-9);
  assert.ok(Math.abs(t.backgroundY - -135 * s) < 1e-9);
  // The visible part of the sprite stays inside tile column 1: [240s, 480s].
  assert.ok(-t.backgroundX >= 240 * s - 1e-9);
  assert.ok(-t.backgroundX + t.width <= 480 * s + 1e-9);
});

test("fill: the tile stretches to the box", () => {
  const t = scrubTile({ boxWidth: 120, boxHeight: 120, sprite, frame: 59, fit: "fill" });
  assert.deepEqual([t.left, t.top, t.width, t.height], [0, 0, 120, 120]);
  assert.equal(t.backgroundWidth, 1200);
  assert.equal(t.backgroundHeight, 720);
  assert.equal(t.backgroundX, -9 * 120);
  assert.equal(t.backgroundY, -5 * 120);
});

test("a touch drag scrubs when it goes sideways, scrolls when it goes up or down", () => {
  assert.equal(touchIntent(3, 2), "pending");
  assert.equal(touchIntent(12, 3), "scrub");
  assert.equal(touchIntent(-12, 5), "scrub");
  assert.equal(touchIntent(4, 10), "scroll");
  assert.equal(touchIntent(9, 9), "scroll", "a diagonal is left to the browser");
});
