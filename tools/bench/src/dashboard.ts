// Dashboard benchmark (ADR-0074): a 12-widget dashboard read in one `POST /api/read-many` on a project of 100k tasks,
// through the HTTP routes as a producer whose row condition keeps the project's tasks. Budget: first load under 1 s
// p95, a refresh after a change under 500 ms p95.
// Usage: DATABASE_URL=... node src/dashboard.ts [--tasks 100000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL (the same data as facets.ts); everything measured goes
// through the server's routes.

import { writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService, type LoadedSchema } from "../../../apps/server/src/meta/meta.ts";
import { applyBatch } from "../../../apps/server/src/data/write.ts";
import { countRecords } from "../../../apps/server/src/data/query.ts";
import { AuthService } from "../../../apps/server/src/auth/auth.ts";
import { PermissionService } from "../../../apps/server/src/auth/permissions.ts";
import { buildApp } from "../../../apps/server/src/app.ts";
import { updateSettings } from "../../../apps/server/src/settings.ts";
import { createView } from "../../../apps/server/src/data/views.ts";
import { adminAccess } from "../../../apps/server/src/auth/permissions.ts";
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
const SEQUENCES = 40;
const SHOTS = Math.max(50, Math.round(TASKS / 8));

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
  await meta.createStatusList(null, { key: "task_status", label: "Task status", statuses: ["wtg", "rdy", "ip", "rev", "apr", "fin", "hld", "omt"].map((k) => ({ key: k, label: k })) });
  await meta.createEntityType(null, { key: "department", label: "Department", projectScoped: false });
  await meta.createField(null, "department", { key: "name", label: "Name", type: "text" });
  await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
  await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
  await meta.createField(null, "person", { key: "department", label: "Department", type: "entity", filterable: true, settings: { targets: ["department"] } });
  await meta.createEntityType(null, { key: "sequence", label: "Sequence" });
  await meta.createField(null, "sequence", { key: "code", label: "Code", type: "text", filterable: true });
  await meta.createEntityType(null, { key: "shot", label: "Shot" });
  await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
  await meta.createField(null, "shot", { key: "sequence", label: "Sequence", type: "entity", filterable: true, settings: { targets: ["sequence"] } });
  await meta.createEntityType(null, { key: "task", label: "Task" });
  const f = (key: string, type: string, settings?: Record<string, unknown>, filterable = true) =>
    meta.createField(null, "task", { key, label: key, type: type as never, filterable, ...(settings ? { settings } : {}) });
  await f("name", "text");
  await f("status", "status", { statusList: "task_status" });
  await f("step", "enum", { values: ["layout", "anim", "fx", "light", "comp"].map((k) => ({ key: k, label: k })) });
  await f("entity", "entity", { targets: ["shot"] });
  await f("assignees", "multi_entity", { targets: ["person"] });
  await f("tags", "tags");
  await f("due", "date");
  await f("start", "date");
  await f("started_at", "datetime");
  await f("bid", "number");
  // The same values in JSONB, for comparison with fields that are not fast filters.
  await f("j_status", "status", { statusList: "task_status" }, false);
  await f("j_bid", "number", undefined, false);
});

