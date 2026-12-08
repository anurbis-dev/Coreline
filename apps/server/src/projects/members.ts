// Project members (ADR-0022): who works on a project, their roles in it, "my projects", and copying a project's
// settings to a new one. Membership changes are journaled as "_member" events and refresh compiled permissions.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { PermissionService } from "../auth/permissions.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { PROJECT_TYPE, bumpMetaVersion, schemaEvent, tableFor } from "../meta/meta.ts";
import { queryRecords } from "../data/query.ts";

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

/**
 * Starts a project from another one's settings: its pipeline configuration override (path templates, software,
 * pinning), its entity type and field switches (ADR-0031), and optionally its members with their project roles.
 */
export async function copyProjectSettings(
  pool: pg.Pool,
  perms: PermissionService,
  actorId: number | null,
  to: number,
  from: number,
  options: { members?: boolean } = {},
): Promise<{ pipeline: boolean; entityTypes: number; fields: number; members: number }> {
  if (to === from) throw new MemberError(400, "a project cannot copy itself");
  const result = await inTransaction(pool, async (c) => {
    await projectExists(c, to);
    await projectExists(c, from);
    const o = await c.query("SELECT doc FROM pipeline_configs WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [from]);
    let pipeline = false;
    if (o.rowCount) {
      const ins = await c.query("INSERT INTO pipeline_configs (project_id, doc, created_by) VALUES ($1, $2, $3) RETURNING id", [to, o.rows[0].doc, actorId]);
      // The copied override may name another publish type, whose fields are then always used (ADR-0031).
      await bumpMetaVersion(c);
      const { last } = await appendEvents(c, actorId, [{ entityType: "_pipeline", entityId: to, op: "update", projectId: to, changes: { version: [null, Number(ins.rows[0].id)], copiedFrom: from } }]);
      await notifyEvents(c, last);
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
      await schemaEvent(c, actorId, {
        ...(typesChanged ? { project_entity_types: [null, { project: to, copiedFrom: from }] } : {}),
        ...(fieldsChanged ? { project_fields: [null, { project: to, copiedFrom: from }] } : {}),
      }, "all");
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
    await journal(c, actorId, to, { copied_settings: [null, { from, pipeline, entityTypes: types.rowCount ?? 0, fields: fields.rowCount ?? 0, members }] });
    return { pipeline, entityTypes: types.rowCount ?? 0, fields: fields.rowCount ?? 0, members };
  });
  await perms.bump();
  return result;
}
