// The workload read (ADR-0064 amendment): tasks read as five values per task, with or without a list of people, for a
// single link or a multi link to people, in columns or in JSONB.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch } from "../data/write.ts";
import { adminAccess } from "../auth/permissions.ts";
import { readWorkload } from "./workload.ts";
import type { WorkloadModel } from "./workload-model.ts";
import type { TasksModel } from "../tasks/model.ts";

describe("workload read", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let schema: LoadedSchema;
  const admin = () => adminAccess({ id: 1, login: "a", name: "A", email: null, isAdmin: true, active: true, person: null, mustChangePassword: false }, schema);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
    await meta.createEntityType(null, { key: "vendor", label: "Vendor", projectScoped: false });
    await meta.createField(null, "vendor", { key: "name", label: "Name", type: "text" });
    // The same task type with its fields in columns and in JSONB: a single owner, and a list of people or vendors.
    for (const [key, filterable] of [["task_c", true], ["task_j", false]] as const) {
      await meta.createEntityType(null, { key, label: key });
      const f = (k: string, type: string, settings?: Record<string, unknown>) => meta.createField(null, key, { key: k, label: k, type: type as never, filterable, ...(settings ? { settings } : {}) });
      await f("name", "text");
      await f("owner", "entity", { targets: ["person"] });
      await f("crew", "multi_entity", { targets: ["person", "vendor"] });
      await f("bid", "number");
      await f("start", "date");
      await f("due", "date");
    }
    schema = await meta.load();
    const P = { type: "project", id: 1 };
    const seeded = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "project", fields: { name: "One" } },
      { op: "create", type: "person", fields: { name: "Ann" } },
      { op: "create", type: "person", fields: { name: "Bob" } },
      { op: "create", type: "vendor", fields: { name: "Shop" } },
    ]);
    assert.ok(seeded.records.length);
    for (const type of ["task_c", "task_j"]) {
      await applyBatch(db.pool, schema, null, [
        // Mon 2027-01-04 .. Fri 2027-01-08: 5 working days.
        { op: "create", type, fields: { project: P, name: "t1", owner: { type: "person", id: 1 }, crew: [{ type: "person", id: 1 }, { type: "vendor", id: 1 }], bid: 4, start: "2027-01-04", due: "2027-01-08" } },
        { op: "create", type, fields: { project: P, name: "t2", owner: { type: "person", id: 2 }, crew: [{ type: "person", id: 2 }], bid: 2, start: "2027-01-04", due: "2027-01-08" } },
        { op: "create", type, fields: { project: P, name: "nobody", bid: 9, start: "2027-01-04", due: "2027-01-08" } },
      ]);
    }
  });
  after(() => db.drop());

  for (const type of ["task_c", "task_j"]) {
    for (const assignees of ["owner", "crew"]) {
      test(`${type}, ${assignees}: the same rows with a list of people and without`, async () => {
        const tasks: TasksModel = { type, link: null, step: null, name: "name", status: null, start: "start", end: "due", dependencies: null, templates: null };
        const model: WorkloadModel = { person: "person", group: null, tasks: { assignees, bid: "bid", closed: [] }, bookings: null, hoursPerDay: 8 };
        const read = (people?: number[]) => readWorkload(db.pool, schema, admin(), { model, tasks }, { from: "2027-01-04", weeks: 1, ...(people ? { people } : {}) });
        const everyone = await read();
        const listed = await read([1, 2]);
        const days = (g: typeof everyone) => g.people.map((p) => [p.name, p.weeks[0]!.taskDays]);
        // A bid is shared by every assignee, a vendor too: Ann's half of t1 on the crew list; all of it as the owner.
        const ann = assignees === "crew" ? 2 : 4;
        assert.deepEqual(days(everyone), [["Ann", ann], ["Bob", 2]]);
        assert.deepEqual(days(listed), days(everyone));
        assert.deepEqual(days(await read([2])), [["Bob", 2]]);
        assert.equal(everyone.truncated, false);
      });
    }
  }

  test("an unknown time zone is refused, not a server error", async () => {
    const tasks: TasksModel = { type: "task_c", link: null, step: null, name: "name", status: null, start: "start", end: "due", dependencies: null, templates: null };
    const model: WorkloadModel = { person: "person", group: null, tasks: { assignees: "owner", bid: "bid", closed: [] }, bookings: null, hoursPerDay: 8 };
    await assert.rejects(readWorkload(db.pool, schema, admin(), { model, tasks }, { from: "2027-01-04", weeks: 1, timeZone: "Mars/Olympus" }), /unknown time zone/);
  });
});
