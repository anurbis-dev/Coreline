import { test } from "node:test";
import assert from "node:assert/strict";
import { derivedType, describeSpec, fieldOptions, linkOptions, sameSpec, sortOptions, specFrom, withoutComputed } from "./query-fields.js";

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

test("built-in links count, sorts keep every key and their direction, the filter schema has no query fields", () => {
  const withProject = structuredClone(schema);
  withProject.entityTypes[0]?.fields.push(field({ key: "project", type: "entity", builtin: true, filterable: true, targets: ["project"] }));
  assert.deepEqual(linkOptions(withProject, "project").map((o) => o.value), ["shot.project"]);
  assert.deepEqual(specFrom({ link: "task.entity", op: "latest", field: "status", sortField: "due", sortDir: "asc", sortRest: [{ field: "name", dir: "desc" }] })?.sort, [
    { field: "due", dir: "asc" },
    { field: "name", dir: "desc" },
  ]);
  /** @type {import("./query-fields.js").QuerySpec} */
  const stored = { type: "task", via: "entity", op: "latest", field: "status", filter: { field: "name", op: "is", value: "a" }, sort: [{ field: "due" }] };
  assert.equal(sameSpec(stored, { ...stored, sort: [{ field: "due", dir: "asc" }] }), true);
  assert.equal(sameSpec(stored, { ...stored, sort: [{ field: "due", dir: "desc" }] }), false);
  assert.equal(sameSpec(stored, { ...stored, filter: { field: "name", op: "is", value: "b" } }), false);
  assert.equal(sameSpec({ op: "count", via: "entity", type: "task" }, { type: "task", via: "entity", op: "count" }), true);
  assert.deepEqual(keys(withoutComputed(schema).entityTypes[1]?.fields ?? []).includes("shot_count"), false);
});

test("query fields are offered for panel sections, summaries and chart groups", async () => {
  const { sectionKind } = await import("./filter-panel.js");
  const { summaryOps } = await import("./summaries.js");
  const { groupFields, measureFields } = await import("./charts.js");
  const count = field({ key: "n_tasks", type: "number", computed: true });
  const latest = field({ key: "anim_status", type: "status", computed: true });
  assert.equal(sectionKind(count), "number");
  assert.equal(sectionKind(latest), "values");
  assert.ok(summaryOps(count).includes("sum"));
  // Not stored, so not a fast filter, but it groups and sums like one.
  assert.deepEqual(groupFields([latest], "bar").map((f) => f.key), ["anim_status"]);
  assert.deepEqual(measureFields([count]).map((f) => f.key), ["n_tasks"]);
});

test("default panel sections leave query fields out; people add them by hand", async () => {
  const { defaultSections } = await import("./filter-panel.js");
  const shot = structuredClone(schema.entityTypes[0]);
  shot.fields.push(field({ key: "status", type: "status" }), field({ key: "anim_status", type: "status", computed: true }));
  assert.deepEqual(defaultSections(shot, null).map((s) => s.field), ["status"]);
});

test("latest may read the record itself, as a link (ADR-0097)", () => {
  assert.equal(derivedType(schema, { type: "task", op: "latest" }), "entity");
  assert.deepEqual(specFrom({ link: "task.entity", op: "latest", field: "" }), { type: "task", via: "entity", op: "latest" });
  assert.deepEqual(specFrom({ link: "task.entity", op: "latest", sortField: "due" }), { type: "task", via: "entity", op: "latest", sort: [{ field: "due", dir: "desc" }] });
});
