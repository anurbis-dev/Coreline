import { test } from "node:test";
import assert from "node:assert/strict";
import { RECENT_CAP, applyMark, cleanMarks, isFavourite, searchSuggestions, switcherGroups } from "./marks.js";

/** @param {string} type @param {number} id @param {string} at @param {string | null} [display] */
const m = (type, id, at, display = `${type} ${id}`) => ({ type, id, display, project: null, at });

test("cleanMarks keeps well-formed entries and the recent cap", () => {
  assert.equal(cleanMarks(null), null);
  assert.equal(cleanMarks({ favourites: [] }), null);
  const many = Array.from({ length: RECENT_CAP + 3 }, (_, i) => m("task", i + 1, `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`));
  const clean = cleanMarks({ favourites: [m("task", 1, "x"), { type: 3 }, null], recents: many });
  assert.deepEqual(clean?.favourites, [m("task", 1, "x")]);
  assert.equal(clean?.recents.length, RECENT_CAP);
});

test("applyMark: favourites by key, newest first; removes; recents by time, capped", () => {
  let marks = { favourites: [m("project", 1, "a")], recents: [m("task", 1, "2026-01-02"), m("task", 2, "2026-01-01")] };
  marks = applyMark(marks, { t: "personal", kind: "favourites", op: "upsert", item: m("task", 9, "b") });
  assert.deepEqual(marks.favourites.map((x) => x.id), [9, 1]);
  marks = applyMark(marks, { t: "personal", kind: "favourites", op: "upsert", item: m("task", 9, "c", "renamed") });
  assert.deepEqual(marks.favourites.map((x) => x.display), ["renamed", "project 1"], "the same record once");
  assert.ok(isFavourite(marks, "task", 9) && !isFavourite(marks, "task", 1));
  marks = applyMark(marks, { t: "personal", kind: "favourites", op: "remove", type: "task", id: 9 });
  assert.deepEqual(marks.favourites.map((x) => x.id), [1]);

  marks = applyMark(marks, { t: "personal", kind: "recents", op: "upsert", item: m("task", 2, "2026-01-03") });
  assert.deepEqual(marks.recents.map((x) => x.id), [2, 1], "opened again: to the top");
  marks = applyMark(marks, { t: "personal", kind: "recents", op: "upsert", item: m("task", 3, "2026-01-02T12:00:00Z") });
  assert.deepEqual(marks.recents.map((x) => x.id), [2, 3, 1], "a late message goes where its time puts it");
  let full = { favourites: [], recents: Array.from({ length: RECENT_CAP }, (_, i) => m("task", 100 + i, `2025-12-${String(30 - (i % 28)).padStart(2, "0")}`)) };
  full = applyMark(full, { t: "personal", kind: "recents", op: "upsert", item: m("shot", 1, "2026-02-01") });
  assert.equal(full.recents.length, RECENT_CAP);
  assert.equal(full.recents[0]?.type, "shot");
  assert.equal(applyMark(marks, /** @type {any} */ ({ t: "personal", kind: "recents", op: "upsert", item: { type: 1 } })), marks, "malformed: unchanged");
});

test("switcherGroups: starred by name, then recent not starred, then the rest by name", () => {
  const projects = [
    { id: 1, display: "Northern Lights" },
    { id: 2, display: "Arctic" },
    { id: 3, display: "Polar Express Ad" },
    { id: 4, display: "Zephyr" },
  ];
  const marks = {
    favourites: [m("project", 4, "b"), m("project", 1, "a"), m("task", 2, "c"), m("project", 99, "d")],
    recents: [m("project", 1, "z"), m("project", 3, "y"), m("task", 7, "x"), m("project", 98, "w")],
  };
  const g = switcherGroups(projects, marks, 5);
  assert.deepEqual(g.favourites.map((p) => p.id), [1, 4], "a task with a project's id is not a starred project; a hidden project is left out");
  assert.deepEqual(g.recent.map((p) => p.id), [3]);
  assert.deepEqual(g.others.map((p) => p.id), [2]);
  assert.deepEqual(switcherGroups(projects, null, 5).others.map((p) => p.id), [2, 1, 3, 4]);
});

test("searchSuggestions: favourites by type then name, recent without the starred ones, unknown types left out", () => {
  const marks = {
    favourites: [m("task", 1, "a", "zeta"), m("shot", 2, "b", "sh010"), m("task", 3, "c", "alpha"), m("gone", 1, "d")],
    recents: [m("task", 3, "e"), m("asset", 5, "f", null), m("gone", 2, "g"), m("shot", 6, "h", "sh020")],
  };
  const labels = /** @type {Record<string, string>} */ ({ task: "Task", shot: "Shot", asset: "Asset" });
  const s = searchSuggestions(marks, (k) => labels[k] ?? null, 8);
  assert.deepEqual(s.favourites.map((x) => `${x.typeLabel}:${x.label}`), ["Shot:sh010", "Task:alpha", "Task:zeta"]);
  assert.deepEqual(s.recent.map((x) => `${x.typeLabel}:${x.label}`), ["Asset:#5", "Shot:sh020"]);
  const few = searchSuggestions(marks, (k) => labels[k] ?? null, 1);
  assert.deepEqual([few.favourites.length, few.recent.length], [1, 1]);
  assert.deepEqual(searchSuggestions(null, () => "X", 8), { favourites: [], recent: [] });
});
