import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { exportSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("schema management", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const P1 = { type: "project", id: 1 };
  const P2 = { type: "project", id: 2 };

  const call = async (method: "GET" | "POST" | "PUT" | "PATCH", url: string, json?: unknown, who = "admin") => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const batch = (ops: unknown[], who = "admin") => call("POST", "/api/batch", { ops }, who);
  const schema = async (project?: number) => (await call("GET", `/api/schema${project ? `?project=${project}` : ""}`)).body;
  const typeOf = async (key: string, project?: number) => (await schema(project)).entityTypes.find((t: { key: string }) => t.key === key);
  const fieldOf = async (type: string, key: string) => (await typeOf(type))?.fields.find((f: { key: string }) => f.key === key);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress" }] });
    await meta.createEntityType(null, { key: "task", label: "Task", core: true });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createEntityType(null, { key: "asset", label: "Asset" });
    await meta.createEntityType(null, { key: "episode", label: "Episode", projectDefault: false });
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "notes", label: "Notes", type: "text" });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", settings: { statusList: "st" } });
    await meta.createField(null, "shot", { key: "kind", label: "Kind", type: "enum", settings: { values: [{ key: "cg", label: "CG" }, { key: "live", label: "Live" }] } });
    await meta.createField(null, "shot", { key: "link", label: "Link", type: "entity", settings: { targets: ["asset"] } });
    const auth = new AuthService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await new PermissionService(db.pool).saveRole("all", "All", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await new PermissionService(db.pool).assignRole("all", { userId: 2 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms: new PermissionService(db.pool), secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    assert.equal((await batch([{ op: "create", type: "project", fields: { name: "Moon" } }, { op: "create", type: "project", fields: { name: "Sun" } }])).status, 200);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("the new field types validate, normalize, and filter", async () => {
    const fields = [
      { key: "contact", label: "Contact", type: "email", filterable: true },
      { key: "color", label: "Color", type: "color" },
      { key: "budget", label: "Budget", type: "currency", filterable: true, settings: { currency: "EUR", decimals: 2 } },
      { key: "start_tc", label: "Start", type: "timecode", settings: { fps: 24 } },
      { key: "looks", label: "Looks", type: "multi_enum", filterable: true, settings: { values: [{ key: "day", label: "Day" }, { key: "night", label: "Night" }, { key: "rain", label: "Rain" }] } },
      { key: "thumb", label: "Thumbnail", type: "image" },
      { key: "frames", label: "Frames", type: "number", settings: { decimals: 0 } },
    ];
    for (const f of fields) assert.equal((await call("POST", "/api/schema/entity-types/shot/fields", f)).status, 201, f.key);
    assert.equal((await call("POST", "/api/schema/entity-types/shot/fields", { key: "bad", label: "Bad", type: "currency" })).status, 400, "currency needs a code");
    assert.equal((await call("POST", "/api/schema/entity-types/shot/fields", { key: "img2", label: "Img", type: "image", filterable: true })).status, 400);

    const ok = await batch([
      { op: "create", type: "shot", fields: { project: P1, code: "sh010", contact: " ann@studio.com ", color: "#A1B2C3", budget: 1234.567, start_tc: 86400, looks: ["rain", "day", "rain"], frames: 99.6 } },
      { op: "create", type: "shot", fields: { project: P1, code: "sh020", budget: 10, looks: ["night"] } },
    ]);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const r = ok.body.records[0].fields;
    assert.deepEqual(
      { contact: r.contact, color: r.color, budget: r.budget, start_tc: r.start_tc, looks: r.looks, frames: r.frames },
      { contact: "ann@studio.com", color: "#a1b2c3", budget: 1234.57, start_tc: 86400, looks: ["day", "rain"], frames: 100 },
    );
    for (const [field, value] of [["contact", "nope"], ["color", "red"], ["start_tc", 1.5], ["looks", ["snow"]]] as const) {
      assert.equal((await batch([{ op: "create", type: "shot", fields: { project: P1, [field]: value } }])).status, 400, field);
    }
    const q = async (filter: unknown) => { const r = await call("POST", "/api/query", { type: "shot", filter, sort: [{ field: "code" }] }); if (!r.body.records) throw new Error(JSON.stringify(r.body)); return r.body.records.map((x: { fields: { code: string } }) => x.fields.code); };
    assert.deepEqual(await q({ field: "looks", op: "contains", value: "rain" }), ["sh010"]);
    assert.deepEqual(await q({ field: "budget", op: "gt", value: 100 }), ["sh010"]);
    assert.deepEqual(await q({ field: "contact", op: "ends_with", value: "@studio.com" }), ["sh010"]);
    assert.equal((await call("POST", "/api/query", { type: "shot", filter: { field: "looks", op: "contains", value: "snow" } })).status, 400, "an unknown choice is a mistake in the filter");
  });

  test("types and fields are edited, reordered, and their choices extended or hidden but never removed", async () => {
    const t = await call("PATCH", "/api/schema/entity-types/shot", { label: "Shot", labelPlural: "Shots", description: "A camera cut", searchable: false, displayField: "code" });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    const shot = await typeOf("shot");
    assert.deepEqual({ plural: shot.labelPlural, searchable: shot.searchable, display: shot.displayField }, { plural: "Shots", searchable: false, display: "code" });
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot", { displayField: "budget" })).status, 400, "display field must be text");
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot", { label: "x" }, "ann")).status, 403);

    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/notes", { label: "Comments", description: "free text", required: true })).status, 200);
    assert.deepEqual(await fieldOf("shot", "notes").then((f) => [f.label, f.required, f.description]), ["Comments", true, "free text"]);
    await call("PATCH", "/api/schema/entity-types/shot/fields/notes", { required: false });

    const values = [{ key: "cg", label: "Full CG" }, { key: "live", label: "Live action", hidden: true }, { key: "mixed", label: "Mixed", color: "#ff8800" }];
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/kind", { settings: { values } })).status, 200);
    assert.deepEqual((await fieldOf("shot", "kind")).values, ["cg", "live", "mixed"]);
    const removed = await call("PATCH", "/api/schema/entity-types/shot/fields/kind", { settings: { values: [{ key: "cg", label: "CG" }] } });
    assert.equal(removed.status, 400);
    assert.match(removed.body.error.message, /hide them instead/);
    // A hidden choice stays valid on records.
    assert.equal((await batch([{ op: "create", type: "shot", fields: { project: P1, kind: "live" } }])).status, 200);

    const st = await call("PATCH", "/api/schema/status-lists/st", { statuses: [{ key: "ip", label: "Working", color: "#00aa00" }, { key: "wtg", label: "Waiting" }, { key: "hld", label: "On hold" }] });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    assert.deepEqual(st.body.statusLists.st.statuses.map((s: { key: string; label: string }) => `${s.key}:${s.label}`), ["ip:Working", "wtg:Waiting", "hld:On hold"]);
    assert.equal((await call("PATCH", "/api/schema/status-lists/st", { statuses: [{ key: "ip", label: "Working" }] })).status, 400);

    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/link", { settings: { targets: ["asset", "shot"] } })).status, 200);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/link", { settings: { targets: ["shot"] } })).status, 400, "targets cannot be removed");
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/code", { settings: { values: [] } })).status, 400);

    assert.equal((await call("PUT", "/api/schema/entity-types/shot/field-order", { fields: ["status", "code"] })).status, 200);
    const order = (await typeOf("shot")).fields.filter((f: { builtin: boolean }) => !f.builtin).map((f: { key: string }) => f.key);
    assert.deepEqual(order.slice(0, 4), ["status", "code", "thumbnail", "notes"]);
  });

  test("unique fields are checked against existing values and enforced per project", async () => {
    await batch([{ op: "create", type: "shot", fields: { project: P1, code: "sh010" } }]);
    const blocked = await call("PATCH", "/api/schema/entity-types/shot/fields/code", { unique: true });
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error.message, /"sh010" \(2\)/);
    const dup = (await call("POST", "/api/query", { type: "shot", filter: { field: "code", op: "is", value: "sh010" }, sort: [{ field: "id" }] })).body.records[1];
    await batch([{ op: "update", type: "shot", id: dup.id, version: dup.version, fields: { code: "sh011" } }]);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/code", { unique: true })).status, 200);
    const again = await batch([{ op: "create", type: "shot", fields: { project: P1, code: "sh010" } }]);
    assert.equal(again.status, 400);
    assert.equal(again.body.error.field, "code");
    assert.equal((await batch([{ op: "create", type: "shot", fields: { project: P2, code: "sh010" } }])).status, 200, "another project may use it");
    const moved = (await call("POST", "/api/query", { type: "shot", filter: { field: "code", op: "is", value: "sh011" } })).body.records[0];
    assert.equal((await batch([{ op: "update", type: "shot", id: moved.id, version: moved.version, fields: { code: "sh010" } }])).status, 400);
    // Concurrent writers: the unique index decides, and the loser gets a validation error, not a server error.
    const racing = await Promise.all([1, 2, 3].map(() => batch([{ op: "create", type: "shot", fields: { project: P2, code: "race" } }])));
    assert.deepEqual(racing.map((r) => r.status).sort(), [200, 400, 400]);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/looks", { unique: true })).status, 400, "lists cannot be unique");
  });

  test("retired fields and types disappear with their data kept, and come back on restore", async () => {
    assert.equal((await call("POST", "/api/schema/entity-types/shot/fields/notes/retire")).status, 200);
    assert.equal(await fieldOf("shot", "notes"), undefined);
    const rec = (await batch([{ op: "create", type: "shot", fields: { project: P1, code: "keep" } }])).body.records[0];
    assert.equal((await batch([{ op: "update", type: "shot", id: rec.id, version: rec.version, fields: { notes: "x" } }])).status, 400, "a retired field cannot be written");
    assert.equal((await call("POST", "/api/schema/entity-types/shot/fields/id/retire")).status, 400);
    assert.equal((await call("POST", "/api/schema/entity-types/shot/fields/notes/restore")).status, 200);
    assert.equal((await fieldOf("shot", "notes")).label, "Comments");

    const retiredList = await call("POST", "/api/schema/entity-types/asset/retire");
    assert.equal(retiredList.status, 200);
    assert.equal(await typeOf("asset"), undefined);
    assert.deepEqual((await call("GET", "/api/schema/retired")).body.entityTypes.map((t: { key: string }) => t.key), ["asset"]);
    assert.equal((await call("POST", "/api/schema/entity-types/task/retire")).status, 400, "base types cannot be retired");
    assert.equal((await call("POST", "/api/schema/entity-types/project/retire")).status, 400);
    assert.equal((await call("POST", "/api/schema/entity-types/asset/restore")).status, 200);
    assert.ok(await typeOf("asset"));
  });

  test("projects enable the types they use; base and global types are always there", async () => {
    assert.equal((await typeOf("episode", 1)).enabled, false);
    assert.equal((await typeOf("episode", 1)).enabledOverride, null, "follows the type's default");
    assert.equal((await typeOf("shot", 1)).enabled, true);
    assert.equal((await typeOf("person", 1)).enabled, undefined, "global types are not switched");
    assert.equal((await typeOf("person", 1)).enabledOverride, undefined);
    const off = await batch([{ op: "create", type: "episode", fields: { project: P1 } }]);
    assert.equal(off.status, 400);
    assert.match(off.body.error.message, /not enabled in project 1/);
    assert.equal((await call("PUT", "/api/projects/1/entity-types", { types: { episode: true, shot: false } })).status, 200);
    assert.equal((await typeOf("episode", 1)).enabledOverride, true);
    assert.equal((await typeOf("shot", 1)).enabledOverride, false);
    assert.equal((await typeOf("task", 1)).enabledOverride, null, "base types have no switch");
    assert.equal((await batch([{ op: "create", type: "episode", fields: { project: P1 } }])).status, 200);
    assert.equal((await batch([{ op: "create", type: "shot", fields: { project: P1, code: "nope" } }])).status, 400);
    assert.equal((await batch([{ op: "create", type: "shot", fields: { project: P2, code: "fine" } }])).status, 200, "other projects keep the default");
    // Existing shots in project 1 stay readable and editable.
    const existing = (await call("POST", "/api/query", { type: "shot", filter: { field: "code", op: "is", value: "keep" } })).body.records[0];
    assert.equal((await batch([{ op: "update", type: "shot", id: existing.id, version: existing.version, fields: { notes: "still here" } }])).status, 200);
    assert.equal((await call("PUT", "/api/projects/1/entity-types", { types: { task: false } })).status, 400, "base types stay enabled");
    assert.equal((await call("PUT", "/api/projects/1/entity-types", { types: { person: false } })).status, 400);
    assert.equal((await call("PUT", "/api/projects/1/entity-types", { types: { shot: null } })).status, 200);
    assert.equal((await typeOf("shot", 1)).enabled, true, "back to the default");
    assert.equal((await typeOf("shot", 1)).enabledOverride, null);
    assert.equal((await call("PUT", "/api/projects/99/entity-types", { types: { shot: true } })).status, 400);
  });

  test("export carries the new type and field settings", async () => {
    const doc = await exportSchema(db.pool);
    const task = doc.entityTypes.find((t) => t.key === "task")!;
    const episode = doc.entityTypes.find((t) => t.key === "episode")!;
    assert.equal(task.core, true);
    assert.equal(episode.projectDefault, false);
    assert.equal(doc.entityTypes.find((t) => t.key === "shot")!.searchable, false);
    assert.equal(doc.statusLists.find((l) => l.key === "st")!.statuses.length, 3);
  });
});
