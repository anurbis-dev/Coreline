// Record page and create form layouts per project and role (ADR-0069): a slot (entity type, kind, project or
// studio-wide, role or everyone) holds one layout. A reader gets, per kind, the first slot that applies to them, cut
// down to what they can see; holders of the "project_layouts" ability (and administrators) set slots.

import type pg from "pg";
import { adminAccess, type Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { ViewError } from "./views.ts";
import { mayUseAbility } from "./view-defaults.ts";

/** The role ability that lets its holders set record layouts (ADR-0069). */
export const PROJECT_LAYOUTS = "project_layouts";

/** Serializes changes of layout slots, so an event always names what was there. */
export const LAYOUTS_LOCK = 7_007_069;

export const LAYOUT_KINDS = ["page", "form"] as const;
export type LayoutKind = (typeof LAYOUT_KINDS)[number];

export const LIMITS = { sections: 30, sectionFields: 200, headerFields: 20, tabs: 50, title: 100 } as const;

export interface LayoutSection {
  title: string | null;
  fields: string[];
  collapsed?: boolean;
}

export interface RecordLayout {
  headerFields?: string[];
  tabs?: string[];
  sections?: LayoutSection[];
}

export interface LayoutSlot {
  entityType: string;
  kind: LayoutKind;
  /** null: studio-wide. */
  project: number | null;
  /** Role key; null: everyone. */
  role: string | null;
}

export interface ReaderLayout {
  layout: RecordLayout;
  role: string | null;
  project: number | null;
}

const TAB = /^link:([a-z][a-z0-9_]{0,39}):([a-z][a-z0-9_]{0,39})$/;

/** Whether a link tab `link:TYPE:FIELD` names a type and a link field targeting `type` that this access can see. */
function tabVisible(access: Access, type: string, tab: string): boolean {
  if (tab === "activity" || tab === "fields") return true;
  // A dashboard about this type (ADR-0103), by shape: the page shows it only when the reader gets that dashboard.
  if (/^dashboard:[1-9]\d{0,15}$/.test(tab)) return true;
  const m = TAB.exec(tab);
  if (!m) return false;
  const field = access.schema.types.get(m[1]!)?.fields.get(m[2]!);
  // A computed link (a query field's latest record, ADR-0097) gives no tab.
  return field !== undefined && !field.def.computed && (field.def.type === "entity" || field.def.type === "multi_entity") && (field.def.targets ?? []).includes(type);
}

const isStringList = (x: unknown): x is string[] => Array.isArray(x) && x.every((k) => typeof k === "string");

/** Checks a layout before it is saved, against what the person saving may see. Returns it in its stored form. */
export function checkLayout(access: Access, type: string, kind: LayoutKind, layout: unknown): RecordLayout {
  const t = access.schema.types.get(type);
  if (!t) throw new ViewError(404, `unknown entity type "${type}"`);
  if (typeof layout !== "object" || layout === null || Array.isArray(layout)) throw new ViewError(400, "layout must be an object");
  const allowed = kind === "page" ? ["headerFields", "tabs", "sections"] : ["sections"];
  const extra = Object.keys(layout).filter((k) => !allowed.includes(k));
  if (extra.length) throw new ViewError(400, `unknown ${kind} layout keys: ${extra.join(", ")} (a ${kind} layout takes ${allowed.join(", ")})`);
  const l = layout as Record<string, unknown>;
  const out: RecordLayout = {};
  const field = (k: string, where: string) => {
    if (!t.fields.has(k)) throw new ViewError(400, `${where}: "${type}" has no field "${k}"`);
  };
  if (l.headerFields !== undefined) {
    if (!isStringList(l.headerFields)) throw new ViewError(400, "headerFields must be a list of field keys");
    if (l.headerFields.length > LIMITS.headerFields) throw new ViewError(400, `at most ${LIMITS.headerFields} header fields`);
    for (const k of l.headerFields) field(k, "headerFields");
    out.headerFields = [...new Set(l.headerFields)];
  }
  if (l.tabs !== undefined) {
    if (!isStringList(l.tabs)) throw new ViewError(400, "tabs must be a list of tab keys");
    if (l.tabs.length > LIMITS.tabs) throw new ViewError(400, `at most ${LIMITS.tabs} tabs`);
    for (const tab of l.tabs)
      if (!tabVisible(access, type, tab)) throw new ViewError(400, `tabs: "${tab}" is not a tab of "${type}" (activity, fields, link:TYPE:FIELD for a link field to "${type}", or dashboard:ID)`);
    if (!l.tabs.length) throw new ViewError(400, "tabs must name at least one tab; leave the key out for the usual tabs");
    out.tabs = [...new Set(l.tabs)];
  }
  if (l.sections !== undefined) {
    if (!Array.isArray(l.sections)) throw new ViewError(400, "sections must be a list");
    if (l.sections.length > LIMITS.sections) throw new ViewError(400, `at most ${LIMITS.sections} sections`);
    const seen = new Set<string>();
    out.sections = l.sections.map((s, i) => {
      if (typeof s !== "object" || s === null || Array.isArray(s)) throw new ViewError(400, `section ${i}: expected an object`);
      const sec = s as Record<string, unknown>;
      const keys = Object.keys(sec).filter((k) => !["title", "fields", "collapsed"].includes(k));
      if (keys.length) throw new ViewError(400, `section ${i}: unknown keys ${keys.join(", ")}`);
      const title = sec.title === undefined || sec.title === null ? null : sec.title;
      if (title !== null && (typeof title !== "string" || title.length > LIMITS.title)) throw new ViewError(400, `section ${i}: title must be text of at most ${LIMITS.title} characters`);
      if (!isStringList(sec.fields)) throw new ViewError(400, `section ${i}: fields must be a list of field keys`);
      if (sec.fields.length > LIMITS.sectionFields) throw new ViewError(400, `section ${i}: at most ${LIMITS.sectionFields} fields`);
      for (const k of sec.fields) {
        field(k, `section ${i}`);
        if (seen.has(k)) throw new ViewError(400, `section ${i}: "${k}" is already in another section`);
        seen.add(k);
      }
      if (sec.collapsed !== undefined && typeof sec.collapsed !== "boolean") throw new ViewError(400, `section ${i}: collapsed must be true or false`);
      const trimmed = typeof title === "string" ? title.trim() : null;
      return { title: trimmed ? trimmed : null, fields: sec.fields, ...(sec.collapsed ? { collapsed: true } : {}) };
    });
  }
  return out;
}

/** A stored layout as a reader may see it: hidden (or deleted) fields and tabs out, empty sections out. Never throws. */
export function readerLayout(access: Access, type: string, stored: unknown): RecordLayout {
  const t = access.schema.types.get(type);
  const raw = (typeof stored === "object" && stored !== null ? stored : {}) as Record<string, unknown>;
  const seen = (k: unknown): k is string => typeof k === "string" && t !== undefined && t.fields.has(k);
  const out: RecordLayout = {};
  if (Array.isArray(raw.headerFields)) out.headerFields = raw.headerFields.filter(seen);
  if (Array.isArray(raw.tabs)) {
    const tabs = raw.tabs.filter((x): x is string => typeof x === "string" && tabVisible(access, type, x));
    // A list emptied by the reader's access means "the usual tabs", not a page without tabs.
    if (tabs.length) out.tabs = tabs;
  }
  if (Array.isArray(raw.sections))
    out.sections = raw.sections
      .filter((s): s is Record<string, unknown> => typeof s === "object" && s !== null)
      .map((s) => ({ title: typeof s.title === "string" ? s.title : null, fields: Array.isArray(s.fields) ? s.fields.filter(seen) : [], ...(s.collapsed === true ? { collapsed: true } : {}) }))
      .filter((s) => s.fields.length > 0);
  return out;
}

/**
 * A replacement layout with the stored entries the person saving cannot see put back, so a manager who sees less does
 * not erase them for everyone: header fields and tabs at the end, a section's fields in the new section of the same
 * title (or a section of their own at the end). The saver cannot name such fields, so nothing is doubled.
 */
export function keepHidden(access: Access, type: string, stored: unknown, next: RecordLayout): RecordLayout {
  const t = access.schema.types.get(type);
  const raw = (typeof stored === "object" && stored !== null ? stored : {}) as Record<string, unknown>;
  const hidden = (k: unknown): k is string => typeof k === "string" && !t?.fields.has(k);
  const out: RecordLayout = { ...next, ...(next.sections ? { sections: next.sections.map((x) => ({ ...x, fields: [...x.fields] })) } : {}) };
  if (Array.isArray(raw.headerFields) && out.headerFields) out.headerFields = [...out.headerFields, ...raw.headerFields.filter(hidden)];
  if (Array.isArray(raw.tabs) && out.tabs) out.tabs = [...out.tabs, ...raw.tabs.filter((x): x is string => typeof x === "string" && !tabVisible(access, type, x))];
  if (Array.isArray(raw.sections) && out.sections) {
    const sections = out.sections;
    for (const s of raw.sections) {
      if (typeof s !== "object" || s === null) continue;
      const sec = s as Record<string, unknown>;
      const keep = Array.isArray(sec.fields) ? sec.fields.filter(hidden) : [];
      if (!keep.length) continue;
      const title = typeof sec.title === "string" ? sec.title : null;
      const into = sections.find((x) => x.title === title);
      if (into) into.fields.push(...keep);
      else sections.push({ title, fields: keep, ...(sec.collapsed === true ? { collapsed: true } : {}) });
    }
  }
  return out;
}

/** Field keys a layout shows: header fields and the sections' fields. */
function shownFields(l: RecordLayout | null): string[] {
  if (!l) return [];
  return [...new Set([...(l.headerFields ?? []), ...(l.sections ?? []).flatMap((s) => s.fields)])];
}

/**
 * Candidates of both kinds in order: this project before studio-wide, a role before everyone, roles by key. A role
 * counts when the reader holds it studio-wide or in this project, directly or through a group.
 */
const CANDIDATES = `
  SELECT l.kind, l.project_id, l.layout, r.key AS role_key
  FROM record_layouts l
  LEFT JOIN roles r ON r.id = l.role_id
  WHERE l.entity_type = $1 AND (l.project_id IS NULL OR l.project_id = $2::bigint)
    AND (l.role_id IS NULL OR l.role_id IN (
      SELECT ra.role_id FROM role_assignments ra
      WHERE (ra.user_id = $3 OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = $3))
        AND (ra.project_id IS NULL OR ra.project_id = $2::bigint)))
  ORDER BY l.kind, l.project_id IS NULL, l.role_id IS NULL, r.key`;

/** The page and form layouts a reader gets on a type (in a project, or outside projects). */
export async function resolveLayouts(pool: pg.Pool | pg.ClientBase, access: Access, type: string, project: number | null): Promise<Record<LayoutKind, ReaderLayout | null>> {
  const out: Record<LayoutKind, ReaderLayout | null> = { page: null, form: null };
  if (!access.schema.types.has(type)) return out;
  for (const row of (await pool.query(CANDIDATES, [type, project, access.user.id])).rows) {
    const kind = row.kind as LayoutKind;
    if (out[kind]) continue;
    out[kind] = { layout: readerLayout(access, type, row.layout), role: row.role_key ?? null, project: row.project_id === null ? null : Number(row.project_id) };
  }
  return out;
}

export async function mayManageLayouts(db: pg.Pool | pg.ClientBase, access: Access, project: number | null): Promise<boolean> {
  return mayUseAbility(db, access, project, PROJECT_LAYOUTS);
}

export async function requireManageLayouts(db: pg.Pool | pg.ClientBase, access: Access, project: number | null): Promise<void> {
  if (!(await mayManageLayouts(db, access, project)))
    throw new ViewError(403, project === null ? "setting studio-wide record layouts needs the project_layouts ability studio-wide" : "setting this project's record layouts needs the project_layouts ability");
}

export interface LayoutRow {
  entityType: string;
  kind: LayoutKind;
  project: number | null;
  role: { key: string; name: string } | null;
  layout: RecordLayout;
  setAt: string;
}

/** The slots that apply on a page (the project's and the studio-wide ones), and the roles to choose from. */
export async function listLayouts(
  pool: pg.Pool,
  access: Access,
  type: string,
  project: number | null,
): Promise<{ layouts: LayoutRow[]; roles: Array<{ key: string; name: string }>; studio: boolean }> {
  if (!access.schema.types.has(type)) throw new ViewError(404, `unknown entity type "${type}"`);
  await requireManageLayouts(pool, access, project);
  const r = await pool.query(
    `SELECT l.kind, l.project_id, l.layout, l.set_at, r.key AS role_key, r.name AS role_name
     FROM record_layouts l LEFT JOIN roles r ON r.id = l.role_id
     WHERE l.entity_type = $1 AND (l.project_id IS NULL OR l.project_id = $2::bigint)
     ORDER BY l.kind, l.project_id IS NULL, l.role_id IS NULL, r.key`,
    [type, project],
  );
  const roles = await pool.query("SELECT key, name FROM roles ORDER BY builtin DESC, key");
  return {
    layouts: r.rows.map((x) => ({
      entityType: type,
      kind: x.kind,
      project: x.project_id === null ? null : Number(x.project_id),
      role: x.role_key === null ? null : { key: x.role_key, name: x.role_name },
      // As the manager may see it: a layout set by someone who sees more does not leak fields through the list.
      layout: readerLayout(access, type, x.layout),
      setAt: String(x.set_at),
    })),
    roles: roles.rows.map((x) => ({ key: x.key, name: x.name })),
    studio: await mayManageLayouts(pool, access, null),
  };
}

/** Puts a layout in a slot, or clears the slot (`layout` null). Journaled as a `_record_layout` event. */
export async function setLayout(pool: pg.Pool, access: Access, slot: LayoutSlot, layout: unknown): Promise<{ slot: LayoutSlot; layout: RecordLayout | null }> {
  if (!access.schema.types.has(slot.entityType)) throw new ViewError(404, `unknown entity type "${slot.entityType}"`);
  return inTransaction(pool, async (c) => {
    await requireManageLayouts(c, access, slot.project);
    const next = layout === null ? null : checkLayout(access, slot.entityType, slot.kind, layout);
    const { written: _, ...result } = await writeSlot(c, access, access.user.id, slot, next);
    return result;
  });
}

/**
 * Sets a slot that is still empty, as the server itself (no person): the starter setup's layouts (ADR-0095). Checked
 * against the whole schema and journaled with no actor, like the rest of the starter. A slot that already holds a
 * layout is left as it is. Returns whether it wrote.
 */
export async function seedLayout(pool: pg.Pool, schema: LoadedSchema, slot: LayoutSlot, layout: unknown): Promise<boolean> {
  const system = adminAccess({ id: 0, login: "system", name: "system", email: null, isAdmin: true, active: true, person: null, mustChangePassword: false, kind: "studio", language: null }, schema);
  const next = checkLayout(system, slot.entityType, slot.kind, layout);
  return inTransaction(pool, async (c) => (await writeSlot(c, system, null, slot, next, { onlyIfEmpty: true })).written);
}

/** Writes a checked layout (or null: clears) into a slot and journals it, inside the caller's transaction. */
async function writeSlot(
  c: pg.ClientBase,
  access: Access,
  actor: number | null,
  slot: LayoutSlot,
  next: RecordLayout | null,
  options: { onlyIfEmpty?: boolean } = {},
): Promise<{ slot: LayoutSlot; layout: RecordLayout | null; written: boolean }> {
  await c.query("SELECT pg_advisory_xact_lock($1)", [LAYOUTS_LOCK]);
  let roleId: number | null = null;
  if (slot.role !== null) {
    const role = await c.query("SELECT id FROM roles WHERE key = $1", [slot.role]);
    if (!role.rowCount) throw new ViewError(400, `unknown role "${slot.role}"`);
    roleId = Number(role.rows[0].id);
  }
  const old = (
    await c.query(
      "SELECT id, layout FROM record_layouts WHERE entity_type = $1 AND kind = $2 AND coalesce(project_id, 0) = coalesce($3::bigint, 0) AND coalesce(role_id, 0) = coalesce($4::bigint, 0)",
      [slot.entityType, slot.kind, slot.project, roleId],
    )
  ).rows[0];
  if (!old && next === null) return { slot, layout: null, written: false };
  if (old && options.onlyIfEmpty) return { slot, layout: null, written: false };
  let stored: RecordLayout | null = next;
  let id: number;
  let op: "create" | "update" | "delete";
  if (next === null) {
    id = Number(old.id);
    op = "delete";
    await c.query("DELETE FROM record_layouts WHERE id = $1", [id]);
  } else if (old) {
    id = Number(old.id);
    op = "update";
    const merged = keepHidden(access, slot.entityType, old.layout, next);
    // Compared as jsonb: the stored value comes back with its keys reordered.
    const changed = await c.query("UPDATE record_layouts SET layout = $2::jsonb, set_by = $3, set_at = now() WHERE id = $1 AND layout IS DISTINCT FROM $2::jsonb", [id, JSON.stringify(merged), actor]);
    if (!changed.rowCount) return { slot, layout: next, written: false };
    stored = merged;
  } else {
    op = "create";
    id = Number(
      (
        await c.query("INSERT INTO record_layouts (entity_type, kind, project_id, role_id, layout, set_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [
          slot.entityType,
          slot.kind,
          slot.project,
          roleId,
          JSON.stringify(next),
          actor,
        ])
      ).rows[0].id,
    );
  }
  const { last } = await appendEvents(c, actor, [
    { entityType: "_record_layout", entityId: id, op, projectId: slot.project, changes: { layout: [old ? old.layout : null, stored], slot } },
  ]);
  await notifyEvents(c, last);
  return { slot, layout: next, written: true };
}

