// Board view benchmark (ADR-0073): what a board of one project's tasks costs on a studio of 100k tasks.
// - Opening: the view's id list (as the realtime hub makes it), then every record in requests of 200 one after the
//   other, as the page's live view reads them (`LiveView.ensure`), then the client's placement of the cards.
// - Moving: a drop of 1 and of 50 cards, written as one versioned batch (`applyBatch`, as `POST /api/batch`).
// - Capacity: this week's workload of every people column, one `readWorkload` of one week (as `POST /api/workload`).
// The open is held to the cold-start budget (800 ms); a drop is saved before the change reaches others, so it is held
// to the read budget (150 ms) for one card and the delivery budget (300 ms) for 50 (docs/ARCHITECTURE.md).
// Usage: DATABASE_URL=... node src/board.ts [--tasks 100000] [--board 5000] [--out report.md]
// The target database is wiped. Bulk data is loaded with SQL; everything measured goes through server code.

import { writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { adminAccess } from "../../../apps/server/src/auth/permissions.ts";
import { queryIds, queryRecords } from "../../../apps/server/src/data/query.ts";
import { applyBatch, type WriteOp } from "../../../apps/server/src/data/write.ts";
import { runAggregates } from "../../../apps/server/src/data/aggregate.ts";
import { readWorkload } from "../../../apps/server/src/people/workload.ts";
// The web client's own placement code, run in Node (plain ES modules without browser APIs).
// @ts-ignore -- a JavaScript module of the web client, typed with JSDoc there
import { boardColumns, cellKeys, columnLoads, loadQuery, moveOps, placeCards, shownLanes, valueKeys, weekLoads, weekQuery } from "../../../apps/web/src/lib/board.js";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const TASKS = Number(arg("--tasks", "100000"));
/** Tasks in the board's project. */
const BOARD = Number(arg("--board", "5000"));
const OUT = arg("--out", "");
const PEOPLE = 60;
/** Records one read asks for, as the web client's live view (`PAGE` in apps/web/src/lib/live-view.js). */
const PAGE = 200;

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
const STATUSES = ["wtg", "rdy", "ip", "rev", "apr", "fin", "omt"];
await step("schema via MetaService", async () => {
  await meta.ensureBuiltins();
  await meta.createStatusList(null, { key: "task_status", label: "Task status", statuses: STATUSES.map((k) => ({ key: k, label: k })) });
  await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
  await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
  await meta.createEntityType(null, { key: "task", label: "Task" });
  const f = (key: string, t: string, settings?: Record<string, unknown>) => meta.createField(null, "task", { key, label: key, type: t as never, filterable: true, ...(settings ? { settings } : {}) });
  await f("name", "text");
  await f("status", "status", { statusList: "task_status" });
  await f("assignees", "multi_entity", { targets: ["person"] });
  await f("bid", "number");
  await f("start", "date");
  await f("due", "date");
  // Bookings, so the week read takes them into account as on a real studio.
  await meta.createEntityType(null, { key: "booking", label: "Booking", projectScoped: false });
  await meta.createField(null, "booking", { key: "person", label: "Person", type: "entity", filterable: true, settings: { targets: ["person"] } } as never);
  await meta.createField(null, "booking", { key: "from", label: "From", type: "date", filterable: true });
  await meta.createField(null, "booking", { key: "to", label: "To", type: "date", filterable: true });
});

await step(`bulk load ${TASKS.toLocaleString("en")} tasks`, async () => {
  await pool.query("SELECT setseed(0.42)");
  const projects = Math.max(1, Math.ceil(TASKS / BOARD));
  await pool.query(`INSERT INTO e_project (id, data) SELECT i, jsonb_build_object('name', 'P' || i) FROM generate_series(1, ${projects}) i`);
  await pool.query(`INSERT INTO e_person (id, data) SELECT i, jsonb_build_object('name', 'Person ' || lpad(i::text, 3, '0')) FROM generate_series(1, ${PEOPLE}) i`);
  // Project 1 holds the board's tasks. One in five unassigned, one in ten with two assignees.
  await pool.query(`INSERT INTO e_task (id, project_id, created_at, updated_at, f_name, f_status, f_assignees, f_bid, f_start, f_due)
    SELECT i, 1 + ((i - 1) / ${BOARD}), now(), now(), 'task_' || i,
      (ARRAY['${STATUSES.join("','")}'])[1 + floor(random() * ${STATUSES.length})::int],
      CASE WHEN r < 0.2 THEN '[]'::jsonb
           WHEN r < 0.3 THEN jsonb_build_array(jsonb_build_object('type', 'person', 'id', a), jsonb_build_object('type', 'person', 'id', 1 + (a % ${PEOPLE})))
           ELSE jsonb_build_array(jsonb_build_object('type', 'person', 'id', a)) END,
      round((random() * 10)::numeric, 1),
      -- Dates over half a year around the measured week, one task in ten without dates (unscheduled).
      CASE WHEN r2 < 0.1 THEN NULL ELSE DATE '2026-10-01' + s END,
      CASE WHEN r2 < 0.1 THEN NULL ELSE DATE '2026-10-01' + s + floor(random() * 15)::int END
    FROM (SELECT i, random() AS r, random() AS r2, floor(random() * 180)::int AS s, 1 + floor(random() * ${PEOPLE})::int AS a FROM generate_series(1, ${TASKS}) i) g`);
  // Ten bookings per person over the same half year, each one to five days.
  await pool.query(`INSERT INTO e_booking (id, created_at, updated_at, f_person_id, f_from, f_to)
    SELECT i, now(), now(), 1 + (i % ${PEOPLE}), DATE '2026-10-01' + d, DATE '2026-10-01' + d + floor(random() * 5)::int
    FROM (SELECT i, floor(random() * 180)::int AS d FROM generate_series(1, ${PEOPLE * 10}) i) g`);
  for (const t of ["project", "person", "task", "booking"]) await pool.query(`SELECT setval(pg_get_serial_sequence('e_${t}', 'id'), (SELECT max(id) FROM e_${t}))`);
});
await step("vacuum analyze", () => pool.query("VACUUM ANALYZE"));
const schema = await meta.load();
const admin = adminAccess({ id: 1, login: "bench", name: "Bench", email: null, isAdmin: true, active: true, person: null, mustChangePassword: false, kind: "studio" as const, language: null }, schema);
const filter = { field: "project", op: "is", value: { type: "project", id: 1 } };

const WARMUP = 3;
const RUNS = 20;
async function measure(fn: (i: number) => Promise<unknown>): Promise<Summary> {
  for (let i = 0; i < WARMUP; i++) await fn(i);
  const sample: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now();
    await fn(WARMUP + i);
    sample.push(performance.now() - t);
  }
  return summarize(sample);
}

