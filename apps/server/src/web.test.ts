import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./app.ts";
import { DEFAULT_WEB_ROOT, importMapHashes } from "./web.ts";

const root = mkdtempSync(join(tmpdir(), "coreline-web-"));
writeFileSync(join(root, "index.html"), "<!doctype html><title>app</title>");
writeFileSync(join(root, "client.html"), "<!doctype html><title>client</title>");
mkdirSync(join(root, "lib"));
writeFileSync(join(root, "lib", "a.js"), "export const a = 1;");
writeFileSync(join(root, "lib", "a.test.js"), "test");
writeFileSync(join(root, ".env"), "SECRET=1");
writeFileSync(join(tmpdir(), "outside.js"), "outside");

const app = buildApp({ checkDatabase: async () => {}, version: "test", webRoot: root });

test("serves index.html with a content security policy at / and at client paths", async () => {
  for (const url of ["/", "/login?next=%2Fx", "/projects/12"]) {
    const res = await app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 200, url);
    assert.match(res.headers["content-type"] as string, /^text\/html/);
    assert.match(res.headers["content-security-policy"] as string, /script-src 'self' 'wasm-unsafe-eval';/);
    assert.equal(res.headers["cache-control"], "no-cache");
    assert.equal(res.body, "<!doctype html><title>app</title>");
  }
});

test("pages under /client get the client review site's own entry, and only those (ADR-0098)", async () => {
  for (const url of ["/client", "/client/", "/client/invite", "/client/playlist/4/review/9?x=1"]) {
    const res = await app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 200, url);
    assert.match(res.headers["content-security-policy"] as string, /script-src 'self'/);
    assert.equal(res.body, "<!doctype html><title>client</title>", url);
  }
  for (const url of ["/clients", "/clientx/1", "/data/client/1"]) {
    assert.equal((await app.inject({ method: "GET", url })).body, "<!doctype html><title>app</title>", url);
  }
  // An asset under /client that does not exist stays a 404, not a page.
  assert.equal((await app.inject({ method: "GET", url: "/client/missing.js" })).statusCode, 404);
});

test("serves modules with their type and answers 304 to a matching ETag", async () => {
  const res = await app.inject({ method: "GET", url: "/lib/a.js" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["content-security-policy"], undefined);
  assert.equal(res.body, "export const a = 1;");
  const again = await app.inject({ method: "GET", url: "/lib/a.js", headers: { "if-none-match": res.headers.etag as string } });
  assert.equal(again.statusCode, 304);
  const listed = await app.inject({ method: "GET", url: "/lib/a.js", headers: { "if-none-match": `W/"x", ${res.headers.etag as string}` } });
  assert.equal(listed.statusCode, 304);
});

test("missing assets, test files, dotfiles, and paths outside the root are 404", async () => {
  for (const url of ["/lib/missing.js", "/lib/a.test.js", "/.env", "/../outside.js", "/%2e%2e/outside.js", "/lib/..%2f..%2foutside.js"]) {
    const res = await app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 404, url);
    assert.doesNotMatch(res.body, /outside|SECRET/, url);
  }
  assert.equal((await app.inject({ method: "GET", url: "/%E0%A4%A" })).statusCode, 400);
});

test("unknown API paths stay JSON 404s and /health keeps working", async () => {
  const res = await app.inject({ method: "GET", url: "/api/nothing" });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().error.code, "not_found");
  assert.equal((await app.inject({ method: "GET", url: "/health" })).json().status, "ok");
});

test("the default root is the web client in the repository", async () => {
  const real = buildApp({ checkDatabase: async () => {}, version: "test", webRoot: DEFAULT_WEB_ROOT });
  const page = await real.inject({ method: "GET", url: "/login" });
  assert.match(page.body, /<ct-app>/);
  const client = await real.inject({ method: "GET", url: "/client/invite" });
  assert.match(client.body, /<ct-client-app>/);
  assert.doesNotMatch(client.body, /<ct-app>|\/main\.js/);
  const strings = await real.inject({ method: "GET", url: "/locales/en.json" });
  assert.equal(strings.json()["app.name"], "Coreline");
});

test("the page's inline import map is allowed by its hash, and nothing else inline (ADR-0040)", async () => {
  const real = buildApp({ checkDatabase: async () => {}, version: "test", webRoot: DEFAULT_WEB_ROOT });
  const page = await real.inject({ method: "GET", url: "/" });
  const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(page.body)?.[1];
  assert.ok(map, "index.html has an import map");
  const hash = createHash("sha256").update(map, "utf8").digest("base64");
  const csp = page.headers["content-security-policy"] as string;
  assert.ok(csp.includes(`script-src 'self' 'wasm-unsafe-eval' 'sha256-${hash}';`), csp);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-(inline|eval)'/);
  assert.match(csp, /worker-src 'self' blob:/);
  // The DRACO decoder is served as WebAssembly.
  const wasm = await real.inject({ method: "GET", url: "/vendor/sight/vendor/jsm/libs/draco/gltf/draco_decoder.wasm" });
  assert.equal(wasm.statusCode, 200);
  assert.equal(wasm.headers["content-type"], "application/wasm");
  assert.ok(readFileSync(join(DEFAULT_WEB_ROOT, "index.html"), "utf8").includes(map));
});

