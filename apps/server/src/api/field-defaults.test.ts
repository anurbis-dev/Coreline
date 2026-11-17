// Default values for fields (ADR-0030): set and checked through the schema API, applied on create.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { exportSchema, planImport } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("field defaults", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const P1 = { type: "project", id: 1 };

  const call = async (method: "GET" | "POST" | "PATCH" | "PUT", url: string, json?: unknown, who = "admin") => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const setDefault = (field: string, value: unknown, type = "task") => call("PATCH", `/api/schema/entity-types/${type}/fields/${field}`, { settings: { default: value } });
  const create = async (fields: Record<string, unknown>, who = "admin", timeZone?: string) => {
    const r = await call("POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: P1, ...fields } }], ...(timeZone ? { timeZone } : {}) }, who);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records[0] as { id: number; fields: Record<string, unknown> };
  };
  const fieldOf = async (key: string, who = "admin") => {
    const s = (await call("GET", "/api/schema", undefined, who)).body;
    return s.entityTypes.find((t: { key: string }) => t.key === "task").fields.find((f: { key: string }) => f.key === key);
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress" }, { key: "old", label: "Old", hidden: true }] });
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createEntityType(null, { key: "step", label: "Step", projectScoped: false });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "step", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text", required: true });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "task", { key: "priority", label: "Priority", type: "enum", settings: { values: [{ key: "low", label: "Low" }, { key: "normal", label: "Normal" }, { key: "gone", label: "Gone", hidden: true }] } });
    await meta.createField(null, "task", { key: "bid", label: "Bid", type: "number", settings: { decimals: 1 } });
    await meta.createField(null, "task", { key: "billable", label: "Billable", type: "checkbox" });
    await meta.createField(null, "task", { key: "color", label: "Color", type: "color" });
    await meta.createField(null, "task", { key: "tags", label: "Tags", type: "tags" });
    await meta.createField(null, "task", { key: "due", label: "Due", type: "date" });
    await meta.createField(null, "task", { key: "started", label: "Started", type: "datetime" });
    await meta.createField(null, "task", { key: "step", label: "Step", type: "entity", settings: { targets: ["step"] } });
    await meta.createField(null, "task", { key: "owner", label: "Owner", type: "entity", settings: { targets: ["person"] } });
    await meta.createField(null, "task", { key: "assignees", label: "Assignees", type: "multi_entity", settings: { targets: ["person"] } });
    await meta.createField(null, "task", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "task", { key: "secret", label: "Secret", type: "text" });
    await meta.createField(null, "task", { key: "media", label: "Media", type: "file" });

    const auth = new AuthService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const perms = new PermissionService(db.pool);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    const seed = await call("POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", fields: { name: "Moon" } },
        { op: "create", type: "person", fields: { name: "Ann" } },
        { op: "create", type: "step", fields: { code: "anim" } },
        { op: "create", type: "step", fields: { code: "comp" } },
      ],
    });
    assert.equal(seed.status, 200, JSON.stringify(seed.body));
    // The artist sees tasks without "secret", may edit only "name", and may create only tasks waiting to start.
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1", person: { type: "person", id: 1 } });
    await perms.saveRole("artist", "Artist", [
      { entityType: "task", ops: ["view"], fields: { view: ["name", "status", "owner", "assignees", "due", "priority"] } },
      { entityType: "task", ops: ["create"], where: { field: "status", op: "is", value: "wtg" }, fields: { edit: ["name"] } },
    ]);
    await perms.assignRole("artist", { userId: 2 });
    tokens.ann = (await auth.login("ann", "ann-password-1"))!.token;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("literal defaults fill omitted fields, normalized; an explicit null stays empty", async () => {
    for (const [field, value] of [
      ["status", "wtg"],
      ["priority", "normal"],
      ["bid", 2.04],
      ["billable", true],
      ["color", "#AA00CC"],
      ["tags", ["x", "x", "y"]],
      ["step", { type: "step", id: 2 }],
    ] as const) {
      const r = await setDefault(field, value);
      assert.equal(r.status, 200, `${field}: ${JSON.stringify(r.body)}`);
    }
    assert.equal((await fieldOf("bid")).settings.default, 2, "stored normalized");
    assert.equal((await fieldOf("color")).settings.default, "#aa00cc");

    const t = await create({ name: "Layout" });
    assert.deepEqual(
      { status: t.fields.status, priority: t.fields.priority, bid: t.fields.bid, billable: t.fields.billable, color: t.fields.color, tags: t.fields.tags, step: t.fields.step },
      { status: "wtg", priority: "normal", bid: 2, billable: true, color: "#aa00cc", tags: ["x", "y"], step: { type: "step", id: 2 } },
    );
    const empty = await create({ name: "Bare", status: null, priority: null, step: null, billable: false, tags: [] });
    assert.deepEqual([empty.fields.status, empty.fields.priority, empty.fields.step, empty.fields.billable, empty.fields.tags], [null, null, null, false, null]);

    // The journal event carries the defaulted values.
    const ev = (await db.pool.query("SELECT changes FROM events WHERE entity_type = 'task' AND entity_id = $1 AND op = 'create'", [t.id])).rows[0].changes;
    assert.deepEqual(ev.status, [null, "wtg"]);
    assert.deepEqual(ev.step, [null, { type: "step", id: 2 }]);

    // A required field with a default can be omitted.
    assert.equal((await call("PATCH", "/api/schema/entity-types/task/fields/status", { required: true })).status, 200);
    assert.equal((await create({ name: "Required" })).fields.status, "wtg");
    const missing = await call("POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: P1, name: "x", status: null } }] });
    assert.equal(missing.status, 400);
    assert.equal((await call("PATCH", "/api/schema/entity-types/task/fields/status", { required: false })).status, 200);

    // Updates never apply defaults.
    const u = await call("POST", "/api/batch", { ops: [{ op: "update", type: "task", id: empty.id, version: 1, fields: { name: "Bare 2" } }] });
    assert.equal(u.body.records[0].fields.status, null);
  });

  test("invalid defaults are refused with a reason", async () => {
    for (const [field, value, why] of [
      ["status", "nope", "not in the list"],
      ["status", "old", "hidden status"],
      ["priority", "gone", "hidden choice"],
      ["bid", "1", "not a number"],
      ["due", { now: true }, "now is for datetime"],
      ["started", { today: true }, "today is for date"],
      ["name", { me: true }, "me is for links"],
      ["step", { type: "step", id: 99 }, "missing record"],
      ["step", { type: "person", id: 1 }, "not a target"],
      ["media", { id: 1 }, "file fields take none"],
    ] as const) {
      const r = await setDefault(field, value);
      assert.equal(r.status, 400, `${why}: ${JSON.stringify(r.body)}`);
      assert.match(r.body.error.message, /default/, why);
    }
    const bad = await call("POST", "/api/schema/entity-types/task/fields", { key: "kind", label: "Kind", type: "enum", settings: { values: [{ key: "a", label: "A" }], default: "b" } });
    assert.equal(bad.status, 400);
    const good = await call("POST", "/api/schema/entity-types/task/fields", { key: "kind", label: "Kind", type: "enum", settings: { values: [{ key: "a", label: "A" }], default: "a" } });
    assert.equal(good.status, 201, JSON.stringify(good.body));
    assert.equal((await fieldOf("kind")).settings.default, "a");

    // A default stays a choice people can pick, and a unique field has none.
    assert.equal((await setDefault("priority", "low")).status, 200);
    const hide = await call("PATCH", "/api/schema/entity-types/task/fields/priority", { settings: { values: [{ key: "low", label: "Low", hidden: true }, { key: "normal", label: "Normal" }, { key: "gone", label: "Gone", hidden: true }] } });
    assert.equal(hide.status, 400);
    assert.match(hide.body.error.message, /change the default first/);
    const hideStatus = await call("PATCH", "/api/schema/status-lists/st", { statuses: [{ key: "wtg", label: "Waiting", hidden: true }, { key: "ip", label: "In progress" }, { key: "old", label: "Old", hidden: true }] });
    assert.equal(hideStatus.status, 400);
    assert.match(hideStatus.body.error.message, /default of task\.status/);
    assert.equal((await setDefault("code", "T")).status, 200);
    assert.equal((await call("PATCH", "/api/schema/entity-types/task/fields/code", { unique: true })).status, 400);
    assert.equal((await setDefault("code", null)).status, 200, "null removes the default");
    assert.equal((await fieldOf("code")).settings, undefined);
    assert.equal((await call("PATCH", "/api/schema/entity-types/task/fields/code", { unique: true })).status, 200);
    assert.equal((await setDefault("code", "T")).status, 400);
  });

  test("today, now, and me resolve when the record is created", async () => {
    assert.equal((await setDefault("due", { today: true })).status, 200);
    assert.equal((await setDefault("started", { now: true })).status, 200);
    assert.equal((await setDefault("owner", { me: true })).status, 200);
    assert.equal((await setDefault("assignees", { me: true })).status, 200);
    const before = Date.now();
    const mine = await create({ name: "Mine" }, "ann");
    assert.deepEqual(mine.fields.owner, { type: "person", id: 1 });
    assert.deepEqual(mine.fields.assignees, [{ type: "person", id: 1 }]);
    const stored = (await call("GET", `/api/records/task/${mine.id}`)).body.fields;
    const started = Date.parse(stored.started);
    assert.ok(started >= before - 1000 && started <= Date.now() + 1000, stored.started);
    assert.equal(stored.due, new Date().toISOString().slice(0, 10));

    // The admin has no linked person: "me" gives nothing.
    const admins = await create({ name: "Admin's" });
    assert.equal(admins.fields.owner, null);

    // "today" counts the date in the time zone sent with the batch.
    // UTC+14 is already tomorrow from 10:00 UTC; UTC-11 is still yesterday before 11:00 UTC.
    const zone = new Date().getUTCHours() >= 10 ? "Pacific/Kiritimati" : "Pacific/Pago_Pago";
    const local = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const zoned = await create({ name: "Zoned" }, "admin", zone);
    assert.equal(zoned.fields.due, local);
    assert.notEqual(local, new Date().toISOString().slice(0, 10), "the zone is a day away from UTC");
    const unknownZone = await call("POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: P1, name: "x" } }], timeZone: "Mars/Olympus" });
    assert.equal(unknownZone.status, 400);
  });

  test("defaults apply to fields the creator may not edit or see, and the row condition sees them", async () => {
    assert.equal((await setDefault("status", "wtg")).status, 200);
    assert.equal((await setDefault("secret", "classified")).status, 200);
    const t = await create({ name: "Artist task" }, "ann");
    assert.equal(t.fields.status, "wtg", "an artist without edit permission on status gets the default");
    assert.equal("secret" in t.fields, false, "a hidden field stays out of the answer");
    const stored = (await call("GET", `/api/records/task/${t.id}`)).body.fields;
    assert.equal(stored.secret, "classified");

    // Naming a field the user may not edit is still refused.
    const named = await call("POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: P1, name: "x", status: "wtg" } }] }, "ann");
    assert.equal(named.status, 403);

    // The create rule allows only waiting tasks: with another default the result is outside it.
    assert.equal((await setDefault("status", "ip")).status, 200);
    const outside = await call("POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: P1, name: "y" } }] }, "ann");
    assert.equal(outside.status, 403, JSON.stringify(outside.body));
    assert.match(outside.body.error.message, /outside what you may create/);
    assert.equal((await setDefault("status", "wtg")).status, 200);

    // Non-admins read the default in the schema too.
    assert.equal((await fieldOf("status", "ann")).settings.default, "wtg");
  });

  test("a default whose record was deleted gives no value", async () => {
    assert.equal((await setDefault("step", { type: "step", id: 1 })).status, 200);
    const del = await call("POST", "/api/batch", { ops: [{ op: "delete", type: "step", id: 1, version: 1 }] });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    const t = await create({ name: "No step" });
    assert.equal(t.fields.step, null);
  });

  test("export leaves out defaults that name records; a different default is no import conflict", async () => {
    assert.equal((await setDefault("step", { type: "step", id: 2 })).status, 200);
    const doc = await exportSchema(db.pool);
    const fields = doc.entityTypes.find((t) => t.key === "task")!.fields;
    assert.equal(fields.find((f) => f.key === "step")!.settings.default, undefined);
    assert.deepEqual(fields.find((f) => f.key === "owner")!.settings.default, { me: true });
    assert.equal(fields.find((f) => f.key === "status")!.settings.default, "wtg");
    fields.find((f) => f.key === "status")!.settings.default = "ip";
    assert.deepEqual((await planImport(db.pool, doc)).plan.conflicts, []);
  });

  test("a retired field's default stays valid: its status cannot be hidden, and a restore checks it", async () => {
    const statuses = (hideWtg: boolean) => [{ key: "wtg", label: "Waiting", hidden: hideWtg }, { key: "ip", label: "In progress" }, { key: "old", label: "Old", hidden: true }];
    assert.equal((await call("POST", "/api/schema/entity-types/task/fields/status/retire")).status, 200);
    const hide = await call("PATCH", "/api/schema/status-lists/st", { statuses: statuses(true) });
    assert.equal(hide.status, 400);
    assert.match(hide.body.error.message, /default of task\.status \(retired\)/);
    // Hidden some other way (data from before this check): the restore is refused with the reason.
    await db.pool.query("UPDATE statuses SET hidden = true WHERE list_key = 'st' AND key = 'wtg'");
    await call("PATCH", "/api/schema/status-lists/st", { label: "Status" });
    const refused = await call("POST", "/api/schema/entity-types/task/fields/status/restore");
    assert.equal(refused.status, 400);
    assert.match(refused.body.error.message, /cannot be restored/);
    assert.equal((await call("PATCH", "/api/schema/status-lists/st", { statuses: statuses(false) })).status, 200);
    assert.equal((await call("POST", "/api/schema/entity-types/task/fields/status/restore")).status, 200);
    assert.equal((await create({ name: "Back" })).fields.status, "wtg");

    // A link default whose target type was retired while the field was retired.
    assert.equal((await call("POST", "/api/schema/entity-types/task/fields/step/retire")).status, 200);
    assert.equal((await call("POST", "/api/schema/entity-types/step/retire")).status, 200);
    const noTarget = await call("POST", "/api/schema/entity-types/task/fields/step/restore");
    assert.equal(noTarget.status, 400);
    assert.match(noTarget.body.error.message, /cannot be restored/);
    assert.equal((await call("POST", "/api/schema/entity-types/step/restore")).status, 200);
    assert.equal((await call("POST", "/api/schema/entity-types/task/fields/step/restore")).status, 200);
  });
});
