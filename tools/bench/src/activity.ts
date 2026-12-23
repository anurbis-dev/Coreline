// Activity feed benchmark (ADR-0079): what a record page's feed and a project feed cost on a journal of 1M events,
// with and without the feed rules.
// - A shot's feed with its tasks, versions and notes (ADR-0062), 40 events, as the record page asks for it; a hot shot
//   (many events under it) and an ordinary one; a page further back; a rule that matches rarely.
// - A project feed, 40 events, as the overview's activity widget asks for it.
// Held to the read budget (150 ms server-side, docs/ARCHITECTURE.md).
// Usage: DATABASE_URL=... node src/activity.ts [--events 1000000] [--reuse] [--out report.md]
// The target database is wiped unless --reuse is given (then the data of an earlier run is measured again, for
// example by the same script on another branch). Bulk events are loaded with SQL; everything measured goes through
// server code (`activity`).

import { writeFile } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { importSchema } from "../../../apps/server/src/meta/transfer.ts";
import { adminAccess } from "../../../apps/server/src/auth/permissions.ts";
import { applyBatch, type WriteOp } from "../../../apps/server/src/data/write.ts";
import { activity } from "../../../apps/server/src/data/activity.ts";
import { updateSettings } from "../../../apps/server/src/settings.ts";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const EVENTS = Number(arg("--events", "1000000"));
const REUSE = argv.includes("--reuse");
const OUT = arg("--out", "");
const SHOTS = 1000;
const TASKS_PER_SHOT = 10;
const VERSIONS_PER_SHOT = 2;
const RUNS = 30;

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const pool = createPool(url, 10);

