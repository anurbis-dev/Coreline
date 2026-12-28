// Gantt save benchmark (ADR-0059, ADR-0071): POST /api/tasks/schedule's server code on a project of 100k tasks, as a
// drag on the Gantt saves it: a move, a split (dates and pauses), and moves that shift the tasks waiting for them.
// A drag is saved before the change reaches other clients, so the save is held to the read budget of
// docs/ARCHITECTURE.md (150 ms server-side) for one task, and to the delivery budget (300 ms) with 200 dependents.
// Usage: DATABASE_URL=... node src/schedule.ts [--tasks 100000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL; everything measured goes through server code.

import { writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { adminAccess } from "../../../apps/server/src/auth/permissions.ts";
import { updateSettings } from "../../../apps/server/src/settings.ts";
import { scheduleTask } from "../../../apps/server/src/tasks/schedule.ts";
import { readCriticalPath } from "../../../apps/server/src/tasks/critical-path.ts";
import { baselineEntries, createBaseline, deleteBaseline, getBaseline, type BaselineContext } from "../../../apps/server/src/tasks/baselines.ts";
import { AuthService } from "../../../apps/server/src/auth/auth.ts";
import { applyBatch } from "../../../apps/server/src/data/write.ts";
import type { TasksModel } from "../../../apps/server/src/tasks/model.ts";
import { addDays, MAX_MOVES, splitAt, joinPause, shiftWorkdays, type SplitDates } from "../../../packages/shared/src/schedule.ts";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const TASKS = Number(arg("--tasks", "100000"));
const OUT = arg("--out", "");
/** Tasks waiting for the hub task. */
const FAN = 200;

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
  await meta.createEntityType(null, { key: "task", label: "Task" });
  const f = (key: string, t: string, filterable: boolean, settings?: Record<string, unknown>) => meta.createField(null, "task", { key, label: key, type: t as never, filterable, ...(settings ? { settings } : {}) });
  await f("name", "text", true);
  await f("start", "date", true);
  await f("due", "date", true);
  await f("upstream_tasks", "multi_entity", true, { targets: ["task"] });
  await f("pauses", "date_ranges", false);
  await f("dependency_terms", "link_terms", false);
  await f("milestone", "checkbox", true);
});

