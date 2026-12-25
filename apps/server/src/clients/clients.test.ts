// Client review site (ADR-0098): client accounts see only what is shared with their groups, on every path.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch } from "../data/write.ts";
import { queryRecords, QueryError } from "../data/query.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, MIGRATIONS_DIR } from "../db/migrate.ts";
import { hashPassword } from "../auth/password.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { FileService } from "../files/files.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("client review site", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let auth: AuthService;
  let perms: PermissionService;
  let meta: MetaService;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const versions: Record<string, number> = {};
  let group = 0;
  let invitePath = "";

  const call = async (who: string | null, method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: who ? { authorization: `Bearer ${tokens[who]}` } : {},
      ...(json !== undefined ? { payload: json as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {}, headers: res.headers };
  };
  const schema = async (): Promise<LoadedSchema> => meta.load();
  const record = async (type: string, id: number) => {
    const s = await schema();
    return (await queryRecords(db.pool, s, { type, filter: { field: "id", op: "is", value: id }, limit: 1, includeDeleted: true })).records[0]!;
  };
  const trash = async (type: string, id: number, op: "delete" | "restore") => {
    const r = await record(type, id);
    await applyBatch(db.pool, await schema(), ids.admin!, [{ op, type, id, version: r.version }]);
  };

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    ids.admin = (await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true })).id;
    ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" })).id;
    const files = new FileService(db.pool, new StorageRegistry([new DiskStorage(await mkdtemp(join(tmpdir(), "client-files-")))]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    tokens.ann = (await auth.login("ann", "ann-password-1"))!.token;

    const p = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "m", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "project", ref: "s", fields: { name: "Sun", code: "sun" } },
        { op: "create", type: "version", ref: "v1", fields: { project: { type: "project", ref: "m" }, code: "v001", description: "first", status: "rev" } },
        { op: "create", type: "version", ref: "v2", fields: { project: { type: "project", ref: "m" }, code: "v002", description: "second", status: "rev" } },
        { op: "create", type: "version", ref: "v3", fields: { project: { type: "project", ref: "m" }, code: "v003", description: "internal only" } },
        { op: "create", type: "version", ref: "s1", fields: { project: { type: "project", ref: "s" }, code: "s001" } },
        { op: "create", type: "note", ref: "n1", fields: { project: { type: "project", ref: "m" }, subject: "internal", body: "do not show", about: { type: "version", ref: "v1" } } },
      ],
    });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const [moon, sun, v1, v2, v3, s1, n1] = p.body.records.map((r: { id: number }) => r.id);
    Object.assign(ids, { moon, sun, n1 });
    Object.assign(versions, { v1, v2, v3, s1 });
    const pl = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "playlist", fields: { project: { type: "project", id: moon }, code: "Client dailies", description: "for Acme", versions: [{ type: "version", id: v2 }, { type: "version", id: v1 }] } },
        { op: "create", type: "playlist", fields: { project: { type: "project", id: moon }, code: "Internal", versions: [{ type: "version", id: v3 }] } },
        { op: "create", type: "playlist", fields: { project: { type: "project", id: sun }, code: "Sun dailies", versions: [{ type: "version", id: s1 }] } },
      ],
    });
    assert.equal(pl.status, 200, JSON.stringify(pl.body));
    [ids.shared, ids.internal, ids.sunList] = pl.body.records.map((r: { id: number }) => r.id);
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("an administrator creates a client account with a one-time invite link", async () => {
    const r = await call("admin", "POST", "/api/admin/clients", { login: "acme", name: "Acme Director", email: "dir@acme.example" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.user.kind, "client");
    assert.equal(r.body.user.isAdmin, false);
    assert.match(r.body.invite.path, /^\/client\/invite#cli_/);
    ids.acme = r.body.user.id;
    invitePath = r.body.invite.path;
    // No token or hash in the journal.
    const events = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_user' AND entity_id = $1", [ids.acme])).rows;
    assert.ok(events.length >= 2);
    assert.ok(!JSON.stringify(events).includes("cli_"));
    const list = await call("admin", "GET", "/api/admin/clients");
    assert.deepEqual(list.body.clients.map((c: { user: { login: string } }) => c.user.login), ["acme"]);
    assert.ok(list.body.clients[0].invite.expiresAt);
  });

  test("the invite link sets a password once; a weak password does not use it up", async () => {
    const token = invitePath.split("#")[1]!;
    assert.equal((await call(null, "POST", "/api/client/invite/accept", { token: "cli_wrong", password: "acme-password-1" })).status, 404);
    const weak = await call(null, "POST", "/api/client/invite/accept", { token, password: "short" });
    assert.equal(weak.status, 400, JSON.stringify(weak.body));
    const ok = await call(null, "POST", "/api/client/invite/accept", { token, password: "acme-password-1", returnToken: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.user.kind, "client");
    assert.match(String(ok.headers["set-cookie"]), /coreline_session=cts_/);
    tokens.acme = ok.body.token;
    assert.equal((await call(null, "POST", "/api/client/invite/accept", { token, password: "acme-password-2" })).status, 404, "used once");
    // A new invite replaces the old one; the earlier link is dead even if it was never used.
    const a = (await call("admin", "POST", `/api/admin/clients/${ids.acme}/invite`)).body.invite.token;
    const b = (await call("admin", "POST", `/api/admin/clients/${ids.acme}/invite`)).body.invite.token;
    assert.equal((await call(null, "POST", "/api/client/invite/accept", { token: a, password: "acme-password-3" })).status, 404);
    assert.notEqual(a, b);
    await db.pool.query("DELETE FROM client_invites WHERE user_id = $1", [ids.acme]);
  });

  test("before anything is shared a client sees no project", async () => {
    const r = await call("acme", "GET", "/api/client/home");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.projects, []);
  });

  test("groups and shares are journaled and checked", async () => {
    const g = await call("admin", "POST", "/api/admin/client-groups", { project: ids.moon, name: "Acme on Moon" });
    assert.equal(g.status, 201, JSON.stringify(g.body));
    group = g.body.group.id;
    assert.equal((await call("admin", "PUT", `/api/admin/client-groups/${group}/members/${ids.acme}`)).status, 200);
    // A studio account cannot join a client group.
    assert.equal((await call("admin", "PUT", `/api/admin/client-groups/${group}/members/${ids.ann}`)).status, 400);
    // Only configured container types, only records of the group's project.
    assert.equal((await call("admin", "PUT", `/api/admin/client-groups/${group}/shares/version/${versions.v1}`)).status, 400);
    assert.equal((await call("admin", "PUT", `/api/admin/client-groups/${group}/shares/playlist/${ids.sunList}`)).status, 400);
    assert.equal((await call("admin", "PUT", `/api/admin/client-groups/${group}/shares/playlist/999999`)).status, 404);
    const s = await call("admin", "PUT", `/api/admin/client-groups/${group}/shares/playlist/${ids.shared}`);
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.deepEqual(s.body.group.shares.map((x: { type: string; id: number }) => [x.type, x.id]), [["playlist", ids.shared]]);
    const events = (await db.pool.query("SELECT op, changes FROM events WHERE entity_type = '_client_group' AND entity_id = $1 ORDER BY seq", [group])).rows;
    assert.deepEqual(events.map((e) => e.op), ["create", "update", "update"]);
    assert.deepEqual(events[2].changes, { shareAdded: { type: "playlist", id: ids.shared } });
    // Sharing again writes nothing.
    await call("admin", "PUT", `/api/admin/client-groups/${group}/shares/playlist/${ids.shared}`);
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM events WHERE entity_type = '_client_group' AND entity_id = $1", [group])).rows[0].n, 3);
  });

  test("home lists the shared playlist with only the configured fields", async () => {
    const r = await call("acme", "GET", "/api/client/home");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.projects.length, 1);
    const p = r.body.projects[0];
    assert.equal(p.id, ids.moon);
    assert.equal(p.fields.name, "Moon");
    assert.equal(p.fields.code, undefined, "project code is not configured");
    assert.equal(p.fields.budget, undefined);
    assert.deepEqual(p.shared.map((c: { id: number }) => c.id), [ids.shared]);
    const c = p.shared[0];
    assert.equal(c.items, 2);
    assert.equal(c.fields.code, "Client dailies");
    assert.equal(c.fields.versions, undefined, "the raw list is never sent");
    assert.equal(c.fields.owner, undefined);
    assert.equal(c.fields.status, undefined);
  });

  test("a shared playlist lists its versions in order, with only the configured fields", async () => {
    const r = await call("acme", "GET", `/api/client/containers/playlist/${ids.shared}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.items.map((i: { id: number }) => i.id), [versions.v2, versions.v1]);
    const v = r.body.items[0].fields;
    assert.equal(v.code, "v002");
    for (const hidden of ["status", "artist", "task", "entity", "tags"]) assert.equal(v[hidden], undefined, hidden);
    assert.equal(r.body.project.fields.name, "Moon");
  });

  test("the client site gets labels, thumbnails and covers only through the client's access (slice 3)", async () => {
    const file = async (name: string, mime: string, renditions: string[]) => {
      const r = await db.pool.query("INSERT INTO files (storage, key, name, size, mime, sha256, status) VALUES ('disk', $1, $1, 10, $2, '', 'ready') RETURNING id", [name, mime]);
      const id = Number(r.rows[0].id);
      for (const kind of renditions) await db.pool.query("INSERT INTO renditions (file_id, kind, key, mime, size, width, height) VALUES ($1, $2, $3, 'image/jpeg', 1, 320, 180)", [id, kind, `${name}/${kind}`]);
      return { id, name, size: 10, mime };
    };
    const clip = await file("v001.mp4", "video/mp4", ["thumb", "poster", "web"]);
    const still = await file("shot.png", "image/png", ["thumb"]);
    const shot = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "shot", fields: { project: { type: "project", id: ids.moon }, code: "sh010", thumbnail: still } }] });
    assert.equal(shot.status, 200, JSON.stringify(shot.body));
    const v1 = await record("version", versions.v1!);
    const v2 = await record("version", versions.v2!);
    const up = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "update", type: "version", id: versions.v1, version: v1.version, fields: { media: clip } },
        // v2 shows its shot's thumbnail to the studio; the client cannot see shots, so it gets none.
        { op: "update", type: "version", id: versions.v2, version: v2.version, fields: { entity: { type: "shot", id: shot.body.records[0].id } } },
      ],
    });
    assert.equal(up.status, 200, JSON.stringify(up.body));

    const c = await call("acme", "GET", `/api/client/containers/playlist/${ids.shared}`);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.deepEqual(Object.keys(c.body.types).sort(), ["playlist", "project", "version"]);
    const vt = c.body.types.version;
    assert.equal(vt.label, "Version");
    const keys = vt.fields.map((f: { key: string }) => f.key);
    for (const hidden of ["status", "artist", "task", "entity", "tags", "id", "project", "created_at"]) assert.ok(!keys.includes(hidden), hidden);
    assert.ok(keys.includes("media") && keys.includes("code"), keys.join());
    assert.equal(vt.fields.find((f: { key: string }) => f.key === "media").type, "file");
    assert.ok(!c.body.types.playlist.fields.some((f: { key: string }) => f.key === "owner" || f.key === "status"));
    const [first, second] = c.body.items;
    assert.equal(first.id, versions.v2);
    assert.equal(first.thumbnail, null, "a source through a type the client cannot see is skipped");
    assert.equal(second.id, versions.v1);
    assert.match(second.thumbnail.url, new RegExp(`^/api/media/${clip.id}/(thumb|poster)\\?exp=\\d+&sig=`));

    // The cover on home is the first leading item that has a picture.
    const home = await call("acme", "GET", "/api/client/home");
    const cover = home.body.projects[0].shared[0].cover;
    assert.equal(cover.url.split("?")[0], second.thumbnail.url.split("?")[0]);
    assert.ok(Object.keys(home.body.types).every((k) => ["project", "playlist"].includes(k)), Object.keys(home.body.types).join());

    // The player's file: signed URLs for a shared item's visible file field, nothing for anything else.
    const f = await call("acme", "GET", `/api/records/version/${versions.v1}/files/media`);
    assert.equal(f.status, 200, JSON.stringify(f.body));
    assert.match(f.body.urls.web, /^\/api\/media\/\d+\/web\?exp=/);
    assert.equal((await call("acme", "GET", `/api/records/version/${versions.v3}/files/media`)).status, 404);
    assert.equal((await call("acme", "GET", `/api/records/shot/${shot.body.records[0].id}/files/thumbnail`)).status, 404);
    assert.equal((await call("acme", "GET", `/api/records/version/${versions.v1}/files/thumbnail_missing`)).status, 404);
  });

  test("anything not shared answers 404, whether it exists or not", async () => {
    for (const url of [
      `/api/client/containers/playlist/${ids.internal}`,
      `/api/client/containers/playlist/${ids.sunList}`,
      `/api/client/containers/playlist/999999`,
      `/api/client/containers/version/${versions.v1}`,
      `/api/client/containers/note/${ids.n1}`,
    ]) {
      const r = await call("acme", "GET", url);
      assert.equal(r.status, 404, url);
      assert.equal(r.body.error.message, "not shared with you");
    }
  });

  test("studio routes are closed to client accounts", async () => {
    const closed: Array<[string, string, unknown?]> = [
      ["POST", "/api/query", { type: "version" }],
      ["GET", "/api/schema"],
      ["GET", "/api/search?q=v00"],
      ["GET", "/api/admin/users"],
      ["GET", "/api/admin/clients"],
      ["GET", "/api/ui-settings"],
      ["GET", "/api/auth/account"],
      ["POST", "/api/auth/api-keys", { name: "script" }],
      ["POST", "/api/batch", { ops: [{ op: "create", type: "note", fields: { subject: "x" } }] }],
      ["GET", `/api/records/version/${versions.v3}/history`],
      ["GET", "/api/notifications"],
      ["GET", "/api/client/../admin/users"],
    ];
    for (const [method, url, body] of closed) {
      const r = await call("acme", method as "GET", url, body);
      assert.equal(r.status, 403, `${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.code, "client_account", `${method} ${url}`);
    }
    // And the client API is for client accounts only.
    assert.equal((await call("ann", "GET", "/api/client/home")).status, 403);
    assert.equal((await call("acme", "GET", "/api/auth/me")).body.user.kind, "client");
  });

  test("in the query layer a client's access holds only the shared records and fields", async () => {
    const s = await schema();
    const user = (await auth.getUser(ids.acme!))!;
    const access = await perms.accessFor(user, s);
    const versionIds = (await queryRecords(db.pool, s, { type: "version", limit: 100 }, access)).records.map((r) => r.id).sort((a, b) => a - b);
    assert.deepEqual(versionIds, [versions.v1!, versions.v2!].sort((a, b) => a - b));
    // Guessing an id finds nothing.
    assert.deepEqual((await queryRecords(db.pool, s, { type: "version", filter: { field: "id", op: "is", value: versions.v3 } }, access)).records, []);
    // Types and fields that are not shared do not exist for the client.
    await assert.rejects(queryRecords(db.pool, s, { type: "note" }, access), QueryError);
    await assert.rejects(queryRecords(db.pool, s, { type: "task" }, access), QueryError);
    await assert.rejects(queryRecords(db.pool, s, { type: "version", filter: { field: "artist", op: "is_null" } }, access), QueryError);
    await assert.rejects(queryRecords(db.pool, s, { type: "version", filter: { field: "status", op: "is", value: "rev" } }, access), QueryError);
    assert.equal(access.rows("version", "edit"), "deny");
    assert.equal(access.rows("version", "create"), "deny");
    assert.equal(access.reviewRows("version", "media", "write"), "deny");
    assert.notEqual(access.reviewRows("version", "media", "view"), "deny");
    assert.equal(access.admin, false);
    assert.deepEqual(access.myProjects, [ids.moon]);
    // The file route answers through the same access: a version that is not shared has no file for the client.
    const f = await call("acme", "GET", `/api/records/version/${versions.v3}/files/media`);
    assert.notEqual(f.status, 200);
    assert.notEqual(f.body.error?.code, "client_account", "the route is reachable, the record is not");
  });

  test("the scope follows the list and the Trash at once", async () => {
    await trash("version", versions.v2!, "delete");
    let r = await call("acme", "GET", `/api/client/containers/playlist/${ids.shared}`);
    assert.deepEqual(r.body.items.map((i: { id: number }) => i.id), [versions.v1]);
    await trash("version", versions.v2!, "restore");
    await trash("playlist", ids.shared!, "delete");
    assert.equal((await call("acme", "GET", `/api/client/containers/playlist/${ids.shared}`)).status, 404);
    assert.deepEqual((await call("acme", "GET", "/api/client/home")).body.projects[0].shared, []);
    await trash("playlist", ids.shared!, "restore");
    // A project in the Trash shares nothing, even though its records stay live.
    await trash("project", ids.moon!, "delete");
    assert.equal((await call("acme", "GET", `/api/client/containers/playlist/${ids.shared}`)).status, 404);
    assert.deepEqual((await call("acme", "GET", "/api/client/home")).body.projects, []);
    await trash("project", ids.moon!, "restore");
    assert.equal((await call("acme", "GET", `/api/client/containers/playlist/${ids.shared}`)).status, 200);
    // A version added to the shared list is visible at the next request.
    const pl = await record("playlist", ids.shared!);
    const w = await call("admin", "POST", "/api/batch", {
      ops: [{ op: "update", type: "playlist", id: ids.shared, version: pl.version, fields: { versions: [{ type: "version", id: versions.v2 }, { type: "version", id: versions.v1 }, { type: "version", id: versions.v3 }] } }],
    });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    r = await call("acme", "GET", `/api/client/containers/playlist/${ids.shared}`);
    assert.deepEqual(r.body.items.map((i: { id: number }) => i.id), [versions.v2, versions.v1, versions.v3]);
  });

  test("a client account never gets roles, studio groups, project membership, API keys or the admin flag", async () => {
    await assert.rejects(perms.assignRole("admin", { userId: ids.acme! }), /client account/);
    const r = await call("admin", "PATCH", `/api/admin/users/${ids.acme}`, { isAdmin: true });
    assert.equal(r.status, 400);
    const m = await call("admin", "PUT", `/api/projects/${ids.moon}/members/${ids.acme}`, {});
    assert.equal(m.status, 400, JSON.stringify(m.body));
    await assert.rejects(auth.createApiKey(ids.acme!, "script", null, ids.admin!), /no API keys/);
    // Even an assignment written behind the server's back does not make a client an administrator.
    await db.pool.query("ALTER TABLE role_assignments DISABLE TRIGGER role_assignments_no_client");
    await db.pool.query("INSERT INTO role_assignments (role_id, user_id) SELECT id, $1 FROM roles WHERE key = 'admin'", [ids.acme]);
    await db.pool.query("ALTER TABLE role_assignments ENABLE TRIGGER role_assignments_no_client");
    assert.equal((await auth.getUser(ids.acme!))!.isAdmin, false);
    assert.equal((await db.pool.query("SELECT user_is_admin($1) AS a", [ids.acme])).rows[0].a, false);
    assert.equal((await call("acme", "GET", "/api/admin/users")).status, 403);
    await db.pool.query("DELETE FROM role_assignments WHERE user_id = $1", [ids.acme]);
    await assert.rejects(db.pool.query("UPDATE users SET kind = 'studio' WHERE id = $1", [ids.acme]), /kind cannot change/);
  });

  test("a client account gets no studio socket", async () => {
    const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(url, { headers: { authorization: `Bearer ${tokens.acme}` } });
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("open", () => {
        ws.close();
        resolve(101);
      });
    });
    assert.equal(status, 403);
  });

  test("sharing settings never list links, formulas or finance fields", async () => {
    const bad = await call("admin", "PATCH", "/api/settings", {
      "client.sharing": { containers: [{ type: "playlist", items: "versions", fields: ["owner"] }], items: { version: { fields: ["code"] } }, project: { fields: ["name", "budget"] } },
    });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /playlist\.owner/);
    const good = await call("admin", "PATCH", "/api/settings", {
      "client.sharing": { containers: [{ type: "playlist", items: "versions", fields: ["code"] }], items: { version: { fields: ["code", "status"] } }, project: { fields: ["name"] } },
    });
    assert.equal(good.status, 200, JSON.stringify(good.body));
    const r = await call("acme", "GET", `/api/client/containers/playlist/${ids.shared}`);
    assert.equal(r.body.items[0].fields.status, "rev", "a newly listed field shows");
    assert.equal(r.body.items[0].fields.description, undefined, "a field no longer listed is gone");
    assert.equal(r.body.container.fields.description, undefined);
    const info = await call("admin", "GET", "/api/admin/client-sharing");
    assert.deepEqual(info.body.problems, []);
    await call("admin", "PATCH", "/api/settings", { "client.sharing": null });
  });

  test("removing a member or unsharing takes effect at the next request", async () => {
    await call("admin", "DELETE", `/api/admin/client-groups/${group}/shares/playlist/${ids.shared}`);
    assert.equal((await call("acme", "GET", `/api/client/containers/playlist/${ids.shared}`)).status, 404);
    await call("admin", "PUT", `/api/admin/client-groups/${group}/shares/playlist/${ids.shared}`);
    await call("admin", "DELETE", `/api/admin/client-groups/${group}/members/${ids.acme}`);
    assert.deepEqual((await call("acme", "GET", "/api/client/home")).body.projects, []);
    await call("admin", "PUT", `/api/admin/client-groups/${group}/members/${ids.acme}`);
    assert.equal((await call("acme", "GET", "/api/client/home")).body.projects.length, 1);
  });

  test("deactivating a client on the users screen ends its pending invite too", async () => {
    const link = (await call("admin", "POST", `/api/admin/clients/${ids.acme}/invite`)).body.invite.token;
    assert.equal((await call("admin", "PATCH", `/api/admin/users/${ids.acme}`, { active: false })).status, 200);
    assert.equal((await call("admin", "PATCH", `/api/admin/users/${ids.acme}`, { active: true })).status, 200);
    assert.equal((await call(null, "POST", "/api/client/invite/accept", { token: link, password: "acme-password-9" })).status, 404);
    tokens.acme = (await auth.login("acme", "acme-password-1"))!.token;
  });

  test("revoking a client ends its sessions and invite at once", async () => {
    await call("admin", "POST", `/api/admin/clients/${ids.acme}/invite`);
    const r = await call("admin", "POST", `/api/admin/clients/${ids.acme}/revoke`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.sessionsRevoked >= 1);
    assert.equal((await call("acme", "GET", "/api/client/home")).status, 401);
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM client_invites WHERE user_id = $1", [ids.acme])).rows[0].n, 0);
    assert.equal((await call("admin", "POST", `/api/admin/clients/${ids.acme}/invite`)).status, 400, "a deactivated account gets no invite");
    // Deleting the group removes its shares and members with one event.
    assert.equal((await call("admin", "DELETE", `/api/admin/client-groups/${group}`)).status, 200);
    const last = (await db.pool.query("SELECT op, changes FROM events WHERE entity_type = '_client_group' AND entity_id = $1 ORDER BY seq DESC LIMIT 1", [group])).rows[0];
    assert.equal(last.op, "delete");
    assert.deepEqual(last.changes.shares, [{ type: "playlist", id: ids.shared }]);
  });
});

