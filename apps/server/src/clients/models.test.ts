// 3D versions on the client review site (ADR-0102): a client opens a shared version's model through the same signed,
// scoped file URLs as other client media (single files and model archives), and its notes on a model carry the 3D view
// (camera, hidden meshes, explode, pose) the studio opens. Negative tests for every path a client could guess.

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
import { makeZip } from "../files/zip-testing.ts";
import { MAX_VIEW_HIDDEN, modelView } from "./feedback.ts";

const templates = new URL("../../../../templates/", import.meta.url);
/** A GLB header and an empty JSON chunk: enough bytes to stand for a model (the server never parses models). */
const GLB = Buffer.concat([Buffer.from("glTF"), Buffer.from([2, 0, 0, 0, 20, 0, 0, 0]), Buffer.from([0, 0, 0, 0, 0x4a, 0x53, 0x4f, 0x4e])]);
const VIEW = { cam: { p: [1.5, 2, 3.25], t: [0, 0.5, 0], fov: 45, turns: 1 }, hidden: [3, 1, 3], explode: 0.25, anim: { clip: 0, t: 1.2 } };

describe("3D views", () => {
  test("a view is checked part by part and kept in a stable form", () => {
    assert.deepEqual(modelView(VIEW), { cam: { p: [1.5, 2, 3.25], t: [0, 0.5, 0], fov: 45, turns: 1 }, hidden: [1, 3], explode: 0.25, anim: { clip: 0, t: 1.2 } });
    // fov and turns default as Sight's camera does; absent parts stay absent.
    assert.deepEqual(modelView({ cam: { p: [0, 0, 1], t: [0, 0, 0] } }), { cam: { p: [0, 0, 1], t: [0, 0, 0], fov: 50, turns: 0 } });
    assert.deepEqual(modelView({ cam: { p: [0.1234567891, 0, 1], t: [0, 0, 0] } })?.cam.p, [0.123457, 0, 1]);
    for (const bad of [
      null,
      [],
      { cam: null },
      { cam: { p: [0, 0], t: [0, 0, 0] } },
      { cam: { p: [0, 0, "1"], t: [0, 0, 0] } },
      { cam: { p: [0, 0, 1e12], t: [0, 0, 0] } },
      { cam: { p: [0, 0, 1], t: [0, 0, 0], fov: 0 } },
      { cam: { p: [0, 0, 1], t: [0, 0, 0], turns: 4 } },
      { cam: { p: [0, 0, 1], t: [0, 0, 0], turns: 1.5 } },
      { cam: { p: [0, 0, 1], t: [0, 0, 0] }, hidden: [-1] },
      { cam: { p: [0, 0, 1], t: [0, 0, 0] }, hidden: Array.from({ length: MAX_VIEW_HIDDEN + 1 }, (_, i) => i) },
      { cam: { p: [0, 0, 1], t: [0, 0, 0] }, explode: 2 },
      { cam: { p: [0, 0, 1], t: [0, 0, 0] }, anim: { clip: -1, t: 0 } },
      { cam: { p: [0, 0, 1], t: [0, 0, 0] }, anim: { clip: 0 } },
    ]) {
      assert.equal(modelView(bad), null, JSON.stringify(bad)?.slice(0, 80));
    }
  });
});