await step(`bulk load ${TASKS.toLocaleString("en")} tasks`, async () => {
  await pool.query(`INSERT INTO e_project (id, data) VALUES (1, '{"name":"P1"}')`);
  // Chains of four (a shot's pipeline): each task but the first of a chain waits for the one before. Task 1 is the hub:
  // tasks 2 to FAN + 1 wait for it.
  // The hub's dependents have every kind of link with lags of 0 to 2 days (ADR-0075).
  await pool.query(`INSERT INTO e_task (id, project_id, created_at, updated_at, f_name, f_start, f_due, f_upstream_tasks, data)
    SELECT i, 1, now(), now(), 'task_' || i, d, d + 4,
      CASE WHEN i BETWEEN 2 AND ${FAN + 1} THEN '[{"type":"task","id":1}]'::jsonb
           WHEN i % 4 <> 1 THEN jsonb_build_array(jsonb_build_object('type', 'task', 'id', i - 1)) END,
      CASE WHEN i BETWEEN 2 AND ${FAN + 1} THEN jsonb_build_object('dependency_terms', jsonb_build_array(jsonb_build_object('id', 1, 'kind', (ARRAY['ss', 'ff', 'fs', 'sf'])[i % 4 + 1], 'lag', i % 3)))
           ELSE '{}'::jsonb END
    FROM (SELECT i, date '2027-01-04' + (i % 300) AS d FROM generate_series(1, ${TASKS}) i) g`);
  await pool.query(`SELECT setval(pg_get_serial_sequence('e_task', 'id'), ${TASKS})`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
const model: TasksModel = { type: "task", link: null, step: null, name: "name", status: null, start: "start", end: "due", dependencies: "upstream_tasks", pauses: "pauses", dependencyTerms: "dependency_terms", milestone: "milestone", templates: null };
await updateSettings(pool, null, { "tasks.model": model });
const schema = await meta.load();
const admin = adminAccess({ id: 1, login: "bench", name: "Bench", email: null, isAdmin: true, active: true, person: null, mustChangePassword: false, kind: "studio" as const, language: null }, schema);

const WARMUP = 3;
const RUNS = 30;
async function measure(fn: (i: number) => Promise<unknown>, before?: () => Promise<unknown>): Promise<Summary> {
  for (let i = 0; i < WARMUP; i++) await fn(i);
  const sample: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    if (before) await before();
    const t = performance.now();
    await fn(WARMUP + i);
    sample.push(performance.now() - t);
  }
  return summarize(sample);
}

/** A task's current state, kept from each save's answer. */
const state = new Map<number, { version: number; dates: SplitDates }>();
async function load(id: number) {
  const r = (await pool.query(`SELECT version, f_start::text AS s, f_due::text AS e FROM e_task WHERE id = $1`, [id])).rows[0];
  state.set(id, { version: Number(r.version), dates: { start: r.s, end: r.e, pauses: null } });
}
async function save(id: number, next: SplitDates, shift: boolean | "push", withPauses: boolean, working = false) {
  const res = await scheduleTask(pool, schema, admin, { id, version: state.get(id)!.version, start: next.start, end: next.end, ...(withPauses ? { pauses: next.pauses } : {}), shift: shift === "push" ? "push" : shift ? "dependents" : "none", ...(working ? { days: "working" as const } : {}) });
  state.set(id, { version: res.record.version, dates: next });
  return res;
}
const nudge = (id: number, i: number, working = false) => {
  const d = state.get(id)!.dates;
  const by = i % 2 === 0 ? 1 : -1;
  // In working days (ADR-0071) the task keeps its working days, as the Gantt moves it.
  return working ? shiftWorkdays(d, by) : { start: addDays(d.start, by), end: addDays(d.end, by), pauses: d.pauses };
};

const MOVE = 50_001; // the first of a chain, with three tasks after it
const SPLIT = 60_001;
/** A multi-selection on the Gantt (ADR-0071): the first tasks of 50 chains. */
const SELECTED = Array.from({ length: 50 }, (_, i) => 70_001 + 4 * i);
/** A group dragged by its summary bar (ADR-0075): as many tasks as one call moves, the first tasks of 500 chains. */
const GROUP = Array.from({ length: MAX_MOVES }, (_, i) => 80_001 + 4 * i);
for (const id of [1, MOVE, SPLIT, ...SELECTED, ...GROUP]) await load(id);
async function saveMany(ids: number[], i: number, working = false, shift: "dependents" | "none" = "dependents") {
  const next = new Map(ids.map((id) => [id, nudge(id, i, working)]));
  const res = await scheduleTask(pool, schema, admin, { moves: ids.map((id) => ({ id, version: state.get(id)!.version, start: next.get(id)!.start, end: next.get(id)!.end })), shift, ...(working ? { days: "working" as const } : {}) });
  res.records.forEach((r, k) => state.set(ids[k]!, { version: r.version, dates: next.get(ids[k]!)! }));
  return res;
}
/** Not measured: the table vacuumed before a save, which merges the GIN indexes' pending entries (as autovacuum does). */
const vacuumed = () => pool.query("VACUUM e_task");
/** A single edit through the write path (ADR-0080: what the dependency index costs a write), on tasks no case moves. */
async function edit(i: number, fields: (id: number) => Record<string, unknown>) {
  const id = 90_002 + 4 * (i % 2000);
  const v = await pool.query("SELECT version FROM e_task WHERE id = $1", [id]);
  return applyBatch(pool, schema, 1, [{ op: "update", type: "task", id, version: v.rows[0].version, fields: fields(id) }]);
}
async function editMany(i: number) {
  const ids = Array.from({ length: 100 }, (_, k) => 90_003 + 4 * ((i * 100 + k) % 2000));
  const rows = await pool.query("SELECT id, version FROM e_task WHERE id = ANY($1)", [ids]);
  return applyBatch(pool, schema, 1, rows.rows.map((r) => ({ op: "update" as const, type: "task", id: Number(r.id), version: r.version, fields: { name: `task_${r.id}_${i}` } })));
}
const cases: Array<[string, number, (i: number) => Promise<unknown>, (() => Promise<unknown>)?]> = [
  ["Move one task", 150, (i) => save(MOVE, nudge(MOVE, i), false, false)],
  ["Move one task with its 3 dependents", 150, (i) => save(MOVE, nudge(MOVE, i), true, false)],
  [
    "Split, then join, with 3 dependents (dates and pauses)",
    150,
    (i) => {
      const d = state.get(SPLIT)!.dates;
      const next = i % 2 === 0 ? splitAt(d, addDays(d.start, 2))! : joinPause(d, 0)!;
      return save(SPLIT, next, true, true);
    },
  ],
  [`Move the hub task with its ${FAN} dependents`, 300, (i) => save(1, nudge(1, i), true, false)],
  [`Move ${SELECTED.length} selected tasks together with their ${SELECTED.length * 3} dependents`, 300, (i) => saveMany(SELECTED, i)],
  [`Move the hub task with its ${FAN} dependents, in working days`, 300, (i) => save(1, nudge(1, i, true), true, false, true)],
  [`Move ${SELECTED.length} selected tasks with their ${SELECTED.length * 3} dependents, in working days`, 300, (i) => saveMany(SELECTED, i, true)],
  // ADR-0075: the push walks the same tasks and moves each only as far as its link's kind and lag need. The hub moves
  // a week later each time, so every save pushes the tasks its last push left at their bounds.
  [`Push from the hub task, ${FAN} dependents of every kind and lag, in working days`, 300, () => save(1, shiftWorkdays(state.get(1)!.dates, 5), "push", false, true)],
  // ADR-0075: a group's summary dragged, the most tasks one call moves (waiting tasks left), in working days.
  [`Move a group of ${GROUP.length} tasks by its summary, in working days`, 1000, (i) => saveMany(GROUP, i, true, "none")],
  // Back to back, each save's 2,000 new row versions add pending entries to the dependency list's GIN index, which every
  // walk query scans until the list is merged: the worst case. The second case merges it before each save, as
  // autovacuum does between drags minutes apart.
  [`Move a group of ${GROUP.length} tasks by its summary with their ${GROUP.length * 3} dependents, in working days, back to back`, 2000, (i) => saveMany(GROUP, i, true)],
  [`Move a group of ${GROUP.length} tasks by its summary with their ${GROUP.length * 3} dependents, in working days, index merged`, 1000, (i) => saveMany(GROUP, i, true), vacuumed],
  // ADR-0080: single edits pay the dependency index's insert at once instead of in the pending list.
  ["Edit one task's name (single edit)", 150, (i) => edit(i, (id) => ({ name: `task_${id}_${i}` }))],
  ["Edit one task's dependency list (single edit)", 150, (i) => edit(i, (id) => ({ upstream_tasks: i % 2 === 0 ? [{ type: "task", id: id - 1 }, { type: "task", id: 1 }] : [{ type: "task", id: id - 1 }] }))],
  ["Edit the names of 100 tasks in one batch", 300, (i) => editMany(i)],
  // ADR-0075: the critical path of the whole project, read on request (every task, its dates and links, then the
  // shared criticalPath in memory).
  [`Critical path of the project (${TASKS.toLocaleString("en")} tasks)`, 800, () => readCriticalPath(pool, schema, admin, { project: 1 })],
];
// ADR-0082: baselines of the whole project. The bench's access is user 1, created here (a baseline names its creator).
if (!(await pool.query("SELECT 1 FROM users WHERE id = 1")).rows.length) await new AuthService(pool).createUser({ login: "bench", name: "Bench", password: "bench-password-1", isAdmin: true });
const bctx: BaselineContext = { pool, projectVisible: async () => true, accessInProject: async (a) => a };
const takeBaseline = (i: number) => createBaseline(bctx, schema, admin, { project: 1, name: `Bench ${i}` });
const queued: number[] = [];
let readId = 0;
const READ_IDS = 5000;
cases.push(
  [`Take a baseline of the project (${TASKS.toLocaleString("en")} tasks)`, 3000, (i) => takeBaseline(i), () => pool.query("DELETE FROM baselines")],
  [
    `Read ${READ_IDS.toLocaleString("en")} loaded tasks' baseline dates (the Gantt's rows)`,
    300,
    async (i) => {
      if (!readId) readId = (await takeBaseline(i)).id;
      const from = ((i * READ_IDS) % TASKS) + 1;
      return baselineEntries(bctx, schema, admin, readId, { ids: Array.from({ length: READ_IDS }, (_, k) => from + k) });
    },
  ],
  [`Show a baseline with its visible task count (${TASKS.toLocaleString("en")} tasks)`, 800, async (i) => getBaseline(bctx, schema, admin, readId || (readId = (await takeBaseline(i)).id))],
  [
    `Delete a baseline of ${TASKS.toLocaleString("en")} tasks`,
    3000,
    async (i) => deleteBaseline(bctx, admin, queued.pop() ?? (await takeBaseline(i)).id),
    async () => {
      await pool.query("DELETE FROM baselines");
      readId = 0;
      queued.push((await takeBaseline(0)).id);
    },
  ],
);
const rows: Array<[string, Summary, number]> = [];
const ONLY = arg("--only", "");
for (const [name, budget, fn, before] of cases) {
  if (ONLY && !name.includes(ONLY)) continue;
  // Each case starts from a vacuumed table, as autovacuum keeps it: otherwise the dead rows of the cases before it
  // (every save writes new row versions) are measured as part of the later cases.
  await pool.query("VACUUM ANALYZE e_task");
  const s = await measure(fn, before);
  rows.push([name, s, budget]);
  console.log(`${name.padEnd(56)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
}

if (OUT) {
  const version = String((await pool.query("SELECT version() AS v")).rows[0].v).split(",")[0];
  const lines = [
    `# Gantt save benchmark, ${new Date().toISOString().slice(0, 10)}`,
    "",
    "`tools/bench/src/schedule.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through the server's `scheduleTask` (ADR-0059, ADR-0071) as an administrator, as a Gantt drag saves it.",
    "",
    `Dataset: ${TASKS.toLocaleString("en")} tasks in one project, in chains of four, one task with ${FAN} tasks waiting for it. ${version}. ${RUNS} runs after ${WARMUP} warm-up runs; the task table is vacuumed before each case.`,
    "",
    "| Save | p50 ms | p95 ms | max ms | Budget |",
    "|---|---|---|---|---|",
    ...rows.map(([name, s, budget]) => `| ${name} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${s.p95 <= budget ? "pass" : "**fail**"} (${budget}) |`),
    "",
  ];
  await writeFile(OUT, lines.join("\n"));
}
await pool.end();
