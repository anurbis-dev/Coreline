import { test } from "node:test";
import assert from "node:assert/strict";
import { addRecent, cleanRecent, landingType, moveRow, navOfRows, navRows, projectTabs, RECENT_LIMIT, switcherProjects } from "./project-nav.js";

const type = (/** @type {string} */ key, /** @type {string} */ labelPlural, extra = {}) => ({ key, labelPlural, projectScoped: true, ...extra });
const types = [
  type("asset", "Assets"),
  type("note", "Notes"),
  type("shot", "Shots"),
  type("task", "Tasks"),
  type("time_log", "Time Logs", { enabled: false }),
  type("published_file", "Published Files"),
  { key: "person", labelPlural: "People", projectScoped: false },
];
const keys = (/** @type {{ key: string }[]} */ list) => list.map((x) => x.key);

test("tabs follow the setting; other enabled project types go under More, by name", () => {
  const { tabs, more } = projectTabs(types, { tabs: ["shot", "asset", "task", "version", "time_log"] });
  // "version" is not in this schema and "time_log" is switched off in the project: both are skipped.
  assert.deepEqual(keys(tabs), ["shot", "asset", "task"]);
  assert.deepEqual(keys(more), ["note", "published_file"]);
});

test("without a usable setting every enabled project type is a tab, by name", () => {
  for (const nav of [null, undefined, { tabs: [] }, { tabs: ["nothing_here"] }]) {
    const { tabs, more } = projectTabs(types, nav);
    assert.deepEqual(keys(tabs), ["asset", "note", "published_file", "shot", "task"]);
    assert.deepEqual(more, []);
  }
});

test("entering a project opens its first tab", () => {
  assert.equal(landingType(types, { tabs: ["shot", "asset"] }), "shot");
  assert.equal(landingType(types, null), "asset");
  assert.equal(landingType([], null), null);
});

test("recent projects: most recent first, no repeats, a limit, damaged values dropped", () => {
  assert.deepEqual(addRecent(null, 3), [3]);
  assert.deepEqual(addRecent([1, 2, 3], 3), [3, 1, 2]);
  assert.deepEqual(addRecent(["x", -1, 2.5, 4], 1), [1, 4]);
  assert.equal(addRecent([1, 2, 3, 4, 5, 6, 7], 9).length, RECENT_LIMIT);
  // Reading keeps all of them, the last one too.
  assert.deepEqual(cleanRecent([5, 4, 3, 2, 1]), [5, 4, 3, 2, 1]);
  assert.deepEqual(cleanRecent([2, 2, "x", 0]), [2]);
  assert.deepEqual(cleanRecent({}), []);
});

test("the switcher lists recent projects first, then the rest by name", () => {
  const projects = [
    { id: 1, display: "Northern Lights" },
    { id: 2, display: "Arctic" },
    { id: 3, display: "Polar Express Ad" },
  ];
  const { recent, others } = switcherProjects(projects, [3, 99]);
  assert.deepEqual(recent.map((p) => p.id), [3]);
  assert.deepEqual(others.map((p) => p.id), [2, 1]);
});

test("the editor lists tabs in order, then the other project types by name; moving and saving rows", () => {
  const rows = navRows(types, { tabs: ["shot", "gone", "task"] });
  assert.deepEqual(
    rows.map((r) => [r.key, r.inBar]),
    [["shot", true], ["task", true], ["asset", false], ["note", false], ["published_file", false], ["time_log", false]],
  );
  assert.deepEqual(navOfRows(moveRow(rows, 1, -1)), { tabs: ["task", "shot"] });
  assert.equal(moveRow(rows, 0, -1), rows);
  assert.equal(moveRow(rows, rows.length - 1, 1), rows);
  const on = rows.map((r) => (r.key === "note" ? { ...r, inBar: true } : r));
  assert.deepEqual(navOfRows(on), { tabs: ["shot", "task", "note"] });
});
