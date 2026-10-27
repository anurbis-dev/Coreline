// Test data generator: fills a database with a production-like dataset (default 10M records, 500 people).
// Usage: DATABASE_URL=... node src/generate.ts [--scale 1.0]
// Rows are produced inside PostgreSQL with generate_series, so 10M records take minutes, not hours.

import pg from "pg";
import { ENTITY_TYPES, EVENTS_DDL, FILTERABLE, entityTableDdl, filterableIndexDdl, systemIndexDdl, tableName } from "./schema.ts";
import { datasetCounts, parseScale } from "./config.ts";

const counts = datasetCounts(parseScale(process.argv.slice(2)));
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

async function step(label: string, sql: string): Promise<void> {
  const t0 = performance.now();
  await client.query(sql);
  console.log(`${label.padEnd(40)} ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

// Weighted pick from a fixed list, driven by one random() value r in [0, 1).
function pick(r: string, values: Array<[string, number]>): string {
  const total = values.reduce((s, [, w]) => s + w, 0);
  let acc = 0;
  const branches = values.map(([v, w]) => {
    acc += w / total;
    return `WHEN ${r} < ${acc.toFixed(4)} THEN '${v}'`;
  });
  return `(CASE ${branches.join(" ")} ELSE '${values[values.length - 1]![0]}' END)`;
}

// Projects are skewed: low ids are large, so benchmarks can target the worst case (project 1).
const skewedProject = `(1 + floor(power(random(), 2) * ${counts.project}))::bigint`;
const randomDate = (from: string, days: number) => `to_char(date '${from}' + floor(random() * ${days})::int, 'YYYY-MM-DD')`;
const words = `(ARRAY['hero','crowd','fx','bg','lookdev','fight','chase','rain','city','forest','night','sky'])`;
const word = `${words}[1 + floor(random() * 12)::int]`;

const TASK_STATUS: Array<[string, number]> = [["fin", 55], ["apr", 10], ["omt", 5], ["hld", 5], ["wtg", 10], ["rdy", 5], ["ip", 6], ["rev", 4]];
const SHOT_STATUS: Array<[string, number]> = [["fin", 60], ["ip", 20], ["wtg", 15], ["omt", 5]];
const STEPS: Array<[string, number]> = [["layout", 1], ["anim", 2], ["fx", 1], ["light", 1], ["comp", 2], ["model", 1], ["rig", 1], ["surf", 1]];

await client.query("SELECT setseed(0.42)");
await step("extensions", "CREATE EXTENSION IF NOT EXISTS pg_trgm");
await step("drop old tables", `DROP TABLE IF EXISTS events, ${ENTITY_TYPES.map(tableName).join(", ")}`);
for (const type of ENTITY_TYPES) await client.query(entityTableDdl(type));
await client.query(EVENTS_DDL);

await step(`project x${counts.project}`, `
  INSERT INTO e_project (id, project_id, data)
  SELECT i, i, jsonb_build_object('name', 'Project ' || i, 'code', 'P' || i, 'status', 'active')
  FROM generate_series(1, ${counts.project}) i`);

await step(`person x${counts.person}`, `
  INSERT INTO e_person (id, data)
  SELECT i, jsonb_build_object('name', 'Person ' || i, 'login', 'user' || i, 'department', ${word})
  FROM generate_series(1, ${counts.person}) i`);

await step(`asset x${counts.asset}`, `
  INSERT INTO e_asset (id, project_id, data)
  SELECT i, ${skewedProject}, jsonb_build_object(
    'code', 'asset_' || i, 'asset_type', ${pick("random()", [["char", 3], ["prop", 5], ["env", 2]])},
    'status', ${pick("random()", SHOT_STATUS)}, 'description', md5(i::text))
  FROM generate_series(1, ${counts.asset}) i`);

await step(`shot x${counts.shot}`, `
  INSERT INTO e_shot (id, project_id, data)
  SELECT i, ${skewedProject}, jsonb_build_object(
    'code', 'sh' || lpad(i::text, 7, '0'), 'sequence', 'sq' || lpad((i % 400)::text, 3, '0'),
    'status', ${pick("random()", SHOT_STATUS)},
    'cut_in', 1001, 'cut_out', 1001 + floor(random() * 200)::int, 'description', ${word} || ' ' || ${word})
  FROM generate_series(1, ${counts.shot}) i`);

// Tasks link to a shot; their project is the shot's project, so link filters stay consistent.
const taskChunk = 1_000_000;
for (let start = 1; start <= counts.task; start += taskChunk) {
  const end = Math.min(counts.task, start + taskChunk - 1);
  await step(`task ${start}..${end}`, `
    INSERT INTO e_task (id, project_id, created_at, updated_at, data)
    SELECT i, s.project_id, ts, ts + random() * interval '60 days', jsonb_build_object(
      'name', ${word} || '_' || ${word} || '_' || i,
      'status', ${pick("random()", TASK_STATUS)},
      'step', ${pick("random()", STEPS)},
      'entity', jsonb_build_object('type', 'shot', 'id', s.id),
      'assignees', jsonb_build_array(1 + floor(random() * ${counts.person})::int),
      'due_date', ${randomDate("2024-01-01", 1000)},
      'bid_days', round((random() * 10)::numeric, 1),
      'priority', floor(random() * 5)::int,
      'description', md5(i::text) || ' ' || ${word})
    FROM (SELECT i, 1 + (i::bigint * 7919) % ${counts.shot} AS shot_id,
                 timestamptz '2024-01-01' + random() * interval '1000 days' AS ts
          FROM generate_series(${start}, ${end}) i) g
    JOIN e_shot s ON s.id = g.shot_id`);
}

await step(`version x${counts.version}`, `
  INSERT INTO e_version (id, project_id, data)
  SELECT i, t.project_id, jsonb_build_object(
    'code', 'v' || i, 'status', ${pick("random()", [["apr", 3], ["rev", 2], ["rej", 2], ["pend", 1]])},
    'task', jsonb_build_object('type', 'task', 'id', t.id),
    'created_by', 1 + floor(random() * ${counts.person})::int, 'description', md5(i::text))
  FROM (SELECT i, 1 + (i::bigint * 104729) % ${counts.task} AS task_id FROM generate_series(1, ${counts.version}) i) g
  JOIN e_task t ON t.id = g.task_id`);

await step(`note x${counts.note}`, `
  INSERT INTO e_note (id, project_id, data)
  SELECT i, t.project_id, jsonb_build_object(
    'subject', ${word} || ' feedback', 'body', repeat(md5(i::text), 3),
    'task', jsonb_build_object('type', 'task', 'id', t.id), 'author', 1 + floor(random() * ${counts.person})::int)
  FROM (SELECT i, 1 + (i::bigint * 15485863) % ${counts.task} AS task_id FROM generate_series(1, ${counts.note}) i) g
  JOIN e_task t ON t.id = g.task_id`);

await step(`events x${counts.events}`, `
  INSERT INTO events (created_at, actor_id, entity_type, entity_id, op, project_id, changes)
  SELECT timestamptz '2024-01-01' + i * interval '10 seconds', 1 + floor(random() * ${counts.person})::int,
         'task', 1 + floor(random() * ${counts.task})::bigint, 'update', ${skewedProject},
         jsonb_build_object('status', jsonb_build_array('ip', 'rev'))
  FROM generate_series(1, ${counts.events}) i`);

for (const type of ENTITY_TYPES) {
  await client.query(`SELECT setval(pg_get_serial_sequence('${tableName(type)}', 'id'), (SELECT max(id) FROM ${tableName(type)}))`);
  await step(`index ${tableName(type)} updated_at`, systemIndexDdl(type));
}
for (const f of FILTERABLE) await step(`index ${f.type}.${f.field} (${f.kind})`, filterableIndexDdl(f));
await step("vacuum analyze", "VACUUM ANALYZE");

const total = Object.entries(counts).filter(([k]) => k !== "events").reduce((s, [, n]) => s + n, 0);
console.log(`done: ${total.toLocaleString("en")} records, ${counts.events.toLocaleString("en")} events`);
await client.end();
