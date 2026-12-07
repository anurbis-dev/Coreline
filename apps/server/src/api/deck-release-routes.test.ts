// Coreline Deck releases and the update feed (ADR-0053): who may publish, what the feed serves, rollback, retention.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { FileService } from "../files/files.ts";
import { MIN_DECK_VERSION } from "../deck/releases.ts";
import { updateSettings } from "../settings.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

const latest = (version: string, exe: string) => `version: ${version}\nfiles:\n  - url: ${exe}\n    sha512: x\n    size: 1\npath: ${exe}\nsha512: x\n`;

describe("Coreline Deck releases (ADR-0053)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let disk: DiskStorage;
  const tokens: Record<string, string> = {};

  const call = async (who: string | null, method: "GET" | "POST" | "PUT", url: string, opts: { json?: unknown; body?: Buffer; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}), ...(opts.headers ?? {}) };
    if (opts.body) headers["content-type"] = "application/octet-stream";
    const res = await app.inject({ method, url, headers, ...(opts.json !== undefined ? { payload: opts.json as object } : opts.body ? { payload: opts.body } : {}) });
    return { status: res.statusCode, body: String(res.headers["content-type"] ?? "").includes("json") ? res.json() : {}, raw: res.rawPayload, headers: res.headers };
  };
  const upload = async (who: string, name: string, data: Buffer | string) => {
    const bytes = Buffer.from(data);
    const created = await call(who, "POST", "/api/uploads", { json: { name, size: bytes.length } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id as string;
    if (bytes.length) await call(who, "PUT", `/api/uploads/${id}`, { body: bytes, headers: { "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}` } });
    const done = await call(who, "POST", `/api/uploads/${id}/complete`, { json: {} });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    return done.body.id as number;
  };
  /** Uploads a Windows release (metadata, installer, blockmap) as the administrator. */
  const windowsRelease = async (version: string) => {
    const exe = `coreline-deck-${version}-win-x64.exe`;
    return [await upload("admin", "latest.yml", latest(version, exe)), await upload("admin", exe, `installer ${version}`), await upload("admin", `${exe}.blockmap`, `blockmap ${version}`)];
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    disk = new DiskStorage(await mkdtemp(join(tmpdir(), "deck-files-")));
    const files = new FileService(db.pool, new StorageRegistry([disk]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("compatibility is public; the feed and downloads need a signed-in user; only administrators publish", async () => {
    const compat = await call(null, "GET", "/api/deck/compat");
    assert.equal(compat.status, 200);
    assert.deepEqual(compat.body, { minimumVersion: MIN_DECK_VERSION, requiredVersion: MIN_DECK_VERSION, channel: "stable", feed: "/api/deck/updates/stable/", downloadPage: "/deck" });
    await updateSettings(db.pool, null, { "deck.minimumVersion": "9.0.0", "deck.updateFeed": "https://cdn.example.com/deck/{channel}" });
    assert.deepEqual((await call(null, "GET", "/api/deck/compat")).body, { minimumVersion: "9.0.0", requiredVersion: "9.0.0", channel: "stable", feed: "https://cdn.example.com/deck/stable/", downloadPage: "/deck" });
    // A setting below the code's minimum does not lower it.
    await updateSettings(db.pool, null, { "deck.minimumVersion": "0.0.1", "deck.updateFeed": null });
    assert.equal((await call(null, "GET", "/api/deck/compat")).body.minimumVersion, MIN_DECK_VERSION);
    await updateSettings(db.pool, null, { "deck.minimumVersion": null });

    assert.equal((await call(null, "GET", "/api/deck/updates/stable/latest.yml")).status, 401);
    assert.equal((await call(null, "GET", "/api/deck/downloads")).status, 401);
    assert.deepEqual((await call("ann", "GET", "/api/deck/downloads")).body, { channel: "stable", release: null });
    assert.equal((await call("ann", "GET", "/api/deck/updates/stable/latest.yml")).status, 404);

    const annFiles = [await upload("ann", "coreline-deck-0.0.9-win-x64.exe", "x")];
    assert.equal((await call("ann", "GET", "/api/admin/deck/releases")).status, 403);
    assert.equal((await call("ann", "POST", "/api/admin/deck/releases", { json: { files: annFiles } })).status, 403);
    assert.equal((await call("ann", "PUT", "/api/admin/deck/channels/stable", { json: { version: "0.0.9" } })).status, 403);
    // An administrator cannot make a release of someone else's upload either.
    const other = await call("admin", "POST", "/api/admin/deck/releases", { json: { files: annFiles } });
    assert.equal(other.status, 403);
    assert.match(other.body.error.message, /uploaded by someone else/);
  });

  test("a release is created and published; the feed serves it with ranges; rollback writes the journal", async () => {
    const v1 = await windowsRelease("0.1.0");
    const created = await call("admin", "POST", "/api/admin/deck/releases", { json: { files: v1, channel: "stable", notes: "First" } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.release.version, "0.1.0");
    assert.deepEqual(created.body.release.channels, ["stable"]);
    assert.deepEqual(created.body.release.files.map((f: { kind: string }) => f.kind).sort(), ["blockmap", "metadata", "nsis"]);
    assert.equal(created.body.published, "stable");

    const meta = await call("ann", "GET", "/api/deck/updates/stable/latest.yml?noCache=1abc");
    assert.equal(meta.status, 200);
    assert.equal(meta.headers["cache-control"], "no-cache");
    assert.match(String(meta.headers["content-type"]), /yaml/);
    assert.match(meta.raw.toString(), /^version: 0\.1\.0/);
    const part = await call("ann", "GET", "/api/deck/updates/stable/coreline-deck-0.1.0-win-x64.exe", { headers: { range: "bytes=0-8" } });
    assert.equal(part.status, 206);
    assert.equal(part.raw.toString(), "installer");
    assert.match(String(part.headers["content-disposition"]), /^attachment/);
    assert.match(String(part.headers["cache-control"]), /immutable/);

    // The same files cannot make a second release; the same version cannot be created twice.
    assert.equal((await call("admin", "POST", "/api/admin/deck/releases", { json: { files: v1 } })).status, 409);
    const again = await call("admin", "POST", "/api/admin/deck/releases", { json: { files: [await upload("admin", "coreline-deck-0.1.0-linux-x86_64.deb", "deb")] } });
    assert.equal(again.status, 409);
    assert.match(again.body.error.message, /already exists/);
    // Metadata must match the release.
    const bad = await call("admin", "POST", "/api/admin/deck/releases", { json: { version: "0.1.5", files: [await upload("admin", "latest.yml", latest("0.1.4", "x.exe"))] } });
    assert.equal(bad.status, 400);

    // 0.2.0 is created without publishing: the channel still serves 0.1.0.
    const v2 = await windowsRelease("0.2.0");
    const second = await call("admin", "POST", "/api/admin/deck/releases", { json: { files: v2 } });
    assert.equal(second.status, 201);
    assert.equal(second.body.published, null);
    assert.match((await call("ann", "GET", "/api/deck/updates/stable/latest.yml")).raw.toString(), /0\.1\.0/);

    const published = await call("admin", "PUT", "/api/admin/deck/channels/stable", { json: { version: "0.2.0" } });
    assert.deepEqual(published.body, { channel: "stable", version: "0.2.0", previous: "0.1.0", requiredVersion: null, pruned: [] });
    assert.match((await call("ann", "GET", "/api/deck/updates/stable/latest.yml")).raw.toString(), /0\.2\.0/);
    // The installed version's blockmap stays reachable for differential downloads.
    assert.equal((await call("ann", "GET", "/api/deck/updates/stable/coreline-deck-0.1.0-win-x64.exe.blockmap")).raw.toString(), "blockmap 0.1.0");
    assert.equal((await call("ann", "GET", "/api/deck/updates/beta/latest.yml")).status, 404, "a channel without a release serves nothing");

    const downloads = await call("ann", "GET", "/api/deck/downloads");
    assert.equal(downloads.body.release.version, "0.2.0");
    assert.deepEqual(downloads.body.release.installers, [
      { name: "coreline-deck-0.2.0-win-x64.exe", platform: "windows", arch: "x64", kind: "nsis", size: "installer 0.2.0".length, url: "/api/deck/updates/stable/coreline-deck-0.2.0-win-x64.exe" },
    ]);

    const rolled = await call("admin", "PUT", "/api/admin/deck/channels/stable", { json: { version: "0.1.0" } });
    assert.deepEqual(rolled.body, { channel: "stable", version: "0.1.0", previous: "0.2.0", requiredVersion: null, pruned: [] });
    assert.equal((await call("admin", "PUT", "/api/admin/deck/channels/stable", { json: { version: "9.9.9" } })).status, 404);
    // Publishing what the channel already serves changes nothing and writes no event.
    await call("admin", "PUT", "/api/admin/deck/channels/stable", { json: { version: "0.1.0" } });

    const events = (await db.pool.query("SELECT op, entity_id, changes, actor_id FROM events WHERE entity_type = '_deck' ORDER BY seq")).rows;
    assert.deepEqual(
      events.map((e) => [e.op, e.changes.version, e.changes.channel ?? null]),
      [
        ["create", [null, "0.1.0"], null],
        ["update", [null, "0.1.0"], ["stable", "stable"]],
        ["create", [null, "0.2.0"], null],
        ["update", ["0.1.0", "0.2.0"], ["stable", "stable"]],
        ["update", ["0.2.0", "0.1.0"], ["stable", "stable"]],
      ],
    );
    assert.deepEqual(events[0]!.changes.files[1], ["coreline-deck-0.1.0-win-x64.exe", "coreline-deck-0.1.0-win-x64.exe.blockmap", "latest.yml"]);

    const list = (await call("admin", "GET", "/api/admin/deck/releases")).body;
    assert.deepEqual(list.releases.map((r: { version: string }) => r.version), ["0.2.0", "0.1.0"]);
    assert.deepEqual(list.channels.map((c: { name: string; version: string }) => [c.name, c.version]), [["stable", "0.1.0"]]);
    assert.equal(list.keep, 5);
  });

  test("retention keeps the newest releases and every release a channel serves, and deletes the others' files", async () => {
    await updateSettings(db.pool, null, { "deck.keepReleases": 2 });
    const before = (await call("admin", "GET", "/api/admin/deck/releases")).body.releases as Array<{ version: string; files: Array<{ fileId: number }> }>;
    const doomed = before.find((r) => r.version === "0.2.0")!;
    const doomedKeys = (await db.pool.query("SELECT key FROM files WHERE id = ANY($1::bigint[])", [doomed.files.map((f) => f.fileId)])).rows.map((r) => r.key as string);

    for (const v of ["0.3.0", "0.4.0"]) assert.equal((await call("admin", "POST", "/api/admin/deck/releases", { json: { files: await windowsRelease(v), channel: v === "0.4.0" ? "beta" : undefined } })).status, 201);
    const after = (await call("admin", "GET", "/api/admin/deck/releases")).body;
    // 0.4.0 and 0.3.0 are the newest, 0.1.0 is what stable serves; 0.2.0 is gone.
    assert.deepEqual(after.releases.map((r: { version: string }) => r.version), ["0.4.0", "0.3.0", "0.1.0"]);
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM files WHERE id = ANY($1::bigint[])", [doomed.files.map((f) => f.fileId)])).rows[0].n, 0);
    for (const key of doomedKeys) assert.equal(await disk.stat(key), null, `${key} is removed from storage`);
    const deleted = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_deck' AND op = 'delete'")).rows;
    assert.deepEqual(deleted.map((e) => e.changes.version), [["0.2.0", null]]);

    // Moving stable off 0.1.0 lets retention remove it.
    const moved = await call("admin", "PUT", "/api/admin/deck/channels/stable", { json: { version: "0.4.0" } });
    assert.deepEqual(moved.body.pruned, ["0.1.0"]);
    assert.deepEqual((await call("admin", "GET", "/api/admin/deck/releases")).body.releases.map((r: { version: string }) => r.version), ["0.4.0", "0.3.0"]);
    assert.equal((await call("ann", "GET", "/api/deck/updates/stable/coreline-deck-0.1.0-win-x64.exe.blockmap")).status, 404);
    await updateSettings(db.pool, null, { "deck.keepReleases": null });
  });

  test("channels per person and per workstation, mandatory releases, promotion to stable (ADR-0056)", async () => {
    const ann = (await db.pool.query("SELECT id FROM users WHERE login = 'ann'")).rows[0].id as string;
    const channelOf = async () => {
      const r = await call("ann", "GET", "/api/deck/channel?device=ann-workstation-1&version=0.3.0&name=Ann%20PC&platform=win32&arch=x64");
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    };
    assert.equal((await call(null, "GET", "/api/deck/channel?device=ann-workstation-1&version=0.3.0")).status, 401);
    assert.equal((await call("ann", "GET", "/api/deck/channel?device=bad&version=0.3.0")).status, 400);
    assert.deepEqual(await channelOf(), {
      channel: "stable",
      assigned: null,
      version: "0.4.0",
      minimumVersion: MIN_DECK_VERSION,
      requiredVersion: MIN_DECK_VERSION,
      feed: "/api/deck/updates/stable/",
      downloadPage: "/deck",
    });

    assert.equal((await call("admin", "POST", "/api/admin/deck/releases", { json: { files: await windowsRelease("0.5.0-beta.1"), channel: "beta" } })).status, 201);
    assert.equal((await call("ann", "PUT", "/api/admin/deck/assignments", { json: { user: Number(ann), channel: "beta" } })).status, 403);
    assert.equal((await call("admin", "PUT", "/api/admin/deck/assignments", { json: { user: Number(ann), device: "ann-workstation-1", channel: "beta" } })).status, 400);
    assert.equal((await call("admin", "PUT", "/api/admin/deck/assignments", { json: { user: 999999, channel: "beta" } })).status, 404);
    const put = await call("admin", "PUT", "/api/admin/deck/assignments", { json: { user: Number(ann), channel: "beta" } });
    assert.deepEqual(put.body, { user: Number(ann), channel: "beta", previous: null });
    let mine = await channelOf();
    assert.deepEqual([mine.channel, mine.assigned, mine.version, mine.feed], ["beta", "user", "0.5.0-beta.1", "/api/deck/updates/beta/"]);

    // The workstation's own channel wins over the person's; removing it returns to the person's.
    await call("admin", "PUT", "/api/admin/deck/assignments", { json: { device: "ann-workstation-1", channel: "stable" } });
    mine = await channelOf();
    assert.deepEqual([mine.channel, mine.assigned], ["stable", "device"]);
    const listed = (await call("admin", "GET", "/api/admin/deck/assignments")).body;
    assert.equal(listed.studio, "stable");
    assert.deepEqual(listed.users.map((u: { user: { login: string }; channel: string }) => [u.user.login, u.channel]), [["ann", "beta"]]);
    assert.deepEqual(
      listed.devices.map((d: { device: string; name: string; user: { login: string }; version: string; platform: string; channel: string }) => [d.device, d.name, d.user.login, d.version, d.platform, d.channel]),
      [["ann-workstation-1", "Ann PC", "ann", "0.3.0", "win32", "stable"]],
    );
    assert.deepEqual((await call("admin", "PUT", "/api/admin/deck/assignments", { json: { device: "ann-workstation-1", channel: null } })).body, {
      device: "ann-workstation-1",
      channel: null,
      previous: "stable",
    });
    assert.equal((await channelOf()).channel, "beta");

    // A release published as mandatory is required on its channel only.
    const mandatory = await call("admin", "PUT", "/api/admin/deck/channels/beta", { json: { version: "0.5.0-beta.1", mandatory: true } });
    assert.equal(mandatory.body.requiredVersion, "0.5.0-beta.1");
    assert.equal((await channelOf()).requiredVersion, "0.5.0-beta.1");
    assert.equal((await call(null, "GET", "/api/deck/compat")).body.requiredVersion, MIN_DECK_VERSION);
    const beta = (await call("admin", "GET", "/api/admin/deck/releases")).body.channels.find((c: { name: string }) => c.name === "beta");
    assert.equal(beta.requiredVersion, "0.5.0-beta.1");

    // Promotion: stable serves the beta release; the person on beta stays there while it is not behind stable.
    assert.equal((await call("admin", "PUT", "/api/admin/deck/channels/stable", { json: { version: "0.5.0-beta.1" } })).status, 200);
    assert.equal((await channelOf()).channel, "beta");
    // Stable moves past beta: workstations on beta follow stable.
    assert.equal((await call("admin", "POST", "/api/admin/deck/releases", { json: { files: await windowsRelease("0.6.0"), channel: "stable" } })).status, 201);
    mine = await channelOf();
    assert.deepEqual([mine.channel, mine.assigned, mine.version, mine.requiredVersion], ["stable", "user", "0.6.0", MIN_DECK_VERSION]);

    const events = (await db.pool.query("SELECT op, changes FROM events WHERE entity_type = '_deck' AND changes ? 'assignment' ORDER BY seq")).rows;
    assert.deepEqual(
      events.map((e) => [e.op, e.changes.assignment]),
      [
        ["create", [null, "beta"]],
        ["create", [null, "stable"]],
        ["delete", ["stable", null]],
      ],
    );
    const required = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_deck' AND changes ? 'required' ORDER BY seq")).rows;
    assert.deepEqual(required.map((e) => e.changes.required), [[null, "0.5.0-beta.1"]]);
  });
});
