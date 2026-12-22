import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api.js";
import { canDuplicate, duplicateRefusal } from "./duplicate.js";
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
