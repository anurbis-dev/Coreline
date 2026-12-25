// First-start setup (ADR-0044): a fresh server gets the starter schema, roles and departments, once.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { ensureStarterSetup, parseAutomationDocument, starterLayoutFor, STARTER_RECORD_LAYOUTS, STARTER_DEPARTMENTS, STARTER_PROJECT_NAV, STARTER_FILTER_SECTIONS, STARTER_OVERVIEW, STARTER_MONEY_MODEL, STARTER_TASKS_MODEL, STARTER_WORKLOAD_MODEL } from "./starter.ts";
import { checkTasksModel } from "../tasks/model.ts";
import { panelSectionProblem } from "../data/aggregate.ts";
import { parseTree, treeNodeCondition } from "@coreline/shared";
import { seedLayout } from "../data/record-layouts.ts";
import { readFile } from "node:fs/promises";

describe("starter record layouts", () => {
  const field = (type: string, targets?: string[]) => ({ def: { type, ...(targets ? { targets } : {}) } });
  const types = (entries: Record<string, Record<string, ReturnType<typeof field>>>) =>
    ({ types: new Map(Object.entries(entries).map(([k, fields]) => [k, { fields: new Map(Object.entries(fields)) }])) }) as unknown as Parameters<typeof starterLayoutFor>[0];

  test("a schema without bookings or time logs keeps the tabs it has", () => {
    const schema = types({ person: { department: field("entity", ["department"]), email: field("text") }, task: { assignees: field("multi_entity", ["person"]) } });
    assert.deepEqual(starterLayoutFor(schema, "person", STARTER_RECORD_LAYOUTS.person!), { headerFields: ["department", "email"], tabs: ["link:task:assignees", "activity", "fields"] });
  });

  test("no link tab left, or no such type: no layout", () => {
    assert.equal(starterLayoutFor(types({ person: {} }), "person", STARTER_RECORD_LAYOUTS.person!), null);
    assert.equal(starterLayoutFor(types({}), "person", STARTER_RECORD_LAYOUTS.person!), null);
    // A field of the right name that does not link to people is not a tab.
    assert.equal(starterLayoutFor(types({ person: {}, task: { assignees: field("text") } }), "person", STARTER_RECORD_LAYOUTS.person!), null);
  });
});

