import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultChoices, defaultKind, defaultShown, defaultToForm, formToDefault, sameDefault } from "./field-defaults.js";

/**
 * @param {string} type
 * @param {unknown} stored
 */
const roundTrip = (type, stored) => {
  const r = formToDefault(type, defaultToForm(type, stored));
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
};

test("every field type but files has a default input", () => {
  assert.equal(defaultKind("status"), "choice");
  assert.equal(defaultKind("currency"), "number");
  assert.equal(defaultKind("multi_entity"), "link");
  assert.equal(defaultKind("file"), null);
  assert.equal(defaultKind("image"), null);
});

test("stored defaults survive the form unchanged", () => {
  for (const [type, stored] of /** @type {[string, unknown][]} */ ([
    ["text", "Hero"],
    ["number", 0],
    ["duration", 5400],
    ["duration", 45],
    ["checkbox", true],
    ["checkbox", false],
    ["status", "wtg"],
    ["multi_enum", ["day", "night"]],
    ["tags", ["a", "b"]],
    ["date", { today: true }],
    ["date", "2026-01-31"],
    ["datetime", { now: true }],
    ["entity", { me: true }],
    ["entity", { type: "step", id: 3 }],
    ["multi_entity", [{ type: "person", id: 2 }]],
    ["multi_entity", [{ type: "person", id: 2 }, { type: "person", id: 3 }]],
  ])) {
    assert.ok(sameDefault(roundTrip(type, stored), stored), `${type} ${JSON.stringify(stored)}`);
  }
  assert.equal(roundTrip("text", undefined), null);
  assert.equal(roundTrip("image", { id: 1 }), null);
});

test("form input becomes the JSON the server expects", () => {
  assert.deepEqual(formToDefault("text", { mode: "value", value: "" }), { ok: true, value: null });
  assert.deepEqual(formToDefault("number", { mode: "value", value: "2.5" }), { ok: true, value: 2.5 });
  assert.deepEqual(formToDefault("number", { mode: "value", value: null }), { ok: true, value: null });
  assert.deepEqual(formToDefault("number", { mode: "value", value: "x" }), { ok: false, error: "admin.defaultNumberInvalid" });
  // A duration default is typed as in the grid: a plain number is minutes.
  assert.equal(defaultKind("duration"), "duration");
  assert.deepEqual(defaultToForm("duration", 5400), { mode: "value", value: "1h 30m" });
  assert.deepEqual(formToDefault("duration", { mode: "value", value: "1h 30m" }), { ok: true, value: 5400 });
  assert.deepEqual(formToDefault("duration", { mode: "value", value: "60" }), { ok: true, value: 3600 });
  assert.deepEqual(formToDefault("duration", { mode: "value", value: " " }), { ok: true, value: null });
  assert.deepEqual(formToDefault("duration", { mode: "value", value: "2d" }), { ok: false, error: "admin.defaultDurationInvalid" });
  assert.deepEqual(formToDefault("checkbox", { mode: "value", value: false }), { ok: true, value: false });
  assert.deepEqual(formToDefault("checkbox", { mode: "none" }), { ok: true, value: null });
  assert.deepEqual(formToDefault("status", { mode: "value", value: "" }), { ok: true, value: null });
  assert.deepEqual(formToDefault("multi_enum", { mode: "value", value: [] }), { ok: true, value: null });
  assert.deepEqual(formToDefault("tags", { mode: "value", value: " a, ,b " }), { ok: true, value: ["a", "b"] });
  assert.deepEqual(formToDefault("date", { mode: "today" }), { ok: true, value: { today: true } });
  assert.deepEqual(formToDefault("multi_entity", { mode: "me" }), { ok: true, value: { me: true } });
  assert.deepEqual(formToDefault("entity", { mode: "record", target: "step", id: "4" }), { ok: true, value: { type: "step", id: 4 } });
  assert.deepEqual(formToDefault("multi_entity", { mode: "record", target: "person", id: "4" }), { ok: true, value: [{ type: "person", id: 4 }] });
  assert.deepEqual(formToDefault("entity", { mode: "record", target: "step", id: "" }), { ok: false, error: "admin.defaultRecordInvalid" });
  assert.deepEqual(formToDefault("entity", { mode: "record", target: "", id: "3" }), { ok: false, error: "admin.defaultRecordInvalid" });
});

test("a stored default the inputs cannot show is kept as it is", () => {
  const choices = [{ key: "wtg" }, { key: "old", hidden: true }];
  assert.equal(defaultShown("status", "wtg", choices, []), true);
  assert.equal(defaultShown("status", "old", choices, []), false, "hidden status");
  assert.equal(defaultShown("multi_enum", ["wtg", "old"], choices, []), false);
  assert.equal(defaultShown("entity", { type: "step", id: 3 }, [], ["step"]), true);
  assert.equal(defaultShown("entity", { type: "step", id: 3 }, [], ["shot"]), false, "target type no longer offered");
  assert.equal(defaultShown("entity", { me: true }, [], []), true);
  assert.equal(defaultShown("multi_entity", [{ type: "person", id: 1 }, { type: "person", id: 2 }], [], ["person"]), false);
  assert.equal(defaultShown("date", "2026-01-31", [], []), false);
  assert.equal(defaultShown("number", 5, [], []), true);
  // "keep" sends the stored value back untouched, so an unrelated save does not change it.
  for (const stored of ["old", { type: "step", id: 3 }, ["wtg", "old"]]) {
    const r = formToDefault("entity", { mode: "keep", value: stored });
    assert.ok(r.ok && sameDefault(r.value, stored));
  }
});

test("defaults compare by value and only visible choices are offered", () => {
  assert.ok(sameDefault({ type: "a", id: 1 }, { id: 1, type: "a" }));
  assert.ok(sameDefault(undefined, null));
  assert.ok(!sameDefault("wtg", "ip"));
  assert.deepEqual(defaultChoices([{ key: "a" }, { key: "b", hidden: true }, { key: "" }]), [{ key: "a" }]);
});