async function step(label: string, fn: () => Promise<unknown>): Promise<void> {
  const t0 = performance.now();
  await fn();
  console.log(`${label.padEnd(44)} ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

const meta = new MetaService(pool);
if (!REUSE) {
  await step("reset database", async () => {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    const c = await pool.connect();
    try {
      await migrate(c);
    } finally {
      c.release();
    }
  });
  await step("starter schema", async () => {
    await meta.ensureBuiltins();
    await importSchema(pool, meta, null, JSON.parse(await readFile(new URL("../../../templates/production-schema.json", import.meta.url), "utf8")));
  });
  const schema = await meta.load();
  await step(`${SHOTS} shots, ${SHOTS * TASKS_PER_SHOT} tasks, ${SHOTS * VERSIONS_PER_SHOT} versions`, async () => {
    const p = await applyBatch(pool, schema, null, [{ op: "create", type: "project", fields: { name: "Big", code: "big" } }]);
    const project = { type: "project", id: p.records[0]!.id };
    for (let s0 = 0; s0 < SHOTS; s0 += 40) {
      const ops: WriteOp[] = [];
      for (let s = s0; s < Math.min(SHOTS, s0 + 40); s++) {
        const ref = `s${s}`;
        ops.push({ op: "create", type: "shot", ref, fields: { project, code: `sh${String(s).padStart(4, "0")}` } });
        for (let t = 0; t < TASKS_PER_SHOT; t++) ops.push({ op: "create", type: "task", fields: { project, name: `task ${t}`, entity: { type: "shot", ref } } });
        for (let v = 0; v < VERSIONS_PER_SHOT; v++) ops.push({ op: "create", type: "version", fields: { project, code: `sh${s}_v${v}`, entity: { type: "shot", ref } } });
      }
      await applyBatch(pool, schema, null, ops, undefined, { maxOps: 1000 });
    }
  });
  // Events spread over every record; the first shot is hot: a tenth of all events are about it or its tasks. Most are
  // date shifts (a third of them cascades), then bids, assignees, statuses, descriptions.
  await step(`bulk load ${EVENTS.toLocaleString("en")} events`, async () => {
    await pool.query("SELECT setseed(0.42)");
    const r = await pool.query("SELECT seq FROM journal_counter");
    const first = Number(r.rows[0].seq) + 1;
    await pool.query(
      `WITH a AS (
         SELECT array_agg(t ORDER BY t, i) AS t, array_agg(i ORDER BY t, i) AS i FROM (
           SELECT 'shot' AS t, id AS i FROM e_shot UNION ALL SELECT 'task', id FROM e_task UNION ALL SELECT 'version', id FROM e_version) x),
       h AS (
         SELECT array_agg(t ORDER BY t, i) AS t, array_agg(i ORDER BY t, i) AS i FROM (
           SELECT 'shot' AS t, id AS i FROM e_shot WHERE id = (SELECT min(id) FROM e_shot)
           UNION ALL SELECT 'task', id FROM e_task WHERE f_entity_id = (SELECT min(id) FROM e_shot)) y),
       g AS (SELECT i, random() AS kind, random() AS pick, random() AS which FROM generate_series(0, $2::bigint - 1) i),
       r AS (
         SELECT g.i, g.kind,
           CASE WHEN g.which < 0.1 THEN h.t[1 + floor(g.pick * cardinality(h.t))::int] ELSE a.t[1 + floor(g.pick * cardinality(a.t))::int] END AS entity_type,
           CASE WHEN g.which < 0.1 THEN h.i[1 + floor(g.pick * cardinality(h.i))::int] ELSE a.i[1 + floor(g.pick * cardinality(a.i))::int] END AS entity_id
         FROM g CROSS JOIN a CROSS JOIN h)
       INSERT INTO events (seq, tx_seq, created_at, actor_id, entity_type, entity_id, op, project_id, changes, source)
       SELECT $1::bigint + r.i, $1::bigint + r.i, now() - (($2::bigint - r.i) * interval '1 second'), NULL, r.entity_type, r.entity_id, 'update', $3::bigint,
         CASE WHEN r.entity_type = 'task' AND r.kind < 0.5 THEN '{"start":["2027-01-01","2027-01-02"],"due":["2027-01-05","2027-01-06"]}'::jsonb
              WHEN r.kind < 0.65 THEN '{"bid":[1,2]}'::jsonb
              WHEN r.kind < 0.8 THEN '{"assignees":[[],[]]}'::jsonb
              WHEN r.kind < 0.9 THEN '{"status":["wtg","ip"]}'::jsonb
              ELSE '{"description":["a","b"]}'::jsonb END,
         CASE WHEN r.entity_type = 'task' AND r.kind < 0.17 THEN 'cascade' END
       FROM r`,
      [first, EVENTS, (await pool.query("SELECT min(project_id) AS p FROM e_shot")).rows[0].p],
    );
    await pool.query("UPDATE journal_counter SET seq = $1", [first + EVENTS - 1]);
    await pool.query("VACUUM ANALYZE events");
  });
}

const schema = await meta.load();
const access = adminAccess({ id: 1, login: "admin", name: "Admin" } as never, schema);
const shots = await pool.query("SELECT min(id) AS hot, max(id) AS plain, min(project_id) AS project FROM e_shot");
const hot = Number(shots.rows[0].hot);
const plain = Number(shots.rows[0].plain);
const project = Number(shots.rows[0].project);
const total = Number((await pool.query("SELECT count(*) AS c FROM events")).rows[0].c);
console.log(`journal: ${total.toLocaleString("en")} events`);

// The starter's shot rule (ADR-0079), and a rare one: only the shot's own description changes.
const starter = { notes: true, lifecycle: true, statuses: true, fields: "all", cascades: false, related: { task: { lifecycle: true, statuses: true, fields: ["assignees"] }, version: { lifecycle: true, statuses: true } } };
const rare = { notes: false, lifecycle: false, statuses: false, fields: ["description"], related: {} };
const ruled = (rule: unknown) => updateSettings(pool, null, { "activity.feeds": { types: { shot: rule }, projects: {} } }).catch(() => null);

async function measure(fn: () => Promise<{ events: unknown[]; nextBefore: number | null }>): Promise<Summary & { events: number }> {
  let events = 0;
  for (let i = 0; i < 3; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    const r = await fn();
    times.push(performance.now() - t0);
    events = r.events.length;
  }
  return { ...summarize(times), events };
}

const rows: Array<[string, Summary & { events: number }]> = [];
const run = async (label: string, input: Parameters<typeof activity>[2]) => {
  const s = await measure(() => activity(pool, access, input));
  rows.push([label, s]);
  console.log(`${label.padEnd(56)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms  (${s.events} events)`);
};

const record = (id: number) => ({ type: "shot", id, related: true, limit: 40 });
await run("hot shot feed, no rules", record(hot));
await run("ordinary shot feed, no rules", record(plain));
await run("project feed, no rules", { project, limit: 40 });
const page2 = (await activity(pool, access, record(hot))).nextBefore;
if (page2) await run("hot shot feed, page 2, no rules", { ...record(hot), before: page2 });
await ruled(starter);
await run("hot shot feed, starter rule", { ...record(hot), feed: true });
await run("ordinary shot feed, starter rule", { ...record(plain), feed: true });
await run("hot shot feed, starter rule, statuses only", { ...record(hot), feed: true, show: "statuses" });
await run("project feed, default rules", { project, limit: 40, feed: true });
await ruled(rare);
await run("hot shot feed, rare rule", { ...record(hot), feed: true });
await ruled(null);

const report = [
  `# Activity feed benchmark (ADR-0079)`,
  "",
  `Journal: ${total.toLocaleString("en")} events; ${SHOTS} shots with ${TASKS_PER_SHOT} tasks and ${VERSIONS_PER_SHOT} versions each; a tenth of the events under one hot shot. ${RUNS} runs each.`,
  "",
  "| Read | p50 ms | p95 ms | events |",
  "|---|---|---|---|",
  ...rows.map(([l, s]) => `| ${l} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.events} |`),
  "",
].join("\n");
if (OUT) await writeFile(OUT, report);
await pool.end();