type Rec = { type: string; id: number; version: number; fields: Record<string, unknown> };
let held: Rec[] = [];
const ids = () => queryIds(pool, schema, { type: "task", filter } as never, admin);
const readAll = async (list: number[], page = PAGE) => {
  const out: Rec[] = [];
  for (let i = 0; i < list.length; i += page) {
    const chunk = list.slice(i, i + page);
    const { records } = await queryRecords(pool, schema, { type: "task", filter: { field: "id", op: "in", value: chunk }, limit: chunk.length } as never, admin);
    out.push(...(records as Rec[]));
  }
  return out;
};
const assignees = schema.types.get("task")!.fields.get("assignees")!.def;
const status = schema.types.get("task")!.fields.get("status")!.def;
const statusChoices = STATUSES.map((key) => ({ key, label: key }));
const place = (records: Rec[]) => {
  const byId = new Map(records.map((r) => [r.id, r]));
  const columns = boardColumns(assignees, records, { label: (v: { id: number }) => `Person ${String(v.id).padStart(3, "0")}`, noValue: "Unassigned" });
  const placed = placeCards(
    records.map((r) => r.id),
    (id: number) => valueKeys(assignees, byId.get(id)?.fields.assignees),
  );
  return { columns, placed };
};

const rows: Array<[string, Summary, number | null]> = [];
const run = async (name: string, budget: number | null, fn: (i: number) => Promise<unknown>) => {
  const s = await measure(fn);
  rows.push([name, s, budget]);
  console.log(`${name.padEnd(56)} p50 ${s.p50.toFixed(1)} ms  p95 ${s.p95.toFixed(1)} ms`);
};

let list: number[] = [];
await run(`Id list of the board's ${BOARD.toLocaleString("en")} tasks`, null, async () => (list = await ids()));
await run(`Read the ${BOARD.toLocaleString("en")} records, ${PAGE} per request`, null, async () => (held = await readAll(list)));
await run(`Read the ${BOARD.toLocaleString("en")} records, 1,000 per request`, null, async () => (held = await readAll(list, 1000)));
await run(`Open the board: id list, records (1,000 per request) and placement`, 800, async () => place(await readAll(await ids(), 1000)));
let shape = place(held);
await run(`Place ${BOARD.toLocaleString("en")} cards in columns (web client code)`, null, async () => (shape = place(held)));
console.log(`columns: ${shape.columns.length}, cards: ${[...shape.placed.values()].reduce((n: number, l: number[]) => n + l.length, 0)}`);

// Drops: cards out of the unassigned column to person 1 and back, versions kept from each answer.
const byId = new Map(held.map((r) => [r.id, r]));
const unassigned: number[] = shape.placed.get("") ?? [];
const toPerson = { key: "person:1", label: "Person 001", value: { type: "person", id: 1 } };
const toNobody = { key: "", label: "Unassigned", value: null };
const drop = async (count: number, i: number) => {
  const cards = unassigned.slice(0, count).map((id) => byId.get(id)!);
  const there = i % 2 === 1;
  const ops = moveOps(assignees, cards.map((record) => ({ record, from: there ? "person:1" : "" })), there ? toNobody : toPerson) as WriteOp[];
  const res = await applyBatch(pool, schema, 1, ops, admin);
  for (const r of res.records as Rec[]) byId.set(r.id, r);
};
await run("Drop 1 card (one batch)", 150, (i) => drop(1, i));
await run("Drop 50 selected cards (one batch)", 300, (i) => drop(50, i));

