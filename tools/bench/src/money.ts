// Money benchmark (ADR-0088): the cost follower's catch-up and steady state, `GET /api/money/budget`'s server code,
// and grid roll-ups over the stored cost (a summary column, group footers), on a project of 100k time logs.
// Budgets (docs/ARCHITECTURE.md): reads within 150 ms server-side; a new log's cost within the 300 ms of a change
// delivered to another client. Each measured read includes JSON.stringify of the answer, as the route sends it.
// Usage: DATABASE_URL=... node src/money.ts [--logs 100000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL into the starter schema; everything measured goes through
// server code.

import { readFile, writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { importSchema } from "../../../apps/server/src/meta/transfer.ts";
import { AuthService } from "../../../apps/server/src/auth/auth.ts";
import { adminAccess } from "../../../apps/server/src/auth/permissions.ts";
import { SchemaCache } from "../../../apps/server/src/api/schema-cache.ts";
import { updateSettings } from "../../../apps/server/src/settings.ts";
import { STARTER_MONEY_MODEL, STARTER_TASKS_MODEL } from "../../../apps/server/src/setup/starter.ts";
import { CostFollower, costingOf, queueLogs } from "../../../apps/server/src/money/costs.ts";
import { setRate } from "../../../apps/server/src/money/rates.ts";
import { budgetReport } from "../../../apps/server/src/money/budget.ts";
import { runAggregates } from "../../../apps/server/src/data/aggregate.ts";
import { queryRecords } from "../../../apps/server/src/data/query.ts";
import { computeColumns } from "../../../apps/server/src/data/columns.ts";
import { applyBatch } from "../../../apps/server/src/data/write.ts";
import { loadSettings } from "../../../apps/server/src/settings.ts";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
/** Time logs in the measured project; a quarter as many again are spread over four other projects. */
const LOGS = Number(arg("--logs", "100000"));
const OUT = arg("--out", "");
const PEOPLE = 500;
const DEPARTMENTS = 7;
const SHOTS = 2000;
const ASSETS = 500;
const TASKS_PER_SHOT = 5;
const TASKS_PER_ASSET = 4;
const READ_BUDGET = 150;
const LAG_BUDGET = 300;

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const pool = createPool(url, 10);
const timings: Array<[string, number]> = [];

async function step<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  const out = await fn();
  const ms = performance.now() - t0;
  console.log(`${label.padEnd(52)} ${(ms / 1000).toFixed(2)} s`);
  timings.push([label, ms]);
  return out;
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
await step("starter schema and models", async () => {
  await meta.ensureBuiltins();
  await importSchema(pool, meta, null, JSON.parse(await readFile(new URL("../../../templates/production-schema.json", import.meta.url), "utf8")));
  await updateSettings(pool, null, { "tasks.model": STARTER_TASKS_MODEL });
  await updateSettings(pool, null, { "money.model": STARTER_MONEY_MODEL });
});

const shotTasks = SHOTS * TASKS_PER_SHOT;
const projectTasks = shotTasks + ASSETS * TASKS_PER_ASSET;
const otherLogs = Math.round(LOGS / 4);
await step(`bulk load ${(LOGS + otherLogs).toLocaleString("en")} time logs`, async () => {
  await pool.query("SELECT setseed(0.42)");
  await pool.query(`INSERT INTO e_project (id, data, f_name, f_code, f_budget) SELECT i, jsonb_build_object('name', 'P' || i, 'code', 'p' || i, 'budget', 2000000), 'P' || i, 'p' || i, 2000000 FROM generate_series(1, 5) i`);
  await pool.query(`INSERT INTO e_department (id, data, f_name) SELECT i, jsonb_build_object('name', 'Dept ' || i), 'Dept ' || i FROM generate_series(1, ${DEPARTMENTS}) i`);
  await pool.query(`INSERT INTO e_person (id, data, f_name, f_department_id) SELECT i, jsonb_build_object('name', 'Person ' || i), 'Person ' || i, 1 + (i % ${DEPARTMENTS}) FROM generate_series(1, ${PEOPLE}) i`);
  await pool.query(`INSERT INTO e_shot (id, project_id, data, f_code, f_budget) SELECT i, 1, '{}', 'sh' || lpad(i::text, 4, '0'), CASE WHEN i % 10 = 0 THEN NULL ELSE 200 * (1 + floor(random() * 20)) END FROM generate_series(1, ${SHOTS}) i`);
  await pool.query(`INSERT INTO e_asset (id, project_id, data, f_code, f_budget) SELECT i, 1, '{}', 'as' || i, 500 * (1 + floor(random() * 10)) FROM generate_series(1, ${ASSETS}) i`);
  // Project 1's tasks on its shots and assets, then as many in the other projects (without a link).
  await pool.query(`INSERT INTO e_task (id, project_id, data, f_name, f_entity_type, f_entity_id)
    SELECT i, 1, '{}', 'task_' || i, CASE WHEN i <= ${shotTasks} THEN 'shot' ELSE 'asset' END,
      CASE WHEN i <= ${shotTasks} THEN 1 + ((i - 1) / ${TASKS_PER_SHOT}) ELSE 1 + ((i - ${shotTasks} - 1) / ${TASKS_PER_ASSET}) END
    FROM generate_series(1, ${projectTasks}) i`);
  await pool.query(`INSERT INTO e_task (id, project_id, data, f_name) SELECT ${projectTasks} + i, 2 + (i % 4), '{}', 'task_' || (${projectTasks} + i) FROM generate_series(1, ${projectTasks}) i`);
  // Logs over 2026, half an hour to eight hours.
  await pool.query(`INSERT INTO e_time_log (id, project_id, data, f_task_id, f_person_id, f_date, f_duration)
    SELECT i, CASE WHEN i <= ${LOGS} THEN 1 ELSE 2 + (i % 4) END, '{}',
      CASE WHEN i <= ${LOGS} THEN 1 + floor(random() * ${projectTasks})::int ELSE ${projectTasks} + 1 + floor(random() * ${projectTasks})::int END,
      1 + floor(random() * ${PEOPLE})::int, date '2026-01-01' + floor(random() * 365)::int, 1800 * (1 + floor(random() * 16)::int)
    FROM generate_series(1, ${LOGS + otherLogs}) i`);
  for (const t of ["project", "department", "person", "shot", "asset", "task", "time_log"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));

const schemas = new SchemaCache(pool, meta);
let schema = await schemas.get();
const benchUser = await new AuthService(pool).createUser({ login: "bench", name: "Bench", password: "bench-password", isAdmin: true });
const admin = adminAccess(benchUser, schema);
await step("rates: 7 departments, 1 person in 3", async () => {
  for (let d = 1; d <= DEPARTMENTS; d++) await setRate(pool, schema, admin, { subject: { type: "department", id: d }, effectiveFrom: "2025-01-01", cost: 40 + d * 5 });
  for (let p = 3; p <= PEOPLE; p += 3) await setRate(pool, schema, admin, { subject: { type: "person", id: p }, effectiveFrom: "2026-01-01", cost: 50 + (p % 40), ...(p % 2 ? {} : { unit: "day" as const }) });
});
const follower = new CostFollower({ pool, schemas });
// The rates' own events: the follower queues the logs they reach; the rest are queued as `coreline rates recompute` does.
const pending = async () => Number((await pool.query("SELECT count(*) FROM money_pending")).rows[0].count);
const drain = async () => {
  let written = 0;
  do written += await follower.runOnce();
  while ((await pending()) > 0 || Number((await pool.query("SELECT (SELECT seq FROM journal_counter) - seq AS behind FROM money_cursor")).rows[0].behind) > 0);
  return written;
};
const all = LOGS + otherLogs;
const initial = await step(`initial costing: queue and cost ${all.toLocaleString("en")} logs`, async () => {
  const k = costingOf(schema, await loadSettings(pool));
  if ("off" in k) throw new Error(k.off);
  await queueLogs(pool, schema, k, undefined);
  return drain();
});
console.log(`  written ${initial.toLocaleString("en")}`);
const initialMs = timings[timings.length - 1]![1];
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
schema = await schemas.get();

// A retroactive change of one department's rate: every log of its people without their own rate is costed again.
const retro = await step("retroactive department rate: cost again", async () => {
  await setRate(pool, schema, admin, { subject: { type: "department", id: 1 }, effectiveFrom: "2025-01-01", cost: 99 });
  return drain();
});
const retroMs = timings[timings.length - 1]![1];
console.log(`  written ${retro.toLocaleString("en")}`);

// Steady state: a batch of new logs, then the follower's run, as a log's cost lag.
const lags: number[] = [];
for (let i = 0; i < 20; i++) {
  await applyBatch(pool, schema, null, Array.from({ length: 5 }, (_, j) => ({ op: "create" as const, type: "time_log", fields: { project: { type: "project", id: 1 }, task: { type: "task", id: 1 + ((i * 5 + j) % projectTasks) }, person: { type: "person", id: 1 + j }, date: "2026-06-01", duration: 3600 } })));
  const t = performance.now();
  await follower.runOnce();
  lags.push(performance.now() - t);
}
const lag = summarize(lags);

const WARMUP = 3;
const RUNS = 30;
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
const settings = await loadSettings(pool);
const served = async (p: Promise<unknown>) => JSON.stringify(await p);
const inProject = { field: "project", op: "is", value: { type: "project", id: 1 } };
const page = (await queryRecords(pool, schema, { type: "task", filter: inProject, limit: 100 }, admin)).records;
const reads: Array<[string, () => Promise<string>]> = [
  ["Budget report, project 1 (shots and assets)", () => served(budgetReport(pool, schema, admin, settings, 1))],
  ["Budget report, project 1, shots only", () => served(budgetReport(pool, schema, admin, settings, 1, "shot"))],
  ["Budget report, project 2 (no budgeted records)", () => served(budgetReport(pool, schema, admin, settings, 2))],
  ["Grid: 100 tasks with a summary column (sum of cost)", () => served(computeColumns(pool, schema, admin, "task", page, [{ summary: { type: "time_log", via: "task", op: "sum", field: "cost" } }]).then((m) => [...m]))],
  ["Footer: sum of cost over project 1's logs", () => served(runAggregates(pool, schema, { type: "time_log", queries: [{ filter: inProject, aggregates: [{ op: "sum", field: "cost" }] }] }, admin))],
  ["Group footers: logs by person, sum of cost and time", () => served(runAggregates(pool, schema, { type: "time_log", queries: [{ filter: inProject, groupBy: [{ field: "person" }], aggregates: [{ op: "sum", field: "cost" }, { op: "sum", field: "duration" }] }] }, admin))],
  ["Group footers: logs by shot, sum of cost", () => served(runAggregates(pool, schema, { type: "time_log", queries: [{ filter: inProject, groupBy: [{ field: "task.entity" }], aggregates: [{ op: "sum", field: "cost" }], limit: 5000 }] }, admin))],
];
const rows: Array<[string, Summary]> = [];
for (const [name, fn] of reads) {
  const s = await measure(fn);
  rows.push([name, s]);
  console.log(`${name.padEnd(52)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
}
const version = (await pool.query("SELECT version()")).rows[0].version as string;
await pool.end();

const verdict = (v: number, budget: number) => (v <= budget ? `pass (${budget})` : `**fail** (${budget})`);
const report = [
  `Dataset: ${LOGS.toLocaleString("en")} time logs in project 1 (${all.toLocaleString("en")} in all) over 2026, ${PEOPLE} people in ${DEPARTMENTS} departments, ${SHOTS.toLocaleString("en")} shots and ${ASSETS} assets with budgets, ${projectTasks.toLocaleString("en")} tasks in project 1. Rates: one per department, one person in three with their own (hour or day). ${version.split(",")[0]}. Reads: ${RUNS} runs after ${WARMUP} warm-up runs.`,
  "",
  "| Cost follower | Logs written | Time | Logs / s |",
  "|---|---|---|---|",
  `| Initial costing (queue every log) | ${initial.toLocaleString("en")} | ${(initialMs / 1000).toFixed(1)} s | ${Math.round(initial / (initialMs / 1000)).toLocaleString("en")} |`,
  `| Retroactive department rate | ${retro.toLocaleString("en")} | ${(retroMs / 1000).toFixed(1)} s | ${Math.round(retro / (retroMs / 1000)).toLocaleString("en")} |`,
  "",
  "| Steady state | p50 ms | p95 ms | max ms | Budget |",
  "|---|---|---|---|---|",
  `| Follower run after a batch of 5 new logs (${lag.runs} runs) | ${lag.p50.toFixed(1)} | ${lag.p95.toFixed(1)} | ${lag.max.toFixed(1)} | ${verdict(lag.p95, LAG_BUDGET)} |`,
  "",
  "| Read | p50 ms | p95 ms | max ms | Budget |",
  "|---|---|---|---|---|",
  ...rows.map(([name, s]) => `| ${name} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${verdict(s.p95, READ_BUDGET)} |`),
  "",
].join("\n");
console.log(`\n${report}`);
if (OUT) await writeFile(OUT, report);