await step(`bulk load ${(TASKS * 2).toLocaleString("en")} tasks`, async () => {
  await pool.query("SELECT setseed(0.42)");
  await pool.query(`INSERT INTO e_project (id, data) SELECT i, jsonb_build_object('name', 'P' || i) FROM generate_series(1, 5) i`);
  await pool.query(`INSERT INTO e_department (id, data) SELECT i, jsonb_build_object('name', 'Dept ' || i) FROM generate_series(1, 12) i`);
  await pool.query(`INSERT INTO e_person (id, data, f_department_id) SELECT i, jsonb_build_object('name', 'Person ' || i), 1 + (i % 12) FROM generate_series(1, ${PEOPLE}) i`);
  await pool.query(`INSERT INTO e_sequence (id, project_id, f_code) SELECT i, 1 + (i % 5), 'sq' || lpad(i::text, 3, '0') FROM generate_series(1, ${SEQUENCES * 5}) i`);
  // Shots 1..SHOTS are project 1's, the rest spread over projects 2 to 5, each in its project's sequences
  // (sequence s belongs to project 1 + s % 5); one shot in ten has no sequence.
  await pool.query(`INSERT INTO e_shot (id, project_id, f_code, f_sequence_id)
    SELECT i, p, 'sh' || lpad(i::text, 6, '0'), CASE WHEN i % 10 = 0 THEN NULL ELSE 5 * (i % ${SEQUENCES}) + p - 1 + CASE WHEN p = 1 THEN 5 ELSE 0 END END
    FROM (SELECT i, CASE WHEN i <= ${SHOTS} THEN 1 ELSE 2 + (i % 4) END AS p FROM generate_series(1, ${SHOTS * 2}) i) g`);
  await pool.query(`INSERT INTO e_task (id, project_id, created_at, updated_at, f_name, f_status, f_step, f_entity_id, f_assignees, f_tags, f_due, f_started_at, f_bid, data)
    SELECT i, s.project_id, now(), now(), 'task_' || i, st, (ARRAY['layout','anim','anim','fx','light','comp','comp'])[1 + floor(random() * 7)::int], s.id,
      CASE WHEN random() < 0.1 THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('type', 'person', 'id', 1 + floor(random() * ${PEOPLE})::int)) END,
      (ARRAY['[]', '["urgent"]', '["hero"]', '["hero","urgent"]', '["rain"]'])[1 + floor(random() * 5)::int]::jsonb,
      CASE WHEN random() < 0.2 THEN NULL ELSE date '2026-01-01' + floor(random() * 365)::int END,
      CASE WHEN random() < 0.3 THEN NULL ELSE timestamptz '2026-01-01' + random() * interval '365 days' END,
      b, jsonb_build_object('j_status', st, 'j_bid', b)
    FROM (SELECT i, CASE WHEN i <= ${TASKS} THEN 1 + (i % ${SHOTS}) ELSE ${SHOTS} + 1 + (i % ${SHOTS}) END AS shot_id,
            (ARRAY['fin','fin','fin','apr','omt','hld','wtg','wtg','rdy','ip','ip','rev'])[1 + floor(random() * 12)::int] AS st,
            CASE WHEN random() < 0.1 THEN NULL ELSE round((random() * 10)::numeric, 1) END AS b
          FROM generate_series(1, ${TASKS * 2}) i) g JOIN e_shot s ON s.id = g.shot_id`);
  // Workload (ADR-0064, the PR 4 heatmap): a start 1 to 15 days before the due date.
  await pool.query(`UPDATE e_task SET f_start = f_due - (1 + (id % 15))::int WHERE f_due IS NOT NULL`);
  for (const t of ["project", "department", "person", "sequence", "shot", "task"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
const schema: LoadedSchema = await meta.load();
// The models the workload heatmap reads (ADR-0064); no bookings type in this data.
await updateSettings(pool, null, {
  "tasks.model": { type: "task", link: "entity", step: null, name: "name", status: "status", start: "start", end: "due", dependencies: null, templates: null },
  "workload.model": { person: "person", group: "department", tasks: { assignees: "assignees", bid: "bid", closed: ["fin", "omt"] }, bookings: null, hoursPerDay: 8 },
});
const projectTasks = await countRecords(pool, schema, { type: "task", filter: { field: "project", op: "is", value: { type: "project", id: 1 } } });

// The reader: a producer who sees every project and person, and the tasks of project 1 (a row condition).
const auth = new AuthService(pool);
const perms = new PermissionService(pool);
const producer = await auth.createUser({ login: "producer", name: "Producer", password: "producer-password" });
await perms.saveRole("producer", "Producer", [
  ...["project", "person", "sequence", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
  { entityType: "task", ops: ["view", "edit"], where: { field: "project", op: "is", value: { type: "project", id: 1 } } },
]);
await perms.assignRole("producer", { userId: producer.id });
const token = (await auth.login("producer", "producer-password"))!.token;
const app = buildApp({ checkDatabase: async () => {}, version: "bench", api: { pool, meta, auth, perms, secureCookies: false } });
await app.ready();

// Twelve widgets, one of each new display and the heavier groupings (ADR-0074). `due` stands for a "done on" date.
const count = [{ key: "m", op: "count" }];
const week = { field: "due", bucket: "week" };
const done = { key: "done", op: "percent", field: "status", values: ["fin", "apr"] };
const kpiWeek = { or: [0, -1].map((offset) => ({ field: "due", op: "in_calendar", value: { unit: "week", ...(offset ? { offset } : {}) } })) };
const widgets: Array<{ key: string; body: Record<string, unknown> }> = [
  { key: "kpi_open", body: { type: "task", filter: { field: "status", op: "in", value: ["wtg", "rdy", "ip", "rev"] }, aggregates: count } },
  { key: "kpi_bid_week", body: { type: "task", filter: kpiWeek, groupBy: [week], aggregates: [{ key: "m", op: "sum", field: "bid" }] } },
  { key: "bar_status", body: { type: "task", groupBy: ["status"], aggregates: count, order: "count", limit: 30 } },
  { key: "bar_step_status", body: { type: "task", groupBy: ["step", "status"], aggregates: count } },
  { key: "pie_step", body: { type: "task", groupBy: ["step"], aggregates: [{ key: "m", op: "sum", field: "bid" }], limit: 1000 } },
  { key: "line_due", body: { type: "task", groupBy: [week], aggregates: count } },
  { key: "line_due_step", body: { type: "task", groupBy: [week, "step"], aggregates: count } },
  { key: "pivot_step_status", body: { type: "task", groupBy: ["step", "status"], aggregates: [{ key: "m", op: "avg", field: "bid" }] } },
  { key: "burnup", body: { type: "task", groupBy: [week], aggregates: [...count, done] } },
  { key: "burndown", body: { type: "task", filter: { field: "step", op: "in", value: ["anim", "comp"] }, groupBy: [week], aggregates: [...count, done] } },
  { key: "bar_people", body: { type: "task", groupBy: ["assignees"], aggregates: count, order: "count", limit: 10 } },
  { key: "bar_seq_status", body: { type: "task", groupBy: ["entity:shot.sequence", "status"], aggregates: [{ key: "m", op: "max", field: "bid" }] } },
];
// PR 4 (ADR-0074): the same page with three widgets swapped for a saved view's grid (25 rows, a linked column), the
// workload heatmap (8 weeks from a week in the data) and a note (which reads nothing, so it is not sent).
// Owned by the producer (user 1), shared.
const view = await createView(pool, schema, adminAccess({ id: producer.id, login: "producer", name: "Bench", email: null, isAdmin: true, active: true, person: null, mustChangePassword: false, kind: "studio" as const, language: null }, schema), {
  entityType: "task",
  name: "Open tasks",
  shared: true,
  definition: { filter: { field: "status", op: "in", value: ["wtg", "rdy", "ip", "rev"] }, sort: [{ field: "due", dir: "asc" }], fields: ["name", "status", "bid", "due", "assignees"], columns: [{ key: "entity:shot.code", path: "entity:shot.code" }] },
});
const others: Array<{ key: string; read: string; body: Record<string, unknown> }> = [
  { key: "grid_view", read: "view", body: { view: view.id, limit: 25 } },
  { key: "workload", read: "workload", body: { from: "2026-05-04", weeks: 8 } },
];
const pr4 = [...widgets.filter((w) => !["pie_step", "burndown", "kpi_open"].includes(w.key)).map((w) => ({ ...w, read: "aggregate" })), ...others];
const readMany = async (list: Array<{ key: string; read?: string; body: Record<string, unknown> }> = widgets) => {
  const res = await app.inject({
    method: "POST",
    url: "/api/read-many",
    headers: { authorization: `Bearer ${token}` },
    payload: { project: 1, timeZone: "Europe/Berlin", requests: list.map((w) => ({ key: w.key, read: w.read ?? "aggregate", body: w.body })) },
  });
  if (res.statusCode !== 200) throw new Error(`read-many: ${res.statusCode} ${res.body}`);
  const results = (res.json() as { results: Record<string, { status: number; body: unknown }> }).results;
  for (const [k, r] of Object.entries(results)) if (r.status !== 200) throw new Error(`${k}: ${r.status} ${JSON.stringify(r.body)}`);
  return results;
};

let touched = 0;
/** One journaled change to a task of project 1, as an artist's status change would make (not timed). */
async function touch(): Promise<void> {
  const row = (await pool.query(`SELECT id, version, f_status FROM e_task WHERE project_id = 1 ORDER BY id LIMIT 1`)).rows[0];
  await applyBatch(pool, schema, null, [{ op: "update", type: "task", id: Number(row.id), version: Number(row.version), fields: { status: row.f_status === "ip" ? "rev" : "ip", name: `touched ${++touched}` } }]);
}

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

// The first load right after the server starts (nothing warmed in this process), measured once.
const t0 = performance.now();
await readMany();
const cold = performance.now() - t0;
console.log(`${"First load in a fresh server process (once)".padEnd(60)} ${cold.toFixed(1)} ms`);

const refreshTimes: number[] = [];
const rows: Array<[string, number | null, Summary]> = [];
const cases: Array<[string, number | null, () => Promise<unknown>]> = [
  ["Dashboard: 12 widgets, one read-many (first load)", 1000, () => readMany()],
  ["PR 4 page: 9 charts + saved view grid + workload heatmap + note (first load)", 1000, () => readMany(pr4)],
  ["Refresh after a task change (12 widgets read tasks; write not timed)", null, async () => {
    await touch();
    const t = performance.now();
    await readMany();
    refreshTimes.push(performance.now() - t);
  }],
  ["PR 4 page: refresh after a task change (write not timed)", null, async () => {
    await touch();
    const t = performance.now();
    await readMany(pr4);
    pr4Refresh.push(performance.now() - t);
  }],
];
const pr4Refresh: number[] = [];
for (const [name, budget, fn] of cases) {
  const s = await measure(fn);
  rows.push([name, budget, s]);
  console.log(`${name.padEnd(60)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
  if (name.startsWith("Refresh")) {
    const r = summarize(refreshTimes.slice(-RUNS));
    rows.push(["Refresh alone: the read-many after the change", 500, r]);
    console.log(`${"Refresh alone".padEnd(60)} p50 ${r.p50.toFixed(1)} ms  p95 ${r.p95.toFixed(1)} ms`);
  }
  if (name.startsWith("PR 4 page: refresh")) {
    const r = summarize(pr4Refresh.slice(-RUNS));
    rows.push(["PR 4 page: refresh alone, the read-many after the change", 500, r]);
    console.log(`${"PR 4 refresh alone".padEnd(60)} p50 ${r.p50.toFixed(1)} ms  p95 ${r.p95.toFixed(1)} ms`);
  }
}
// Each widget alone, to show where the time goes.
const single: Array<[string, Summary]> = [];
for (const w of [...widgets, ...others]) {
  const s = await measure(() => readMany([w]));
  single.push([w.key, s]);
  console.log(`${`  ${w.key}`.padEnd(60)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
}
await app.close();
await pool.end();

const version = (await (async () => {
  const p = createPool(url, 1);
  try {
    return (await p.query("SELECT version() AS v")).rows[0].v as string;
  } finally {
    await p.end();
  }
})()).split(",")[0];
const report = [
  `# Dashboard benchmark, ${new Date().toISOString().slice(0, 10)}`,
  "",
  "`tools/bench/src/dashboard.ts` (ADR-0074): the data of `facets.ts`; a 12-widget dashboard (KPI, KPI over this week and the last, bars, stacked bars, a pie of sums, a line, a line with series, a pivot of averages, burn-up, burn-down, people top 10, sequence by status) read in one `POST /api/read-many` through the HTTP routes, as a producer whose row condition keeps project 1's tasks. The server runs 4 reads at a time. The PR 4 page swaps the open-tasks KPI, the pie and the burn-down for a saved view's grid (25 rows of open tasks by due date with a linked shot code) and the workload heatmap (8 weeks, the project's people; no bookings in this data), plus a note that reads nothing.",
  "",
  `Dataset: ${projectTasks.toLocaleString("en")} tasks in the measured project (${(TASKS * 2).toLocaleString("en")} in all), ${PEOPLE} people, ${(SHOTS * 2).toLocaleString("en")} shots, ${SEQUENCES * 5} sequences. ${version}. ${RUNS} runs after ${WARMUP} warm-up runs, warm database cache, times include the Node.js server code and the routes. First load in a fresh server process: ${cold.toFixed(0)} ms (once).`,
  "",
  "| Request | p50 ms | p95 ms | max ms | Budget |",
  "|---|---|---|---|---|",
  ...rows.map(([name, budget, s]) => `| ${name} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${budget === null ? "none" : s.p95 <= budget ? `pass (${budget})` : `**fail** (${budget})`} |`),
  "",
  "Each widget alone (one read-many of one read):",
  "",
  "| Widget | p50 ms | p95 ms |",
  "|---|---|---|",
  ...single.map(([k, s]) => `| ${k} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} |`),
  "",
].join("\n");
if (OUT) await writeFile(OUT, report);
else console.log(`\n${report}`);