// Swimlanes by status: lanes in the list's order, each card in each cell of its lanes and columns.
const placeLanes = (records: Rec[]) => {
  const byId = new Map(records.map((r) => [r.id, r]));
  const lanes = boardColumns(status, records, { choices: statusChoices, label: String, noValue: "(no value)" });
  const cells = placeCards(
    records.map((r) => r.id),
    (id: number) => cellKeys(valueKeys(status, byId.get(id)?.fields.status), valueKeys(assignees, byId.get(id)?.fields.assignees)),
  );
  return { ...place(records), lanes, cells };
};
let laned = placeLanes(held);
await run(`Place ${BOARD.toLocaleString("en")} cards in lanes by status and columns (web client code)`, null, async () => (laned = placeLanes(held)));
console.log(`lanes: ${laned.lanes.length}, cells: ${laned.cells.size}`);
await run(`Hide empty lanes of ${laned.lanes.length} (web client code)`, null, async () => {
  const byLane = placeCards(held.map((r) => r.id), (id: number) => valueKeys(status, byId.get(id)?.fields.status));
  shownLanes(laned.lanes, byLane, false);
});

// The people columns' load: open tasks and summed bid per assignee, the request the web client sends.
const workload = { person: "person", group: null, tasks: { assignees: "assignees", bid: "bid", closed: ["fin", "omt"] }, bookings: null, hoursPerDay: 8 };
const tasksModel = { type: "task", link: null, step: null, name: "name", status: "status", start: null, end: null, dependencies: null, templates: null };
const body = loadQuery({ workload, tasks: tasksModel, typeKey: "task", field: assignees as never, filter, closed: workload.tasks.closed, has: () => true })!;
let loads = new Map();
await run("Column load: open tasks and bid per person (aggregate)", 150, async () => {
  const [res] = await runAggregates(pool, schema, { type: "task", queries: [body as never] }, admin);
  loads = columnLoads(res as never, { duration: false, hoursPerDay: 8 });
});
console.log(`load columns: ${loads.size}`);

// This week's capacity of the people columns: the web client's request, read by the server's workload code over every
// project's tasks (a person's week is all of them) and the bookings.
const weekModel = { ...workload, bookings: { type: "booking", person: "person", project: null, kind: null, leave: [], from: "from", to: "to", percent: null } };
const weekTasks = { ...tasksModel, start: "start", end: "due" };
const weekBody = weekQuery({ workload: weekModel, tasks: weekTasks, typeKey: "task", field: assignees as never, columnKeys: shape.columns.map((c: { key: string }) => c.key), from: "2026-12-21", timeZone: "UTC" })!;
let weeks = new Map();
await run(`This week's capacity of ${weekBody.people.length} people columns (workload, ${TASKS.toLocaleString("en")} tasks)`, 150, async () => {
  const grid = await readWorkload(pool, schema, admin, { model: weekModel as never, tasks: weekTasks as never }, weekBody);
  weeks = weekLoads(grid as never, "person");
});
console.log(`week cells: ${weeks.size}`);

// A drop in another lane writes both fields in one update.
const toRev = { key: "rev", label: "rev", value: "rev" };
const toWtg = { key: "wtg", label: "wtg", value: "wtg" };
await run("Drop 1 card in another lane and column (one batch)", 150, async (i) => {
  const record = byId.get(unassigned[0]!)!;
  const there = i % 2 === 1;
  const fromLane = String(record.fields.status ?? "");
  const ops = moveOps(assignees, [{ record, from: there ? "person:1" : "", fromLane }], there ? toNobody : toPerson, { field: status as never, to: fromLane === "rev" ? toWtg : toRev }) as WriteOp[];
  const res = await applyBatch(pool, schema, 1, ops, admin);
  for (const r of res.records as Rec[]) byId.set(r.id, r);
});

if (OUT) {
  const version = String((await pool.query("SELECT version() AS v")).rows[0].v).split(",")[0];
  const lines = [
    `# Board view benchmark, ${new Date().toISOString().slice(0, 10)}`,
    "",
    "`tools/bench/src/board.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through server code (`queryIds`, `queryRecords`, `applyBatch`) as an administrator, and the web client's placement code (`apps/web/src/lib/board.js`) run in Node.",
    "",
    `Dataset: ${TASKS.toLocaleString("en")} tasks, ${BOARD.toLocaleString("en")} in the board's project, ${PEOPLE} people, columns by assignees (a multi-link). ${version}. ${RUNS} runs after ${WARMUP} warm-up runs.`,
    "",
    "| Step | p50 ms | p95 ms | max ms | Budget |",
    "|---|---|---|---|---|",
    ...rows.map(([name, s, budget]) => `| ${name} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${budget === null ? "" : `${s.p95 <= budget ? "pass" : "**fail**"} (${budget})`} |`),
    "",
  ];
  await writeFile(OUT, lines.join("\n"));
}
await pool.end();
