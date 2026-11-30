import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRules as serverCheckRules } from "../../../server/src/auth/permissions.ts";
import { RELATIVE_DATE_OPS } from "../../../../packages/shared/src/filter/types.ts";
import { checkRules, fromModel, newModel, normalizeFields, parseRules, RuleError, setEvery, setFieldFlag, summarizeRule, toModel, usesOps, validateModels } from "./rules.js";

const KEYS = ["name", "status", "cost"];

test("field lists: editable implies visible, keys stay unique and ordered, all stays all", () => {
  assert.deepEqual(normalizeFields({ view: ["name", "name"], edit: ["status"] }), { view: ["name", "status"], edit: ["status"] });
  assert.deepEqual(normalizeFields({ view: "all", edit: ["status", "status"] }), { view: "all", edit: ["status"] });
  assert.deepEqual(normalizeFields({ view: ["name"], edit: "all" }), { view: ["name"], edit: "all" });
  const lists = { view: ["name"], edit: [] };
  const edited = setFieldFlag(lists, "status", "edit", true);
  assert.deepEqual(edited, { view: ["name", "status"], edit: ["status"] }, "checking edit checks view");
  assert.deepEqual(setFieldFlag(edited, "status", "view", false), { view: ["name"], edit: [] }, "unchecking view unchecks edit");
  assert.deepEqual(setFieldFlag(edited, "status", "edit", false), { view: ["name", "status"], edit: [] });
  assert.deepEqual(setFieldFlag(edited, "cost", "view", true), { view: ["name", "status", "cost"], edit: ["status"] });
  assert.deepEqual(setFieldFlag({ view: "all", edit: [] }, "cost", "edit", true), { view: "all", edit: ["cost"] }, "an explicit edit list under all visible fields");
  assert.deepEqual(setFieldFlag({ view: ["name"], edit: "all" }, "name", "view", false), { view: [], edit: "all" });
});

test("every-field toggles switch one column between all and an explicit list", () => {
  assert.deepEqual(setEvery(null, "edit", false, KEYS), { view: "all", edit: KEYS });
  assert.deepEqual(setEvery(null, "view", false, KEYS), { view: KEYS, edit: "all" });
  assert.deepEqual(setEvery({ view: ["name"], edit: "all" }, "edit", false, KEYS), { view: ["name"], edit: ["name"] }, "edit starts from the visible fields");
  assert.deepEqual(setEvery({ view: "all", edit: ["body"] }, "view", false, KEYS), { view: [...KEYS, "body"], edit: ["body"] }, "editable fields stay visible");
  assert.deepEqual(setEvery({ view: "all", edit: ["status"] }, "edit", true, KEYS), null, "both columns all again: no field restriction");
  assert.deepEqual(setEvery({ view: ["name"], edit: ["name"] }, "view", true, KEYS), { view: "all", edit: ["name"] });
});

test("opening and saving a rule changes nothing: missing lists stay all", () => {
  const texts = [
    '{"entityType":"*","ops":["view","edit"],"fields":{"edit":["status"]}}',
    '{"entityType":"*","ops":["view"],"fields":{}}',
    '{"entityType":"task","ops":["view","edit"],"fields":{"edit":["status"]}}',
    '{"entityType":"task","ops":["view","edit"],"fields":{"view":["name"]}}',
    '{"entityType":"retired_type","ops":["view"],"fields":{"view":["gone"]}}',
    '{"entityType":"task","ops":["view","edit"],"where":{"field":"assignees","op":"contains","value":{"me":true}},"fields":{"view":["name","status"],"edit":["status"]}}',
    '{"entityType":"shot","ops":["view","create"],"fields":{"view":["code"],"edit":["code","code"]}}',
    '{"entityType":"*","ops":["view"]}',
  ];
  for (const text of texts) assert.equal(JSON.stringify(fromModel(toModel(JSON.parse(text)))), text, text);
  assert.deepEqual(toModel({ entityType: "*", ops: ["view", "edit"], fields: { edit: ["status"] } }).fields, { view: "all", edit: ["status"] });
  assert.deepEqual(toModel({ entityType: "*", ops: ["view"], fields: {} }).fields, { view: "all", edit: "all" });
  assert.equal(toModel({ entityType: "*", ops: ["view"] }).fields, null);
  assert.deepEqual(fromModel(toModel({ entityType: "task", ops: ["edit", "view"] })).ops, ["view", "edit"], "operations are written in their usual order");
});

test("builder output is what the server accepts, in the documented shape", () => {
  const model = newModel();
  model.entityType = "task";
  model.ops = ["edit", "view"];
  model.where = { field: "assignees", op: "contains", value: { me: true } };
  model.fields = setFieldFlag({ view: ["name"], edit: [] }, "status", "edit", true);
  const rule = fromModel(model);
  assert.deepEqual(rule, {
    entityType: "task",
    ops: ["view", "edit"],
    where: { field: "assignees", op: "contains", value: { me: true } },
    fields: { view: ["name", "status"], edit: ["status"] },
  });
  assert.deepEqual(Object.keys(rule), ["entityType", "ops", "where", "fields"]);
  const checked = serverCheckRules([rule, fromModel(newModel())]);
  assert.deepEqual(checked, [rule, { entityType: "*", ops: ["view"] }], "the server keeps them unchanged");
  assert.deepEqual(checkRules(JSON.parse(JSON.stringify(checked))), checked, "and the client check agrees");
  const partial = fromModel({ entityType: "*", ops: ["view", "edit"], where: undefined, fields: { view: "all", edit: ["status"] } });
  assert.deepEqual(serverCheckRules([partial]), [{ entityType: "*", ops: ["view", "edit"], fields: { edit: ["status"] } }]);
});

