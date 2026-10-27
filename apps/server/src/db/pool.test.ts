import { test } from "node:test";
import assert from "node:assert/strict";
import { timestampToIso } from "./pool.ts";

test("timestamps keep microseconds", () => {
  assert.equal(timestampToIso("2026-10-27 22:10:01.123456+00"), "2026-10-27T22:10:01.123456Z");
  assert.equal(timestampToIso("2026-10-27 22:10:01+00"), "2026-10-27T22:10:01Z");
  assert.equal(timestampToIso("2026-10-27 22:10:01.5+03"), "2026-10-27T19:10:01.500Z");
});

test("a connection cut by the database does not crash the process", async (t) => {
  const url = process.env.DATABASE_URL;
  if (!url) return t.skip("DATABASE_URL not set");
  const { createPool } = await import("./pool.ts");
  const pool = createPool(url, 2);
  const pid = (await pool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  const admin = createPool(url, 1);
  await admin.query("SELECT pg_terminate_backend($1)", [pid]);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await pool.query("SELECT 1 AS one")).rows[0].one, 1, "the pool reconnects");
  await pool.end();
  await admin.end();
});