describe("3D versions on the client site", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let files: FileService;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const v: Record<string, number> = {};
  const f: Record<string, number> = {};

  const call = async (who: string | null, method: "GET" | "POST" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${tokens[who]}` } : {}, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const ok = <T extends { status: number; body: unknown }>(r: T, status = 200) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body as Record<string, any>;
  };
  /** A signed URL fetched with no session at all, as the 3D loaders fetch it. */
  const fetchUrl = async (url: string) => {
    const res = await app.inject({ method: "GET", url: new URL(url, "http://localhost").pathname + new URL(url, "http://localhost").search });
    return { status: res.statusCode, body: res.rawPayload, type: String(res.headers["content-type"] ?? "") };
  };
  const accept = async (login: string, name: string) => {
    const r = ok(await call("admin", "POST", "/api/admin/clients", { login, name }), 201);
    const token = String(r.invite.path).split("#")[1];
    tokens[login] = ok(await call(null, "POST", "/api/client/invite/accept", { token, password: `${login}-password-1`, returnToken: true })).token;
    return Number(r.user.id);
  };
  const store = async (name: string, mime: string, bytes: Buffer) => Number((await files.storeBytes({ id: ids.admin!, isAdmin: true }, { name, mime, bytes })).id);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    files = new FileService(db.pool, new StorageRegistry([new DiskStorage(await mkdtemp(join(tmpdir(), "client-models-")))]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms: new PermissionService(db.pool), secureCookies: false, files } });
    await app.ready();
    ids.admin = (await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true })).id;
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;

    f.glb = await store("robot.glb", "model/gltf-binary", GLB);
    f.zip = await store("chair.zip", "application/zip", makeZip([{ name: "chair/scene.gltf", data: '{"asset":{"version":"2.0"}}' }, { name: "chair/textures/wood.png", data: "png-bytes" }]));
    f.hidden = await store("secret.glb", "model/gltf-binary", GLB);
    f.foreign = await store("foreign.glb", "model/gltf-binary", GLB);
    f.internal = await store("internal-notes.glb", "model/gltf-binary", GLB);
    const p = ok(
      await call("admin", "POST", "/api/batch", {
        ops: [
          { op: "create", type: "project", ref: "m", fields: { name: "Moon", code: "moon" } },
          { op: "create", type: "project", ref: "s", fields: { name: "Sun", code: "sun" } },
          { op: "create", type: "version", ref: "glb", fields: { project: { type: "project", ref: "m" }, code: "robot v001", media: { id: f.glb } } },
          { op: "create", type: "version", ref: "zip", fields: { project: { type: "project", ref: "m" }, code: "chair v001", media: { id: f.zip } } },
          { op: "create", type: "version", ref: "un", fields: { project: { type: "project", ref: "m" }, code: "secret v001", media: { id: f.hidden } } },
          { op: "create", type: "version", ref: "sun", fields: { project: { type: "project", ref: "s" }, code: "sun v001", media: { id: f.foreign } } },
        ],
      }),
    );
    [ids.moon, ids.sun, v.glb, v.zip, v.un, v.sun] = p.records.map((r: { id: number }) => r.id);
    ok(
      await call("admin", "POST", "/api/batch", {
        ops: [
          { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Models", client_review: true, versions: [{ type: "version", id: v.glb }, { type: "version", id: v.zip }] } },
          { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Internal", versions: [{ type: "version", id: v.un }] } },
          { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.sun }, code: "Sun models", client_review: true, versions: [{ type: "version", id: v.sun }] } },
        ],
      }),
    );
    // An internal note about the shared version, with a model attached: the studio's own, never the client's.
    const n = ok(
      await call("admin", "POST", "/api/batch", {
        ops: [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.moon }, body: "internal", note_type: "internal", about: { type: "version", id: v.glb }, attachment: { id: f.internal } } }],
      }),
    );
    ids.internalNote = n.records[0].id;
    ids.acme = await accept("acme", "Acme Director");
    ids.acmeGroup = ok(await call("admin", "POST", "/api/admin/client-groups", { project: ids.moon, name: "Acme" }), 201).group.id;
    ok(await call("admin", "PUT", `/api/admin/client-groups/${ids.acmeGroup}/members/${ids.acme}`));
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("a client reads a shared model's signed URLs and the loaders fetch the bytes without a session", async () => {
    const d = ok(await call("acme", "GET", `/api/records/version/${v.glb}/files/media`));
    assert.equal(d.name, "robot.glb");
    assert.equal(Number(d.size), GLB.length, "the size the player checks against its limit");
    assert.equal(d.urls.zip, undefined, "a single file has no archive URL");
    const got = await fetchUrl(d.urls.original);
    assert.equal(got.status, 200);
    assert.deepEqual(Buffer.from(got.body), GLB);
  });

  test("a model archive: members by the signed path, the path's signature covers relative URLs", async () => {
    const d = ok(await call("acme", "GET", `/api/records/version/${v.zip}/files/media`));
    assert.match(String(d.urls.zip), /\/api\/media\/\d+\/zip\/\d+\/[^/]+\/$/);
    const list = await fetchUrl(d.urls.zip);
    assert.equal(list.status, 200);
    assert.deepEqual(JSON.parse(list.body.toString()).members.map((m: { path: string }) => m.path).sort(), ["chair/scene.gltf", "chair/textures/wood.png"]);
    const tex = await fetchUrl(`${d.urls.zip}chair/textures/wood.png`);
    assert.equal(tex.status, 200);
    assert.equal(tex.body.toString(), "png-bytes");
    // A URL a loader resolved against the model's member URL ("textures/wood.png" next to "scene.gltf") keeps the signature.
    const rel = new URL("textures/wood.png", new URL(`${d.urls.zip}chair/scene.gltf`, "http://localhost")).pathname;
    assert.equal((await fetchUrl(rel)).status, 200);
  });

  test("a client never gets a model outside its scope, whatever id it guesses", async () => {
    const no = async (url: string, why: string) => {
      const r = await call("acme", "GET", url);
      assert.ok(r.status === 404 || r.status === 403, `${why}: ${r.status} ${JSON.stringify(r.body)}`);
      assert.equal(JSON.stringify(r.body).includes("/api/media/"), false, `${why}: no signed URL`);
    };
    await no(`/api/records/version/${v.un}/files/media`, "a version on no client playlist");
    await no(`/api/records/version/${v.sun}/files/media`, "a version of another project's client site");
    await no(`/api/records/version/999999/files/media`, "a guessed id");
    await no(`/api/records/note/${ids.internalNote}/files/attachment`, "an internal note's model attachment");
    await no(`/api/files/${f.hidden}`, "a file id route");
    await no(`/api/files/${f.internal}`, "an internal attachment's file id");
    // The item routes say "not shared" for each of them too.
    for (const id of [v.un, v.sun, 999999]) assert.equal((await call("acme", "GET", `/api/client/items/version/${id}/feedback`)).status, 404);
  });

  test("a signed URL works only for its own file, kind and time", async () => {
    const d = ok(await call("acme", "GET", `/api/records/version/${v.zip}/files/media`));
    const zip = new URL(d.urls.zip, "http://localhost").pathname; // /api/media/<id>/zip/<exp>/<sig>/
    const [, , , id, , exp, sig] = zip.split("/") as [string, string, string, string, string, string, string];
    assert.equal(Number(id), f.zip);
    // Another file's id under this signature: the archive listing, a member and the original are all refused.
    assert.equal((await fetchUrl(`/api/media/${f.hidden}/zip/${exp}/${sig}/`)).status, 403, "another file's archive");
    assert.equal((await fetchUrl(`/api/media/${f.internal}/zip/${exp}/${sig}/x.png`)).status, 403, "an internal file under a borrowed signature");
    assert.equal((await fetchUrl(`/api/media/${f.hidden}/original?exp=${exp}&sig=${sig}`)).status, 403, "the zip signature is not an original's");
    assert.equal((await fetchUrl(`/api/media/${f.zip}/zip/${Number(exp) + 60}/${sig}/`)).status, 403, "a later expiry");
    assert.equal((await fetchUrl(`/api/media/${f.zip}/zip/${exp}/${sig.slice(0, -2)}xx/`)).status, 403, "a changed signature");
    const old = Math.floor(Date.now() / 1000) - 10;
    assert.equal((await fetchUrl(`/api/media/${f.zip}/zip/${old}/${files.sign(f.zip!, "zip", old)}/`)).status, 403, "an expired link");
    const glb = ok(await call("acme", "GET", `/api/records/version/${v.glb}/files/media`));
    const u = new URL(glb.urls.original, "http://localhost");
    assert.equal((await fetchUrl(`/api/media/${f.hidden}/original${u.search}`)).status, 403, "another model under this model's signature");
  });

  test("a client note on a model carries its 3D view; the studio and the journal see the same view", async () => {
    const r = ok(await call("acme", "POST", `/api/client/items/version/${v.glb}/notes`, { text: "The arm clips here", frame: { field: "media", view: VIEW } }), 201);
    const n = r.notes.find((x: { text: string }) => x.text === "The arm clips here");
    const stored = { field: "media", view: { cam: { p: [1.5, 2, 3.25], t: [0, 0.5, 0], fov: 45, turns: 1 }, hidden: [1, 3], explode: 0.25, anim: { clip: 0, t: 1.2 } } };
    assert.deepEqual(n.frame, stored);
    const s = ok(await call("admin", "GET", `/api/client-feedback/version/${v.glb}`));
    assert.deepEqual(s.notes.find((x: { id: number }) => x.id === n.id).frame, stored);
    const ev = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_client_note' ORDER BY seq DESC LIMIT 1")).rows[0];
    assert.deepEqual(ev.changes.thread[1].frame, stored);
  });

  test("a note's frame has a time or a view, never both or neither, and a view must be a camera", async () => {
    const send = (frame: unknown) => call("acme", "POST", `/api/client/items/version/${v.glb}/notes`, { text: "x", frame });
    const before = (await db.pool.query("SELECT count(*)::int AS n FROM client_notes")).rows[0].n;
    assert.equal((await send({ field: "media", t: 1, view: VIEW })).status, 400, "both");
    assert.equal((await send({ field: "media" })).status, 400, "neither");
    assert.equal((await send({ field: "code", view: VIEW })).status, 400, "not a media field");
    assert.equal((await send({ field: "media", view: { cam: { p: [0, 0], t: [0, 0, 0] } } })).status, 400, "two coordinates");
    assert.equal((await send({ field: "media", view: { cam: { p: [0, 0, 1], t: [0, 0, 0], turns: 9 } } })).status, 400, "turns");
    assert.equal((await send({ field: "media", view: { cam: { p: [0, 0, 1], t: [0, 0, 0] }, explode: 3 } })).status, 400, "explode");
    assert.equal((await send({ field: "media", view: { cam: { p: [0, 0, 1], t: [0, 0, 0] }, hidden: Array.from({ length: MAX_VIEW_HIDDEN + 1 }, (_, i) => i) } })).status, 400, "too many hidden meshes");
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM client_notes")).rows[0].n, before, "nothing was written");
    // A view on an item outside the client's scope is refused before anything is read about it.
    assert.equal((await call("acme", "POST", `/api/client/items/version/${v.un}/notes`, { text: "x", frame: { field: "media", view: VIEW } })).status, 404);
    assert.equal((await call("acme", "POST", `/api/client/items/version/${v.sun}/notes`, { text: "x", frame: { field: "media", view: VIEW } })).status, 404);
  });

  test("a drawing on a model: the flattened view is the note's picture, with the view it was drawn at", async () => {
    const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const pic = await app.inject({ method: "POST", url: `/api/client/items/version/${v.zip}/pictures?name=chair.zip%20%C2%B7%20view.png`, headers: { authorization: `Bearer ${tokens.acme}`, "content-type": "image/png" }, payload: PNG });
    assert.equal(pic.statusCode, 201, pic.body);
    const r = ok(await call("acme", "POST", `/api/client/items/version/${v.zip}/notes`, { text: "Seat too low", attachment: pic.json().id, frame: { field: "media", view: { cam: VIEW.cam } } }), 201);
    const n = r.notes.find((x: { text: string }) => x.text === "Seat too low");
    assert.deepEqual(n.frame, { field: "media", view: { cam: VIEW.cam } });
    assert.equal(n.attachment.name, "chair.zip · view.png");
    // The studio replies; the client sees the reply in the same thread (the reply carries no view).
    const reply = ok(await call("admin", "POST", `/api/client-feedback/version/${v.zip}/replies`, { text: "Raised it", replyTo: n.id }), 201);
    assert.ok(reply);
    const after = ok(await call("acme", "GET", `/api/client/items/version/${v.zip}/feedback`));
    const answer = after.notes.find((x: { text: string }) => x.text === "Raised it");
    assert.equal(answer.replyTo, n.id);
    assert.equal(answer.frame, null);
  });
});
