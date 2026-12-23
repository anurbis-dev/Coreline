import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { parseCsv } from "@coreline/shared";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { LinkNames } from "../data/export.ts";

describe("CSV export (ADR-0084)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  let shots: number[] = [];

  const call = async (who: string, url: string, json: unknown) => {
    const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${tokens[who]}` }, payload: json as object });
    return { status: res.statusCode, headers: res.headers, text: res.body, rows: res.statusCode === 200 ? parseCsv(res.body, res.body.includes("\t") ? "\t" : ",") : [] };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, {
      key: "st",
      label: "Status",
      statuses: [
        { key: "wtg", label: "Waiting" },
        { key: "ip", label: "In progress" },
      ],
    });
    await meta.createEntityType(null, { key: "asset", label: "Asset" });
    await meta.createField(null, "asset", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createEntityType(null, { key: "sequence", label: "Sequence" });
    await meta.createField(null, "sequence", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "sequence", { key: "budget", label: "Budget", type: "number" });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "shot", { key: "cut_in", label: "Cut in", type: "number", filterable: true });
    await meta.createField(null, "shot", { key: "due", label: "Due", type: "date" });
    await meta.createField(null, "shot", { key: "assets", label: "Assets", type: "multi_entity", settings: { targets: ["asset"] } });
    await meta.createField(null, "shot", { key: "sequence", label: "Sequence", type: "entity", settings: { targets: ["sequence"] } });
    await meta.createField(null, "shot", { key: "tags", label: "Tags", type: "tags" });
    await meta.createField(null, "shot", { key: "note", label: "Note", type: "longtext" });
    await meta.createField(null, "shot", { key: "secret", label: "Bid notes", type: "text" });
    await meta.createField(null, "shot", { key: "final", label: "Final", type: "checkbox" });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    // Bob sees shots in progress without their bid notes, assets other than "a3", and no sequence budgets.
    await perms.saveRole("limited", "Limited", [
      { entityType: "project", ops: ["view"] },
      {
        entityType: "shot",
        ops: ["view"],
        where: { field: "status", op: "is", value: "ip" },
        fields: { view: ["code", "status", "cut_in", "due", "assets", "sequence", "tags", "note", "final", "project"] },
      },
      { entityType: "asset", ops: ["view"], where: { field: "code", op: "is_not", value: "a3" } },
      { entityType: "sequence", ops: ["view"], fields: { view: ["code"] } },
    ]);
    await auth.createUser({ login: "cy", name: "Cy", password: "cy-password-12" });
    await perms.assignRole("limited", { userId: 2 });
    await perms.assignRole("limited", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, exportIdleMs: 1500 } });
    for (const [who, pw] of [
      ["admin", "admin-password"],
      ["bob", "bob-password-1"],
      ["cy", "cy-password-12"],
    ] as const)
      tokens[who] = (await auth.login(who, pw))!.token;
    const P = { type: "project", ref: "p" };
    const A = (i: number) => ({ type: "asset", ref: `a${i}` });
    const ops = [
      { op: "create", type: "project", ref: "p", fields: { name: "Moon" } },
      ...[1, 2, 3].map((i) => ({ op: "create", type: "asset", ref: `a${i}`, fields: { project: P, code: `a${i}` } })),
      { op: "create", type: "sequence", ref: "sq", fields: { project: P, code: "SQ01", budget: 5 } },
      ...Array.from({ length: 2500 }, (_, i) => ({
        op: "create",
        type: "shot",
        fields: {
          project: P,
          code: `sh${String(i).padStart(4, "0")}`,
          status: i % 2 ? "ip" : "wtg",
          cut_in: 1001 + (i % 7),
          due: "2026-11-01",
          assets: i === 1 ? [A(1), A(3), A(2)] : [],
          sequence: { type: "sequence", ref: "sq" },
          tags: ["hero", "night"],
          note: i === 1 ? 'two\nlines, "quoted"' : i === 3 ? "=1+2" : null,
          secret: "cheap",
          final: i === 1,
        },
      })),
    ];
    for (let k = 0; k < ops.length; k += 1000) {
      const seeded = await app.inject({
        method: "POST",
        url: "/api/batch",
        headers: { authorization: `Bearer ${tokens.admin}` },
        payload: { ops: k === 0 ? ops.slice(0, 1000) : ops.slice(k, k + 1000) },
      });
      // Refs only resolve inside one batch: later batches name the project, assets and sequence by id.
      assert.equal(seeded.statusCode, 200, seeded.body);
      if (k === 0) {
        const recs = seeded.json().records as Array<{ id: number; type: string }>;
        const project = recs[0]!.id;
        const assetIds = recs.slice(1, 4).map((r) => r.id);
        const seq = recs[4]!.id;
        for (const op of ops.slice(1000) as Array<{ fields: Record<string, unknown> }>) {
          op.fields.project = { type: "project", id: project };
          op.fields.sequence = { type: "sequence", id: seq };
          op.fields.assets = (op.fields.assets as unknown[]).map((_, j) => ({ type: "asset", id: assetIds[j]! }));
        }
      }
    }
    shots = (await db.pool.query("SELECT id FROM e_shot ORDER BY id")).rows.map((r) => Number(r.id));
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("streams every row in the view's order, with display values and a header from field labels", async () => {
    const r = await call("admin", "/api/export/csv", {
      type: "shot",
      sort: [{ field: "cut_in", dir: "desc" }, { field: "code" }],
      columns: ["code", "status", "cut_in", "due", "assets", "sequence.code", "tags", "note", "final", "secret"],
    });
    assert.equal(r.status, 200, r.text);
    assert.match(String(r.headers["content-type"]), /^text\/csv; charset=utf-8/);
    assert.match(String(r.headers["content-disposition"]), /attachment; filename="Shots?-\d{4}-\d{2}-\d{2}\.csv"/);
    assert.ok(r.text.startsWith("\uFEFF"), "a byte order mark for Excel by default");
    assert.deepEqual(r.rows[0], ["Code", "Status", "Cut in", "Due", "Assets", "Sequence > Code", "Tags", "Note", "Final", "Bid notes"]);
    assert.equal(r.rows.length, 2501, "every row, past several cursor batches");
    const cutIns = r.rows.slice(1).map((row) => Number(row[2]));
    assert.deepEqual(
      cutIns,
      [...cutIns].sort((a, b) => b - a),
      "the view's sort",
    );
    const sh1 = r.rows.find((row) => row[0] === "sh0001")!;
    assert.deepEqual(sh1, ["sh0001", "In progress", "1002", "2026-11-01", "a1, a3, a2", "SQ01", "hero, night", 'two\nlines, "quoted"', "true", "cheap"]);
    assert.equal(r.rows.find((row) => row[0] === "sh0003")![7], "'=1+2", "formulas are defused");
  });

  test("a reader sees only their rows, fields and linked records; hidden fields are unknown", async () => {
    const hidden = await call("bob", "/api/export/csv", { type: "shot", columns: ["code", "secret"] });
    assert.equal(hidden.status, 400);
    assert.match(hidden.text, /unknown field \\"secret\\"/);
    assert.equal((await call("bob", "/api/export/csv", { type: "shot", columns: ["code", "sequence.budget"] })).status, 400, "a hidden field through a link too");
    assert.equal((await call("bob", "/api/export/csv", { type: "shot", columns: ["code"], filter: { field: "secret", op: "is", value: "x" } })).status, 400, "nor in the filter");

    const r = await call("bob", "/api/export/csv", { type: "shot", sort: [{ field: "code" }], columns: ["code", "status", "assets", "sequence.code"], bom: false });
    assert.equal(r.status, 200, r.text);
    assert.ok(!r.text.startsWith("\uFEFF"));
    assert.equal(r.rows.length, 1251, "only shots in progress");
    assert.ok(r.rows.slice(1).every((row) => row[1] === "In progress"));
    assert.deepEqual(r.rows[1], ["sh0001", "In progress", "a1, a2", "SQ01"], "a hidden asset leaves no name");
    assert.ok(!r.text.includes("cheap") && !r.text.includes("Bid notes"));
  });

  test("a selection keeps the view's order; a separator for other locales", async () => {
    const picked = [shots[5]!, shots[2]!, shots[9]!];
    const r = await call("admin", "/api/export/csv", { type: "shot", sort: [{ field: "code", dir: "desc" }], columns: ["code", "cut_in"], ids: picked, separator: "\t" });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.rows, [
      ["Code", "Cut in"],
      ["sh0009", "1003"],
      ["sh0005", "1006"],
      ["sh0002", "1003"],
    ]);
    // Bob's selection drops the rows he may not see.
    const bob = await call("bob", "/api/export/csv", { type: "shot", sort: [{ field: "code" }], columns: ["code"], ids: picked });
    assert.deepEqual(bob.rows, [["Code"], ["sh0005"], ["sh0009"]]);
  });

  test("a saved view: its filter, columns and groups flattened into the sort", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/views",
      headers: { authorization: `Bearer ${tokens.admin}` },
      payload: {
        entityType: "shot",
        name: "By status",
        shared: true,
        definition: { filter: { field: "cut_in", op: "is", value: 1001 }, fields: ["code", "status", "secret"], sort: [{ field: "code", dir: "desc" }], groupBy: "status" },
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id as number;
    const r = await call("admin", "/api/export/csv", { view: id });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.rows[0], ["Code", "Status", "Bid notes"]);
    const statuses = r.rows.slice(1).map((row) => row[1]);
    const firstWaiting = statuses.indexOf("Waiting");
    assert.ok(
      firstWaiting > 0 && statuses.slice(0, firstWaiting).every((s) => s === "In progress") && statuses.slice(firstWaiting).every((s) => s === "Waiting"),
      "grouped by status (by key: ip, then wtg)",
    );
    const inProgress = r.rows.slice(1, firstWaiting + 1).map((row) => row[0]);
    assert.deepEqual(inProgress, [...inProgress].sort().reverse(), "then the view's sort within a group");
    // Bob gets the view without the column he may not see.
    const bob = await call("bob", "/api/export/csv", { view: id });
    assert.equal(bob.status, 200, bob.text);
    assert.deepEqual(bob.rows[0], ["Code", "Status"]);
    assert.equal((await call("admin", "/api/export/csv", { view: id, type: "shot" })).status, 400);
  });

  test("exports are limited per person and per server; a client that stops reading or goes away gives its cursor back", async () => {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    // Files far larger than the socket buffers, so a client that stops reading holds its export open.
    await db.pool.query(`UPDATE e_shot SET data = jsonb_set(data, '{note}', to_jsonb(repeat('x', 8000))) WHERE NOT data ? 'note' OR data->'note' = 'null'`);
    const body = JSON.stringify({ type: "shot", columns: ["code", "note", "tags"], sort: [{ field: "code" }] });
    const post = (who: string, signal?: AbortSignal) =>
      fetch(`${address}/api/export/csv`, { method: "POST", headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/json" }, body, ...(signal ? { signal } : {}) });
    const busy = async (who: string) => {
      const r = await post(who);
      assert.equal(r.status, 429, who);
      assert.equal(((await r.json()) as { error: { code: string } }).error.code, "busy");
    };
    const inUse = () => db.pool.totalCount - db.pool.idleCount;
    const settle = async () => {
      for (let i = 0; i < 200 && inUse() > 0; i++) await new Promise((r) => setTimeout(r, 20));
    };
    // A download that reads its first bytes and then stalls.
    const stall = async (who: string) => {
      const ac = new AbortController();
      const reader = (await post(who, ac.signal)).body!.getReader();
      assert.ok((await reader.read()).value!.length > 0);
      return { ac, reader };
    };
    const a = await stall("admin");
    await busy("admin");
    const b = await stall("bob");
    await busy("cy");
    // Nobody reads: after the idle time (1.5 s here) both exports end and give back their connections and slots.
    await new Promise((r) => setTimeout(r, 2500));
    await settle();
    assert.equal(inUse(), 0, "the stalled exports' cursors are back in the pool");
    for (const x of [a, b]) {
      await x.reader.cancel().catch(() => {});
      x.ac.abort();
    }
    // A client that goes away mid-file.
    const c = await stall("cy");
    await c.reader.cancel().catch(() => {});
    c.ac.abort();
    await settle();
    assert.equal(inUse(), 0, "an abandoned download's cursor is back in the pool");
    const after = await post("admin");
    assert.equal(after.status, 200);
    assert.equal(parseCsv(await after.text()).length, 2501, "and exports run again");
    await db.pool.query(`UPDATE e_shot SET data = data - 'note' WHERE length(data->>'note') = 8000`);
  });

  test("link names stay whole across batches when the name cache starts again", async () => {
    const schema = await new MetaService(db.pool).load();
    const access = await new PermissionService(db.pool).accessFor((await new AuthService(db.pool).getUser(1))!, schema);
    const [a1, a2, a3] = (await db.pool.query("SELECT id FROM e_asset ORDER BY id")).rows.map((r) => ({ type: "asset", id: Number(r.id) }));
    const names = new LinkNames(db.pool, access, 1);
    await names.load([a1!, a2!]);
    // The cache is past its limit: the next batch starts it again, and still finds the name it needs.
    await names.load([a1!, a3!]);
    assert.deepEqual([names.get(a1!), names.get(a3!)], ["a1", "a3"]);
  });

  test("bad input is refused before any byte is sent", async () => {
    assert.equal((await call("admin", "/api/export/csv", { type: "shot", columns: [] })).status, 400);
    assert.equal((await call("admin", "/api/export/csv", { type: "nope", columns: ["code"] })).status, 400);
    assert.equal((await call("admin", "/api/export/csv", { type: "shot", columns: ["code"], filter: { field: "nope", op: "is", value: 1 } })).status, 400);
    assert.equal((await call("admin", "/api/export/csv", { type: "shot", columns: ["code"], sort: [{ field: "assets" }] })).status, 400);
    assert.equal((await call("admin", "/api/export/csv", { type: "shot", columns: ["code"], separator: "|" })).status, 400);
    const anon = await app.inject({ method: "POST", url: "/api/export/csv", payload: { type: "shot", columns: ["code"] } });
    assert.equal(anon.statusCode, 401);
    // No connection is left behind by refused or finished exports.
    assert.equal(db.pool.totalCount - db.pool.idleCount, 0);
  });
});
