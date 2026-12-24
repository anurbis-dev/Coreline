import { test } from "node:test";
import assert from "node:assert/strict";
import { canCreateHere, canCreateLinked, createOp, formFields, formGroups, keptValues, linkValue, missingValues, namesField, pastedNames, unfillable } from "./create-form.js";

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
    field("brief", { editable: false, settable: true }),
    field("audit", { editable: true, settable: false }),
    field("off", { enabled: false }),
    field("sequence", { type: "entity", required: true }),
  ],
};

test("the create form offers values a new record can take here (ADR-0069)", () => {
  // What may be set on a new record counts, not what may be changed later.
  assert.deepEqual(formFields(/** @type {any} */ (type)).map((f) => f.key), ["code", "status", "cut_in", "brief", "sequence"]);
  assert.ok(formFields(/** @type {any} */ (type)).every((f) => f.editable === true));
});

test("the form layout groups fields; the name and required fields it leaves out come first", () => {
  const fields = formFields(/** @type {any} */ (type));
  assert.deepEqual(formGroups(/** @type {any} */ (type), fields, null).map((g) => g.fields.length), [5]);
  const groups = formGroups(/** @type {any} */ (type), fields, [{ title: "Cut", fields: ["cut_in", "status"] }]);
  assert.deepEqual(
    groups.map((g) => [g.title, g.fields.map((f) => f.key), g.collapsed, g.other]),
    [
      [null, ["code", "sequence"], false, false],
      ["Cut", ["cut_in", "status"], false, false],
      [null, ["brief"], true, true],
    ],
  );
  const some = formGroups(/** @type {any} */ (type), fields, [{ title: "Main", fields: ["code", "sequence", "status", "brief"] }]);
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
  // A required field the form cannot fill (a picture, a field the reader may not set) and without a default: no New.
  const withPicture = { ...type, fields: [...type.fields, field("plate", { type: "image", required: true })] };
  assert.deepEqual(unfillable(/** @type {any} */ (withPicture)).map((f) => f.key), ["plate"]);
  assert.equal(canCreateHere(/** @type {any} */ (withPicture), 4), false);
  const locked = { ...type, fields: [...type.fields, field("owner", { required: true, settable: false, settings: { default: "x" } })] };
  assert.equal(canCreateHere(/** @type {any} */ (locked), 4), true, "a default fills it");
});

test("New on a linked tab: created already linked, so the reader must be able to set the link", () => {
  const task = {
    ...type,
    key: "task",
    fields: [field("name", { required: true }), field("entity", { type: "entity" }), field("shots", { type: "multi_entity" }), field("owner_link", { type: "entity", settable: false })],
  };
  const ref = { type: "shot", id: 7 };
  assert.deepEqual(linkValue(/** @type {any} */ (task.fields[1]), ref), ref);
  assert.deepEqual(linkValue(/** @type {any} */ (task.fields[2]), ref), [ref]);
  assert.equal(canCreateLinked(/** @type {any} */ (task), /** @type {any} */ (task.fields[1]), 4), true);
  assert.equal(canCreateLinked(/** @type {any} */ (task), /** @type {any} */ (task.fields[3]), 4), false, "a link the reader may not set");
  assert.equal(canCreateLinked(/** @type {any} */ ({ ...task, creatable: false }), /** @type {any} */ (task.fields[1]), 4), false);
  assert.equal(canCreateLinked(/** @type {any} */ (task), /** @type {any} */ (task.fields[1]), null), false, "no project");
});

test("Create more keeps what was filled in advance and what was chosen, and clears what was typed", () => {
  const fields = [field("code"), field("status", { type: "status" }), field("sequence", { type: "entity" }), field("tags", { type: "tags" }), field("cut_in", { type: "number" }), field("assets", { type: "multi_entity" }), field("due", { type: "date" })];
  const seq = { type: "sequence", id: 4 };
  const values = { code: "sh010", status: "ip", sequence: seq, tags: ["hero"], cut_in: 1001, assets: [], due: "2026-12-31", brief: "x" };
  assert.deepEqual(keptValues(/** @type {any} */ (fields), values, {}), { status: "ip", sequence: seq, tags: ["hero"] });
  // A field filled in advance keeps what it holds now, even a typed one; one the person cleared stays cleared.
  assert.deepEqual(keptValues(/** @type {any} */ (fields), { code: "b", status: null, sequence: null }, { code: "a", sequence: seq }), { code: "b" });
});

test("a pasted list in the name field is a name per line; one line is just a name", () => {
  assert.deepEqual(pastedNames("sh010\r\n  sh020 \n\nsh030\n"), { names: ["sh010", "sh020", "sh030"], columns: 1 });
  // A spreadsheet range of two columns: the first column names the records.
  assert.deepEqual(pastedNames("sh010\tHero shot\nsh020\tWide\n"), { names: ["sh010", "sh020"], columns: 2 });
  assert.equal(pastedNames("sh010"), null);
  assert.equal(pastedNames("sh010\n\n"), null);
  assert.equal(namesField(/** @type {any} */ (type), formFields(/** @type {any} */ (type)))?.key, "code");
  const longName = { ...type, fields: type.fields.map((f) => (f.key === "code" ? { ...f, type: "longtext" } : f)) };
  assert.equal(namesField(/** @type {any} */ (longName), formFields(/** @type {any} */ (longName))), null);
});
