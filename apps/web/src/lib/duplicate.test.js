import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api.js";
import { MAX_DUPLICATE_TOTAL, canDuplicate, chosenPairs, duplicateRefusal, hasRelated, relatedChoices } from "./duplicate.js";
import { errorText } from "./form.js";

const fields = /** @type {any} */ ([{ key: "code", label: "Code", type: "text" }]);
const names = new Map([[11, "sh010"]]);

test("only types the reader may create, never projects", () => {
  assert.equal(canDuplicate(/** @type {any} */ ({ key: "shot", creatable: true })), true);
  assert.equal(canDuplicate(/** @type {any} */ ({ key: "shot", creatable: false })), false);
  assert.equal(canDuplicate(/** @type {any} */ ({ key: "shot" })), false);
  assert.equal(canDuplicate(/** @type {any} */ ({ key: "project", creatable: true })), false);
});

test("a refusal names the record whose copy stopped it, and the field", () => {
  const field = duplicateRefusal([10, 11], names, fields, new ApiError(400, "invalid", 'operation 1, field "code": "sh010 (copy)" is already used by another Shot'));
  // The translator is not loaded in tests: t() gives the key.
  assert.equal(field, "duplicate.refusedField");
  const plain = duplicateRefusal([10, 11], names, fields, new ApiError(400, "invalid", "operation 0: a value is required"));
  assert.equal(plain, "duplicate.refused");
});

test("gone records, a changed selection and a missing right have their own texts", () => {
  const gone = duplicateRefusal([10], names, fields, new ApiError(409, "conflict", "1 of the selected records no longer exist", { missing: [10] }));
  const changed = duplicateRefusal([10], names, fields, new ApiError(409, "conflict", "the selection holds 1 records, not 2", { matched: 1 }));
  const forbidden = duplicateRefusal([10], names, fields, new ApiError(403, "forbidden", "no create"));
  assert.deepEqual([gone, changed, forbidden], ["duplicate.gone", "duplicate.selectionChanged", "duplicate.forbidden"]);
  assert.equal(duplicateRefusal([10], names, fields, new ApiError(400, "invalid", "required", { notCopied: "code" })), "duplicate.notCopied");
  const other = new ApiError(400, "invalid", "projects are not duplicated");
  assert.equal(duplicateRefusal([10], names, fields, other), errorText(other), "anything else as any refused call");
});

// Duplicate with related records (ADR-0086).
const schema = /** @type {any} */ ({
  entityTypes: [
    { key: "shot", label: "Shot", labelPlural: "Shots", creatable: true, fields: [{ key: "code", label: "Code", type: "text" }] },
    {
      key: "task",
      label: "Task",
      labelPlural: "Tasks",
      creatable: true,
      fields: [
        { key: "entity", label: "Link", type: "entity", targets: ["shot", "asset"], settable: true },
        { key: "review", label: "Review shot", type: "entity", targets: ["shot"], settable: true },
      ],
    },
    { key: "note", label: "Note", labelPlural: "Notes", creatable: true, fields: [{ key: "links", label: "Links", type: "multi_entity", targets: ["shot"], settable: true }] },
    { key: "plate", label: "Plate", labelPlural: "Plates", creatable: false, fields: [{ key: "shot", label: "Shot", type: "entity", targets: ["asset"], settable: false }] },
    { key: "asset", label: "Asset", labelPlural: "Assets", creatable: true, fields: [] },
  ],
});

test("linked records may be copied when a creatable type has a single link the reader may set", () => {
  assert.equal(hasRelated(schema, schema.entityTypes[0]), true);
  assert.equal(hasRelated(schema, schema.entityTypes[4]), true, "task.entity targets assets too");
  const onlyNotes = { entityTypes: schema.entityTypes.filter((/** @type {any} */ t) => t.key !== "task") };
  assert.equal(hasRelated(onlyNotes, schema.entityTypes[0]), false, "a multi link is not a hierarchy");
  assert.equal(hasRelated(schema, { ...schema.entityTypes[0], creatable: false }), false, "no copy at all without the create right");
});

test("choices: only pairs with records, suggested first, the link named when a type links twice", () => {
  const related = [
    { type: "task", link: "review", count: 1 },
    { type: "note", link: "about", count: 0 },
    { type: "task", link: "entity", count: 12, suggested: true },
  ];
  const choices = relatedChoices(schema, related);
  assert.deepEqual(
    choices.map((c) => [c.value, c.suggested]),
    [
      ["task.entity", true],
      ["task.review", false],
    ],
  );
  // The translator is not loaded in tests: t() gives the key.
  assert.equal(choices[0]?.label, "duplicate.withChoiceVia");
  assert.equal(relatedChoices(schema, [{ type: "task", link: "entity", count: 3 }])[0]?.label, "duplicate.withChoice");
  assert.deepEqual(chosenPairs(["task.entity"], related, 2), { with: [{ type: "task", link: "entity" }], total: 14 });
  assert.deepEqual(chosenPairs([], related, 2), { with: [], total: 2 });
});

test("refusals of a copy with related records have their own texts", () => {
  const types = schema.entityTypes;
  const related = (/** @type {number} */ status) => new ApiError(status, "x", "the copy of Task #5 was refused", { related: { type: "task", id: 5, parent: 11, field: "entity", reason: "bad" } });
  assert.equal(duplicateRefusal([11], names, fields, related(400), types), "duplicate.refusedField");
  assert.equal(duplicateRefusal([11], names, fields, related(403), types), "duplicate.relatedForbidden");
  assert.equal(duplicateRefusal([11], names, fields, new ApiError(400, "invalid", "too many", { total: MAX_DUPLICATE_TOTAL + 1 }), types), "duplicate.tooManyRelated");
  assert.equal(duplicateRefusal([11], names, fields, new ApiError(400, "invalid", "loop", { loop: { type: "task", field: "deps" } }), types), "duplicate.loop");
  assert.equal(duplicateRefusal([11], names, fields, new ApiError(400, "invalid", "required", { notCopied: "x", notCopiedType: "task" }), types), "duplicate.notCopiedRelated");
});
