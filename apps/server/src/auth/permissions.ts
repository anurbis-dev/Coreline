// Roles, rules, and compiled per-user access (ADR-0009). Union-only: a user may do what any of their rules allows.

import type pg from "pg";
import { validateFilter, type EntityTypeDef, type ResolvedFilter, type ResolvedReviewSource } from "@coreline/shared";
import { PROJECT_TYPE, type EntityTypeMeta, type FieldMeta, type LoadedSchema } from "../meta/meta.ts";
import { ADMIN_ROLE, type User } from "./auth.ts";
import { queryReferences } from "../data/query-fields.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { loadSettings } from "../settings.ts";
import { resolveSharing, type ResolvedSharing } from "../clients/config.ts";
import { clientAccess, loadClientScope, type ClientScope } from "../clients/access.ts";

/** Serializes changes that could remove the last administrator (ADR-0044). */
const ADMIN_LOCK = 7_007_044;

export const OPS = ["view", "create", "edit", "delete"] as const;
export type Op = (typeof OPS)[number];

/** What a role may do with the review of a file or image field (ADR-0039). */
export const REVIEW_CAPS = ["view", "write", "noteState", "reviewState"] as const;
export type ReviewCap = (typeof REVIEW_CAPS)[number];
/** The capabilities an edit rule grants. */
const WRITE_CAPS: readonly ReviewCap[] = ["write", "noteState", "reviewState"];

export interface RoleRule {
  /** Entity type key, or "*" for every type. */
  entityType: string;
  ops: Op[];
  /** Row condition in the filter language; `{ "me": true }` is the user's linked record. */
  where?: unknown;
  /** Narrows visible and editable fields; omitted means all fields. */
  fields?: { view?: string[]; edit?: string[] };
  /**
   * Review capabilities this rule grants on the file and image fields it covers (ADR-0039); omitted means every
   * capability its ops imply (`view` from view, the others from edit).
   */
  review?: ReviewCap[];
}

export class PermissionError extends Error {}

/**
 * Abilities a role grants besides record rules. `project_views`: set default views (ADR-0065); `project_layouts`: set
 * record page and form layouts (ADR-0069); `finance`: see finance fields and edit rates (ADR-0088), counted only from
 * studio-wide assignments; `project_dashboards`: pin dashboards into the bars and set default dashboards (ADR-0103).
 */
export const ROLE_ABILITIES = ["project_views", "project_layouts", "finance", "project_dashboards"] as const;
export const FINANCE = "finance";

/** A field only finance holders see (ADR-0088). */
export function isFinanceField(f: FieldMeta): boolean {
  return f.settings.finance === true && !f.builtin;
}

/**
 * A query field (ADR-0070) that summarizes, filters or sorts by a finance field, or a formula field (ADR-0093) that
 * reads one, directly, through a nested formula or through a query field that reads one: a finance field itself.
 */
export function readsFinance(schema: LoadedSchema, f: FieldMeta): boolean {
  if (f.storage.kind === "formula")
    return f.storage.reads.some((r) => {
      const m = schema.types.get(r.type)?.fields.get(r.field);
      return m !== undefined && m !== f && (isFinanceField(m) || (m.storage.kind === "query" && readsFinance(schema, m)));
    });
  if (f.storage.kind !== "query") return false;
  return queryReferences(schema, f.storage.spec).some((r) => {
    const ref = r.field === null ? undefined : schema.types.get(r.type)?.fields.get(r.field);
    return ref !== undefined && isFinanceField(ref);
  });
}

/** A field nobody edits in place: the server writes it (ADR-0088, a time log's cost). */
export function isReadOnlyField(f: FieldMeta): boolean {
  return f.settings.readOnly === true;
}
export type RoleAbility = (typeof ROLE_ABILITIES)[number];

/** Checks a role's abilities before they are saved. */
export function checkAbilities(abilities: unknown): RoleAbility[] {
  if (!Array.isArray(abilities)) throw new PermissionError("abilities must be a list");
  for (const a of abilities) if (!(ROLE_ABILITIES as readonly unknown[]).includes(a)) throw new PermissionError(`unknown ability "${String(a)}": known are ${ROLE_ABILITIES.join(", ")}`);
  return [...new Set(abilities as RoleAbility[])];
}

