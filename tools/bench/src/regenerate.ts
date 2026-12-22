// Regenerate benchmark (ADR-0072 amendment): the server side of POST /api/files/regenerate on 100k files held by 100k
// versions. Measures the count (dry run) for each form, the permission check for a person with a row condition, and
// one real request that queues 60,000 files in pg-boss.
// Usage: DATABASE_URL=... node src/regenerate.ts [--files 100000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL; everything measured goes through server code.

import { writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { AuthService } from "../../../apps/server/src/auth/auth.ts";
import { adminAccess, PermissionService } from "../../../apps/server/src/auth/permissions.ts";
import { heldFiles, regenerate } from "../../../apps/server/src/files/regenerate.ts";
import { PgBossMediaQueue } from "../../../apps/server/src/files/queue.ts";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const FILES = Number(arg("--files", "100000"));
const OUT = arg("--out", "");

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const pool = createPool(url, 10);

async function step(label: string, fn: () => Promise<unknown>): Promise<void> {
  const t0 = performance.now();
  await fn();
  console.log(`${label.padEnd(44)} ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

await step("reset database", async () => {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS pgboss CASCADE");
  const c = await pool.connect();
  try {
    await migrate(c);
  } finally {
    c.release();
  }
});
const meta = new MetaService(pool);
await step("schema via MetaService", async () => {
  await meta.ensureBuiltins();
  await meta.createEntityType(null, { key: "version", label: "Version" });
  await meta.createField(null, "version", { key: "code", label: "Code", type: "text" });
  await meta.createField(null, "version", { key: "movie", label: "Movie", type: "file" });
});
let schema = await meta.load();
const movie = schema.types.get("version")!.fields.get("movie")!.storage;
const table = schema.types.get("version")!.table;
await step(`bulk load ${FILES.toLocaleString("en")} files and versions`, async () => {
  // Half processed in January, half in June; 60 % of the versions in project 1, the rest over projects 2 to 5.
  await pool.query(`INSERT INTO e_project (id, data) SELECT i, jsonb_build_object('name', 'P' || i) FROM generate_series(1, 5) i`);
  await pool.query(
    `INSERT INTO files (storage, key, name, size, mime, sha256, status, kind, processed_at)
     SELECT 'disk', 'originals/' || i, 'f' || i || '.mov', 1000, 'video/quicktime', 'x', 'ready', 'video',
            CASE WHEN i % 2 = 0 THEN timestamptz '2026-01-15' ELSE timestamptz '2026-06-15' END
     FROM generate_series(1, ${FILES}) i`,
  );
  const value = `jsonb_build_object('id', i, 'name', 'f' || i || '.mov', 'size', 1000, 'mime', 'video/quicktime')`;
  if (movie.kind === "column")
    await pool.query(`INSERT INTO "${table}" (project_id, data, "${movie.column}") SELECT CASE WHEN i % 10 < 6 THEN 1 ELSE 2 + i % 4 END, jsonb_build_object('code', 'v' || i), ${value} FROM generate_series(1, ${FILES}) i`);
  else if (movie.kind === "json")
    await pool.query(`INSERT INTO "${table}" (project_id, data) SELECT CASE WHEN i % 10 < 6 THEN 1 ELSE 2 + i % 4 END, jsonb_build_object('code', 'v' || i, $1::text, ${value}) FROM generate_series(1, ${FILES}) i`, [movie.key]);
  await pool.query("SELECT setval(pg_get_serial_sequence('e_project', 'id'), 5)");
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
schema = await meta.load();

const auth = new AuthService(pool);
const perms = new PermissionService(pool);
const adminUser = await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
// An editor of project 1's versions only: the permission check compiles her row condition into the holder query.
await perms.saveRole("p1", "Project 1", [{ entityType: "version", ops: ["view", "edit"], where: { field: "project", op: "is", value: { type: "project", id: 1 } } }]);
await perms.assignRole("p1", { userId: ann.id });
const admin = adminAccess(adminUser, schema);
const annAccess = await perms.accessFor(ann, schema);
const versions = (await pool.query(`SELECT id FROM "${table}" WHERE project_id = 1 ORDER BY id LIMIT 5000`)).rows.map((r) => Number(r.id));
const fileIds = (await pool.query(`SELECT (${movie.kind === "column" ? `"${movie.column}"` : `data->'${movie.kind === "json" ? movie.key : ""}'`}->>'id')::bigint AS id FROM "${table}" WHERE project_id = 1 ORDER BY id LIMIT 5000`)).rows.map((r) => Number(r.id));
const allFiles = (await pool.query("SELECT id FROM files ORDER BY id")).rows.map((r) => Number(r.id));

const WARMUP = 2;
const RUNS = 10;
async function measure(fn: () => Promise<unknown>): Promise<Summary> {
  for (let i = 0; i < WARMUP; i++) await fn();
  const sample: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now();
    await fn();
    sample.push(performance.now() - t);
  }
  return summarize(sample);
}

const cases: Array<[string, () => Promise<{ queued: number } | Map<number, number[]>>]> = [
  ["Count: project 1 (60k files), admin", () => regenerate(pool, schema, admin, null, { project: 1, dryRun: true })],
  ["Count: processed before a date (50k), admin", () => regenerate(pool, schema, admin, null, { before: "2026-03-01", dryRun: true })],
  ["Count: project 1 and a date (30k), admin", () => regenerate(pool, schema, admin, null, { project: 1, before: "2026-03-01", dryRun: true })],
  ["Count: 5,000 selected versions, row condition", () => regenerate(pool, schema, annAccess, null, { records: { type: "version", ids: versions }, dryRun: true })],
  ["Count: 5,000 file ids, row condition", () => regenerate(pool, schema, annAccess, null, { files: fileIds, dryRun: true })],
  ["Count: one version, row condition", () => regenerate(pool, schema, annAccess, null, { records: { type: "version", ids: [versions[0]!], field: "movie" }, dryRun: true })],
  // The realtime hub looks up the records holding announced files with the same shape of query.
  ["Holders of 100k announced files (hub shape)", () => heldFiles(pool, schema, { files: allFiles })],
];
const rows: Array<[string, Summary, number]> = [];
for (const [name, fn] of cases) {
  const r = await fn();
  const n = r instanceof Map ? r.size : r.queued;
  const s = await measure(fn);
  rows.push([name, s, n]);
  console.log(`${name.padEnd(50)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms  (${n.toLocaleString("en")})`);
}

// One real request: marks, journals and queues 60k files in pg-boss (the worker is not running, so they stay queued).
const queue = new PgBossMediaQueue(url);
await queue.start();
const t0 = performance.now();
const real = await regenerate(pool, schema, admin, queue, { project: 1 });
const realMs = performance.now() - t0;
const queued = Number((await pool.query("SELECT count(*) AS n FROM pgboss.job WHERE name = 'media.process'")).rows[0].n);
console.log(`Queue project 1: ${real.queued.toLocaleString("en")} files in ${(realMs / 1000).toFixed(2)} s, ${queued.toLocaleString("en")} pg-boss jobs`);
await queue.stop();

if (OUT) {
  const version = String((await pool.query("SELECT version() AS v")).rows[0].v).split(",")[0];
  const lines = [
    `# Regenerate previews: server-side timings`,
    "",
    `${FILES.toLocaleString("en")} files, each held by one version (60 % in project 1). ${version}. Node ${process.version}. ${RUNS} runs after ${WARMUP} warm-up runs.`,
    "",
    "| Case | Files | p50 | p95 |",
    "|---|---|---|---|",
    ...rows.map(([name, s, n]) => `| ${name} | ${n.toLocaleString("en")} | ${s.p50.toFixed(1)} ms | ${s.p95.toFixed(1)} ms |`),
    "",
    `Queueing project 1 for real (mark, job rows, journal event, pg-boss inserts in batches of 1,000, notifications): ${real.queued.toLocaleString("en")} files in ${(realMs / 1000).toFixed(2)} s.`,
    "",
  ];
  await writeFile(OUT, lines.join("\n"));
}
await pool.end();
