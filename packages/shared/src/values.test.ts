import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeFieldValue } from "./values.ts";
import type { FieldDef, FieldType } from "./schema.ts";

const f = (type: FieldType, extra: Partial<FieldDef> = {}): FieldDef => ({ key: "x", type, ...extra });
const good = (def: FieldDef, v: unknown, expected: unknown) => {
  const r = normalizeFieldValue(def, v);
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.value, expected);
};
const bad = (def: FieldDef, v: unknown) => assert.equal(normalizeFieldValue(def, v).ok, false, JSON.stringify(v));

test("empty values normalize to null, checkbox to false", () => {
  good(f("text"), "", null);
  good(f("text"), undefined, null);
  good(f("number"), null, null);
  good(f("checkbox"), null, false);
  good(f("tags"), [], null);
  good(f("multi_entity", { targets: ["person"] }), [], null);
});

test("text", () => {
  good(f("text"), "Hero", "Hero");
  bad(f("text"), 5);
  bad(f("text"), "a\u0000b");
  bad(f("text"), "x".repeat(1001));
  good(f("longtext"), "x".repeat(5000), "x".repeat(5000));
});

test("numbers and checkbox", () => {
  good(f("number"), 0, 0);
  good(f("percent"), 12.5, 12.5);
  bad(f("number"), "3");
  bad(f("number"), Number.NaN);
  bad(f("number"), Number.POSITIVE_INFINITY);
  bad(f("checkbox"), "true");
});

test("dates and date-times", () => {
  good(f("date"), "2026-02-28", "2026-02-28");
  bad(f("date"), "2026-02-30");
  bad(f("date"), "2026-2-1");
  good(f("datetime"), "2026-10-27T12:00:00+03:00", "2026-10-27T09:00:00.000Z");
  good(f("datetime"), "2026-10-27T12:00Z", "2026-10-27T12:00:00.000Z");
  bad(f("datetime"), "2026-10-27T12:00:00");
});

test("enum and status check allowed values", () => {
  good(f("status", { values: ["ip", "fin"] }), "ip", "ip");
  bad(f("status", { values: ["ip", "fin"] }), "wtg");
  bad(f("enum"), "a");
});

test("links check targets and dedupe", () => {
  const link = f("entity", { targets: ["shot", "asset"] });
  good(link, { type: "shot", id: 3, label: "ignored" }, { type: "shot", id: 3 });
  bad(link, { type: "person", id: 3 });
  bad(link, { type: "shot", id: 0 });
  bad(link, { type: "shot", id: 1.5 });
  const many = f("multi_entity", { targets: ["person"] });
  good(many, [{ type: "person", id: 1 }, { type: "person", id: 1 }, { type: "person", id: 2 }], [
    { type: "person", id: 1 },
    { type: "person", id: 2 },
  ]);
  bad(many, { type: "person", id: 1 });
});

test("tags trim and dedupe", () => {
  good(f("tags"), [" urgent", "urgent", "hero"], ["urgent", "hero"]);
  bad(f("tags"), ["  "]);
  bad(f("tags"), [1]);
});

test("file fields take an uploaded file id", () => {
  good(f("file"), { id: 7, name: "ignored" }, { id: 7 });
  bad(f("file"), { path: "a" });
  bad(f("file"), { id: 0 });
  bad(f("file"), "7");
});
