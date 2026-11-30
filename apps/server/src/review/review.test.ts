import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { adminAccess, PermissionService } from "../auth/permissions.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { deleteDueOriginals, FileService } from "../files/files.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { RC, ROW_COLUMNS, type ReviewRow } from "./core.ts";
import { loadRows, mergeReview, rederiveIds, reviewIdOf } from "./review.ts";

interface Case {
  name: string;
  now: number;
  local: Array<Record<string, unknown>>;
  incoming: unknown[];
  deleted: unknown[];
  shot_map: Record<string, string>;
}
const CASES: Case[] = JSON.parse(readFileSync(new URL("./fixtures/merge_cases.json", import.meta.url), "utf8"));

const T0 = 1_790_000_000_000;
const hex = (n: number) => n.toString(16).padStart(16, "0");
const note = (id: string, over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
  id,
  kind: "note",
  shape_kind: null,
  x: null,
  y: null,
  w: null,
  h: null,
  rotation: 0,
  z_index: 0,
  color: null,
  locked: 0,
  created_at: T0,
  updated_at: T0,
  ...over,
  data: { text: "Too dark", author: "Ann", created: T0, status: "open", ctx: null, shots: [], ...data },
});
/** A row as stored: every column, deleted_at included. */
const full = (r: Record<string, unknown>): ReviewRow => Object.fromEntries(ROW_COLUMNS.map((k) => [k, r[k] ?? null])) as unknown as ReviewRow;

