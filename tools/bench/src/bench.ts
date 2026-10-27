// ADR-0001 benchmark: query and write latency on the generated dataset.
// Usage: DATABASE_URL=... node src/bench.ts [--runs 50] [--out report.md]
// Project-scoped queries always target project 1, the largest project, so results are the worst case.

import pg from "pg";
import { writeFile } from "node:fs/promises";
import { FILTERABLE, filterableIndexDdl, type FilterableField } from "./schema.ts";
import { summarize, type Summary } from "./stats.ts";
import { createRng, randomInt } from "./rng.ts";
import { containsPattern } from "./like.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1] ?? fallback;
};
const RUNS = Number(arg("--runs", "50"));
const OUT = arg("--out", "");
const PROMOTE = argv.includes("--promote");
const WARMUP = 5;
const READ_BUDGET_MS = 150;
const PROJECT = 1;

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const rng = createRng(2026);

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const counts = await one(`SELECT (SELECT max(id) FROM e_task) AS tasks, (SELECT max(id) FROM e_shot) AS shots,
  (SELECT max(id) FROM e_person) AS people, (SELECT max(seq) FROM events) AS seq,
  (SELECT count(*) FROM e_task WHERE project_id = ${PROJECT}) AS project_tasks`);
const maxTask = Number(counts.tasks);
const maxShot = Number(counts.shots);
const maxPerson = Number(counts.people);
const maxSeq = Number(counts.seq);

const shotsOfProject: number[] = (await pool.query(`SELECT id FROM e_shot WHERE project_id = $1 LIMIT 5000`, [PROJECT])).rows.map((r) => Number(r.id));
const tasksOfProject: number[] = (await pool.query(`SELECT id FROM e_task WHERE project_id = $1 LIMIT 5000`, [PROJECT])).rows.map((r) => Number(r.id));
const pickFrom = <T>(list: readonly T[]): T => list[randomInt(rng, 0, list.length - 1)]!;
const WORDS = ["hero", "crowd", "fx", "bg", "lookdev", "fight", "chase", "rain", "city", "forest", "night", "sky"];
const STEPS = ["layout", "anim", "fx", "light", "comp", "model", "rig", "surf"];

interface Case {
  name: string;
  sql: string;
  params: () => unknown[];
}

