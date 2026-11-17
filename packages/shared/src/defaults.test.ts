import { test } from "node:test";
import assert from "node:assert/strict";
import { checkFieldDefault, dynamicDefault, resolveFieldDefault, type DefaultContext } from "./defaults.ts";
import type { FieldDef, FieldType } from "./schema.ts";

const f = (type: FieldType, extra: Partial<FieldDef> = {}): FieldDef => ({ key: "x", type, ...extra });
const stored = (def: FieldDef, v: unknown) => {
  const r = checkFieldDefault(def, v);
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
};
const refused = (def: FieldDef, v: unknown) => assert.equal(checkFieldDefault(def, v).ok, false, JSON.stringify(v));
const ctx: DefaultContext = { now: Date.parse("2026-03-01T02:30:00Z"), timeZone: "UTC", me: { type: "person", id: 7 } };

test("literal defaults are normalized against the field; empty means no default", () => {
  assert.equal(stored(f("text"), "Hero"), "Hero");
  assert.equal(stored(f("text"), ""), null);
  assert.equal(stored(f("color"), "#AABBCC"), "#aabbcc");
  assert.equal(stored(f("number", { decimals: 1 }), 1.26), 1.3);
  assert.equal(stored(f("checkbox"), false), false);
  assert.equal(stored(f("checkbox"), true), true);
  assert.equal(stored(f("checkbox"), null), null);
  assert.deepEqual(stored(f("tags"), ["a", " a", "b"]), ["a", "b"]);
  assert.equal(stored(f("status", { values: ["wtg", "ip"] }), "wtg"), "wtg");
  assert.deepEqual(stored(f("multi_enum", { values: ["a", "b"] }), ["b", "a"]), ["a", "b"]);
  assert.deepEqual(stored(f("entity", { targets: ["step"] }), { type: "step", id: 3 }), { type: "step", id: 3 });
  refused(f("status", { values: ["wtg"] }), "ip");
  refused(f("entity", { targets: ["step"] }), { type: "shot", id: 3 });
  refused(f("number"), "1");
  refused(f("file"), { id: 1 });
  refused(f("image"), { id: 1 });
});

test("dynamic defaults fit only their field types", () => {
  assert.deepEqual(stored(f("date"), { today: true }), { today: true });
  assert.deepEqual(stored(f("datetime"), { now: true }), { now: true });
  assert.deepEqual(stored(f("entity", { targets: ["person"] }), { me: true }), { me: true });
  assert.deepEqual(stored(f("multi_entity", { targets: ["person"] }), { me: true }), { me: true });
  refused(f("date"), { now: true });
  refused(f("datetime"), { today: true });
  refused(f("text"), { me: true });
  refused(f("date"), { today: false });
  assert.equal(dynamicDefault({ today: true, x: 1 }), null);
});

test("defaults resolve at create time", () => {
  assert.equal(resolveFieldDefault(f("date"), { today: true }, ctx), "2026-03-01");
  assert.equal(resolveFieldDefault(f("date"), { today: true }, { ...ctx, timeZone: "America/Los_Angeles" }), "2026-02-28");
  assert.equal(resolveFieldDefault(f("datetime"), { now: true }, ctx), "2026-03-01T02:30:00.000Z");
  assert.deepEqual(resolveFieldDefault(f("entity", { targets: ["person"] }), { me: true }, ctx), { type: "person", id: 7 });
  assert.deepEqual(resolveFieldDefault(f("multi_entity", { targets: ["person"] }), { me: true }, ctx), [{ type: "person", id: 7 }]);
  assert.equal(resolveFieldDefault(f("entity", { targets: ["person"] }), { me: true }, { ...ctx, me: null }), undefined);
  assert.equal(resolveFieldDefault(f("entity", { targets: ["step"] }), { me: true }, ctx), undefined, "me is not a target");
  assert.equal(resolveFieldDefault(f("entity", { targets: [] }), { type: "step", id: 1 }, ctx), undefined, "a retired target gives nothing");
  assert.equal(resolveFieldDefault(f("status", { values: ["wtg"] }), "wtg", ctx), "wtg");
  assert.equal(resolveFieldDefault(f("checkbox"), true, ctx), true);
  assert.equal(resolveFieldDefault(f("text"), undefined, ctx), undefined);
});