/** What one user may do, compiled against one schema version. */
export interface Access {
  user: User;
  admin: boolean;
  /** The schema as this user sees it: only visible entity types and fields. */
  schema: LoadedSchema;
  /** Row condition for an operation: null = every row, "deny" = no rows. */
  rows(entityType: string, op: Op): ResolvedFilter | null | "deny";
  canEditField(entityType: string, field: string): boolean;
  /** Row condition under which the user has a review capability on a field (ADR-0039): null = every row. */
  reviewRows(entityType: string, field: string, cap: ReviewCap): ResolvedFilter | null | "deny";
  /** Projects the user is a member of (ADR-0022): `{ "myProjects": true }` in filters. */
  myProjects: readonly number[];
  /** Holds the finance ability (ADR-0088): sees finance fields their rules grant, and edits rates. */
  finance: boolean;
}

interface TypeGrant {
  rows: Record<Op, Array<ResolvedFilter | null>>;
  view: Set<string> | "all";
  edit: Set<string> | "all";
  /** Rules with a review list: each grants its own capabilities, under its own condition and field list. */
  review: Array<{ cap: ReviewCap; condition: ResolvedFilter | null; fields: Set<string> | "all" }>;
  /**
   * Rules without one keep today's meaning (ADR-0039): their conditions and field lists combine across rules, as
   * record view and edit rights do.
   */
  legacy: { viewRows: Array<ResolvedFilter | null>; view: Set<string> | "all"; editRows: Array<ResolvedFilter | null>; edit: Set<string> | "all" };
}

export function adminAccess(user: User, schema: LoadedSchema, myProjects: readonly number[] = []): Access {
  const canEditField = (entityType: string, field: string) => {
    const f = schema.types.get(entityType)?.fields.get(field);
    return !f || !isReadOnlyField(f);
  };
  return { user, admin: true, schema, rows: () => null, canEditField, reviewRows: () => null, myProjects, finance: true };
}

/** Checks rules before they are saved: anything malformed is refused with a message naming the rule. */
export function checkRules(rules: unknown): RoleRule[] {
  if (!Array.isArray(rules)) throw new PermissionError("rules must be an array");
  return rules.map((r, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) throw new PermissionError(`rule ${i}: expected an object`);
    const rule = r as Partial<RoleRule>;
    if (typeof rule.entityType !== "string" || !rule.entityType) throw new PermissionError(`rule ${i}: entityType is required`);
    if (!Array.isArray(rule.ops) || rule.ops.length === 0 || !rule.ops.every((o) => (OPS as readonly string[]).includes(o)))
      throw new PermissionError(`rule ${i}: ops must list some of ${OPS.join(", ")}`);
    // null is neither "every row" (leave where out) nor a filter: refuse it rather than guess which was meant.
    if ("where" in rule && rule.where === null) throw new PermissionError(`rule ${i}: where must be a filter; leave it out to allow every row`);
    const f = rule.fields;
    if (f !== undefined && (typeof f !== "object" || f === null || Array.isArray(f) || [f.view, f.edit].some((l) => l !== undefined && !(Array.isArray(l) && l.every((k) => typeof k === "string")))))
      throw new PermissionError(`rule ${i}: fields.view and fields.edit must be lists of field keys`);
    if (rule.review !== undefined && !validReview(rule.review))
      throw new PermissionError(`rule ${i}: review must list some of ${REVIEW_CAPS.join(", ")}`);
    return rule as RoleRule;
  });
}

/**
 * Reads rules as stored, which may predate today's checks (the raw JSON editor accepted `"where": null` and
 * `"fields": []`). Never throws, and keeps what such rules always meant: a rule with `where: null` grants nothing
 * (its condition never validated), `fields` that is not a plain object means all fields, any other malformed rule
 * is skipped, and a `rules` value that is not a list gives no rules. `problems` says what was ignored.
 */