describe("starter setup", { skip: skipWithoutDb }, () => {
  test("a server that already has a schema is left alone", async () => {
    const db = await createTestDb();
    try {
      const meta = new MetaService(db.pool);
      await meta.ensureBuiltins();
      await meta.createEntityType(null, { key: "shot", label: "Shot", labelPlural: "Shots" });
      assert.equal(await ensureStarterSetup(db.pool, meta, new PermissionService(db.pool)), false);
      assert.equal((await meta.load()).types.has("task"), false);
      assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM roles")).rows[0].n, 1, "only the built-in Administrator");
    } finally {
      await db.drop();
    }
  });

  describe("on a fresh server", () => {
    let db: TestDb;
    let app: FastifyInstance;
    let meta: MetaService;
    let perms: PermissionService;
    const tokens: Record<string, string> = {};

    const call = async (who: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, json?: unknown) => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
      return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
    };

    before(async () => {
      db = await createTestDb();
      meta = new MetaService(db.pool);
      await meta.ensureBuiltins();
      perms = new PermissionService(db.pool);
      assert.equal(await ensureStarterSetup(db.pool, meta, perms), true);
      const auth = new AuthService(db.pool);
      app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
      await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
      tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    });
    after(async () => {
      await app.close();
      await db.drop();
    });

    test("has the starter types, roles, rules and departments, with journal events", async () => {
      const schema = await meta.load();
      for (const key of ["project", "person", "department", "step", "asset", "shot", "task", "version", "playlist", "note", "published_file"]) {
        assert.ok(schema.types.has(key), key);
      }
      const roles = (await db.pool.query("SELECT key FROM roles ORDER BY key")).rows.map((r) => r.key);
      assert.deepEqual(roles, ["admin", "artist", "finance", "lead", "producer"]);
      const rules = (await db.pool.query("SELECT key FROM notification_rules ORDER BY key")).rows.map((r) => r.key);
      assert.ok(rules.includes("task_assigned") && rules.includes("note_to"));
      const departments = await call("admin", "POST", "/api/query", { type: "department", sort: [{ field: "name" }] });
      assert.equal(departments.status, 200, JSON.stringify(departments.body));
      assert.deepEqual(
        departments.body.records.map((r: { fields: { name: string } }) => r.fields.name),
        STARTER_DEPARTMENTS.map((d) => d.name).sort(),
      );
      const events = await db.pool.query("SELECT count(*)::int AS n FROM events WHERE entity_type = 'department' AND op = 'create'");
      assert.equal(events.rows[0].n, STARTER_DEPARTMENTS.length);
    });

    test("orders the project bar, readable by every signed-in user (ADR-0045)", async () => {
      const auth = new AuthService(db.pool);
      await auth.createUser({ login: "artist1", name: "Artist", password: "artist-password" });
      tokens.artist1 = (await auth.login("artist1", "artist-password"))!.token;
      const res = await call("admin", "GET", "/api/ui-settings");
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.settings["ui.projectNav"], { tabs: STARTER_PROJECT_NAV });
      // The Filters panel's default sections (ADR-0048): every starter one exists in the starter schema.
      assert.deepEqual(res.body.settings["ui.filterSections"], STARTER_FILTER_SECTIONS);
      // The starter task model (ADR-0058) fits the starter schema.
      assert.deepEqual(res.body.settings["tasks.model"], STARTER_TASKS_MODEL);
      // The starter workload model (ADR-0064) fits it too.
      assert.deepEqual(res.body.settings["workload.model"], STARTER_WORKLOAD_MODEL);
      // And the money model (ADR-0088), with its finance fields hidden from everyone without the ability.
      assert.deepEqual(res.body.settings["money.model"], STARTER_MONEY_MODEL);
      const finance = (await db.pool.query("SELECT abilities FROM roles WHERE key = 'finance'")).rows[0].abilities;
      assert.deepEqual(finance, ["finance"]);
      const loaded = await new MetaService(db.pool).load();
      for (const [type, list] of Object.entries(STARTER_FILTER_SECTIONS)) {
        // A tree (ADR-0094) is counted as the panel counts it: its top level, and a level under a node.
        const sections = list.flatMap((sec) => {
          const tree = parseTree(sec.field);
          if (!tree) return [sec];
          return [
            { key: sec.field, field: tree.fields[0]!, group: sec.field, ...(tree.scope ? { within: tree.scope } : {}) },
            { key: `${sec.field}#none`, field: tree.fields[1]!, group: sec.field, within: treeNodeCondition(tree, 0, null) },
          ];
        });
        assert.ok(list.every((sec) => panelSectionProblem(loaded, type, sec) === null), type);
        const counts = await call("admin", "POST", "/api/group-counts", { type, sections });
        assert.equal(counts.status, 200, `${type}: ${JSON.stringify(counts.body)}`);
      }
      // A user with no role sees no project types, so none is named to them.
      const artist = await call("artist1", "GET", "/api/ui-settings");
      assert.equal(artist.status, 200, JSON.stringify(artist.body));
      // Overview widgets of types they cannot see yet are left out; the project-wide ones (activity, team) stay.
      const projectWide = { widgets: STARTER_OVERVIEW.widgets.filter((w) => w.key === "activity" || w.key === "team"), projects: {} };
      assert.deepEqual(artist.body.settings, { "ui.projectNav": { tabs: [] }, "ui.filterSections": {}, "tasks.model": null, "ui.overview": projectWide, "workload.model": null, "calendar.holidays": [], "money.model": null, "money.finance": false, "ui.embedHosts": [] });
      // Only the public settings: limits and the note mirror stay with administrators.
      assert.equal((await call("artist1", "GET", "/api/settings")).status, 403);
      const anonymous = await app.inject({ method: "GET", url: "/api/ui-settings" });
      assert.equal(anonymous.statusCode, 401);
    });

    test("syncs review status and shows the latest version (ADR-0096)", async () => {
      const doc = parseAutomationDocument(JSON.parse(await readFile(new URL("../../../../templates/automation-rules.json", import.meta.url), "utf8")));
      const listed = await call("admin", "GET", "/api/automation/rules");
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      const rules = listed.body.rules as Array<{ key: string; enabled: boolean; broken: string | null }>;
      assert.deepEqual(rules.map((r) => r.key), doc.map((r) => r.key));
      assert.ok(rules.every((r) => r.enabled && r.broken === null), JSON.stringify(rules));
      const journaled = await db.pool.query("SELECT count(*)::int AS n, count(actor_id)::int AS actors FROM events WHERE entity_type = '_automation' AND op = 'create'");
      assert.deepEqual(journaled.rows[0], { n: doc.length, actors: 0 });

      const p = { type: "project", ref: "p" };
      const made = await call("admin", "POST", "/api/batch", {
        ops: [
          { op: "create", type: "project", ref: "p", fields: { name: "Review", code: "review" } },
          { op: "create", type: "shot", ref: "s", fields: { project: p, code: "sh010" } },
          { op: "create", type: "task", ref: "a", fields: { project: p, name: "anim", entity: { type: "shot", ref: "s" } } },
          { op: "create", type: "task", ref: "c", fields: { project: p, name: "comp", entity: { type: "shot", ref: "s" } } },
        ],
      });
      assert.equal(made.status, 200, JSON.stringify(made.body));
      const [project, shot, anim, comp] = made.body.records.map((r: { id: number }) => r.id) as [number, number, number, number];
      const get = async (type: string, id: number) => (await call("admin", "POST", "/api/query", { type, filter: { field: "id", op: "is", value: id } })).body.records[0].fields;
      const at = { type: "project", id: project };

      // Submitting a version (Pending review by default) moves its task to Pending review, and the shot In progress.
      const v1 = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: at, code: "sh010_anim_v001", task: { type: "task", id: anim }, entity: { type: "shot", id: shot } } }] });
      assert.equal(v1.status, 200, JSON.stringify(v1.body));
      assert.equal((await get("task", anim)).status, "rev");
      assert.equal((await get("shot", shot)).status, "ip");
      const v2 = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: at, code: "sh010_anim_v002", task: { type: "task", id: anim }, entity: { type: "shot", id: shot } } }] });
      const v2rec = v2.body.records[0] as { id: number; version: number };
      let fields = await get("shot", shot);
      assert.equal(fields.latest_version_code, "sh010_anim_v002");
      assert.equal(fields.latest_version_status, "pend");
      assert.equal((await get("task", anim)).latest_version_code, "sh010_anim_v002");
      assert.equal((await get("task", comp)).latest_version_code, null);

      // A retake, then an approval, of the version move the task the same way.
      const setStatus = async (id: number, version: number, status: string) => {
        const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "version", id, version, fields: { status } }] });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        return r.body as { records: Array<{ version: number }> };
      };
      const retake = await setStatus(v2rec.id, v2rec.version, "rtk");
      assert.equal((await get("task", anim)).status, "rtk");
      await setStatus(v2rec.id, retake.records[0]!.version, "apr");
      assert.equal((await get("task", anim)).status, "apr");
      assert.equal((await get("shot", shot)).latest_version_status, "apr");
      // Approved tasks do not finish a shot; Final ones (or Omitted) do, in the same transaction, undone together.
      assert.equal((await get("shot", shot)).status, "ip");
      const tasks = await call("admin", "POST", "/api/query", { type: "task", filter: { field: "id", op: "in", value: [anim, comp] }, sort: [{ field: "id" }] });
      const [ta, tc] = tasks.body.records as Array<{ version: number }>;
      const fin = await call("admin", "POST", "/api/batch", {
        ops: [
          { op: "update", type: "task", id: anim, version: ta!.version, fields: { status: "fin" } },
          { op: "update", type: "task", id: comp, version: tc!.version, fields: { status: "omt" } },
        ],
      });
      assert.equal(fin.status, 200, JSON.stringify(fin.body));
      fields = await get("shot", shot);
      assert.equal(fields.status, "fin");
      const byRule = await db.pool.query("SELECT source, rule_id IS NOT NULL AS ruled FROM events WHERE entity_type = 'shot' AND entity_id = $1 AND op = 'update' ORDER BY seq DESC LIMIT 1", [shot]);
      assert.deepEqual(byRule.rows[0], { source: "automation", ruled: true });
      const undo = await call("admin", "POST", "/api/undo", { tx: fin.body.seq.first });
      assert.equal(undo.status, 200, JSON.stringify(undo.body));
      assert.equal((await get("shot", shot)).status, "ip");

      // Again, then: a version on a closed task leaves it closed; reopened work takes a Final shot back to In progress;
      // an Omitted shot is not made Final by its tasks.
      const write = async (type: string, id: number, fieldsToSet: Record<string, unknown>) => {
        const cur = (await call("admin", "POST", "/api/query", { type, filter: { field: "id", op: "is", value: id } })).body.records[0] as { version: number };
        const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type, id, version: cur.version, fields: fieldsToSet }] });
        assert.equal(r.status, 200, JSON.stringify(r.body));
      };
      await write("task", anim, { status: "fin" });
      await write("task", comp, { status: "omt" });
      assert.equal((await get("shot", shot)).status, "fin");
      const late = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: at, code: "sh010_comp_v001", task: { type: "task", id: comp }, entity: { type: "shot", id: shot } } }] });
      assert.equal(late.status, 200, JSON.stringify(late.body));
      assert.equal((await get("task", comp)).status, "omt");
      await write("task", anim, { status: "rtk" });
      assert.equal((await get("shot", shot)).status, "ip");
      await write("shot", shot, { status: "omt" });
      await write("task", anim, { status: "fin" });
      assert.equal((await get("shot", shot)).status, "omt");
    });

    test("imports rule sets: taken keys and rules that do not fit are skipped (ADR-0096)", async () => {
      const doc = parseAutomationDocument(JSON.parse(await readFile(new URL("../../../../templates/automation-rules.json", import.meta.url), "utf8")));
      // Again on a server that has them: nothing new.
      const again = await call("admin", "POST", "/api/automation/import", { rules: doc });
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.deepEqual(again.body.created, []);
      assert.deepEqual(again.body.skipped.map((s: { key: string }) => s.key), doc.map((r) => r.key));

      const fresh = { key: "playlist_closed_stamp", name: "Close", type: "playlist", definition: { triggers: [{ on: "update", fields: ["status"] }], actions: [{ target: "self", set: { status: "closed" } }] } };
      const misfit = { key: "shot_bad", name: "Bad", type: "shot", definition: { triggers: [{ on: "create" }], actions: [{ target: "self", set: { status: "nope" } }] } };
      const dry = await call("admin", "POST", "/api/automation/import", { rules: [fresh, misfit, fresh], dryRun: true });
      assert.equal(dry.status, 200, JSON.stringify(dry.body));
      assert.deepEqual(dry.body.created.map((r: { key: string }) => r.key), ["playlist_closed_stamp"]);
      assert.deepEqual(dry.body.skipped.map((s: { key: string }) => s.key), ["shot_bad", "playlist_closed_stamp"]);
      assert.equal((await call("admin", "GET", "/api/automation/rules/playlist_closed_stamp")).status, 404, "a dry run writes nothing");

      const real = await call("admin", "POST", "/api/automation/import", { rules: [fresh, misfit], enabled: false });
      assert.equal(real.status, 201, JSON.stringify(real.body));
      assert.deepEqual(real.body.created.map((r: { key: string; enabled: boolean }) => [r.key, r.enabled]), [["playlist_closed_stamp", false]]);
      assert.match(real.body.skipped[0].reason, /does not fit the schema/);
      // A deleted rule's key stays reserved: importing it again skips it.
      assert.equal((await call("admin", "DELETE", "/api/automation/rules/playlist_closed_stamp")).status, 200);
      const reserved = await call("admin", "POST", "/api/automation/import", { rules: [fresh] });
      assert.deepEqual(reserved.body.skipped, [{ key: "playlist_closed_stamp", reason: "the key belonged to a deleted rule" }]);

      const auth = new AuthService(db.pool);
      await auth.createUser({ login: "importer", name: "Importer", password: "importer-password" });
      tokens.importer = (await auth.login("importer", "importer-password"))!.token;
      assert.equal((await call("importer", "POST", "/api/automation/import", { rules: [] })).status, 403);
    });

    test("running it again changes nothing", async () => {
      assert.equal(await ensureStarterSetup(db.pool, meta, perms), false);
      const n = await db.pool.query("SELECT count(*)::int AS n FROM e_department");
      assert.equal(n.rows[0].n, STARTER_DEPARTMENTS.length);
    });

    test("a person's page opens on their tasks, bookings and time, studio-wide for everyone (ADR-0095)", async () => {
      const got = await call("admin", "GET", "/api/record-layout?type=person");
      assert.equal(got.status, 200, JSON.stringify(got.body));
      assert.deepEqual(got.body.page, { layout: STARTER_RECORD_LAYOUTS.person, role: null, project: null });
      assert.equal(got.body.form, null);
      // Journaled like the rest of the starter: by the server, no actor.
      const events = await db.pool.query("SELECT actor_id, op, changes FROM events WHERE entity_type = '_record_layout'");
      assert.equal(events.rowCount, 1);
      assert.equal(events.rows[0].actor_id, null);
      assert.equal(events.rows[0].op, "create");
      assert.deepEqual(events.rows[0].changes.slot, { entityType: "person", kind: "page", project: null, role: null });
      // A slot that holds a layout is never overwritten by the starter.
      const schema = await meta.load();
      const slot = { entityType: "person", kind: "page" as const, project: null, role: null };
      assert.equal(await seedLayout(db.pool, schema, slot, { tabs: ["activity"] }), false);
      assert.deepEqual((await call("admin", "GET", "/api/record-layout?type=person")).body.page.layout, STARTER_RECORD_LAYOUTS.person);
      // A role slot is still free for a role layout over it (roles later, ADR-0069).
      assert.equal(await seedLayout(db.pool, schema, { ...slot, role: "artist" }, { tabs: ["link:task:assignees", "activity"] }), true);
      const list = await call("admin", "GET", "/api/record-layouts?type=person");
      assert.equal(list.status, 200, JSON.stringify(list.body));
      await db.pool.query("DELETE FROM record_layouts WHERE role_id IS NOT NULL");
    });

    test("the artist role: my projects only, status of my own tasks, my own versions", async () => {
      const auth = new AuthService(db.pool);
      const seed = await call("admin", "POST", "/api/batch", {
        ops: [
          { op: "create", type: "person", ref: "ann", fields: { name: "Ann" } },
          { op: "create", type: "person", ref: "bob", fields: { name: "Bob" } },
          { op: "create", type: "project", ref: "moon", fields: { name: "Moon", code: "moon" } },
          { op: "create", type: "project", ref: "sun", fields: { name: "Sun", code: "sun" } },
          { op: "create", type: "task", ref: "mine", fields: { project: { type: "project", ref: "moon" }, name: "mine", assignees: [{ type: "person", ref: "ann" }] } },
          { op: "create", type: "task", fields: { project: { type: "project", ref: "moon" }, name: "theirs", assignees: [{ type: "person", ref: "bob" }] } },
          { op: "create", type: "task", fields: { project: { type: "project", ref: "sun" }, name: "elsewhere" } },
          { op: "create", type: "version", fields: { project: { type: "project", ref: "moon" }, code: "bob_v001", artist: { type: "person", ref: "bob" } } },
        ],
      });
      assert.equal(seed.status, 200, JSON.stringify(seed.body));
      const id = (i: number) => seed.body.records[i].id as number;
      const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1", person: { type: "person", id: id(0) } });
      await perms.assignRole("artist", { userId: ann.id });
      await db.pool.query("INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)", [id(2), ann.id]);
      await perms.bump();
      tokens.ann = (await auth.login("ann", "ann-password-1"))!.token;

      const tasks = await call("ann", "POST", "/api/query", { type: "task", sort: [{ field: "name" }] });
      assert.deepEqual(tasks.body.records.map((r: { fields: { name: string } }) => r.fields.name), ["mine", "theirs"]);
      // Updates name the version they change; read it as the administrator.
      const versionOf = async (type: string, recordId: number) =>
        (await call("admin", "POST", "/api/query", { type, filter: { field: "id", op: "is", value: recordId } })).body.records[0].version as number;
      const update = async (type: string, recordId: number, fields: Record<string, unknown>) =>
        call("ann", "POST", "/api/batch", { ops: [{ op: "update", type, id: recordId, version: await versionOf(type, recordId), fields }] });
      const own = await update("task", id(4), { status: "ip" });
      assert.equal(own.status, 200, JSON.stringify(own.body));
      assert.equal((await update("task", id(4), { name: "renamed" })).status, 403, "only status and description");
      // A record outside the user's edit rows answers like a missing one (409), so it reveals nothing.
      assert.equal((await update("task", id(5), { status: "ip" })).status, 409, "not someone else's task");

      // A version Ann creates is hers (artist defaults to her), so she may edit it; Bob's she may not.
      const created = await call("ann", "POST", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: { type: "project", id: id(2) }, code: "ann_v001" } }] });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const annVersion = created.body.records[0].id as number;
      const mine = await update("version", annVersion, { description: "ok" });
      assert.equal(mine.status, 200, JSON.stringify(mine.body));
      assert.equal((await update("version", id(7), { description: "no" })).status, 409);
      // Departments and people are readable.
      assert.equal((await call("ann", "POST", "/api/query", { type: "department" })).body.records.length, STARTER_DEPARTMENTS.length);

      // Time logs (ADR-0059): on in a new project; Ann logs her own time (person and date default), not Bob's.
      assert.deepEqual((await call("ann", "GET", "/api/ui-settings")).body.settings["tasks.model"].timeLogs, STARTER_TASKS_MODEL.timeLogs);
      const log = await call("ann", "POST", "/api/batch", { ops: [{ op: "create", type: "time_log", fields: { project: { type: "project", id: id(2) }, task: { type: "task", id: id(4) }, duration: 5400 } }] });
      assert.equal(log.status, 200, JSON.stringify(log.body));
      assert.deepEqual(log.body.records[0].fields.person, { type: "person", id: id(0) });
      assert.equal(typeof log.body.records[0].fields.date, "string");
      const forBob = await call("ann", "POST", "/api/batch", { ops: [{ op: "create", type: "time_log", fields: { project: { type: "project", id: id(2) }, task: { type: "task", id: id(4) }, person: { type: "person", id: id(1) }, duration: 60 } }] });
      assert.equal(forBob.status, 403, JSON.stringify(forBob.body));
      assert.equal((await update("time_log", log.body.records[0].id, { duration: 3600 })).status, 200, "her own log she may fix");
      // The logged total on the task, through the summary column (ADR-0020).
      const total = await call("ann", "POST", "/api/query", {
        type: "task",
        filter: { field: "id", op: "is", value: id(4) },
        columns: [{ key: "logged", summary: { type: "time_log", via: "task", op: "sum", field: "duration" } }],
      });
      assert.equal(total.body.records[0].columns.logged, 3600);

      // Workload (ADR-0064): Ann's task (4 days bid over Mon 2027-01-04 .. Thu 2027-01-07) and a day of leave.
      const admin = async (type: string, rid: number, fields: Record<string, unknown>) => {
        const version = (await call("admin", "GET", `/api/records/${type}/${rid}`)).body.version;
        return call("admin", "POST", "/api/batch", { ops: [{ op: "update", type, id: rid, version, fields }] });
      };
      assert.equal((await admin("task", id(4), { assignees: [{ type: "person", id: id(0) }], bid: 4, start: "2027-01-04", due: "2027-01-07" })).status, 200);
      const leave = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "booking", fields: { person: { type: "person", id: id(0) }, kind: "leave", from: "2027-01-08", to: "2027-01-08" } }] });
      assert.equal(leave.status, 200, JSON.stringify(leave.body));
      const grid = await call("admin", "POST", "/api/workload", { from: "2027-01-06", weeks: 2, people: [id(0)] });
      assert.equal(grid.status, 200, JSON.stringify(grid.body));
      assert.deepEqual(grid.body.weeks, ["2027-01-04", "2027-01-11"], "weeks start on Monday");
      const week = grid.body.people[0].weeks[0];
      assert.deepEqual([week.taskDays, week.leave, week.capacity, week.load, week.over], [4, 1, 4, 1, false]);
      assert.equal(week.count, 1);
      assert.equal(week.tasks, undefined, "the grid carries sums; a cell's tasks are read when it is opened");
      // The cell read (ADR-0064 amendment of 2026-12-22): the same sums, the task by name, and the day of leave.
      const cell = await call("admin", "POST", "/api/workload/cell", { week: "2027-01-06", person: id(0) });
      assert.equal(cell.status, 200, JSON.stringify(cell.body));
      assert.deepEqual(cell.body.cell, week);
      assert.deepEqual(cell.body.tasks.map((t: { id: number; days: number; name: string | null }) => [t.id, t.days, typeof t.name]), [[id(4), 4, "string"]]);
      assert.deepEqual(cell.body.bookings.map((b: { id: number }) => b.id), [leave.body.records[0].id]);
      assert.equal((await call("admin", "POST", "/api/workload/cell", { week: "2027-01-06", person: 999999 })).status, 404);
      assert.equal((await call("admin", "POST", "/api/workload/cell", { week: "soon", person: id(0) })).status, 400);
      // Ann reads her own cell under her permissions.
      const annCell = await call("ann", "POST", "/api/workload/cell", { week: "2027-01-04", person: id(0) });
      assert.equal(annCell.status, 200, JSON.stringify(annCell.body));
      assert.equal(annCell.body.cell.leave, 1);
      assert.equal(grid.body.people[0].weeks[1].taskDays, 0);
      // Every person (no list): the tasks are read without narrowing them in SQL, and Ann's row is the same.
      const all = await call("admin", "POST", "/api/workload", { from: "2027-01-06", weeks: 2 });
      assert.equal(all.status, 200, JSON.stringify(all.body));
      const annRow = all.body.people.find((p: { id: number }) => p.id === id(0));
      assert.deepEqual(annRow.weeks, grid.body.people[0].weeks);
      assert.equal(all.body.truncated, false);
      // Ann sees her own bookings and load; the model is checked when saved.
      assert.equal((await call("ann", "POST", "/api/workload", { from: "2027-01-04", weeks: 1, people: [id(0)] })).body.people[0].weeks[0].leave, 1);
      assert.equal((await call("admin", "PATCH", "/api/settings", { "workload.model": { person: "person", tasks: { assignees: "status", bid: "bid" } } })).status, 400, "assignees must link to people");
      // A closed task no longer counts.
      assert.equal((await admin("task", id(4), { status: "fin" })).status, 200);
      assert.equal((await call("admin", "POST", "/api/workload", { from: "2027-01-04", weeks: 1, people: [id(0)] })).body.people[0].weeks[0].taskDays, 0);
      assert.equal((await call("admin", "PATCH", "/api/settings", { "workload.model": { ...STARTER_WORKLOAD_MODEL, tasks: { ...STARTER_WORKLOAD_MODEL.tasks, closed: ["nope"] } } })).status, 400, "closed values are statuses");
      // The setting is checked against the schema.
      const bad = async (timeLogs: Record<string, unknown>) =>
        (await call("admin", "PATCH", "/api/settings", { "tasks.model": { ...STARTER_TASKS_MODEL, timeLogs: { ...STARTER_TASKS_MODEL.timeLogs, ...timeLogs } } })).status;
      assert.equal(await bad({ askOn: ["nope"] }), 400, "a status the task does not have");
      assert.equal(await bad({ duration: "date" }), 400, "a date is not a duration");
      assert.equal(await bad({ task: "person" }), 400, "the task link must link to tasks");
      assert.equal(await bad({ type: "nothing" }), 400);
      assert.equal(await bad({ extra: "x" }), 400);
      // Without a status, time logs work as long as nothing asks on a status.
      const noStatus = { ...STARTER_TASKS_MODEL, status: null, timeLogs: { ...STARTER_TASKS_MODEL.timeLogs!, askOn: [] } };
      assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": noStatus })).status, 200);
      assert.deepEqual((await call("ann", "GET", "/api/ui-settings")).body.settings["tasks.model"].timeLogs, noStatus.timeLogs);
      assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL })).status, 200);
      // A time log key gone stale switches off only time logs, not templates.
      const schema = await meta.load();
      const stale = { ...STARTER_TASKS_MODEL, timeLogs: { ...STARTER_TASKS_MODEL.timeLogs!, askOn: ["gone"] } };
      assert.match(checkTasksModel(schema, stale) ?? "", /askOn/);
      assert.equal(checkTasksModel(schema, stale, { timeLogs: false }), null);
    });
  });
});
