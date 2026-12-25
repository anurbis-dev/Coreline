// A client account's access (ADR-0098): never compiled from roles, only from what is on the client site of its client
// groups' projects. A container is on the site while it is live and its flag field (named in `client.sharing`, a
// stored checkbox such as `playlist.client_review`) is on: ordinary data, set like any field (amendment of 2026-12-25).
// The scope is read per request as explicit id lists, so every path that takes an Access is limited without knowing
// about clients, and a flag edit, a list edit or a Trash move shows at the next request.

import type pg from "pg";
import { validateFilter, type EntityRef, type EntityTypeDef, type ResolvedFilter } from "@coreline/shared";
import { PROJECT_TYPE, tableFor, type EntityTypeMeta, type FieldMeta, type LoadedSchema } from "../meta/meta.ts";
import type { User } from "../auth/auth.ts";
import type { Access } from "../auth/permissions.ts";
import { rowToRecord, selectColumns, type StoredRecord } from "../data/records.ts";
import type { ResolvedContainer, ResolvedSharing } from "./config.ts";

export interface ClientGroupRef {
  id: number;
  projectId: number;
  name: string;
}

export interface SharedContainer {
  type: string;
  id: number;
  projectId: number;
  /** Item ids in list order, only live ones of the container's project. */
  items: number[];
  /** When its flag was last turned on (the journal), else when it was created. */
  sharedAt: string;
  /** The client's groups that see it: every one of its project. */
  groups: number[];
}

export interface ClientScope {
  groups: ClientGroupRef[];
  containers: SharedContainer[];
  /** Visible ids per type: containers, items and projects. */
  rows: ReadonlyMap<string, ReadonlySet<number>>;
  /** Projects of the client's groups. */
  projects: number[];
}

/** A container on the client site, as read for the scope or for the studio. */
export interface OnSiteContainer {
  spec: ResolvedContainer;
  record: StoredRecord;
  projectId: number;
  /** When the flag was last turned on; the record's creation time when not asked for (`sharedAt: false`). */
  sharedAt: string;
}

const IN_CHUNK = 1000;

/** SQL for "the flag is on" of a container type, on the type's own table (no alias). */
function flagSql(type: EntityTypeMeta, flag: string): string | null {
  const f = type.fields.get(flag);
  if (!f) return null;
  if (f.storage.kind === "column") return `"${f.storage.column}" IS TRUE`;
  if (f.storage.kind === "json") return `data -> '${flag.replace(/'/g, "''")}' = 'true'::jsonb`;
  return null;
}

/**
 * The live containers on the client site in the given projects, per configured container type: flag on, in one of the
 * projects, and the flag field used in that project (a field switched off in a project shows nothing there, because
 * nobody there can see or clear it). Ordered by when they were put on the site, then by type and id.
 * `sharedAt` reads the journal (one indexed lookup per container); paths that do not show it leave it off.
 */
export async function containersOnSite(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  sharing: ResolvedSharing,
  projects: readonly number[],
  opts: { only?: { type: string; id: number }; sharedAt?: boolean } = {},
): Promise<OnSiteContainer[]> {
  const only = opts.only;
  const out: OnSiteContainer[] = [];
  if (!projects.length) return out;
  for (const spec of sharing.containers.values()) {
    if (only && only.type !== spec.type) continue;
    const type = schema.types.get(spec.type);
    const cond = type && flagSql(type, spec.flag);
    if (!type || !cond) continue;
    const r = await db.query(
      `SELECT ${selectColumns(type)} FROM "${type.table}" WHERE project_id = ANY($1::bigint[]) AND deleted_at IS NULL AND ${cond}${only ? " AND id = $2" : ""}`,
      only ? [projects, only.id] : [projects],
    );
    const live = r.rows
      .map((row) => rowToRecord(type, row))
      .filter((rec) => rec.projectId !== null && schema.enabledIn(rec.projectId, type.key) && schema.fieldEnabledIn(rec.projectId, type.key, spec.flag));
    if (!live.length) continue;
    // When the flag last changed (it is on now, so that change turned it on); a record created with it on has its
    // create event, which lists every field set. Per container, newest first on events_entity, stopping at the first.
    const at = new Map<number, string>();
    const ids = live.map((x) => x.id);
    for (let i = 0; opts.sharedAt && i < ids.length; i += IN_CHUNK) {
      const ev = await db.query(
        `SELECT x.id, e.created_at FROM unnest($2::bigint[]) AS x(id)
         CROSS JOIN LATERAL (SELECT created_at FROM events WHERE entity_type = $1 AND entity_id = x.id AND op IN ('create', 'update') AND changes ? $3
                             ORDER BY seq DESC LIMIT 1) e`,
        [type.key, ids.slice(i, i + IN_CHUNK), spec.flag],
      );
      for (const e of ev.rows) at.set(Number(e.id), new Date(e.created_at).toISOString());
    }
    for (const rec of live) out.push({ spec, record: rec, projectId: rec.projectId!, sharedAt: at.get(rec.id) ?? new Date(rec.createdAt).toISOString() });
  }
  return out.sort((a, b) => a.sharedAt.localeCompare(b.sharedAt) || a.spec.type.localeCompare(b.spec.type) || a.record.id - b.record.id);
}

