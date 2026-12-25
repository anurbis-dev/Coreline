// Client site branding (ADR-0101): the logo checks, who may change it, what the public endpoint shows (and nothing
// else), the journal, the storage and the live push to client sockets.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { CLIENT_CHANNEL_PATH } from "../realtime/client-channel.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { emptyTrash, FileService } from "../files/files.ts";
import { checkLogo, checkSvg, MAX_LOGO_BYTES, sniffLogo } from "./branding.ts";
import { isBrandingSetting } from "./branding-setting.ts";

const templates = new URL("../../../../templates/", import.meta.url);

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([20, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(8)]);
const SVG = `<?xml version="1.0" encoding="UTF-8"?>
<!-- made by hand -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 120 40">
  <title>Acme</title>
  <defs><linearGradient id="g"><stop offset="0" stop-color="#f60"/><stop offset="1" stop-color="#fc0"/></linearGradient></defs>
  <style>.t { font: bold 20px sans-serif; fill: url(#g); }</style>
  <rect width="40" height="40" rx="6" fill="url(#g)"/>
  <use xlink:href="#g"/>
  <text x="48" y="28" class="t">Acme &amp; Co</text>
</svg>`;

describe("client branding: logo checks", () => {
  test("the type comes from the bytes", () => {
    assert.equal(sniffLogo(PNG), "image/png");
    assert.equal(sniffLogo(JPEG), "image/jpeg");
    assert.equal(sniffLogo(WEBP), "image/webp");
    assert.equal(sniffLogo(Buffer.from(SVG)), "image/svg+xml");
    assert.equal(sniffLogo(Buffer.from("\uFEFF  <svg viewBox='0 0 1 1'></svg>")), "image/svg+xml");
    for (const bad of [Buffer.from("GIF89a......"), Buffer.from("<html><svg></svg></html>"), Buffer.from("%PDF-1.7"), Buffer.from("just text"), Buffer.from([0x42, 0x4d, 0, 0])]) assert.equal(sniffLogo(bad), null);
  });

  test("a plain drawing passes", () => {
    assert.equal(checkSvg(Buffer.from(SVG)), null);
    assert.equal(checkSvg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1v1z" style="fill:#000"/></svg>')), null);
  });

  test("anything that could run, reach out or expand is refused", () => {
    const svg = (inner: string, attrs = "") => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"${attrs}>${inner}</svg>`);
    const cases: Array<[string, Buffer, RegExp]> = [
      ["script element", svg("<script>alert(1)</script>"), /<script>/],
      ["SCRIPT in capitals", svg("<SCRIPT>alert(1)</SCRIPT>"), /<SCRIPT>/],
      ["namespaced script", svg("<svg:script>alert(1)</svg:script>"), /svg:script/],
      ["event attribute", svg('<rect onload="alert(1)"/>'), /event attribute/],
      ["event on the root", svg("", ' onload="alert(1)"'), /event attribute/],
      ["event in capitals", svg('<rect OnClick="x()"/>'), /event attribute/],
      ["foreignObject", svg("<foreignObject><div>x</div></foreignObject>"), /foreignObject/],
      ["external image", svg('<image href="https://evil.example/x.png"/>'), /<image>/],
      ["link element", svg('<a href="javascript:alert(1)"><rect/></a>'), /<a>/],
      ["external use", svg('<use href="https://evil.example/s.svg#x"/>'), /links outside/],
      ["xlink to javascript", svg('<use xlink:href="javascript:alert(1)"/>'), /links outside/],
      ["encoded javascript in href", svg('<use href="&#106;avascript:alert(1)"/>'), /links outside/],
      ["javascript in an attribute", svg('<rect fill="javascript:alert(1)"/>'), /script URL/],
      ["entity-encoded javascript", svg('<rect style="background:&#x75;rl(https://evil.example)"/>'), /url\(\)/],
      ["external url() in style attribute", svg('<rect style="fill:url(https://evil.example/x)"/>'), /url\(\)/],
      ["external url() in a style element", svg("<style>rect{fill:url( 'https://evil.example/x' )}</style>"), /url\(\)/],
      ["@import", svg("<style>@import 'https://evil.example/a.css';</style>"), /@import/],
      ["escaped @import", svg("<style>@\\69mport 'x';</style>"), /not well-formed|@import|style/],
      ["data URL", svg('<rect fill="data:image/png;base64,AAAA"/>'), /data: URL/],
      ["DOCTYPE with entities", Buffer.from('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>'), /DOCTYPE/],
      ["undeclared entity", svg("<text>&x;</text>"), /entity/],
      ["CDATA", svg("<style><![CDATA[rect{}]]></style>"), /CDATA/],
      ["processing instruction", svg('<?xml-stylesheet href="https://evil.example/a.css"?>'), /processing instruction/],
      ["animation", svg('<set attributeName="href" to="javascript:alert(1)"/>'), /<set>/],
      ["animate", svg('<animate attributeName="x"/>'), /<animate>/],
      ["filter (feImage loads URLs)", svg('<filter id="f"><feImage href="https://evil.example"/></filter>'), /<filter>/],
      ["xml:base", svg('<g xml:base="https://evil.example/"/>'), /xml:base/],
      ["not svg root", Buffer.from("<html><svg/></html>"), /root element|<html>/],
      ["text before the root", Buffer.from("<g/><svg/>"), /root element/],
      ["two roots", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg><svg></svg>'), /more than one root/],
      ["unclosed", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><g>'), /well-formed/],
      ["mismatched", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><g></rect></svg>'), /well-formed/],
      ["not UTF-8", Buffer.concat([Buffer.from("<svg>"), Buffer.from([0xff, 0xfe]), Buffer.from("</svg>")]), /UTF-8/],
    ];
    for (const [name, bytes, message] of cases) {
      const problem = checkSvg(bytes);
      assert.ok(problem, `${name} must be refused`);
      assert.match(problem!, message, name);
    }
  });

  test("size and type limits", () => {
    assert.equal(checkLogo(PNG), "image/png");
    assert.throws(() => checkLogo(Buffer.alloc(0)), /empty/);
    assert.throws(() => checkLogo(Buffer.concat([PNG, Buffer.alloc(MAX_LOGO_BYTES)])), (e: { status?: number }) => e.status === 413);
    assert.throws(() => checkLogo(Buffer.from("GIF89a")), /PNG, JPEG, WebP or SVG/);
    assert.throws(() => checkLogo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')), /<script>/);
  });

  test("the stored setting's shape", () => {
    const logo = { storage: "disk", key: `branding/logo-${"a".repeat(32)}.png`, mime: "image/png", size: 10, sha256: "b".repeat(64) };
    assert.ok(isBrandingSetting({ name: "Acme", color: "#112233", logo }));
    assert.ok(isBrandingSetting({ name: null, color: null, logo: null }));
    assert.ok(!isBrandingSetting({ name: "Acme", color: "red", logo: null }));
    assert.ok(!isBrandingSetting({ name: "", color: null, logo: null }));
    assert.ok(!isBrandingSetting({ name: null, color: null, logo: null, extra: 1 }));
    assert.ok(!isBrandingSetting({ name: null, color: null, logo: { ...logo, key: "../etc/passwd" } }));
    assert.ok(!isBrandingSetting({ name: null, color: null, logo: { ...logo, key: "files/abc.png" } }));
    assert.ok(!isBrandingSetting({ name: null, color: null, logo: { ...logo, mime: "text/html" } }));
  });
});

describe("client branding", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let root = "";
  let storages: StorageRegistry;
  const tokens: Record<string, string> = {};

  const call = async (who: string | null, method: "GET" | "PUT" | "DELETE" | "PATCH" | "POST", url: string, body?: unknown, contentType?: string) => {
    const res = await app.inject({
      method,
      url,
      headers: { ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}), ...(contentType ? { "content-type": contentType } : {}) },
      ...(body !== undefined ? { payload: Buffer.isBuffer(body) ? body : (body as object) } : {}),
    });
    let json: Record<string, any> = {};
    try {
      json = res.json();
    } catch {
      // not JSON (the logo itself)
    }
    return { status: res.statusCode, body: json, raw: res.rawPayload, headers: res.headers };
  };
  const upload = (who: string | null, bytes: Buffer, type = "application/octet-stream") => call(who, "PUT", "/api/admin/branding/logo", bytes, type);
  const brandingEvents = async () =>
    (await db.pool.query("SELECT actor_id, changes FROM events WHERE entity_type = '_settings' AND changes ? 'client.branding' ORDER BY seq")).rows as Array<{ actor_id: number; changes: Record<string, [unknown, unknown]> }>;
  const stored = async () => (await readdir(join(root, "branding")).catch(() => [] as string[])).sort();

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    root = await mkdtemp(join(tmpdir(), "branding-files-"));
    storages = new StorageRegistry([new DiskStorage(root)]);
    const files = new FileService(db.pool, storages, "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms, files });
    await hub.start(app.server);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    tokens.ann = (await auth.login("ann", "ann-password-1"))!.token;
    const r = await call("admin", "POST", "/api/admin/clients", { login: "acme", name: "Acme Director" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const token = String(r.body.invite.path).split("#")[1];
    tokens.acme = (await call(null, "POST", "/api/client/invite/accept", { token, password: "acme-password-1", returnToken: true })).body.token;
    assert.ok(tokens.acme);
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
    await rm(root, { recursive: true, force: true });
  });

  test("unset, the public body is all null and has nothing else", async () => {
    const r = await call(null, "GET", "/api/client/branding");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { name: null, color: null, colorText: null, logo: null });
    assert.equal(r.headers["cache-control"], "no-cache");
  });

  test("only administrators change it: studio users, clients and nobody are refused, and nothing is written", async () => {
    const attempts: Array<[string | null, number]> = [
      [null, 401],
      ["ann", 403],
      ["acme", 403],
    ];
    for (const [who, status] of attempts) {
      assert.equal((await call(who, "GET", "/api/admin/branding")).status, status, `${who} read`);
      assert.equal((await call(who, "PUT", "/api/admin/branding", { name: "Hacked" })).status, status, `${who} set`);
      assert.equal((await call(who, "DELETE", "/api/admin/branding")).status, status, `${who} clear`);
      assert.equal((await call(who, "DELETE", "/api/admin/branding/logo")).status, status, `${who} clear logo`);
      assert.equal((await upload(who, PNG, "image/png")).status, status, `${who} upload`);
    }
    // Not through the generic settings route either, even for an administrator: a logo reference must come from an upload.
    const generic = await call("admin", "PATCH", "/api/settings", { "client.branding": { name: "X", color: null, logo: null } });
    assert.equal(generic.status, 400);
    assert.match(generic.body.error.message, /api\/admin\/branding/);
    assert.equal((await brandingEvents()).length, 0);
    assert.deepEqual(await stored(), []);
    assert.equal((await call(null, "GET", "/api/client/branding")).body.name, null);
  });

  test("name and colour: checked, normalized, journaled", async () => {
    for (const color of ["red", "#12", "rgb(1,2,3)", "#0284c7ff", "#ggg"]) {
      const r = await call("admin", "PUT", "/api/admin/branding", { color });
      assert.equal(r.status, 400, color);
      assert.match(r.body.error.message, /#RRGGBB/);
    }
    assert.equal((await call("admin", "PUT", "/api/admin/branding", { name: "x".repeat(81) })).status, 400);
    assert.equal((await call("admin", "PUT", "/api/admin/branding", { name: "bad\u0001name" })).status, 400);
    assert.equal((await call("admin", "PUT", "/api/admin/branding", { other: 1 })).status, 400);
    assert.equal((await brandingEvents()).length, 0);

    const r = await call("admin", "PUT", "/api/admin/branding", { name: "  Acme   Studio ", color: "#FC0" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.branding, { name: "Acme Studio", color: "#ffcc00", colorText: "#000000", logo: null });
    const events = await brandingEvents();
    assert.equal(events.length, 1);
    assert.deepEqual(events[0]!.changes["client.branding"]![1], { name: "Acme Studio", color: "#ffcc00", logo: null });
    // A field left out stays.
    assert.equal((await call("admin", "PUT", "/api/admin/branding", { color: "#1d4ed8" })).body.branding.name, "Acme Studio");
    assert.equal((await call(null, "GET", "/api/client/branding")).body.colorText, "#ffffff");
  });

  test("bad logos are refused: wrong type, too large, malicious SVG; nothing is stored", async () => {
    const before = (await brandingEvents()).length;
    const gif = await upload("admin", Buffer.from("GIF89a\x01\x00\x01\x00"), "image/png");
    assert.equal(gif.status, 400);
    assert.match(gif.body.error.message, /PNG, JPEG, WebP or SVG/);
    // An HTML page that claims to be a PNG is still HTML.
    assert.equal((await upload("admin", Buffer.from("<html><script>alert(1)</script></html>"), "image/png")).status, 400);
    const big = await upload("admin", Buffer.concat([PNG, Buffer.alloc(MAX_LOGO_BYTES)]), "image/png");
    assert.equal(big.status, 413);
    assert.equal(big.body.error.code, "too_large");
    const evil = await upload("admin", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="fetch(\'/api/auth/me\')"><rect/></svg>'), "image/svg+xml");
    assert.equal(evil.status, 400);
    assert.match(evil.body.error.message, /event attribute/);
    assert.equal((await upload("admin", Buffer.alloc(0))).status, 400);
    assert.equal((await brandingEvents()).length, before);
    assert.deepEqual(await stored(), []);
  });

  test("a logo is stored through the storage adapter and served with safe headers; a replaced one is gone", async () => {
    const first = await upload("admin", PNG, "text/plain");
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.match(first.body.branding.logo, /^\/api\/client\/branding\/logo\/logo-[0-9a-f]{32}\.png$/);
    assert.deepEqual(Object.keys(first.body.logo).sort(), ["mime", "sha256", "size"]);
    assert.equal(first.body.logo.mime, "image/png");
    assert.ok(!JSON.stringify(first.body).includes("branding/logo-"), "no storage key in an answer");
    const files = await stored();
    assert.equal(files.length, 1);

    const served = await call(null, "GET", first.body.branding.logo);
    assert.equal(served.status, 200);
    assert.ok(served.raw.equals(PNG));
    assert.equal(served.headers["content-type"], "image/png");
    assert.equal(served.headers["x-content-type-options"], "nosniff");
    assert.match(String(served.headers["content-security-policy"]), /default-src 'none'.*sandbox/);
    assert.match(String(served.headers["cache-control"]), /immutable/);

    const svg = await upload("admin", Buffer.from(SVG), "application/octet-stream");
    assert.equal(svg.status, 200, JSON.stringify(svg.body));
    assert.match(svg.body.branding.logo, /\.svg$/);
    const servedSvg = await call(null, "GET", svg.body.branding.logo);
    assert.equal(servedSvg.headers["content-type"], "image/svg+xml");
    assert.match(String(servedSvg.headers["content-security-policy"]), /sandbox/);
    // The replaced logo answers 404 at once and its object waits in the storage trash.
    assert.equal((await call(null, "GET", first.body.branding.logo)).status, 404);
    const trash = (await db.pool.query("SELECT key FROM storage_trash WHERE key LIKE 'branding/%'")).rows.map((r) => r.key);
    assert.deepEqual(trash, [`branding/${files[0]}`]);
    await db.pool.query("UPDATE storage_trash SET remove_after = now() - interval '1 second'");
    await emptyTrash(db.pool, storages);
    assert.equal((await stored()).length, 1);
    // A made-up or traversing name is 404, never a file read.
    for (const name of ["logo-00000000000000000000000000000000.png", "..%2F..%2Fetc%2Fpasswd", "x.svg"]) assert.equal((await call(null, "GET", `/api/client/branding/logo/${name}`)).status, 404, name);
  });

  test("the public endpoint shows only name, colour, text colour and logo URL, to anyone", async () => {
    for (const who of [null, "acme", "ann", "admin"]) {
      const r = await call(who, "GET", "/api/client/branding");
      assert.equal(r.status, 200, String(who));
      assert.deepEqual(Object.keys(r.body).sort(), ["color", "colorText", "logo", "name"]);
      assert.equal(r.body.name, "Acme Studio");
      const text = JSON.stringify(r.body);
      for (const secret of ["disk", "sha256", "branding/logo-", "storage", "admin", "updated"]) assert.ok(!text.includes(secret), `${secret} leaked`);
    }
  });

  test("a client socket hears a branding change at once, and hello carries the current branding", async () => {
    const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}${CLIENT_CHANNEL_PATH}`;
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${tokens.acme}` } });
    const inbox: Array<Record<string, any>> = [];
    const waiters: Array<{ t: string; resolve: (m: Record<string, any>) => void }> = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      const w = waiters.find((x) => x.t === m.t);
      if (w) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      } else inbox.push(m);
    });
    const next = (t: string) => {
      const i = inbox.findIndex((m) => m.t === t);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]!);
      return new Promise<Record<string, any>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${t}; inbox ${JSON.stringify(inbox)}`)), 4000);
        waiters.push({ t, resolve: (m) => (clearTimeout(timer), resolve(m)) });
      });
    };
    try {
      const hello = await next("hello");
      assert.equal(hello.branding.name, "Acme Studio");
      // An unrelated settings change sends nothing about branding.
      assert.equal((await call("admin", "PATCH", "/api/settings", { "trash.retentionDays": 30 })).status, 200);
      assert.equal((await call("admin", "PUT", "/api/admin/branding", { name: "Acme Pictures" })).status, 200);
      const pushed = await next("branding");
      assert.deepEqual(Object.keys(pushed.branding).sort(), ["color", "colorText", "logo", "name"]);
      assert.equal(pushed.branding.name, "Acme Pictures");
      assert.equal(inbox.filter((m) => m.t === "branding").length, 0, "one message per change");
      // Clearing everything goes back to the default, also live.
      const cleared = await call("admin", "DELETE", "/api/admin/branding");
      assert.deepEqual(cleared.body.branding, { name: null, color: null, colorText: null, logo: null });
      assert.deepEqual((await next("branding")).branding, { name: null, color: null, colorText: null, logo: null });
      assert.equal((await db.pool.query("SELECT 1 FROM settings WHERE key = 'client.branding'")).rowCount, 0, "the default is not stored");
    } finally {
      ws.close();
    }
  });

  test("clear one part at a time", async () => {
    await call("admin", "PUT", "/api/admin/branding", { name: "Acme", color: "#123456" });
    await upload("admin", PNG);
    assert.equal((await call("admin", "DELETE", "/api/admin/branding?color=true")).body.branding.color, null);
    const r = await call("admin", "DELETE", "/api/admin/branding/logo");
    assert.deepEqual(r.body.branding, { name: "Acme", color: null, colorText: null, logo: null });
    const events = await brandingEvents();
    assert.ok(events.every((e) => e.actor_id !== null));
  });
});