export function readStoredRules(rules: unknown): { rules: RoleRule[]; problems: string[] } {
  if (!Array.isArray(rules)) return { rules: [], problems: ["rules is not a list"] };
  const out: RoleRule[] = [];
  const problems: string[] = [];
  rules.forEach((r, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) return void problems.push(`rule ${i} is not an object`);
    const rule = r as Partial<RoleRule>;
    if (typeof rule.entityType !== "string" || !rule.entityType) return void problems.push(`rule ${i} has no entityType`);
    if (!Array.isArray(rule.ops) || rule.ops.length === 0 || !rule.ops.every((o) => (OPS as readonly string[]).includes(o)))
      return void problems.push(`rule ${i} has invalid ops`);
    if ("where" in rule && rule.where === null) return void problems.push(`rule ${i} has where: null and grants nothing`);
    if (rule.review !== undefined && !validReview(rule.review)) return void problems.push(`rule ${i} has an invalid review list`);
    const f = rule.fields as unknown;
    if (f === undefined || typeof f !== "object" || f === null || Array.isArray(f)) {
      if (f !== undefined) problems.push(`rule ${i} has fields that are not an object: all fields`);
      const { fields: _ignored, ...rest } = rule;
      return void out.push(rest as RoleRule);
    }
    const lists = f as { view?: unknown; edit?: unknown };
    if ([lists.view, lists.edit].some((l) => l !== undefined && !(Array.isArray(l) && l.every((k) => typeof k === "string"))))
      return void problems.push(`rule ${i} has field lists that are not lists of keys`);
    out.push(rule as RoleRule);
  });
  return { rules: out, problems };
}

function validReview(v: unknown): v is ReviewCap[] {
  return Array.isArray(v) && v.every((c) => (REVIEW_CAPS as readonly string[]).includes(c));
}

