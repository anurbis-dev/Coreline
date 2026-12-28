// CSV export benchmark (ADR-0084): what streaming a view of 100k tasks costs, to choose between answering at once
// with a stream and a background job with a download link.
// - The export as the route streams it (`exportCsv`): one server-side cursor in a read-only snapshot, batches of
//   1,000 rows, path columns and link names per batch. Time to the first bytes, total time, rows per second, file
//   size, and how much the process's memory grows while it runs.
// - The same rows read as keyset pages of 1,000 (`queryRecords` with a cursor), the alternative to a cursor.
// Usage: DATABASE_URL=... node --expose-gc src/export.ts [--tasks 100000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL; everything measured goes through server code.

import { writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { AuthService } from "../../../apps/server/src/auth/auth.ts";
import { adminAccess, PermissionService, type Access } from "../../../apps/server/src/auth/permissions.ts";
import { queryRecords } from "../../../apps/server/src/data/query.ts";
import { exportCsv } from "../../../apps/server/src/data/export.ts";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const TASKS = Number(arg("--tasks", "100000"));
const OUT = arg("--out", "");
const PEOPLE = 300;
const SHOTS = 5000;

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const pool = createPool(url, 10);

async function step(label: string, fn: () => Promise<unknown>): Promise<void> {
  const t0 = performance.now();
  await fn();
  console.log(`${label.padEnd(44)} ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

await step("reset database", async () => {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  const c = await pool.connect();
  try {
    await migrate(c);
  } finally {
    c.release();
  }
});
const meta = new MetaService(pool);
const STATUSES = ["wtg", "rdy", "ip", "rev", "apr", "fin", "omt"];
await step("schema via MetaService", async () => {
  await meta.ensureBuiltins();
  await meta.createStatusList(null, { key: "task_status", label: "Task status", statuses: STATUSES.map((k) => ({ key: k, label: `Status ${k}` })) });
  await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
  await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
  await meta.createEntityType(null, { key: "shot", label: "Shot" });
  await meta.createField(null, "shot", { key: "code", label: "Code", type: "text" });
  await meta.createEntityType(null, { key: "task", label: "Task" });
  const f = (key: string, t: string, settings?: Record<string, unknown>, filterable = true) =>
    meta.createField(null, "task", { key, label: key, type: t as never, filterable, ...(settings ? { settings } : {}) });
  await f("name", "text");
  await f("status", "status", { statusList: "task_status" });
  await f("assignees", "multi_entity", { targets: ["person"] });
  await f("shot", "entity", { targets: ["shot"] });
  await f("bid", "number");
  await f("start", "date");
  await f("due", "date");
  await f("description", "longtext", undefined, false);
});

await step(`bulk load ${TASKS.toLocaleString("en")} tasks`, async () => {
  await pool.query("SELECT setseed(0.42)");
  await pool.query(`INSERT INTO e_project (id, data) SELECT i, jsonb_build_object('name', 'P' || i) FROM generate_series(1, 10) i`);
  await pool.query(`INSERT INTO e_person (id, data) SELECT i, jsonb_build_object('name', 'Person ' || lpad(i::text, 3, '0')) FROM generate_series(1, ${PEOPLE}) i`);
  await pool.query(`INSERT INTO e_shot (id, project_id, data) SELECT i, 1 + (i % 10), jsonb_build_object('code', 'sh' || lpad(i::text, 5, '0')) FROM generate_series(1, ${SHOTS}) i`);
  await pool.query(`INSERT INTO e_task (id, project_id, created_at, updated_at, f_name, f_status, f_assignees, f_shot_id, f_bid, f_start, f_due, data)
    SELECT i, 1 + (i % 10), now(), now(), 'task_' || i,
      (ARRAY['${STATUSES.join("','")}'])[1 + floor(random() * ${STATUSES.length})::int],
      CASE WHEN r < 0.2 THEN '[]'::jsonb
           WHEN r < 0.3 THEN jsonb_build_array(jsonb_build_object('type', 'person', 'id', a), jsonb_build_object('type', 'person', 'id', 1 + (a % ${PEOPLE})))
           ELSE jsonb_build_array(jsonb_build_object('type', 'person', 'id', a)) END,
      1 + (i % ${SHOTS}),
      round((random() * 10)::numeric, 1),
      DATE '2026-10-01' + s, DATE '2026-10-01' + s + floor(random() * 15)::int,
      jsonb_build_object('description', 'Notes for task ' || i || ', with a comma and "quotes"')
    FROM (SELECT i, random() AS r, floor(random() * 180)::int AS s, 1 + floor(random() * ${PEOPLE})::int AS a FROM generate_series(1, ${TASKS}) i) g`);
  for (const t of ["project", "person", "shot", "task"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
const schema = await meta.load();
const admin = adminAccess({ id: 1, login: "bench", name: "Bench", email: null, isAdmin: true, active: true, person: null, mustChangePassword: false, kind: "studio" as const, language: null }, schema);
// A reader with a row condition on tasks (5 of 7 statuses) and on shots (half the projects): permissions in every query.
const auth = new AuthService(pool);
const perms = new PermissionService(pool);
const user = await auth.createUser({ login: "reader", name: "Reader", password: "reader-password-1" });
await perms.saveRole("reader", "Reader", [
  { entityType: "project", ops: ["view"] },
  { entityType: "person", ops: ["view"] },
  { entityType: "task", ops: ["view"], where: { field: "status", op: "not_in", value: ["omt", "wtg"] } },
  { entityType: "shot", ops: ["view"], where: { field: "project", op: "in", value: [1, 2, 3, 4, 5].map((id) => ({ type: "project", id })) } },
]);
await perms.assignRole("reader", { userId: user.id });
const reader = await perms.accessFor(user, schema);

const COLUMNS = ["name", "status", "assignees", "shot", "shot.code", "bid", "start", "due", "description", "project"];
const WARMUP = 1;
const RUNS = 5;
const gc = (globalThis as { gc?: () => void }).gc;

interface Run {
  first: number;
  total: number;
  rows: number;
  bytes: number;
  heapGrowth: number;
  rssGrowth: number;
}

async function exportOnce(access: Access, sort: Array<{ field: string; dir?: "asc" | "desc" }>): Promise<Run> {
  gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  const rss0 = process.memoryUsage().rss;
  let heapPeak = heap0;
  let rssPeak = rss0;
  const t0 = performance.now();
  const exp = await exportCsv(pool, schema, access, { type: "task", sort, columns: COLUMNS, timeZone: "UTC" });
  let first = 0;
  let bytes = 0;
  let rows = -1;
  let n = 0;
  let paused = 0;
  for await (const chunk of exp.chunks) {
    if (!first) first = performance.now() - t0;
    // Every 20th batch: the live heap after a collection (the collection's time is left out of the total).
    if (gc && ++n % 20 === 0) {
      const g = performance.now();
      gc();
      heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
      paused += performance.now() - g;
    }
    bytes += Buffer.byteLength(chunk);
    for (let i = chunk.indexOf("\r\n"); i !== -1; i = chunk.indexOf("\r\n", i + 2)) rows++;
    rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  }
  return { first, total: performance.now() - t0 - paused, rows, bytes, heapGrowth: heapPeak - heap0, rssGrowth: rssPeak - rss0 };
}

async function pagesOnce(access: Access, sort: Array<{ field: string; dir?: "asc" | "desc" }>): Promise<number> {
  const t0 = performance.now();
  let cursor: string | null = null;
  let n = 0;
  do {
    const r = await queryRecords(pool, schema, { type: "task", sort, limit: 1000, cursor, timeZone: "UTC" }, access);
    n += r.records.length;
    cursor = r.nextCursor;
  } while (cursor);
  if (n < 1) throw new Error("no rows");
  return performance.now() - t0;
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n.toFixed(1)} ms`);
const lines: string[] = [];
const cases: Array<[string, Access, Array<{ field: string; dir?: "asc" | "desc" }>]> = [
  ["admin, no sort (id order)", admin, []],
  ["admin, sort by due then name (no index)", admin, [{ field: "due" }, { field: "name" }]],
  ["reader with row conditions, sort by due", reader, [{ field: "due" }]],
];
for (const [label, access, sort] of cases) {
  const sample: Run[] = [];
  for (let i = 0; i < WARMUP + RUNS; i++) {
    const r = await exportOnce(access, sort);
    if (i >= WARMUP) sample.push(r);
  }
  const total: Summary = summarize(sample.map((r) => r.total));
  const first: Summary = summarize(sample.map((r) => r.first));
  const r0 = sample[0]!;
  const heap = Math.max(...sample.map((r) => r.heapGrowth));
  const rss = Math.max(...sample.map((r) => r.rssGrowth));
  const pageSample: number[] = [];
  for (let i = 0; i < WARMUP + 2; i++) {
    const t = await pagesOnce(access, sort);
    if (i >= WARMUP) pageSample.push(t);
  }
  const pages = summarize(pageSample);
  const line = `| ${label} | ${r0.rows.toLocaleString("en")} | ${mb(r0.bytes)} | ${ms(first.p50)} | ${ms(total.p50)} | ${ms(total.p95)} | ${Math.round(r0.rows / (total.p50 / 1000)).toLocaleString("en")} | ${mb(heap)} | ${mb(rss)} | ${ms(pages.p50)} |`;
  console.log(line);
  lines.push(line);
}

const version = (await pool.query("SELECT version()")).rows[0].version as string;
const report = `# CSV export: server-side timings

${TASKS.toLocaleString("en")} tasks, ${COLUMNS.length} columns (${COLUMNS.join(", ")}): links by name, a path column through the shot, a long text with commas and quotes. ${version.split(",")[0]}. Node ${process.version}. ${RUNS} runs after ${WARMUP} warm-up run; the keyset column ${2} runs.

The export reads the generator the route streams (\`exportCsv\`) as fast as it can: the network is not in these numbers. Memory is the largest growth over the run's start, after a garbage collection (\`--expose-gc\`).

| Case | Rows | File | First bytes p50 | Total p50 | Total p95 | Rows/s | Live heap growth | RSS growth | Keyset pages of 1,000 (rows only) p50 |
|---|---|---|---|---|---|---|---|---|---|
${lines.join("\n")}
`;
console.log(report);
if (OUT) await writeFile(OUT, report);
await pool.end();
