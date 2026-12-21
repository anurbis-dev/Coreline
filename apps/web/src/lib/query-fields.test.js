import { test } from "node:test";
import assert from "node:assert/strict";
import { derivedType, describeSpec, fieldOptions, linkOptions, sortOptions, specFrom } from "./query-fields.js";

/** @param {Partial<import("./schema.js").Field> & { key: string, type: string }} f */
const field = (f) => ({ label: f.key, required: false, filterable: false, unique: false, builtin: false, description: "", ...f });
/** @type {import("./schema.js").Schema} */
const schema = {
  version: 1,
  statusLists: {},
  entityTypes: [
    { key: "shot", label: "Shot", labelPlural: "Shots", projectScoped: true, description: "", core: false, projectDefault: true, searchable: true, displayField: "code", fields: [field({ key: "code", type: "text" }), field({ key: "n_tasks", type: "number", computed: true })] },
    {
      key: "task",
      label: "Task",
      labelPlural: "Tasks",
      projectScoped: true,
      description: "",
      core: false,
      projectDefault: true,
      searchable: true,
      displayField: "name",
      fields: [
        field({ key: "name", type: "text", label: "Name" }),
        field({ key: "entity", type: "entity", label: "Link", filterable: true, targets: ["shot", "asset"] }),
        field({ key: "loose", type: "entity", filterable: false, targets: ["shot"] }),
        field({ key: "assignees", type: "multi_entity", filterable: true, targets: ["person"] }),
        field({ key: "status", type: "status" }),
        field({ key: "bid", type: "number" }),
        field({ key: "frames", type: "timecode" }),
        field({ key: "due", type: "date" }),
        field({ key: "notes", type: "longtext" }),
        field({ key: "tags", type: "tags" }),
        field({ key: "shot_count", type: "number", computed: true }),
        field({ key: "created_at", type: "datetime", builtin: true }),
      ],
    },
  ],
};
const keys = (/** @type {{ key: string }[]} */ fs) => fs.map((f) => f.key);

test("links: fast-filter links to the parent only", () => {
  assert.deepEqual(linkOptions(schema, "shot").map((o) => o.value), ["task.entity"]);
  assert.deepEqual(linkOptions(schema, "person").map((o) => [o.value, o.typeLabel]), [["task.assignees", "Tasks"]]);
  assert.deepEqual(linkOptions(schema, "asset").map((o) => o.value), ["task.entity"]);
});

test("fields offered per operation, as the server checks them", () => {
  assert.deepEqual(fieldOptions(schema, "task", "count"), []);
  assert.deepEqual(keys(fieldOptions(schema, "task", "sum")), ["bid", "frames"]);
  assert.deepEqual(keys(fieldOptions(schema, "task", "max")), ["name", "bid", "frames", "due", "created_at"]);
  assert.deepEqual(keys(fieldOptions(schema, "task", "latest")), ["name", "status", "bid", "frames", "due", "created_at"]);
  assert.deepEqual(keys(sortOptions(schema, "task")), ["name", "status", "bid", "frames", "due", "created_at"]);
});

test("derived type and definitions from the form", () => {
  assert.equal(derivedType(schema, { type: "task", op: "count" }), "number");
  assert.equal(derivedType(schema, { type: "task", op: "latest", field: "status" }), "status");
  assert.equal(derivedType(schema, { type: "task", op: "avg", field: "frames" }), "number");
  assert.equal(derivedType(schema, { type: "task", op: "sum", field: "frames" }), "timecode");
  assert.equal(derivedType(schema, { type: "task", op: "max" }), null);

  assert.deepEqual(specFrom({ link: "task.entity", op: "count", field: "bid", sortField: "due" }), { type: "task", via: "entity", op: "count" });
  assert.deepEqual(specFrom({ link: "task.entity", op: "latest", field: "status", filter: { field: "name", op: "is", value: "x" }, sortField: "due", sortDir: "asc" }), {
    type: "task",
    via: "entity",
    op: "latest",
    field: "status",
    filter: { field: "name", op: "is", value: "x" },
    sort: [{ field: "due", dir: "asc" }],
  });
  assert.deepEqual(specFrom({ link: "task.entity", op: "sum", field: "bid", filter: null, sortField: "due" }), { type: "task", via: "entity", op: "sum", field: "bid" });
  assert.equal(specFrom({ link: "task.entity", op: "sum" }), null);
  assert.equal(specFrom({ op: "count" }), null);
  assert.deepEqual(describeSpec(schema, { type: "task", via: "entity", op: "sum", field: "bid", filter: {} }), { op: "sum", field: "bid", type: "Tasks", via: "Link", filtered: true });
});