/** Compiles a user's rules against a schema. Rules naming unknown types or with invalid conditions grant nothing. */
export function compileAccess(
  user: User,
  schema: LoadedSchema,
  assignments: Array<{ rules: RoleRule[]; projectId: number | null }>,
  myProjects: readonly number[] = [],
  options: { finance?: boolean; mirrorTypes?: readonly string[] } = {},
): Access {
  if (user.isAdmin) return adminAccess(user, schema, myProjects);
  const finance = options.finance === true;
  const grants = new Map<string, TypeGrant>();
  const grantFor = (type: string): TypeGrant => {
    let g = grants.get(type);
    if (!g) {
      g = {
        rows: { view: [], create: [], edit: [], delete: [] },
        view: new Set(),
        edit: new Set(),
        review: [],
        legacy: { viewRows: [], view: new Set(), editRows: [], edit: new Set() },
      };
      grants.set(type, g);
    }
    return g;
  };

  for (const { rules, projectId } of assignments) {
    for (const rule of rules) {
      const types = rule.entityType === "*" ? [...schema.types.keys()] : [rule.entityType];
      for (const typeKey of types) {
        const type = schema.types.get(typeKey);
        if (!type) continue;
        const parts: unknown[] = [];
        if (projectId !== null) {
          if (type.projectScoped) parts.push({ field: "project", op: "is", value: { type: PROJECT_TYPE, id: projectId } });
          else if (typeKey === PROJECT_TYPE) parts.push({ field: "id", op: "is", value: projectId });
          else continue; // a project role says nothing about types outside projects
        }
        if (rule.where !== undefined) parts.push(rule.where);
        let condition: ResolvedFilter | null = null;
        if (parts.length > 0) {
          const v = validateFilter(parts.length === 1 ? parts[0] : { and: parts }, schema.schema, typeKey, { me: user.person, relativeDates: false, myProjects });
          // A row condition cannot read a query field (ADR-0070): its value depends on the reader's own rows.
          // Such a rule grants nothing, as an invalid one does.
          // Nor, without the finance ability, a finance field (ADR-0088): the rows seen would tell its values.
          if (!v.ok || usesComputed(v.filter) || (!finance && usesFinance(schema, v.filter))) continue;
          condition = v.filter;
        }
        const g = grantFor(typeKey);
        for (const op of rule.ops) g.rows[op].push(condition);
        if (rule.ops.includes("view")) g.view = union(g.view, rule.fields?.view);
        if (rule.ops.includes("edit") || rule.ops.includes("create")) g.edit = union(g.edit, rule.fields?.edit);
        // Review capabilities (ADR-0039). Without a list, a rule counts as before: viewing the field views its review,
        // editing it writes everything, combined across rules like record rights.
        if (rule.review === undefined) {
          if (rule.ops.includes("view")) {
            g.legacy.viewRows.push(condition);
            g.legacy.view = union(g.legacy.view, rule.fields?.view);
          }
          if (rule.ops.includes("edit")) g.legacy.editRows.push(condition);
          if (rule.ops.includes("edit") || rule.ops.includes("create")) g.legacy.edit = union(g.legacy.edit, rule.fields?.edit);
        } else {
          // With a list: what the ops imply, narrowed by the list, under this rule's own condition and fields.
          const caps = new Set<ReviewCap>(rule.review);
          const listed = (l: string[] | undefined) => (l === undefined ? ("all" as const) : new Set(l));
          if (rule.ops.includes("view") && caps.has("view")) g.review.push({ cap: "view", condition, fields: listed(rule.fields?.view) });
          if (rule.ops.includes("edit")) for (const cap of WRITE_CAPS) if (caps.has(cap)) g.review.push({ cap, condition, fields: listed(rule.fields?.edit) });
        }
      }
    }
  }

  const ruleRows = (entityType: string, op: Op): ResolvedFilter | null | "deny" => {
    const list = grants.get(entityType)?.rows[op] ?? [];
    if (list.length === 0) return "deny";
    if (list.some((c) => c === null)) return null;
    return { kind: "or", children: list as ResolvedFilter[] };
  };
  // Filled in below, once the review capabilities can be asked (ADR-0110).
  let reviewSource: ResolvedReviewSource | null = null;
  const mirrorTypes = new Set(options.mirrorTypes ?? []);
  const rows = (entityType: string, op: Op): ResolvedFilter | null | "deny" => {
    const base = ruleRows(entityType, op);
    if (base === "deny" || !reviewSource || !mirrorTypes.has(entityType)) return base;
    return base === null ? reviewSource : { kind: "and", children: [base, reviewSource] };
  };
  const visible = (typeKey: string, field: FieldMeta) => {
    const g = grants.get(typeKey);
    if (!g || g.rows.view.length === 0) return false;
    // A finance field is not even named to a reader without the ability, whatever their rules say (ADR-0088), nor is a
    // query field that reads one (ADR-0070).
    if (!finance && (isFinanceField(field) || readsFinance(schema, field))) return false;
    return field.builtin || g.view === "all" || g.view.has(field.def.key);
  };

  // The user's view of the schema: visible types and visible fields.
  const types = new Map<string, EntityTypeMeta>();
  for (const [key, type] of schema.types) {
    if (rows(key, "view") === "deny") continue;
    const fields = new Map<string, FieldMeta>();
    for (const [fk, f] of type.fields) if (visible(key, f)) fields.set(fk, f);
    types.set(key, { ...type, fields });
  }
  // Link fields keep all their targets: the references are visible in records anyway, and a path into a hidden
  // type still fails because that type is missing from the restricted schema.
  const restricted: Record<string, EntityTypeDef> = {};
  for (const t of types.values()) restricted[t.key] = { key: t.key, fields: [...t.fields.values()].map((f) => f.def) };

  const reviewRows = (entityType: string, field: string, cap: ReviewCap): ResolvedFilter | null | "deny" => {
    const g = grants.get(entityType);
    const f = types.get(entityType)?.fields.get(field);
    if (!g || !f) return "deny";
    // The field must also be editable for a write-side capability, as for any field change.
    if (cap !== "view" && !(g.edit === "all" || g.edit.has(field)) ) return "deny";
    const has = (set: Set<string> | "all") => set === "all" || set.has(field);
    const list = g.review.filter((x) => x.cap === cap && has(x.fields)).map((x) => x.condition);
    const legacy = g.legacy;
    if (cap === "view" ? has(legacy.view) : has(legacy.edit)) list.push(...(cap === "view" ? legacy.viewRows : legacy.editRows));
    if (list.length === 0) return "deny";
    if (list.some((c) => c === null)) return null;
    return { kind: "or", children: list as ResolvedFilter[] };
  };
  // Mirrored review notes follow their review (ADR-0110): a note mirrored from a review the reader may not view is
  // left out of the mirror types' rows. Not needed when the reader views every review there can be.
  if (mirrorTypes.size) {
    const visible: Array<{ type: string; field: string; where: ResolvedFilter | null }> = [];
    let restrictedReviews = false;
    for (const [typeKey, type] of schema.types) {
      for (const [fieldKey, f] of type.fields) {
        if (f.def.type !== "file" && f.def.type !== "image") continue;
        const where = reviewRows(typeKey, fieldKey, "view");
        if (where !== null) restrictedReviews = true;
        if (where !== "deny") visible.push({ type: typeKey, field: fieldKey, where });
      }
    }
    if (restrictedReviews) reviewSource = { kind: "reviewSource", visible };
  }

  return {
    user,
    admin: false,
    schema: { ...schema, types, schema: restricted },
    myProjects,
    finance,
    rows,
    reviewRows,
    canEditField: (entityType, field) => {
      const g = grants.get(entityType);
      const f = types.get(entityType)?.fields.get(field);
      if (!g || !f || f.builtin || isReadOnlyField(f)) return false;
      return g.edit === "all" || g.edit.has(field);
    },
  };
}