describe("client review migration", { skip: skipWithoutDb }, () => {
  test("on a populated database every account stays a studio account and administrators stay administrators", async () => {
    const db = await createTestDb({ migrate: false });
    const dir = await mkdtemp(join(tmpdir(), "coreline-migrations-"));
    try {
      for (const name of await readdir(MIGRATIONS_DIR)) if (name < "0042") await cp(join(MIGRATIONS_DIR, name), join(dir, name));
      const c = await db.pool.connect();
      try {
        await migrate(c, dir);
        const hash = await hashPassword("old-password-1");
        await c.query("INSERT INTO users (login, name, password_hash) VALUES ('boss', 'Boss', $1), ('art', 'Artist', $1)", [hash]);
        await c.query("INSERT INTO role_assignments (role_id, user_id) SELECT r.id, u.id FROM roles r, users u WHERE r.key = 'admin' AND u.login = 'boss'");
        await c.query("INSERT INTO groups (key, name) VALUES ('artists', 'Artists')");
        await c.query("INSERT INTO group_members (group_id, user_id) SELECT g.id, u.id FROM groups g, users u WHERE g.key = 'artists' AND u.login = 'art'");
        await c.query("INSERT INTO project_members (project_id, user_id) SELECT 1, id FROM users WHERE login = 'art'");
        await migrate(c);
      } finally {
        c.release();
      }
      const users = (await db.pool.query("SELECT login, kind, user_is_admin(id) AS admin FROM users ORDER BY login")).rows;
      assert.deepEqual(users, [
        { login: "art", kind: "studio", admin: false },
        { login: "boss", kind: "studio", admin: true },
      ]);
      // Existing memberships are untouched and still writable for studio accounts.
      assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM group_members")).rows[0].n, 1);
      await db.pool.query("INSERT INTO project_members (project_id, user_id) SELECT 2, id FROM users WHERE login = 'boss'");
      const s = (await new AuthService(db.pool).login("boss", "old-password-1"))!;
      assert.equal(s.user.kind, "studio");
      assert.equal(s.user.isAdmin, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await db.drop();
    }
  });
});
