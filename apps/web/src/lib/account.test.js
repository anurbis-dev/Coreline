import { test } from "node:test";
import assert from "node:assert/strict";
import { deviceName, newPasswordError, passwordStateKey } from "./account.js";

test("password state", () => {
  assert.equal(passwordStateKey({ set: false, mustChange: false, changedAt: null }), "account.passwordNotSet");
  assert.equal(passwordStateKey({ set: true, mustChange: true, changedAt: null }), "account.passwordMustChange");
  assert.equal(passwordStateKey({ set: true, mustChange: false, changedAt: "2026-12-01T00:00:00Z" }), "account.passwordSet");
});

test("device names from a User-Agent", () => {
  const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
  assert.equal(deviceName(chrome), "Chrome · Windows");
  assert.equal(deviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1"), "Safari · iPhone");
  assert.equal(deviceName("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Electron/33.0 Safari/537.36"), "Coreline Deck · Windows");
  assert.equal(deviceName("Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36 Edg/131.0"), "Edge · Windows");
  assert.equal(deviceName("node"), "Script");
  assert.equal(deviceName("curl/8.0"), "curl/8.0");
  assert.equal(deviceName(null), null);
});

test("new password errors", () => {
  assert.equal(newPasswordError("too_short", "x", "x"), "account.ruleTooShort");
  assert.equal(newPasswordError("same_as_login", "ann", "ann"), "account.ruleSameAsLogin");
  assert.equal(newPasswordError(null, "long-enough-1", "long-enough-2"), "account.confirmMismatch");
  assert.equal(newPasswordError(null, "long-enough-1", "long-enough-1"), null);
});
