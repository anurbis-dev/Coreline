import { test } from "node:test";
import assert from "node:assert/strict";
import { editable, fieldsMode, listableFields, mergeFirstPage, parseShow, readShow, relatedTypes, ruleOf, sameRule, showParam, withoutStale, writeShow } from "./feed-rules.js";

/** A Storage stand-in. */
function memory() {
  const map = new Map();
  return { getItem: (/** @type {string} */ k) => map.get(k) ?? null, setItem: (/** @type {string} */ k, /** @type {string} */ v) => void map.set(k, v), removeItem: (/** @type {string} */ k) => void map.delete(k) };
}

/** @param {string} key @param {Partial<import("./schema.js").Field>} o */
const field = (key, o = {}) => /** @type {import("./schema.js").Field} */ ({ key, label: key, type: "text", builtin: false, required: false, filterable: false, unique: false, description: "", ...o });
/** @param {string} key @param {import("./schema.js").Field[]} fields */
const type = (key, fields) => /** @type {import("./schema.js").EntityType} */ ({ key, label: key, labelPlural: key, fields });

test("the quick filter shows all three kinds until a person chooses", () => {
  assert.deepEqual([...parseShow(null)], ["notes", "statuses", "changes"]);
  assert.deepEqual([...parseShow("statuses,notes")], ["statuses", "notes"]);
  assert.deepEqual([...parseShow("")], [], "nothing shown is a real choice");
  assert.deepEqual([...parseShow("bogus")], ["notes", "statuses", "changes"]);
  assert.equal(showParam(new Set(["changes", "notes"])), "notes,changes");
});

test("the quick filter is kept per person", () => {
  const storage = memory();
  writeShow(new Set(["notes"]), { storage, userId: 1 });
  assert.deepEqual([...readShow({ storage, userId: 1 })], ["notes"]);
  assert.deepEqual([...readShow({ storage, userId: 2 })], ["notes", "statuses", "changes"]);
});

test("a project rule replaces the studio rule, which replaces the default", () => {
  const def = { notes: true };
  const feeds = { types: { shot: { notes: false } }, projects: { 5: { shot: { lifecycle: true } } } };
  assert.deepEqual(ruleOf(feeds, def, "shot", 5), { rule: { lifecycle: true }, source: "project" });
  assert.deepEqual(ruleOf(feeds, def, "shot", 6), { rule: { notes: false }, source: "studio" });
  assert.deepEqual(ruleOf(feeds, def, "shot", null), { rule: { notes: false }, source: "studio" });
  assert.deepEqual(ruleOf(feeds, def, "asset", 5), { rule: def, source: "default" });
});

test("a rule lists only plain fields; related types are those linking to the type", () => {
  const shot = type("shot", [field("id", { builtin: true }), field("status", { type: "status" }), field("count", { computed: true }), field("due", { type: "date" })]);
  assert.deepEqual(listableFields(shot).map((f) => f.key), ["due"]);
  const task = type("task", [field("entity", { type: "entity", targets: ["shot", "asset"] }), field("upstream", { type: "multi_entity", targets: ["task"] })]);
  const note = type("note", [field("about", { type: "entity", targets: ["shot"] })]);
  const version = type("version", [field("shot", { type: "entity", settings: { targets: ["shot"] } })]);
  const timeLog = type("time_log", [field("task", { type: "entity", targets: ["task"] })]);
  const review = type("review", [field("log", { type: "entity", targets: ["time_log"] })]);
  const owner = type("person", [field("shot", { type: "entity", targets: ["shot"], builtin: true })]);
  // Two levels, as the server walks them: a time log of a shot's task is in the shot's feed; three levels are not.
  assert.deepEqual(relatedTypes([shot, task, note, version, timeLog, review, owner], "shot", "note").map((x) => x.key), ["task", "version", "time_log"]);
});

test("rules compare by what they show, and stale keys are dropped before a save", () => {
  assert.ok(sameRule({ notes: true, fields: [] }, { notes: true, lifecycle: false }));
  assert.ok(sameRule({}, { notes: true }), "notes show unless the rule says false, as on the server");
  assert.ok(!sameRule({}, { notes: false }));
  assert.ok(!sameRule({ fields: "all" }, { fields: [] }));
  assert.deepEqual(editable({ related: { "*": { statuses: true } } }).related["*"], { lifecycle: false, statuses: true, fields: [], cascades: false });
  assert.equal(fieldsMode({ fields: "all" }), "all");
  assert.equal(fieldsMode({ fields: ["a"] }), "chosen");
  assert.equal(fieldsMode({}), "none");
  const shot = type("shot", [field("due")]);
  const task = type("task", [field("assignees")]);
  assert.deepEqual(withoutStale({ fields: ["due", "gone"], related: { task: { fields: ["assignees", "old"] }, asset: {}, "*": { lifecycle: true } } }, [shot, task], "shot"), {
    fields: ["due"],
    related: { task: { fields: ["assignees"] }, "*": { lifecycle: true } },
  });
});

test("a fresh first page keeps the older pages shown only when it reaches them", () => {
  const ev = (/** @type {number[]} */ ...seqs) => seqs.map((seq) => ({ seq }));
  const shown = { events: ev(50, 40, 30, 20), nextBefore: 20 };
  // Two new events: the fresh page overlaps, the older pages and their cursor stay.
  assert.deepEqual(mergeFirstPage({ events: ev(60, 55, 50, 40), nextBefore: 40 }, shown), { events: ev(60, 55, 50, 40, 30, 20), nextBefore: 20 });
  // Just touching (everything newer than 50 read): still whole.
  assert.deepEqual(mergeFirstPage({ events: ev(70, 60), nextBefore: 51 }, shown), { events: ev(70, 60, 50, 40, 30, 20), nextBefore: 20 });
  // More new events than a page: a hole would open, so the fresh page replaces what was shown.
  const far = { events: ev(90, 80), nextBefore: 80 };
  assert.deepEqual(mergeFirstPage(far, shown), far);
  // The fresh page holds everything.
  const all = { events: ev(60, 50), nextBefore: null };
  assert.deepEqual(mergeFirstPage(all, shown), all);
});