const T = `deleted_at IS NULL`;
const readCases: Case[] = [
  {
    name: "Status filter in project, newest first, 100 rows",
    sql: `SELECT id, version, data FROM e_task WHERE project_id = $1 AND ${T} AND (data->>'status') = ANY($2)
          ORDER BY updated_at DESC, id DESC LIMIT 100`,
    params: () => [PROJECT, ["ip", "rev"]],
  },
  {
    name: "My open tasks (assignee + status), by due date",
    sql: `SELECT id, data FROM e_task WHERE ${T} AND (data->'assignees') @> $1::jsonb AND (data->>'status') = ANY($2)
          ORDER BY (data->>'due_date') LIMIT 100`,
    params: () => [JSON.stringify([randomInt(rng, 1, maxPerson)]), ["ip", "rdy", "rev"]],
  },
  {
    name: "Tasks of one shot (link field)",
    sql: `SELECT id, data FROM e_task WHERE project_id = $1 AND ${T} AND ((data->'entity'->>'id')::bigint) = $2`,
    params: () => [PROJECT, pickFrom(shotsOfProject)],
  },
  {
    name: "Project sorted by due date, 100 rows",
    sql: `SELECT id, data FROM e_task WHERE project_id = $1 AND ${T} ORDER BY (data->>'due_date'), id LIMIT 100`,
    params: () => [PROJECT],
  },
  {
    name: "Name contains specific text, 100 rows",
    sql: `SELECT id, data FROM e_task WHERE project_id = $1 AND ${T} AND (data->>'name') ILIKE $2 LIMIT 100`,
    params: () => [PROJECT, containsPattern(`${pickFrom(WORDS)}_${pickFrom(WORDS)}_${randomInt(rng, 1, 99)}`)],
  },
  {
    name: "Name contains a common word, 100 rows",
    sql: `SELECT id, data FROM e_task WHERE project_id = $1 AND ${T} AND (data->>'name') ILIKE $2 LIMIT 100`,
    params: () => [PROJECT, containsPattern(pickFrom(WORDS))],
  },
  {
    name: "Link path: tasks in a sequence with status",
    sql: `SELECT t.id, t.data FROM e_task t JOIN e_shot s ON s.id = ((t.data->'entity'->>'id')::bigint)
          WHERE s.project_id = $1 AND s.deleted_at IS NULL AND (s.data->>'sequence') = $2
            AND t.project_id = $1 AND t.deleted_at IS NULL AND (t.data->>'status') = ANY($3) LIMIT 100`,
    params: () => [PROJECT, `sq${String(randomInt(rng, 0, 399)).padStart(3, "0")}`, ["ip", "rev", "wtg"]],
  },
  {
    name: "Group by status, project + pipeline step",
    sql: `SELECT data->>'status' AS status, count(*) FROM e_task
          WHERE project_id = $1 AND ${T} AND (data->>'step') = $2 GROUP BY 1`,
    params: () => [PROJECT, pickFrom(STEPS)],
  },
  {
    name: "Group by status, whole largest project",
    sql: `SELECT data->>'status' AS status, count(*) FROM e_task WHERE project_id = $1 AND ${T} GROUP BY 1`,
    params: () => [PROJECT],
  },
  {
    name: "Count of open tasks in project (grid total)",
    sql: `SELECT count(*) FROM e_task WHERE project_id = $1 AND ${T} AND (data->>'status') = ANY($2)`,
    params: () => [PROJECT, ["ip", "rev", "rdy", "wtg"]],
  },
  {
    name: "Keyset page deep in project, 100 rows",
    sql: `SELECT id, data FROM e_task WHERE project_id = $1 AND ${T} AND (updated_at, id) < ($2::timestamptz, $3::bigint)
          ORDER BY updated_at DESC, id DESC LIMIT 100`,
    params: () => {
      const d = new Date(Date.UTC(2024, 0, 1) + randomInt(rng, 100, 900) * 86_400_000);
      return [PROJECT, d.toISOString(), maxTask];
    },
  },
  {
    name: "Versions and notes of one task",
    sql: `SELECT 'version' AS type, id, data FROM e_version WHERE project_id = $1 AND ${T} AND ((data->'task'->>'id')::bigint) = $2
          UNION ALL
          SELECT 'note', id, data FROM e_note WHERE project_id = $1 AND ${T} AND ((data->'task'->>'id')::bigint) = $2`,
    params: () => [PROJECT, pickFrom(tasksOfProject)],
  },
  {
    name: "Fetch 100 records by id (cache fill)",
    sql: `SELECT id, version, data FROM e_task WHERE id = ANY($1)`,
    params: () => [Array.from({ length: 100 }, () => randomInt(rng, 1, maxTask))],
  },
];

interface Row {
  name: string;
  summary: Summary;
  budget?: number;
  seqScan?: boolean;
}

async function measure(fn: () => Promise<unknown>, runs = RUNS): Promise<Summary> {
  for (let i = 0; i < WARMUP; i++) await fn();
  const sample: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn();
    sample.push(performance.now() - t0);
  }
  return summarize(sample);
}

async function usesSeqScan(c: Case): Promise<boolean> {
  const plan = await pool.query(`EXPLAIN (FORMAT JSON) ${c.sql}`, c.params());
  return JSON.stringify(plan.rows[0]["QUERY PLAN"]).includes(`"Seq Scan"`);
}

const reads: Row[] = [];
for (const c of readCases) {
  const seqScan = await usesSeqScan(c);
  const summary = await measure(() => pool.query(c.sql, c.params()));
  reads.push({ name: c.name, summary, budget: READ_BUDGET_MS, seqScan });
  console.log(`${c.name.padEnd(52)} p50 ${summary.p50.toFixed(1)} ms  p95 ${summary.p95.toFixed(1)} ms`);
}

const catchUp = await measure(
  () => pool.query(`SELECT seq, created_at, actor_id, entity_type, entity_id, op, changes FROM events WHERE seq > $1 ORDER BY seq LIMIT 10000`, [
    randomInt(rng, 1, maxSeq - 10_000),
  ]),
  10,
);
console.log(`catch-up 10,000 events p50 ${catchUp.p50.toFixed(1)} ms`);

// Writes: every change is one transaction with its journal event (AGENTS.md rule 2).
async function updateTasks(ids: number[]): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    for (const id of ids) {
      const status = pickFrom(["ip", "rev", "apr"]);
      const res = await c.query(
        `UPDATE e_task SET data = data || jsonb_build_object('status', $2::text), version = version + 1, updated_at = now()
         WHERE id = $1 AND deleted_at IS NULL RETURNING project_id, version`,
        [id, status],
      );
      const row = res.rows[0];
      if (!row) continue;
      await c.query(
        `INSERT INTO events (actor_id, entity_type, entity_id, op, project_id, changes) VALUES ($1, 'task', $2, 'update', $3, $4)`,
        [randomInt(rng, 1, maxPerson), id, row.project_id, JSON.stringify({ status: [null, status] })],
      );
    }
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

