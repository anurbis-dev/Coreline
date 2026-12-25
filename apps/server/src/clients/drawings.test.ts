// Client drawings (ADR-0099 amendment, slice 4b): a flattened picture stored through /api/client/, attached to a client
// note with the frame it was drawn on, read only through the note's client thread rules. Negative tests for every path.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { FileService } from "../files/files.ts";
import { isPicture, MAX_CLIENT_PICTURE, pictureName } from "./feedback.ts";
import { checkSharingShape } from "./sharing-setting.ts";

const templates = new URL("../../../../templates/", import.meta.url);
/** The smallest valid PNG (1 x 1, transparent). */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

describe("client drawing helpers", () => {
  test("pictures are told by their first bytes, names are cleaned", () => {
    assert.equal(isPicture("image/png", PNG), true);
    assert.equal(isPicture("image/jpeg", PNG), false);
    assert.equal(isPicture("image/png", Buffer.from("<svg onload=alert(1)>")), false);
    assert.equal(isPicture("image/svg+xml", Buffer.from("<svg/>")), false);
    assert.equal(isPicture("image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0])), true);
    assert.equal(pictureName("clip.mp4 · f128 · 0.05+3.png", "image/png", "x"), "clip.mp4 · f128 · 0.05+3.png");
    assert.equal(pictureName("../../etc/passwd", "image/jpeg", "x"), ".. .. etc passwd.jpg");
    assert.equal(pictureName("", "image/png", "version-1-drawing"), "version-1-drawing.png");
    assert.equal(checkSharingShape({ containers: [], items: {}, project: { fields: [] }, notes: { type: "note", anchor: "about", body: "body", subject: null, replyTo: null, audience: "note_type", client: "client", attachment: "Bad Key" } }) !== null, true);
  });
});

describe("client drawings", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const v: Record<string, number> = {};

  const call = async (who: string | null, method: "GET" | "POST" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${tokens[who]}` } : {}, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const ok = <T extends { status: number; body: unknown }>(r: T, status = 200) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body as Record<string, any>;
  };
  const picture = async (who: string, item: number | undefined, body: Buffer = PNG, mime = "image/png", query = "") => {
    const res = await app.inject({ method: "POST", url: `/api/client/items/version/${item}/pictures${query}`, headers: { authorization: `Bearer ${tokens[who]}`, "content-type": mime }, payload: body });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const accept = async (login: string, name: string) => {
    const r = ok(await call("admin", "POST", "/api/admin/clients", { login, name }), 201);
    const token = String(r.invite.path).split("#")[1];
    tokens[login] = ok(await call(null, "POST", "/api/client/invite/accept", { token, password: `${login}-password-1`, returnToken: true })).token;
    return Number(r.user.id);
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const files = new FileService(db.pool, new StorageRegistry([new DiskStorage(await mkdtemp(join(tmpdir(), "drawings-")))]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms: new PermissionService(db.pool), secureCookies: false, files } });
    await app.ready();
    ids.admin = (await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true })).id;
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    const p = ok(
      await call("admin", "POST", "/api/batch", {
        ops: [
          { op: "create", type: "project", ref: "m", fields: { name: "Moon", code: "moon" } },
          { op: "create", type: "version", ref: "v1", fields: { project: { type: "project", ref: "m" }, code: "v001" } },
          { op: "create", type: "version", ref: "v2", fields: { project: { type: "project", ref: "m" }, code: "v002 unshared" } },
        ],
      }),
    );
    [ids.moon, v.v1, v.v2] = p.records.map((r: { id: number }) => r.id);
    const pl = ok(
      await call("admin", "POST", "/api/batch", {
        ops: [
          { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Acme", versions: [{ type: "version", id: v.v1 }] } },
          { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Beta", versions: [{ type: "version", id: v.v1 }] } },
        ],
      }),
    );
    [ids.acmeList, ids.betaList] = pl.records.map((r: { id: number }) => r.id);
    ids.acme = await accept("acme", "Acme Director");
    ids.beta = await accept("beta", "Beta Agency");
    ids.acmeGroup = ok(await call("admin", "POST", "/api/admin/client-groups", { project: ids.moon, name: "Acme" }), 201).group.id;
    ids.betaGroup = ok(await call("admin", "POST", "/api/admin/client-groups", { project: ids.moon, name: "Beta" }), 201).group.id;
    ok(await call("admin", "PUT", `/api/admin/client-groups/${ids.acmeGroup}/members/${ids.acme}`));
    ok(await call("admin", "PUT", `/api/admin/client-groups/${ids.betaGroup}/members/${ids.beta}`));
    ok(await call("admin", "PUT", `/api/admin/client-groups/${ids.acmeGroup}/shares/playlist/${ids.acmeList}`));
    ok(await call("admin", "PUT", `/api/admin/client-groups/${ids.betaGroup}/shares/playlist/${ids.betaList}`));
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("the setting resolves the attachment field and the client is told drawings are on", async () => {
    assert.equal(ok(await call("admin", "GET", "/api/admin/client-sharing")).notes.attachment, "attachment");
    assert.equal(ok(await call("acme", "GET", `/api/client/items/version/${v.v1}/feedback`)).drawings, true);
  });

  test("a client stores a drawing and sends it with a note on a frame; the studio sees picture and frame", async () => {
    const pic = ok(await picture("acme", v.v1, PNG, "image/png", "?name=clip.mp4%20%C2%B7%20f12.png"), 201);
    assert.equal(pic.mime, "image/png");
    assert.equal(pic.name, "clip.mp4 · f12.png");
    ids.pic = pic.id;
    const r = ok(await call("acme", "POST", `/api/client/items/version/${v.v1}/notes`, { text: "Fix the logo here", attachment: pic.id, frame: { field: "media", t: 0.5, fps: 24 } }), 201);
    const n = r.notes.at(-1);
    assert.deepEqual(n.frame, { field: "media", t: 0.5, fps: 24, frame: 12 });
    assert.equal(n.attachment.name, "clip.mp4 · f12.png");
    assert.match(n.attachment.url, /^\/api\/media\/\d+\/original\?exp=\d+&sig=/);
    ids.drawn = n.id;
    // The picture is the note's attachment field: every studio screen that shows note attachments shows it.
    const note = ok(await call("admin", "POST", "/api/query", { type: "note", filter: { field: "id", op: "is", value: n.id }, limit: 1 })).records[0];
    assert.equal(note.fields.attachment.id, pic.id);
    const s = ok(await call("admin", "GET", `/api/client-feedback/version/${v.v1}`));
    const sn = s.notes.find((x: { id: number }) => x.id === n.id);
    assert.deepEqual(sn.frame, { field: "media", t: 0.5, fps: 24, frame: 12 });
    assert.equal(sn.attachment.mime, "image/png");
    assert.equal(s.canAttach, true);
    // The signed URL serves the bytes; tampering with it does not.
    const bytes = await app.inject({ method: "GET", url: n.attachment.url });
    assert.equal(bytes.statusCode, 200);
    assert.deepEqual(bytes.rawPayload, PNG);
    assert.equal((await app.inject({ method: "GET", url: n.attachment.url.replace(/sig=[^&]+/, "sig=x") })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: n.attachment.url.replace(/\/media\/(\d+)\//, (_m: string, d: string) => `/media/${Number(d) + 1}/`) })).statusCode, 403);
    // The journal's thread event records the frame with the link.
    const ev = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_client_note' AND entity_id = $1", [n.id])).rows[0];
    assert.deepEqual(ev.changes.thread[1].frame, { field: "media", t: 0.5, fps: 24 });
  });

  test("the studio replies with its own picture; the client sees it, another group does not", async () => {
    const up = ok(await call("admin", "POST", "/api/uploads", { name: "fix.png", size: PNG.length, mime: "image/png" }), 201);
    await app.inject({ method: "PUT", url: `/api/uploads/${up.id}`, headers: { authorization: `Bearer ${tokens.admin}`, "content-type": "application/octet-stream", "content-range": `bytes 0-${PNG.length - 1}/${PNG.length}` }, payload: PNG });
    const file = ok(await call("admin", "POST", `/api/uploads/${up.id}/complete`, {}));
    const r = ok(await call("admin", "POST", `/api/client-feedback/version/${v.v1}/replies`, { text: "Like this?", replyTo: ids.drawn, attachment: file.id }), 201);
    ids.studioReply = r.notes.at(-1).id;
    const a = ok(await call("acme", "GET", `/api/client/items/version/${v.v1}/feedback`));
    const seen = a.notes.find((x: { id: number }) => x.id === ids.studioReply);
    assert.equal(seen.attachment.name, "fix.png");
    assert.deepEqual(seen.author, { studio: true });
    const b = ok(await call("beta", "GET", `/api/client/items/version/${v.v1}/feedback`));
    assert.deepEqual(b.notes, [], "Beta reads neither Acme's drawing nor the studio's reply to it");
    assert.ok(!JSON.stringify(b).includes("/api/media/"));
  });

  test("pictures: only PNG or JPEG, checked by their bytes, within the size limit, on a shared item", async () => {
    assert.equal((await picture("acme", v.v1, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "image/svg+xml")).status, 415);
    assert.equal((await picture("acme", v.v1, Buffer.from("GIF89a....."), "image/png")).status, 415);
    assert.equal((await picture("acme", v.v1, Buffer.from("not a picture"), "image/jpeg")).status, 415);
    assert.equal((await picture("acme", v.v1, Buffer.concat([PNG, Buffer.alloc(MAX_CLIENT_PICTURE)]))).status, 413);
    // An unshared item, another group's item, a missing one: 404 alike, nothing stored.
    const before = Number((await db.pool.query("SELECT count(*) AS n FROM files")).rows[0].n);
    for (const id of [v.v2, 999999]) assert.equal((await picture("acme", id)).status, 404);
    assert.equal(Number((await db.pool.query("SELECT count(*) AS n FROM files")).rows[0].n), before);
    // Studio accounts have their own uploads; the client route is for clients only.
    assert.equal((await app.inject({ method: "POST", url: `/api/client/items/version/${v.v1}/pictures`, headers: { authorization: `Bearer ${tokens.admin}`, "content-type": "image/png" }, payload: PNG })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: `/api/client/items/version/${v.v1}/pictures`, headers: { "content-type": "image/png" }, payload: PNG })).statusCode, 401);
  });

  test("a note cannot attach another account's file, a used picture, or a frame outside the item's media", async () => {
    const studioFile = ok(await call("admin", "POST", "/api/query", { type: "note", filter: { field: "id", op: "is", value: ids.studioReply }, limit: 1 })).records[0].fields.attachment.id;
    const send = (who: string, body: Record<string, unknown>, item: number | undefined = v.v1) => call(who, "POST", `/api/client/items/version/${item}/notes`, { text: "x", ...body });
    assert.equal((await send("acme", { attachment: studioFile })).status, 400, "the studio's file");
    const betaPic = ok(await picture("beta", v.v1), 201).id;
    assert.equal((await send("acme", { attachment: betaPic })).status, 400, "another client's picture");
    assert.equal((await send("acme", { attachment: ids.pic })).status, 400, "a picture already on a note");
    assert.equal((await send("acme", { attachment: 999999 })).status, 400, "no such file");
    const pic = ok(await picture("acme", v.v1), 201).id;
    assert.equal((await send("acme", { attachment: pic }, v.v2)).status, 404, "an unshared item");
    assert.equal((await send("acme", { attachment: pic, replyTo: (await call("beta", "POST", `/api/client/items/version/${v.v1}/notes`, { text: "beta root" })).body.notes.at(-1).id })).status, 404, "another group's thread");
    const internal = ok(await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.moon }, body: "internal", about: { type: "version", id: v.v1 }, note_type: "internal" } }] })).records[0].id;
    assert.equal((await send("acme", { attachment: pic, replyTo: internal })).status, 404, "an internal note");
    assert.equal((await send("acme", { frame: { field: "code", t: 1, fps: 24 } })).status, 400, "not a file field");
    assert.equal((await send("acme", { frame: { field: "nope", t: 1, fps: 24 } })).status, 400, "no such field");
    assert.equal((await send("acme", { frame: { field: "media", t: -1, fps: 24 } })).status, 400, "a negative time");
    // The picture is still unattached after the refusals: it goes with the next note.
    ok(await send("acme", { attachment: pic, frame: { field: "media", t: 0, fps: null } }), 201);
  });

  test("a picture goes with the item it was stored for, once, and only if stored through the client route", async () => {
    const send = (body: Record<string, unknown>) => call("acme", "POST", `/api/client/items/version/${v.v1}/notes`, { text: "y", ...body });
    // Stored for another item (the row says so): refused on this one.
    const moved = ok(await picture("acme", v.v1), 201).id;
    await db.pool.query("UPDATE client_pictures SET item_id = $1 WHERE file_id = $2", [v.v2, moved]);
    assert.equal((await send({ attachment: moved })).status, 400, "a picture stored for another item");
    // A file of the client's own that did not come through the picture route: refused.
    await db.pool.query("DELETE FROM client_pictures WHERE file_id = $1", [moved]);
    assert.equal((await send({ attachment: moved })).status, 400, "an upload outside the picture route");
    // Two notes racing for one picture: one gets it, the other is refused (no second note is written).
    const raced = ok(await picture("acme", v.v1), 201).id;
    const both = await Promise.all([send({ attachment: raced }), send({ attachment: raced })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 400]);
    const held = await db.pool.query("SELECT note_id FROM client_pictures WHERE file_id = $1", [raced]);
    assert.equal(held.rows.length, 1);
    assert.ok(held.rows[0].note_id);
  });

  test("a client cannot read attachments by guessing ids or paths", async () => {
    assert.equal((await call("acme", "GET", `/api/files/${ids.pic}`)).status, 403);
    assert.equal((await call("acme", "GET", `/api/records/note/${ids.drawn}/files/attachment`)).status, 404);
    assert.equal((await call("acme", "POST", "/api/query", { type: "note", limit: 10 })).status, 403);
    assert.ok([400, 403].includes((await call("acme", "GET", `/api/media/${ids.pic}/original`)).status), "unsigned media");
    assert.equal((await call("acme", "GET", `/api/media/${ids.pic}/original?exp=${Math.floor(Date.now() / 1000) + 600}&sig=${"0".repeat(43)}`)).status, 403, "a guessed signature");
    // Turned internal, the drawing leaves the client's thread with its note, URL included.
    const note = ok(await call("admin", "POST", "/api/query", { type: "note", filter: { field: "id", op: "is", value: ids.drawn }, limit: 1 })).records[0];
    ok(await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "note", id: ids.drawn, version: note.version, fields: { note_type: "internal" } }] }));
    const a = ok(await call("acme", "GET", `/api/client/items/version/${v.v1}/feedback`));
    assert.ok(!a.notes.some((x: { id: number }) => x.id === ids.drawn));
    assert.ok(!a.notes.some((x: { attachment: { name: string } | null }) => x.attachment?.name === "clip.mp4 · f12.png"));
  });
});
