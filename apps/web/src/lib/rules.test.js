import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRules as serverCheckRules } from "../../../server/src/auth/permissions.ts";
import { RELATIVE_DATE_OPS } from "../../../../packages/shared/src/filter/types.ts";
import { checkRules, fromModel, newModel, normalizeFields, parseRules, RuleError, setFieldFlag, summarizeRule, toModel, usesOps, validateModels } from "./rules.js";

const KEYS = ["name", "status", "cost"];

test("field lists: editable implies visible, keys stay unique and ordered", () => {
  assert.deepEqual(normalizeFields({ view: ["name", "name"], edit: ["status"] }), { view: ["name", "status"], edit: ["status"] });
  assert.deepEqual(normalizeFields({}), { view: [], edit: [] });
  const lists = { view: ["name"], edit: [] };
  const edited = setFieldFlag(lists, "status", "edit", true);
  assert.deepEqual(edited, { view: ["name", "status"], edit: ["status"] }, "checking edit checks view");
  assert.deepEqual(setFieldFlag(edited, "status", "view", false), { view: ["name"], edit: [] }, "unchecking view unchecks edit");
  assert.deepEqual(setFieldFlag(edited, "status", "edit", false), { view: ["name", "status"], edit: [] });
  assert.deepEqual(setFieldFlag(edited, "cost", "view", true), { view: ["name", "status", "cost"], edit: ["status"] });
});

test("rules become builder models and back without losing anything", () => {
  const rules = [
    { entityType: "task", ops: ["edit", "view"], where: { field: "assignees", op: "contains", value: { me: true } }, fields: { view: ["name", "status"], edit: ["status"] } },
    { entityType: "*", ops: ["view"] },
    { entityType: "shot", ops: ["view", "create"], fields: { view: ["code"] } },
    { entityType: "note", ops: ["delete"], fields: { edit: ["body"] } },
  ];
  const models = rules.map((r) => toModel(/** @type {any} */ (r), KEYS));
  assert.deepEqual(models[0], { entityType: "task", ops: ["view", "edit"], where: rules[0].where, fields: { view: ["name", "status"], edit: ["status"] } });
  assert.deepEqual(models[1], { entityType: "*", ops: ["view"], where: undefined, fields: null });
  assert.deepEqual(models[2]?.fields, { view: ["code"], edit: ["code"] }, "a missing edit list means the visible fields");
  assert.deepEqual(models[3]?.fields, { view: ["name", "status", "cost", "body"], edit: ["body"] }, "a missing view list means every field");
  const back = models.map(fromModel);
  assert.deepEqual(back[0], { ...rules[0], ops: ["view", "edit"] });
  assert.deepEqual(back[1], { entityType: "*", ops: ["view"] }, "no where and no fields keys when unrestricted");
  assert.deepEqual(back[2], { entityType: "shot", ops: ["view", "create"], fields: { view: ["code"], edit: ["code"] } }, "both lists are always written");
  assert.deepEqual(models.map(fromModel).map((r) => toModel(r, KEYS)), models, "a second round trip is stable");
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
  assert.deepEqual(summarizeRule({ entityType: "shot", ops: ["view"], fields: { edit: ["code"] } }).fields, { view: 1, edit: 1 });
});
