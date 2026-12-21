// Project members (ADR-0022): who works on a project, their roles in it, "my projects", and copying a project's
// settings to a new one. Membership changes are journaled as "_member" events and refresh compiled permissions.

import type pg from "pg";
import { DEFAULTS_LOCK } from "../data/view-defaults.ts";
import { LAYOUTS_LOCK } from "../data/record-layouts.ts";
import type { Access } from "../auth/permissions.ts";
import type { PermissionService } from "../auth/permissions.ts";
import { appendEvents, EventBuffer, inTransaction, notifyEvents, type NewEvent } from "../journal.ts";
import { PROJECT_TYPE, bumpMetaVersion, schemaChange, tableFor } from "../meta/meta.ts";
import { queryRecords } from "../data/query.ts";
import { applyBatch, type WriteOp } from "../data/write.ts";
import type { StoredRecord } from "../data/records.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { loadSettings, updateSettingsIn } from "../settings.ts";
import { templateModel } from "../tasks/templates.ts";
import { MAX_VIEWS_PER_USER } from "../data/views.ts";
import { isEntityRef, type EntityRef } from "@coreline/shared";
import type { Widget } from "../api/overview.ts";

/** The task template field listing the projects a template is for (fixed by ADR-0058). */
const TEMPLATE_PROJECTS = "projects";

export class MemberError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Member {
  user: { id: number; login: string; name: string; active: boolean };
  /** Roles the user has in this project (assigned to them directly for this project). */
  roles: string[];
  addedAt: string;
}

