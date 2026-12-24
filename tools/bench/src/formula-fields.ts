// Formula fields benchmark (ADR-0093): values on a page, filters, sorts and group counts by formula fields, on
// 100,000 tasks over 12,500 shots in the measured project (200,000 in all), for an administrator and for a reader with
// a row condition. Usage: DATABASE_URL=... node src/formula-fields.ts [--tasks 100000] [--out report.md]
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
  const f = (key: string, type: string, settings?: Record<string, unknown>, filterable = true) => meta.createField(null, "task", { key, label: key, type: type as never, filterable, ...(settings ? { settings } : {}) });
  await f("name", "text");
  await f("status", "status", { statusList: "task_status" });
  await f("entity", "entity", { targets: ["shot"] });
  await f("assignees", "multi_entity", { targets: ["person"] });
  await f("bid", "number");
  await f("spent", "number");
  await f("due", "date");
  // The same operands in JSONB, for the formula over non-column fields (reported, no budget).
  await f("bid_j", "number", undefined, false);
  await f("spent_j", "number", undefined, false);
});

await step(`bulk load ${(TASKS * 2).toLocaleString("en")} tasks`, async () => {
  await pool.query("SELECT setseed(0.42)");
  await pool.query(`INSERT INTO e_project (id, data) SELECT i, jsonb_build_object('name', 'P' || i) FROM generate_series(1, 5) i`);
  await pool.query(`INSERT INTO e_person (id, data) SELECT i, jsonb_build_object('name', 'Person ' || i) FROM generate_series(1, ${PEOPLE}) i`);
  await pool.query(`INSERT INTO e_shot (id, project_id, f_code) SELECT i, CASE WHEN i <= ${SHOTS} THEN 1 ELSE 2 + (i % 4) END, 'sh' || lpad(i::text, 6, '0') FROM generate_series(1, ${SHOTS * 2}) i`);
  await pool.query(`INSERT INTO e_task (id, project_id, created_at, updated_at, f_name, f_status, f_entity_id, f_assignees, f_bid, f_spent, f_due, data)
    SELECT i, s.project_id, now() - (i || ' seconds')::interval, now(), 'task_' || i,
      (ARRAY['fin','fin','fin','apr','omt','hld','wtg','wtg','rdy','ip','ip','rev'])[1 + floor(random() * 12)::int], s.id,
      jsonb_build_array(jsonb_build_object('type', 'person', 'id', 1 + floor(random() * ${PEOPLE})::int)),
      b, sp, DATE '2026-06-01' + floor(random() * 365)::int, jsonb_build_object('bid_j', b, 'spent_j', sp)
    FROM (SELECT i, round((random() * 10)::numeric, 1) AS b, CASE WHEN random() < 0.2 THEN NULL ELSE round((random() * 12)::numeric, 2) END AS sp,
            CASE WHEN i <= ${TASKS} THEN 1 + floor(random() * ${SHOTS})::int ELSE ${SHOTS} + 1 + (i % ${SHOTS}) END AS shot_id
          FROM generate_series(1, ${TASKS * 2}) i) g
    JOIN e_shot s ON s.id = g.shot_id`);
  for (const t of ["project", "person", "shot", "task"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
await step("formula fields via MetaService", async () => {
  const formula = (type: string, key: string, source: string) => meta.createField(null, type, { key, label: key, settings: { formula: source } } as never);
  // Five row-local formulas over column-stored fields.
  await formula("task", "remaining", "bid - coalesce(spent, 0)");
  await formula("task", "over", "spent > bid");
  await formula("task", "ratio", "round(spent / bid * 100, 1)");
  await formula("task", "label", 'name & " (" & status & ")"');
  await formula("task", "size", 'if(bid >= 5, "big", "small")');
  // Over JSONB fields, through a link, and over a query field.
  await formula("task", "remaining_j", "bid_j - coalesce(spent_j, 0)");
  await formula("task", "shot_code", "entity.code");
  await meta.createField(null, "shot", { key: "n_tasks", label: "n_tasks", settings: { query: { type: "task", via: "entity", op: "count" } } } as never);
  await formula("shot", "busy", "n_tasks * 2");
});
const schema: LoadedSchema = await meta.load();

const auth = new AuthService(pool);
const perms = new PermissionService(pool);
const user = await auth.createUser({ login: "artist", name: "Artist", person: { type: "person", id: 1 } });
await perms.saveRole("artist", "Artist", [
  ...["project", "person", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
  { entityType: "task", ops: ["view"], where: { field: "assignees", op: "contains", value: { me: true } } },
]);
await perms.assignRole("artist", { userId: user.id });

const producerUser = await auth.createUser({ login: "producer", name: "Producer" });
await perms.saveRole("producer", "Producer", [
  ...["project", "person", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
  { entityType: "task", ops: ["view"], where: { field: "project", op: "is", value: { type: "project", id: 1 } } },
]);
await perms.assignRole("producer", { userId: producerUser.id });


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
const tasks = (input: { filter?: unknown; sort?: Array<{ field: string; dir?: "asc" | "desc" }>; limit?: number }, access?: Access, from: LoadedSchema = schema) =>
  queryRecords(pool, from, { type: "task", limit: 100, ...input }, access);
const withF = (f: unknown) => ({ and: [P1, f] });
/** A schema without some of the task's formula fields, so a page reads only the others. */
const without = (from: LoadedSchema, keep: (key: string) => boolean): LoadedSchema => ({
  ...from,
  types: new Map([...from.types].map(([k, t]) => [k, k === "task" ? { ...t, fields: new Map([...t.fields].filter(([key, f]) => f.storage.kind !== "formula" || keep(key))) } : t])),
});
const LOCAL = ["remaining", "over", "ratio", "label", "size"];
const plain = without(schema, () => false);
const fiveLocal = without(schema, (k) => LOCAL.includes(k));
const only = (key: string) => without(schema, (k) => k === key);
// Readers see the same narrowed schema (access is cached per schema version, so it is narrowed here, not recompiled).
const artist: Access = await perms.accessFor(user, schema);
const producer: Access = await perms.accessFor(producerUser, schema);
const narrowed = (a: Access, keep: (key: string) => boolean): Access => ({ ...a, schema: without(a.schema, keep) });
const artistPlain = narrowed(artist, () => false);
const artistLocal = narrowed(artist, (k) => LOCAL.includes(k));
const producerLocal = narrowed(producer, (k) => LOCAL.includes(k));

const cases: Array<[string, number | null, () => Promise<unknown>]> = [
  ["Page of 100 tasks, no formula fields (baseline)", null, () => tasks({ filter: P1, sort: [{ field: "name" }] }, undefined, plain)],
  ["Page of 100 tasks with 5 row-local formulas", null, () => tasks({ filter: P1, sort: [{ field: "name" }] }, undefined, fiveLocal)],
  ["Page of 100 tasks with every formula (7, one through a link)", null, () => tasks({ filter: P1, sort: [{ field: "name" }] })],
  ["Artist page of 100 tasks, no formula fields (baseline)", null, () => tasks({ filter: P1, sort: [{ field: "name" }] }, artistPlain, plain)],
  ["Artist page of 100 tasks with 5 row-local formulas", null, () => tasks({ filter: P1, sort: [{ field: "name" }] }, artistLocal, fiveLocal)],
  ["Filter project tasks: remaining > 5 (first page)", 150, () => tasks({ filter: withF({ field: "remaining", op: "gt", value: 5 }) }, undefined, fiveLocal)],
  ["Filter project tasks: over is true (first page)", 150, () => tasks({ filter: withF({ field: "over", op: "is", value: true }) }, undefined, fiveLocal)],
  ["Filter project tasks: remaining < -10 (few rows: reads every row)", 150, () => tasks({ filter: withF({ field: "remaining", op: "lt", value: -10 }) }, undefined, fiveLocal)],
  // The same read sorted by a stored field without an index: what any whole-type sort costs, formula or not.
  ["Sort project tasks by bid_j (stored in JSONB, no index; baseline)", null, () => tasks({ filter: P1, sort: [{ field: "bid_j", dir: "desc" }] }, undefined, plain)],
  ["Sort project tasks by remaining (first page)", 150, () => tasks({ filter: P1, sort: [{ field: "remaining", dir: "desc" }] }, undefined, fiveLocal)],
  ["Sort project tasks by ratio (first page)", 150, () => tasks({ filter: P1, sort: [{ field: "ratio" }] }, undefined, fiveLocal)],
  ["Sort project tasks by label (text, first page)", 150, () => tasks({ filter: P1, sort: [{ field: "label" }] }, undefined, fiveLocal)],
  ["Producer (project condition): sort by remaining", 150, () => tasks({ filter: P1, sort: [{ field: "remaining", dir: "desc" }] }, producerLocal, fiveLocal)],
  ["Artist (row condition): sort by remaining", 150, () => tasks({ filter: P1, sort: [{ field: "remaining", dir: "desc" }] }, artistLocal, fiveLocal)],
  ["Panel: project tasks by over (section)", 150, () => facetCounts(pool, fiveLocal, { type: "task", filter: P1, sections: [{ field: "over" }] })],
  ["Summary row: sum of remaining", 150, () => runAggregates(pool, fiveLocal, { type: "task", queries: [{ filter: P1, aggregates: [{ op: "sum", field: "remaining" }] }] })],
  ["Group by size, sum of remaining", 150, () => runAggregates(pool, fiveLocal, { type: "task", queries: [{ filter: P1, groupBy: [{ field: "size" }], aggregates: [{ op: "sum", field: "remaining" }] }] })],
  ["JSONB operands: sort project tasks by remaining_j", null, () => tasks({ filter: P1, sort: [{ field: "remaining_j", dir: "desc" }] }, undefined, only("remaining_j"))],
  ["Through a link: sort project tasks by shot_code", null, () => tasks({ filter: P1, sort: [{ field: "shot_code" }] }, undefined, only("shot_code"))],
  ["Query field alone: sort project shots by n_tasks (baseline)", null, () => queryRecords(pool, schema, { type: "shot", filter: P1, sort: [{ field: "n_tasks", dir: "desc" }], limit: 100 })],
  ["Formula over a query field: sort project shots by busy", 150, () => queryRecords(pool, schema, { type: "shot", filter: P1, sort: [{ field: "busy", dir: "desc" }], limit: 100 })],
];

const rows: Array<[string, number | null, Summary]> = [];
for (const [name, budget, fn] of cases) {
  const s = await measure(fn);
  rows.push([name, budget, s]);
  console.log(`${name.padEnd(64)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
}
const p50 = (name: string) => rows.find(([n]) => n === name)![2].p50;
const added = p50("Page of 100 tasks with 5 row-local formulas") - p50("Page of 100 tasks, no formula fields (baseline)");
const addedArtist = p50("Artist page of 100 tasks with 5 row-local formulas") - p50("Artist page of 100 tasks, no formula fields (baseline)");
const version = String((await pool.query("SELECT version()")).rows[0].version).split(",")[0];
const report = `# Formula fields benchmark, ${new Date().toISOString().slice(0, 10)}

\`tools/bench/src/formula-fields.ts\`: schema and formula fields through \`MetaService\`, data bulk-loaded with SQL, every measured call through \`queryRecords\`, \`facetCounts\` or \`runAggregates\` (ADR-0093).

Dataset: ${TASKS.toLocaleString("en")} tasks on ${SHOTS.toLocaleString("en")} shots in the measured project (${(TASKS * 2).toLocaleString("en")} tasks in all), ${PEOPLE} people. ${version}. ${RUNS} runs after ${WARMUP} warm-up runs, warm cache, times include the Node.js server code.

Page of 100 rows with five row-local formulas: **+${added.toFixed(2)} ms** p50 over the same page without them (administrator), **+${addedArtist.toFixed(2)} ms** for a reader with a row condition. Budget: under +5 ms (${added < 5 && addedArtist < 5 ? "pass" : "**fail**"}).

| Request | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
${rows.map(([n, b, s]) => `| ${n} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${b === null ? "none" : s.p95 <= b ? `pass (${b})` : `**fail** (${b})`} |`).join("\n")}
`;
if (OUT) await writeFile(OUT, report);
else console.log(`\n${report}`);
await pool.end();
