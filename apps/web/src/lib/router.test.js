import { test } from "node:test";
import assert from "node:assert/strict";
import { matchPath, safeNext } from "./router.js";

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
});