function union(current: Set<string> | "all", add: string[] | undefined): Set<string> | "all" {
  if (current === "all" || add === undefined) return "all";
  return new Set([...current, ...add]);
}

export type OpAccess = "all" | "filtered" | "none";

/** One user's compiled access in the form the admin panel and the CLI show ("why can X see this?"). */
export interface AccessReport {
  user: { id: number; login: string; name: string };
  admin: boolean;
  /** When given, row access is relative to this project: a project role without a condition is "all". */
  project: number | null;
  /** Only the types the user may see. */
  types: Array<{ key: string; ops: Record<Op, OpAccess>; fields: { view: "all" | string[]; edit: "all" | string[] } }>;
}

/**
 * Assignments as they count inside one project: studio-wide ones as they are, this project's ones as studio-wide
 * rules over the project's types (the "project is P" condition is implied), other projects' ones dropped.
 */
export function assignmentsInProject(
  schema: LoadedSchema,
  assignments: Array<{ rules: RoleRule[]; projectId: number | null }>,
  projectId: number,
): Array<{ rules: RoleRule[]; projectId: number | null }> {
  const inProject = (rule: RoleRule): RoleRule[] => {
    const types = rule.entityType === "*" ? [...schema.types.keys()] : [rule.entityType];
    const out: RoleRule[] = [];
    for (const key of types) {
      const type = schema.types.get(key);
      if (!type) continue;
      if (type.projectScoped) out.push({ ...rule, entityType: key });
      else if (key === PROJECT_TYPE) {
        const own = { field: "id", op: "is", value: projectId };
        out.push({ ...rule, entityType: key, where: rule.where === undefined ? own : { and: [own, rule.where] } });
      }
    }
    return out;
  };
  const kept: Array<{ rules: RoleRule[]; projectId: number | null }> = [];
  for (const a of assignments) {
    if (a.projectId === null) kept.push(a);
    else if (a.projectId === projectId) kept.push({ projectId: null, rules: a.rules.flatMap(inProject) });
  }
  return kept;
}

/** Reads compiled access back into a matrix: per visible type, each operation and the field lists. */
export function describeAccess(access: Access, schema: LoadedSchema, projectId: number | null): AccessReport {
  const types: AccessReport["types"] = [];
  for (const [key, type] of schema.types) {
    const visible = access.schema.types.get(key);
    if (!visible) continue;
    const ops = {} as Record<Op, OpAccess>;
    for (const op of OPS) {
      const rows = access.rows(key, op);
      ops[op] = rows === "deny" ? "none" : rows === null ? "all" : "filtered";
    }
    const viewKeys = [...visible.fields.keys()];
    const custom = [...type.fields.values()].filter((f) => !f.builtin).map((f) => f.def.key);
    const editable = custom.filter((k) => access.canEditField(key, k));
    const mayWrite = ops.edit !== "none" || ops.create !== "none";
    types.push({
      key,
      ops,
      fields: { view: viewKeys.length === type.fields.size ? "all" : viewKeys, edit: mayWrite && editable.length === custom.length ? "all" : editable },
    });
  }
  const { id, login, name } = access.user;
  return { user: { id, login, name }, admin: access.admin, project: projectId, types };
}

/** Loads role assignments and caches compiled access per user, schema version, and permissions version. */
export class PermissionService {
  private readonly pool: pg.Pool;
  private readonly cache = new Map<string, Access>();
  /** Project-scoped access, kept apart so many project ids can never flush the studio-wide entries every request uses. */
  private readonly projectCache = new Map<string, Access>();
  /** Roles whose stored rules were partly ignored, warned about once per process. */
  private readonly warned = new Set<string>();

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async accessFor(user: User, schema: LoadedSchema): Promise<Access> {
    return this.compiled(user, schema, null);
  }

