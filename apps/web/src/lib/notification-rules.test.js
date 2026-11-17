import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fieldsForKind, hasChoices, notifyFields, parseRulesFile, RuleFormError, ruleBody, ruleWith } from "./notification-rules.js";

/**
 * @param {string} key
 * @param {string} type
 */
const f = (key, type, builtin = false) => ({ key, type, builtin });
const task = {
  key: "task",
  fields: [f("id", "number", true), f("project", "entity", true), f("name", "text"), f("notes", "longtext"), f("status", "status"), f("assignees", "multi_entity"), f("reviewer", "entity"), f("due", "date")],
};

/**
 * @param {() => unknown} fn
 * @param {string} code
 */
const fails = (fn, code) => assert.throws(fn, (e) => e instanceof RuleFormError && e.code === code);

test("each kind offers the fields the server accepts for it, without system fields", () => {
  assert.deepEqual(fieldsForKind(task, "link_added").map((x) => x.key), ["assignees", "reviewer"]);
  assert.deepEqual(fieldsForKind(task, "mention").map((x) => x.key), ["name", "notes"]);
  assert.deepEqual(fieldsForKind(task, "watch_field").map((x) => x.key), ["name", "notes", "status", "assignees", "reviewer", "due"]);
  assert.deepEqual(notifyFields(task).map((x) => x.key), ["assignees", "reviewer"]);
  assert.equal(hasChoices(task.fields[4]), true);
  assert.equal(hasChoices(task.fields[7]), false);
});

test("the form becomes the PUT body, without settings of other kinds", () => {
  assert.deepEqual(ruleBody({ label: " Assigned ", kind: "link_added", entityType: "task", field: "assignees", notify: ["reviewer"], values: ["fin"] }, task), {
    label: "Assigned",
    kind: "link_added",
    entityType: "task",
    field: "assignees",
    enabled: true,
  });
  assert.deepEqual(ruleBody({ label: "Status", kind: "watch_field", entityType: "task", field: "status", notify: ["assignees", "gone"], values: ["fin"], enabled: false }, task), {
    label: "Status",
    kind: "watch_field",
    entityType: "task",
    field: "status",
    notify: ["assignees"],
    values: ["fin"],
    enabled: false,
  });
  assert.equal(ruleBody({ label: "Due", kind: "watch_field", entityType: "task", field: "due", notify: ["reviewer"], values: ["x"] }, task).values, null, "values only for fields with choices");
  assert.equal(ruleBody({ label: "Any", kind: "watch_field", entityType: "task", field: "status", notify: ["reviewer"], values: [] }, task).values, null, "no values chosen means any value");
});

test("an incomplete form names what is missing", () => {
  const base = { label: "x", kind: /** @type {const} */ ("watch_field"), entityType: "task", field: "status", notify: ["assignees"] };
  fails(() => ruleBody({ ...base, label: "  " }, task), "notify.problem.noLabel");
  fails(() => ruleBody(base, undefined), "notify.problem.noType");
  fails(() => ruleBody({ ...base, entityType: "shot" }, task), "notify.problem.noType");
  fails(() => ruleBody({ ...base, field: "" }, task), "notify.problem.noField");
  fails(() => ruleBody({ ...base, kind: "mention", field: "status" }, task), "notify.problem.noField");
  fails(() => ruleBody({ ...base, notify: [] }, task), "notify.problem.noNotify");
});

test("a saved rule is switched on or off as a full body", () => {
  const watch = { key: "task_status", label: "S", kind: /** @type {const} */ ("watch_field"), entityType: "task", field: "status", notify: ["assignees"], values: null, enabled: true };
  assert.deepEqual(ruleWith(watch, { enabled: false }), { label: "S", kind: "watch_field", entityType: "task", field: "status", notify: ["assignees"], values: null, enabled: false });
  const link = { ...watch, key: "a", kind: /** @type {const} */ ("link_added"), field: "assignees", notify: [] };
  assert.deepEqual(ruleWith(link, { enabled: false }), { label: "S", kind: "link_added", entityType: "task", field: "assignees", enabled: false });
});

test("the starter rules file reads as rules to save", () => {
  const text = readFileSync(new URL("../../../../templates/notification-rules.json", import.meta.url), "utf8");
  const rules = parseRulesFile(text);
  assert.ok(rules.length >= 5);
  const status = rules.find((r) => r.key === "task_status");
  assert.deepEqual(status?.body, { label: "Status of my task changed", kind: "watch_field", entityType: "task", field: "status", notify: ["assignees"], enabled: true });
});

test("a bad rules file is refused with the reason", () => {
  fails(() => parseRulesFile("{"), "notify.problem.notJson");
  fails(() => parseRulesFile("[]"), "notify.problem.noRules");
  fails(() => parseRulesFile('{"rules":[]}'), "notify.problem.noRules");
  fails(() => parseRulesFile('{"rules":{"Bad Key":{}}}'), "notify.problem.badKey");
  fails(() => parseRulesFile('{"rules":{"ok":{"label":"x","kind":"other","entityType":"t","field":"f"}}}'), "notify.problem.badRule");
});
