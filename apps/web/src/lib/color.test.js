import { test } from "node:test";
import assert from "node:assert/strict";
import { hexToHsv, hsvToHex, isHex, luminance } from "./color.js";

test("hsv and hex convert both ways", () => {
  assert.equal(hsvToHex(0, 1, 1), "#ff0000");
  assert.equal(hsvToHex(120, 1, 1), "#00ff00");
  assert.equal(hsvToHex(240, 1, 1), "#0000ff");
  assert.equal(hsvToHex(0, 0, 1), "#ffffff");
  for (const hex of ["#38bdf8", "#0284c7", "#10b981", "#090a0f"]) {
    const { h, s, v } = hexToHsv(hex);
    assert.equal(hsvToHex(h, s, v), hex);
  }
});

test("isHex accepts only six-digit colors", () => {
  assert.ok(isHex("#AbCdEf"));
  assert.ok(!isHex("#abc"));
  assert.ok(!isHex("red"));
  assert.ok(!isHex(null));
});

test("luminance orders black, gray, white", () => {
  assert.equal(luminance("#000000"), 0);
  assert.ok(luminance("#808080") > 0.1 && luminance("#808080") < 0.5);
  assert.ok(Math.abs(luminance("#ffffff") - 1) < 1e-9);
});