  /**
   * What a user may do inside one project: their studio-wide roles plus that project's roles, without other projects'
   * roles. Used where an answer is about one project, such as which fields a project's screens may offer to edit.
   */
  async accessInProject(user: User, schema: LoadedSchema, projectId: number): Promise<Access> {
    return this.compiled(user, schema, projectId);
  }

  private async compiled(user: User, schema: LoadedSchema, projectId: number | null): Promise<Access> {
    // A client account's access comes only from what is shared with it, read fresh (ADR-0098); roles never count.
    if (user.kind === "client") return this.clientAccess(user, schema);
    const version = Number((await this.pool.query("SELECT version FROM permissions_version")).rows[0].version);
    // Labels follow the schema's language (ADR-0119), so a localized copy has its own entry.
    const key = `${user.id}:${version}:${schema.version}:${schema.language ?? ""}:${user.person?.type ?? ""}:${user.person?.id ?? ""}:${projectId ?? ""}`;
    const cache = projectId === null ? this.cache : this.projectCache;
    const hit = cache.get(key);
    if (hit) return hit;
    // Memberships change the permissions version too (ADR-0022), so this cache key covers them.
    const { assignments, myProjects, finance, mirrorTypes } = await this.load(user);
    const access = compileAccess(user, schema, projectId === null ? assignments : assignmentsInProject(schema, assignments, projectId), myProjects, { finance, mirrorTypes });
    if (cache.size > 5000) cache.clear();
    cache.set(key, access);
    return access;
  }

  /** What a user may do, as a matrix; inside one project when `projectId` is given. Not cached: an admin's question. */
  async report(user: User, schema: LoadedSchema, projectId: number | null): Promise<AccessReport> {
    if (user.kind === "client") return describeAccess(await this.clientAccess(user, schema), schema, projectId);
    const { assignments, myProjects, finance, mirrorTypes } = await this.load(user);
    const access = compileAccess(user, schema, projectId === null ? assignments : assignmentsInProject(schema, assignments, projectId), myProjects, { finance, mirrorTypes });
    return describeAccess(access, schema, projectId);
  }

  /** A client account's access over its current scope (ADR-0098). */
  async clientAccess(user: User, schema: LoadedSchema): Promise<Access> {
    const { sharing, scope } = await this.clientScope(user, schema);
    return clientAccess(user, schema, sharing, scope);
  }

  /** What is shared with a client account now, and the sharing setting it was read with. */
  async clientScope(user: User, schema: LoadedSchema): Promise<{ sharing: ResolvedSharing; scope: ClientScope }> {
    const sharing = resolveSharing(schema, (await loadSettings(this.pool))["client.sharing"]);
    return { sharing, scope: await loadClientScope(this.pool, schema, sharing, user.id) };
  }

  /** A user's memberships and role assignments (none for an admin, who bypasses rules). */
  private async load(
    user: User,
  ): Promise<{ assignments: Array<{ rules: RoleRule[]; projectId: number | null }>; myProjects: number[]; finance: boolean; mirrorTypes: string[] }> {
    const myProjects = (await this.pool.query("SELECT project_id FROM project_members WHERE user_id = $1 ORDER BY project_id", [user.id])).rows.map((x) => Number(x.project_id));
    if (user.isAdmin) return { assignments: [], myProjects, finance: true, mirrorTypes: [] };
    const r = await this.pool.query(
      `SELECT r.key, r.rules, r.abilities, ra.project_id FROM role_assignments ra JOIN roles r ON r.id = ra.role_id
       WHERE ra.user_id = $1 OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = $1)`,
      [user.id],
    );
    // Lenient: one old or hand-edited role must not lock its holders out of everything (strict checks run on save).
    const assignments = r.rows.map((row) => {
      const { rules, problems } = readStoredRules(row.rules);
      if (problems.length && !this.warned.has(row.key)) {
        this.warned.add(row.key);
        console.warn(`role "${row.key}": ${problems.join("; ")}`);
      }
      return { rules, projectId: row.project_id as number | null };
    });
    // Finance counts only from studio-wide assignments (ADR-0088): field visibility is per type, not per project.
    const finance = r.rows.some((row) => row.project_id === null && Array.isArray(row.abilities) && row.abilities.includes(FINANCE));
    return { assignments, myProjects, finance, mirrorTypes: await mirrorTypes(this.pool) };
  }

