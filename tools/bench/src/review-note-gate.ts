// Mirrored review notes follow the review's permissions (ADR-0110): what the extra row condition costs a reader who
// may not view every review, on 100k notes of which half are mirrored.
// - A page of 100 notes, newest first, as a notes grid asks for it.
// - A page of 100 open notes of one project's versions (a filter through the anchor link).
// - A count and a status group count over every note.
// Each is measured for three readers: an unrestricted one (no condition, the baseline), one without any review
// access (`review: []`) and one with a project role whose reviews are limited by a condition on the version.
// Held to the read budget (150 ms server-side, docs/ARCHITECTURE.md).
// Usage: DATABASE_URL=... node src/review-note-gate.ts [--notes 100000] [--reuse] [--out report.md]
// The target database is wiped unless --reuse is given.

import { readFile, writeFile } from "node:fs/promises";
import { createPool } from "../../../apps/server/src/db/pool.ts";
import { migrate } from "../../../apps/server/src/db/migrate.ts";
import { MetaService } from "../../../apps/server/src/meta/meta.ts";
import { importSchema } from "../../../apps/server/src/meta/transfer.ts";
import { compileAccess, type Access, type RoleRule } from "../../../apps/server/src/auth/permissions.ts";
import type { User } from "../../../apps/server/src/auth/auth.ts";
import { applyBatch, type WriteOp } from "../../../apps/server/src/data/write.ts";
import { countRecords, queryRecords } from "../../../apps/server/src/data/query.ts";
import { groupCounts } from "../../../apps/server/src/data/aggregate.ts";
import { summarize, type Summary } from "./stats.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};
const NOTES = Number(arg("--notes", "100000"));
const REUSE = argv.includes("--reuse");
const OUT = arg("--out", "");
const VERSIONS = 2000;
const RUNS = 30;

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const pool = createPool(url, 10);
const meta = new MetaService(pool);

async function step(label: string, fn: () => Promise<unknown>): Promise<void> {
  const t0 = performance.now();
  await fn();
  console.log(`${label.padEnd(44)} ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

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
  await step(`2 projects, ${VERSIONS} versions`, async () => {
    const p = await applyBatch(pool, schema, null, [
      { op: "create", type: "project", fields: { name: "A", code: "a" } },
      { op: "create", type: "project", fields: { name: "B", code: "b" } },
    ]);
    for (let v0 = 0; v0 < VERSIONS; v0 += 500) {
      const ops: WriteOp[] = [];
      for (let v = v0; v < Math.min(VERSIONS, v0 + 500); v++) ops.push({ op: "create", type: "version", fields: { project: { type: "project", id: p.records[v % 2]!.id }, code: `v${v}` } });
      await applyBatch(pool, schema, null, ops, undefined, { maxOps: 1000 });
    }
  });
  await step(`${NOTES.toLocaleString("en")} notes, half of them mirrored`, async () => {
    const versions = (await pool.query("SELECT id, project_id FROM e_version ORDER BY id")).rows.map((r) => ({ id: Number(r.id), project: Number(r.project_id) }));
    for (let n0 = 0; n0 < NOTES; n0 += 1000) {
      const ops: WriteOp[] = [];
      for (let n = n0; n < Math.min(NOTES, n0 + 1000); n++) {
        const v = versions[n % versions.length]!;
        ops.push({ op: "create", type: "note", fields: { project: { type: "project", id: v.project }, subject: `note ${n}`, body: "text", status: n % 3 ? "open" : "done", about: { type: "version", id: v.id } } });
      }
      await applyBatch(pool, schema, null, ops, undefined, { maxOps: 1000 });
    }
    // One review per version on its media field, and a link for every other note (the mirror's own table, ADR-0042).
    await pool.query("INSERT INTO reviews (record_type, record_id, field) SELECT 'version', id, 'media' FROM e_version");
    await pool.query(
      `INSERT INTO review_note_links (review_id, row_id, reply_id, note_type, note_id)
       SELECT r.id, lpad(to_hex(n.id), 16, '0'), '', 'note', n.id FROM e_note n
       JOIN reviews r ON r.record_type = 'version' AND r.record_id = n.f_about_id WHERE n.id % 2 = 0`,
    );
    await pool.query("ANALYZE");
  });
}

const schema = await meta.load();
const projectA = Number((await pool.query("SELECT id FROM e_project ORDER BY id LIMIT 1")).rows[0].id);
const user = (id: number): User => ({ id, login: `u${id}`, name: `u${id}`, email: null, isAdmin: false, active: true, person: null, mustChangePassword: false, kind: "studio", language: null });
const all: RoleRule[] = [{ entityType: "*", ops: ["view", "create", "edit"] }];
const readers: Array<[string, Access]> = [
  ["unrestricted (no condition)", compileAccess(user(1), schema, [{ rules: all, projectId: null }], [], { mirrorTypes: ["note"] })],
  ["review: [] (no review)", compileAccess(user(2), schema, [{ rules: [{ entityType: "*", ops: ["view", "create", "edit"], review: [] }], projectId: null }], [], { mirrorTypes: ["note"] })],
  ["project role (reviews by condition)", compileAccess(user(3), schema, [{ rules: all, projectId: projectA }], [projectA], { mirrorTypes: ["note"] })],
];

async function measure(fn: () => Promise<unknown>): Promise<Summary> {
  for (let i = 0; i < 3; i++) await fn();
  const sample: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    await fn();
    sample.push(performance.now() - t0);
  }
  return summarize(sample);
}

const cases: Array<[string, (a: Access) => Promise<unknown>]> = [
  ["page of 100 notes, newest first", (a) => queryRecords(pool, schema, { type: "note", sort: [{ field: "id", dir: "desc" }], limit: 100 }, a)],
  [
    "page of 100 open notes of project A's versions",
    (a) => queryRecords(pool, schema, { type: "note", filter: { and: [{ field: "status", op: "is", value: "open" }, { field: "about:version.project", op: "is", value: { type: "project", id: projectA } }] }, limit: 100 }, a),
  ],
  ["count of every note", (a) => countRecords(pool, schema, { type: "note" }, a)],
  ["status group count over every note", (a) => groupCounts(pool, schema, { type: "note", field: "status" }, a)],
];

const lines = [`# Review note gate (ADR-0110): ${NOTES.toLocaleString("en")} notes, half mirrored, ${VERSIONS} versions`, "", "| Case | Reader | p50 ms | p95 ms |", "|---|---|---|---|"];
for (const [label, fn] of cases) {
  for (const [who, access] of readers) {
    const s = await measure(() => fn(access));
    const line = `| ${label} | ${who} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} |`;
    console.log(line);
    lines.push(line);
  }
}
if (OUT) await writeFile(OUT, lines.join("\n") + "\n");
await pool.end();
