// Favourites and recent records benchmark (ADR-0090) on a project of 100k tasks: recording an open, reading the lists
// at their caps (50 recents over several types, 500 favourites) as an artist with a row condition, starring, and the
// time for a star to reach the person's other socket. Budgets (docs/ARCHITECTURE.md): reads within 150 ms
// server-side; a change delivered to another client within 300 ms.
// Usage: DATABASE_URL=... node src/marks.ts [--tasks 100000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL into the starter schema; everything measured goes through
// server code (the lists and writes directly, the delivery through HTTP and the realtime hub).

import { readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { importSchema } from "../../../apps/server/src/meta/transfer.ts";
import { AuthService } from "../../../apps/server/src/auth/auth.ts";
import { PermissionService } from "../../../apps/server/src/auth/permissions.ts";
import { SchemaCache } from "../../../apps/server/src/api/schema-cache.ts";
import { buildApp } from "../../../apps/server/src/app.ts";
import { RealtimeHub } from "../../../apps/server/src/realtime/hub.ts";
import { addFavourite, listFavourites, listRecents, recordRecent, removeFavourite } from "../../../apps/server/src/people/marks.ts";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const TASKS = Number(arg("--tasks", "100000"));
const OUT = arg("--out", "");
const SHOTS = 2000;
const READ_BUDGET = 150;
const LAG_BUDGET = 300;

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const pool = createPool(url, 10);

await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
{
  const c = await pool.connect();
  try {
    await migrate(c);
  } finally {
    c.release();
  }
}
const meta = new MetaService(pool);
await meta.ensureBuiltins();
await importSchema(pool, meta, null, JSON.parse(await readFile(new URL("../../../templates/production-schema.json", import.meta.url), "utf8")));
await pool.query("SELECT setseed(0.42)");
await pool.query(`INSERT INTO e_project (id, data, f_name, f_code) SELECT i, jsonb_build_object('name', 'P' || i, 'code', 'p' || i), 'P' || i, 'p' || i FROM generate_series(1, 20) i`);
await pool.query(`INSERT INTO e_shot (id, project_id, data, f_code) SELECT i, 1, '{}', 'sh' || lpad(i::text, 4, '0') FROM generate_series(1, ${SHOTS}) i`);
await pool.query(`INSERT INTO e_asset (id, project_id, data, f_code) SELECT i, 1, '{}', 'as' || i FROM generate_series(1, 500) i`);
await pool.query(`INSERT INTO e_task (id, project_id, data, f_name, f_entity_type, f_entity_id)
  SELECT i, 1, '{}', 'task_' || i, 'shot', 1 + (i % ${SHOTS}) FROM generate_series(1, ${TASKS}) i`);
for (const t of ["project", "shot", "asset", "task"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
await pool.query("ANALYZE");

const auth = new AuthService(pool);
const perms = new PermissionService(pool);
const artist = await auth.createUser({ login: "artist", name: "Artist", password: "artist-password-1" });
// A row condition on tasks, as studios give artists: every list read pays it.
await perms.saveRole("artist", "Artist", [
  { entityType: "project", ops: ["view"] },
  { entityType: "shot", ops: ["view"] },
  { entityType: "asset", ops: ["view"] },
  { entityType: "task", ops: ["view", "edit"], where: { field: "name", op: "is_not", value: "secret" } },
]);
await perms.assignRole("artist", { userId: artist.id });
const schemas = new SchemaCache(pool, meta);
const access = await perms.accessFor((await auth.authenticate((await auth.login("artist", "artist-password-1"))!.token))!.user, await schemas.get());

const WARMUP = 3;
const RUNS = 30;
async function measure(fn: (i: number) => Promise<unknown>): Promise<Summary> {
  for (let i = 0; i < WARMUP; i++) await fn(-1 - i);
  const sample: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    await fn(i);
    sample.push(performance.now() - t0);
  }
  return summarize(sample);
}

const rows: Array<[string, Summary, number]> = [];
const add = (label: string, s: Summary, budget: number) => {
  rows.push([label, s, budget]);
  console.log(`${label.padEnd(70)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
};

// Recents at their cap: 50 opens over tasks, shots, assets and projects; each later open moves one and drops the oldest.
const kinds = (i: number): [string, number] => (i % 10 < 6 ? ["task", 1 + ((i * 1987) % TASKS)] : i % 10 < 8 ? ["shot", 1 + (i % SHOTS)] : i % 10 < 9 ? ["asset", 1 + (i % 500)] : ["project", 1 + (i % 20)]);
for (let i = 0; i < 60; i++) await recordRecent(pool, access, ...kinds(i));
add("Record an open (visibility read, upsert, prune to 50)", await measure((i) => recordRecent(pool, access, ...kinds(1000 + i))), READ_BUDGET);
add("Read 50 recents over 4 types (JSON included)", await measure(async () => JSON.stringify(await listRecents(pool, access))), READ_BUDGET);

// Favourites at their cap: 500 stars, mostly tasks.
await pool.query(
  `INSERT INTO favourites (user_id, entity_type, entity_id, created_at)
   SELECT $1, CASE WHEN g % 10 = 0 THEN 'shot' WHEN g % 25 = 1 THEN 'project' ELSE 'task' END,
     CASE WHEN g % 10 = 0 THEN g % ${SHOTS} + 1 WHEN g % 25 = 1 THEN g % 20 + 1 ELSE (g * 191) % ${TASKS} + 1 END, now() - g * interval '1 minute'
   FROM generate_series(1, 520) g ON CONFLICT DO NOTHING`,
  [artist.id],
);
await pool.query("DELETE FROM favourites WHERE user_id = $1 AND (entity_type, entity_id) NOT IN (SELECT entity_type, entity_id FROM favourites WHERE user_id = $1 ORDER BY created_at DESC LIMIT 499)", [artist.id]);
add("Read 500 favourites (JSON included)", await measure(async () => JSON.stringify(await listFavourites(pool, access))), READ_BUDGET);
add("Star and unstar a task (journaled, at 499 + 1)", await measure((i) => addFavourite(pool, access, "task", 7 + Math.abs(i)).then(() => removeFavourite(pool, artist.id, "task", 7 + Math.abs(i)))), READ_BUDGET);

// Delivery: a star set through HTTP, heard on the person's other socket.
const app = buildApp({ checkDatabase: async () => {}, version: "bench", api: { pool, meta, auth, perms, secureCookies: false } });
await app.listen({ host: "127.0.0.1", port: 0 });
const hub = new RealtimeHub({ pool, databaseUrl: url, schemas, auth, perms });
await hub.start(app.server);
const token = (await auth.login("artist", "artist-password-1"))!.token;
const ws = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`, { headers: { authorization: `Bearer ${token}` } });
let waiting: ((m: Record<string, unknown>) => void) | null = null;
ws.on("message", (d) => {
  const m = JSON.parse(d.toString()) as Record<string, unknown>;
  if (m.t === "personal" && m.op === "upsert") waiting?.(m);
});
await new Promise((r) => ws.once("open", r));
await pool.query("DELETE FROM favourites WHERE user_id = $1", [artist.id]);
add(
  "Star reaches the person's other socket (HTTP PUT to message)",
  await measure(async (i) => {
    const id = 50_000 + i + 10;
    const heard = new Promise((r) => (waiting = r));
    await app.inject({ method: "PUT", url: `/api/me/favourites/task/${id}`, headers: { authorization: `Bearer ${token}` } });
    await heard;
  }),
  LAG_BUDGET,
);
ws.close();
await hub.stop();
await app.close();

if (OUT) {
  const lines = [
    "| Call | p50 ms | p95 ms | max ms | Budget ms |",
    "|---|---|---|---|---|",
    ...rows.map(([l, s, b]) => `| ${l} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${b} (${s.p95 <= b ? "pass" : "FAIL"}) |`),
  ];
  await writeFile(OUT, lines.join("\n") + "\n");
}
await pool.end();
