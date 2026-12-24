import { test } from "node:test";
import assert from "node:assert/strict";
import { atPointer, compatible, copySources, formulaErrors, formulaTargetError, editableAsForm, keyFromName, linkPaths, moved, relatedLinks, ruleFormulaProblems, ruleSummary, targetType, valueFor, valueMode, valueModes, writableFields } from "./automation.js";

/**
 * @param {string} key
 * @param {string} type
 * @param {Record<string, any>} [extra]
 */
const f = (key, type, extra = {}) => ({ key, label: key[0]?.toUpperCase() + key.slice(1), type, required: false, filterable: true, unique: false, builtin: false, description: "", ...extra });
const builtin = (/** @type {string} */ key, /** @type {string} */ type) => f(key, type, { builtin: true });
/**
 * @param {string} key
 * @param {any[]} fields
 */
const type = (key, fields) => ({ key, label: key, labelPlural: `${key}s`, projectScoped: true, description: "", core: false, projectDefault: true, searchable: true, displayField: null, fields });
const schema = /** @type {any} */ ({
  version: 1,
  statusLists: {},
  entityTypes: [
    type("sequence", [builtin("id", "number"), f("code", "text"), f("due", "date")]),
    type("shot", [builtin("id", "number"), builtin("project", "entity"), f("code", "text"), f("status", "status", { values: ["wtg", "fin"] }), f("due", "date"), f("sequence", "entity", { targets: ["sequence"] }), f("open", "number", { computed: true }), f("thumb", "image"), f("cost", "currency", { settings: { readOnly: true } })]),
    type("task", [builtin("id", "number"), f("name", "text"), f("status", "status", { values: ["wtg", "ip", "fin"] }), f("due", "date"), f("bid", "number"), f("entity", "entity", { targets: ["shot", "sequence"] }), f("assignees", "multi_entity", { targets: ["person"] }), f("owner", "entity", { targets: ["person"] })]),
    type("person", [builtin("id", "number"), f("name", "text")]),
  ],
});

test("related links: every link of another type that can point at the subject", () => {
  assert.deepEqual(
    relatedLinks(schema, "shot").map((o) => o.value),
    ["task.entity"],
  );
  assert.deepEqual(
    relatedLinks(schema, "sequence").map((o) => o.value),
    ["shot.sequence", "task.entity"],
  );
});

test("link paths follow single links up to three hops, with a type hint on each", () => {
  const paths = linkPaths(schema, "task").map((o) => o.value);
  assert.ok(paths.includes("entity:shot"));
  assert.ok(paths.includes("entity:shot.sequence:sequence"));
  assert.ok(paths.includes("entity:sequence"));
  assert.ok(paths.includes("owner:person"));
  assert.ok(!paths.some((p) => p.startsWith("assignees")), "a multi link is not a path");
});

test("writable fields leave out built-in, query and file fields", () => {
  assert.deepEqual(
    writableFields(schema.entityTypes[1]).map((/** @type {any} */ x) => x.key),
    ["code", "status", "due", "sequence"],
  );
});

test("copy sources match the target's type, on the subject and through links", () => {
  const due = schema.entityTypes[2].fields.find((/** @type {any} */ x) => x.key === "due");
  const sources = copySources(schema, "task", due).map((o) => o.value);
  assert.ok(sources.includes("due"));
  assert.ok(sources.includes("entity:shot.due"));
  assert.ok(sources.includes("entity:shot.sequence:sequence.due"));
  assert.ok(!sources.includes("name"));
  const status = schema.entityTypes[1].fields.find((/** @type {any} */ x) => x.key === "status");
  assert.ok(compatible(schema.entityTypes[2].fields.find((/** @type {any} */ x) => x.key === "status"), status), "statuses sharing keys");
  assert.ok(!compatible(due, status));
});

test("value modes", () => {
  assert.equal(valueMode(null), "clear");
  assert.equal(valueMode({ today: true }), "today");
  assert.equal(valueMode({ me: true }), "me");
  assert.equal(valueMode({ copy: "due", add: 2 }), "copy");
  assert.equal(valueMode("fin"), "value");
  assert.equal(valueMode({ type: "shot", id: 3 }), "value");
  const owner = schema.entityTypes[2].fields.find((/** @type {any} */ x) => x.key === "owner");
  assert.equal(valueMode({ formula: "cut_out - cut_in + 1" }), "formula");
  assert.deepEqual(valueModes(owner), ["value", "me", "copy", "clear"], "a formula gives no links");
  assert.deepEqual(valueModes(f("due", "date")), ["value", "today", "copy", "formula", "clear"]);
  assert.deepEqual(valueFor("formula"), { formula: "" });
  assert.deepEqual(valueFor("now"), { now: true });
  assert.deepEqual(valueFor("copy", "due"), { copy: "due" });
});

