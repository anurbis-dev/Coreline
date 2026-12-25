// Pins and default dashboards (ADR-0103 slice 3): a slot puts a dashboard into a bar (a project's, every project's,
// or the top bar) or makes it the page a project opens on for a role. Slots are resolved per reader with the
// dashboards' own visibility, so nobody gets a tab they cannot open. Holders of the "project_dashboards" role ability
// (and administrators) set them; every change is journaled on the dashboard concerned.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { contextTypeOf, isAdmin, VISIBLE, type DashboardContext } from "./dashboards.ts";
import { mayUseAbility } from "./view-defaults.ts";
import { ViewError } from "./views.ts";

/** The role ability that lets its holders pin dashboards and set default dashboards. */
export const PROJECT_DASHBOARDS = "project_dashboards";
/** Pins a bar holds at most (per place: one project, every project, the top bar). */
export const MAX_PINS = 6;
/** Serializes slot changes, so a replaced default's event always names what was there. */
const SLOTS_LOCK = 7_010_303;

export interface NavPin {
  id: number;
  name: string;
  /** The slot's project; null: pinned for every project (or the top bar). */
  project: number | null;
}

export interface Landing {
  dashboard: number;
  name: string;
  role: string | null;
  project: number | null;
}

export async function mayManageSlots(db: pg.Pool | pg.ClientBase, access: Access, project: number | null): Promise<boolean> {
  return mayUseAbility(db, access, project, PROJECT_DASHBOARDS);
}

async function requireManage(db: pg.Pool | pg.ClientBase, access: Access, project: number | null): Promise<void> {
  if (!(await mayManageSlots(db, access, project)))
    throw new ViewError(403, project === null ? "pinning into the top bar or every project, or setting defaults of every project, needs the project_dashboards ability studio-wide" : "pinning dashboards or setting default dashboards in this project needs the project_dashboards ability");
}

/** Where a slot's pins show: one project's bar (its own and every project's pins), or the top bar. */
const PIN_PLACE = `(CASE WHEN $3::bigint IS NULL THEN s.project_id IS NULL AND d.scope = 'studio'
  ELSE d.scope = 'project' AND (d.project_id IS NULL OR d.project_id = $3::bigint) AND (s.project_id IS NULL OR s.project_id = $3::bigint) END)`;

/**
 * The reader's pins of a place (a project, or null: the top bar), their landing dashboard in a project, and whether
 * they may manage the place's slots. A slot whose dashboard they may not see, or that is about a record, is skipped.
 */
export async function readerNav(ctx: DashboardContext, access: Access, project: number | null): Promise<{ pins: NavPin[]; landing: Landing | null; canManage: boolean }> {
  if (project !== null && !(await ctx.projectVisible(access, project))) throw new ViewError(404, `project ${project} does not exist`);
  const params = [access.user.id, isAdmin(access), project];
  const pinRows = (
    await ctx.pool.query(
      `SELECT s.project_id AS slot_project, d.id, d.name, d.definition FROM dashboard_slots s JOIN dashboards d ON d.id = s.dashboard_id
       WHERE s.kind = 'pin' AND ${PIN_PLACE} AND ${VISIBLE}
       ORDER BY s.position, s.project_id IS NULL, s.set_at, s.id`,
      params,
    )
  ).rows;
  const seen = new Set<number>();
  const pins: NavPin[] = [];
  for (const r of pinRows) {
    const id = Number(r.id);
    // A page about a record has no record in a bar; a dashboard pinned twice (here and for every project) shows once.
    if (contextTypeOf(r.definition) !== null || seen.has(id)) continue;
    seen.add(id);
    pins.push({ id, name: r.name, project: r.slot_project === null ? null : Number(r.slot_project) });
  }
  let landing: Landing | null = null;
  if (project !== null) {
    const rows = (
      await ctx.pool.query(
        `SELECT s.project_id AS slot_project, r.key AS role_key, d.id, d.name, d.definition, d.scope, d.project_id, ${VISIBLE} AS visible
         FROM dashboard_slots s JOIN dashboards d ON d.id = s.dashboard_id LEFT JOIN roles r ON r.id = s.role_id
         WHERE s.kind = 'default' AND (s.project_id IS NULL OR s.project_id = $3::bigint)
           AND (s.role_id IS NULL OR s.role_id IN (
             SELECT ra.role_id FROM role_assignments ra
             WHERE (ra.user_id = $1 OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = $1))
               AND (ra.project_id IS NULL OR ra.project_id = $3::bigint)))
         ORDER BY s.project_id IS NULL, s.role_id IS NULL, r.key`,
        params,
      )
    ).rows;
    const hit = rows.find((r) => r.visible && r.scope === "project" && (r.project_id === null || Number(r.project_id) === project) && contextTypeOf(r.definition) === null);
    if (hit) landing = { dashboard: Number(hit.id), name: hit.name, role: hit.role_key ?? null, project: hit.slot_project === null ? null : Number(hit.slot_project) };
  }
  return { pins, landing, canManage: await mayManageSlots(ctx.pool, access, project) };
}

