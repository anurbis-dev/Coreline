// Import (ADR-0063): text converted per field, links by name, matched updates, a dry run that writes nothing, one
// transaction to undo, errors per row and column, an EDL's cut.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { edlRows, parseEdl } from "@coreline/shared";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { parseDateTime, parseNumber, timecodeFrames } from "./import.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

test("numbers, dates and times, timecodes as spreadsheets write them", () => {
  assert.deepEqual(["1001", "1.5", "1,5", "1 001", "1,001.5", "1.001,5", "-2", "1,001,000", "1e3"].map(parseNumber), [1001, 1.5, 1.5, 1001, 1001.5, 1001.5, -2, 1001000, 1000]);
  for (const bad of ["1,001", "x", "1.2.3", "", "1,5,6"]) assert.equal(parseNumber(bad), null, bad);
  assert.equal(parseDateTime("2026-12-31T09:00:00Z", undefined), "2026-12-31T09:00:00.000Z");
  assert.equal(parseDateTime("2026-12-31T09:00+03:00", undefined), "2026-12-31T06:00:00.000Z");
  assert.equal(parseDateTime("2026-12-31 09:00", "Europe/Moscow"), "2026-12-31T06:00:00.000Z");
  assert.equal(parseDateTime("2026-07-01T09:00", "Europe/Berlin"), "2026-07-01T07:00:00.000Z", "summer time");
  assert.equal(parseDateTime("2026-12-31T09:00", undefined), null, "no zone at all");
  assert.equal(parseDateTime("2026-02-30T09:00Z", undefined), null);
  assert.deepEqual([timecodeFrames("1001", 24), timecodeFrames("01:00:00:00", 24), timecodeFrames("00:10:00;00", 29.97), timecodeFrames("1:00", 24)], [1001, 86400, 17982, null]);
});

const templates = new URL("../../../../templates/", import.meta.url);

