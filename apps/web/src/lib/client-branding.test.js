import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanBranding, NO_BRANDING } from "./client-branding.js";
import { logoFileProblem, MAX_LOGO_BYTES } from "./branding-form.js";

const LOGO = "/api/client/branding/logo/logo-0123456789abcdef0123456789abcdef.svg";

test("a branding body keeps only well-formed known values", () => {
  assert.deepEqual(cleanBranding({ name: " Acme ", color: "#112233", colorText: "#ffffff", logo: LOGO, extra: "x" }), { name: "Acme", color: "#112233", colorText: "#ffffff", logo: LOGO });
  assert.deepEqual(cleanBranding(null), NO_BRANDING);
  assert.deepEqual(cleanBranding({ name: "", color: "red", colorText: "#fff", logo: "https://evil.example/x.png" }), NO_BRANDING);
  // A colour without its text colour is not used: the page never guesses a text colour.
  assert.equal(cleanBranding({ color: "#112233" }).color, null);
  for (const logo of ["/api/client/branding/logo/../../x", "javascript:alert(1)", "//evil.example/logo-0123456789abcdef0123456789abcdef.png", `${LOGO}?x`]) assert.equal(cleanBranding({ logo }).logo, null, logo);
  assert.equal(cleanBranding({ name: "x".repeat(200) }).name?.length, 80);
});

test("a logo file is checked before it is sent", () => {
  assert.equal(logoFileProblem({ size: 10, type: "image/png" }), null);
  assert.equal(logoFileProblem({ size: 10, type: "image/svg+xml" }), null);
  assert.equal(logoFileProblem({ size: 10, type: "", name: "logo.SVG" }), null);
  assert.equal(logoFileProblem({ size: 10, type: "image/gif", name: "logo.gif" }), "branding.logoType");
  assert.equal(logoFileProblem({ size: 10, type: "", name: "logo.exe" }), "branding.logoType");
  assert.equal(logoFileProblem({ size: 0, type: "image/png" }), "branding.logoEmpty");
  assert.equal(logoFileProblem({ size: MAX_LOGO_BYTES + 1, type: "image/webp" }), "branding.logoTooLarge");
});
