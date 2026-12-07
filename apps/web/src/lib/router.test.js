import { test } from "node:test";
import assert from "node:assert/strict";
import { depthOf, matchPath, safeNext } from "./router.js";

test("matches paths with parameters", () => {
  assert.deepEqual(matchPath("/", "/"), {});
  assert.deepEqual(matchPath("/projects/:id", "/projects/12"), { id: "12" });
  assert.deepEqual(matchPath("/projects/:id", "/projects/a%20b/"), { id: "a b" });
  assert.equal(matchPath("/projects/:id", "/projects"), null);
  assert.equal(matchPath("/login", "/"), null);
});

test("returns only to same-origin paths after sign-in", () => {
  assert.equal(safeNext("/projects/1?tab=a"), "/projects/1?tab=a");
  assert.equal(safeNext(null), "/");
  assert.equal(safeNext("https://evil.example"), "/");
  assert.equal(safeNext("//evil.example"), "/");
  assert.equal(safeNext("/\\evil.example"), "/");
  assert.equal(safeNext("/a\\b"), "/");
  assert.equal(safeNext("/login?next=/x"), "/");
  assert.equal(safeNext("/password?next=/x"), "/", "the forced password page never returns to itself");
});

test("the depth behind a history entry comes from its state", () => {
  assert.equal(depthOf(null), 0, "an entry the app did not make: opened directly");
  assert.equal(depthOf({ ctDepth: 3 }), 3);
  assert.equal(depthOf({ ctDepth: -1 }), 0);
  assert.equal(depthOf({ ctDepth: "2" }), 0);
  assert.equal(depthOf({ other: 1 }), 0);
});
