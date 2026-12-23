import { test } from "node:test";
import assert from "node:assert/strict";
import type { EntityTypeMeta, FieldMeta, LoadedSchema } from "../meta/meta.ts";
import { checkFeedRule, clauseOf, clauseSql, DEFAULT_RULE, isFeedRule, isFeedSetting, noiseFields, parseShow, relatedPart, ruleFor, SHOW_KINDS } from "./feed-rules.ts";

const field = (key: string, type: string, extra: Partial<FieldMeta> = {}): [string, FieldMeta] => [
  key,
  { def: { key, type: type as never }, label: key, required: false, filterable: true, storage: { kind: "column", column: key }, builtin: false, description: "", unique: false, settings: {}, projectDefault: true, alwaysOn: null, ...extra } as FieldMeta,
];
const type = (key: string, fields: Array<[string, FieldMeta]>): EntityTypeMeta =>
  ({ key, label: key, labelPlural: key, projectScoped: true, table: `e_${key}`, fields: new Map(fields), description: "", core: false, projectDefault: true, searchable: true, displayField: null, thumbnail: null }) as unknown as EntityTypeMeta;

const shot = type("shot", [
  field("id", "number", { builtin: true }),
  field("updated_at", "datetime", { builtin: true }),
  field("code", "text"),
  field("status", "status"),
  field("thumbnail", "file"),
  field("frames", "number", { def: { key: "frames", type: "number", computed: true } }),
  field("description", "longtext"),
]);
const task = type("task", [field("status", "status"), field("assignees", "multi_entity"), field("start", "date"), field("bid", "number")]);
const note = type("note", [field("status", "status"), field("body", "longtext")]);
const schema = { types: new Map([["shot", shot], ["task", task], ["note", note]]) } as unknown as LoadedSchema;
const ALL = parseShow(undefined);

test("feed rules: shape checks", () => {
  assert.ok(isFeedRule(DEFAULT_RULE));
  assert.ok(isFeedRule({ fields: ["a", "b"], related: { task: { statuses: true }, "*": {} } }));
  assert.ok(!isFeedRule({ fields: "some" }));
  assert.ok(!isFeedRule({ fields: ["a", "a"] }), "no repeats");
  assert.ok(!isFeedRule({ other: true }), "unknown keys refused");
  assert.ok(!isFeedRule({ related: { task: { notes: true } } }), "notes only at the top");
  assert.ok(isFeedSetting({ types: { shot: {} }, projects: { "12": { shot: { notes: false } } } }));
  assert.ok(!isFeedSetting({ types: {} }), "both keys");
  assert.ok(!isFeedSetting({ types: {}, projects: { abc: {} } }));
});

test("feed rules: checked against the schema", () => {
  assert.equal(checkFeedRule(schema, "shot", { fields: ["code", "description"] }, "note"), null);
  assert.match(checkFeedRule(schema, "shot", { fields: ["updated_at"] }, "note")!, /built-in/);
  assert.match(checkFeedRule(schema, "shot", { fields: ["frames"] }, "note")!, /computed/);
  assert.match(checkFeedRule(schema, "shot", { fields: ["status"] }, "note")!, /statuses/);
  assert.match(checkFeedRule(schema, "shot", { fields: ["nope"] }, "note")!, /unknown field/);
  assert.match(checkFeedRule(schema, "shot", { related: { note: {} } }, "note")!, /note type/);
  assert.match(checkFeedRule(schema, "shot", { related: { "*": { fields: ["bid"] } } }, "note")!, /cannot list/);
  assert.match(checkFeedRule(schema, "shot", { related: { task: { fields: ["nope"] } } }, "note")!, /unknown field/);
  assert.match(checkFeedRule(schema, "ghost", {}, "note")!, /unknown entity type/);
});

test("feed rules: noise and clauses", () => {
  assert.deepEqual([...noiseFields(shot)].sort(), ["frames", "id", "thumbnail", "updated_at"]);
  // "all" is every field but noise; statuses are their own kind.
  assert.deepEqual(clauseOf(shot, DEFAULT_RULE, ALL), { lifecycle: true, keys: ["status", "code", "description"], cascades: false });
  // A listed thumbnail field shows; a listed built-in never does.
  assert.deepEqual(clauseOf(shot, { fields: ["thumbnail", "updated_at"] }, ALL), { lifecycle: false, keys: ["thumbnail"], cascades: false });
  assert.equal(clauseOf(shot, {}, ALL), null, "nothing shows");
  // The quick filter: statuses alone; changes alone (lifecycle and fields).
  assert.deepEqual(clauseOf(shot, DEFAULT_RULE, parseShow("statuses")), { lifecycle: false, keys: ["status"], cascades: false });
  assert.deepEqual(clauseOf(shot, DEFAULT_RULE, parseShow("changes")), { lifecycle: true, keys: ["code", "description"], cascades: false });
  assert.equal(clauseOf(shot, DEFAULT_RULE, parseShow("notes")), null);
  // Note events are notes: shown with "notes" alone, whatever the other kinds say.
  assert.deepEqual(clauseOf(note, { lifecycle: true, statuses: true }, parseShow("notes"), true), { lifecycle: true, keys: ["status"], cascades: false });
  assert.equal(clauseOf(note, { lifecycle: true, statuses: true }, parseShow("statuses,changes"), true), null);
});

test("feed rules: which rule and part apply", () => {
  const setting = { types: { shot: { notes: false } }, projects: { "7": { shot: { lifecycle: true } } } };
  assert.deepEqual(ruleFor(setting, "shot", null), { notes: false });
  assert.deepEqual(ruleFor(setting, "shot", 7), { lifecycle: true }, "a project's own rule replaces the studio's");
  assert.deepEqual(ruleFor(setting, "shot", 8), { notes: false });
  assert.equal(ruleFor(setting, "task", 7), DEFAULT_RULE);
  assert.deepEqual(relatedPart({ related: { task: { statuses: true }, "*": { lifecycle: true } } }, "task"), { statuses: true });
  assert.deepEqual(relatedPart({ related: { "*": { lifecycle: true } } }, "version"), { lifecycle: true });
  assert.equal(relatedPart({ related: { task: {} } }, "version"), null, "unlisted types are hidden without *");
  assert.deepEqual([...parseShow("notes,bogus")], ["notes"]);
  assert.deepEqual([...parseShow("")], []);
  assert.deepEqual([...ALL], [...SHOW_KINDS]);
});

test("feed rules: SQL", () => {
  const params: unknown[] = ["x"];
  assert.equal(clauseSql({ lifecycle: true, keys: ["status"], cascades: false }, params), "((e.op IN ('create', 'delete', 'restore', 'purge') OR (e.op = 'update' AND e.changes ?| $2::text[])) AND e.source IS DISTINCT FROM 'cascade')");
  assert.deepEqual(params, ["x", ["status"]]);
  assert.equal(clauseSql({ lifecycle: false, keys: ["start"], cascades: true }, params), "((e.op = 'update' AND e.changes ?| $3::text[]))");
});
