// Query fields benchmark (ADR-0070): values on a page, filters and sorts by a query field, on 12,500 shots with
// 100,000 tasks in the measured project (200,000 in all), for an administrator and for a reader with a row condition.
// Usage: DATABASE_URL=... node src/query-fields.ts [--tasks 100000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL; everything measured goes through server code.

import { writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService, type LoadedSchema } from "../../../apps/server/src/meta/meta.ts";
import { queryRecords } from "../../../apps/server/src/data/query.ts";
import { facetCounts, runAggregates } from "../../../apps/server/src/data/aggregate.ts";
import { AuthService } from "../../../apps/server/src/auth/auth.ts";
import { PermissionService, type Access } from "../../../apps/server/src/auth/permissions.ts";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const TASKS = Number(arg("--tasks", "100000"));
const OUT = arg("--out", "");
const PEOPLE = 300;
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
  await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
  await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
  await meta.createEntityType(null, { key: "shot", label: "Shot" });
  await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
  await meta.createEntityType(null, { key: "task", label: "Task" });
  const f = (key: string, type: string, settings?: Record<string, unknown>) => meta.createField(null, "task", { key, label: key, type: type as never, filterable: true, ...(settings ? { settings } : {}) });
  await f("name", "text");
  await f("status", "status", { statusList: "task_status" });
  await f("step", "enum", { values: ["layout", "anim", "fx", "light", "comp"].map((k) => ({ key: k, label: k })) });
  await f("entity", "entity", { targets: ["shot"] });
  await f("assignees", "multi_entity", { targets: ["person"] });
  await f("bid", "number");
});

