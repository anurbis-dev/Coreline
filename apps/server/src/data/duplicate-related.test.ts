// Duplicate with related records (ADR-0086): which pairs qualify, the copied tasks re-pointed to the shot's copy, links
// and link terms among copies re-pointed or dropped, reset groups, permissions on related records and fields, loops,
// limits, one journal transaction with one undo, and the time one shot with 500 tasks takes.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { MAX_DUPLICATE_TOTAL } from "./duplicate.ts";

type Body = Record<string, any>;
type Rec = { id: number; projectId: number; fields: Record<string, any> };

describe("duplicate with related records", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const P = { type: "project", id: 1 };
  const ids: Record<string, number> = {};

  const call = async (who: string, url: string, json: unknown) => {
    const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${tokens[who]}` }, payload: json as object });
    return { status: res.statusCode, body: res.json() as Body };
  };
  const query = async (type: string, filter: unknown, who = "admin") => (await call(who, "/api/query", { type, filter, limit: 1000 })).body.records as Rec[];
  const get = async (type: string, id: number) => (await query(type, { field: "id", op: "is", value: id }))[0];
  const under = (shot: number) => query("task", { field: "entity", op: "is", value: { type: "shot", id: shot } });

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress" }] });
    await meta.createEntityType(null, { key: "person", label: "Person" });
    await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.updateField(null, "shot", "code", { unique: true });
    await meta.updateEntityType(null, "shot", { displayField: "code" });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st", default: "wtg" } });
    await meta.createField(null, "shot", { key: "due", label: "Due", type: "date" });
    await meta.createEntityType(null, { key: "asset", label: "Asset" });
    await meta.createField(null, "asset", { key: "name", label: "Name", type: "text" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text", filterable: true });
    await meta.updateEntityType(null, "task", { displayField: "name" });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot", "asset"] } });
    await meta.createField(null, "task", { key: "deps", label: "Depends on", type: "multi_entity", settings: { targets: ["task"] } });
    await meta.createField(null, "task", { key: "terms", label: "Dependency terms", type: "link_terms" });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st", default: "wtg" } });
    await meta.createField(null, "task", { key: "start", label: "Start", type: "date" });
    await meta.createField(null, "task", { key: "assignees", label: "Assigned to", type: "multi_entity", settings: { targets: ["person"] } });
    await meta.createField(null, "task", { key: "bid", label: "Bid", type: "number" });
    await meta.createField(null, "task", { key: "secret", label: "Secret", type: "text" });
    await meta.createField(null, "task", { key: "other", label: "Other shot", type: "entity", settings: { targets: ["shot"] } });
    // A note links to many records: a multi link is not a hierarchy, so notes never qualify.
    await meta.createEntityType(null, { key: "note", label: "Note" });
    await meta.createField(null, "note", { key: "links", label: "Links", type: "multi_entity", settings: { targets: ["shot"] } });
    await meta.createField(null, "note", { key: "about", label: "About", type: "entity", settings: { targets: ["shot"] } });
    // Bookings hang under a person: with "people" reset, the link to the person's copy must stay.
    await meta.createEntityType(null, { key: "booking", label: "Booking" });
    await meta.createField(null, "booking", { key: "person", label: "Person", type: "entity", settings: { targets: ["person"] } });
    await meta.createField(null, "booking", { key: "days", label: "Days", type: "number" });

    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "cy", name: "Cy", password: "cy-password-12" });
    // Ann copies shots and tasks in progress only, without seeing a task's secret or editing its bid. Cy may create
    // shots but not tasks.
    await perms.saveRole("artist", "Artist", [
      { entityType: "shot", ops: ["view", "create", "edit"] },
      {
        entityType: "task",
        ops: ["view", "create", "edit"],
        where: { field: "status", op: "is", value: "ip" },
        fields: { view: ["name", "entity", "deps", "terms", "status", "start", "assignees", "bid", "other"], edit: ["name", "entity", "deps", "terms", "status", "start", "assignees", "other"] },
      },
      { entityType: "project", ops: ["view"] },
      { entityType: "person", ops: ["view"] },
    ]);
    await perms.saveRole("shots", "Shots", [{ entityType: "shot", ops: ["view", "create", "edit"] }, { entityType: "*", ops: ["view"] }]);
    await perms.assignRole("artist", { userId: 2 });
    await perms.assignRole("shots", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.ready();
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["cy", "cy-password-12"]] as const) tokens[who] = (await auth.login(who, pw))!.token;

    const res = await call("admin", "/api/batch", {
      ops: [
        { op: "create", type: "project", fields: { name: "Moon" } },
        { op: "create", type: "person", ref: "kim", fields: { project: P, name: "Kim" } },
        { op: "create", type: "shot", ref: "a", fields: { project: P, code: "sh010", status: "ip", due: "2027-01-10" } },
        { op: "create", type: "shot", ref: "b", fields: { project: P, code: "sh020" } },
        { op: "create", type: "task", ref: "lay", fields: { project: P, name: "layout", entity: { type: "shot", ref: "a" }, status: "ip", start: "2027-01-02", assignees: [{ type: "person", ref: "kim" }], bid: 2, secret: "s" } },
        { op: "create", type: "task", ref: "anim", fields: { project: P, name: "anim", entity: { type: "shot", ref: "a" }, status: "ip", deps: [{ type: "task", ref: "lay" }], other: { type: "shot", ref: "b" } } },
        { op: "create", type: "task", ref: "bg", fields: { project: P, name: "bg", entity: { type: "shot", ref: "b" }, status: "ip" } },
        // Comp waits for anim (a copied sibling) and for bg (under the other shot), with terms on both (SS +1 on anim,
        // FF on bg) named through batch refs.
        {
          op: "create",
          type: "task",
          ref: "comp",
          fields: { project: P, name: "comp", entity: { type: "shot", ref: "a" }, status: "wtg", deps: [{ type: "task", ref: "anim" }, { type: "task", ref: "bg" }], terms: [{ ref: "anim", kind: "ss", lag: 1 }, { ref: "bg", kind: "ff", lag: 0 }] },
        },
        { op: "create", type: "note", fields: { project: P, links: [{ type: "shot", ref: "a" }], about: { type: "shot", ref: "a" } } },
        { op: "create", type: "booking", fields: { project: P, person: { type: "person", ref: "kim" }, days: 3 } },
      ],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const recs = res.body.records as Rec[];
    for (const [i, key] of ["", "kim", "a", "b", "lay", "anim", "bg", "comp"].entries()) if (key) ids[key] = recs[i]!.id;
    await auth.createUser({ login: "kim", name: "Kim", password: "kim-password-1", person: { type: "person", id: ids.kim! } });
  });

  after(async () => {
    await app?.close();
    await db?.drop();
  });

  test("lists the pairs the reader may copy, with counts under the selection", async () => {
    const r = await call("admin", "/api/bulk/duplicate/related", { type: "shot", ids: [ids.a, ids.b] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const pairs = (r.body.related as Array<{ type: string; link: string; count: number }>).map((p) => `${p.type}.${p.link}=${p.count}`).sort();
    assert.deepEqual(pairs, ["note.about=1", "task.entity=4", "task.other=1"], "single links only: note.links is a multi link");
    const cy = await call("cy", "/api/bulk/duplicate/related", { type: "shot", ids: [ids.a] });
    assert.deepEqual(cy.body.related, [], "Cy may not create tasks or notes");
    const ann = await call("ann", "/api/bulk/duplicate/related", { type: "shot", ids: [ids.a] });
    assert.deepEqual(
      (ann.body.related as Array<{ type: string; link: string; count: number }>).map((p) => `${p.type}.${p.link}=${p.count}`).sort(),
      ["task.entity=2", "task.other=0"],
      "Ann sees tasks in progress only",
    );
  });

  test("copies the shot with its tasks: links re-pointed, terms re-pointed, one undo", async () => {
    const before = (await under(ids.a!)).length;
    const r = await call("admin", "/api/bulk/duplicate", { type: "shot", ids: [ids.a], with: [{ type: "task", link: "entity" }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.related, { task: 3 });
    const shot = (await get("shot", r.body.ids[0]))!;
    assert.equal(shot.fields.code, "sh010 (copy)");
    const copies = await under(shot.id);
    assert.deepEqual(copies.map((t) => t.fields.name).sort(), ["anim", "comp", "layout"], "names kept: the task name is not unique");
    const by = Object.fromEntries(copies.map((t) => [t.fields.name, t]));
    assert.deepEqual(by.anim!.fields.deps, [{ type: "task", id: by.layout!.id }], "waits for the copied layout");
    assert.deepEqual(by.anim!.fields.other, { type: "shot", id: ids.b }, "a link to a shot not copied stays");
    assert.deepEqual(
      by.comp!.fields.deps.map((d: { id: number }) => d.id).sort((x: number, y: number) => x - y),
      [ids.bg, by.anim!.id].sort((x, y) => x! - y!),
      "the copied sibling is re-pointed; the task under the other shot stays",
    );
    assert.deepEqual(
      by.comp!.fields.terms,
      [
        { id: ids.bg, kind: "ff", lag: 0 },
        { id: by.anim!.id, kind: "ss", lag: 1 },
      ].sort((x, y) => x.id! - y.id!),
    );
    assert.equal(by.layout!.fields.secret, "s");
    assert.equal(by.layout!.fields.status, "ip");
    assert.equal((await under(ids.a!)).length, before, "the originals keep their tasks");

    const events = await db.pool.query("SELECT entity_type, op FROM events WHERE tx_seq = $1 ORDER BY seq", [r.body.tx]);
    assert.deepEqual(events.rows.map((e) => `${e.entity_type}:${e.op}`), ["shot:create", "task:create", "task:create", "task:create"], "one journal transaction, parents first");
    const undo = await call("admin", "/api/undo", { tx: r.body.tx });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal(undo.body.undone, 4);
    assert.equal(await get("shot", shot.id), undefined);
    assert.equal((await under(shot.id)).length, 0);
  });

  test("without keeping links, links among copies are dropped; reset groups take defaults", async () => {
    const r = await call("admin", "/api/bulk/duplicate", { type: "shot", ids: [ids.a], with: [{ type: "task", link: "entity" }], keepLinks: false, reset: ["status", "dates", "people"] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const shot = (await get("shot", r.body.ids[0]))!;
    assert.equal(shot.fields.status, "wtg", "the shot's status reset to its default");
    assert.equal(shot.fields.due ?? null, null);
    const by = Object.fromEntries((await under(shot.id)).map((t) => [t.fields.name, t]));
    assert.equal(by.anim!.fields.deps ?? null, null, "the dependency on the copied layout is dropped");
    assert.deepEqual(by.comp!.fields.deps, [{ type: "task", id: ids.bg }]);
    assert.deepEqual(by.comp!.fields.terms, [{ id: ids.bg, kind: "ff", lag: 0 }]);
    assert.equal(by.layout!.fields.status, "wtg");
    assert.equal(by.layout!.fields.start ?? null, null);
    assert.equal(by.layout!.fields.assignees ?? null, null, "links to people reset");
    assert.equal(by.layout!.fields.bid, 2, "other fields kept");
    await call("admin", "/api/undo", { tx: r.body.tx });
  });

  test("copies only the related records and fields the reader may see and edit", async () => {
    const r = await call("ann", "/api/bulk/duplicate", { type: "shot", ids: [ids.a], with: [{ type: "task", link: "entity" }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.related, { task: 2 }, "comp waits and is hidden from Ann");
    const by = Object.fromEntries((await under(r.body.ids[0])).map((t) => [t.fields.name, t]));
    assert.deepEqual(Object.keys(by).sort(), ["anim", "layout"]);
    assert.equal(by.layout!.fields.secret ?? null, null, "a hidden field is not copied");
    assert.equal(by.layout!.fields.bid ?? null, null, "a field Ann may not edit is not copied");
    assert.deepEqual(by.anim!.fields.deps, [{ type: "task", id: by.layout!.id }]);
    await call("admin", "/api/undo", { tx: r.body.tx });

    // Reset to "waiting", Ann's copies of tasks fall outside what she may create: the refusal names the task.
    const reset = await call("ann", "/api/bulk/duplicate", { type: "shot", ids: [ids.a], with: [{ type: "task", link: "entity" }], reset: ["status"] });
    assert.equal(reset.status, 403, JSON.stringify(reset.body));
    assert.equal(reset.body.error.details.related.type, "task");
    assert.ok([ids.lay, ids.anim].includes(reset.body.error.details.related.id));
    assert.equal(reset.body.error.details.related.parent, ids.a);

    const cy = await call("cy", "/api/bulk/duplicate", { type: "shot", ids: [ids.a], with: [{ type: "task", link: "entity" }] });
    assert.equal(cy.status, 400, "Cy may not create tasks");
    assert.equal((await call("admin", "/api/bulk/duplicate", { type: "shot", ids: [ids.a], with: [{ type: "note", link: "links" }] })).status, 400, "a multi link does not qualify");
    assert.equal((await call("admin", "/api/bulk/duplicate", { type: "shot", ids: [ids.a], with: [{ type: "task", link: "deps" }] })).status, 400);
  });

  test("a related copy keeps its link to the parent's copy even when its group is reset", async () => {
    const r = await call("admin", "/api/bulk/duplicate", { type: "person", ids: [ids.kim], with: [{ type: "booking", link: "person" }], reset: ["people"] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const copies = await query("booking", { field: "person", op: "is", value: { type: "person", id: r.body.ids[0] } });
    assert.deepEqual(copies.map((b) => b.fields.days), [3]);
    await call("admin", "/api/undo", { tx: r.body.tx });
    const gone = await call("admin", "/api/bulk/duplicate/related", { type: "shot", ids: [999999] });
    assert.equal(gone.status, 409, "counts only under records the reader sees");
    assert.deepEqual(gone.body.error.details.missing, [999999]);
  });

  test("several shots: a task under one shot waiting for a task under another selected shot follows its copy", async () => {
    const r = await call("admin", "/api/bulk/duplicate", { type: "shot", ids: [ids.a, ids.b], with: [{ type: "task", link: "entity" }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.related, { task: 4 });
    const [a2, b2] = r.body.ids as number[];
    const bg2 = (await under(b2!)).find((t) => t.fields.name === "bg")!;
    const comp2 = (await under(a2!)).find((t) => t.fields.name === "comp")!;
    assert.ok(comp2.fields.deps.some((d: { id: number }) => d.id === bg2.id), "re-pointed to the copy of bg");
    assert.ok(comp2.fields.terms.some((t: { id: number; kind: string }) => t.id === bg2.id && t.kind === "ff"));
    const anim2 = (await under(a2!)).find((t) => t.fields.name === "anim")!;
    assert.deepEqual(anim2.fields.other, { type: "shot", id: b2 }, "a link to a copied shot follows its copy");
    await call("admin", "/api/undo", { tx: r.body.tx });
  });

  test("a loop of links among the copies is refused when links are kept, allowed without", async () => {
    const made = await call("admin", "/api/batch", {
      ops: [
        { op: "create", type: "shot", ref: "s", fields: { project: P, code: "loop" } },
        { op: "create", type: "task", ref: "x", fields: { project: P, name: "x", entity: { type: "shot", ref: "s" } } },
        { op: "create", type: "task", ref: "y", fields: { project: P, name: "y", entity: { type: "shot", ref: "s" }, deps: [{ type: "task", ref: "x" }] } },
      ],
    });
    const [s, x, y] = (made.body.records as Rec[]).map((r) => r.id);
    // No task model here, so no dependency check: x and y wait for each other.
    assert.equal((await call("admin", "/api/bulk/update", { type: "task", ids: [x], set: { deps: [{ type: "task", id: y }] } })).status, 200);
    const r = await call("admin", "/api/bulk/duplicate", { type: "shot", ids: [s], with: [{ type: "task", link: "entity" }] });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.deepEqual(r.body.error.details.loop, { type: "task", field: "deps" });
    const ok = await call("admin", "/api/bulk/duplicate", { type: "shot", ids: [s], with: [{ type: "task", link: "entity" }], keepLinks: false });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    await call("admin", "/api/undo", { tx: ok.body.tx });
  });

  test("the copies in all are limited, counted before anything is read", async () => {
    const ops = Array.from({ length: MAX_DUPLICATE_TOTAL }, (_, i) => ({ op: "create", type: "task", fields: { project: P, name: `n${i}`, entity: { type: "shot", id: ids.b } } }));
    const made: number[] = [];
    for (let i = 0; i < ops.length; i += 1000) made.push(...((await call("admin", "/api/batch", { ops: ops.slice(i, i + 1000) })).body.records as Rec[]).map((x) => x.id));
    const r = await call("admin", "/api/bulk/duplicate", { type: "shot", ids: [ids.b], with: [{ type: "task", link: "entity" }] });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.details.total, MAX_DUPLICATE_TOTAL + 2);
    for (let i = 0; i < made.length; i += 1000) assert.equal((await call("admin", "/api/bulk/delete", { type: "task", ids: made.slice(i, i + 1000) })).status, 200);
  });

  test("one shot with 500 tasks waiting in a chain (time measured)", async () => {
    const made = await call("admin", "/api/batch", {
      ops: [
        { op: "create", type: "shot", ref: "s", fields: { project: P, code: "perf" } },
        ...Array.from({ length: 500 }, (_, i) => ({
          op: "create",
          type: "task",
          ref: `t${i}`,
          fields: { project: P, name: `t${i}`, entity: { type: "shot", ref: "s" }, status: "ip", ...(i ? { deps: [{ type: "task", ref: `t${i - 1}` }] } : {}) },
        })),
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body).slice(0, 300));
    const shot = (made.body.records as Rec[])[0]!.id;
    const start = performance.now();
    const r = await call("admin", "/api/bulk/duplicate", { type: "shot", ids: [shot], with: [{ type: "task", link: "entity" }] });
    const ms = performance.now() - start;
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    assert.deepEqual(r.body.related, { task: 500 });
    console.log(`duplicate 1 shot with 500 tasks: ${ms.toFixed(0)} ms`);
    const copies = await under(r.body.ids[0]);
    const byName = new Map(copies.map((t) => [t.fields.name as string, t]));
    assert.deepEqual(byName.get("t499")!.fields.deps, [{ type: "task", id: byName.get("t498")!.id }]);
  });
});
