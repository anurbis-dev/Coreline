// M3 load test: 500 WebSocket subscribers, each with a view, while records change.
// Measures how long a change takes to reach every subscriber whose view it touches.
// Usage: DATABASE_URL=<empty database> node src/realtime.ts [--clients 500] [--changes 50] [--formulas] [--out report.md]
// --formulas: tasks get five row-local formula fields (ADR-0093) that every delta carries, and the views filter on one
// of them too (judged in memory), so the run measures the stamping cost on the delta path.

import { writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { AuthService } from "../../../apps/server/src/auth/auth.ts";
import { PermissionService } from "../../../apps/server/src/auth/permissions.ts";
import { SchemaCache } from "../../../apps/server/src/api/schema-cache.ts";
import { buildApp } from "../../../apps/server/src/app.ts";
import { RealtimeHub } from "../../../apps/server/src/realtime/hub.ts";
import { applyBatch, type WriteOp } from "../../../apps/server/src/data/write.ts";
import { rowToRecord, selectColumns } from "../../../apps/server/src/data/records.ts";
import { recordForReader, withFormulaValues } from "../../../apps/server/src/data/formula-values.ts";
import { summarize } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const CLIENTS = Number(arg("--clients", "500"));
const CHANGES = Number(arg("--changes", "50"));
const OUT = arg("--out", "");
const FORMULAS = argv.includes("--formulas");
const PEOPLE = 50;
const TASKS = 20_000;
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const pool = createPool(url, 20);
await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
const mc = await pool.connect();
await migrate(mc);
mc.release();
const meta = new MetaService(pool);
await meta.ensureBuiltins();
await meta.createStatusList(null, { key: "st", label: "S", statuses: ["wtg", "ip", "rev", "fin"].map((k) => ({ key: k, label: k })) });
await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
await meta.createEntityType(null, { key: "task", label: "Task" });
await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
await meta.createField(null, "task", { key: "assignees", label: "Assignees", type: "multi_entity", filterable: true, settings: { targets: ["person"] } });
await meta.createField(null, "task", { key: "bid", label: "Bid", type: "number", filterable: true });
await meta.createField(null, "task", { key: "spent", label: "Spent", type: "number", filterable: true });
if (FORMULAS) {
  // The five row-local formulas of the formula fields benchmark (docs/benchmarks/2026-12-24-formula-fields.md).
  const formula = (key: string, source: string) => meta.createField(null, "task", { key, label: key, settings: { formula: source } } as never);
  await formula("remaining", "bid - coalesce(spent, 0)");
  await formula("over", "spent > bid");
  await formula("ratio", "round(spent / bid * 100, 1)");
  await formula("label", 'name & " (" & status & ")"');
  await formula("size", 'if(bid >= 5, "big", "small")');
}
let schema = await meta.load();
const P = { type: "project", id: 1 };
await applyBatch(pool, schema, null, [{ op: "create", type: "project", fields: { name: "P" } }, ...Array.from({ length: PEOPLE }, (): WriteOp => ({ op: "create", type: "person", fields: {} }))]);
for (let start = 0; start < TASKS; start += 1000) {
  await applyBatch(
    pool,
    schema,
    null,
    Array.from({ length: 1000 }, (_, i): WriteOp => ({
      op: "create",
      type: "task",
      fields: { project: P, name: `t${start + i}`, status: ["wtg", "ip", "rev", "fin"][(start + i) % 4], assignees: [{ type: "person", id: ((start + i) % PEOPLE) + 1 }], bid: ((start + i) % 10) + 1, spent: (start + i) % 7 },
    })),
  );
}
schema = await meta.load();

// Users: one per person, each with an artist role that shows only their own tasks.
const auth = new AuthService(pool);
const perms = new PermissionService(pool);
await perms.saveRole("artist", "Artist", [{ entityType: "task", ops: ["view"], where: { field: "assignees", op: "contains", value: { me: true } } }]);
const tokens: string[] = [];
for (let p = 1; p <= PEOPLE; p++) {
  const u = await auth.createUser({ login: `artist${p}`, name: `Artist ${p}`, password: "artist-password", person: { type: "person", id: p } });
  await perms.assignRole("artist", { userId: u.id });
  tokens.push((await auth.login(`artist${p}`, "artist-password"))!.token);
}

const app = buildApp({ checkDatabase: async () => {}, version: "bench", api: { pool, meta, auth, perms, secureCookies: false } });
await app.listen({ host: "127.0.0.1", port: 0 });
const hub = new RealtimeHub({ pool, databaseUrl: url, schemas: new SchemaCache(pool, meta), auth, perms });
await hub.start(app.server);
const wsUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;

// Each client: one person's token; views alternate between "my open tasks" and "my tasks in review".
interface Sub {
  person: number;
  waiting: Map<number, (t: number) => void>;
}
const subs: Sub[] = [];
const tConnect = performance.now();
await Promise.all(
  Array.from({ length: CLIENTS }, async (_, i) => {
    const person = (i % PEOPLE) + 1;
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${tokens[person - 1]}` } });
    const sub: Sub = { person, waiting: new Map() };
    subs.push(sub);
    await new Promise<void>((resolve, reject) => {
      ws.on("message", (d) => {
        const m = JSON.parse(d.toString());
        if (m.t === "view") resolve();
        if (m.t === "delta")
          for (const c of m.changes) {
            if (FORMULAS && c.op === "upsert" && !("remaining" in c.record.fields)) throw new Error("a delta without the formula value");
            sub.waiting.get(c.id)?.(performance.now());
          }
      });
      const open = { field: "status", op: "in", value: ["wtg", "ip"] };
      // With formulas the filter names one too; it passes every row, so the same clients receive the same changes.
      const filter = FORMULAS ? { and: [open, { field: "remaining", op: "gt", value: -1000 }] } : open;
      ws.on("open", () => ws.send(JSON.stringify({ t: "sub", sub: "v", type: "task", filter })));
      ws.on("error", reject);
    });
  }),
);
const connectSeconds = (performance.now() - tConnect) / 1000;
console.log(`${CLIENTS} clients subscribed in ${connectSeconds.toFixed(1)} s`);

// Each change flips a task between "wtg" and "ip"; its assignee's clients must all receive it.
const latencies: number[] = [];
const allLatencies: number[] = [];
for (let i = 0; i < CHANGES; i++) {
  const person = (i % PEOPLE) + 1;
  const r = await pool.query(`SELECT id, version FROM e_task WHERE f_assignees @> $1::jsonb AND f_status IN ('wtg', 'ip') LIMIT 1`, [
    JSON.stringify([{ type: "person", id: person }]),
  ]);
  const { id, version } = r.rows[0];
  const receivers = subs.filter((s) => s.person === person);
  const arrivals = receivers.map((s) => new Promise<number>((resolve) => s.waiting.set(id, resolve)));
  const t0 = performance.now();
  await applyBatch(pool, schema, null, [{ op: "update", type: "task", id, version, fields: { status: i % 2 ? "wtg" : "ip", name: `changed ${i}`, spent: i % 9 } }]);
  const times = await Promise.all(arrivals);
  for (const s of receivers) s.waiting.delete(id);
  latencies.push(Math.max(...times) - t0);
  allLatencies.push(...times.map((t) => t - t0));
}
const last = summarize(latencies);
const each = summarize(allLatencies);
console.log(`change reaches all its subscribers: p50 ${last.p50.toFixed(1)} ms, p95 ${last.p95.toFixed(1)} ms`);

// The stamping itself, on as many records as the largest catch-up sends (10,000): evaluation once, then per reader.
let stampLine = "";
if (FORMULAS) {
  const type = schema.types.get("task")!;
  const rows = (await pool.query(`SELECT ${selectColumns(type)} FROM e_task ORDER BY id LIMIT 10000`)).rows;
  const records = rows.map((r) => rowToRecord(type, r));
  const access = await perms.accessFor((await auth.authenticate(tokens[0]!))!.user, schema);
  const stamp: number[] = [];
  const reader: number[] = [];
  for (let run = 0; run < 15; run++) {
    const t0 = performance.now();
    const stamped = records.map((r) => withFormulaValues(type, r));
    const t1 = performance.now();
    for (const r of stamped) recordForReader(schema, access, r);
    const t2 = performance.now();
    if (run >= 5) {
      stamp.push(t1 - t0);
      reader.push(t2 - t1);
    }
  }
  const a = summarize(stamp);
  const b = summarize(reader);
  stampLine = `Stamping five row-local formulas into 10,000 records (the largest catch-up): ${a.p50.toFixed(1)} ms p50 (${((a.p50 / 10_000) * 1000).toFixed(2)} µs a record), once per batch; cutting them for one reader: ${b.p50.toFixed(1)} ms p50.`;
  console.log(stampLine);
}

await hub.stop();
await app.close();
await pool.end();

const report = [
  `${CLIENTS} WebSocket clients (${PEOPLE} artists, ${CLIENTS / PEOPLE} connections each), each subscribed to "my open tasks" through a role with a \`me\` row condition, ${TASKS.toLocaleString("en")} tasks. Server, database, and clients on one machine.${FORMULAS ? " Tasks have five row-local formula fields, stamped into every delta, and the views also filter on one (judged in memory)." : ""}`,
  "",
  "| Metric | p50 ms | p95 ms | max ms |",
  "|---|---|---|---|",
  `| Change written until every affected subscriber has it (${CHANGES} changes) | ${last.p50.toFixed(1)} | ${last.p95.toFixed(1)} | ${last.max.toFixed(1)} |`,
  `| Change written until one subscriber has it (${allLatencies.length} deliveries) | ${each.p50.toFixed(1)} | ${each.p95.toFixed(1)} | ${each.max.toFixed(1)} |`,
  "",
  `Connecting and subscribing all ${CLIENTS} clients took ${connectSeconds.toFixed(1)} s. Budget: under 300 ms per change.`,
  "",
  ...(stampLine ? [stampLine, ""] : []),
].join("\n");
if (OUT) await writeFile(OUT, report);
console.log("\n" + report);
process.exit(0);
