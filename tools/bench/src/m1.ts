// M1 benchmark: the real server code paths (MetaService, applyBatch, queryRecords) on a large dataset.
// Usage: DATABASE_URL=... node src/m1.ts [--tasks 6000000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL for speed; everything measured goes through server code.

import { writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService, type LoadedSchema } from "../../../apps/server/src/meta/meta.ts";
import { applyBatch } from "../../../apps/server/src/data/write.ts";
import { queryRecords, countRecords } from "../../../apps/server/src/data/query.ts";
import { groupCounts } from "../../../apps/server/src/data/aggregate.ts";
import { summarize, type Summary } from "./stats.ts";
import { createRng, randomInt } from "./rng.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const TASKS = Number(arg("--tasks", "6000000"));
const OUT = arg("--out", "");
const PROJECTS = 20;
const PEOPLE = 500;
const SHOTS = Math.max(100, Math.round(TASKS / 7.5));
const READ_BUDGET_MS = 150;
const rng = createRng(2026);

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const pool = createPool(url, 40);

async function step(label: string, fn: () => Promise<unknown>): Promise<void> {
  const t0 = performance.now();
  await fn();
  console.log(`${label.padEnd(44)} ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

// --- Schema through MetaService, data through SQL ---------------------------------------------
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
await step("schema via MetaService", async () => {
  await meta.ensureBuiltins();
  await meta.createStatusList(null, {
    key: "task_status",
    label: "Task status",
    statuses: ["wtg", "rdy", "ip", "rev", "apr", "fin", "hld", "omt"].map((k) => ({ key: k, label: k })),
  });
  await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
  await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
  await meta.createEntityType(null, { key: "shot", label: "Shot" });
  await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
  await meta.createField(null, "shot", { key: "sequence", label: "Sequence", type: "text", filterable: true });
  await meta.createEntityType(null, { key: "task", label: "Task" });
  await meta.createField(null, "task", { key: "name", label: "Name", type: "text", filterable: true });
  await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "task_status" } });
  await meta.createField(null, "task", { key: "step", label: "Step", type: "enum", filterable: true, settings: { values: ["layout", "anim", "fx", "light", "comp"].map((k) => ({ key: k, label: k })) } });
  await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot"] } });
  await meta.createField(null, "task", { key: "assignees", label: "Assignees", type: "multi_entity", filterable: true, settings: { targets: ["person"] } });
  await meta.createField(null, "task", { key: "due", label: "Due", type: "date", filterable: true });
  await meta.createField(null, "task", { key: "bid", label: "Bid", type: "number", filterable: true });
  await meta.createField(null, "task", { key: "description", label: "Description", type: "longtext" });
});

const skewed = `(1 + floor(power(random(), 2) * ${PROJECTS}))::bigint`;
await step(`bulk load ${TASKS.toLocaleString("en")} tasks`, async () => {
  await pool.query("SELECT setseed(0.42)");
  await pool.query(`INSERT INTO e_project (id, data) SELECT i, jsonb_build_object('name', 'P' || i) FROM generate_series(1, ${PROJECTS}) i`);
  await pool.query(`INSERT INTO e_person (id, data) SELECT i, jsonb_build_object('name', 'Person ' || i) FROM generate_series(1, ${PEOPLE}) i`);
  await pool.query(`INSERT INTO e_shot (id, project_id, f_code, f_sequence)
    SELECT i, ${skewed}, 'sh' || lpad(i::text, 7, '0'), 'sq' || lpad((i % 400)::text, 3, '0') FROM generate_series(1, ${SHOTS}) i`);
  const chunk = 1_000_000;
  for (let start = 1; start <= TASKS; start += chunk) {
    const end = Math.min(TASKS, start + chunk - 1);
    await pool.query(`INSERT INTO e_task (id, project_id, created_at, updated_at, f_name, f_status, f_step, f_entity_id, f_assignees, f_due, f_bid, data)
      SELECT i, s.project_id, ts, ts + random() * interval '60 days',
        (ARRAY['hero','crowd','fx','bg','fight','chase','rain','city'])[1 + floor(random() * 8)::int] || '_' || i,
        (ARRAY['fin','fin','fin','fin','fin','apr','omt','hld','wtg','wtg','rdy','ip','ip','rev'])[1 + floor(random() * 14)::int],
        (ARRAY['layout','anim','anim','fx','light','comp','comp'])[1 + floor(random() * 7)::int],
        s.id,
        jsonb_build_array(jsonb_build_object('type', 'person', 'id', 1 + floor(random() * ${PEOPLE})::int)),
        date '2024-01-01' + floor(random() * 1000)::int,
        round((random() * 10)::numeric, 1),
        jsonb_build_object('description', md5(i::text))
      FROM (SELECT i, 1 + (i::bigint * 7919) % ${SHOTS} AS shot_id, timestamptz '2024-01-01' + random() * interval '1000 days' AS ts
            FROM generate_series(${start}, ${end}) i) g JOIN e_shot s ON s.id = g.shot_id`);
  }
  for (const t of ["project", "person", "shot", "task"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
const schema: LoadedSchema = await meta.load();

// --- Reads --------------------------------------------------------------------------------------
const WARMUP = 5;
const RUNS = 50;
async function measure(fn: () => Promise<unknown>, runs = RUNS): Promise<Summary> {
  for (let i = 0; i < WARMUP; i++) await fn();
  const sample: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    sample.push(performance.now() - t);
  }
  return summarize(sample);
}

const P1 = { type: "project", id: 1 };
const projectTasks = await countRecords(pool, schema, { type: "task", filter: { field: "project", op: "is", value: P1 } });
const reads: Array<[string, () => Promise<unknown>]> = [
  ["Status filter in project, newest first, 100 rows", () =>
    queryRecords(pool, schema, { type: "task", filter: { and: [{ field: "project", op: "is", value: P1 }, { field: "status", op: "in", value: ["ip", "rev"] }] }, sort: [{ field: "updated_at", dir: "desc" }] })],
  ["My open tasks, by due date", () =>
    queryRecords(pool, schema, {
      type: "task",
      filter: { and: [{ field: "assignees", op: "contains", value: { type: "person", id: randomInt(rng, 1, PEOPLE) } }, { field: "status", op: "in", value: ["ip", "rdy", "rev"] }] },
      sort: [{ field: "due" }],
    })],
  ["Tasks of a sequence (link path), status filter", () =>
    queryRecords(pool, schema, {
      type: "task",
      filter: { and: [{ field: "project", op: "is", value: P1 }, { field: "entity.sequence", op: "is", value: `sq${String(randomInt(rng, 0, 399)).padStart(3, "0")}` }, { field: "status", op: "is_not", value: "fin" }] },
    })],
  ["Name contains, 100 rows", () =>
    queryRecords(pool, schema, { type: "task", filter: { and: [{ field: "project", op: "is", value: P1 }, { field: "name", op: "contains", value: `_${randomInt(rng, 1000, 9999)}` }] } })],
  ["Project sorted by due date, page 1", () =>
    queryRecords(pool, schema, { type: "task", filter: { field: "project", op: "is", value: P1 }, sort: [{ field: "due" }] })],
  ["Group by status, whole largest project", () =>
    groupCounts(pool, schema, { type: "task", field: "status", filter: { field: "project", op: "is", value: P1 } })],
  ["Group by status, project + step", () =>
    groupCounts(pool, schema, { type: "task", field: "status", filter: { and: [{ field: "project", op: "is", value: P1 }, { field: "step", op: "is", value: "anim" }] } })],
  ["Count of open tasks in project", () =>
    countRecords(pool, schema, { type: "task", filter: { and: [{ field: "project", op: "is", value: P1 }, { field: "status", op: "in", value: ["ip", "rev", "rdy", "wtg"] }] } })],
];
const readRows: Array<[string, Summary]> = [];
for (const [name, fn] of reads) {
  const s = await measure(fn);
  readRows.push([name, s]);
  console.log(`${name.padEnd(52)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
}

// Deep pagination: walk 20 pages of 100 with cursors.
const pageSample: number[] = [];
let cursor: string | null = null;
for (let i = 0; i < 20; i++) {
  const t = performance.now();
  const page: Awaited<ReturnType<typeof queryRecords>> = await queryRecords(pool, schema, { type: "task", filter: { field: "project", op: "is", value: P1 }, sort: [{ field: "due" }, { field: "bid", dir: "desc" }], cursor });
  pageSample.push(performance.now() - t);
  cursor = page.nextCursor;
}
const pages = summarize(pageSample);

// --- Writes through applyBatch -----------------------------------------------------------------
const STATUS = ["ip", "rev", "apr", "fin"];
async function updateOne(): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = randomInt(rng, 1, TASKS);
    const v = await pool.query("SELECT version FROM e_task WHERE id = $1", [id]);
    if (!v.rowCount) continue;
    try {
      await applyBatch(pool, schema, 1, [{ op: "update", type: "task", id, version: v.rows[0].version, fields: { status: STATUS[randomInt(rng, 0, 3)] } }]);
      return;
    } catch (e) {
      if ((e as Error).name !== "ConflictError" && !(e as Error).message.includes("changed")) throw e;
    }
  }
}

