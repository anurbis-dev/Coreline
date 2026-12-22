import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { SchemaCache } from "./schema-cache.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("linked columns", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let base = "";
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, url: string, json: unknown) => {
    const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${tokens[who]}` }, payload: json as object });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const shots = async (columns: unknown[], who = "admin") => {
    const r = await call(who, "/api/query", { type: "shot", sort: [{ field: "code" }], columns });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return Object.fromEntries(r.body.records.map((x: { fields: { code: string }; columns: Record<string, unknown> }) => [x.fields.code, x.columns]));
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    // Ann sees everything except waiting tasks; Bob cannot see sequences.
    await perms.saveRole("no_waiting", "No waiting", [
      ...["project", "episode", "sequence", "shot", "asset", "step", "version"].map((t) => ({ entityType: t, ops: ["view"] as const })),
      { entityType: "task", ops: ["view"], where: { field: "status", op: "is_not", value: "wtg" } },
    ]);
    await perms.saveRole("no_seq", "No sequences", ["project", "shot", "task", "step", "version"].map((t) => ({ entityType: t, ops: ["view"] as const })));
    await perms.assignRole("no_waiting", { userId: 2 });
    await perms.assignRole("no_seq", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;

    const first = await call("admin", "/api/batch", { ops: [{ op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } }] });
    await meta.setProjectEntityTypes(null, first.body.records[0].id, { episode: true });
    const seeded = await call("admin", "/api/batch", {
      ops: [
        { op: "create", type: "episode", ref: "ep", fields: { project: { type: "project", id: first.body.records[0].id }, code: "ep01" } },
        { op: "create", type: "sequence", ref: "sq", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sq010", episode: { type: "episode", ref: "ep" } } },
        { op: "create", type: "shot", ref: "sh1", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh010", sequence: { type: "sequence", ref: "sq" } } },
        { op: "create", type: "shot", ref: "sh2", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh020", sequence: { type: "sequence", ref: "sq" } } },
        { op: "create", type: "shot", ref: "sh3", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh030" } },
        { op: "create", type: "step", ref: "anim", fields: { code: "anim" } },
        { op: "create", type: "step", ref: "comp", fields: { code: "comp" } },
        { op: "create", type: "task", ref: "t1", fields: { project: { type: "project", id: first.body.records[0].id }, name: "animate", entity: { type: "shot", ref: "sh1" }, step: { type: "step", ref: "anim" }, status: "ip", bid: 3 } },
        { op: "create", type: "task", ref: "t2", fields: { project: { type: "project", id: first.body.records[0].id }, name: "comp", entity: { type: "shot", ref: "sh1" }, step: { type: "step", ref: "comp" }, status: "wtg", bid: 2 } },
        { op: "create", type: "task", ref: "t3", fields: { project: { type: "project", id: first.body.records[0].id }, name: "animate", entity: { type: "shot", ref: "sh2" }, step: { type: "step", ref: "anim" }, status: "fin", bid: 5 } },
        { op: "create", type: "version", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh010_v001", entity: { type: "shot", ref: "sh1" } } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    // A later version, so "latest" has something to choose.
    await new Promise((r) => setTimeout(r, 5));
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh010_v002", entity: { type: "shot", id: seeded.body.records[2].id } } }] });
    ids.project = first.body.records[0].id;
    ids.sh010 = seeded.body.records[2].id;
    ids.t1 = seeded.body.records[7].id;
    ids.sq = seeded.body.records[1].id;
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("fields up the links", async () => {
    const c = await shots([{ path: "sequence.code" }, { path: "sequence.episode.code", key: "episode" }]);
    assert.deepEqual(c.sh010, { "sequence.code": "sq010", episode: "ep01" });
    assert.deepEqual(c.sh030, { "sequence.code": null, episode: null }, "no link, no value");
  });

  test("summaries of records that link down, and pivots", async () => {
    const c = await shots([
      { key: "tasks", summary: { type: "task", via: "entity", op: "count" } },
      { key: "statuses", summary: { type: "task", via: "entity", op: "breakdown", field: "status" } },
      { key: "bid", summary: { type: "task", via: "entity", op: "sum", field: "bid" } },
      { key: "names", summary: { type: "task", via: "entity", op: "list", field: "name" } },
      { key: "anim", summary: { type: "task", via: "entity", op: "latest", field: "status", filter: { field: "step.code", op: "is", value: "anim" } } },
      { key: "last_version", summary: { type: "version", via: "entity", op: "latest", field: "code" } },
      { key: "first_version", summary: { type: "version", via: "entity", op: "latest", field: "code", sort: [{ field: "created_at", dir: "asc" }] } },
    ]);
    assert.equal(c.sh010.tasks, 2);
    assert.deepEqual(c.sh010.statuses, { ip: 1, wtg: 1 });
    assert.equal(c.sh010.bid, 5);
    assert.deepEqual(c.sh010.names, ["animate", "comp"]);
    assert.deepEqual(c.sh010.anim, { id: ids.t1, value: "ip" });
    assert.equal(c.sh010.last_version.value, "sh010_v002");
    assert.equal(c.sh010.first_version.value, "sh010_v001");
    assert.deepEqual([c.sh020.tasks, c.sh020.anim.value, c.sh020.last_version], [1, "fin", null]);
    assert.deepEqual([c.sh030.tasks, c.sh030.statuses, c.sh030.bid, c.sh030.names], [0, {}, null, []]);
  });

  test("summaries through a multi link", async () => {
    const asset = await call("admin", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "hero" } }] });
    const hero = asset.body.records[0].id;
    const s = (await call("admin", "/api/query", { type: "shot", filter: { field: "code", op: "in", value: ["sh010", "sh020"] } })).body.records;
    await call("admin", "/api/bulk/update", { type: "shot", ids: s.map((x: { id: number }) => x.id), compute: { assets: { append: [{ type: "asset", id: hero }] } } });
    const r = await call("admin", "/api/query", { type: "asset", columns: [{ key: "shots", summary: { type: "shot", via: "assets", op: "count" } }] });
    assert.equal(r.body.records[0].columns.shots, 2);
  });

  test("every record a column touches goes through the reader's permissions", async () => {
    const c = await shots([{ key: "tasks", summary: { type: "task", via: "entity", op: "count" } }, { key: "statuses", summary: { type: "task", via: "entity", op: "breakdown", field: "status" } }], "ann");
    assert.equal(c.sh010.tasks, 1, "Ann does not see the waiting task");
    assert.deepEqual(c.sh010.statuses, { ip: 1 });
    const hidden = await call("bob", "/api/query", { type: "shot", columns: [{ path: "sequence.code" }] });
    assert.equal(hidden.status, 400, "Bob cannot see sequences, so the path is unknown to him");
    assert.equal((await call("bob", "/api/query", { type: "shot", columns: [{ summary: { type: "asset", via: "shots", op: "count" } }] })).status, 400);
  });

  test("step columns: the linked tasks grouped by step, with ids and versions to edit them (ADR-0058)", async () => {
    const steps = (await call("admin", "/api/query", { type: "step", sort: [{ field: "code" }] })).body.records as Array<{ id: number; fields: { code: string } }>;
    const step = Object.fromEntries(steps.map((x) => [x.fields.code, String(x.id)]));
    const spec = { stepTasks: { type: "task", via: "entity", step: "step", fields: ["name", "status", "bid"] } };
    const all = await shots([spec]);
    const col = (c: Record<string, any>) => c["task.entity:steps"] as Record<string, Array<{ id: number; version: number; fields: Record<string, unknown> }>>;
    const sh010 = col(all.sh010!);
    assert.deepEqual(Object.keys(sh010).sort(), [step.anim, step.comp].sort());
    assert.deepEqual(sh010[step.anim!]!.map((t) => t.fields), [{ name: "animate", status: "ip", bid: 3 }]);
    assert.ok(Number.isInteger(sh010[step.anim!]![0]!.id) && sh010[step.anim!]![0]!.version >= 1);
    assert.deepEqual(col(all.sh030!), {}, "a shot without tasks");
    // Ann may not see waiting tasks: the comp task of sh010 is not there for her.
    assert.deepEqual(Object.keys(col((await shots([spec], "ann")).sh010!)), [step.anim]);
    // An unknown field is left out, as a hidden one would be: the answer does not tell them apart.
    const odd = await shots([{ stepTasks: { ...spec.stepTasks, fields: ["status", "nope"] } }]);
    assert.deepEqual(col(odd.sh010!)[step.anim!]![0]!.fields, { status: "ip" });
    // Only some steps, and a limit per step.
    const onlyComp = await shots([{ stepTasks: { ...spec.stepTasks, steps: [Number(step.comp)], limit: 1 } }]);
    assert.deepEqual(Object.keys(col(onlyComp.sh010!)), [step.comp]);
    for (const bad of [
      { stepTasks: { ...spec.stepTasks, via: "step" } },
      { stepTasks: { ...spec.stepTasks, step: "name" } },
      { stepTasks: null },
      { stepTasks: { ...spec.stepTasks, fields: [7] } },
      { stepTasks: { ...spec.stepTasks, limit: 0 } },
      { stepTasks: { ...spec.stepTasks, type: "nope" } },
    ]) {
      const r = await call("admin", "/api/query", { type: "shot", columns: [bad] });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
  });

  test("the task model is a setting checked against the schema, and readers see only what they may (ADR-0058)", async () => {
    const patch = async (value: unknown) => {
      const res = await app.inject({ method: "PATCH", url: "/api/settings", headers: { authorization: `Bearer ${tokens.admin}` }, payload: { "tasks.model": value } as object });
      return { status: res.statusCode, body: res.json() as Record<string, any> };
    };
    const model = { type: "task", link: "entity", step: "step", name: "name", status: "status", start: "start", end: "due", dependencies: "upstream_tasks" };
    assert.equal((await patch(model)).status, 200);
    for (const bad of [
      { ...model, dependencies: "assignees" },
      { ...model, link: "name" },
      { ...model, start: "status" },
      { ...model, type: "nope" },
      { ...model, extra: 1 },
      { ...model, templates: { type: "task", itemType: "task" } },
      // Pauses (ADR-0071): a date_ranges field only.
      { ...model, pauses: "upstream_tasks" },
      // Dependency terms (ADR-0075): a link_terms field only.
      { ...model, dependencyTerms: "upstream_tasks" },
    ]) assert.equal((await patch(bad)).status, 400, JSON.stringify(bad));
    const read = async (who: string) => {
      const res = await app.inject({ method: "GET", url: "/api/ui-settings", headers: { authorization: `Bearer ${tokens[who]}` } });
      return (res.json() as { settings: Record<string, unknown> }).settings["tasks.model"];
    };
    assert.deepEqual(await read("ann"), { ...model, pauses: null, dependencyTerms: null, milestone: null, templates: null, timeLogs: null });
    assert.equal((await patch(null)).status, 200);
    assert.equal(await read("ann"), null);
  });

  test("bad column specs are refused", async () => {
    const bad = [
      { path: "code" },
      { path: "sequence.nope" },
      { summary: { type: "task", via: "name", op: "count" } },
      { summary: { type: "task", via: "entity", op: "sum", field: "name" } },
      { summary: { type: "task", via: "entity", op: "median", field: "bid" } },
      { summary: { type: "task", via: "entity", op: "breakdown" } },
      { summary: { type: "task", via: "entity", op: "count", filter: { field: "nope", op: "is", value: 1 } } },
    ];
    for (const spec of bad) assert.equal((await call("admin", "/api/query", { type: "shot", columns: [spec] })).status, 400, JSON.stringify(spec));
    assert.equal((await call("admin", "/api/query", { type: "shot", columns: [{ path: "sequence.code" }, { path: "sequence.code" }] })).status, 400, "duplicate keys");
  });

  test("columns refresh for some rows, and realtime tells when they are stale", async () => {
    const columns = [{ key: "tasks", summary: { type: "task", via: "entity", op: "count" } }];
    const fresh = await call("admin", "/api/columns", { type: "shot", ids: [ids.sh010], columns });
    assert.deepEqual(fresh.body.values, { [String(ids.sh010)]: { tasks: 2 } });

    const ws = new WebSocket(`ws://${base}/api/ws`, { headers: { authorization: `Bearer ${tokens.admin}` } });
    const inbox: Array<Record<string, any>> = [];
    ws.on("message", (d) => inbox.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once("open", r));
    const waitFor = async (pred: (m: Record<string, any>) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const m = inbox.find(pred);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`no matching message in ${JSON.stringify(inbox)}`);
    };
    ws.send(JSON.stringify({ t: "sub", sub: "shots", type: "shot", columns }));
    await waitFor((m) => m.t === "view");
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: { type: "project", id: ids.project }, name: "light", entity: { type: "shot", id: ids.sh010 } } }] });
    const stale = await waitFor((m) => m.t === "columns_stale");
    assert.deepEqual(stale, { t: "columns_stale", sub: "shots", types: ["task"] });
    assert.equal((await call("admin", "/api/columns", { type: "shot", ids: [ids.sh010], columns })).body.values[String(ids.sh010)].tasks, 3);
    ws.close();
  });

  test("path sorts and counts get throttled stale notices (ADR-0048)", async () => {
    const ws = new WebSocket(`ws://${base}/api/ws`, { headers: { authorization: `Bearer ${tokens.admin}` } });
    const inbox: Array<Record<string, any>> = [];
    ws.on("message", (d) => inbox.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once("open", r));
    const waitFor = async (pred: (m: Record<string, any>) => boolean, after = 0) => {
      for (let i = 0; i < 100; i++) {
        const m = inbox.slice(after).find(pred);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`no matching message in ${JSON.stringify(inbox.slice(after))}`);
    };
    const project = { type: "project", id: ids.project };
    ws.send(JSON.stringify({ t: "sub", sub: "bad", type: "task", aggregates: { paths: ["entity:shot.nope"] } }));
    assert.match((await waitFor((m) => m.t === "error" && m.sub === "bad")).message, /aggregates path/);
    ws.send(JSON.stringify({ t: "sub", sub: "bad2", type: "task", aggregates: ["status"] }));
    assert.match((await waitFor((m) => m.t === "error" && m.sub === "bad2")).message, /aggregates must be/);

    // Tasks in progress, sorted by their shot's code; counts over every task and through shots to sequences.
    ws.send(JSON.stringify({ t: "sub", sub: "tasks", type: "task", filter: { field: "status", op: "is", value: "ip" }, sort: [{ field: "entity:shot.code" }], aggregates: { paths: ["entity:shot.sequence.code"] } }));
    await waitFor((m) => m.t === "view" && m.sub === "tasks");

    // A task outside the view still changes the panel's counts.
    let mark = inbox.length;
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project, name: "outside", status: "fin", entity: { type: "shot", id: ids.sh010 } } }] });
    assert.deepEqual(await waitFor((m) => m.t === "aggregates_stale", mark), { t: "aggregates_stale", sub: "tasks" });
    assert.equal(inbox.slice(mark).some((m) => m.t === "columns_stale"), false, "the sort did not change");

    // A shot's code reorders the view: the view comes again, in the new order; counts through shots are stale too.
    const sh020 = (await call("admin", "/api/query", { type: "shot", filter: { field: "code", op: "is", value: "sh020" } })).body.records[0].id;
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project, name: "second", status: "ip", entity: { type: "shot", id: sh020 } } }] });
    const ordered = async () => (await call("admin", "/api/query", { type: "task", filter: { field: "status", op: "is", value: "ip" }, sort: [{ field: "entity:shot.code" }], limit: 1000 })).body.records.map((r: { id: number }) => r.id);
    const before = await ordered();
    await new Promise((r) => setTimeout(r, 1100));
    mark = inbox.length;
    const shot = (await call("admin", "/api/query", { type: "shot", filter: { field: "id", op: "is", value: ids.sh010 } })).body.records[0];
    await call("admin", "/api/batch", { ops: [{ op: "update", type: "shot", id: ids.sh010, version: shot.version, fields: { code: "zz010" } }] });
    const again = await waitFor((m) => m.t === "view" && m.sub === "tasks", mark);
    assert.deepEqual(again.ids, await ordered());
    assert.notDeepEqual(again.ids, before, "sh010's tasks moved to the end");
    await waitFor((m) => m.t === "aggregates_stale", mark);

    // A burst within the interval: one notice now, the rest merged into one when the second ends.
    await new Promise((r) => setTimeout(r, 1100));
    mark = inbox.length;
    const started = Date.now();
    for (const name of ["b1", "b2", "b3", "b4"]) await call("admin", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project, name, status: "wtg" } }] });
    const took = Date.now() - started;
    await waitFor((m) => m.t === "aggregates_stale", mark);
    await new Promise((r) => setTimeout(r, 1300));
    // At most one notice per started second of the burst, plus the merged one at its end: fewer than one per event.
    const notices = inbox.slice(mark).filter((m) => m.t === "aggregates_stale").length;
    assert.ok(notices >= 2 && notices <= Math.ceil(took / 1000) + 1, `${notices} notices in ${took} ms`);
    // The sequence is reached through a path the panel named.
    await new Promise((r) => setTimeout(r, 1100));
    mark = inbox.length;
    const sq = (await call("admin", "/api/query", { type: "sequence", filter: { field: "id", op: "is", value: ids.sq } })).body.records[0];
    await call("admin", "/api/batch", { ops: [{ op: "update", type: "sequence", id: ids.sq, version: sq.version, fields: { code: "sq010b" } }] });
    await waitFor((m) => m.t === "aggregates_stale", mark);
    ws.close();

    // Ann may not see waiting tasks: a change to one sends her nothing; a change she may see does.
    const annWs = new WebSocket(`ws://${base}/api/ws`, { headers: { authorization: `Bearer ${tokens.ann}` } });
    const annBox: Array<Record<string, any>> = [];
    annWs.on("message", (d) => annBox.push(JSON.parse(d.toString())));
    await new Promise((r) => annWs.once("open", r));
    annWs.send(JSON.stringify({ t: "sub", sub: "ann", type: "task", aggregates: {} }));
    for (let i = 0; i < 100 && !annBox.some((m) => m.t === "view"); i++) await new Promise((r) => setTimeout(r, 30));
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project, name: "hidden", status: "wtg" } }] });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(annBox.some((m) => m.t === "aggregates_stale"), false, JSON.stringify(annBox));
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project, name: "shown", status: "ip" } }] });
    for (let i = 0; i < 100 && !annBox.some((m) => m.t === "aggregates_stale"); i++) await new Promise((r) => setTimeout(r, 30));
    assert.ok(annBox.some((m) => m.t === "aggregates_stale"));
    annWs.close();

    // Scoped to a project (ADR-0062, the project overview): work in another project sends nothing.
    const other = (await call("admin", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Other", code: "other" } }] })).body.records[0].id as number;
    const scoped = new WebSocket(`ws://${base}/api/ws`, { headers: { authorization: `Bearer ${tokens.admin}` } });
    const box: Array<Record<string, any>> = [];
    scoped.on("message", (d) => box.push(JSON.parse(d.toString())));
    await new Promise((r) => scoped.once("open", r));
    scoped.send(JSON.stringify({ t: "sub", sub: "p", type: "task", filter: { field: "id", op: "is", value: 0 }, aggregates: { project: other } }));
    for (let i = 0; i < 100 && !box.some((m) => m.t === "view"); i++) await new Promise((r) => setTimeout(r, 30));
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project, name: "elsewhere", status: "ip" } }] });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(box.some((m) => m.t === "aggregates_stale"), false, "a change in another project");
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: { type: "project", id: other }, name: "here", status: "ip" } }] });
    for (let i = 0; i < 100 && !box.some((m) => m.t === "aggregates_stale"); i++) await new Promise((r) => setTimeout(r, 30));
    assert.ok(box.some((m) => m.t === "aggregates_stale"), "a change in the project");
    // A task moved out of the project changes its counts too.
    await new Promise((r) => setTimeout(r, 1100));
    const mark2 = box.length;
    const here = (await call("admin", "/api/query", { type: "task", filter: { field: "name", op: "is", value: "here" } })).body.records[0];
    await call("admin", "/api/batch", { ops: [{ op: "update", type: "task", id: here.id, version: here.version, fields: { project } }] });
    for (let i = 0; i < 100 && !box.slice(mark2).some((m) => m.t === "aggregates_stale"); i++) await new Promise((r) => setTimeout(r, 30));
    assert.ok(box.slice(mark2).some((m) => m.t === "aggregates_stale"), "a task moved out of the project");
    scoped.send(JSON.stringify({ t: "sub", sub: "bad", type: "task", aggregates: { project: "x" } }));
    for (let i = 0; i < 100 && !box.some((m) => m.t === "error"); i++) await new Promise((r) => setTimeout(r, 30));
    assert.ok(box.some((m) => m.t === "error"), "a project is an id");
    scoped.close();
  });
});