test("summary, targets, keys, order and what the form can show", () => {
  const rule = /** @type {any} */ ({
    type: "shot",
    definition: {
      projects: null,
      triggers: [{ on: "related", via: "task.entity", fields: ["status"] }],
      condition: { related: "task.entity", match: "all", where: { field: "status", op: "is", value: "fin" } },
      actions: [{ target: "self", set: { status: "fin" } }, { target: { related: "task.entity" }, compute: { bid: { add: 1 } } }],
    },
  });
  assert.equal(ruleSummary(schema, rule), "automation.whenRelatedFieldsChange → automation.ifCondition → automation.setOn → automation.setOn");
  assert.equal(targetType(schema, "task", { link: "entity:shot.sequence:sequence" }), "sequence");
  assert.equal(targetType(schema, "shot", { related: "task.entity" }), "task");
  assert.equal(targetType(schema, "shot", { link: "nope:x" }), null);
  assert.equal(keyFromName("Shot Final, when all tasks are!"), "shot_final_when_all_tasks_are");
  assert.equal(keyFromName("2 shots"), "shots");
  assert.deepEqual(moved(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.equal(moved(["a", "b"], "b", 1), null);
  assert.equal(editableAsForm(rule.definition), true);
  assert.equal(editableAsForm({ ...rule.definition, actions: [{ target: "self", compute: { tags: { append: ["x"] } } }] }), false);
  assert.equal(editableAsForm({ ...rule.definition, actions: [{ target: "parent", set: {} }] }), false, "a target the form cannot draw");
  assert.equal(editableAsForm({ ...rule.definition, actions: [{ set: {} }] }), false);
  assert.equal(editableAsForm({ ...rule.definition, triggers: [{ on: "related" }] }), false);
});

test("a condition reads as a sentence", async () => {
  const { conditionText, opKey } = await import("./automation.js");
  assert.equal(opKey("is_not_null"), "filter.op.isNotNull");
  const choices = (/** @type {any} */ field) => (field.key === "status" ? [{ key: "fin", label: "Final" }, { key: "omt", label: "Omitted" }] : []);
  const text = conditionText(
    schema,
    "shot",
    { and: [{ field: "status", op: "not_in", value: ["fin", "omt"] }, { related: "task.entity", match: "all", where: { field: "status", op: "is", value: "fin" } }, { or: [{ field: "sequence.code", op: "is_null" }, { field: "due", op: "in_last", value: { n: 7, unit: "day" } }] }] },
    choices,
  );
  assert.equal(
    text,
    "Status filter.op.notIn Final, Omitted" +
      "automation.and" +
      "filter.related.all · tasks (Entity): Status filter.op.is Final" +
      "automation.and" +
      "(Sequence → Code filter.op.isNull" + "automation.or" + "Due filter.op.inLast 7 day)",
  );
});

test("formula errors of a refused rule and the target type (ADR-0093, step 5)", () => {
  const problem = { at: "/actions/0/set/n/formula", message: "x", formula: { at: 4, length: 3, code: "formula.error.unknownField", params: { field: "abc" } } };
  assert.deepEqual(formulaErrors([{ at: "/condition", message: "y" }, problem, null]), [problem]);
  assert.deepEqual(formulaErrors(undefined), []);
  assert.equal(formulaTargetError("x", "number", f("n", "currency")), null);
  assert.deepEqual(formulaTargetError("code", "text", f("n", "number")), { at: 0, length: 4, code: "formula.error.targetType", params: { result: "text", type: "number" } });
  assert.equal(formulaTargetError("1", "text", f("s", "status")), null, "a key, checked by the server");
  const def = { actions: [{ target: "self", set: { "a/b": { formula: "1" } } }] };
  assert.deepEqual(atPointer(def, "/actions/0/set/a~1b"), { formula: "1" });
  assert.equal(atPointer(def, "/actions/3/set/x"), undefined);
});

test("the errors a rule's formula shows: the save's while unchanged, else the browser check's, else the target's (ADR-0093)", async () => {
  const { checkInBrowser } = await import("./formula-editor.js");
  const due = f("due", "date");
  const code = f("code", "text");
  const saved = { source: "\"x\"", list: [{ at: "/actions/0/set/status/formula", message: "m", formula: { at: 0, length: 3, code: "formula.error.unknownChoice", params: { value: "x" } } }] };
  const status = f("status", "status", { values: ["wtg", "fin"] });
  assert.deepEqual(ruleFormulaProblems('"x"', checkInBrowser(schema, "shot", null, '"x"'), status, saved), [saved.list[0]?.formula], "the server's error while the formula is the one saved");
  assert.deepEqual(ruleFormulaProblems('"y"', checkInBrowser(schema, "shot", null, '"y"'), status, saved), [], "edited: the server's error is dropped, the browser finds none");
  const broken = checkInBrowser(schema, "shot", null, "nope + 1");
  assert.equal(broken.ok, false);
  assert.deepEqual(ruleFormulaProblems("nope + 1", broken, due, undefined), broken.ok ? [] : broken.errors, "the browser check's errors, with their places");
  assert.deepEqual(
    ruleFormulaProblems("code", checkInBrowser(schema, "shot", null, "code"), due, undefined).map((e) => e.code),
    ["formula.error.targetType"],
    "text cannot be written into a date",
  );
  assert.deepEqual(ruleFormulaProblems("add_days(due, 2)", checkInBrowser(schema, "shot", null, "add_days(due, 2)"), due, undefined), []);
  assert.deepEqual(ruleFormulaProblems("code", checkInBrowser(schema, "shot", null, "code"), code, undefined), []);
});