/** The item ids a container lists, of its item type, in list order (duplicates and other types left out). */
export function listedItems(c: OnSiteContainer | { spec: ResolvedContainer; record: StoredRecord }): number[] {
  const list = Array.isArray(c.record.fields[c.spec.items]) ? (c.record.fields[c.spec.items] as EntityRef[]) : [];
  return list.filter((x) => x && x.type === c.spec.itemType && Number.isInteger(Number(x.id))).map((x) => Number(x.id));
}

/** Reads what a client account may see now. */
export async function loadClientScope(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, sharing: ResolvedSharing, userId: number): Promise<ClientScope> {
  const groups: ClientGroupRef[] = (
    await db.query(
      // A group counts only while its project is live: a project in the Trash shares nothing (its records stay live).
      `SELECT g.id, g.project_id, g.name FROM client_group_members m JOIN client_groups g ON g.id = m.group_id
       JOIN "${tableFor(PROJECT_TYPE)}" p ON p.id = g.project_id AND p.deleted_at IS NULL
       WHERE m.user_id = $1 ORDER BY g.id`,
      [userId],
    )
  ).rows.map((r) => ({ id: Number(r.id), projectId: Number(r.project_id), name: r.name as string }));
  const projects = [...new Set(groups.map((g) => g.projectId))].sort((a, b) => a - b);
  const rows = new Map<string, Set<number>>();
  const add = (type: string, id: number) => {
    let s = rows.get(type);
    if (!s) rows.set(type, (s = new Set()));
    s.add(id);
  };
  for (const p of projects) add(PROJECT_TYPE, p);
  const containers: SharedContainer[] = [];
  if (!groups.length || !sharing.containers.size) return { groups, containers, rows, projects };

  const onSite = await containersOnSite(db, schema, sharing, projects, { sharedAt: true });
  const itemWanted = new Map<string, Set<number>>();
  const pending: Array<{ c: SharedContainer; itemType: string; listed: number[] }> = [];
  for (const o of onSite) {
    const listed = listedItems(o);
    const c: SharedContainer = { type: o.spec.type, id: o.record.id, projectId: o.projectId, items: [], sharedAt: o.sharedAt, groups: groups.filter((g) => g.projectId === o.projectId).map((g) => g.id) };
    containers.push(c);
    add(o.spec.type, o.record.id);
    pending.push({ c, itemType: o.spec.itemType, listed });
    let w = itemWanted.get(o.spec.itemType);
    if (!w) itemWanted.set(o.spec.itemType, (w = new Set()));
    for (const id of listed) w.add(id);
  }
  // Items: live, and in the container's own project (a link to another project's record shares nothing).
  const itemProject = new Map<string, Map<number, number | null>>();
  for (const [typeKey, ids] of itemWanted) {
    const type = schema.types.get(typeKey)!;
    const r = ids.size ? await db.query(`SELECT id, project_id FROM "${type.table}" WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`, [[...ids]]) : { rows: [] };
    itemProject.set(typeKey, new Map(r.rows.map((x) => [Number(x.id), x.project_id === null ? null : Number(x.project_id)])));
  }
  for (const { c, itemType, listed } of pending) {
    const live = itemProject.get(itemType)!;
    const seen = new Set<number>();
    for (const id of listed) {
      if (seen.has(id) || live.get(id) !== c.projectId) continue;
      seen.add(id);
      c.items.push(id);
      add(itemType, id);
    }
  }
  return { groups, containers, rows, projects };
}

/** An `id in [...]` row condition, in chunks; "deny" for no ids. */
export function idCondition(schema: LoadedSchema, type: string, ids: ReadonlySet<number> | undefined): ResolvedFilter | "deny" {
  if (!ids || !ids.size) return "deny";
  const all = [...ids].sort((a, b) => a - b);
  const parts: ResolvedFilter[] = [];
  for (let i = 0; i < all.length; i += IN_CHUNK) {
    const v = validateFilter({ field: "id", op: "in", value: all.slice(i, i + IN_CHUNK) }, schema.schema, type);
    if (!v.ok) return "deny";
    parts.push(v.filter);
  }
  return parts.length === 1 ? parts[0]! : { kind: "or", children: parts };
}

