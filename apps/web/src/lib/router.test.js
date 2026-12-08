import { test } from "node:test";
import assert from "node:assert/strict";
import { depthOf, matchPath, safeNext, scrollKeeper } from "./router.js";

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

/** A scroller as the keeper sees it: heights and a scroll position. */
function scroller(/** @type {number} */ scrollHeight) {
  const el = Object.assign(new EventTarget(), { scrollHeight, clientHeight: 500, scrollTop: 0 });
  return /** @type {HTMLElement & typeof el} */ (/** @type {unknown} */ (el));
}

test("the scroll position comes back once the content is tall enough, or complete", () => {
  const el = scroller(600);
  const keeper = scrollKeeper(el, 2000);
  assert.equal(keeper.restore(false), false, "too short for the position, more is coming");
  assert.equal(el.scrollTop, 0);
  el.scrollHeight = 3000;
  assert.equal(keeper.restore(false), true);
  assert.equal(el.scrollTop, 2000);
  assert.equal(keeper.restore(true), false, "applied once");

  const short = scroller(600);
  const done = scrollKeeper(short, 2000);
  assert.equal(done.restore(true), true, "nothing more is coming: the browser clamps it");
});

test("a new navigation, a scroll by the person or a new filter cancels the restore", () => {
  assert.equal(scrollKeeper(scroller(3000), null).restore(true), false);
  const el = scroller(3000);
  const moved = scrollKeeper(el, 2000);
  el.scrollTop = 40;
  el.dispatchEvent(new Event("scroll"));
  assert.equal(moved.restore(true), false);
  assert.equal(el.scrollTop, 40);
  const filtered = scrollKeeper(scroller(3000), 2000);
  filtered.cancel();
  assert.equal(filtered.restore(true), false);
});