async function createTask(): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const shot = randomInt(rng, 1, maxShot);
    const res = await c.query(
      `INSERT INTO e_task (project_id, data) SELECT project_id, jsonb_build_object('name', 'new_task', 'status', 'wtg',
         'step', 'anim', 'entity', jsonb_build_object('type', 'shot', 'id', id), 'assignees', '[]'::jsonb) FROM e_shot WHERE id = $1
       RETURNING id, project_id, data`,
      [shot],
    );
    const row = res.rows[0];
    await c.query(`INSERT INTO events (entity_type, entity_id, op, project_id, changes) VALUES ('task', $1, 'create', $2, $3)`, [
      row.id,
      row.project_id,
      JSON.stringify(row.data),
    ]);
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

const writes: Row[] = [
  { name: "Update one task + event (1 transaction)", summary: await measure(() => updateTasks([randomInt(rng, 1, maxTask)])) },
  {
    name: "Batch update 100 tasks + 100 events (1 transaction)",
    summary: await measure(() => updateTasks(Array.from({ length: 100 }, () => randomInt(rng, 1, maxTask))), 20),
  },
  { name: "Create task + event (1 transaction)", summary: await measure(createTask) },
];
for (const w of writes) console.log(`${w.name.padEnd(52)} p50 ${w.summary.p50.toFixed(1)} ms  p95 ${w.summary.p95.toFixed(1)} ms`);

// Flag a new field as filterable while users keep writing: index build time and write latency during the build.
const newField: FilterableField = { type: "task", field: "priority", kind: "btree" };
if (FILTERABLE.some((f) => f.type === newField.type && f.field === newField.field)) throw new Error("benchmark field is already indexed");
await pool.query(`DROP INDEX IF EXISTS ix_e_task_priority`);
const writeSample: number[] = [];
let building = true;
const writer = (async () => {
  while (building) {
    const t0 = performance.now();
    await updateTasks([randomInt(rng, 1, maxTask)]);
    writeSample.push(performance.now() - t0);
  }
})();
const t0 = performance.now();
await pool.query(filterableIndexDdl(newField, true));
const indexSeconds = (performance.now() - t0) / 1000;
building = false;
await writer;
const duringBuild = summarize(writeSample);
await pool.query(`DROP INDEX IF EXISTS ix_e_task_priority`);
console.log(`index on new filterable field: ${indexSeconds.toFixed(1)} s, writes during build p95 ${duringBuild.p95.toFixed(1)} ms`);

// ADR-0001 fallback: promote a field from JSONB into a real column without blocking writes.
// Add a nullable column (metadata only), backfill in small batches, build the index concurrently, vacuum.
interface Promotion {
  backfillSeconds: number;
  indexSeconds: number;
  vacuumSeconds: number;
  writes: Summary;
  groupWhole: Summary;
  groupStep: Summary;
}
let promotion: Promotion | undefined;
if (PROMOTE) {
  await pool.query(`ALTER TABLE e_task DROP COLUMN IF EXISTS c_status, DROP COLUMN IF EXISTS c_step`);
  await pool.query(`ALTER TABLE e_task ADD COLUMN c_status text, ADD COLUMN c_step text`);
  const sample: number[] = [];
  let running = true;
  const writer = (async () => {
    while (running) {
      const t = performance.now();
      await updateTasks([randomInt(rng, 1, maxTask)]);
      sample.push(performance.now() - t);
    }
  })();
  const batch = 20_000;
  const tb = performance.now();
  for (let from = 1; from <= maxTask; from += batch) {
    await pool.query(`UPDATE e_task SET c_status = data->>'status', c_step = data->>'step' WHERE id BETWEEN $1 AND $2`, [from, from + batch - 1]);
  }
  const backfillSeconds = (performance.now() - tb) / 1000;
  const ti = performance.now();
  await pool.query(`CREATE INDEX CONCURRENTLY ix_e_task_c_status ON e_task (project_id, c_status, c_step) WHERE deleted_at IS NULL`);
  const indexSeconds = (performance.now() - ti) / 1000;
  running = false;
  await writer;
  const tv = performance.now();
  await pool.query(`VACUUM ANALYZE e_task`);
  const vacuumSeconds = (performance.now() - tv) / 1000;
  const groupWhole = await measure(() =>
    pool.query(`SELECT c_status, count(*) FROM e_task WHERE project_id = $1 AND ${T} GROUP BY 1`, [PROJECT]),
  );
  const groupStep = await measure(() =>
    pool.query(`SELECT c_status, count(*) FROM e_task WHERE project_id = $1 AND ${T} AND c_step = $2 GROUP BY 1`, [PROJECT, pickFrom(STEPS)]),
  );
  await pool.query(`DROP INDEX ix_e_task_c_status`);
  await pool.query(`ALTER TABLE e_task DROP COLUMN c_status, DROP COLUMN c_step`);
  promotion = { backfillSeconds, indexSeconds, vacuumSeconds, writes: summarize(sample), groupWhole, groupStep };
  console.log(`promotion: backfill ${backfillSeconds.toFixed(0)} s, group whole project p95 ${groupWhole.p95.toFixed(1)} ms`);
}

