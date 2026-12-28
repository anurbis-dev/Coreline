import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fieldsForKind, hasChoices, isPath, notifyFields, parseRulesFile, pathLabel, pathOptions, RuleFormError, ruleBody, ruleWith } from "./notification-rules.js";

/**
 * @param {string} key
 * @param {string} type
 */
const f = (key, type, builtin = false) => ({ key, type, builtin });
const task = {
  key: "task",
  fields: [f("id", "number", true), f("project", "entity", true), f("name", "text"), f("notes", "longtext"), f("status", "status"), f("assignees", "multi_entity"), f("reviewer", "entity"), f("due", "date"), f("priority", "enum"), f("labels", "multi_enum"), f("approved", "checkbox")],
};

/**
 * @param {() => unknown} fn
 * @param {string} code
 */
const fails = (fn, code) => assert.throws(fn, (e) => e instanceof RuleFormError && e.code === code);

test("each kind offers the fields the server accepts for it, without system fields", () => {
  assert.deepEqual(fieldsForKind(task, "link_added").map((x) => x.key), ["assignees", "reviewer"]);
  assert.deepEqual(fieldsForKind(task, "mention").map((x) => x.key), ["name", "notes"]);
  assert.deepEqual(fieldsForKind(task, "watch_field").map((x) => x.key), ["name", "notes", "status", "assignees", "reviewer", "due", "priority", "labels", "approved"]);
  assert.deepEqual(notifyFields(task).map((x) => x.key), ["assignees", "reviewer"]);
  assert.equal(hasChoices(task.fields[4]), true);
  assert.equal(hasChoices(task.fields[7]), false);
  assert.equal(hasChoices(task.fields[8]), true);
  assert.equal(hasChoices(task.fields[9]), false, "the server compares the whole list, so one key never matches a multi_enum");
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
    notifyGroups: [],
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
  assert.deepEqual(ruleWith(watch, { enabled: false }), { label: "S", kind: "watch_field", entityType: "task", field: "status", notify: ["assignees"], notifyGroups: [], values: null, enabled: false });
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

test("values left over from another field are not saved", () => {
  const form = { label: "P", kind: /** @type {const} */ ("watch_field"), entityType: "task", field: "priority", notify: ["reviewer"], values: ["fin"] };
  assert.equal(ruleBody(form, task, { choices: ["low", "high"] }).values, null);
  assert.deepEqual(ruleBody({ ...form, values: ["fin", "high"] }, task, { choices: ["low", "high"] }).values, ["high"]);
  assert.equal(ruleBody({ ...form, field: "labels" }, task, { choices: ["fin"] }).values, null, "no values on a multi_enum");
});

test("values the form cannot show are kept for the rule's own field, as they were", () => {
  const original = { key: "approved", label: "A", kind: /** @type {const} */ ("watch_field"), entityType: "task", field: "approved", notify: ["reviewer"], values: [true], enabled: true };
  const form = { label: "A", kind: original.kind, entityType: "task", field: "approved", notify: ["reviewer"], values: ["true"], enabled: true };
  assert.deepEqual(ruleBody(form, task, { original }), { label: "A", kind: "watch_field", entityType: "task", field: "approved", notify: ["reviewer"], notifyGroups: [], values: [true], enabled: true });
  assert.equal(ruleBody({ ...form, field: "due" }, task, { original }).values, null, "another field starts without values");
  assert.equal(ruleBody(form, task).values, null, "a new rule has none");
});

test("values the server accepted but the form has no box for survive open and save", () => {
  const choices = ["wtg", "ip", "fin"];
  /** @param {unknown[]} values */
  const original = (values) => ({ key: "s", label: "S", kind: /** @type {const} */ ("watch_field"), entityType: "task", field: "status", notify: ["reviewer"], values, enabled: true });
  /** @param {unknown[]} values */
  const form = (values) => ({ label: "S", kind: /** @type {const} */ ("watch_field"), entityType: "task", field: "status", notify: ["reviewer"], values });
  // The form starts with the saved values as strings; unknown ones have no box and stay as they were.
  assert.deepEqual(ruleBody(form(["Final"]), task, { choices, original: original(["Final"]) }).values, ["Final"]);
  assert.deepEqual(ruleBody(form(["null"]), task, { choices, original: original([null]) }).values, [null]);
  assert.deepEqual(ruleBody(form(["null", "fin"]), task, { choices, original: original([null]) }).values, [null, "fin"], "a checked key is added");
  assert.equal(ruleBody(form([]), task, { choices, original: original(["fin"]) }).values, null, "unchecking a known key removes it");
  assert.equal(ruleBody({ ...form(["Final"]), field: "priority" }, task, { choices: ["low"], original: original(["Final"]) }).values, null, "another field starts clean");
});

// Recipient paths and groups (ADR-0109), over a schema with labels and link targets.
/**
 * @param {string} key
 * @param {string} label
 * @param {string} type
 * @param {string[]} [targets]
 */
const lf = (key, label, type, targets) => ({ key, label, type, builtin: false, ...(targets ? { targets } : {}) });
const types = [
  { key: "person", label: "Person", labelPlural: "People", fields: [lf("name", "Name", "text")] },
  { key: "shot", label: "Shot", labelPlural: "Shots", fields: [lf("code", "Code", "text")] },
  { key: "asset", label: "Asset", labelPlural: "Assets", fields: [lf("code", "Code", "text")] },
  { key: "task", label: "Task", labelPlural: "Tasks", fields: [lf("entity", "Link", "entity", ["shot", "asset"]), lf("assignees", "Assignees", "multi_entity", ["person"])] },
  { key: "version", label: "Version", labelPlural: "Versions", fields: [lf("entity", "Link", "entity", ["shot", "asset"]), lf("artist", "Artist", "entity", ["person"]), lf("status", "Status", "status")] },
  { key: "note", label: "Note", labelPlural: "Notes", fields: [{ ...lf("project", "project", "entity", ["project"]), builtin: true }, lf("about", "About", "entity", ["task", "version"]), lf("to", "To", "multi_entity", ["person"])] },
  { key: "project", label: "Project", labelPlural: "Projects", fields: [lf("name", "Name", "text")] },
];
const byKey = (/** @type {string} */ k) => types.find((t) => t.key === k);

test("path options and labels come from the schema", () => {
  assert.deepEqual(
    pathOptions(types, "note").map((o) => `${o.segment}=${o.label}${o.final ? "!" : ""}`),
    ["about:task=About (Tasks)", "about:version=About (Versions)", "about=About!", "to=To!"],
    "system links (project) are left out",
  );
  assert.deepEqual(pathOptions(types, "shot").map((o) => `${o.segment}=${o.label}`), ["^entity:task=Tasks ← Link", "^entity:version=Versions ← Link"]);
  assert.equal(pathLabel(types, "note", "about:task.assignees"), "About (Tasks) › Assignees");
  assert.equal(pathLabel(types, "version", "entity:shot.^entity:task.assignees"), "Link (Shots) › Tasks ← Link › Assignees");
  assert.equal(pathLabel(types, "note", "about:nope.x"), "about:nope.x", "a path that no longer parses is shown as written");
  assert.equal(isPath(types, "note", "about.assignees"), false);
});

test("created and watch rules carry paths and groups; other kinds drop them", () => {
  const ctx = { types, groups: ["leads"] };
  assert.deepEqual(ruleBody({ label: "On my task", kind: "created", entityType: "note", field: "to", notify: ["about:task.assignees", "bad.path", "about:task.assignees"], notifyGroups: ["leads", "gone"], values: ["x"] }, byKey("note"), ctx), {
    label: "On my task",
    kind: "created",
    entityType: "note",
    notify: ["about:task.assignees"],
    notifyGroups: ["leads"],
    enabled: true,
  });
  assert.deepEqual(ruleBody({ label: "Review", kind: "watch_field", entityType: "version", field: "status", notifyGroups: ["leads"] }, byKey("version"), ctx).notifyGroups, ["leads"]);
  assert.deepEqual(ruleBody({ label: "To", kind: "link_added", entityType: "note", field: "to", notifyGroups: ["leads"], notify: ["to"] }, byKey("note"), ctx), { label: "To", kind: "link_added", entityType: "note", field: "to", enabled: true });
  fails(() => ruleBody({ label: "x", kind: "created", entityType: "note", field: "", notify: ["bad"], notifyGroups: ["gone"] }, byKey("note"), ctx), "notify.problem.noNotify");
  const created = { key: "c", label: "C", kind: /** @type {const} */ ("created"), entityType: "note", field: null, notify: ["about:task.assignees"], notifyGroups: ["leads"], values: null, enabled: true };
  assert.deepEqual(ruleWith(created, { enabled: false }), { label: "C", kind: "created", entityType: "note", notify: ["about:task.assignees"], notifyGroups: ["leads"], enabled: false });
});

test("a rules file may hold created rules and groups", () => {
  const [r] = parseRulesFile(JSON.stringify({ rules: { on_task: { label: "x", kind: "created", entityType: "note", notify: ["about:task.assignees"], notifyGroups: ["leads"] } } }));
  assert.deepEqual(r?.body, { label: "x", kind: "created", entityType: "note", notify: ["about:task.assignees"], notifyGroups: ["leads"], enabled: true });
  fails(() => parseRulesFile(JSON.stringify({ rules: { x: { label: "x", kind: "created", entityType: "note", field: "to" } } })), "notify.problem.badRule");
  fails(() => parseRulesFile(JSON.stringify({ rules: { x: { label: "x", kind: "watch_field", entityType: "note" } } })), "notify.problem.badRule");
});
