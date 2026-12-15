import { test } from "node:test";
import assert from "node:assert/strict";
import { rollupSources, rowsOf, ruleFrom, sameRule, storedRule } from "./rollup-rule.js";

const types = [
  { key: "shot", label: "Shot", fields: [{ key: "status", type: "status", label: "Status" }] },
  {
    key: "task",
    label: "Task",
    fields: [
      { key: "entity", type: "entity", label: "Link", targets: ["shot", "asset"] },
      { key: "reviewers", type: "multi_entity", label: "Reviewers", targets: ["person"] },
      { key: "status", type: "status", label: "Status" },
      { key: "priority", type: "enum", label: "Priority" },
    ],
  },
  { key: "note", label: "Note", fields: [{ key: "links", type: "multi_entity", label: "Links", settings: { targets: ["shot"] } }] },
];

test("links a field can roll up through: to this type, from types with status or choice fields", () => {
  const s = rollupSources(types, "shot");
  assert.deepEqual(s.map((x) => [x.type.key, x.via.key, x.fields.map((f) => f.key)]), [["task", "entity", ["status", "priority"]]]);
  assert.deepEqual(rollupSources(types, "person").map((x) => x.via.key), ["reviewers"]);
});

test("a rule from the editor's rows, and back", () => {
  const rows = [
    { mode: /** @type {const} */ ("all"), values: ["fin", "omt"], then: "fin" },
    { mode: /** @type {const} */ ("any"), values: ["ip"], then: "ip" },
  ];
  const r = ruleFrom({ type: "task", via: "entity", field: "status", rows, else: "wtg", auto: true });
  assert.deepEqual(r, { ok: true, rule: { type: "task", via: "entity", field: "status", rules: [{ all: ["fin", "omt"], then: "fin" }, { any: ["ip"], then: "ip" }], else: "wtg", auto: true } });
  assert.ok(r.ok);
  assert.deepEqual(rowsOf(r.rule), rows);
  assert.deepEqual(storedRule(r.rule), r.rule);
  assert.equal(storedRule({ type: "task" }), null);
  assert.equal(storedRule(null), null);
});

test("what an incomplete rule lacks", () => {
  const base = { type: "task", via: "entity", field: "status", else: "", auto: false };
  assert.deepEqual(ruleFrom({ ...base, field: "", rows: [] }), { ok: false, error: "rollup.needSource" });
  assert.deepEqual(ruleFrom({ ...base, rows: [] }), { ok: false, error: "rollup.needRule" });
  assert.deepEqual(ruleFrom({ ...base, rows: [{ mode: "any", values: [], then: "ip" }] }), { ok: false, error: "rollup.needValues" });
  assert.deepEqual(ruleFrom({ ...base, rows: [{ mode: "any", values: ["ip"], then: "" }] }), { ok: false, error: "rollup.needThen" });
  assert.ok(ruleFrom({ ...base, else: "wtg", rows: [] }).ok, "only a fallback is a rule");
  assert.deepEqual(ruleFrom({ ...base, rows: [{ mode: "any", values: Array.from({ length: 51 }, (_, i) => `v${i}`), then: "ip" }] }), { ok: false, error: "rollup.tooManyValues" });
});

test("an unchanged rule is the same, whatever its key order", () => {
  const a = { type: "task", via: "entity", field: "status", rules: [{ then: "ip", any: ["ip"] }], auto: false };
  const b = { auto: false, rules: [{ any: ["ip"], then: "ip" }], field: "status", via: "entity", type: "task", else: null };
  assert.ok(sameRule(a, b));
  assert.ok(!sameRule(a, { ...a, auto: true }));
  assert.ok(sameRule(null, null));
  assert.ok(!sameRule(a, null));
});
