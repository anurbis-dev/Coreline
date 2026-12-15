// Workload benchmark (ADR-0064): POST /api/workload's server code on a project of 100k tasks, 300 people and their
// bookings. The ADR asks the per-read computation to stay within the read budget of docs/ARCHITECTURE.md (150 ms
// server-side); stored weekly rows (its option 2) come only if it does not.
// Usage: DATABASE_URL=... node src/workload.ts [--tasks 100000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL; everything measured goes through server code.

import { writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { adminAccess } from "../../../apps/server/src/auth/permissions.ts";
import { readWorkload } from "../../../apps/server/src/people/workload.ts";
import type { WorkloadModel } from "../../../apps/server/src/people/workload-model.ts";
import type { TasksModel } from "../../../apps/server/src/tasks/model.ts";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
/** Tasks in the measured project; as many again are spread over four other projects. */
const TASKS = Number(arg("--tasks", "100000"));
const OUT = arg("--out", "");
const PEOPLE = 300;
const DEPARTMENTS = 7;
const BOOKINGS = 3000;
const BUDGET = 150;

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
await step("schema via MetaService", async () => {
  await meta.ensureBuiltins();
  await meta.createStatusList(null, { key: "task_status", label: "Task status", statuses: ["wtg", "rdy", "ip", "rev", "apr", "fin", "omt"].map((k) => ({ key: k, label: k })) });
  await meta.createEntityType(null, { key: "department", label: "Department", projectScoped: false });
  await meta.createField(null, "department", { key: "name", label: "Name", type: "text" });
  await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
  await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
  await meta.createField(null, "person", { key: "department", label: "Department", type: "entity", filterable: true, settings: { targets: ["department"] } });
  await meta.createEntityType(null, { key: "task", label: "Task" });
  const f = (type: string, key: string, t: string, settings?: Record<string, unknown>) => meta.createField(null, type, { key, label: key, type: t as never, filterable: true, ...(settings ? { settings } : {}) });
  await f("task", "name", "text");
  await f("task", "status", "status", { statusList: "task_status" });
  await f("task", "start", "date");
  await f("task", "due", "date");
  await f("task", "assignees", "multi_entity", { targets: ["person"] });
  await f("task", "bid", "number");
  await meta.createEntityType(null, { key: "booking", label: "Booking", projectScoped: false });
  await f("booking", "person", "entity", { targets: ["person"] });
  await f("booking", "on_project", "entity", { targets: ["project"] });
  await f("booking", "kind", "enum", { values: [{ key: "project", label: "Project" }, { key: "leave", label: "Leave" }] });
  await f("booking", "from", "date");
  await f("booking", "to", "date");
  await f("booking", "percent", "number");
});

await step(`bulk load ${(TASKS * 2).toLocaleString("en")} tasks`, async () => {
  await pool.query("SELECT setseed(0.42)");
  await pool.query(`INSERT INTO e_project (id, data) SELECT i, jsonb_build_object('name', 'P' || i) FROM generate_series(1, 5) i`);
  await pool.query(`INSERT INTO e_department (id, data) SELECT i, jsonb_build_object('name', 'Dept ' || i) FROM generate_series(1, ${DEPARTMENTS}) i`);
  await pool.query(`INSERT INTO e_person (id, data, f_department_id) SELECT i, jsonb_build_object('name', 'Person ' || lpad(i::text, 3, '0')), 1 + (i % ${DEPARTMENTS}) FROM generate_series(1, ${PEOPLE}) i`);
  // Tasks over the year 2026, 1 to 15 days long; one in ten without dates; one in ten with two assignees.
  await pool.query(`INSERT INTO e_task (id, project_id, created_at, updated_at, f_name, f_status, f_start, f_due, f_assignees, f_bid)
    SELECT i, CASE WHEN i <= ${TASKS} THEN 1 ELSE 2 + (i % 4) END, now(), now(), 'task_' || i,
      (ARRAY['fin','fin','apr','omt','wtg','wtg','rdy','ip','ip','rev'])[1 + floor(random() * 10)::int],
      CASE WHEN nodates THEN NULL ELSE d END, CASE WHEN nodates THEN NULL ELSE d + floor(random() * 15)::int END,
      CASE WHEN random() < 0.1 THEN jsonb_build_array(jsonb_build_object('type', 'person', 'id', a), jsonb_build_object('type', 'person', 'id', 1 + (a % ${PEOPLE})))
           ELSE jsonb_build_array(jsonb_build_object('type', 'person', 'id', a)) END,
      CASE WHEN random() < 0.1 THEN NULL ELSE round((random() * 10)::numeric, 1) END
    FROM (SELECT i, random() < 0.1 AS nodates, date '2026-01-01' + floor(random() * 365)::int AS d, 1 + floor(random() * ${PEOPLE})::int AS a
          FROM generate_series(1, ${TASKS * 2}) i) g`);
  await pool.query(`INSERT INTO e_booking (id, f_person_id, f_on_project_id, f_kind, f_from, f_to, f_percent)
    SELECT i, 1 + (i % ${PEOPLE}), CASE WHEN leave THEN NULL ELSE 1 + (i % 5) END, CASE WHEN leave THEN 'leave' ELSE 'project' END, d, d + floor(random() * 30)::int,
      CASE WHEN random() < 0.5 THEN NULL ELSE 50 END
    FROM (SELECT i, random() < 0.2 AS leave, date '2026-01-01' + floor(random() * 365)::int AS d FROM generate_series(1, ${BOOKINGS}) i) g`);
  for (const t of ["project", "department", "person", "task", "booking"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
const schema = await meta.load();

const tasksModel: TasksModel = { type: "task", link: null, step: null, name: "name", status: "status", start: "start", end: "due", dependencies: null, templates: null };
const workloadModel: WorkloadModel = {
  person: "person",
  group: "department",
  tasks: { assignees: "assignees", bid: "bid", closed: ["fin", "omt"] },
  bookings: { type: "booking", person: "person", project: "on_project", kind: "kind", leave: ["leave"], from: "from", to: "to", percent: "percent" },
  hoursPerDay: 8,
};
const admin = adminAccess({ id: 1, login: "bench", name: "Bench", email: null, isAdmin: true, active: true, person: null, mustChangePassword: false }, schema);
const models = { model: workloadModel, tasks: tasksModel };

const WARMUP = 3;
const RUNS = 20;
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

const from = "2026-05-04";
const cases: Array<[string, () => Promise<{ people: unknown[]; truncated: boolean }>]> = [
  ["Studio, all 300 people, 12 weeks", () => readWorkload(pool, schema, admin, models, { from, weeks: 12 })],
  ["Studio, all 300 people, 26 weeks", () => readWorkload(pool, schema, admin, models, { from, weeks: 26 })],
  ["Project 1 (100k tasks), all people, 12 weeks", () => readWorkload(pool, schema, admin, models, { from, weeks: 12, project: 1 })],
  ["Project 1, one department, 12 weeks", () => readWorkload(pool, schema, admin, models, { from, weeks: 12, project: 1, group: 1 })],
  ["Studio, all people, 4 weeks", () => readWorkload(pool, schema, admin, models, { from, weeks: 4 })],
];
const rows: Array<[string, Summary, boolean]> = [];
for (const [name, fn] of cases) {
  const truncated = (await fn()).truncated;
  const s = await measure(fn);
  rows.push([name, s, truncated]);
  console.log(`${name.padEnd(48)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms${truncated ? "  (truncated)" : ""}`);
}

if (OUT) {
  const version = String((await pool.query("SELECT version() AS v")).rows[0].v).split(",")[0];
  const lines = [
    `# Workload benchmark, ${new Date().toISOString().slice(0, 10)}`,
    "",
    "`tools/bench/src/workload.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through the server's `readWorkload` (ADR-0064) as an administrator.",
    "",
    `Dataset: ${TASKS.toLocaleString("en")} tasks in project 1 (${(TASKS * 2).toLocaleString("en")} in all) over 2026, ${PEOPLE} people in ${DEPARTMENTS} departments, ${BOOKINGS.toLocaleString("en")} bookings. ${version}. ${RUNS} runs after ${WARMUP} warm-up runs.`,
    "",
    "| Request | p50 ms | p95 ms | max ms | Budget |",
    "|---|---|---|---|---|",
    ...rows.map(([name, s, cut]) => `| ${name}${cut ? " (truncated)" : ""} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${s.p95 <= BUDGET ? "pass" : "**fail**"} (${BUDGET}) |`),
    "",
  ];
  await writeFile(OUT, lines.join("\n"));
}
await pool.end();