/**
 * "View as user": the layouts someone else gets on a type, resolved with their access, and per kind the fields the
 * layout shows the checker but hides from them. Nothing of their records is read.
 */
export async function checkLayouts(
  pool: pg.Pool,
  access: Access,
  target: Access,
  type: string,
  project: number | null,
): Promise<{
  user: { id: number; name: string };
  typeHidden: boolean;
  page: (ReaderLayout & { hidden: string[] }) | null;
  form: (ReaderLayout & { hidden: string[] }) | null;
}> {
  if (!access.schema.types.has(type)) throw new ViewError(404, `unknown entity type "${type}"`);
  await requireManageLayouts(pool, access, project);
  const user = { id: target.user.id, name: target.user.name };
  if (!target.schema.types.has(type)) return { user, typeHidden: true, page: null, form: null };
  const theirs = await resolveLayouts(pool, target, type, project);
  // The same slot as the checker may see it, to name what the person misses.
  const slotLayout = async (r: ReaderLayout, kind: LayoutKind) => {
    const row = (
      await pool.query(
        `SELECT l.layout FROM record_layouts l LEFT JOIN roles r ON r.id = l.role_id
         WHERE l.entity_type = $1 AND l.kind = $2 AND coalesce(l.project_id, 0) = coalesce($3::bigint, 0) AND r.key IS NOT DISTINCT FROM $4`,
        [type, kind, r.project, r.role],
      )
    ).rows[0];
    return row ? readerLayout(access, type, row.layout) : null;
  };
  const withHidden = async (kind: LayoutKind) => {
    const r = theirs[kind];
    if (!r) return null;
    const seen = new Set(shownFields(r.layout));
    // Cut down to the checker's access too: the person may see fields the checker may not (rule 3).
    return { ...r, layout: readerLayout(access, type, r.layout), hidden: shownFields(await slotLayout(r, kind)).filter((k) => !seen.has(k)) };
  };
  return { user, typeHidden: false, page: await withHidden("page"), form: await withHidden("form") };
}