describe("import", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  let project = 0;
  const call = async (who: string, method: "GET" | "POST", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const shots = async () =>
    (await call("admin", "POST", "/api/query", { type: "shot", sort: [{ field: "code" }] })).body.records.map((r: { fields: Record<string, any> }) => ({
      code: r.fields.code,
      status: r.fields.status,
      cut_in: r.fields.cut_in,
      cut_out: r.fields.cut_out,
      sequence: r.fields.sequence?.id ?? null,
      tags: r.fields.tags,
    }));
  const COLUMNS = ["code", "sequence", "status", "cut_in", "cut_out", "tags"];

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await perms.saveRole("viewer", "Viewer", [{ entityType: "*", ops: ["view"] }]);
    await perms.assignRole("viewer", { userId: ann.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "sequence", fields: { project: { type: "project", ref: "p" }, code: "sq010" } },
        { op: "create", type: "sequence", fields: { project: { type: "project", ref: "p" }, code: "twin" } },
        { op: "create", type: "sequence", fields: { project: { type: "project", ref: "p" }, code: "twin" } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    project = seeded.body.records[0].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("a dry run converts and checks everything and writes nothing; the import is one transaction to undo", async () => {
    const rows = [
      ["sh010", "sq010", "In progress", "1001", "1048", "hero, night"],
      ["sh020", "sq010", "wtg", "1001", "1,5e3", ""],
    ];
    const dry = await call("admin", "POST", "/api/import", { type: "shot", project, columns: COLUMNS, rows, match: "code", dryRun: true });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.deepEqual([dry.body.creates, dry.body.updates, dry.body.errors, dry.body.tx], [2, 0, [], undefined]);
    assert.deepEqual(dry.body.rows[0].changes.status, [null, "ip"], "a status by its label");
    assert.deepEqual(await shots(), []);

    const done = await call("admin", "POST", "/api/import", { type: "shot", project, columns: COLUMNS, rows, match: "code" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.ok(done.body.tx);
    const sq = (await call("admin", "POST", "/api/query", { type: "sequence", filter: { field: "code", op: "is", value: "sq010" } })).body.records[0].id;
    assert.deepEqual(await shots(), [
      { code: "sh010", status: "ip", cut_in: 1001, cut_out: 1048, sequence: sq, tags: ["hero", "night"] },
      { code: "sh020", status: "wtg", cut_in: 1001, cut_out: 1500, sequence: sq, tags: null },
    ]);
    assert.equal((await call("admin", "POST", "/api/undo", { tx: done.body.tx })).status, 200);
    assert.deepEqual(await shots(), []);
    // Again, for the next tests.
    assert.ok((await call("admin", "POST", "/api/import", { type: "shot", project, columns: COLUMNS, rows, match: "code" })).body.tx);
  });

  test("importing again updates what changed, leaves the rest, adds what is new", async () => {
    const r = await call("admin", "POST", "/api/import", {
      type: "shot",
      project,
      columns: ["code", null, "cut_out"],
      rows: [
        ["sh010", "ignored", "1060"],
        ["sh020", "x", "1500"],
        ["sh030", "", "1100"],
      ],
      match: "code",
      dryRun: true,
    });
    assert.deepEqual([r.body.creates, r.body.updates, r.body.unchanged, r.body.errors], [1, 1, 1, []]);
    assert.deepEqual(r.body.rows.map((x: { op: string; changes: object }) => [x.op, x.changes]), [
      ["update", { cut_out: [1048, 1060] }],
      ["unchanged", {}],
      ["create", { code: [null, "sh030"], cut_out: [null, 1100] }],
    ]);
  });

  test("errors name the row and column; nothing is written while there are any", async () => {
    const r = await call("admin", "POST", "/api/import", {
      type: "shot",
      project,
      columns: COLUMNS,
      rows: [
        ["sh040", "nowhere", "Nope", "ten", "", ""],
        ["sh050", "twin", "", "", "", ""],
        ["sh060", "sq010", "", "", "", ""],
        ["sh060", "sq010", "", "", "", ""],
        ["", "sq010", "", "", "", ""],
      ],
      match: "code",
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.tx, undefined);
    assert.deepEqual(
      r.body.errors.map((e: { row: number; column?: number }) => [e.row, e.column ?? null]),
      [
        [1, 2],
        [1, 3],
        [1, 4],
        [2, 2],
        [4, 1],
        [5, 1],
      ],
    );
    assert.match(r.body.errors[3].message, /2 records are named "twin"/);
    assert.match(r.body.errors[4].message, /row 3 has the same Code/, "two new rows with one match value would be duplicates");
    assert.deepEqual((await shots()).map((s: { code: string }) => s.code), ["sh010", "sh020"]);
    // The batch's own checks run in the dry run too: a record without its required field names its row.
    const missing = await call("admin", "POST", "/api/import", { type: "shot", project, columns: ["code", "cut_in"], rows: [["sh070", "1"], ["", "2"]], dryRun: true });
    assert.deepEqual(missing.body.errors.map((e: { row: number }) => e.row), [2]);
    assert.doesNotMatch(missing.body.errors[0].message, /^[:,]/);
    // Bad requests: an unknown field, a file field, a project-scoped type without a project.
    assert.equal((await call("admin", "POST", "/api/import", { type: "shot", project, columns: ["nope"], rows: [] })).status, 400);
    assert.equal((await call("admin", "POST", "/api/import", { type: "version", project, columns: ["media"], rows: [] })).status, 400);
    assert.equal((await call("admin", "POST", "/api/import", { type: "shot", columns: ["code"], rows: [["x"]] })).status, 400);
  });

  test("choices by label, several links by name, and a second import of them changes nothing", async () => {
    const assets = await call("admin", "POST", "/api/import", { type: "asset", project, columns: ["code", "asset_type"], rows: [["chair", "Prop"], ["table", "prop"], ["hero", "char"]] });
    assert.equal(assets.status, 200, JSON.stringify(assets.body));
    assert.deepEqual(assets.body.rows.map((x: { changes: { asset_type: unknown[] } }) => x.changes.asset_type[1]), ["prop", "prop", "char"]);
    assert.equal((await call("admin", "POST", "/api/import", { type: "asset", project, columns: ["code", "asset_type"], rows: [["lamp", "Nope"]], dryRun: true })).body.errors[0].column, 2);
    const body = { type: "shot", project, columns: ["code", "assets"], rows: [["sh010", "chair; table"]], match: "code" };
    const first = await call("admin", "POST", "/api/import", body);
    assert.deepEqual([first.body.updates, first.body.errors], [1, []]);
    const again = await call("admin", "POST", "/api/import", { ...body, dryRun: true });
    assert.deepEqual([again.body.updates, again.body.unchanged], [0, 1]);
  });

  test("a paste (ADR-0083): rows by record id, empty cells clear, unknown ids refused, one transaction to undo", async () => {
    const recs = (await call("admin", "POST", "/api/query", { type: "shot", sort: [{ field: "code" }] })).body.records as Array<{ id: number; fields: Record<string, any> }>;
    const [a, b] = recs;
    assert.ok(a && b);
    const before = await shots();
    const bad = await call("admin", "POST", "/api/import", {
      type: "shot",
      project,
      columns: ["id", "status", "cut_in"],
      match: "id",
      blanks: "clear",
      rows: [
        [String(a.id), "nope", "1"],
        ["999999", "wtg", "2"],
        ["x", "wtg", "3"],
      ],
    });
    assert.equal(bad.status, 200, JSON.stringify(bad.body));
    assert.deepEqual(
      bad.body.errors.map((e: { row: number; column?: number }) => [e.row, e.column]),
      [
        [1, 2],
        [2, 1],
        [3, 1],
      ],
      "every refused cell is named",
    );
    assert.deepEqual(await shots(), before, "nothing written");

    const done = await call("admin", "POST", "/api/import", {
      type: "shot",
      project,
      columns: ["id", "cut_in", "tags"],
      match: "id",
      blanks: "clear",
      rows: [
        [`#${a.id}`, "", ""],
        [String(b.id), "1200", "x; y"],
      ],
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.deepEqual([done.body.creates, done.body.updates, done.body.errors], [0, 2, []]);
    const after = await shots();
    assert.deepEqual([after[0]!.cut_in, after[0]!.tags, after[1]!.cut_in, after[1]!.tags], [null, null, 1200, ["x", "y"]]);
    assert.equal((await call("admin", "POST", "/api/undo", { tx: done.body.tx })).status, 200);
    assert.deepEqual(await shots(), before, "one undo puts every cell back");

    const json = await call("admin", "POST", "/api/import", { type: "shot", project, columns: ["id", "tags"], match: "id", rows: [[String(b.id), '["Smith, John","x"]']], dryRun: true });
    assert.deepEqual(json.body.rows[0].changes.tags, [null, ["Smith, John", "x"]], "a JSON list keeps a tag with a comma whole");
    const emptyKey = await call("admin", "POST", "/api/import", { type: "shot", project, columns: ["code", "cut_in"], match: "code", blanks: "clear", rows: [["", "5"]], dryRun: true });
    assert.equal(emptyKey.status, 200, JSON.stringify(emptyKey.body));
    assert.match(emptyKey.body.errors[0].message, /cannot be matched/, "an empty match key is a row error, also when blanks clear");
    const twice = await call("admin", "POST", "/api/import", { type: "shot", project, columns: ["id", "id"], match: "id", rows: [] });
    assert.equal(twice.status, 400);
    const noIdCol = await call("admin", "POST", "/api/import", { type: "shot", project, columns: ["code"], match: "id", rows: [] });
    assert.equal(noIdCol.status, 400);
    const blank = await call("admin", "POST", "/api/import", { type: "shot", project, columns: ["id", "cut_in"], match: "id", rows: [[String(b.id), ""]], dryRun: true });
    assert.deepEqual([blank.body.updates, blank.body.unchanged], [0, 1], "without blanks: clear an empty cell is left as it is");
  });

  test("never beyond the caller's rights", async () => {
    const r = await call("ann", "POST", "/api/import", { type: "shot", project, columns: ["code"], rows: [["sh090"]], dryRun: true });
    assert.equal(r.status, 403, JSON.stringify(r.body));
  });

  test("an edit: shots matched by name get their cut and order", async () => {
    const edl = `TITLE: CUT 2
FCM: NON-DROP FRAME
001  A001 V     C        01:00:10:00 01:00:12:00 01:00:00:00 01:00:02:00
* LOC: 01:00:00:12 RED sh010
002  A002 V     C        02:00:00:00 02:00:01:12 01:00:02:00 01:00:03:12
* FROM CLIP NAME: sh080.mov
`;
    const { columns, rows } = edlRows(parseEdl(edl), { fps: 24, startFrame: 1001, handles: 8 });
    const map: Record<string, string> = { name: "code", order: "cut_order", cut_in: "cut_in", cut_out: "cut_out", head_in: "head_in", tail_out: "tail_out" };
    const r = await call("admin", "POST", "/api/import", { type: "shot", project, columns: columns.map((c) => map[c] ?? null), rows, match: "code" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.creates, r.body.updates, r.body.errors], [1, 1, []]);
    const sh010 = (await call("admin", "POST", "/api/query", { type: "shot", filter: { field: "code", op: "is", value: "sh010" } })).body.records[0].fields;
    assert.deepEqual([sh010.cut_order, sh010.head_in, sh010.cut_in, sh010.cut_out, sh010.tail_out], [1, 1001, 1009, 1056, 1064]);
  });
});