await step(`bulk load ${(TASKS * 2).toLocaleString("en")} tasks`, async () => {
  await pool.query("SELECT setseed(0.42)");
  await pool.query(`INSERT INTO e_project (id, data) SELECT i, jsonb_build_object('name', 'P' || i) FROM generate_series(1, 5) i`);
  await pool.query(`INSERT INTO e_person (id, data) SELECT i, jsonb_build_object('name', 'Person ' || i) FROM generate_series(1, ${PEOPLE}) i`);
  await pool.query(`INSERT INTO e_shot (id, project_id, f_code) SELECT i, CASE WHEN i <= ${SHOTS} THEN 1 ELSE 2 + (i % 4) END, 'sh' || lpad(i::text, 6, '0') FROM generate_series(1, ${SHOTS * 2}) i`);
  // Shots get 0 to 15 tasks (8 on average); about one shot in nine has none.
  await pool.query(`INSERT INTO e_task (id, project_id, created_at, updated_at, f_name, f_status, f_step, f_entity_id, f_assignees, f_bid)
    SELECT i, s.project_id, now() - (i || ' seconds')::interval, now(), 'task_' || i,
      (ARRAY['fin','fin','fin','apr','omt','hld','wtg','wtg','rdy','ip','ip','rev'])[1 + floor(random() * 12)::int],
      (ARRAY['layout','anim','anim','fx','light','comp','comp'])[1 + floor(random() * 7)::int], s.id,
      jsonb_build_array(jsonb_build_object('type', 'person', 'id', 1 + floor(random() * ${PEOPLE})::int)),
      round((random() * 10)::numeric, 1)
    FROM (SELECT i, CASE WHEN i <= ${TASKS} THEN 1 + floor(power(random(), 1.3) * ${SHOTS})::int ELSE ${SHOTS} + 1 + (i % ${SHOTS}) END AS shot_id FROM generate_series(1, ${TASKS * 2}) i) g
    JOIN e_shot s ON s.id = g.shot_id`);
  for (const t of ["project", "person", "shot", "task"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
await step("query fields via MetaService", async () => {
  const q = (key: string, query: Record<string, unknown>) => meta.createField(null, "shot", { key, label: key, settings: { query } } as never);
  await q("n_tasks", { type: "task", via: "entity", op: "count" });
  await q("bid_sum", { type: "task", via: "entity", op: "sum", field: "bid" });
  await q("anim_status", { type: "task", via: "entity", op: "latest", field: "status", filter: { field: "step", op: "is", value: "anim" } });
});
const schema: LoadedSchema = await meta.load();

// A reader who sees only tasks assigned to them: every value is computed under that condition.
const auth = new AuthService(pool);
const perms = new PermissionService(pool);
const user = await auth.createUser({ login: "artist", name: "Artist", person: { type: "person", id: 1 } });
await perms.saveRole("artist", "Artist", [
  ...["project", "person", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
  { entityType: "task", ops: ["view"], where: { field: "assignees", op: "contains", value: { me: true } } },
]);
await perms.assignRole("artist", { userId: user.id });
const artist: Access = await perms.accessFor(user, schema);
// A reader whose row condition keeps most tasks (a project's producer): the grouped pass reads them all.
const producerUser = await auth.createUser({ login: "producer", name: "Producer" });
await perms.saveRole("producer", "Producer", [
  ...["project", "person", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
  { entityType: "task", ops: ["view"], where: { field: "project", op: "is", value: { type: "project", id: 1 } } },
]);
await perms.assignRole("producer", { userId: producerUser.id });
const producer: Access = await perms.accessFor(producerUser, schema);

const WARMUP = 5;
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

const P1 = { field: "project", op: "is", value: { type: "project", id: 1 } };
const shots = (input: { filter?: unknown; sort?: Array<{ field: string; dir?: "asc" | "desc" }>; limit?: number }, access?: Access) =>
  queryRecords(pool, schema, { type: "shot", limit: 100, ...input }, access);
const withQ = (f: unknown) => ({ and: [P1, f] });
/** A narrow view: 20 shots by code, as a sequence or a cut would pick them. */
const TWENTY = Array.from({ length: 20 }, (_, i) => `sh${String(101 + i * 37).padStart(6, "0")}`);

// Query fields are computed for every read of the type, so "page of 100" is measured against the same page without them.
const plainSchema: LoadedSchema = { ...schema, types: new Map([...schema.types].map(([k, t]) => [k, k === "shot" ? { ...t, fields: new Map([...t.fields].filter(([, f]) => f.storage.kind !== "query")) } : t])) };

const cases: Array<[string, number | null, () => Promise<unknown>]> = [
  ["Page of 100 shots, no query fields (baseline)", null, () => queryRecords(pool, plainSchema, { type: "shot", filter: P1, sort: [{ field: "code" }], limit: 100 })],
  ["Page of 100 shots with 3 query fields", null, () => shots({ filter: P1, sort: [{ field: "code" }] })],
  ["Sort project shots by task count, first page", 150, () => shots({ filter: P1, sort: [{ field: "n_tasks", dir: "desc" }] })],
  ["Filter project shots: task count > 10", 150, () => shots({ filter: withQ({ field: "n_tasks", op: "gt", value: 10 }) })],
  ["Filter project shots: no tasks", 150, () => shots({ filter: withQ({ field: "n_tasks", op: "is", value: 0 }) })],
  ["Sort project shots by bid sum", 150, () => shots({ filter: P1, sort: [{ field: "bid_sum", dir: "desc" }] })],
  ["Filter project shots: latest anim task status is ip", 150, () => shots({ filter: withQ({ field: "anim_status", op: "is", value: "ip" }) })],
  ["Artist (row condition): sort by task count", 150, () => shots({ filter: P1, sort: [{ field: "n_tasks", dir: "desc" }] }, artist)],
  ["Artist (row condition): filter task count > 0", 150, () => shots({ filter: withQ({ field: "n_tasks", op: "gt", value: 0 }) }, artist)],
  ["Artist (row condition): sort by latest anim task status", 150, () => shots({ filter: P1, sort: [{ field: "anim_status" }] }, artist)],
  ["Artist (row condition): sort by bid sum", 150, () => shots({ filter: P1, sort: [{ field: "bid_sum", dir: "desc" }] }, artist)],
  ["Producer (project condition): sort by task count", 150, () => shots({ filter: P1, sort: [{ field: "n_tasks", dir: "desc" }] }, producer)],
  ["Producer (project condition): sort by bid sum", 150, () => shots({ filter: P1, sort: [{ field: "bid_sum", dir: "desc" }] }, producer)],
  // A narrow view under a broad condition: 20 shots, the grouped pass reads only their tasks.
  ["Producer (project condition): 20 shots sorted by task count", 150, () => shots({ filter: withQ({ field: "code", op: "in", value: TWENTY }), sort: [{ field: "n_tasks", dir: "desc" }] }, producer)],
  ["Artist (row condition): 20 shots sorted by task count", 150, () => shots({ filter: withQ({ field: "code", op: "in", value: TWENTY }), sort: [{ field: "n_tasks", dir: "desc" }] }, artist)],
  // Grouping and summaries over query fields (ADR-0070 amendment): the filter panel, the summary row, group by.
  ["Panel: shots by task count (section)", 150, () => facetCounts(pool, schema, { type: "shot", filter: P1, sections: [{ field: "n_tasks" }] })],
  ["Panel: shots by latest anim task status (section)", 150, () => facetCounts(pool, schema, { type: "shot", filter: P1, sections: [{ field: "anim_status" }] })],
  ["Panel: code section alone (baseline, no query field)", 150, () => facetCounts(pool, schema, { type: "shot", filter: P1, sections: [{ field: "code" }] })],
  ["Panel: default shot sections + task count", 150, () => facetCounts(pool, schema, { type: "shot", filter: P1, sections: [{ field: "code" }, { field: "n_tasks" }, { field: "bid_sum", bucket: { width: 10 } }] })],
  ["Panel: tasks by their shot's task count (100k tasks)", 150, () => facetCounts(pool, schema, { type: "task", filter: P1, sections: [{ field: "entity:shot.n_tasks" }] })],
  ["Summary row: sum of bid sum, average task count", 300, () => runAggregates(pool, schema, { type: "shot", queries: [{ filter: P1, aggregates: [{ op: "sum", field: "bid_sum" }, { op: "avg", field: "n_tasks" }] }] })],
  ["Group by task count, with bid sum per group", 300, () => runAggregates(pool, schema, { type: "shot", queries: [{ filter: P1, groupBy: [{ field: "n_tasks" }], aggregates: [{ op: "sum", field: "bid_sum" }] }] })],
  ["Artist: shots by task count (section)", 150, () => facetCounts(pool, schema, { type: "shot", filter: P1, sections: [{ field: "n_tasks" }] }, artist)],
  ["Artist: summary row, sum of bid sum", 300, () => runAggregates(pool, schema, { type: "shot", queries: [{ filter: P1, aggregates: [{ op: "sum", field: "bid_sum" }] }] }, artist)],
  ["Producer: shots by task count (section)", 150, () => facetCounts(pool, schema, { type: "shot", filter: P1, sections: [{ field: "n_tasks" }] }, producer)],
];

const rows: Array<[string, number | null, Summary]> = [];
for (const [name, budget, fn] of cases) {
  const s = await measure(fn);
  rows.push([name, budget, s]);
  console.log(`${name.padEnd(60)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
}
const version = String((await pool.query("SELECT version()")).rows[0].version).split(",")[0];
const report = `# Query fields benchmark, ${new Date().toISOString().slice(0, 10)}

\`tools/bench/src/query-fields.ts\`: schema and query fields through \`MetaService\`, data bulk-loaded with SQL, every measured call through \`queryRecords\` (ADR-0070).

Dataset: ${TASKS.toLocaleString("en")} tasks on ${SHOTS.toLocaleString("en")} shots in the measured project (${(TASKS * 2).toLocaleString("en")} tasks in all), ${PEOPLE} people. ${version}. ${RUNS} runs after ${WARMUP} warm-up runs, warm cache, times include the Node.js server code.

| Request | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
${rows.map(([n, b, s]) => `| ${n} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${b === null ? "none" : s.p95 <= b ? `pass (${b})` : `**fail** (${b})`} |`).join("\n")}
`;
if (OUT) await writeFile(OUT, report);
else console.log(`\n${report}`);
await pool.end();
