import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./app.ts";

test("health reports ok when the database answers", async () => {
  const app = buildApp({ checkDatabase: async () => {}, version: "test" });
  const res = await app.inject({ method: "GET", url: "/health" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: "ok", name: "Cuetrack", version: "test", database: "ok" });
});

test("health returns 503 when the database is unreachable", async () => {
  const app = buildApp({
    checkDatabase: async () => {
      throw new Error("down");
    },
    version: "test",
  });
  const res = await app.inject({ method: "GET", url: "/health" });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().database, "unreachable");
});