export interface SlotDashboard {
  id: number;
  /** Empty for someone else's private dashboard: it is not named. */
  name: string;
  scope: "project" | "studio";
  project: number | null;
  visibility: string;
}

function slotDashboard(r: Record<string, any>, access: Access): SlotDashboard {
  const named = r.visibility !== "private" || Number(r.owner_id) === access.user.id;
  return { id: Number(r.id), name: named ? r.name : "", scope: r.scope, project: r.project_id === null ? null : Number(r.project_id), visibility: r.visibility };
}

/**
 * Every slot of a place, for the people who manage it: a project's (project) or the studio's (null: the top bar, and
 * the pins and defaults of every project), with the roles to choose from.
 */
export async function listSlots(
  ctx: DashboardContext,
  access: Access,
  project: number | null,
): Promise<{
  pins: Array<{ dashboard: SlotDashboard; position: number }>;
  defaults: Array<{ role: { key: string; name: string } | null; dashboard: SlotDashboard }>;
  roles: Array<{ key: string; name: string }>;
  studio: boolean;
}> {
  if (project !== null && !(await ctx.projectVisible(access, project))) throw new ViewError(404, `project ${project} does not exist`);
  await requireManage(ctx.pool, access, project);
  const rows = (
    await ctx.pool.query(
      `SELECT s.kind, s.position, r.key AS role_key, r.name AS role_name, d.id, d.name, d.scope, d.project_id, d.visibility, d.owner_id
       FROM dashboard_slots s JOIN dashboards d ON d.id = s.dashboard_id LEFT JOIN roles r ON r.id = s.role_id
       WHERE s.project_id IS NOT DISTINCT FROM $1::bigint
       ORDER BY s.kind, s.position, s.role_id IS NULL, r.key, s.id`,
      [project],
    )
  ).rows;
  const roles = await ctx.pool.query("SELECT key, name FROM roles ORDER BY builtin DESC, key");
  return {
    pins: rows.filter((r) => r.kind === "pin").map((r) => ({ dashboard: slotDashboard(r, access), position: r.position })),
    defaults: rows.filter((r) => r.kind === "default").map((r) => ({ role: r.role_key === null ? null : { key: r.role_key, name: r.role_name }, dashboard: slotDashboard(r, access) })),
    roles: roles.rows.map((x) => ({ key: x.key, name: x.name })),
    studio: await mayManageSlots(ctx.pool, access, null),
  };
}

/**
 * The dashboard a slot will hold, as the person setting it sees it: visible to them, shared (a private one would show
 * to its owner only) and not about a record (it has no record in a bar or as a landing page).
 */