  async createGroup(key: string, name: string): Promise<number> {
    const r = await this.pool.query("INSERT INTO groups (key, name) VALUES ($1, $2) RETURNING id", [key, name]);
    await this.bump();
    return r.rows[0].id;
  }

  async addMember(groupKey: string, userId: number): Promise<void> {
    await this.pool.query("INSERT INTO group_members (group_id, user_id) SELECT id, $2 FROM groups WHERE key = $1 ON CONFLICT DO NOTHING", [groupKey, userId]);
    await this.bump();
  }

  async removeMember(groupKey: string, userId: number): Promise<void> {
    await this.keepingAnAdmin(async (c) => {
      await c.query("DELETE FROM group_members WHERE user_id = $2 AND group_id = (SELECT id FROM groups WHERE key = $1)", [groupKey, userId]);
    });
  }

  /**
   * Runs a change to accounts, groups or role assignments in one transaction, refuses it when no active administrator
   * would remain, and marks compiled permissions stale (ADR-0044).
   */
  async keepingAnAdmin<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    return inTransaction(this.pool, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock($1)", [ADMIN_LOCK]);
      const result = await fn(c);
      const left = await c.query("SELECT 1 FROM users u WHERE u.active AND user_is_admin(u.id) LIMIT 1");
      if (!left.rowCount) throw new PermissionError("at least one active administrator must remain");
      // While single sign-on is required, a break-glass login must stay an active administrator with a password, or a
      // provider outage would lock the studio out (ADR-0114).
      const glass = await c.query(
        `SELECT (SELECT value FROM settings WHERE key = 'auth.ssoRequired') = 'true'::jsonb AS required,
                EXISTS (SELECT 1 FROM users u
                         WHERE u.login IN (SELECT jsonb_array_elements_text(coalesce((SELECT value FROM settings WHERE key = 'auth.breakGlass'), '[]'::jsonb)))
                           AND u.active AND u.kind = 'studio' AND u.password_hash IS NOT NULL AND user_is_admin(u.id)) AS kept`,
      );
      if (glass.rows[0]?.required === true && glass.rows[0]?.kept !== true) {
        throw new PermissionError("single sign-on is required: at least one break-glass login must remain an active administrator with a password");
      }
      await c.query("UPDATE permissions_version SET version = version + 1");
      return result;
    });
  }

  /**
   * Creates or changes a role; abilities left out keep what the role has (none for a new role). A change of abilities
   * is journaled as a `_role` event (ADR-0065).
   */
  async saveRole(key: string, name: string, rules: unknown, abilities?: unknown, actorId: number | null = null): Promise<void> {
    const builtin = await this.pool.query("SELECT 1 FROM roles WHERE key = $1 AND builtin", [key]);
    if (builtin.rowCount) throw new PermissionError(`"${key}" is a built-in role and cannot be changed`);
    const checked = checkRules(rules);
    const able = abilities === undefined ? null : checkAbilities(abilities);
    await inTransaction(this.pool, async (c) => {
      const before = (await c.query("SELECT abilities FROM roles WHERE key = $1 FOR UPDATE", [key])).rows[0]?.abilities as string[] | undefined;
      const saved = await c.query(
        `INSERT INTO roles (key, name, rules, abilities) VALUES ($1, $2, $3, coalesce($4::text[], '{}'))
         ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, rules = EXCLUDED.rules, abilities = coalesce($4::text[], roles.abilities)
         RETURNING id, abilities`,
        [key, name, JSON.stringify(checked), able],
      );
      const after = saved.rows[0].abilities as string[];
      const was = before ?? [];
      if ([...was].sort().join(",") !== [...after].sort().join(",")) {
        const { last } = await appendEvents(c, actorId, [{ entityType: "_role", entityId: Number(saved.rows[0].id), op: "update", projectId: null, changes: { abilities: [was, after] } }]);
        await notifyEvents(c, last);
      }
    });
    await this.bump();
  }

  /** Gives a role to a user or a group, system-wide or for one project. */
  async assignRole(roleKey: string, to: { userId: number } | { groupKey: string }, projectId: number | null = null): Promise<void> {
    const role = await this.pool.query("SELECT id FROM roles WHERE key = $1", [roleKey]);
    if (!role.rowCount) throw new PermissionError(`unknown role "${roleKey}"`);
    let groupId: number | null = null;
    if ("groupKey" in to) {
      const g = await this.pool.query("SELECT id FROM groups WHERE key = $1", [to.groupKey]);
      if (!g.rowCount) throw new PermissionError(`unknown group "${to.groupKey}"`);
      groupId = g.rows[0].id;
    }
    await this.pool.query(
      `INSERT INTO role_assignments (role_id, user_id, group_id, project_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [role.rows[0].id, "userId" in to ? to.userId : null, groupId, projectId],
    );
    await this.bump();
  }

  async unassignRole(roleKey: string, to: { userId: number } | { groupKey: string }, projectId: number | null = null): Promise<void> {
    if (roleKey === ADMIN_ROLE && projectId === null) {
      await this.keepingAnAdmin((c) => deleteAssignment(c, roleKey, to, projectId));
      return;
    }
    await deleteAssignment(this.pool, roleKey, to, projectId);
    await this.bump();
  }

  /** Marks compiled permissions stale (role, group, membership changes). */
  async bump(): Promise<void> {
    await this.pool.query("UPDATE permissions_version SET version = version + 1");
  }
}

/**
 * The note types that can hold mirrored review notes (ADR-0110): those with links, read by a loose index scan of the
 * link table's (note_type, note_id) index, plus the type `review.noteMirror` names. Saving that setting bumps the
 * permissions version, so a new type counts before its first link.
 */
export async function mirrorTypes(db: pg.Pool | pg.ClientBase): Promise<string[]> {
  const r = await db.query(
    `WITH RECURSIVE t(k) AS (
       SELECT min(note_type) FROM review_note_links
       UNION ALL SELECT (SELECT min(note_type) FROM review_note_links WHERE note_type > t.k) FROM t WHERE t.k IS NOT NULL)
     SELECT k FROM t WHERE k IS NOT NULL`,
  );
  const out = new Set<string>(r.rows.map((x) => x.k as string));
  const config = (await loadSettings(db))["review.noteMirror"] as { type?: unknown } | undefined;
  if (typeof config?.type === "string") out.add(config.type);
  return [...out];
}

async function deleteAssignment(db: pg.Pool | pg.ClientBase, roleKey: string, to: { userId: number } | { groupKey: string }, projectId: number | null): Promise<void> {
  await db.query(
    `DELETE FROM role_assignments WHERE role_id = (SELECT id FROM roles WHERE key = $1)
       AND coalesce(user_id, 0) = coalesce($2, 0)
       AND coalesce(group_id, 0) = coalesce((SELECT id FROM groups WHERE key = $3), 0)
       AND coalesce(project_id, 0) = coalesce($4, 0)`,
    [roleKey, "userId" in to ? to.userId : null, "groupKey" in to ? to.groupKey : null, projectId],
  );
}

/** Whether a filter names a finance field anywhere: a condition, a link path, or inside a related node (ADR-0087). */
export function usesFinance(schema: LoadedSchema, f: ResolvedFilter): boolean {
  if (f.kind === "condition") {
    const hidden = (owner: string, key: string) => {
      const m = schema.types.get(owner)?.fields.get(key);
      return m !== undefined && (isFinanceField(m) || readsFinance(schema, m));
    };
    return hidden(f.owner, f.field.key) || f.steps.some((st) => hidden(st.from, st.field.key));
  }
  if (f.kind === "not") return usesFinance(schema, f.child);
  // A related condition (ADR-0087) over a finance field of the related type, or one reached through its link.
  if (f.kind === "related") {
    const via = schema.types.get(f.type)?.fields.get(f.via.key);
    return (via !== undefined && isFinanceField(via)) || usesFinance(schema, f.where);
  }
  if (f.kind === "reviewSource") return f.visible.some((e) => !!e.where && usesFinance(schema, e.where));
  return f.children.some((c) => usesFinance(schema, c));
}

function usesComputed(f: ResolvedFilter): boolean {
  if (f.kind === "condition") return !!f.field.computed || f.steps.some((st) => !!st.field.computed);
  if (f.kind === "not") return usesComputed(f.child);
  if (f.kind === "related") return usesComputed(f.where);
  if (f.kind === "reviewSource") return f.visible.some((e) => !!e.where && usesComputed(e.where));
  return f.children.some(usesComputed);
}