const single = await measure(updateOne);
const create = await measure(() =>
  applyBatch(pool, schema, 1, [{ op: "create", type: "task", fields: { project: P1, name: "bench", status: "wtg", entity: { type: "shot", id: randomInt(rng, 1, SHOTS) } } }]),
);
const batch = await measure(async () => {
  const ids = Array.from({ length: 100 }, () => randomInt(rng, 1, TASKS));
  const rows = await pool.query("SELECT id, version FROM e_task WHERE id = ANY($1)", [ids]);
  await applyBatch(pool, schema, 1, rows.rows.map((r) => ({ op: "update" as const, type: "task", id: r.id, version: r.version, fields: { bid: randomInt(rng, 0, 10) } })));
}, 20);

// Concurrency: N writers updating for a fixed time; the counter row serializes commits.
const concurrency: Array<{ writers: number; perSecond: number; latency: Summary }> = [];
for (const writers of [1, 8, 32]) {
  const sample: number[] = [];
  const until = performance.now() + 10_000;
  await Promise.all(
    Array.from({ length: writers }, async () => {
      while (performance.now() < until) {
        const t = performance.now();
        await updateOne();
        sample.push(performance.now() - t);
      }
    }),
  );
  concurrency.push({ writers, perSecond: sample.length / 10, latency: summarize(sample) });
  console.log(`${writers} writers: ${(sample.length / 10).toFixed(0)} updates/s, p95 ${summarize(sample).p95.toFixed(1)} ms`);
}
const server = (await pool.query(`SELECT version() AS v, current_setting('shared_buffers') AS sb`)).rows[0];
await pool.end();