describe("review layer: storage, merge and API (ADR-0037)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let meta: MetaService;
  let auth: AuthService;
  let files: FileService;
  let storages: StorageRegistry;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const schema = async () => meta.load();
  const admin = async () => adminAccess((await auth.authenticate(tokens.admin!))!.user, await schema());
  const create = async (fields: Record<string, unknown>) => {
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: { type: "project", id: ids.project }, ...fields } }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records[0].id as number;
  };

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "version", label: "Version", projectScoped: true });
    await meta.createField(null, "version", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "version", { key: "media", label: "Media", type: "file" });
    auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    for (const [login, name] of [["admin", "Admin"], ["ann", "Ann"], ["bob", "Bob"], ["vera", "Vera"], ["blind", "Blind"], ["rowcond", "Rowcond"], ["editopen", "Editopen"], ["readonly", "Readonly"], ["proj", "Proj"], ["artist", "Artist"], ["lead", "Lead"], ["client", "Client"], ["stater", "Stater"], ["split", "Split"]] as const) {
      await auth.createUser({ login, name, password: `${login}-password-1`, isAdmin: login === "admin" });
    }
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await perms.saveRole("viewer", "Viewer", [{ entityType: "*", ops: ["view"] }]);
    // Edits versions, but never sees their media field.
    await perms.saveRole("blind", "Blind", [{ entityType: "*", ops: ["view", "edit"], fields: { view: ["code"], edit: ["code"] } }]);
    // Sees and edits only versions whose code is "open".
    await perms.saveRole("rowcond", "Row condition", [
      { entityType: "project", ops: ["view"] },
      { entityType: "version", ops: ["view", "edit"], where: { field: "code", op: "is", value: "open" } },
    ]);
    // Sees every version, edits only those whose code is "open".
    await perms.saveRole("editopen", "Edit open", [
      { entityType: "*", ops: ["view"] },
      { entityType: "version", ops: ["edit"], where: { field: "code", op: "is", value: "open" } },
    ]);
    // Edits versions, but the media field is read-only for them.
    await perms.saveRole("readonly", "Media read-only", [{ entityType: "*", ops: ["view", "edit"], fields: { edit: ["code"] } }]);
    // Review capabilities (ADR-0039): writes notes and changes their state, never approves.
    await perms.saveRole("artist", "Artist", [{ entityType: "*", ops: ["view", "edit"], review: ["view", "write", "noteState"] }]);
    // Approves and reads, but writes no notes.
    await perms.saveRole("lead", "Lead", [{ entityType: "*", ops: ["view", "edit"], review: ["view", "reviewState"] }]);
    // Sees the file, not its review.
    await perms.saveRole("client", "Client", [{ entityType: "*", ops: ["view"], review: [] }]);
    // Changes note states, nothing else.
    await perms.saveRole("stater", "Stater", [{ entityType: "*", ops: ["view", "edit"], review: ["view", "noteState"] }]);
    // Two rules without review lists combine as record rights do: media is editable through the first rule (open
    // versions only), every row is editable through the second (code only); together, every review is writable.
    await perms.saveRole("split", "Split", [
      { entityType: "version", ops: ["view", "edit"], where: { field: "code", op: "is", value: "open" } },
      { entityType: "*", ops: ["view", "edit"], fields: { edit: ["code"] } },
    ]);
    const users = new Map((await db.pool.query("SELECT id, login FROM users")).rows.map((r) => [r.login as string, Number(r.id)]));
    await perms.assignRole("editopen", { userId: users.get("editopen")! });
    await perms.assignRole("readonly", { userId: users.get("readonly")! });
    await perms.assignRole("editor", { userId: users.get("ann")! });
    await perms.assignRole("editor", { userId: users.get("bob")! });
    await perms.assignRole("viewer", { userId: users.get("vera")! });
    await perms.assignRole("blind", { userId: users.get("blind")! });
    await perms.assignRole("rowcond", { userId: users.get("rowcond")! });
    for (const login of ["artist", "lead", "client", "stater", "split"]) await perms.assignRole(login, { userId: users.get(login)! });
    const storage = new DiskStorage(await mkdtemp(join(tmpdir(), "review-files-")));
    storages = new StorageRegistry([storage]);
    files = new FileService(db.pool, storages, "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    for (const login of users.keys()) tokens[login] = (await auth.login(login, `${login}-password-1`))!.token;
    const p = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "P" } }] });
    ids.project = p.body.records[0].id;
    ids.open = await create({ code: "open" });
    ids.closed = await create({ code: "closed" });
    // An editor in this project only (ADR-0022).
    await perms.assignRole("editor", { userId: users.get("proj")! }, ids.project);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("Sight's merge cases give the same rows and stats through the server as in memory", async () => {
    const access = await admin();
    for (const c of CASES) {
      const id = await create({ code: c.name });
      const target = { type: "version", id, field: "media" };
      // Coreline stores ids lower-cased (as mergeRows makes them); the in-memory merge starts from the same rows.
      const local = c.local.map((r) => full({ ...r, id: String(r.id).toLowerCase() }));
      if (local.length) {
        const review = (await db.pool.query("INSERT INTO reviews (record_type, record_id, field) VALUES ('version', $1, 'media') RETURNING id", [id])).rows[0].id;
        for (const r of local) {
          await db.pool.query(
            `INSERT INTO review_rows (review_id, ${ROW_COLUMNS.join(", ")}, seq) VALUES ($1, ${ROW_COLUMNS.map((_, i) => `$${i + 2}`).join(", ")}, 0)`,
            [review, ...ROW_COLUMNS.map((k) => (k === "data" ? JSON.stringify(r.data) : r[k]))],
          );
        }
      }
      const want = RC.mergeRows(local, c.incoming, { deleted: c.deleted, now: c.now, shotMap: c.shot_map });
      const got = await mergeReview(db.pool, await schema(), access, target, { rows: c.incoming, deleted: c.deleted, now: c.now, shotMap: c.shot_map });
      assert.deepEqual(got.stats, want.stats, `${c.name}: stats`);
      const stored = new Map((await loadRows(db.pool, (await reviewIdOf(db.pool, target))!)).map((r) => [r.id, r]));
      assert.deepEqual([...stored.keys()].sort(), want.rows.map((r) => r.id).sort(), `${c.name}: ids`);
      for (const w of want.rows) assert.ok(RC.same(stored.get(w.id), full(w as unknown as Record<string, unknown>)), `${c.name}: row ${w.id}`);
      // Only what the merge changed is written and journaled.
      const changedIds = want.rows.filter((w) => !local.some((l) => RC.same(l, full(w as unknown as Record<string, unknown>)))).map((w) => w.id);
      assert.deepEqual(got.changed.map((r) => r.id).sort(), changedIds.sort(), `${c.name}: changed rows`);
    }
  });

  test("reading needs the record and its file field; writing needs edit rights on both", async () => {
    const url = (id: number, field = "media") => `/api/review/version/${id}/${field}`;
    const row = note(hex(1));
    assert.equal((await call("ann", "PUT", `${url(ids.open!)}/rows/${hex(1)}`, row)).status, 200);
    // A viewer reads but may not write.
    assert.equal((await call("vera", "GET", url(ids.open!))).status, 200);
    assert.equal((await call("vera", "PUT", `${url(ids.open!)}/rows/${hex(2)}`, note(hex(2)))).status, 403);
    assert.equal((await call("vera", "POST", `${url(ids.open!)}/merge`, { rows: [note(hex(2))] })).status, 403);
    // A user who cannot see the field sees no review anywhere: GET, writes, merge, shots.
    for (const [m, u, b] of [
      ["GET", url(ids.open!), undefined],
      ["PUT", `${url(ids.open!)}/rows/${hex(1)}`, row],
      ["DELETE", `${url(ids.open!)}/rows/${hex(1)}`, undefined],
      ["POST", `${url(ids.open!)}/merge`, { rows: [row] }],
      ["POST", `${url(ids.open!)}/rows`, { rows: [row] }],
      ["PUT", `${url(ids.open!)}/shots/${hex(9)}`, { file: 1 }],
    ] as const) {
      const r = await call("blind", m, u, b);
      assert.equal(r.status, 404, `${m} ${u}`);
      assert.ok(!JSON.stringify(r.body).includes("Too dark"));
    }
    // A record outside the row condition does not exist for the user; one inside is theirs to review.
    assert.equal((await call("rowcond", "GET", url(ids.closed!))).status, 404);
    assert.equal((await call("rowcond", "PUT", `${url(ids.closed!)}/rows/${hex(3)}`, note(hex(3)))).status, 404);
    assert.equal((await call("rowcond", "GET", url(ids.open!))).body.rows.length, 1);
    // Not a file field, unknown records, and deleted records.
    assert.equal((await call("ann", "GET", url(ids.open!, "code"))).status, 404);
    assert.equal((await call("ann", "GET", url(999_999))).status, 404);
    const gone = await create({ code: "gone" });
    await call("ann", "PUT", `${url(gone)}/rows/${hex(4)}`, note(hex(4)));
    const del = await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "version", id: gone, version: 1 }] });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal((await call("ann", "GET", url(gone))).status, 404);
    // A reader gets 403 on every write route.
    for (const [m, u, b] of [
      ["DELETE", `${url(ids.open!)}/rows/${hex(1)}`, undefined],
      ["POST", `${url(ids.open!)}/rows`, { rows: [note(hex(2))] }],
      ["PUT", `${url(ids.open!)}/shots/${hex(9)}`, { file: 1 }],
    ] as const) assert.equal((await call("vera", m, u, b)).status, 403, `${m} ${u}`);
    // The edit row condition: reads both, writes only the open one.
    assert.equal((await call("editopen", "PUT", `${url(ids.open!)}/rows/${hex(5)}`, note(hex(5)))).status, 200);
    assert.equal((await call("editopen", "PUT", `${url(ids.closed!)}/rows/${hex(5)}`, note(hex(5)))).status, 403);
    assert.equal((await call("editopen", "GET", url(ids.closed!))).status, 200);
    // The field visible but not editable: no writes.
    assert.equal((await call("readonly", "GET", url(ids.open!))).status, 200);
    for (const [m, u, b] of [
      ["PUT", `${url(ids.open!)}/rows/${hex(6)}`, note(hex(6))],
      ["DELETE", `${url(ids.open!)}/rows/${hex(1)}`, undefined],
      ["POST", `${url(ids.open!)}/rows`, { rows: [note(hex(6))] }],
    ] as const) assert.equal((await call("readonly", m, u, b)).status, 403, `${m} ${u}`);
    // A role held in the record's project counts.
    assert.equal((await call("proj", "PUT", `${url(ids.open!)}/rows/${hex(7)}`, note(hex(7)))).status, 200);
    assert.equal((await call("proj", "GET", url(ids.open!))).status, 200);
  });

  test("review capabilities per role: notes, note state and the review state are separate (ADR-0039)", async () => {
    const base = `/api/review/version/${ids.open}/media`;
    const n = hex(0xca91);
    // Every capability for an editor (no review list), only some for the others.
    assert.deepEqual((await call("ann", "GET", base)).body.caps, ["view", "write", "noteState", "reviewState"]);
    assert.deepEqual((await call("artist", "GET", base)).body.caps, ["view", "write", "noteState"]);
    assert.deepEqual((await call("lead", "GET", base)).body.caps, ["view", "reviewState"]);
    assert.deepEqual((await call("vera", "GET", base)).body.caps, ["view"]);
    // The client sees the record and its file, but not the review.
    assert.equal((await call("client", "GET", base)).status, 404);
    assert.equal((await call("client", "GET", `/api/records/version/${ids.open}`)).status, 200);

    // The artist writes a note, then changes its state.
    assert.equal((await call("artist", "PUT", `${base}/rows/${n}`, note(n, { updated_at: T0 + 1 }))).status, 200);
    const resolved = note(n, { updated_at: T0 + 2 }, { status: "done", status_at: T0 + 2 });
    assert.equal((await call("artist", "PUT", `${base}/rows/${n}`, resolved)).status, 200);
    // The lead may not write notes, nor change a note's state, nor delete one: refused whole, nothing stored.
    const before = (await call("ann", "GET", base)).body.rows.find((r: { id: string }) => r.id === n);
    const edited = await call("lead", "PUT", `${base}/rows/${n}`, note(n, { updated_at: T0 + 3 }, { text: "Too bright", edited_at: T0 + 3 }));
    assert.equal(edited.status, 403);
    assert.match(edited.body.error.message, /"write"/);
    const reopened = await call("lead", "PUT", `${base}/rows/${n}`, { ...before, data: { ...before.data, status: "open", status_at: T0 + 4 } });
    assert.equal(reopened.status, 403);
    assert.match(reopened.body.error.message, /"noteState"/);
    assert.equal((await call("lead", "DELETE", `${base}/rows/${n}?deletedAt=${T0 + 5}`)).status, 403);
    assert.deepEqual((await call("ann", "GET", base)).body.rows.find((r: { id: string }) => r.id === n), before);

    // The review state: the lead may set it, the artist may not.
    const st = hex(0x57a7);
    const state = (at: number, value: string) => ({ ...note(st, { kind: "status", updated_at: at }), data: { state: value, at, history: [{ state: value, at }] } });
    assert.equal((await call("artist", "PUT", `${base}/rows/${st}`, state(T0 + 6, "approved"))).status, 403);
    assert.equal((await call("lead", "PUT", `${base}/rows/${st}`, state(T0 + 7, "approved"))).status, 200);
    // A viewer may write nothing at all.
    assert.equal((await call("vera", "PUT", `${base}/rows/${hex(0xbeef)}`, note(hex(0xbeef)))).status, 403);
    // A reply that is a state event needs noteState; a plain reply needs write.
    const withReply = (reply: Record<string, unknown>) => ({ ...before, data: { ...before.data, replies: [reply] } });
    assert.equal((await call("lead", "PUT", `${base}/rows/${n}`, withReply({ id: "r1", text: "ok", created: T0 + 8 }))).status, 403);
    assert.equal((await call("artist", "PUT", `${base}/rows/${n}`, withReply({ id: "r2", event: "progress", created: T0 + 9 }))).status, 200);
    // Text or pictures carried by a state event are content: noteState alone is not enough.
    const now = (await call("ann", "GET", base)).body.rows.find((r: { id: string }) => r.id === n);
    const event = (extra: Record<string, unknown>) => ({ ...now, data: { ...now.data, replies: [...now.data.replies, { id: "r3", event: "done", created: T0 + 10, ...extra }] } });
    const smuggled = await call("stater", "PUT", `${base}/rows/${n}`, event({ text: "hidden words" }));
    assert.equal(smuggled.status, 403);
    assert.match(smuggled.body.error.message, /"write"/);
    assert.equal((await call("stater", "PUT", `${base}/rows/${n}`, event({}))).status, 200);
    // reviewState alone cannot turn a state row into a note, nor a note into a state row.
    const asNote = await call("lead", "PUT", `${base}/rows/${st}`, note(st, { updated_at: T0 + 20 }, { text: "planted", created: T0 + 20, edited_at: T0 + 20 }));
    assert.equal(asNote.status, 403);
    assert.match(asNote.body.error.message, /"write"/);
    assert.equal((await call("lead", "PUT", `${base}/rows/${n}`, { ...state(T0 + 99_000, "approved"), id: n })).status, 403);

    // Rules without review lists keep today's meaning, combined across rules.
    assert.deepEqual((await call("split", "GET", `/api/review/version/${ids.closed}/media`)).body.caps, ["view", "write", "noteState", "reviewState"]);
  });

  test("the first writes to a new review at once all land", async () => {
    const id = await create({ code: "race" });
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => call(i % 2 ? "ann" : "bob", "PUT", `/api/review/version/${id}/media/rows/${hex(100 + i)}`, note(hex(100 + i)))));
    assert.deepEqual(res.map((r) => r.status), Array(8).fill(200));
    assert.equal((await call("ann", "GET", `/api/review/version/${id}/media`)).body.rows.length, 8);
    assert.equal(Number((await db.pool.query("SELECT count(*) AS n FROM reviews WHERE record_id = $1", [id])).rows[0].n), 1);
  });

  test("authors cannot be forged on the row routes, whatever kind a copy claims", async () => {
    const id = await create({ code: "forge" });
    const rows = `/api/review/version/${id}/media/rows`;
    await call("ann", "PUT", `${rows}/${hex(70)}`, note(hex(70)));
    // Bob turns Ann's note into a shape claiming another author, then back into a note: still Ann's.
    await call("bob", "PUT", `${rows}/${hex(70)}`, { ...note(hex(70), { kind: "shape", updated_at: T0 + 10 }, { author: "Boss", edited_at: T0 + 10 }) });
    const back = await call("bob", "PUT", `${rows}/${hex(70)}`, note(hex(70), { updated_at: T0 + 20 }, { author: "Boss", edited_at: T0 + 20 }));
    assert.equal(back.body.row.data.author, "Ann");
    // The same through a review-state copy: note → status → note keeps Ann.
    await call("bob", "PUT", `${rows}/${hex(70)}`, { ...note(hex(70), { kind: "status", updated_at: T0 + 25 }), data: { state: "approved", at: T0 + 25, author: "Boss" } });
    const again = await call("bob", "PUT", `${rows}/${hex(70)}`, note(hex(70), { updated_at: T0 + 26 }, { author: "Boss", edited_at: T0 + 26 }));
    assert.equal(again.body.row.data.author, "Ann");
    // A new drawing names nobody; a shape made first and turned into a note later still names nobody.
    const shape = await call("bob", "PUT", `${rows}/${hex(71)}`, { id: hex(71), kind: "shape", shape_kind: "rect", created_at: T0, updated_at: T0, data: { author: "Boss", x: 0, y: 0, w: 1, h: 1 } });
    assert.ok(!("author" in shape.body.row.data));
    const turned = await call("bob", "PUT", `${rows}/${hex(71)}`, note(hex(71), { updated_at: T0 + 5 }, { author: "Boss", edited_at: T0 + 5 }));
    assert.ok(!("author" in turned.body.row.data));
    // A new reply's tombstone keeps only what a tombstone holds.
    const tomb = await call("bob", "PUT", `${rows}/${hex(70)}`, note(hex(70), {}, { replies: [{ id: hex(72), text: "forged", author: "Boss", created: T0 + 1, deleted: T0 + 2 }] }));
    assert.deepEqual(tomb.body.row.data.replies, [{ id: hex(72), created: T0 + 1, deleted: T0 + 2 }]);
    // A review state from Sight 0.17 (no `at`, no history) keeps its author when someone sends it again.
    const st = (over: Record<string, unknown> = {}) => ({ id: hex(73), kind: "status", created_at: T0, updated_at: T0, ...over, data: { state: "approved", author: "x" } });
    assert.equal((await call("ann", "PUT", `${rows}/${hex(73)}`, st())).body.row.data.author, "Ann");
    assert.equal((await call("bob", "PUT", `${rows}/${hex(73)}`, st({ updated_at: T0 + 9 }))).body.row.data.author, "Ann");
    // A new state change is the sender's, and the earlier history entry stays Ann's.
    const changed = await call("bob", "PUT", `${rows}/${hex(73)}`, {
      ...st({ updated_at: T0 + 30 }),
      data: { state: "changes", author: "Boss", at: T0 + 30, history: [{ state: "approved", author: "Boss", at: 0 }, { state: "changes", author: "Boss", at: T0 + 30 }] },
    });
    assert.equal(changed.body.row.data.author, "Bob");
    assert.deepEqual(changed.body.row.data.history.map((h: { author: string }) => h.author), ["Ann", "Bob"]);
  });

  test("a put is merged: two reviewers replying at once keep both replies, with their own names", async () => {
    const id = await create({ code: "replies" });
    const url = `/api/review/version/${id}/media/rows/${hex(10)}`;
    // The client claims another author: the server writes the signed-in user.
    const first = await call("ann", "PUT", url, note(hex(10), {}, { author: "Mallory" }));
    assert.equal(first.status, 200);
    assert.equal(first.body.row.data.author, "Ann");
    // Both started from the same copy; each adds a reply (and Bob claims the note as his).
    const base = first.body.row;
    const reply = (rid: number, text: string, author: string) => ({ id: hex(rid), text, author, created: T0 + rid });
    const [a, b] = await Promise.all([
      call("ann", "PUT", url, { ...base, updated_at: T0 + 20, data: { ...base.data, replies: [reply(21, "from Ann", "x")] } }),
      call("bob", "PUT", url, { ...base, updated_at: T0 + 22, data: { ...base.data, author: "Bob", replies: [reply(22, "from Bob", "x")] } }),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const stored = (await call("vera", "GET", `/api/review/version/${id}/media`)).body.rows[0];
    assert.deepEqual(stored.data.replies.map((r: { text: string; author: string }) => [r.text, r.author]), [["from Ann", "Ann"], ["from Bob", "Bob"]]);
    assert.equal(stored.data.author, "Ann", "the note keeps its author");
    // Bob edits Ann's reply text later: it keeps Ann's name.
    const edited = await call("bob", "PUT", url, { ...base, data: { ...base.data, replies: [{ ...reply(21, "from Ann, fixed", "Bob"), edited: T0 + 50 }] } });
    assert.deepEqual(edited.body.row.data.replies.map((r: { text: string; author: string }) => [r.text, r.author]), [["from Ann, fixed", "Ann"], ["from Bob", "Bob"]]);
  });

  test("a stale outbox entry loses to newer content, and a tombstone only deletes what is older", async () => {
    const id = await create({ code: "stale" });
    const url = `/api/review/version/${id}/media/rows/${hex(30)}`;
    await call("ann", "PUT", url, note(hex(30), {}, { text: "new text", edited_at: T0 + 100 }));
    const stale = await call("bob", "PUT", url, note(hex(30), { updated_at: T0 + 200 }, { text: "old text", edited_at: T0 + 50 }));
    assert.equal(stale.body.row.data.text, "new text");
    assert.equal(stale.body.changed, false);
    // A delete older than the content is ignored; a later one deletes.
    assert.equal((await call("ann", "DELETE", `${url}?deletedAt=${T0 + 90}`)).body.changed, false);
    const del = await call("ann", "DELETE", `${url}?deletedAt=${T0 + 300}`);
    assert.equal(del.body.row.deleted_at, T0 + 300);
    const read = (await call("ann", "GET", `/api/review/version/${id}/media`)).body;
    assert.deepEqual(read.rows, []);
    assert.deepEqual(read.deleted, [{ id: hex(30), deleted_at: T0 + 300 }]);
    // The replayed old copy does not bring it back; content edited after the delete does (an undo stamped now).
    assert.equal((await call("bob", "PUT", url, note(hex(30), {}, { text: "old text", edited_at: T0 + 50 }))).body.row.deleted_at, T0 + 300);
    assert.equal((await call("bob", "PUT", url, note(hex(30), {}, { text: "undone", edited_at: T0 + 400 }))).body.row.deleted_at, null);
  });

  test("merge keeps the authors given and re-derives ids that are not hex once", async () => {
    const id = await create({ code: "merge" });
    const t = { type: "version", id, field: "media" };
    const pkg = {
      rows: [
        { ...note("note-1", {}, { author: "Sight reviewer" }) },
        { id: "stroke-1", kind: "stroke", shape_kind: "brush", created_at: T0, updated_at: T0, data: { note: "note-1", pts: [0, 0, 0.5, 5, 5, 0.5] } },
      ],
      deleted: [],
    };
    const r = await call("ann", "POST", `/api/review/version/${id}/media/merge`, pkg);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.stats.added, 2);
    const derived = rederiveIds(t, pkg.rows, []).rows as Array<{ id: string; data: { note?: string } }>;
    assert.match(derived[0]!.id, /^[0-9a-f]{16}$/);
    assert.equal(derived[1]!.data.note, derived[0]!.id);
    const stored = (await call("ann", "GET", `/api/review/version/${id}/media`)).body.rows as Array<{ id: string; data: Record<string, unknown> }>;
    assert.deepEqual(stored.map((x) => x.id).sort(), derived.map((x) => x.id).sort());
    assert.equal(stored.find((x) => x.data.text)!.data.author, "Sight reviewer");
    // The same package again changes nothing (same derived ids, nothing newer).
    const again = await call("ann", "POST", `/api/review/version/${id}/merge`.replace("/merge", "/media/merge"), pkg);
    assert.deepEqual(again.body.stats, { added: 0, updated: 0, deleted: 0, unchanged: 2 });
    assert.equal(again.body.seq, null);
    // Coreline's own write routes refuse such ids.
    assert.equal((await call("ann", "POST", `/api/review/version/${id}/media/rows`, pkg)).status, 400);
  });

  test("every changing write is one journal event with both copies; a write that changes nothing writes none", async () => {
    const id = await create({ code: "journal" });
    const count = async () => Number((await db.pool.query("SELECT count(*) AS n FROM events WHERE entity_type = '_review'")).rows[0].n);
    const n0 = await count();
    const put = await call("ann", "PUT", `/api/review/version/${id}/media/rows/${hex(40)}`, note(hex(40)));
    assert.equal(await count(), n0 + 1);
    const e = (await db.pool.query("SELECT entity_id, op, project_id, actor_id, changes FROM events WHERE seq = $1", [put.body.seq])).rows[0];
    const review = await reviewIdOf(db.pool, { type: "version", id, field: "media" });
    assert.equal(Number(e.entity_id), review);
    assert.equal(e.op, "update");
    assert.equal(Number(e.project_id), ids.project);
    assert.deepEqual(e.changes.target, { type: "version", id, field: "media" });
    assert.equal(e.changes.rows[hex(40)][0], null);
    assert.equal(e.changes.rows[hex(40)][1].data.text, "Too dark");
    // The row carries the event's seq, for realtime catch-up.
    assert.equal(Number((await db.pool.query("SELECT seq FROM review_rows WHERE id = $1 AND review_id = $2", [hex(40), review])).rows[0].seq), put.body.seq);
    await call("ann", "PUT", `/api/review/version/${id}/media/rows/${hex(40)}`, put.body.row);
    assert.equal(await count(), n0 + 1);
    // Review events stay out of the activity feed and the record's history.
    const activity = await call("ann", "GET", `/api/activity?project=${ids.project}`);
    assert.ok(!JSON.stringify(activity.body).includes("_review"));
    const history = await call("ann", "GET", `/api/records/version/${id}/history`);
    assert.ok(!JSON.stringify(history.body).includes("Too dark"));
  });

  test("rows are validated before they are stored", async () => {
    const id = await create({ code: "invalid" });
    const url = `/api/review/version/${id}/media/rows`;
    const bad = async (row: unknown) => (await call("ann", "POST", url, { rows: [row] })).status;
    assert.equal(await bad({ ...note(hex(50)), x: "1e999" }), 400);
    assert.equal(await bad({ ...note(hex(50)), z_index: 2 ** 40 }), 400);
    assert.equal(await bad({ ...note(hex(50)), created_at: 2 ** 60 }), 400);
    assert.equal(await bad({ ...note(hex(50)), data: { text: "a\u0000b" } }), 400);
    assert.equal(await bad({ ...note(hex(50)), data: "text" }), 400);
    // Text PostgreSQL cannot store answers 400, in data (values and keys) and in the text columns.
    assert.equal(await bad({ ...note(hex(50)), data: { text: "a\ud800b" } }), 400);
    assert.equal(await bad({ ...note(hex(50)), data: { ["k\udc00"]: 1 } }), 400);
    assert.equal(await bad({ ...note(hex(50)), color: "a\u0000" }), 400);
    assert.equal(await bad({ ...note(hex(50)), color: "a\udc00" }), 400);
    assert.equal(await bad({ ...note(hex(50)), kind: "no\u0000te" }), 400);
    assert.equal(await bad({ ...note(hex(50)), shape_kind: "\u0000" }), 400);
    // A backslash-u in text is just text; a paired surrogate (an emoji) is fine.
    assert.equal((await call("ann", "PUT", `${url}/${hex(53)}`, note(hex(53), {}, { text: "C:\\u0000 😀" }))).status, 200);
    // Packages go to import: a body with neither rows nor deleted is refused, not emptied.
    assert.equal((await call("ann", "POST", `/api/review/version/${id}/media/merge`, { annotations: [note(hex(54))] })).status, 400);
    // Rows mergeRows skips (a falsy id) are skipped by merge too, not re-derived.
    const skipped = await call("ann", "POST", `/api/review/version/${id}/media/merge`, { rows: [{ ...note(hex(54)), id: 0 }] });
    assert.deepEqual(skipped.body.stats, { added: 0, updated: 0, deleted: 0, unchanged: 0 });
    assert.equal(await bad({ ...note(hex(50)), data: { text: "x".repeat(1024 * 1024 + 1) } }), 400);
    assert.equal((await call("ann", "PUT", `${url}/${hex(51)}`, note(hex(52)))).status, 400, "the body's id differs from the URL's");
    assert.equal((await call("ann", "PUT", `${url}/not-hex`, note(hex(52)))).status, 400);
    assert.equal((await call("ann", "GET", `/api/review/version/${id}/media`)).body.rows.length, 1);
    // An upper-case id is the same row as its lower-case form.
    await call("ann", "PUT", `${url}/00000000000000AB`, note("00000000000000AB"));
    assert.equal((await call("ann", "PUT", `${url}/00000000000000ab`, note("00000000000000ab"))).body.changed, false);
  });

  test("shots: the uploader's file under a shot id, signed URLs in the review, never re-pointed, original kept", async () => {
    const id = await create({ code: "shots" });
    const upload = async (who: string, bytes: Buffer) => {
      const u = await app.inject({ method: "POST", url: "/api/uploads", headers: { authorization: `Bearer ${tokens[who]}` }, payload: { name: "shot.png", size: bytes.length, mime: "image/png" } });
      const uid = u.json().id as string;
      await app.inject({ method: "PUT", url: `/api/uploads/${uid}`, headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/octet-stream", "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}` }, payload: bytes });
      return (await app.inject({ method: "POST", url: `/api/uploads/${uid}/complete`, headers: { authorization: `Bearer ${tokens[who]}` }, payload: {} })).json().id as number;
    };
    const mine = await upload("ann", Buffer.from("png-bytes-1"));
    const other = await upload("ann", Buffer.from("png-bytes-2"));
    const url = `/api/review/version/${id}/media/shots/${hex(60)}`;
    assert.equal((await call("bob", "PUT", url, { file: mine })).status, 403, "someone else's upload");
    assert.equal((await call("ann", "PUT", url, { file: mine })).status, 201);
    assert.equal((await call("ann", "PUT", url, { file: mine })).status, 200);
    assert.equal((await call("ann", "PUT", url, { file: other })).status, 409);
    const read = (await call("vera", "GET", `/api/review/version/${id}/media`)).body;
    assert.match(read.shots[hex(60)].url, /^\/api\/media\/\d+\/original\?exp=\d+&sig=/);
    const bytes = await app.inject({ method: "GET", url: read.shots[hex(60)].url });
    assert.equal(bytes.body, "png-bytes-1");
    // "Delete originals" leaves shots alone.
    await db.pool.query(
      "INSERT INTO settings (key, value) VALUES ('media.originals', '\"delete\"'), ('media.deleteOriginalsAfterHours', '0') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    );
    await db.pool.query("UPDATE files SET kind = 'image', processed_at = now() - interval '1 day' WHERE id = ANY($1::bigint[])", [[mine, other]]);
    for (const f of [mine, other]) await db.pool.query("INSERT INTO renditions (file_id, kind, key, mime, size) VALUES ($1, 'web', $2, 'image/webp', 1)", [f, `web-${f}`]);
    await deleteDueOriginals(db.pool, storages);
    const kept = (await db.pool.query("SELECT id, original_deleted_at FROM files WHERE id = ANY($1::bigint[]) ORDER BY id", [[mine, other]])).rows;
    assert.equal(kept.find((r) => Number(r.id) === mine).original_deleted_at, null);
    assert.notEqual(kept.find((r) => Number(r.id) === other).original_deleted_at, null);
    // A pdf is not a shot.
    const pdf = await upload("ann", Buffer.from("%PDF-1.4"));
    await db.pool.query("UPDATE files SET mime = 'application/pdf' WHERE id = $1", [pdf]);
    assert.equal((await call("ann", "PUT", `/api/review/version/${id}/media/shots/${hex(61)}`, { file: pdf })).status, 400);
  });

  test("a shot linked while \"delete originals\" runs keeps its original", async () => {
    const id = await create({ code: "shot-race" });
    const bytes = Buffer.from("png-race");
    const u = await app.inject({ method: "POST", url: "/api/uploads", headers: { authorization: `Bearer ${tokens.ann}` }, payload: { name: "s.png", size: bytes.length, mime: "image/png" } });
    const uid = u.json().id as string;
    await app.inject({ method: "PUT", url: `/api/uploads/${uid}`, headers: { authorization: `Bearer ${tokens.ann}`, "content-type": "application/octet-stream", "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}` }, payload: bytes });
    const file = (await app.inject({ method: "POST", url: `/api/uploads/${uid}/complete`, headers: { authorization: `Bearer ${tokens.ann}` }, payload: {} })).json().id as number;
    await db.pool.query(
      "INSERT INTO settings (key, value) VALUES ('media.originals', '\"delete\"'), ('media.deleteOriginalsAfterHours', '0') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    );
    await db.pool.query("UPDATE files SET kind = 'image', processed_at = now() - interval '1 day' WHERE id = $1", [file]);
    await db.pool.query("INSERT INTO renditions (file_id, kind, key, mime, size) VALUES ($1, 'web', $2, 'image/webp', 1)", [file, `web-${file}`]);
    // A linking transaction holds the file row (as linkShot does) while the delete pass starts; then it commits.
    const link = await db.pool.connect();
    await link.query("BEGIN");
    await link.query("SELECT 1 FROM files WHERE id = $1 FOR SHARE", [file]);
    const review = (await db.pool.query("INSERT INTO reviews (record_type, record_id, field) VALUES ('version', $1, 'media') RETURNING id", [id])).rows[0].id;
    await link.query("INSERT INTO review_shots (review_id, shot_id, file_id, seq) VALUES ($1, $2, $3, 0)", [review, hex(62), file]);
    const pass = deleteDueOriginals(db.pool, storages);
    await new Promise((r) => setTimeout(r, 200));
    await link.query("COMMIT");
    link.release();
    await pass;
    assert.equal((await db.pool.query("SELECT original_deleted_at FROM files WHERE id = $1", [file])).rows[0].original_deleted_at, null);
  });
});