async function slotTarget(c: pg.ClientBase, access: Access, id: number, project: number | null): Promise<Record<string, any>> {
  const r = await c.query(`SELECT d.* FROM dashboards d WHERE d.id = $4 AND ${VISIBLE} FOR KEY SHARE OF d`, [access.user.id, isAdmin(access), project, id]);
  const row = r.rows[0];
  if (!row) throw new ViewError(404, `dashboard ${id} does not exist`);
  if (row.visibility === "private") throw new ViewError(400, "a private dashboard shows to its owner only: share it first");
  if (contextTypeOf(row.definition) !== null) throw new ViewError(400, "a page about a record is shown on its record pages, not in a bar or as a landing page");
  return row;
}

async function journal(c: pg.ClientBase, actorId: number, events: Array<{ id: number; project: number | null; changes: Record<string, unknown> }>): Promise<void> {
  if (!events.length) return;
  const { last } = await appendEvents(
    c,
    actorId,
    events.map((e) => ({ entityType: "_dashboard", entityId: e.id, op: "update" as const, projectId: e.project, changes: e.changes })),
  );
  await notifyEvents(c, last);
}

/** The pins of one place, in order, for renumbering. */
async function placePins(c: pg.ClientBase, project: number | null, scope: string): Promise<Array<{ id: number; dashboard: number; position: number }>> {
  const r = await c.query(
    `SELECT s.id, s.dashboard_id, s.position FROM dashboard_slots s JOIN dashboards d ON d.id = s.dashboard_id
     WHERE s.kind = 'pin' AND s.project_id IS NOT DISTINCT FROM $1::bigint AND d.scope = $2 ORDER BY s.position, s.set_at, s.id`,
    [project, scope],
  );
  return r.rows.map((x) => ({ id: Number(x.id), dashboard: Number(x.dashboard_id), position: x.position }));
}

/**
 * Pins a dashboard into a bar, or moves its pin (`position`: 0-based place among the bar's pins; omitted: the end, or
 * where it is). A studio dashboard goes to the top bar (no project); a dashboard of one project to that project's
 * bar; one of every project to one project's bar or (no project) every project's.
 */
export async function pinDashboard(ctx: DashboardContext, access: Access, id: number, project: number | null, position?: number): Promise<{ dashboard: number; project: number | null; position: number }> {
  if (project !== null && !(await ctx.projectVisible(access, project))) throw new ViewError(404, `project ${project} does not exist`);
  return inTransaction(ctx.pool, async (c) => {
    await requireManage(c, access, project);
    await c.query("SELECT pg_advisory_xact_lock($1)", [SLOTS_LOCK]);
    const d = await slotTarget(c, access, id, project);
    if (d.scope === "studio" && project !== null) throw new ViewError(400, "a studio dashboard is pinned into the top bar: no project");
    if (d.scope === "project" && d.project_id !== null && Number(d.project_id) !== project) throw new ViewError(400, `dashboard ${id} belongs to project ${d.project_id}: it is pinned there`);
    const pins = await placePins(c, project, d.scope);
    const at = pins.findIndex((p) => p.dashboard === id);
    if (at < 0 && pins.length >= MAX_PINS) throw new ViewError(400, `a bar holds at most ${MAX_PINS} pinned dashboards`);
    const order = pins.filter((p) => p.dashboard !== id).map((p) => p.dashboard);
    const target = position === undefined ? (at < 0 ? order.length : at) : Math.max(0, Math.min(position, order.length));
    order.splice(target, 0, id);
    if (at === target && pins.every((p, i) => p.position === i)) return { dashboard: id, project, position: target };
    if (at < 0) await c.query("INSERT INTO dashboard_slots (kind, project_id, dashboard_id, position, set_by) VALUES ('pin', $1, $2, $3, $4)", [project, id, target, access.user.id]);
    // The place is renumbered 0..n-1, so positions stay a plain order.
    await c.query(
      `UPDATE dashboard_slots s SET position = o.i - 1 FROM unnest($2::bigint[]) WITH ORDINALITY AS o(dashboard, i)
       WHERE s.kind = 'pin' AND s.project_id IS NOT DISTINCT FROM $1::bigint AND s.dashboard_id = o.dashboard`,
      [project, order],
    );
    await journal(c, access.user.id, [{ id, project, changes: { pin: [at < 0 ? null : { project, position: at }, { project, position: target }] } }]);
    return { dashboard: id, project, position: target };
  });
}