// --- Report -------------------------------------------------------------------------------------
const ms = (n: number) => n.toFixed(1);
const lines = [
  `Dataset: ${TASKS.toLocaleString("en")} tasks, ${SHOTS.toLocaleString("en")} shots, ${PEOPLE} people, ${PROJECTS} projects; the largest project has ${projectTasks.toLocaleString("en")} tasks and is the target of project-scoped queries.`,
  `Server: ${String(server.v).split(",")[0]}, shared_buffers ${server.sb}. ${RUNS} runs after ${WARMUP} warm-up runs, warm cache, times include the Node.js server code.`,
  "",
  "### Reads through queryRecords / groupCounts / countRecords (budget: under 150 ms)",
  "",
  "| Query | p50 ms | p95 ms | max ms | Budget |",
  "|---|---|---|---|---|",
  ...readRows.map(([n, s]) => `| ${n} | ${ms(s.p50)} | ${ms(s.p95)} | ${ms(s.max)} | ${s.p95 < READ_BUDGET_MS ? "pass" : "**fail**"} |`),
  `| 20 consecutive keyset pages (sort: due, bid desc) | ${ms(pages.p50)} | ${ms(pages.p95)} | ${ms(pages.max)} | ${pages.p95 < READ_BUDGET_MS ? "pass" : "**fail**"} |`,
  "",
  "### Writes through applyBatch (each with its journal events)",
  "",
  "| Operation | p50 ms | p95 ms | max ms |",
  "|---|---|---|---|",
  `| Update one task (read version + batch) | ${ms(single.p50)} | ${ms(single.p95)} | ${ms(single.max)} |`,
  `| Create one task with a link | ${ms(create.p50)} | ${ms(create.p95)} | ${ms(create.max)} |`,
  `| Update 100 tasks in one batch | ${ms(batch.p50)} | ${ms(batch.p95)} | ${ms(batch.max)} |`,
  "",
  "### Concurrent writers (journal counter serializes commits)",
  "",
  "| Writers | Updates per second | p50 ms | p95 ms | max ms |",
  "|---|---|---|---|---|",
  ...concurrency.map((c) => `| ${c.writers} | ${c.perSecond.toFixed(0)} | ${ms(c.latency.p50)} | ${ms(c.latency.p95)} | ${ms(c.latency.max)} |`),
  "",
];
const report = lines.join("\n");
if (OUT) await writeFile(OUT, report);
console.log("\n" + report);