const sizes = (
  await pool.query(`SELECT relname AS name, pg_size_pretty(pg_table_size(oid)) AS data, pg_size_pretty(pg_indexes_size(oid)) AS indexes,
    reltuples::bigint AS rows FROM pg_class WHERE relkind = 'r' AND (relname LIKE 'e\\_%' OR relname = 'events') ORDER BY pg_total_relation_size(oid) DESC`)
).rows;
const server = await one(`SELECT version() AS version, current_setting('shared_buffers') AS shared_buffers`);
await pool.end();

const ms = (n: number) => n.toFixed(1);
const lines: string[] = [];
lines.push(`Runs per query: ${RUNS} after ${WARMUP} warm-up runs. Warm cache. Project-scoped queries hit the largest project (${Number(counts.project_tasks).toLocaleString("en")} tasks).`);
lines.push(`Server: ${server.version.split(",")[0]}, shared_buffers ${server.shared_buffers}.`, "");
lines.push("### Reads (budget: under 150 ms server-side)", "", "| Query | p50 ms | p95 ms | max ms | Seq scan | Budget |", "|---|---|---|---|---|---|");
for (const r of reads)
  lines.push(`| ${r.name} | ${ms(r.summary.p50)} | ${ms(r.summary.p95)} | ${ms(r.summary.max)} | ${r.seqScan ? "yes" : "no"} | ${r.summary.p95 < (r.budget ?? Infinity) ? "pass" : "**fail**"} |`);
lines.push("", `Catch-up of 10,000 journal events: p50 ${ms(catchUp.p50)} ms, max ${ms(catchUp.max)} ms (budget: under 2 s end to end).`, "");
lines.push("### Writes", "", "| Operation | p50 ms | p95 ms | max ms |", "|---|---|---|---|");
for (const w of writes) lines.push(`| ${w.name} | ${ms(w.summary.p50)} | ${ms(w.summary.p95)} | ${ms(w.summary.max)} |`);
lines.push("", "### Flagging a field as filterable on the task table", "");
lines.push(`Index built concurrently in ${indexSeconds.toFixed(1)} s. Single-task writes during the build: ${duringBuild.runs} writes, p50 ${ms(duringBuild.p50)} ms, p95 ${ms(duringBuild.p95)} ms, max ${ms(duringBuild.max)} ms.`, "");
if (promotion) {
  const p = promotion;
  lines.push("### Promoting status and step from JSONB to real columns (6M tasks, writes continue)", "");
  lines.push(`Batched backfill ${p.backfillSeconds.toFixed(0)} s, concurrent index ${p.indexSeconds.toFixed(0)} s, vacuum ${p.vacuumSeconds.toFixed(0)} s.`);
  lines.push(`Single-task writes during the promotion: ${p.writes.runs} writes, p50 ${ms(p.writes.p50)} ms, p95 ${ms(p.writes.p95)} ms, max ${ms(p.writes.max)} ms.`, "");
  lines.push("| Query on promoted columns | p50 ms | p95 ms | max ms | Budget |", "|---|---|---|---|---|");
  for (const [name, r] of [["Group by status, whole largest project", p.groupWhole], ["Group by status, project + pipeline step", p.groupStep]] as const)
    lines.push(`| ${name} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.max)} | ${r.p95 < READ_BUDGET_MS ? "pass" : "**fail**"} |`);
  lines.push("");
}
lines.push("### Sizes", "", "| Table | Rows | Data | Indexes |", "|---|---|---|---|");
for (const s of sizes) lines.push(`| ${s.name} | ${Number(s.rows).toLocaleString("en")} | ${s.data} | ${s.indexes} |`);
const report = lines.join("\n") + "\n";
if (OUT) await writeFile(OUT, report);
else console.log("\n" + report);