async function projectExists(db: pg.Pool | pg.ClientBase, id: number): Promise<void> {
  const r = await db.query(`SELECT 1 FROM "${tableFor(PROJECT_TYPE)}" WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!r.rowCount) throw new MemberError(404, `project ${id} does not exist`);
}

/** Members of a project the reader may see. */
export async function listMembers(pool: pg.Pool, access: Access, projectId: number): Promise<Member[]> {
  const visible = await queryRecords(pool, access.schema, { type: PROJECT_TYPE, filter: { field: "id", op: "is", value: projectId }, limit: 1 }, access);
  if (!visible.records.length) throw new MemberError(404, `project ${projectId} does not exist`);
  const r = await pool.query(
    `SELECT u.id, u.login, u.name, u.active, m.added_at,
            coalesce(array_agg(ro.key ORDER BY ro.key) FILTER (WHERE ro.key IS NOT NULL), '{}') AS roles
     FROM project_members m JOIN users u ON u.id = m.user_id
     LEFT JOIN role_assignments ra ON ra.user_id = u.id AND ra.project_id = m.project_id
     LEFT JOIN roles ro ON ro.id = ra.role_id
     WHERE m.project_id = $1 GROUP BY u.id, m.added_at ORDER BY lower(u.name), u.id`,
    [projectId],
  );
  return r.rows.map((x) => ({ user: { id: Number(x.id), login: x.login, name: x.name, active: x.active }, roles: x.roles, addedAt: String(x.added_at) }));
}

async function journal(c: pg.ClientBase, actorId: number | null, projectId: number, changes: Record<string, unknown>): Promise<void> {
  const { last } = await appendEvents(c, actorId, [{ entityType: "_member", entityId: projectId, op: "update", projectId, changes }]);
  await notifyEvents(c, last);
}

/** Adds a user to a project, or updates their project roles (the given list replaces the old one). */
export async function setMember(
  pool: pg.Pool,
  perms: PermissionService,
  actorId: number | null,
  projectId: number,
  userId: number,
  roles?: string[],
): Promise<void> {
  await inTransaction(pool, async (c) => {
    await projectExists(c, projectId);
    const u = await c.query("SELECT 1 FROM users WHERE id = $1", [userId]);
    if (!u.rowCount) throw new MemberError(404, `user ${userId} does not exist`);
    const before = await c.query("SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, userId]);
    await c.query("INSERT INTO project_members (project_id, user_id, added_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [projectId, userId, actorId]);
    let oldRoles: string[] = [];
    if (roles !== undefined) {
      const known = await c.query("SELECT id, key FROM roles WHERE key = ANY($1)", [roles]);
      const missing = roles.filter((k) => !known.rows.some((r) => r.key === k));
      if (missing.length) throw new MemberError(400, `unknown roles: ${missing.join(", ")}`);
      oldRoles = (
        await c.query("SELECT ro.key FROM role_assignments ra JOIN roles ro ON ro.id = ra.role_id WHERE ra.user_id = $1 AND ra.project_id = $2 ORDER BY ro.key", [userId, projectId])
      ).rows.map((r) => r.key);
      await c.query("DELETE FROM role_assignments WHERE user_id = $1 AND project_id = $2", [userId, projectId]);
      for (const r of known.rows) await c.query("INSERT INTO role_assignments (role_id, user_id, project_id) VALUES ($1, $2, $3)", [r.id, userId, projectId]);
    }
    await journal(c, actorId, projectId, { member: [before.rowCount ? { user: userId, roles: oldRoles } : null, { user: userId, ...(roles ? { roles: [...roles].sort() } : {}) }] });
  });
  await perms.bump();
}

/** Removes a user from a project, with their roles in it. */
export async function removeMember(pool: pg.Pool, perms: PermissionService, actorId: number | null, projectId: number, userId: number): Promise<void> {
  await inTransaction(pool, async (c) => {
    const r = await c.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, userId]);
    if (!r.rowCount) throw new MemberError(404, `user ${userId} is not a member of project ${projectId}`);
    await c.query("DELETE FROM role_assignments WHERE user_id = $1 AND project_id = $2", [userId, projectId]);
    await journal(c, actorId, projectId, { member: [{ user: userId }, null] });
  });
  await perms.bump();
}

/** The projects the reader is a member of and may see, named by the project type's display field. */
export async function myProjects(pool: pg.Pool, access: Access): Promise<Array<{ id: number; display: string | null; fields: Record<string, unknown> }>> {
  if (!access.myProjects.length) return [];
  const t = access.schema.types.get(PROJECT_TYPE);
  if (!t) return [];
  const r = await queryRecords(
    pool,
    access.schema,
    { type: PROJECT_TYPE, filter: { field: "id", op: "in", value: { myProjects: true } }, ...(t.displayField ? { sort: [{ field: t.displayField }] } : {}), limit: 1000 },
    access,
  );
  return r.records.map((rec) => ({ id: rec.id, display: t.displayField ? ((rec.fields[t.displayField] as string | null) ?? null) : null, fields: rec.fields }));
}

export interface CopyOptions {
  /** The members and their project roles. */
  members?: boolean;
  /** Shared saved views of the source, copied for the target and owned by the caller, with its default view slots and its record layouts (ADR-0065, ADR-0069). */
  views?: boolean;
  /** The source's own overview list (`ui.overview.projects`), when it has one. */
  overview?: boolean;
  /** Task templates limited to the source's projects also apply to the target (journaled record updates). */
  taskTemplates?: boolean;
}

export interface CopyResult {
  pipeline: boolean;
  entityTypes: number;
  fields: number;
  members: number;
  views: number;
  /** Record page and create form layout slots copied (ADR-0069). */
  layouts: number;
  overview: boolean;
  taskTemplates: number;
}

/**
 * Starts a project from another one's settings (ADR-0022, ADR-0063): its pipeline configuration override (path
 * templates, software, pinning), its entity type and field switches (ADR-0031), and as chosen its members with their
 * project roles, shared views, overview and task templates. One transaction: the task templates' updates are a batch
 * whose transaction also holds the rest.
 */
export async function copyProjectSettings(
  pool: pg.Pool,
  perms: PermissionService,
  schema: LoadedSchema,
  access: Access,
  to: number,
  from: number,
  options: CopyOptions = {},
): Promise<CopyResult & { tx?: number }> {
  if (to === from) throw new MemberError(400, "a project cannot copy itself");
  await projectExists(pool, to);
  await projectExists(pool, from);
  const ops = options.taskTemplates ? await templateOps(pool, schema, { type: PROJECT_TYPE, id: to }, from) : [];
  let result: CopyResult | null = null;
  let tx: number | undefined;
  if (ops.length) {
    const r = await applyBatch(pool, schema, access.user.id, ops, access, {
      maxOps: ops.length,
      lockMeta: true,
      verify: async (c, _records, journal) => {
        result = await copyIn(c, access.user.id, to, from, options, journal);
      },
    });
    tx = r.seq?.first;
  } else
    result = await inTransaction(pool, async (c) => {
      const journal: NewEvent[] = [];
      const copied = await copyIn(c, access.user.id, to, from, options, journal);
      const events = new EventBuffer();
      for (const e of journal) events.add(e);
      await events.flush(c, access.user.id);
      return copied;
    });
  await perms.bump();
  return { ...(result as unknown as CopyResult), taskTemplates: ops.length, ...(tx !== undefined ? { tx } : {}) };
}

/**
 * A new project from another one (ADR-0063): created through the normal batch (journaled, defaults applied, undoable
 * as one transaction) with the chosen settings copied in the same transaction, so a failed copy leaves no project.
 */
export async function projectFromTemplate(
  pool: pg.Pool,
  perms: PermissionService,
  schema: LoadedSchema,
  access: Access,
  from: number,
  fields: Record<string, unknown>,
  options: CopyOptions = {},
): Promise<{ project: StoredRecord; copied: CopyResult; tx: number | undefined }> {
  await projectExists(pool, from);
  const templates = options.taskTemplates ? await templateOps(pool, schema, { type: PROJECT_TYPE, ref: "new" }, from) : [];
  let copied: CopyResult | null = null;
  const r = await applyBatch(pool, schema, access.user.id, [{ op: "create", type: PROJECT_TYPE, ref: "new", fields }, ...templates], access, {
    maxOps: 1 + templates.length,
    lockMeta: true,
    verify: async (c, records, journal) => {
      copied = await copyIn(c, access.user.id, records[0]!.id, from, options, journal);
    },
  });
  await perms.bump();
  return { project: r.records[0]!, copied: { ...(copied as unknown as CopyResult), taskTemplates: templates.length }, tx: r.seq?.first };
}

/** Updates that add `project` to the task templates limited to projects that include `from` (ADR-0058). */
async function templateOps(pool: pg.Pool, schema: LoadedSchema, project: { type: string; id: number } | { type: string; ref: string }, from: number): Promise<WriteOp[]> {
  // Only a model that fits the schema as it is: a retired or retyped field names nothing to write.
  const model = await templateModel(pool, schema);
  if (!model) return [];
  const type = model.templates.type;
  const ops: WriteOp[] = [];
  const found: Array<{ id: number; version: number; current: EntityRef[] }> = [];
  let cursor: string | null = null;
  do {
    // Templates are configuration: read whatever the caller may see of them, as task templates are (ADR-0058).
    const page: Awaited<ReturnType<typeof queryRecords>> = await queryRecords(pool, schema, {
      type,
      filter: { field: TEMPLATE_PROJECTS, op: "contains", value: { type: PROJECT_TYPE, id: from } },
      limit: 1000,
      cursor,
    });
    for (const rec of page.records) {
      const current = (Array.isArray(rec.fields[TEMPLATE_PROJECTS]) ? (rec.fields[TEMPLATE_PROJECTS] as unknown[]) : []).filter(isEntityRef);
      if ("id" in project && current.some((x) => x.id === project.id)) continue;
      found.push({ id: rec.id, version: rec.version, current });
    }
    cursor = page.nextCursor;
  } while (cursor);
  // A deleted project's link stays on a template; writing the list again would be refused for it, so it is dropped.
  const linked = [...new Set(found.flatMap((f) => f.current.map((x) => x.id)))];
  const live = new Set(
    linked.length ? (await pool.query(`SELECT id FROM "${tableFor(PROJECT_TYPE)}" WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`, [linked])).rows.map((r) => Number(r.id)) : [],
  );
  for (const f of found) ops.push({ op: "update", type, id: f.id, version: f.version, fields: { [TEMPLATE_PROJECTS]: [...f.current.filter((x) => live.has(x.id)), project] } });
  return ops;
}

/**
 * The copy itself, in the caller's transaction. Locks in one order, metadata before settings, so two copies or a copy
 * and a settings save cannot deadlock; its events go to `journal`, appended last by the caller (ADR-0007).
 */
async function copyIn(c: pg.ClientBase, actorId: number, to: number, from: number, options: CopyOptions, journal: NewEvent[]): Promise<CopyResult> {
  await c.query("SELECT 1 FROM meta_version FOR UPDATE");
  if (options.overview) await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
  await projectExists(c, to);
  await projectExists(c, from);
  const o = await c.query("SELECT doc FROM pipeline_configs WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [from]);
  let pipeline = false;
  if (o.rowCount) {
    const ins = await c.query("INSERT INTO pipeline_configs (project_id, doc, created_by) VALUES ($1, $2, $3) RETURNING id", [to, o.rows[0].doc, actorId]);
    // The copied override may name another publish type, whose fields are then always used (ADR-0031).
    await bumpMetaVersion(c);
    journal.push({ entityType: "_pipeline", entityId: to, op: "update", projectId: to, changes: { version: [null, Number(ins.rows[0].id)], copiedFrom: from } });
    pipeline = true;
  }
  const dropped = await c.query("DELETE FROM project_entity_types WHERE project_id = $1", [to]);
  const types = await c.query("INSERT INTO project_entity_types (project_id, entity_type, enabled) SELECT $1, entity_type, enabled FROM project_entity_types WHERE project_id = $2", [to, from]);
  const droppedFields = await c.query("DELETE FROM project_fields WHERE project_id = $1", [to]);
  const fields = await c.query("INSERT INTO project_fields (project_id, entity_type, field, enabled) SELECT $1, entity_type, field, enabled FROM project_fields WHERE project_id = $2", [to, from]);
  // Type and field switches are part of the schema clients load (and of the server's cached schema): a schema event
  // makes them reload it, also when the source has no switches and the target's were only dropped.
  const typesChanged = Boolean(dropped.rowCount || types.rowCount);
  const fieldsChanged = Boolean(droppedFields.rowCount || fields.rowCount);
  if (typesChanged || fieldsChanged)
    journal.push(
      await schemaChange(c, {
        ...(typesChanged ? { project_entity_types: [null, { project: to, copiedFrom: from }] } : {}),
        ...(fieldsChanged ? { project_fields: [null, { project: to, copiedFrom: from }] } : {}),
      }),
    );
  let members = 0;
  if (options.members) {
    const m = await c.query(
      "INSERT INTO project_members (project_id, user_id, added_by) SELECT $1, user_id, $3 FROM project_members WHERE project_id = $2 ON CONFLICT DO NOTHING",
      [to, from, actorId],
    );
    members = m.rowCount ?? 0;
    await c.query(
      `INSERT INTO role_assignments (role_id, user_id, group_id, project_id)
       SELECT role_id, user_id, group_id, $1 FROM role_assignments WHERE project_id = $2 ON CONFLICT DO NOTHING`,
      [to, from],
    );
  }
  let views = 0;
  if (options.views) {
    const n = await c.query("SELECT count(*)::int AS n FROM saved_views WHERE owner_id = $1", [actorId]);
    const add = await c.query("SELECT count(*)::int AS n FROM saved_views WHERE project_id = $1 AND shared", [from]);
    if (n.rows[0].n + add.rows[0].n > MAX_VIEWS_PER_USER) throw new MemberError(400, `the copied views would take you past ${MAX_VIEWS_PER_USER} views; delete some first`);
    // Shared views only: a person's own views stay theirs. Copying twice adds them twice, as copying by hand would.
    const source = await c.query("SELECT id, entity_type, name, definition FROM saved_views WHERE project_id = $1 AND shared ORDER BY id", [from]);
    /** Source view id → its copy, for the default slots below. */
    const copies = new Map<number, number>();
    for (const row of source.rows) {
      const r = await c.query("INSERT INTO saved_views (entity_type, project_id, owner_id, shared, name, definition) VALUES ($1, $2, $3, true, $4, $5) RETURNING id", [
        row.entity_type,
        to,
        actorId,
        row.name,
        JSON.stringify(row.definition),
      ]);
      const id = Number(r.rows[0].id);
      copies.set(Number(row.id), id);
      journal.push({ entityType: "_view", entityId: id, op: "update", projectId: to, changes: { view: [null, { name: row.name, shared: true, copiedFrom: from }] } });
    }
    views = copies.size;
    // The source's default slots (ADR-0065): to the copied view, or to the same studio-wide view; a slot the new
    // project already has stays. Under the lock that setting a slot takes, so the two never race on one slot.
    await c.query("SELECT pg_advisory_xact_lock($1)", [DEFAULTS_LOCK]);
    const slots = await c.query(
      `SELECT d.entity_type, d.role_id, r.key AS role_key, d.view_id, v.project_id AS view_project, v.shared
       FROM view_defaults d JOIN saved_views v ON v.id = d.view_id LEFT JOIN roles r ON r.id = d.role_id
       WHERE d.project_id = $1 ORDER BY d.id`,
      [from],
    );
    for (const slot of slots.rows) {
      const view = slot.view_project === null ? (slot.shared ? Number(slot.view_id) : undefined) : copies.get(Number(slot.view_id));
      if (view === undefined) continue;
      const added = await c.query("INSERT INTO view_defaults (entity_type, project_id, role_id, view_id, set_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [
        slot.entity_type,
        to,
        slot.role_id,
        view,
        actorId,
      ]);
      if (added.rowCount)
        journal.push({ entityType: "_view", entityId: view, op: "update", projectId: to, changes: { default: [null, { entityType: slot.entity_type, project: to, role: slot.role_key ?? null }] } });
    }
  }
  let layouts = 0;
  if (options.views) {
    // The source's record layouts (ADR-0069), slot by slot; a slot the new project already has stays. Under the lock
    // that setting a slot takes.
    await c.query("SELECT pg_advisory_xact_lock($1)", [LAYOUTS_LOCK]);
    const added = await c.query(
      `INSERT INTO record_layouts (entity_type, kind, project_id, role_id, layout, set_by)
       SELECT l.entity_type, l.kind, $1, l.role_id, l.layout, $3 FROM record_layouts l WHERE l.project_id = $2
       ON CONFLICT DO NOTHING
       RETURNING id, entity_type, kind, role_id, layout`,
      [to, from, actorId],
    );
    const roleKeys = new Map(
      (await c.query("SELECT id, key FROM roles WHERE id = ANY($1::bigint[])", [added.rows.map((r) => r.role_id).filter((x) => x !== null)])).rows.map((r) => [String(r.id), String(r.key)]),
    );
    for (const row of added.rows)
      journal.push({
        entityType: "_record_layout",
        entityId: Number(row.id),
        op: "create",
        projectId: to,
        changes: { layout: [null, row.layout], slot: { entityType: row.entity_type, kind: row.kind, project: to, role: row.role_id === null ? null : (roleKeys.get(String(row.role_id)) ?? null) }, copiedFrom: from },
      });
    layouts = added.rowCount ?? 0;
  }
  let overview = false;
  if (options.overview) {
    const current = (await loadSettings(c))["ui.overview"];
    const own = current.projects[String(from)];
    // A source without its own list shows the studio's, as the new project then does too.
    if (own) {
      await updateSettingsIn(c, actorId, { "ui.overview": { ...current, projects: { ...current.projects, [String(to)]: own } } }, journal);
      overview = true;
    }
  }
  const counts = { pipeline, entityTypes: types.rowCount ?? 0, fields: fields.rowCount ?? 0, members, views, layouts, overview };
  journal.push({ entityType: "_member", entityId: to, op: "update", projectId: to, changes: { copied_settings: [null, { from, ...counts }] } });
  return { ...counts, taskTemplates: 0 };
}

/**
 * Sets a project's own overview list (`ui.overview.projects`, ADR-0063), or with `null` returns it to the studio's.
 * Only that project's entry changes, under the settings lock, so two projects edited at once both keep their lists.
 * Journaled as a settings change; the shape is checked as any `ui.overview` write is.
 */
export async function setProjectOverview(pool: pg.Pool, actorId: number, project: number, widgets: Widget[] | null): Promise<{ widgets: Widget[] | null }> {
  return inTransaction(pool, async (c) => {
    await projectExists(c, project);
    await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
    const current = (await loadSettings(c))["ui.overview"];
    const projects = { ...current.projects };
    if (widgets === null) delete projects[String(project)];
    else projects[String(project)] = { widgets };
    await updateSettingsIn(c, actorId, { "ui.overview": { ...current, projects } });
    return { widgets };
  });
}
