import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "./meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { migrate, MIGRATIONS_DIR } from "../db/migrate.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

// Names of built-in schema items per language (ADR-0122): the server's own items, the system columns and their
// overrides, and migration 0061 on a database from before it.
describe("built-in names per language", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};

  const call = async (method: "GET" | "PATCH", url: string, json?: unknown, who = "admin", headers: Record<string, string> = {}) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}`, ...headers }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as any };
  };
  const schemaOf = async (who: string, headers: Record<string, string> = {}, query = "") => (await call("GET", `/api/schema${query}`, undefined, who, headers)).body;
  const labels = (s: any, type: string, keys: string[]) => {
    const t = s.entityTypes.find((x: { key: string }) => x.key === type);
    return keys.map((k) => t.fields.find((f: { key: string }) => f.key === k)?.label);
  };
  const typeOf = (s: any, type: string) => s.entityTypes.find((x: { key: string }) => x.key === type);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "shot", label: "Shot", labelPlural: "Shots", names: { ru: "Шот" } });
    await meta.createEntityType(null, { key: "asset", label: "Asset", labelPlural: "Assets" });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.setLanguage(ann.id, "ru");
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await perms.saveRole("viewer", "Viewer", [{ entityType: "*", ops: ["view"], fields: { view: ["code"] } }]);
    await perms.assignRole("viewer", { userId: ann.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
  });
  after(async () => {
    await app?.close();
    await db?.drop();
  });

  test("the server's own items and the system columns read in every language", async () => {
    const en = await schemaOf("admin");
    const ru = await schemaOf("admin", { "accept-language": "ru" });
    assert.deepEqual([typeOf(en, "project").label, typeOf(en, "project").labelPlural], ["Project", "Projects"]);
    assert.deepEqual([typeOf(ru, "project").label, typeOf(ru, "project").labelPlural], ["Проект", "Проекты"]);
    assert.deepEqual(labels(en, "project", ["name", "thumbnail", "id", "created_at", "updated_at"]), ["Name", "Thumbnail", "ID", "Created", "Updated"]);
    assert.deepEqual(labels(ru, "project", ["name", "thumbnail", "id", "created_at", "updated_at"]), ["Название", "Превью", "ID", "Создано", "Обновлено"]);
    assert.deepEqual(labels(en, "shot", ["thumbnail", "project", "created_at"]), ["Thumbnail", "Project", "Created"]);
    assert.deepEqual(labels(ru, "shot", ["thumbnail", "project", "created_at"]), ["Превью", "Проект", "Создано"]);
    // The editor's names as stored carry the translations, like any field's.
    const stored = typeOf(await schemaOf("admin", {}, "?language=primary"), "shot").fields.find((f: { key: string }) => f.key === "created_at");
    assert.deepEqual([stored.label, stored.names, stored.builtin], ["Created", { ru: "Создано" }, true]);
  });

  test("an administrator renames a system column per type; the change is journaled and kept", async () => {
    const events = async () => Number((await db.pool.query("SELECT count(*) FROM events WHERE op = 'schema'")).rows[0].count);
    // Saving the name it already has stores nothing: the column keeps following the project type (checked below).
    const unchanged = await events();
    assert.equal((await call("PATCH", "/api/schema/entity-types/asset/fields/project", { label: "Project", names: { ru: "Проект" } })).status, 200);
    assert.equal(await events(), unchanged);
    assert.equal(Number((await db.pool.query("SELECT count(*) FROM builtin_field_names")).rows[0].count), 0);
    const before = await events();
    const r = await call("PATCH", "/api/schema/entity-types/shot/fields/created_at", { label: "Made", names: { ru: "Сделано", en: "Made on" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await events(), before + 1);
    const last = (await db.pool.query("SELECT changes FROM events WHERE op = 'schema' ORDER BY seq DESC LIMIT 1")).rows[0].changes;
    assert.deepEqual(last.field, [
      { entityType: "shot", key: "created_at", label: "Created", names: { ru: "Создано" } },
      { entityType: "shot", key: "created_at", label: "Made", names: { en: "Made on", ru: "Сделано" } },
    ]);
    assert.deepEqual(last.types, ["shot"]);
    assert.deepEqual(labels(await schemaOf("admin", { "accept-language": "ru" }), "shot", ["created_at"]), ["Сделано"]);
    assert.deepEqual(labels(await schemaOf("admin", { "accept-language": "en" }), "shot", ["created_at"]), ["Made on"]);
    assert.deepEqual(labels(await schemaOf("admin", {}, "?language=primary"), "shot", ["created_at"]), ["Made"]);
    // Other types keep the built-in names.
    assert.deepEqual(labels(await schemaOf("admin", { "accept-language": "ru" }), "asset", ["created_at"]), ["Создано"]);

    // A patch merges translations: removing Russian reads the label in Russian.
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/created_at", { names: { ru: null } })).status, 200);
    assert.deepEqual(labels(await schemaOf("admin", { "accept-language": "ru" }), "shot", ["created_at"]), ["Made"]);

    // The project column follows the project type's names until it is renamed itself.
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/project", { names: { ru: "Шоу" } })).status, 200);
    assert.equal((await call("PATCH", "/api/schema/entity-types/project", { label: "Show", names: { ru: "Сериал" } })).status, 200);
    const ru = await schemaOf("admin", { "accept-language": "ru" });
    assert.deepEqual(labels(ru, "asset", ["project"]), ["Сериал"]);
    assert.deepEqual(labels(ru, "shot", ["project"]), ["Шоу"]);
    assert.deepEqual(labels(await schemaOf("admin"), "shot", ["project"]), ["Project"], "the override keeps the label it had");

    // Only the name of a system column changes.
    for (const body of [{ description: "x" }, { required: true }, { label: "  " }, { label: "Made", settings: { default: 1 } }, {}]) {
      const bad = await call("PATCH", "/api/schema/entity-types/shot/fields/created_at", body);
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
    assert.equal((await call("PATCH", "/api/schema/entity-types/project/fields/project", { label: "P" })).status, 400, "the project type has no project column");
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/created_by", { label: "By" })).status, 400);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/created_at", { label: "X" }, "ann")).status, 403, "administrators only");
  });

  test("permissions are unaffected: a reader sees only the system columns and fields a role shows", async () => {
    const ru = await schemaOf("ann");
    const shot = typeOf(ru, "shot");
    assert.equal(shot.label, "Шот");
    assert.deepEqual(
      shot.fields.map((f: { key: string }) => f.key).sort(),
      shot.fields.filter((f: { key: string; builtin: boolean }) => f.builtin || f.key === "code").map((f: { key: string }) => f.key).sort(),
    );
    assert.equal(shot.fields.some((f: { key: string }) => f.key === "thumbnail"), false);
  });
});

describe("migration 0061: built-in names on a database from before it", { skip: skipWithoutDb }, () => {
  test("adds the missing Russian names once, journaled, and leaves an administrator's names alone", async () => {
    const db = await createTestDb({ migrate: false });
    const dir = await mkdtemp(join(tmpdir(), "coreline-migrations-"));
    try {
      for (const name of await readdir(MIGRATIONS_DIR)) if (name < "0061") await cp(join(MIGRATIONS_DIR, name), join(dir, name));
      const c = await db.pool.connect();
      try {
        await migrate(c, dir);
      } finally {
        c.release();
      }
      // A server set up before ADR-0122: the server's own items in English only, written as the code then did.
      await db.pool.query(`INSERT INTO entity_types (key, label, label_plural, project_scoped, table_name, core) VALUES
        ('project', 'Project', 'Projects', false, 'e_project', true), ('shot', 'Shot', 'Shots', true, 'e_shot', false),
        ('asset', 'Asset', 'Assets', true, 'e_asset', false), ('playlist', 'Playlist', 'Playlists', true, 'e_playlist', false)`);
      await db.pool.query(`INSERT INTO fields (entity_type, key, label, type, settings, names) VALUES
        ('project', 'name', 'Name', 'text', '{}', '{}'),
        ('project', 'thumbnail', 'Thumbnail', 'image', '{}', '{}'),
        ('shot', 'thumbnail', 'Thumbnail', 'image', '{}', '{"ru": "Картинка"}'),
        ('asset', 'thumbnail', 'Picture', 'image', '{}', '{}'),
        ('playlist', 'client_review', 'Show on client site', 'checkbox', '{}', '{}'),
        ('playlist', 'summary', 'Thumbnail', 'text', '{}', '{}')`);
      const version = Number((await db.pool.query("SELECT version FROM meta_version")).rows[0].version);
      const seq = Number((await db.pool.query("SELECT seq FROM journal_counter")).rows[0].seq);

      const m = await db.pool.connect();
      try {
        await migrate(m);
      } finally {
        m.release();
      }
      const types = (await db.pool.query("SELECT key, names, plural_names FROM entity_types WHERE key = 'project'")).rows[0];
      assert.deepEqual([types.names, types.plural_names], [{ ru: "Проект" }, { ru: "Проекты" }]);
      const fields = Object.fromEntries((await db.pool.query("SELECT entity_type || '.' || key AS k, names FROM fields")).rows.map((r) => [r.k, r.names]));
      assert.deepEqual(fields, {
        "project.name": { ru: "Название" },
        "project.thumbnail": { ru: "Превью" },
        "shot.thumbnail": { ru: "Картинка" },
        "asset.thumbnail": {},
        "playlist.client_review": { ru: "Показывать на сайте клиента" },
        "playlist.summary": {},
      });
      // One schema event, from the migration, with every change; versions moved.
      const events = (await db.pool.query("SELECT entity_type, op, source, changes FROM events WHERE seq > $1", [seq])).rows;
      assert.equal(events.length, 1);
      assert.deepEqual([events[0].entity_type, events[0].op, events[0].source], ["_schema", "schema", "migration"]);
      assert.equal(events[0].changes.builtinNames.length, 4);
      assert.deepEqual(events[0].changes.types, ["playlist", "project"]);
      assert.equal(Number((await db.pool.query("SELECT version FROM meta_version")).rows[0].version), version + 1);
      assert.deepEqual((await db.pool.query("SELECT entity_type FROM schema_type_versions WHERE version = $1 ORDER BY 1", [version + 1])).rows.map((r) => r.entity_type), ["playlist", "project"]);

      // Running its data step again changes nothing (an administrator's removal of a name would stay removed too).
      const sql = await readFile(join(MIGRATIONS_DIR, "0061_builtin_names.sql"), "utf8");
      await db.pool.query(sql.slice(sql.indexOf("DO $migration$")));
      assert.equal(Number((await db.pool.query("SELECT seq FROM journal_counter")).rows[0].seq), seq + 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await db.drop();
    }
  });
});
