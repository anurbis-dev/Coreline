// Default views per project and role (ADR-0065): a slot (entity type, project or studio-wide, role or everyone) points
// to one shared view. A reader gets the first slot that applies to them and whose view they can use; people with the
// "project_views" role ability (and administrators) set slots; "view as user" resolves the default for someone else.

import type pg from "pg";
import { ADMIN_ROLE } from "../auth/auth.ts";
import type { Access } from "../auth/permissions.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { readerDefinition, rowToView, ViewError, type ViewDefinition } from "./views.ts";

/** The role ability that lets its holders set default views (ADR-0065). */
export const PROJECT_VIEWS = "project_views";

/** Serializes changes of default slots, so a replaced view's event always names what was there. */
export const DEFAULTS_LOCK = 7_007_065;

export interface DefaultSlot {
  entityType: string;
  /** null: studio-wide. */
  project: number | null;
  /** Role key; null: everyone. */
  role: string | null;
}

export interface ReaderDefault {
  view: number;
  name: string;
  role: string | null;
  project: number | null;
}

export type SkipReason = "unshared" | "project" | "unfit";

/**
 * Candidates in order: this project before studio-wide, a role before everyone, roles by key. A role counts when the
 * reader holds it studio-wide or in this project, directly or through a group. One query: the views menu reads it on
 * every open (two small index lookups on top of the view list).
 */
const CANDIDATES = `
  SELECT d.project_id AS slot_project, r.key AS role_key, v.*, u.name AS owner_name
  FROM view_defaults d
  JOIN saved_views v ON v.id = d.view_id
  JOIN users u ON u.id = v.owner_id
  LEFT JOIN roles r ON r.id = d.role_id
  WHERE d.entity_type = $1 AND (d.project_id IS NULL OR d.project_id = $2::bigint)
    AND (d.role_id IS NULL OR d.role_id IN (
      SELECT ra.role_id FROM role_assignments ra
      WHERE (ra.user_id = $3 OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = $3))
        AND (ra.project_id IS NULL OR ra.project_id = $2::bigint)))
  ORDER BY d.project_id IS NULL, d.role_id IS NULL, r.key`;

/**
 * The default view a reader gets on a page of a type (in a project, or outside projects), and the candidates skipped
 * for them on the way.
 */
export async function resolveDefault(
  pool: pg.Pool,
  access: Access,
  type: string,
  project: number | null,
): Promise<{ chosen: ReaderDefault | null; skipped: Array<{ view: number; name: string | null; role: string | null; project: number | null; reason: SkipReason }>; definition: ViewDefinition | null }> {
  const skipped: Array<{ view: number; name: string | null; role: string | null; project: number | null; reason: SkipReason }> = [];
  if (!access.schema.types.has(type)) return { chosen: null, skipped, definition: null };
  const rows = (await pool.query(CANDIDATES, [type, project, access.user.id])).rows;
  for (const row of rows) {
    const slot = { role: (row.role_key as string | null) ?? null, project: row.slot_project === null ? null : Number(row.slot_project) };
    const id = Number(row.id);
    // An unshared view is not named: the reader (or the checker) may not see it.
    if (!row.shared) {
      skipped.push({ view: id, name: null, ...slot, reason: "unshared" });
      continue;
    }
    if (row.project_id !== null && Number(row.project_id) !== project) {
      skipped.push({ view: id, name: row.name, ...slot, reason: "project" });
      continue;
    }
    const view = rowToView(row, access);
    if (!view.fits) {
      skipped.push({ view: id, name: row.name, ...slot, reason: "unfit" });
      continue;
    }
    return { chosen: { view: id, name: view.name, ...slot }, skipped, definition: view.definition };
  }
  return { chosen: null, skipped, definition: null };
}

/**
 * Whether a user may set the default views of a project (null: the studio-wide slots): an administrator, a holder of
 * the ability there, or a holder of the built-in Administrator role in that project (full access there, ADR-0044).
 */
export async function mayManageDefaults(db: pg.Pool | pg.ClientBase, access: Access, project: number | null): Promise<boolean> {
  return mayUseAbility(db, access, project, PROJECT_VIEWS);
}

/**
 * Whether a user holds a role ability for a project (null: studio-wide): an administrator, a holder of the ability
 * there, or a holder of the built-in Administrator role in that project.
 */
