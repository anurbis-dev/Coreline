// The QR encoder (ADR-0114). The golden matrices below were decoded back to their text with OpenCV's QR decoder
// (every version 1-10 and all eight masks were checked that way when the encoder was written).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { encodeQr, qrPath } from "./qr.js";

const digest = (/** @type {boolean[][]} */ m) => createHash("sha256").update(m.map((r) => r.map((b) => (b ? 1 : 0)).join("")).join("\n")).digest("hex");
const URI = "otpauth://totp/Coreline:ann?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Coreline&algorithm=SHA1&digits=6&period=30";

test("matrices match the decoder-checked golden ones", () => {
  assert.equal(digest(encodeQr("hi")), "81240590f3a630b03aa70a8aaf521ec30c4911af3307da27eeb2126afcb5b39a");
  assert.equal(digest(encodeQr(URI)), "1ec4524a85c80b749febae0aac265b5b8e490d49dd12629c538f67c0daf1649e");
});

test("the version grows with the text; too much text is refused", () => {
  assert.equal(encodeQr("hi").length, 21);
  assert.equal(encodeQr(URI).length, 45, "an otpauth URI fits version 7");
  assert.equal(encodeQr("y".repeat(213)).length, 57);
  assert.throws(() => encodeQr("y".repeat(214)), /too long/);
});

test("finder patterns sit in three corners and the dark module is set", () => {
  const m = encodeQr(URI);
  const n = m.length;
  for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    for (let i = 0; i < 7; i++) {
      assert.equal(m[y][x + i], true);
      assert.equal(m[y + 6][x + i], true);
      assert.equal(m[y + i][x], true);
    }
    assert.equal(m[y + 1][x + 1], false);
    assert.equal(m[y + 3][x + 3], true);
  }
  assert.equal(m[n - 8][8], true);
});

test("the SVG path covers exactly the dark modules, inside a quiet zone", () => {
  const m = encodeQr("hi");
  const { path, size } = qrPath(m);
  assert.equal(size, 29);
  const dark = m.flat().filter(Boolean).length;
  const covered = [...path.matchAll(/h(\d+)v1/g)].reduce((n, r) => n + Number(r[1]), 0);
  assert.equal(covered, dark);
  assert.match(path, /^M4 4h7v1h-7z/);
});