/** The Access of a client account over its scope: view only, configured fields only (ADR-0098). */
export function clientAccess(user: User, schema: LoadedSchema, sharing: ResolvedSharing, scope: ClientScope): Access {
  // Fields per visible type: built-ins plus the configured ones. Not a container's items list: it may name items that are
  // in the Trash or in another project, which the client API lists from the scope instead.
  const allowed = new Map<string, Set<string>>();
  const allow = (type: string, keys: Iterable<string>) => {
    let s = allowed.get(type);
    if (!s) allowed.set(type, (s = new Set()));
    for (const k of keys) s.add(k);
  };
  allow(PROJECT_TYPE, sharing.project);
  for (const [t, keys] of sharing.items) allow(t, keys);
  for (const c of sharing.containers.values()) allow(c.type, c.fields);

  const conditions = new Map<string, ResolvedFilter>();
  const types = new Map<string, EntityTypeMeta>();
  for (const [key, list] of allowed) {
    const type = schema.types.get(key);
    if (!type) continue;
    const condition = idCondition(schema, key, scope.rows.get(key));
    if (condition === "deny") continue;
    conditions.set(key, condition);
    const fields = new Map<string, FieldMeta>();
    for (const [fk, f] of type.fields) if (f.builtin || list.has(fk)) fields.set(fk, f);
    types.set(key, { ...type, fields });
  }
  const restricted: Record<string, EntityTypeDef> = {};
  for (const t of types.values()) restricted[t.key] = { key: t.key, fields: [...t.fields.values()].map((f) => f.def) };

  return {
    user,
    admin: false,
    schema: { ...schema, types, schema: restricted },
    myProjects: scope.projects,
    finance: false,
    rows: (entityType, op) => (op === "view" ? (conditions.get(entityType) ?? "deny") : "deny"),
    canEditField: () => false,
    // Viewing the review of a visible file or image field of an item; writing comes with client notes (slice 4).
    reviewRows: (entityType, field, cap) => {
      if (cap !== "view" || !sharing.items.has(entityType)) return "deny";
      const f = types.get(entityType)?.fields.get(field);
      if (!f || (f.def.type !== "file" && f.def.type !== "image")) return "deny";
      return conditions.get(entityType) ?? "deny";
    },
  };
}

/**
 * A client's Access for one feedback write (ADR-0099): the client's own access, plus edit of the one decision field on
 * the one item, and creating a note of the configured type with the configured fields. Built per request around the
 * operations the server composes, so a client never names a field or a record of its own choosing.
 */
export function clientFeedbackAccess(
  base: Access,
  schema: LoadedSchema,
  sharing: ResolvedSharing,
  write: { itemType: string; itemId: number; decision?: string; note?: { fields: ReadonlySet<string>; replyTo: number | null } },
): Access {
  const types = new Map(base.schema.types);
  const widen = (key: string, extra: Iterable<string>) => {
    const full = schema.types.get(key);
    if (!full) return;
    const fields = new Map(types.get(key)?.fields ?? []);
    for (const [fk, f] of full.fields) if (f.builtin) fields.set(fk, f);
    for (const fk of extra) {
      const f = full.fields.get(fk);
      if (f) fields.set(fk, f);
    }
    types.set(key, { ...full, fields });
  };
  if (write.decision) widen(write.itemType, [write.decision]);
  const noteType = write.note && sharing.notes ? sharing.notes.type : null;
  if (noteType && write.note) widen(noteType, write.note.fields);
  const restricted: Record<string, EntityTypeDef> = {};
  for (const t of types.values()) restricted[t.key] = { key: t.key, fields: [...t.fields.values()].map((f) => f.def) };
  const item = idCondition(schema, write.itemType, new Set([write.itemId]));
  const replyTo = noteType && write.note?.replyTo ? idCondition(schema, noteType, new Set([write.note.replyTo])) : "deny";
  return {
    ...base,
    schema: { ...base.schema, types, schema: restricted },
    rows: (entityType, op) => {
      if (write.decision && entityType === write.itemType && op === "edit") return item;
      if (noteType && entityType === noteType) return op === "create" ? null : op === "view" ? replyTo : "deny";
      return base.rows(entityType, op);
    },
    canEditField: (entityType, field) =>
      (!!write.decision && entityType === write.itemType && field === write.decision) || (!!noteType && entityType === noteType && !!write.note?.fields.has(field)),
  };
}
