// Tray icons drawn in code: transparent corners, the white mark, and a color per status.

import { test } from "node:test";
import assert from "node:assert/strict";
import { STATUS_COLORS, trayBitmap } from "./tray-icon.js";

/**
 * @param {Buffer} buf
 * @param {number} size
 * @param {number} x
 * @param {number} y
 */
const pixel = (buf, size, x, y) => {
  const i = (y * size + x) * 4;
  return { b: buf[i], g: buf[i + 1], r: buf[i + 2], a: buf[i + 3] };
};

test("each status has its own icon: transparent corners, status color, a white mark", () => {
  for (const size of [16, 32]) {
    /** @type {Set<string>} */
    const seen = new Set();
    for (const status of /** @type {const} */ (["online", "connecting", "offline", "signedOut"])) {
      const buf = trayBitmap(size, status);
      assert.equal(buf.length, size * size * 4);
      assert.equal(pixel(buf, size, 0, 0).a, 0, "a rounded corner is transparent");
      const [r, g, b] = STATUS_COLORS[status];
      // Left of the C, inside the square: the status color, opaque.
      const edge = pixel(buf, size, Math.round(size * 0.12), Math.round(size / 2));
      assert.deepEqual(edge, { r, g, b, a: 255 });
      // On the C's left stroke: white.
      const mark = pixel(buf, size, Math.floor(size * (8.7 / 32)), Math.floor(size / 2));
      assert.ok((mark.r ?? 0) > 200 && (mark.g ?? 0) > 200 && (mark.b ?? 0) > 200, JSON.stringify(mark));
      seen.add(buf.toString("base64"));
    }
    assert.equal(seen.size, 4);
  }
});
