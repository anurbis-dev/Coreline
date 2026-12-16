import { test } from "node:test";
import assert from "node:assert/strict";
import { TAB_ACTIVITY, TAB_FIELDS, defaultLayouts, fieldGroups, headerCandidates, linkTab, missingRequired, moveItem, moveSection, normalizeLayouts, placeField, withShared } from "./record-layout.js";

const field = (key, type = "text", builtin = false) => ({ key, type, builtin });
const type = { key: "shot", displayField: "code", fields: [field("id", "number", true), field("code"), field("status", "status"), field("sequence", "entity"), field("cut_in", "number"), field("description", "longtext")] };
const tasks = linkTab("task", "entity");

test("the header offers plain fields, not the name, status, long text or system fields", () => {
  assert.deepEqual(headerCandidates(type).map((f) => f.key), ["sequence", "cut_in"]);
});

test("the default view has activity, linking types and all fields", () => {
  const { views, active } = defaultLayouts(type, [tasks]);
  assert.equal(active, "default");
  assert.deepEqual(views[0].tabs, [TAB_ACTIVITY, tasks, TAB_FIELDS]);
  assert.deepEqual(views[0].headerFields, ["sequence", "cut_in"]);
});

test("a stored layout follows the schema", () => {
  const saved = {
    active: "mine",
    views: [
      { id: "default", name: null, headerFields: ["gone", "cut_in"], tabs: [TAB_ACTIVITY] },
      { id: "mine", name: "Mine", headerFields: ["sequence"], tabs: ["link:gone:x"] },
      { name: "no id" },
    ],
  };
  const out = normalizeLayouts(saved, type, [tasks]);
  assert.equal(out.active, "mine");
  assert.equal(out.views.length, 2);
  assert.deepEqual(out.views[0].headerFields, ["cut_in"]);
  // A new linking type appears in the default view.
  assert.deepEqual(out.views[0].tabs, [TAB_ACTIVITY, tasks]);
  // A view left with no tab gets the default's.
  assert.ok(out.views[1].tabs.length > 0);
});

test("damaged values fall back and a missing default comes back", () => {
  assert.equal(normalizeLayouts("x", type, []).active, "default");
  const out = normalizeLayouts({ active: "gone", views: [{ id: "a", name: "A", headerFields: [], tabs: [TAB_FIELDS] }] }, type, []);
  assert.equal(out.active, "default");
  assert.equal(out.views[0].id, "default");
});

test("items move by one place inside the list", () => {
  assert.deepEqual(moveItem(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moveItem(["a", "b", "c"], "b", 1), ["a", "c", "b"]);
  const list = ["a", "b"];
  assert.equal(moveItem(list, "a", -1), list);
  assert.equal(moveItem(list, "z", 1), list);
});

test("a shared layout fills the default view's header and tabs where it gives them (ADR-0069)", () => {
  const base = defaultLayouts(type, [tasks]);
  base.views.push({ id: "mine", name: "Mine", headerFields: ["cut_in"], tabs: [TAB_FIELDS] });
  const out = withShared(base, { headerFields: ["cut_in", "gone", "status"], tabs: ["link:gone:x", TAB_FIELDS, tasks] }, type, [tasks]);
  assert.deepEqual(out.views[0].headerFields, ["cut_in"]);
  assert.deepEqual(out.views[0].tabs, [TAB_FIELDS, tasks]);
  // Named views are the person's own.
  assert.deepEqual(out.views[1], base.views[1]);
  // A layout of sections only leaves the header and tabs alone; so does a tab list the page cannot show.
  const sectionsOnly = withShared(defaultLayouts(type, [tasks]), { sections: [], tabs: ["link:gone:x"] }, type, [tasks]);
  assert.deepEqual(sectionsOnly, defaultLayouts(type, [tasks]));
  assert.equal(withShared(base, null, type, [tasks]), base);
});

test("fields group by the shared sections, and the rest come last, folded", () => {
  const fields = type.fields.filter((f) => f.key !== "code");
  assert.deepEqual(fieldGroups(fields, null), [{ title: null, fields, collapsed: false, other: false }]);
  const groups = fieldGroups(fields, [
    { title: "Cut", fields: ["cut_in", "gone"] },
    { title: "Empty", fields: ["gone"] },
    { title: "Notes", fields: ["description", "cut_in"], collapsed: true },
  ]);
  assert.deepEqual(
    groups.map((g) => [g.title, g.fields.map((f) => f.key), g.collapsed, g.other]),
    [
      ["Cut", ["cut_in"], false, false],
      ["Notes", ["description"], true, false],
      [null, ["id", "status", "sequence"], true, true],
    ],
  );
  // Every field placed: no "other" group.
  assert.equal(fieldGroups([field("a")], [{ title: "A", fields: ["a"] }]).length, 1);
});

test("a form shows required fields its layout leaves out", () => {
  const fields = [{ ...field("code"), required: true }, field("cut_in"), { ...field("sequence", "entity"), required: true }];
  assert.deepEqual(missingRequired(fields, [{ title: null, fields: ["code"] }]).map((f) => f.key), ["sequence"]);
  assert.deepEqual(missingRequired(fields, undefined).map((f) => f.key), ["code", "sequence"]);
});

test("the section editor moves fields between sections and sections by one place", () => {
  const sections = [
    { title: "A", fields: ["a", "b"] },
    { title: "B", fields: ["c"] },
  ];
  assert.deepEqual(placeField(sections, "a", 1), [
    { title: "A", fields: ["b"] },
    { title: "B", fields: ["c", "a"] },
  ]);
  assert.deepEqual(placeField(sections, "c", -1)[1].fields, []);
  assert.deepEqual(moveSection(sections, 1, -1).map((s) => s.title), ["B", "A"]);
  assert.equal(moveSection(sections, 0, -1), sections);
  assert.equal(moveSection(sections, 1, 1), sections);
});