/** Takes a dashboard's pin out of a bar. */
export async function unpinDashboard(ctx: DashboardContext, access: Access, id: number, project: number | null): Promise<void> {
  await inTransaction(ctx.pool, async (c) => {
    await requireManage(c, access, project);
    await c.query("SELECT pg_advisory_xact_lock($1)", [SLOTS_LOCK]);
    const r = await c.query("DELETE FROM dashboard_slots WHERE kind = 'pin' AND dashboard_id = $1 AND project_id IS NOT DISTINCT FROM $2::bigint RETURNING position", [id, project]);
    if (!r.rowCount) throw new ViewError(404, `dashboard ${id} is not pinned ${project === null ? "for the studio" : `in project ${project}`}`);
    await journal(c, access.user.id, [{ id, project, changes: { pin: [{ project, position: r.rows[0].position }, null] } }]);
  });
}

export interface DefaultSlotInput {
  /** null: every project. */
  project: number | null;
  /** Role key; null: everyone. */
  role: string | null;
  /** null clears the slot. */
  dashboard: number | null;
}

/** Makes a dashboard the page a project opens on for a role, or clears the slot. Journaled on the dashboards concerned. */
export async function setDefaultDashboard(ctx: DashboardContext, access: Access, input: DefaultSlotInput): Promise<DefaultSlotInput> {
  const { project, role, dashboard } = input;
  if (project !== null && !(await ctx.projectVisible(access, project))) throw new ViewError(404, `project ${project} does not exist`);
  return inTransaction(ctx.pool, async (c) => {
    await requireManage(c, access, project);
    await c.query("SELECT pg_advisory_xact_lock($1)", [SLOTS_LOCK]);
    let roleId: number | null = null;
    if (role !== null) {
      const r = await c.query("SELECT id FROM roles WHERE key = $1", [role]);
      if (!r.rowCount) throw new ViewError(400, `unknown role "${role}"`);
      roleId = Number(r.rows[0].id);
    }
    if (dashboard !== null) {
      const d = await slotTarget(c, access, dashboard, project);
      if (d.scope !== "project") throw new ViewError(400, "a project opens on a project dashboard, not a studio one");
      if (d.project_id !== null && Number(d.project_id) !== project)
        throw new ViewError(400, project === null ? "a default of every project needs a dashboard of every project" : `dashboard ${dashboard} belongs to another project`);
    }
    const old = (
      await c.query("SELECT id, dashboard_id FROM dashboard_slots WHERE kind = 'default' AND project_id IS NOT DISTINCT FROM $1::bigint AND role_id IS NOT DISTINCT FROM $2::bigint", [project, roleId])
    ).rows[0];
    const was = old ? Number(old.dashboard_id) : null;
    if (was === dashboard) return input;
    if (old) await c.query("DELETE FROM dashboard_slots WHERE id = $1", [old.id]);
    if (dashboard !== null) await c.query("INSERT INTO dashboard_slots (kind, project_id, role_id, dashboard_id, set_by) VALUES ('default', $1, $2, $3, $4)", [project, roleId, dashboard, access.user.id]);
    const slot = { project, role };
    await journal(c, access.user.id, [
      ...(was !== null ? [{ id: was, project, changes: { default: [slot, null] } }] : []),
      ...(dashboard !== null ? [{ id: dashboard, project, changes: { default: [null, slot] } }] : []),
    ]);
    return input;
  });
}