test("connect-src lists the object storages' origins and nothing wider (ADR-0040)", async () => {
  const csp = (await app.inject({ method: "GET", url: "/" })).headers["content-security-policy"] as string;
  assert.match(csp, /connect-src 'self' blob: data:;/);
  const withS3 = buildApp({ checkDatabase: async () => {}, version: "test", webRoot: root, webConnectSources: ["https://bucket.r2.example.com"] });
  const csp2 = (await withS3.inject({ method: "GET", url: "/" })).headers["content-security-policy"] as string;
  assert.match(csp2, /connect-src 'self' blob: data: https:\/\/bucket\.r2\.example\.com;/);
  assert.throws(() => buildApp({ checkDatabase: async () => {}, version: "test", webRoot: root, webConnectSources: ["https:"] }), /not an origin/);
});

test("an import map's hash is taken over LF line ends, as the browser hashes it", () => {
  const lf = importMapHashes('<script type="importmap">{\n"imports":{}\n}</script>');
  assert.deepEqual(importMapHashes('<script type="importmap">{\r\n"imports":{}\r\n}</script>'), lf);
  assert.deepEqual(lf, [`'sha256-${createHash("sha256").update('{\n"imports":{}\n}').digest("base64")}'`]);
});

test("a page with no import map gets no hash, and a changed page a new one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coreline-web-map-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>x</title>");
  const local = buildApp({ checkDatabase: async () => {}, version: "test", webRoot: dir });
  const before = (await local.inject({ method: "GET", url: "/" })).headers["content-security-policy"] as string;
  assert.doesNotMatch(before, /sha256-/);
  writeFileSync(join(dir, "index.html"), '<!doctype html><script type="importmap">{"imports":{}}</script>');
  const after = (await local.inject({ method: "GET", url: "/" })).headers["content-security-policy"] as string;
  assert.ok(after.includes(`'sha256-${createHash("sha256").update('{"imports":{}}').digest("base64")}'`), after);
});

test("serves the shared package's browser modules with their types stripped", async () => {
  const res = await app.inject({ method: "GET", url: "/shared/filter/types.ts" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "text/javascript; charset=utf-8");
  assert.match(res.body, /export const OPERATORS_BY_TYPE/);
  assert.doesNotMatch(res.body, /import type|export interface/);
  const again = await app.inject({ method: "GET", url: "/shared/filter/types.ts", headers: { "if-none-match": res.headers.etag as string } });
  assert.equal(again.statusCode, 304);
  for (const url of ["/shared/node/index.ts", "/shared/filter/filter.test.ts", "/shared/../package.json", "/shared/%2e%2e/schema.ts", "/shared/missing.ts", "/shared/filter/"]) {
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 404, url);
  }
});

test("frame-src lists the web page widgets' allowed hosts on the app's page only, and a change is a new ETag (ADR-0103 slice 4)", async () => {
  assert.doesNotMatch((await app.inject({ method: "GET", url: "/" })).headers["content-security-policy"] as string, /frame-src/);
  let hosts = ["https://wiki.example.com", "https://*.grafana.net"];
  const framed = buildApp({ checkDatabase: async () => {}, version: "test", webRoot: root, webFrameSources: async () => hosts });
  const first = await framed.inject({ method: "GET", url: "/projects/1" });
  const csp = first.headers["content-security-policy"] as string;
  assert.match(csp, /frame-src 'self' https:\/\/wiki\.example\.com https:\/\/\*\.grafana\.net; frame-ancestors 'none'/);
  // The client review site frames nothing.
  assert.doesNotMatch((await framed.inject({ method: "GET", url: "/client" })).headers["content-security-policy"] as string, /frame-src/);
  const etag = first.headers.etag as string;
  assert.equal((await framed.inject({ method: "GET", url: "/", headers: { "if-none-match": etag } })).statusCode, 304);
  hosts = ["https://wiki.example.com"];
  const changed = await framed.inject({ method: "GET", url: "/", headers: { "if-none-match": etag } });
  assert.equal(changed.statusCode, 200);
  assert.doesNotMatch(changed.headers["content-security-policy"] as string, /grafana/);
  // A failed read frames nothing more.
  const failing = buildApp({ checkDatabase: async () => {}, version: "test", webRoot: root, webFrameSources: async () => Promise.reject(new Error("db down")) });
  assert.doesNotMatch((await failing.inject({ method: "GET", url: "/" })).headers["content-security-policy"] as string, /frame-src/);
});
