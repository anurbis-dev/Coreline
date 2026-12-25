// A client account's access (ADR-0098): never compiled from roles, only from what is shared with its client groups.
// The scope is read per request as explicit id lists, so every path that takes an Access is limited without knowing
// about clients, and a list edit or a Trash move of a shared container shows at the next request.

import type pg from "pg";
import { validateFilter, type EntityRef, type EntityTypeDef, type ResolvedFilter } from "@coreline/shared";
import { PROJECT_TYPE, tableFor, type EntityTypeMeta, type FieldMeta, type LoadedSchema } from "../meta/meta.ts";
import type { User } from "../auth/auth.ts";
import type { Access } from "../auth/permissions.ts";
import { rowToRecord, selectColumns } from "../data/records.ts";
import type { ResolvedSharing } from "./config.ts";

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
  /** The first time any of the client's groups got it. */
  sharedAt: string;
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

const IN_CHUNK = 1000;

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

  const groupProject = new Map(groups.map((g) => [g.id, g.projectId]));
  const shares = (
    await db.query(
      `SELECT entity_type, entity_id, group_id, shared_at FROM client_shares WHERE group_id = ANY($1::bigint[]) AND entity_type = ANY($2::text[])
       ORDER BY shared_at, entity_type, entity_id`,
      [groups.map((g) => g.id), [...sharing.containers.keys()]],
    )
  ).rows;
  // Per container: the groups that share it, and the projects those groups are in.
  const byKey = new Map<string, { type: string; id: number; sharedAt: string; groups: number[]; projects: Set<number> }>();
  for (const s of shares) {
    const key = `${s.entity_type}:${s.entity_id}`;
    let e = byKey.get(key);
    if (!e) byKey.set(key, (e = { type: s.entity_type, id: Number(s.entity_id), sharedAt: new Date(s.shared_at).toISOString(), groups: [], projects: new Set() }));
    e.groups.push(Number(s.group_id));
    e.projects.add(groupProject.get(Number(s.group_id))!);
  }

  const itemWanted = new Map<string, Set<number>>();
  const pending: Array<{ c: SharedContainer; itemType: string; listed: number[] }> = [];
  for (const [typeKey, spec] of sharing.containers) {
    const wanted = [...byKey.values()].filter((e) => e.type === typeKey);
    if (!wanted.length) continue;
    const type = schema.types.get(typeKey)!;
    const r = await db.query(`SELECT ${selectColumns(type)} FROM "${type.table}" WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`, [wanted.map((e) => e.id)]);
    const live = new Map(r.rows.map((row) => [Number(row.id), rowToRecord(type, row)]));
    for (const e of wanted) {
      const rec = live.get(e.id);
      // A share counts only while the container is live and in the project of a group that shares it.
      if (!rec || rec.projectId === null || !e.projects.has(rec.projectId)) continue;
      const list = Array.isArray(rec.fields[spec.items]) ? (rec.fields[spec.items] as EntityRef[]) : [];
      const listed = list.filter((x) => x && x.type === spec.itemType && Number.isInteger(x.id)).map((x) => Number(x.id));
      const c: SharedContainer = { type: typeKey, id: e.id, projectId: rec.projectId, items: [], sharedAt: e.sharedAt, groups: e.groups.filter((g) => groupProject.get(g) === rec.projectId) };
      containers.push(c);
      add(typeKey, e.id);
      pending.push({ c, itemType: spec.itemType, listed });
      let w = itemWanted.get(spec.itemType);
      if (!w) itemWanted.set(spec.itemType, (w = new Set()));
      for (const id of listed) w.add(id);
    }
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
