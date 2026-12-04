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
