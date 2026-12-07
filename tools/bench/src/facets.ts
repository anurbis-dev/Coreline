// Facet counts and aggregates benchmark (ADR-0048): the filter panel's sections and column summaries through the
// server's aggregation engine, on a project of 100k tasks (the budgets in docs/plans/shotgrid-parity.md, F1 and F3).
// Usage: DATABASE_URL=... node src/facets.ts [--tasks 100000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL; everything measured goes through server code.

import { writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService, type LoadedSchema } from "../../../apps/server/src/meta/meta.ts";
import { facetCounts, runAggregates, type FacetSection } from "../../../apps/server/src/data/aggregate.ts";
import { CountsCache } from "../../../apps/server/src/data/counts-cache.ts";
import { applyBatch } from "../../../apps/server/src/data/write.ts";
import { countRecords } from "../../../apps/server/src/data/query.ts";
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
  await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
  await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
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
  await f("started_at", "datetime");
  await f("bid", "number");
  // The same values in JSONB, for comparison with fields that are not fast filters.
  await f("j_status", "status", { statusList: "task_status" }, false);
  await f("j_bid", "number", undefined, false);
});

await step(`bulk load ${(TASKS * 2).toLocaleString("en")} tasks`, async () => {
  await pool.query("SELECT setseed(0.42)");
  await pool.query(`INSERT INTO e_project (id, data) SELECT i, jsonb_build_object('name', 'P' || i) FROM generate_series(1, 5) i`);
  await pool.query(`INSERT INTO e_person (id, data) SELECT i, jsonb_build_object('name', 'Person ' || i) FROM generate_series(1, ${PEOPLE}) i`);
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
  for (const t of ["project", "person", "sequence", "shot", "task"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
const schema: LoadedSchema = await meta.load();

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
const projectTasks = await countRecords(pool, schema, { type: "task", filter: P1 });
const ten: FacetSection[] = [
  { field: "status" },
  { field: "step" },
  { field: "assignees", order: "count", limit: 50 },
  { field: "tags" },
  { field: "entity:shot.sequence" },
  { field: "entity:shot.sequence.code" },
  { field: "due", bucket: "week" },
  { field: "started_at", bucket: "month" },
  { field: "bid", bucket: { width: 1 } },
  { field: "entity", order: "count", limit: 50 },
];
const ticked: FacetSection[] = ten.map((s) =>
  s.field === "status"
    ? { ...s, selection: { field: "status", op: "in", value: ["ip", "rev"] } }
    : s.field === "step"
      ? { ...s, selection: { field: "step", op: "in", value: ["anim"] } }
      : s.field === "tags"
        ? { ...s, selection: { field: "tags", op: "contains_any", value: ["urgent"] } }
        : s,
);
const summaries = [
  { op: "count" as const },
  { op: "sum" as const, field: "bid" },
  { op: "earliest" as const, field: "due" },
  { op: "latest" as const, field: "due" },
  { op: "breakdown" as const, field: "status" },
  { op: "percent" as const, field: "status", values: ["fin", "apr"] },
];
// The panel's default sections (status, step / links, people, tags), as the plan ranks them.
const defaults: FacetSection[] = [{ field: "status" }, { field: "step" }, { field: "assignees", order: "count", limit: 50 }, { field: "tags" }, { field: "entity:shot.sequence" }, { field: "entity", order: "count", limit: 50 }];
const cache = new CountsCache(pool);
const tickStatus = defaults.map((s) => (s.field === "status" ? { ...s, selection: { field: "status", op: "in", value: ["ip", "rev"] } } : s));
/** Time of the tick alone in the "ticked after it loaded" case (the case's own time includes the first load). */
const tickTimes: number[] = [];
/** Time of the panel alone after a change to a type it does not depend on (the write is not timed). */
const refreshTimes: number[] = [];
let touched = 0;
/** One journaled change to a record of a type, as an artist's edit would make. */
async function touch(type: string): Promise<void> {
  const row = (await pool.query(`SELECT id, version FROM "e_${type}" ORDER BY id LIMIT 1`)).rows[0];
  await applyBatch(pool, schema, null, [{ op: "update", type, id: Number(row.id), version: Number(row.version), fields: { name: `touched ${++touched}` } }]);
}
const cases: Array<[string, number | null, () => Promise<unknown>]> = [
  ["Default panel: 6 sections, none ticked", 150, () => facetCounts(pool, schema, { type: "task", filter: P1, sections: defaults })],
  ["Default panel: 6 sections, status and tags ticked", 150, () =>
    facetCounts(pool, schema, {
      type: "task",
      filter: P1,
      sections: defaults.map((s) => (s.field === "status" ? { ...s, selection: { field: "status", op: "in", value: ["ip", "rev"] } } : s.field === "tags" ? { ...s, selection: { field: "tags", op: "contains_any", value: ["urgent"] } } : s)),
    })],
  ["10 sections, none ticked", 150, () => facetCounts(pool, schema, { type: "task", filter: P1, sections: ten })],
  ["10 sections, 3 ticked (status, step, tags)", 150, () => facetCounts(pool, schema, { type: "task", filter: P1, sections: ticked })],
  ["1 section: status", 150, () => facetCounts(pool, schema, { type: "task", filter: P1, sections: [{ field: "status" }] })],
  ["1 section: assignees (multi link, top 50)", 150, () => facetCounts(pool, schema, { type: "task", filter: P1, sections: [{ field: "assignees", order: "count", limit: 50 }] })],
  ["1 section: Link > Shot > Sequence > Code", 150, () => facetCounts(pool, schema, { type: "task", filter: P1, sections: [{ field: "entity:shot.sequence.code" }] })],
  ["Summaries, grouped by step", 300, () => runAggregates(pool, schema, { type: "task", queries: [{ filter: P1, groupBy: [{ field: "step" }], aggregates: summaries }] })],
  ["Summaries, grouped by step and status", 300, () => runAggregates(pool, schema, { type: "task", queries: [{ filter: P1, groupBy: [{ field: "step" }, { field: "status" }], aggregates: summaries }] })],
  ["Summaries, no grouping", 300, () => runAggregates(pool, schema, { type: "task", queries: [{ filter: P1, aggregates: summaries }] })],
  ["JSONB fields: status section + bid sum by status (no budget)", null, () =>
    Promise.all([
      facetCounts(pool, schema, { type: "task", filter: P1, sections: [{ field: "j_status" }] }),
      runAggregates(pool, schema, { type: "task", queries: [{ filter: P1, groupBy: [{ field: "j_status" }], aggregates: [{ op: "sum", field: "j_bid" }] }] }),
    ])],
  // The counts cache (ADR-0048): the route keeps one per server; each case here starts from its own state.
  ["Cache: default panel, cold (nothing cached yet)", 150, async () => {
    cache.clear();
    await facetCounts(pool, schema, { type: "task", filter: P1, sections: defaults }, undefined, undefined, cache);
  }],
  ["Cache: default panel opened again (nothing changed)", 150, () => facetCounts(pool, schema, { type: "task", filter: P1, sections: defaults }, undefined, undefined, cache)],
  ["Cache: default panel loaded, then status ticked (two requests)", null, async () => {
    cache.clear();
    await facetCounts(pool, schema, { type: "task", filter: P1, sections: defaults }, undefined, undefined, cache);
    const t = performance.now();
    await facetCounts(pool, schema, { type: "task", filter: P1, sections: tickStatus }, undefined, undefined, cache);
    tickTimes.push(performance.now() - t);
  }],
  ["Cache: a person changed, then the default panel (two steps)", null, async () => {
    await touch("person");
    const t = performance.now();
    await facetCounts(pool, schema, { type: "task", filter: P1, sections: defaults }, undefined, undefined, cache);
    refreshTimes.push(performance.now() - t);
  }],
];
const rows: Array<[string, number | null, Summary]> = [];
for (const [name, budget, fn] of cases) {
  const s = await measure(fn);
  rows.push([name, budget, s]);
  console.log(`${name.padEnd(60)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
  if (name.startsWith("Cache: default panel loaded, then status ticked")) {
    const tick = summarize(tickTimes.slice(-RUNS));
    rows.push(["Cache: the status tick alone (status from the cache, 5 sections counted)", 150, tick]);
    console.log(`${"Cache: the status tick alone".padEnd(60)} p50 ${tick.p50.toFixed(1)} ms  p95 ${tick.p95.toFixed(1)} ms`);
  }
  if (name.startsWith("Cache: a person changed")) {
    const refresh = summarize(refreshTimes.slice(-RUNS));
    rows.push(["Cache: the panel alone after a change to a person (not a dependency)", 150, refresh]);
    console.log(`${"Cache: panel after an unrelated change".padEnd(60)} p50 ${refresh.p50.toFixed(1)} ms  p95 ${refresh.p95.toFixed(1)} ms`);
  }
}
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
  `# Facets and aggregates benchmark, ${new Date().toISOString().slice(0, 10)}`,
  "",
  "`tools/bench/src/facets.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through the server's aggregation engine (`facetCounts`, `runAggregates`, ADR-0048). Fast-filter fields are real columns (ADR-0001); `j_*` fields are the same values in JSONB.",
  "",
  `Dataset: ${projectTasks.toLocaleString("en")} tasks in the measured project (${(TASKS * 2).toLocaleString("en")} in all), ${PEOPLE} people, ${(SHOTS * 2).toLocaleString("en")} shots, ${SEQUENCES * 5} sequences. ${version}. ${RUNS} runs after ${WARMUP} warm-up runs, warm cache, times include the Node.js server code.`,
  "",
  "| Request | p50 ms | p95 ms | max ms | Budget |",
  "|---|---|---|---|---|",
  ...rows.map(([name, budget, s]) => `| ${name} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${budget === null ? "none" : s.p95 <= budget ? `pass (${budget})` : `**fail** (${budget})`} |`),
  "",
].join("\n");
if (OUT) await writeFile(OUT, report);
else console.log(`\n${report}`);