export async function mayUseAbility(db: pg.Pool | pg.ClientBase, access: Access, project: number | null, ability: string): Promise<boolean> {
  if (access.admin || access.user.isAdmin) return true;
  const r = await db.query(
    `SELECT 1 FROM role_assignments ra JOIN roles r ON r.id = ra.role_id
     WHERE ($3 = ANY(r.abilities) OR r.key = $4)
       AND (ra.user_id = $1 OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = $1))
       AND (ra.project_id IS NULL OR ra.project_id = $2::bigint)
     LIMIT 1`,
    [access.user.id, project, ability, ADMIN_ROLE],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function requireManage(db: pg.Pool | pg.ClientBase, access: Access, project: number | null): Promise<void> {
  if (!(await mayManageDefaults(db, access, project)))
    throw new ViewError(403, project === null ? "setting studio-wide default views needs the project_views ability studio-wide" : "setting this project's default views needs the project_views ability");
}

export interface DefaultRow {
  entityType: string;
  project: number | null;
  role: { key: string; name: string } | null;
  view: { id: number; name: string; shared: boolean; project: number | null };
  setAt: string;
}

/** The slots that apply on a page (the project's and the studio-wide ones), and the roles to choose from. */
export async function listDefaults(
  pool: pg.Pool,
  access: Access,
  type: string,
  project: number | null,
): Promise<{ defaults: DefaultRow[]; roles: Array<{ key: string; name: string }>; studio: boolean }> {
  if (!access.schema.types.has(type)) throw new ViewError(404, `unknown entity type "${type}"`);
  await requireManage(pool, access, project);
  const r = await pool.query(
    `SELECT d.entity_type, d.project_id AS slot_project, d.set_at, r.key AS role_key, r.name AS role_name,
            v.id AS view_id, v.name AS view_name, v.shared, v.project_id AS view_project
     FROM view_defaults d JOIN saved_views v ON v.id = d.view_id LEFT JOIN roles r ON r.id = d.role_id
     WHERE d.entity_type = $1 AND (d.project_id IS NULL OR d.project_id = $2::bigint)
     ORDER BY d.project_id IS NULL, d.role_id IS NULL, r.key`,
    [type, project],
  );
  const roles = await pool.query("SELECT key, name FROM roles ORDER BY builtin DESC, key");
  return {
    defaults: r.rows.map((x) => ({
      entityType: x.entity_type,
      project: x.slot_project === null ? null : Number(x.slot_project),
      role: x.role_key === null ? null : { key: x.role_key, name: x.role_name },
      // An unshared view is not named: it may be someone's private view now.
      view: { id: Number(x.view_id), name: x.shared ? x.view_name : "", shared: x.shared, project: x.view_project === null ? null : Number(x.view_project) },
      setAt: String(x.set_at),
    })),
    roles: roles.rows.map((x) => ({ key: x.key, name: x.name })),
    studio: await mayManageDefaults(pool, access, null),
  };
}

/** Puts a view in a slot, or clears the slot (`view` null). Journaled on the views concerned. */
export async function setDefault(pool: pg.Pool, access: Access, slot: DefaultSlot, view: number | null): Promise<{ slot: DefaultSlot; view: number | null }> {
  if (!access.schema.types.has(slot.entityType)) throw new ViewError(404, `unknown entity type "${slot.entityType}"`);
  return inTransaction(pool, async (c) => {
    await requireManage(c, access, slot.project);
    await c.query("SELECT pg_advisory_xact_lock($1)", [DEFAULTS_LOCK]);
    let roleId: number | null = null;
    if (slot.role !== null) {
      const role = await c.query("SELECT id FROM roles WHERE key = $1", [slot.role]);
      if (!role.rowCount) throw new ViewError(400, `unknown role "${slot.role}"`);
      roleId = Number(role.rows[0].id);
    }
    if (view !== null) {
      // Locked against a delete meanwhile, which would fail the insert below on its foreign key.
      const v = (await c.query("SELECT entity_type, project_id, shared, owner_id FROM saved_views WHERE id = $1 FOR KEY SHARE", [view])).rows[0];
      // Someone else's private view does not exist for this person.
      if (!v || (!v.shared && Number(v.owner_id) !== access.user.id)) throw new ViewError(404, `view ${view} does not exist`);
      if (!v.shared) throw new ViewError(400, "only a shared view can be a default: share it first");
      if (v.entity_type !== slot.entityType) throw new ViewError(400, `view ${view} is a view of "${v.entity_type}", not "${slot.entityType}"`);
      const vp = v.project_id === null ? null : Number(v.project_id);
      if (vp !== null && vp !== slot.project) throw new ViewError(400, slot.project === null ? "a studio-wide default needs a view of all projects" : `view ${view} belongs to another project`);
    }
    const old = (
      await c.query("SELECT id, view_id FROM view_defaults WHERE entity_type = $1 AND coalesce(project_id, 0) = coalesce($2::bigint, 0) AND coalesce(role_id, 0) = coalesce($3::bigint, 0)", [
        slot.entityType,
        slot.project,
        roleId,
      ])
    ).rows[0];
    const was = old ? Number(old.view_id) : null;
    if (was === view) return { slot, view };
    if (old) await c.query("DELETE FROM view_defaults WHERE id = $1", [old.id]);
    if (view !== null)
      await c.query("INSERT INTO view_defaults (entity_type, project_id, role_id, view_id, set_by) VALUES ($1, $2, $3, $4, $5)", [slot.entityType, slot.project, roleId, view, access.user.id]);
    const events = [
      ...(was !== null ? [{ entityType: "_view", entityId: was, op: "update" as const, projectId: slot.project, changes: { default: [slot, null] } }] : []),
      ...(view !== null ? [{ entityType: "_view", entityId: view, op: "update" as const, projectId: slot.project, changes: { default: [null, slot] } }] : []),
    ];
    const { last } = await appendEvents(c, access.user.id, events);
    await notifyEvents(c, last);
    return { slot, view };
  });
}

/**
 * Whether someone may be checked by this person: anyone for an administrator or a studio-wide manager; otherwise only
 * people of the project (members, or holders of a role assigned in it), so a project lead cannot look up the studio.
 */
export async function mayCheckUser(db: pg.Pool | pg.ClientBase, access: Access, project: number | null, userId: number, ability: string = PROJECT_VIEWS): Promise<boolean> {
  if (access.admin || access.user.isAdmin || (await mayUseAbility(db, access, null, ability))) return true;
  if (project === null) return false;
  const r = await db.query(
    `SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2
     UNION ALL
     SELECT 1 FROM role_assignments ra
     WHERE ra.project_id = $1 AND (ra.user_id = $2 OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = $2))
     LIMIT 1`,
    [project, userId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Field keys a definition shows: its own fields and its linked columns' paths. */
function shownFields(d: ViewDefinition | null): string[] {
  if (!d) return [];
  const paths = (d.columns ?? []).map((c) => (c as { path?: unknown }).path).filter((p): p is string => typeof p === "string");
  return [...(d.fields ?? []), ...paths];
}

/**
 * "View as user": the default someone else gets on a page, resolved with their access, and the fields the view shows
 * the checker but hides from them. Nothing of their records is read.
 */
export async function checkDefault(
  pool: pg.Pool,
  access: Access,
  target: Access,
  type: string,
  project: number | null,
): Promise<{
  user: { id: number; name: string };
  typeHidden: boolean;
  default: ReaderDefault | null;
  skipped: Awaited<ReturnType<typeof resolveDefault>>["skipped"];
  hidden: string[];
}> {
  if (!access.schema.types.has(type)) throw new ViewError(404, `unknown entity type "${type}"`);
  await requireManage(pool, access, project);
  const user = { id: target.user.id, name: target.user.name };
  if (!target.schema.types.has(type)) return { user, typeHidden: true, default: null, skipped: [], hidden: [] };
  const theirs = await resolveDefault(pool, target, type, project);
  let hidden: string[] = [];
  if (theirs.chosen) {
    const row = (await pool.query("SELECT definition FROM saved_views WHERE id = $1", [theirs.chosen.view])).rows[0];
    const mine = row ? readerDefinition(row.definition, access, type).definition : null;
    const seen = new Set(shownFields(theirs.definition));
    hidden = shownFields(mine).filter((k) => !seen.has(k));
  }
  return { user, typeHidden: false, default: theirs.chosen, skipped: theirs.skipped, hidden };
}
