import { test } from "node:test";
import assert from "node:assert/strict";
import { LOGIN_PATTERN, MIN_PASSWORD_LENGTH, normalizeLogin, passwordProblem } from "./accounts.ts";

test("the password rule: minimum length, a maximum, and not the login", () => {
  assert.equal(passwordProblem("x".repeat(MIN_PASSWORD_LENGTH - 1), "ann"), "too_short");
  assert.equal(passwordProblem("x".repeat(MIN_PASSWORD_LENGTH), "ann"), null);
  assert.equal(passwordProblem("x".repeat(1001), "ann"), "too_long");
  assert.equal(passwordProblem("Supervisor", "supervisor"), "same_as_login");
  assert.equal(passwordProblem(" supervisor ", "supervisor"), "same_as_login");
  assert.equal(passwordProblem("supervisor", null), null);
});

test("logins", () => {
  assert.equal(normalizeLogin("  Ann.B "), "ann.b");
  assert.ok(LOGIN_PATTERN.test("ann.b-1_x"));
  assert.ok(!LOGIN_PATTERN.test("-ann"));
  assert.ok(!LOGIN_PATTERN.test("Ann"));
  assert.ok(!LOGIN_PATTERN.test("a".repeat(65)));
});

test("UI languages: English first, unknown values are null (ADR-0115)", async () => {
  const { UI_LANGUAGES, uiLanguageOf } = await import("./accounts.ts");
  assert.equal(UI_LANGUAGES[0], "en");
  assert.equal(uiLanguageOf("ru"), "ru");
  assert.equal(uiLanguageOf("en"), "en");
  assert.equal(uiLanguageOf("de"), null);
  assert.equal(uiLanguageOf("RU"), null);
  assert.equal(uiLanguageOf(null), null);
  assert.equal(uiLanguageOf(7), null);
});
