import { test } from "node:test";
import assert from "node:assert/strict";
import { canCreateHere, createOp, formFields, formGroups, missingValues } from "./create-form.js";

const field = (key, extra = {}) => ({ key, label: key, type: "text", required: false, builtin: false, ...extra });
const type = {
  key: "shot",
  label: "Shot",
  projectScoped: true,
  creatable: true,
  displayField: "code",
  fields: [
    field("id", { builtin: true }),
    field("project", { builtin: true, type: "entity" }),
    field("code", { required: true }),
    field("status", { type: "status", settings: { default: "wtg" }, required: true }),
    field("cut_in", { type: "number" }),
    field("thumb", { type: "image" }),
    field("total", { computed: true }),
    field("locked", { editable: false }),
    field("off", { enabled: false }),
    field("sequence", { type: "entity", required: true }),
  ],
};

test("the create form offers values a new record can take here (ADR-0069)", () => {
  assert.deepEqual(formFields(/** @type {any} */ (type)).map((f) => f.key), ["code", "status", "cut_in", "sequence"]);
});

test("the form layout groups fields; the name and required fields it leaves out come first", () => {
  const fields = formFields(/** @type {any} */ (type));
  assert.deepEqual(formGroups(/** @type {any} */ (type), fields, null).map((g) => g.fields.length), [4]);
  const groups = formGroups(/** @type {any} */ (type), fields, [{ title: "Cut", fields: ["cut_in", "status"] }]);
  assert.deepEqual(
    groups.map((g) => [g.title, g.fields.map((f) => f.key), g.collapsed, g.other]),
    [
      [null, ["code", "sequence"], false, false],
      ["Cut", ["cut_in", "status"], false, false],
    ],
  );
  const some = formGroups(/** @type {any} */ (type), fields, [{ title: "Main", fields: ["code", "sequence", "status"] }]);
  assert.deepEqual(some.map((g) => [g.title, g.other, g.collapsed]), [["Main", false, false], [null, true, true]]);
});

test("required values without a default must be given; the operation leaves out empty values and adds the project", () => {
  const fields = formFields(/** @type {any} */ (type));
  assert.deepEqual(missingValues(fields, { code: "", sequence: [] }).map((f) => f.key), ["code", "sequence"]);
  assert.deepEqual(missingValues(fields, { code: "sh010", sequence: { type: "sequence", id: 1 } }), []);
  assert.deepEqual(createOp(/** @type {any} */ (type), 4, { code: "sh010", cut_in: null, status: "" }), { op: "create", type: "shot", fields: { code: "sh010", project: { type: "project", id: 4 } } });
});

test("New is offered where the reader may create and the type is used", () => {
  assert.equal(canCreateHere(/** @type {any} */ (type), 4), true);
  assert.equal(canCreateHere(/** @type {any} */ (type), null), false);
  assert.equal(canCreateHere(/** @type {any} */ ({ ...type, enabled: false }), 4), false);
  assert.equal(canCreateHere(/** @type {any} */ ({ ...type, creatable: false }), 4), false);
  assert.equal(canCreateHere(/** @type {any} */ ({ ...type, creatable: undefined }), 4), false);
  assert.equal(canCreateHere(/** @type {any} */ ({ ...type, projectScoped: false }), null), true);
});
