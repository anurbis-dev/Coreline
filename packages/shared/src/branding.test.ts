import { test } from "node:test";
import assert from "node:assert/strict";
import { contrastRatio, DARK_TEXT, LIGHT_TEXT, MAX_BRAND_NAME, normalizeBrandName, normalizeColor, textColorOn } from "./branding.ts";

test("colours are normalized to #rrggbb or refused", () => {
  assert.equal(normalizeColor("#ABC"), "#aabbcc");
  assert.equal(normalizeColor(" #0284C7 "), "#0284c7");
  for (const bad of ["red", "#12345", "#1234567", "rgb(0,0,0)", "#ggg000", "", "#0284c7ff", 12, null, "url(x)"]) assert.equal(normalizeColor(bad), null, String(bad));
});

test("contrast follows WCAG and the text colour on an accent is the readable one", () => {
  assert.equal(Math.round(contrastRatio("#000000", "#ffffff")), 21);
  assert.equal(contrastRatio("#777777", "#777777"), 1);
  assert.equal(textColorOn("#0369a1"), LIGHT_TEXT);
  assert.equal(textColorOn("#0284c7"), DARK_TEXT);
  assert.equal(textColorOn("#000000"), LIGHT_TEXT);
  assert.equal(textColorOn("#ffeb3b"), DARK_TEXT);
  assert.equal(textColorOn("#ffffff"), DARK_TEXT);
  // Whatever the accent, the chosen text reaches at least 4.5:1 (AA for normal text) against it.
  for (let i = 0; i < 4096; i += 7) {
    const hex = `#${[i >> 8, (i >> 4) & 15, i & 15].map((n) => n.toString(16).repeat(2)).join("")}`;
    assert.ok(contrastRatio(hex, textColorOn(hex)) >= 4.5, hex);
  }
});

test("studio names are trimmed and checked", () => {
  assert.equal(normalizeBrandName("  Acme   Studio \n"), "Acme Studio");
  assert.equal(normalizeBrandName("   "), null);
  assert.throws(() => normalizeBrandName("a\u0007b"), /control/);
  assert.throws(() => normalizeBrandName("x".repeat(MAX_BRAND_NAME + 1)), /at most/);
  assert.equal(normalizeBrandName("x".repeat(MAX_BRAND_NAME)), "x".repeat(MAX_BRAND_NAME));
});
