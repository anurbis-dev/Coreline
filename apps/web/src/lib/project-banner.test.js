import { test } from "node:test";
import assert from "node:assert/strict";
import { BANNER_KEY, bannerColumn, bannerField, bannerOf, canChangeBanner, isOverviewPath, projectDates } from "./project-banner.js";

/** @param {object[]} fields */
const schema = (fields) => /** @type {any} */ ({ version: 1, statusLists: {}, entityTypes: [{ key: "project", fields }] });

test("the banner field is the project type's image or file field keyed banner, as the reader sees it", () => {
  assert.equal(bannerField(schema([{ key: "banner", type: "image" }]))?.key, "banner");
  assert.equal(bannerField(schema([{ key: "banner", type: "file" }]))?.key, "banner");
  assert.equal(bannerField(schema([{ key: "banner", type: "text" }])), null);
  assert.equal(bannerField(schema([{ key: "thumbnail", type: "image" }])), null);
  assert.equal(canChangeBanner(/** @type {any} */ ({ key: "banner", type: "image" })), true);
  assert.equal(canChangeBanner(/** @type {any} */ ({ key: "banner", type: "image", editable: false })), false);
  assert.equal(canChangeBanner(null), false);
  assert.deepEqual(bannerColumn(), { key: BANNER_KEY, picture: { field: "banner", large: true } });
});

test("a banner is a picture or a file being processed; a colour is kept only as #rrggbb", () => {
  const rec = (/** @type {unknown} */ b) => /** @type {any} */ ({ columns: { [BANNER_KEY]: b } });
  assert.equal(bannerOf(rec(null)), null);
  assert.equal(bannerOf(rec({ file: 1 })), null);
  assert.equal(bannerOf(null), null);
  assert.deepEqual(bannerOf(rec({ url: "/a", color: "#aabbcc" })), { url: "/a", color: "#aabbcc" });
  assert.equal(bannerOf(rec({ url: "/a", color: "red;background:url(x)" }))?.color, undefined);
  assert.equal(bannerOf(rec({ processing: true }))?.processing, true);
});

test("the overview and its dashboards keep the bar plain; every other project page is tinted", () => {
  assert.equal(isOverviewPath("/projects/7", 7), true);
  assert.equal(isOverviewPath("/projects/7/dashboards/3", 7), true);
  assert.equal(isOverviewPath("/projects/7/shot", 7), false);
  assert.equal(isOverviewPath("/projects/70", 7), false);
});

test("dates under the name: start – end, either alone, or nothing", () => {
  const s = schema([
    { key: "start", type: "date" },
    { key: "end", type: "date" },
  ]);
  const text = (/** @type {any} */ _f, /** @type {unknown} */ v) => String(v);
  const r = (/** @type {Record<string, unknown>} */ fields) => /** @type {any} */ ({ fields });
  assert.equal(projectDates(s, r({ start: "2026-01-01", end: "2026-06-30" }), text), "2026-01-01 – 2026-06-30");
  assert.equal(projectDates(s, r({ start: "2026-01-01" }), text), "2026-01-01");
  assert.equal(projectDates(s, r({ end: "2026-06-30" }), text), "– 2026-06-30");
  assert.equal(projectDates(s, r({}), text), "");
  assert.equal(projectDates(schema([{ key: "start", type: "text" }]), r({ start: "soon" }), text), "", "only date fields");
});
