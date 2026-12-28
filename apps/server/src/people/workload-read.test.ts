// The workload read (ADR-0064 amendment): tasks read as five values per task, with or without a list of people, for a
// single link or a multi link to people, in columns or in JSONB.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch } from "../data/write.ts";
import { adminAccess, compileAccess } from "../auth/permissions.ts";
import { holidaySet } from "@coreline/shared";
import { dayOfDate, readTasks, readWorkload, readWorkloadCell, WorkloadSum } from "./workload.ts";
import type { WorkloadModel } from "./workload-model.ts";
import type { TasksModel } from "../tasks/model.ts";

describe("workload read", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let schema: LoadedSchema;
  const admin = () => adminAccess({ id: 1, login: "a", name: "A", email: null, isAdmin: true, active: true, person: null, mustChangePassword: false, kind: "studio" as const, language: null }, schema);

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
    // More people than are looked up through the assignee index (50), with no tasks.
    await applyBatch(db.pool, schema, null, Array.from({ length: 50 }, (_, i) => ({ op: "create" as const, type: "person", fields: { name: `Zed ${String(i).padStart(2, "0")}` } })));
    for (const type of ["task_c", "task_j"]) {
      await applyBatch(db.pool, schema, null, [
        // Mon 2027-01-04 .. Fri 2027-01-08: 5 working days.
        { op: "create", type, fields: { project: P, name: "t1", owner: { type: "person", id: 1 }, crew: [{ type: "person", id: 1 }, { type: "vendor", id: 1 }], bid: 4, start: "2027-01-04", due: "2027-01-08" } },
        { op: "create", type, fields: { project: P, name: "t2", owner: { type: "person", id: 2 }, crew: [{ type: "person", id: 2 }], bid: 2, start: "2027-01-04", due: "2027-01-08" } },
        { op: "create", type, fields: { project: P, name: "nobody", bid: 9, start: "2027-01-04", due: "2027-01-08" } },
        // No dates: unscheduled, counted per person whatever the week.
        { op: "create", type, fields: { project: P, name: "later", owner: { type: "person", id: 1 }, crew: [{ type: "person", id: 1 }], bid: 3 } },
        { op: "create", type, fields: { project: P, name: "later2", owner: { type: "person", id: 1 }, crew: [{ type: "person", id: 1 }], bid: 1.5 } },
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
        const days = (g: typeof everyone) => g.people.filter((p) => !p.name.startsWith("Zed")).map((p) => [p.name, p.weeks[0]!.taskDays, p.weeks[0]!.count, p.unscheduled.count, p.unscheduled.days]);
        // A bid is shared by every assignee, a vendor too: Ann's half of t1 on the crew list; all of it as the owner.
        const ann = assignees === "crew" ? 2 : 4;
        assert.deepEqual(days(everyone), [["Ann", ann, 1, 2, 4.5], ["Bob", 2, 1, 0, 0]]);
        assert.deepEqual(days(listed), days(everyone));
        assert.deepEqual(days(await read([2])), [["Bob", 2, 1, 0, 0]]);
        // More than 50 people: matched without the assignee index, the same.
        assert.deepEqual(days(await read(everyone.people.map((p) => p.id))), days(everyone));
        assert.equal(everyone.people.length, 52);
        assert.equal(everyone.truncated, false);

        // The cell read: the same sums, with the tasks behind them and their names.
        const cell = await readWorkloadCell(db.pool, schema, admin(), { model, tasks }, { week: "2027-01-06", person: 1 });
        assert.ok(cell);
        assert.deepEqual(cell.cell, everyone.people[0]!.weeks[0]);
        assert.equal(cell.week, "2027-01-04");
        assert.deepEqual(cell.tasks.map((t) => [t.name, t.days, t.projectId]), [["t1", ann, 1]]);
        assert.deepEqual([cell.more, cell.bookings, cell.truncated], [0, [], false]);
        assert.equal(await readWorkloadCell(db.pool, schema, admin(), { model, tasks }, { week: "2027-01-06", person: 999 }), null, "a person the reader cannot see");
        const other = await readWorkloadCell(db.pool, schema, admin(), { model, tasks }, { week: "2027-01-06", person: 1, project: 2 });
        assert.deepEqual([other?.cell.taskDays, other?.tasks], [0, []], "another project: none of these tasks");
      });
    }
  }

  test("the cell reads as the reader: a hidden name is null, rows the reader cannot see do not count", async () => {
    const tasks: TasksModel = { type: "task_c", link: null, step: null, name: "name", status: null, start: "start", end: "due", dependencies: null, templates: null };
    const model: WorkloadModel = { person: "person", group: null, tasks: { assignees: "owner", bid: "bid", closed: [] }, bookings: null, hoursPerDay: 8 };
    const user = { id: 2, login: "r", name: "R", email: null, isAdmin: false, active: true, person: null, mustChangePassword: false, kind: "studio" as const, language: null };
    const noName = compileAccess(user, schema, [
      { projectId: null, rules: [{ entityType: "person", ops: ["view"] }, { entityType: "project", ops: ["view"] }, { entityType: "task_c", ops: ["view"], fields: { view: ["owner", "bid", "start", "due", "project"] } }] },
    ]);
    assert.equal(noName.schema.types.get("task_c")?.fields.has("name"), false);
    const cell = await readWorkloadCell(db.pool, schema, noName, { model, tasks }, { week: "2027-01-04", person: 1 });
    assert.deepEqual(cell?.tasks.map((t) => [t.name, t.days]), [[null, 4]]);
    const noRows = compileAccess(user, schema, [
      { projectId: null, rules: [{ entityType: "person", ops: ["view"] }, { entityType: "project", ops: ["view"] }, { entityType: "task_c", ops: ["view"], where: { field: "name", op: "is", value: "none of them" } }] },
    ]);
    const hidden = await readWorkloadCell(db.pool, schema, noRows, { model, tasks }, { week: "2027-01-04", person: 1 });
    assert.deepEqual([hidden?.cell.taskDays, hidden?.cell.count, hidden?.tasks], [0, 0, []]);
    const grid = await readWorkload(db.pool, schema, noRows, { model, tasks }, { from: "2027-01-04", weeks: 1 });
    assert.deepEqual([grid.people[0]!.weeks[0]!.taskDays, grid.people[0]!.unscheduled.count], [0, 0]);
  });

  test("the cell counts holidays as the grid does", async () => {
    const tasks: TasksModel = { type: "task_c", link: null, step: null, name: "name", status: null, start: "start", end: "due", dependencies: null, templates: null };
    const model: WorkloadModel = { person: "person", group: null, tasks: { assignees: "owner", bid: "bid", closed: [] }, bookings: null, hoursPerDay: 8 };
    const holidays = holidaySet([{ date: "2027-01-06", name: "Studio day" }]);
    const cell = await readWorkloadCell(db.pool, schema, admin(), { model, tasks, holidays }, { week: "2027-01-04", person: 1 });
    const grid = await readWorkload(db.pool, schema, admin(), { model, tasks, holidays }, { from: "2027-01-04", weeks: 1, people: [1] });
    assert.deepEqual([cell?.cell.capacity, cell?.cell.load], [4, 1]);
    assert.deepEqual(cell?.cell, grid.people[0]!.weeks[0]);
  });

  test("past the limit, the first tasks by id are kept, and the cut says so", async () => {
    const mon = dayOfDate("2027-01-04");
    for (const people of [null, [1, 2]]) {
      const sum = new WorkloadSum(mon, 1, [{ id: 1, name: "Ann", group: null }, { id: 2, name: "Bob", group: null }], true);
      const read = await readTasks(db.pool, schema, admin(), { type: "task_c", filter: undefined, timeZone: "UTC", assignees: "owner", bid: "bid", start: "start", end: "due", people, personType: "person", ids: true, hoursPerDay: 8 }, 1, sum);
      assert.equal(read.cut, true);
      const g = sum.detailed();
      // t1 is the first task_c: Ann's 4 days; Bob's t2 is cut.
      assert.deepEqual(g.people.map((p) => p.weeks[0]!.tasks.length), [1, 0]);
      const grid = new WorkloadSum(mon, 1, [{ id: 1, name: "Ann", group: null }]);
      assert.equal((await readTasks(db.pool, schema, admin(), { type: "task_c", filter: undefined, timeZone: "UTC", assignees: "owner", bid: "bid", start: "start", end: "due", people, personType: "person", hoursPerDay: 8 }, 2, grid)).cut, true, "tasks with and without dates count together");
    }
  });

  test("an unknown time zone is refused, not a server error", async () => {
    const tasks: TasksModel = { type: "task_c", link: null, step: null, name: "name", status: null, start: "start", end: "due", dependencies: null, templates: null };
    const model: WorkloadModel = { person: "person", group: null, tasks: { assignees: "owner", bid: "bid", closed: [] }, bookings: null, hoursPerDay: 8 };
    await assert.rejects(readWorkload(db.pool, schema, admin(), { model, tasks }, { from: "2027-01-04", weeks: 1, timeZone: "Mars/Olympus" }), /unknown time zone/);
  });
});