test("a null condition is refused on both sides instead of read as every row", () => {
  const rules = [{ entityType: "task", ops: ["view"], where: null }];
  assert.throws(() => serverCheckRules(rules), /where must be a filter/);
  assert.throws(() => checkRules(rules), (e) => e instanceof RuleError && e.code === "nullWhere" && e.index === 0);
});

test("validation: a rule needs a type and at least one operation", () => {
  const ok = newModel();
  const noOps = { ...newModel(), ops: [] };
  const noType = { ...newModel(), entityType: "" };
  assert.deepEqual(validateModels([ok]), []);
  assert.deepEqual(validateModels([ok, noOps, noType]), [
    { index: 1, code: "noOps" },
    { index: 2, code: "noType" },
  ]);
});

test("pasted JSON is checked like the server does", () => {
  assert.deepEqual(parseRules('[{ "entityType": "task", "ops": ["view"] }]'), [{ entityType: "task", ops: ["view"] }]);
  const problem = (/** @type {string} */ text) => {
    try {
      parseRules(text);
    } catch (e) {
      assert.ok(e instanceof RuleError);
      return `${e.index}:${e.code}`;
    }
    return "ok";
  };
  assert.equal(problem("not json"), "-1:notList");
  assert.equal(problem('{ "entityType": "task" }'), "-1:notList");
  assert.equal(problem("[1]"), "0:notRule");
  assert.equal(problem('[{ "ops": ["view"] }]'), "0:noType");
  assert.equal(problem('[{ "entityType": "task", "ops": [] }]'), "0:noOps");
  assert.equal(problem('[{ "entityType": "task", "ops": ["fly"] }]'), "0:noOps");
  assert.equal(problem('[{ "entityType": "task", "ops": ["view"] }, { "entityType": "task", "ops": ["view"], "fields": { "view": "name" } }]'), "1:badFields");
  assert.equal(problem('[{ "entityType": "task", "ops": ["view"], "fields": { "edit": [1] } }]'), "0:badFields");
  assert.equal(problem('[{ "entityType": "task", "ops": ["view"], "fields": [] }]'), "0:badFields");
  assert.equal(problem('[{ "entityType": "task", "ops": ["view"], "where": null }]'), "0:nullWhere");
});

test("relative dates in a condition are found at any depth", () => {
  const ops = new Set(RELATIVE_DATE_OPS);
  assert.equal(usesOps({ field: "due", op: "in_last", value: { n: 7, unit: "day" } }, ops), true);
  assert.equal(usesOps({ and: [{ field: "status", op: "is", value: "ip" }, { or: [{ not: { field: "due", op: "in_next", value: { n: 1, unit: "week" } } }] }] }, ops), true);
  assert.equal(usesOps({ and: [{ field: "status", op: "is", value: "ip" }] }, ops), false);
  assert.equal(usesOps(undefined, ops), false);
});

test("a rule's summary counts what it grants", () => {
  assert.deepEqual(summarizeRule({ entityType: "task", ops: ["edit", "view"], where: { field: "x", op: "is_null" }, fields: { view: ["name", "status"], edit: ["status"] } }), {
    entityType: "task",
    ops: ["view", "edit"],
    filtered: true,
    fields: { view: 2, edit: 1 },
  });
  assert.deepEqual(summarizeRule({ entityType: "*", ops: ["view"] }), { entityType: "*", ops: ["view"], filtered: false, fields: null });
  assert.equal(summarizeRule({ entityType: "*", ops: ["view"], fields: {} }).fields, null, "empty fields restrict nothing");
  assert.deepEqual(summarizeRule({ entityType: "shot", ops: ["view"], fields: { edit: ["code"] } }).fields, { view: "all", edit: 1 });
  assert.deepEqual(summarizeRule({ entityType: "shot", ops: ["view"], fields: { view: ["code", "name"] } }).fields, { view: 2, edit: "all" });
});

test("review capabilities round-trip and collapse to no list when all are on (ADR-0039)", async () => {
  const { setReviewCap } = await import("./rules.js");
  const rule = { entityType: "version", ops: /** @type {any} */ (["view", "edit"]), review: /** @type {any} */ (["write", "view"]) };
  const m = toModel(rule);
  assert.deepEqual(m.review, ["view", "write"]);
  assert.deepEqual(fromModel(m), { entityType: "version", ops: ["view", "edit"], review: ["view", "write"] });
  assert.equal(toModel({ entityType: "version", ops: ["view"] }).review, null);
  assert.equal("review" in fromModel(toModel({ entityType: "version", ops: ["view"] })), false);
  let r = setReviewCap(null, "reviewState", false);
  assert.deepEqual(r, ["view", "write", "noteState"]);
  r = setReviewCap(r, "reviewState", true);
  assert.equal(r, null);
  assert.deepEqual(setReviewCap([], "view", true), ["view"]);
});
