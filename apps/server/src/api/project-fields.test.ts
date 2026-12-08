import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { exportSchema, importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

// Per-project field switches (ADR-0031).
describe("per-project field switches", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  /** A second server on the same database, to see its cached schema follow the switches. */
  let other: FastifyInstance;
  const tokens: Record<string, string> = {};
  const P = (id: number) => ({ type: "project", id });

  const call = async (method: "GET" | "POST" | "PUT" | "PATCH", url: string, json?: unknown, server = app) => {
    const res = await server.inject({ method, url, headers: { authorization: `Bearer ${tokens.admin}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const batch = (ops: unknown[], server = app) => call("POST", "/api/batch", { ops }, server);
  const fieldIn = async (type: string, key: string, project?: number, server = app) =>
    (await call("GET", `/api/schema${project ? `?project=${project}` : ""}`, undefined, server)).body.entityTypes
      .find((t: { key: string }) => t.key === type)
      .fields.find((f: { key: string }) => f.key === key);
  const switchFields = (project: number, fields: Record<string, boolean | null>) => call("PUT", `/api/projects/${project}/fields`, { fields });
  const version = async () => Number((await db.pool.query("SELECT version FROM meta_version")).rows[0].version);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createEntityType(null, { key: "version", label: "Version" });
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "notes", label: "Notes", type: "text" });
    await meta.createField(null, "shot", { key: "stereo", label: "Stereo eye", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "eye", label: "Eye", type: "text", settings: { default: "left" } });
    await meta.createField(null, "shot", { key: "cut", label: "Cut", type: "number", required: true });
    await meta.createField(null, "shot", { key: "frames", label: "Frames", type: "number" });
    await meta.createField(null, "version", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "version", { key: "shot", label: "Shot", type: "entity", settings: { targets: ["shot"] } });
    await meta.createField(null, "version", { key: "media", label: "Media", type: "file" });
    await meta.createField(null, "version", { key: "comment", label: "Comment", type: "text" });
    await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
    // Shots show the media of their latest version: both version fields are always used.
    await meta.updateEntityType(null, "shot", { thumbnail: [{ field: "thumbnail" }, { latest: { type: "version", via: "shot", field: "media" } }] });
    const auth = new AuthService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const api = { pool: db.pool, meta, auth, perms: new PermissionService(db.pool), secureCookies: false };
    app = buildApp({ checkDatabase: async () => {}, version: "test", api });
    other = buildApp({ checkDatabase: async () => {}, version: "test", api: { ...api, meta: new MetaService(db.pool), perms: new PermissionService(db.pool) } });
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    const projects = await batch(["Moon", "Sun", "Mars"].map((name) => ({ op: "create", type: "project", fields: { name } })));
    assert.equal(projects.status, 200);
  });
  after(async () => {
    await app.close();
    await other.close();
    await db.drop();
  });

  test("the schema marks fields with their default, why they are always used, and their state in a project", async () => {
    const stereo = await fieldIn("shot", "stereo", 1);
    assert.deepEqual([stereo.projectDefault, stereo.alwaysOn, stereo.enabled, stereo.enabledOverride], [true, null, true, null]);
    assert.equal((await fieldIn("shot", "stereo")).enabled, undefined, "without a project there is no state");
    const reasons = Object.fromEntries(["id", "project", "code", "cut", "thumbnail", "notes"].map((k) => [k, null]));
    for (const k of Object.keys(reasons)) reasons[k] = (await fieldIn("shot", k, 1)).alwaysOn;
    assert.deepEqual(reasons, { id: "builtin", project: "builtin", code: "display", cut: "required", thumbnail: "thumbnail", notes: null });
    assert.equal((await fieldIn("version", "media", 1)).alwaysOn, "thumbnail", "a latest source of another type");
    assert.equal((await fieldIn("version", "shot", 1)).alwaysOn, "thumbnail");
    assert.equal((await fieldIn("version", "comment", 1)).alwaysOn, null);
    const name = await fieldIn("person", "name", 1);
    assert.deepEqual([name.projectDefault, name.enabled], [undefined, undefined], "fields of global types are not switched");
  });

  test("switching a field off refuses writes in that project only; values stay readable and filterable", async () => {
    const made = await batch([
      { op: "create", type: "shot", fields: { project: P(1), code: "sh010", cut: 1, stereo: "left" } },
      { op: "create", type: "shot", fields: { project: P(2), code: "sh020", cut: 1, stereo: "right" } },
    ]);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const [moonShot, sunShot] = made.body.records;
    const before = await version();
    const off = await switchFields(1, { "shot.stereo": false, "shot.eye": false });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    const answered = off.body.entityTypes.find((t: { key: string }) => t.key === "shot").fields.find((f: { key: string }) => f.key === "stereo");
    assert.deepEqual([answered.enabled, answered.enabledOverride], [false, false], "the answer is the project's schema");
    assert.equal(await version(), before + 1, "one schema version");
    const event = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_schema' ORDER BY seq DESC LIMIT 1")).rows[0].changes;
    assert.deepEqual(event.project_fields, [null, { project: 1, "shot.stereo": false, "shot.eye": false }]);
    // The other server's cached schema follows the version.
    assert.equal((await fieldIn("shot", "stereo", 1, other)).enabled, false);
    assert.equal((await fieldIn("shot", "stereo", 2)).enabled, true, "other projects keep the default");

    const refused = await batch([{ op: "create", type: "shot", fields: { project: P(1), code: "sh030", cut: 1, stereo: "left" } }], other);
    assert.equal(refused.status, 400);
    assert.match(refused.body.error.message, /field "stereo": not used in project 1/);
    assert.equal((await batch([{ op: "create", type: "shot", fields: { project: P(1), code: "sh031", cut: 1, stereo: null } }])).status, 400, "an explicit null is a write too");
    assert.equal((await batch([{ op: "create", type: "shot", fields: { project: P(2), code: "sh040", cut: 1, stereo: "left" } }])).status, 200);
    const update = (fields: Record<string, unknown>, rec = moonShot) => batch([{ op: "update", type: "shot", id: rec.id, version: rec.version, fields }]);
    assert.equal((await update({ stereo: "both" })).status, 400);
    const notes = await update({ notes: "fine" });
    assert.equal(notes.status, 200, "other fields of the record stay editable");
    // Moving a record with a value into the project keeps the value, but the move may not write the field.
    assert.equal((await update({ project: P(1), stereo: "x" }, sunShot)).status, 400);
    const moved = await update({ project: P(1) }, sunShot);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.records[0].fields.stereo, "right");
    // Reads, filters, and sorts still see the stored values.
    const found = await call("POST", "/api/query", { type: "shot", filter: { and: [{ field: "project", op: "is", value: P(1) }, { field: "stereo", op: "is_not_null" }] }, sort: [{ field: "stereo" }] });
    assert.equal(found.status, 200, JSON.stringify(found.body));
    assert.deepEqual(found.body.records.map((r: { fields: { stereo: string } }) => r.fields.stereo), ["left", "right"]);
    const back = await update({ project: P(2) }, moved.body.records[0]);
    assert.equal(back.status, 200);
  });

  test("defaults are not applied where a field is off", async () => {
    const r = await batch([
      { op: "create", type: "shot", fields: { project: P(1), code: "d1", cut: 1 } },
      { op: "create", type: "shot", fields: { project: P(2), code: "d2", cut: 1 } },
    ]);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.records[0].fields.eye ?? null, null);
    assert.equal(r.body.records[1].fields.eye, "left");
  });

  test("always-used fields, built-in fields, and global types cannot be switched off", async () => {
    for (const [key, message] of [
      ["shot.code", /shot.code is always used: it is the display field/],
      ["shot.cut", /it is required/],
      ["shot.thumbnail", /it is a thumbnail source/],
      ["version.media", /thumbnail source/],
      ["shot.id", /built-in field/],
      ["person.name", /not project-scoped/],
      ["shot.nope", /unknown field/],
      ["nope.code", /unknown entity type/],
    ] as const) {
      const r = await switchFields(1, { [key]: false });
      assert.equal(r.status, 400, key);
      assert.match(r.body.error.message, message, key);
    }
    assert.equal((await switchFields(1, { shot: false } as never)).status, 400, "keys are type.field");
    assert.equal((await switchFields(99, { "shot.notes": false })).status, 400, "unknown project");
    assert.equal((await switchFields(1, { "shot.code": true })).status, 200, "switching on is harmless");
    // A field that becomes required is used everywhere; its switch applies again when it stops being required.
    assert.equal((await switchFields(1, { "shot.notes": false })).status, 200);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/notes", { required: true })).status, 200);
    assert.equal((await fieldIn("shot", "notes", 1)).enabled, true);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/notes", { required: false })).status, 200);
    assert.deepEqual([(await fieldIn("shot", "notes", 1)).enabled, (await fieldIn("shot", "notes", 1)).enabledOverride], [false, false]);
    assert.equal((await switchFields(1, { "shot.notes": null, "shot.code": null })).status, 200);
    assert.deepEqual([(await fieldIn("shot", "notes", 1)).enabled, (await fieldIn("shot", "notes", 1)).enabledOverride], [true, null], "back to the default");
  });

  test("projectDefault decides for projects without a switch", async () => {
    const created = await call("POST", "/api/schema/entity-types/shot/fields", { key: "rig", label: "Rig", type: "text", projectDefault: false });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual([(await fieldIn("shot", "rig", 1)).enabled, (await fieldIn("shot", "rig", 3)).enabled], [false, false]);
    assert.equal((await switchFields(3, { "shot.rig": true })).status, 200);
    assert.equal((await batch([{ op: "create", type: "shot", fields: { project: P(3), code: "r1", cut: 1, rig: "a" } }])).status, 200);
    assert.equal((await batch([{ op: "create", type: "shot", fields: { project: P(1), code: "r2", cut: 1, rig: "a" } }])).status, 400);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/rig", { projectDefault: true })).status, 200);
    assert.equal((await fieldIn("shot", "rig", 1)).enabled, true);
    const refused = await call("PATCH", "/api/schema/entity-types/shot/fields/code", { projectDefault: false });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error.message, /display field/);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/cut", { projectDefault: false })).status, 400, "required");
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/notes", { projectDefault: false, required: true })).status, 400, "required by the same patch");
    assert.equal((await call("PATCH", "/api/schema/entity-types/person/fields/name", { projectDefault: false })).status, 400, "global type");

    assert.equal((await call("POST", "/api/schema/entity-types/person/fields", { key: "nick", label: "Nick", type: "text", projectDefault: false })).status, 400);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/rig", { projectDefault: false })).status, 200);
    const doc = await exportSchema(db.pool);
    const rig = doc.entityTypes.find((t) => t.key === "shot")!.fields.find((f) => f.key === "rig")!;
    assert.equal(rig.projectDefault, false, "export carries it");
    assert.equal(doc.entityTypes.find((t) => t.key === "shot")!.fields.find((f) => f.key === "code")!.projectDefault, undefined);
  });

  test("an exported required field that is off in new projects imports cleanly", async () => {
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/rig", { required: true })).status, 200);
    const doc = await exportSchema(db.pool);
    const rig = doc.entityTypes.find((t) => t.key === "shot")!.fields.find((f) => f.key === "rig")!;
    assert.deepEqual([rig.required, rig.projectDefault], [true, false]);
    const target = await createTestDb();
    try {
      const meta = new MetaService(target.pool);
      await meta.ensureBuiltins();
      await importSchema(target.pool, meta, null, doc);
      const loaded = await meta.load();
      const f = loaded.types.get("shot")!.fields.get("rig")!;
      assert.deepEqual([f.required, f.projectDefault, f.alwaysOn], [true, false, "required"]);
    } finally {
      await target.drop();
    }
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/rig", { required: false })).status, 200);
    assert.equal((await fieldIn("shot", "rig", 1)).enabled, false, "off again once it is not required");
  });

  test("a computed change on a switched-off field is refused even when the value is empty", async () => {
    const r = await batch([{ op: "create", type: "shot", fields: { project: P(1), code: "c1", cut: 1 } }]);
    const shot = r.body.records[0];
    assert.equal((await switchFields(1, { "shot.frames": false })).status, 200);
    const refused = await batch([{ op: "update", type: "shot", id: shot.id, version: shot.version, fields: {}, compute: { frames: { add: 1 } } }]);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.error.message, /field "frames": not used in project 1/);
    assert.equal((await switchFields(1, { "shot.frames": null })).status, 200);
  });

  test("undo checks fields against the current project when the move itself is not undone", async () => {
    const r = await batch([{ op: "create", type: "shot", fields: { project: P(1), code: "m1", cut: 1 } }]);
    const shot = r.body.records[0];
    const edit = await call("POST", "/api/bulk/update", { type: "shot", ids: [shot.id], set: { project: P(2), notes: "moved" } });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    assert.equal((await call("POST", "/api/bulk/update", { type: "shot", ids: [shot.id], set: { project: P(3) } })).status, 200);
    assert.equal((await switchFields(3, { "shot.notes": false })).status, 200);
    const undone = await call("POST", "/api/undo", { tx: edit.body.tx, partial: true });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    const reasons = Object.fromEntries(undone.body.conflicts.map((c: { field: string; reason: string }) => [c.field, c.reason]));
    assert.deepEqual(reasons, { project: "changed again since", notes: "not used in project 3" });
    assert.equal((await switchFields(3, { "shot.notes": null })).status, 200);
  });

  test("undo reports a field that is off in the record's project as a conflict", async () => {
    const r = await batch([{ op: "create", type: "shot", fields: { project: P(2), code: "u1", cut: 1 } }]);
    const shot = r.body.records[0];
    const edit = await call("POST", "/api/bulk/update", { type: "shot", ids: [shot.id], set: { stereo: "left", notes: "n" } });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    assert.equal((await switchFields(2, { "shot.stereo": false })).status, 200);
    const blocked = await call("POST", "/api/undo", { tx: edit.body.tx });
    assert.equal(blocked.status, 409);
    assert.deepEqual(blocked.body.error.details.conflicts, [{ type: "shot", id: shot.id, field: "stereo", reason: "not used in project 2" }]);
    const partial = await call("POST", "/api/undo", { tx: edit.body.tx, partial: true });
    assert.equal(partial.status, 200, JSON.stringify(partial.body));
    const now = (await call("GET", `/api/records/shot/${shot.id}`)).body;
    assert.deepEqual([now.fields.stereo, now.fields.notes ?? null], ["left", null]);
    assert.equal((await switchFields(2, { "shot.stereo": null })).status, 200);
  });

  test("copying settings copies field switches and makes clients reload", async () => {
    // Mars (3) has its own switch for rig; Moon (1) has stereo and eye off.
    const before = await version();
    const copied = await call("POST", "/api/projects/3/copy-settings", { from: 1 });
    assert.equal(copied.status, 200, JSON.stringify(copied.body));
    assert.equal(copied.body.fields, 2);
    assert.equal(await version(), before + 1);
    assert.equal((await fieldIn("shot", "stereo", 3, other)).enabled, false);
    assert.equal((await fieldIn("shot", "rig", 3)).enabledOverride, null, "the target's own switches are replaced");
    // A source without switches only drops the target's: still a schema event.
    const again = await version();
    const cleared = await call("POST", "/api/projects/3/copy-settings", { from: 2 });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.fields, 0);
    assert.equal(await version(), again + 1);
    assert.equal((await fieldIn("shot", "stereo", 3, other)).enabled, true);
    const event = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_schema' ORDER BY seq DESC LIMIT 1")).rows[0].changes;
    assert.deepEqual(event, { project_fields: [null, { project: 3, copiedFrom: 2 }], types: "all" });
  });
});
