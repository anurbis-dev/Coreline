import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./app.ts";
import { DEFAULT_WEB_ROOT } from "./web.ts";

const root = mkdtempSync(join(tmpdir(), "coreline-web-"));
writeFileSync(join(root, "index.html"), "<!doctype html><title>app</title>");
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
    assert.match(res.headers["content-security-policy"] as string, /script-src 'self';/);
    assert.equal(res.headers["cache-control"], "no-cache");
    assert.equal(res.body, "<!doctype html><title>app</title>");
  }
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
  const strings = await real.inject({ method: "GET", url: "/locales/en.json" });
  assert.equal(strings.json()["app.name"], "Coreline");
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
