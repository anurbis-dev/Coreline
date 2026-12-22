import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { STARTER_TASKS_MODEL } from "../setup/starter.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("activity feed rules (ADR-0079)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "PUT", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const version = async (type: string, id: number) => (await call("admin", "POST", "/api/query", { type, filter: { field: "id", op: "is", value: id } })).body.records[0].version as number;
  const update = async (type: string, id: number, fields: Record<string, unknown>) => {
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type, id, version: await version(type, id), fields }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  /** The shot feed as "what happened": op, type and the changed keys. */
  const feed = async (query: string, who = "admin"): Promise<Record<string, any> & { lines: string[] }> => {
    const r = await call(who, "GET", `/api/activity?type=shot&id=${ids.shot}&related=true&${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { ...r.body, lines: (r.body.events as any[]).map((e) => `${e.op} ${e.type}${e.id === ids.b ? ":b" : ""}${e.op === "update" ? ` ${Object.keys(e.changes).sort().join(",")}` : ""}`) };
  };
  const setRule = (type: string, rule: unknown, project?: number, who = "admin") => call(who, "PUT", `/api/activity/feeds/${type}`, { rule, ...(project ? { project } : {}) });

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    // Ann sees everything but a task's bid.
    await perms.saveRole("viewer", "Viewer", [
      ...["project", "shot", "version", "note"].map((t) => ({ entityType: t, ops: ["view"] as const })),
      { entityType: "task", ops: ["view"], fields: { view: ["name", "status", "entity", "assignees", "start", "due", "upstream_tasks", "project"] } },
    ]);
    await perms.assignRole("viewer", { userId: ann.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL })).status, 200);
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "shot", ref: "s", fields: { project: { type: "project", ref: "p" }, code: "sh010" } },
        { op: "create", type: "task", ref: "a", fields: { project: { type: "project", ref: "p" }, name: "anim", entity: { type: "shot", ref: "s" }, start: "2027-01-04", due: "2027-01-08" } },
        {
          op: "create",
          type: "task",
          ref: "b",
          fields: { project: { type: "project", ref: "p" }, name: "comp", entity: { type: "shot", ref: "s" }, start: "2027-01-11", due: "2027-01-15", upstream_tasks: [{ type: "task", ref: "a" }] },
        },
        { op: "create", type: "version", ref: "v", fields: { project: { type: "project", ref: "p" }, code: "sh010_v001", entity: { type: "shot", ref: "s" } } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    [ids.project, ids.shot, ids.a, ids.b, ids.version] = seeded.body.records.map((r: { id: number }) => r.id);
    await update("shot", ids.shot!, { description: "A wide shot", status: "ip" });
    await update("task", ids.a!, { bid: 3 });
    await update("task", ids.a!, { status: "ip" });
    await update("version", ids.version!, { status: "rev" });
    const note = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.project }, subject: "Hi", body: "Looks good", about: { type: "shot", id: ids.shot } } }] });
    assert.equal(note.status, 200, JSON.stringify(note.body));
    // A Gantt move of a: b follows it (a cascade).
    const moved = await call("admin", "POST", "/api/tasks/schedule", { id: ids.a, version: await version("task", ids.a!), start: "2027-01-06", end: "2027-01-12", shift: "dependents" });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.shifted, 1);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("changes another change caused are marked in the journal", async () => {
    const r = await db.pool.query("SELECT entity_id, source FROM events WHERE entity_type = 'task' AND op = 'update' AND changes ? 'start' ORDER BY seq");
    assert.deepEqual(r.rows.map((x) => [Number(x.entity_id), x.source]), [[ids.a, null], [ids.b, "cascade"]]);
  });

  test("without feed=true the feed is unchanged; with it the default rule hides noise", async () => {
    const plain = await feed("");
    assert.equal(plain.notes, undefined);
    assert.ok(plain.lines.includes("update task bid"));
    assert.ok(plain.lines.includes("update task:b due,start"));
    const ruled = await feed("feed=true");
    assert.equal(ruled.notes, true);
    // The shot's own changes; its tasks' and version's lifecycle and statuses; the note; no bid, no move, no cascade.
    assert.deepEqual(ruled.lines, [
      "create note",
      "update version status",
      "update task status",
      "update shot description,status",
      "create version",
      "create task:b",
      "create task",
      "create shot",
    ]);
  });

  test("an administrator's rule, a project's own rule, and the reader's quick filter", async () => {
    assert.equal((await setRule("shot", { lifecycle: true, statuses: true, fields: ["description"], related: { task: { statuses: true, fields: ["start", "bid"] } } })).status, 200);
    // The move of a shows (start), b's cascade does not; versions are not listed; a's bid shows to the admin.
    assert.deepEqual((await feed("feed=true")).lines, ["update task start", "create note", "update task status", "update task bid", "update shot description,status", "create shot"]);
    // Ann may not see a task's bid: that event is left out for her (rule 3).
    assert.deepEqual((await feed("feed=true", "ann")).lines, ["update task start", "create note", "update task status", "update shot description,status", "create shot"]);
    // Cascades on: b's shift shows.
    await setRule("shot", { lifecycle: true, related: { task: { fields: ["start"], cascades: true } } });
    assert.deepEqual((await feed("feed=true")).lines, ["update task:b start", "update task start", "create note", "create shot"]);
    // The quick filter: statuses only; notes only.
    await setRule("shot", null);
    assert.deepEqual((await feed("feed=true&show=statuses")).lines, ["update version status", "update task status", "update shot status"]);
    const notesOnly = await feed("feed=true&show=notes");
    assert.deepEqual([notesOnly.lines, notesOnly.notes], [["create note"], true]);
    // A project's own rule replaces the studio's there; reset brings the studio's back.
    assert.equal((await setRule("shot", { notes: false, statuses: true }, ids.project)).status, 200);
    const own = await feed("feed=true");
    assert.deepEqual([own.lines, own.notes], [["update shot status"], false]);
    await setRule("shot", null, ids.project);
    assert.equal((await feed("feed=true")).lines.length, 8);
  });

  test("a record feed without related records uses the record's rule in its project", async () => {
    await setRule("shot", { notes: false, statuses: true }, ids.project);
    const r = await call("admin", "GET", `/api/activity?type=shot&id=${ids.shot}&feed=true`);
    assert.deepEqual([r.body.events.map((e: any) => Object.keys(e.changes).join()), r.body.notes], [["status"], false]);
    await setRule("shot", null, ids.project);
  });

  test("a feed whose rules show nothing answers at once, without a cursor", async () => {
    const r = await call("admin", "GET", `/api/activity?project=${ids.project}&type=task&feed=true&show=notes`);
    assert.deepEqual([r.body.events, r.body.nextBefore], [[], null]);
    const own = await feed("feed=true&show=");
    assert.deepEqual([own.lines, own.nextBefore, own.notes], [[], null, false]);
  });

  test("a rule of a type or project deleted since stays saveable and can be removed", async () => {
    await db.pool.query(`INSERT INTO settings (key, value) VALUES ('activity.feeds', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [
      JSON.stringify({ types: { ghost: { statuses: true }, shot: { fields: ["gone"], statuses: true } }, projects: { "99999": { shot: { statuses: true } } } }),
    ]);
    // The stored value saved again as it is (keys in another order): accepted.
    const again = { projects: { "99999": { shot: { statuses: true } } }, types: { shot: { statuses: true, fields: ["gone"] }, ghost: { statuses: true } } };
    assert.equal((await call("admin", "PATCH", "/api/settings", { "activity.feeds": again })).status, 200);
    // The feed reads past the unknown field.
    assert.ok((await feed("feed=true")).lines.includes("update shot status"));
    assert.equal((await setRule("ghost", null)).status, 200);
    assert.equal((await setRule("shot", null, 99999)).status, 200);
    assert.equal((await setRule("shot", null)).status, 200);
    assert.deepEqual((await call("admin", "GET", "/api/activity/feeds")).body.feeds, { types: {}, projects: {} });
  });

  test("paging walks the shown events only", async () => {
    const all = (await feed("feed=true")).lines;
    const seen: string[] = [];
    let before: number | null = null;
    for (let i = 0; i < 20; i++) {
      const page: Record<string, any> = await feed(`feed=true&limit=3${before ? `&before=${before}` : ""}`);
      seen.push(...page.lines);
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    assert.deepEqual(seen, all);
  });

  test("a project feed applies each type's rule", async () => {
    await setRule("task", { lifecycle: false, statuses: true });
    const r = await call("admin", "GET", `/api/activity?project=${ids.project}&feed=true&type=task`);
    assert.deepEqual(r.body.events.map((e: any) => `${e.op} ${Object.keys(e.changes).join(",")}`), ["update status"]);
    // The overview's activity read passes feed=true.
    const o = await call("admin", "POST", "/api/read-many", { requests: [{ key: "a", read: "activity", body: { project: ids.project, type: "task" } }] });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    assert.equal(o.body.results.a.body.events.length, 1);
    await setRule("task", null);
  });

  test("rules are checked, journaled, administrators only, and readable with the default and noise", async () => {
    assert.equal((await setRule("shot", { fields: ["updated_at"] })).status, 400);
    assert.equal((await setRule("shot", { fields: "some" })).status, 400);
    assert.equal((await setRule("ghost", {})).status, 400);
    assert.equal((await setRule("shot", {}, 99999)).status, 400);
    assert.equal((await setRule("shot", {}, undefined, "ann")).status, 403);
    assert.equal((await call("admin", "PATCH", "/api/settings", { "activity.feeds": { types: { shot: { related: { note: {} } } }, projects: {} } })).status, 400);
    const before = Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s);
    assert.equal((await setRule("shot", { statuses: true })).status, 200);
    const ev = await db.pool.query("SELECT entity_type, changes FROM events WHERE seq > $1", [before]);
    assert.equal(ev.rows.length, 1);
    assert.equal(ev.rows[0].entity_type, "_settings");
    assert.deepEqual(ev.rows[0].changes["activity.feeds"][1].types.shot, { statuses: true });
    const read = await call("admin", "GET", "/api/activity/feeds");
    assert.deepEqual([read.body.feeds.types.shot, read.body.noteType, read.body.defaultRule.fields], [{ statuses: true }, "note", "all"]);
    assert.ok(read.body.noise.shot.includes("updated_at") && read.body.noise.shot.includes("thumbnail"));
    assert.equal((await call("ann", "GET", "/api/activity/feeds")).status, 403);
    await setRule("shot", null);
  });
});
