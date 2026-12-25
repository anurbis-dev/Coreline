import { test } from "node:test";
import assert from "node:assert/strict";
import type { FieldMeta, LoadedSchema } from "../meta/meta.ts";
import { checkSharingShape, clientReadable, DEFAULT_CLIENT_SHARING, resolveSharing } from "./config.ts";

const field = (key: string, type: string, extra: Partial<FieldMeta> = {}): FieldMeta =>
  ({
    def: { key, type, ...(type === "multi_entity" || type === "entity" ? { targets: ["version"] } : {}) },
    label: key,
    required: false,
    filterable: true,
    storage: { kind: "json" },
    builtin: false,
    description: "",
    unique: false,
    settings: {},
    projectDefault: true,
    alwaysOn: null,
    ...extra,
  }) as unknown as FieldMeta;

const schemaOf = (types: Record<string, FieldMeta[]>): LoadedSchema =>
  ({
    version: 1,
    types: new Map(Object.entries(types).map(([key, fields]) => [key, { key, projectScoped: key !== "project", fields: new Map(fields.map((f) => [f.def.key, f])) }])),
    schema: {},
  }) as unknown as LoadedSchema;

test("only stored, unlinked, non-finance fields are readable by clients", () => {
  assert.equal(clientReadable(field("code", "text")), true);
  assert.equal(clientReadable(field("media", "file", { storage: { kind: "column", column: "c_media" } } as Partial<FieldMeta>)), true);
  assert.equal(clientReadable(field("artist", "entity")), false);
  assert.equal(clientReadable(field("links", "multi_entity")), false);
  assert.equal(clientReadable(field("cost", "currency", { settings: { finance: true } })), false);
  assert.equal(clientReadable(field("n", "number", { storage: { kind: "query" } } as unknown as Partial<FieldMeta>)), false);
  assert.equal(clientReadable(field("f", "text", { storage: { kind: "formula" } } as unknown as Partial<FieldMeta>)), false);
  assert.equal(clientReadable(field("id", "number", { builtin: true })), false, "built-ins are always shown and never listed");
});

test("the setting's shape is checked", () => {
  assert.equal(checkSharingShape(DEFAULT_CLIENT_SHARING), null);
  assert.match(checkSharingShape({ ...DEFAULT_CLIENT_SHARING, extra: 1 })!, /unknown key/);
  assert.match(checkSharingShape({ ...DEFAULT_CLIENT_SHARING, containers: [{ type: "playlist" }] })!, /containers\[0\]/);
  assert.match(checkSharingShape({ ...DEFAULT_CLIENT_SHARING, containers: [{ type: "playlist", items: "versions", fields: [] }] })!, /flag field/);
  assert.match(checkSharingShape({ ...DEFAULT_CLIENT_SHARING, items: { version: { fields: ["Bad Key"] } } })!, /items\.version/);
});

test("resolving leaves out what no longer qualifies, never widening", () => {
  const schema = schemaOf({
    project: [field("name", "text"), field("budget", "currency", { settings: { finance: true } })],
    playlist: [
      field("code", "text"),
      field("owner", "entity"),
      field("versions", "multi_entity"),
      field("client_review", "checkbox"),
      field("approved", "checkbox", { storage: { kind: "formula" }, def: { key: "approved", type: "checkbox", computed: true } } as unknown as Partial<FieldMeta>),
    ],
    version: [field("code", "text"), field("total", "number", { storage: { kind: "formula" }, def: { key: "total", type: "number", computed: true } } as unknown as Partial<FieldMeta>)],
  });
  const r = resolveSharing(schema, {
    containers: [{ type: "playlist", items: "versions", flag: "client_review", fields: ["code", "owner", "gone"] }, { type: "missing", items: "x", flag: "x", fields: [] }],
    items: { version: { fields: ["code", "total"] } },
    project: { fields: ["name", "budget"] },
  });
  assert.deepEqual([...r.containers.get("playlist")!.fields], ["code"]);
  assert.equal(r.containers.get("playlist")!.itemType, "version");
  assert.equal(r.containers.get("playlist")!.flag, "client_review");
  assert.deepEqual([...r.items.get("version")!], ["code"]);
  assert.deepEqual([...r.project], ["name"]);
  assert.equal(r.containers.has("missing"), false);
  assert.equal(r.problems.length, 5, r.problems.join("\n"));
  // A list whose item type is not configured shares nothing.
  const none = resolveSharing(schema, { containers: [{ type: "playlist", items: "versions", flag: "client_review", fields: [] }], items: {}, project: { fields: [] } });
  assert.equal(none.containers.size, 0);
  // The flag must be a stored checkbox: not text, not computed, not missing. Without it nothing is on the site.
  for (const flag of ["code", "approved", "gone"]) {
    const bad = resolveSharing(schema, { containers: [{ type: "playlist", items: "versions", flag, fields: [] }], items: { version: { fields: [] } }, project: { fields: [] } });
    assert.equal(bad.containers.size, 0, flag);
    assert.match(bad.problems.join("\n"), new RegExp(`playlist\\.${flag}: not a stored checkbox`));
  }
});

test("a client decision can never be a container's client site flag", () => {
  const schema = schemaOf({
    project: [field("name", "text")],
    playlist: [field("versions", "multi_entity", { def: { key: "versions", type: "multi_entity", targets: ["playlist"] } } as unknown as Partial<FieldMeta>), field("client_review", "checkbox")],
  });
  const r = resolveSharing(schema, {
    containers: [{ type: "playlist", items: "versions", flag: "client_review", fields: [] }],
    items: { playlist: { fields: [], decision: { field: "client_review", approve: "a", changes: "b" } } },
    project: { fields: [] },
  });
  assert.equal(r.decisions.size, 0);
  assert.match(r.problems.join("\n"), /client site flag/);
});
