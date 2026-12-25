// Dashboards (ADR-0074): pages of widgets for one project, every project, or the studio; private, shared with
// everyone, or shared with roles. A reader gets only the dashboards they may see, and on each only the widgets whose
// types and fields they may see (the overview's check, ADR-0062). Every change is journaled as a "_dashboard" event.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import {
  embedTemplateProblem,
  embedTokens,
  embedUsesSelection,
  findField,
  FOLLOW_READS,
  followsRecord,
  hasContext,
  isFieldToken,
  isRowSource,
  MAX_TAB_WIDGETS,
  MAX_TABS,
  tabsOf,
  tabsProblem,
  type DashboardTab,
  isInPlaceGrid,
  isSource,
  usesContext,
  validateFilter,
  walkLinkPath,
  type FieldLookup,
} from "@coreline/shared";
import { gridProblem, isWidget, MAX_RECORD_FIELDS, readerWidget, widgetVisible, withStandIn, type Widget } from "../api/overview.ts";
import { ViewError } from "./views.ts";

export const SCOPES = ["project", "studio"] as const;
export type Scope = (typeof SCOPES)[number];
export const VISIBILITIES = ["private", "shared", "roles"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/**
 * One `read-many` loads a dashboard's open tab (ADR-0103 slice 3): as many widgets as it takes requests, per tab, and
 * per dashboard without tabs.
 */
export const MAX_DASHBOARD_WIDGETS = MAX_TAB_WIDGETS;
export const MAX_DASHBOARDS_PER_USER = 200;
const MAX_DEFINITION_BYTES = 256 * 1024;
const MAX_ROLES = 20;

export interface DashboardDefinition {
  widgets: Widget[];
  /** A page about one record of this type (ADR-0103), shown as a tab of its record page. */
  context?: { type: string };
  /** Tabs, each its own grid of widgets (ADR-0103 slice 3); every widget in one. */
  tabs?: DashboardTab[];
}

const TYPE_KEY = /^[a-z][a-z0-9_]{0,39}$/;

/** The record type a stored definition is about, or null. */
export function contextTypeOf(d: unknown): string | null {
  const c = d !== null && typeof d === "object" ? (d as { context?: unknown }).context : undefined;
  const type = c !== null && typeof c === "object" ? (c as { type?: unknown }).type : undefined;
  return typeof type === "string" ? type : null;
}

/** The reader's fields, for link paths (the schema they get is already cut to what they may see). */
function fieldsOf(access: Access): FieldLookup {
  return (type, key) => findField(access.schema.schema, type, key);
}

export interface DashboardSummary {
  id: number;
  scope: Scope;
  /** Scope "project": the project, or null for every project. */
  project: number | null;
  name: string;
  owner: { id: number; name: string };
  visibility: Visibility;
  /** Role keys, for visibility "roles". */
  roles: string[];
  version: number;
  updatedAt: string;
  /** Whether the reader may change it: its owner, or an administrator. */
  editable: boolean;
  /** The record type it is a page about (ADR-0103), or null. */
  context: string | null;
}

export interface Dashboard extends DashboardSummary {
  definition: DashboardDefinition;
}

export interface DashboardContext {
  pool: pg.Pool;
  /** Whether the reader may see a project (its record); dashboards of one project need it. */
  projectVisible(access: Access, project: number): Promise<boolean>;
}

/**
 * Checks a definition as the author saves it: widgets as the overview's (grid places, options), the record context, and
 * the follows (ADR-0103) against what the author may see.
 */
export function checkDefinition(d: unknown, access: Access): DashboardDefinition {
  if (d === null || typeof d !== "object" || Array.isArray(d)) throw new ViewError(400, "definition must be an object");
  const extra = Object.keys(d).filter((k) => k !== "widgets" && k !== "context" && k !== "tabs");
  if (extra.length) throw new ViewError(400, `unknown definition keys: ${extra.join(", ")}`);
  const widgets = (d as { widgets?: unknown }).widgets;
  if (!Array.isArray(widgets)) throw new ViewError(400, "definition.widgets must be a list");
  const tabbed = (d as { tabs?: unknown }).tabs !== undefined;
  // With tabs each holds up to 20 (checked with the tabs below); without, the page does.
  if (!tabbed && widgets.length > MAX_DASHBOARD_WIDGETS) throw new ViewError(400, `at most ${MAX_DASHBOARD_WIDGETS} widgets per dashboard (or per tab, with tabs)`);
  if (widgets.length > MAX_TABS * MAX_TAB_WIDGETS) throw new ViewError(400, `at most ${MAX_TABS * MAX_TAB_WIDGETS} widgets per dashboard`);
  if (Buffer.byteLength(JSON.stringify(d)) > MAX_DEFINITION_BYTES) throw new ViewError(400, `a definition is at most ${MAX_DEFINITION_BYTES} bytes`);
  const keys = new Set<string>();
  widgets.forEach((w, i) => {
    const key = (w as { key?: unknown } | null)?.key;
    // A web page's address gets its own reason (ADR-0103 slice 4).
    const display = (w as { display?: unknown } | null)?.display;
    if (display === "web") {
      const problem = embedTemplateProblem((w as { options?: { url?: unknown } }).options?.url);
      if (problem) throw new ViewError(400, `widget ${i + 1}${typeof key === "string" ? ` ("${key}")` : ""}: ${problem}`);
    }
    if (!isWidget(w)) throw new ViewError(400, `widget ${i + 1}${typeof key === "string" ? ` ("${key}")` : ""} is not a valid widget (ADR-0062, ADR-0074)`);
    if (keys.has(w.key)) throw new ViewError(400, `widget key "${w.key}" is used twice`);
    keys.add(w.key);
  });
  const raw = (d as { context?: unknown }).context;
  let context: string | null = null;
  if (raw !== undefined) {
    const type = raw !== null && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 1 ? (raw as { type?: unknown }).type : undefined;
    if (typeof type !== "string" || !TYPE_KEY.test(type)) throw new ViewError(400, 'definition.context must be { "type": "<type key>" }');
    if (!access.schema.types.has(type)) throw new ViewError(400, `definition.context: unknown entity type "${type}"`);
    context = type;
  }
  const tabs = (d as { tabs?: unknown }).tabs;
  const problem = tabsProblem(tabs, widgets as Widget[]);
  if (problem) throw new ViewError(400, problem);
  checkLinks(widgets as Widget[], context, access);
  return {
    widgets: widgets as Widget[],
    ...(context ? { context: { type: context } } : {}),
    ...(tabbed ? { tabs: (tabs as DashboardTab[]).map((t) => ({ key: t.key, title: t.title.trim(), widgets: t.widgets })) } : {}),
  };
}

/**
 * The record placeholders and follows of a dashboard's widgets (ADR-0103), against what the author may see: a
 * placeholder only on a dashboard about a type, where it must fit the link it is compared with; a follow names another
 * widget that can be a source, forms no cycle, comes from a widget with a type and a read that takes a filter, and
 * walks visible link fields from the follower's type to the source's.
 */
function checkLinks(widgets: Widget[], context: string | null, access: Access): void {
  const byKey = new Map(widgets.map((w) => [w.key, w]));
  const fieldOf = fieldsOf(access);
  for (const w of widgets) {
    if (usesContext(w)) {
      if (!context) throw new ViewError(400, `widget "${w.key}" reads relative to a record ({ "context": "record" }), but the dashboard is about no type (definition.context)`);
      const stood = withStandIn(w, context)!;
      for (const [what, type, filter] of [
        ["filter", w.type, stood.filter],
        ["body.filter", typeof w.body.type === "string" ? w.body.type : w.type, stood.body.filter],
      ] as const) {
        if (filter === undefined || filter === null || type === undefined) continue;
        const r = validateFilter(filter, access.schema.schema, type);
        if (!r.ok) throw new ViewError(400, `widget "${w.key}" ${what}: ${r.errors[0]?.message ?? "invalid"} (the record placeholder stands for a ${context})`);
      }
    }
    // A grid set up in place (ADR-0103 slice 2) names only what the saver may see, with the record stood in for.
    if (isInPlaceGrid(w)) {
      const problem = gridProblem(access.schema, (withStandIn(w, context) ?? w).body);
      if (problem) throw new ViewError(400, `widget "${w.key}": ${problem}`);
    }
    checkRecordWidget(w, context, access);
    const f = w.follow;
    if (!f) {
      if (w.display === "web" && embedUsesSelection(w.options?.url)) throw new ViewError(400, `widget "${w.key}": its address has a {selection.…} token, so it must follow a grid or a strip of media`);
      if (w.display === "fields" && !hasContext(w.body.filter)) throw new ViewError(400, `widget "${w.key}" shows one record's fields: it must follow a grid or a strip of media, or show this page's record ({ "field": "id", "op": "is", "value": { "context": "record" } })`);
      continue;
    }
    const source = byKey.get(f.source);
    if (!source) throw new ViewError(400, `widget "${w.key}" follows "${f.source}", which is not a widget of this dashboard`);
    if (!isSource(source)) throw new ViewError(400, `widget "${w.key}" follows "${f.source}", which cannot be a source (a grid, a strip of media, or a bar or pie chart with one grouping)`);
    // A web page, an activity feed and a record's fields follow the selected record itself (ADR-0103 slice 4).
    if (followsRecord(w)) {
      if (!isRowSource(source)) throw new ViewError(400, `widget "${w.key}" follows "${f.source}": a ${w.display} widget follows a grid or a strip of media (a selected record), not a chart`);
      if (f.path !== "") throw new ViewError(400, `widget "${w.key}" follows "${f.source}" through "${f.path}": a ${w.display} widget shows the selected record itself (path "")`);
      if (w.display === "fields" && w.type !== source.type) throw new ViewError(400, `widget "${w.key}" shows ${String(w.type)} fields but follows "${f.source}", a list of ${String(source.type)}`);
      if (w.display === "activity" && w.body.of === "record") throw new ViewError(400, `widget "${w.key}" reads both the selected record and this page's record; choose one`);
      if (w.display === "web") for (const t of embedTokens(String(w.options?.url))) if (t.scope === "selection" && isFieldToken(t) && !fieldOf(String(source.type), t.key)) throw new ViewError(400, `widget "${w.key}": {selection.${t.key}} is not a field of ${String(source.type)}`);
      continue;
    }
    if (typeof w.type !== "string" || !(FOLLOW_READS as readonly string[]).includes(w.read))
      throw new ViewError(400, `widget "${w.key}" cannot follow another: it needs a type and a read that takes a filter (${FOLLOW_READS.join(", ")})`);
    const seen = new Set([w.key]);
    for (let at: Widget | undefined = source; at?.follow; at = byKey.get(at.follow.source)) {
      if (seen.has(at.key)) throw new ViewError(400, `widget "${w.key}" follows in a cycle (${[...seen, at.key].join(" → ")})`);
      seen.add(at.key);
    }
    const end = walkLinkPath(fieldOf, w.type, f.path);
    if (!end.ok) throw new ViewError(400, `widget "${w.key}" follows "${f.source}" through "${f.path}": ${end.error}`);
    if (end.to !== source.type) throw new ViewError(400, `widget "${w.key}" follows "${f.source}" through "${f.path}", which leads to "${end.to}", not "${source.type}"`);
    if (end.multi && !isRowSource(source)) throw new ViewError(400, `widget "${w.key}" follows the chart "${f.source}" through a link to several records; a chart's segment needs single links`);
  }
}

/**
 * The slice 4 widgets' own checks on save (ADR-0103), as the saver: a web page's `{record.<field>}` tokens are fields of
 * the context type; an activity feed's types are types; a record's fields are own fields of its type.
 */
function checkRecordWidget(w: Widget, context: string | null, access: Access): void {
  const schema = access.schema;
  if (w.display === "web") {
    for (const t of embedTokens(String(w.options?.url)))
      if (t.scope === "record" && isFieldToken(t) && context && !schema.types.get(context)?.fields.has(t.key)) throw new ViewError(400, `widget "${w.key}": {record.${t.key}} is not a field of ${context}`);
  }
  if (w.display === "activity") {
    const unknown = ((w.body.types ?? []) as string[]).filter((t) => !schema.types.has(t));
    if (unknown.length) throw new ViewError(400, `widget "${w.key}": unknown entity type ${unknown.map((t) => `"${t}"`).join(", ")}`);
  }
  if (w.display === "fields") {
    const type = schema.types.get(String(w.type));
    if (!type) throw new ViewError(400, `widget "${w.key}": unknown entity type "${String(w.type)}"`);
    const unknown = ((w.options?.fields ?? []) as string[]).filter((k) => !type.fields.has(k));
    if (unknown.length) throw new ViewError(400, `widget "${w.key}": unknown field ${unknown.map((k) => `"${k}"`).join(", ")} on "${type.key}"`);
    if (w.body.filter !== undefined && w.body.filter !== null && !hasContext(w.body.filter)) {
      const r = validateFilter(w.body.filter, schema.schema, type.key);
      if (!r.ok) throw new ViewError(400, `widget "${w.key}" body.filter: ${r.errors[0]?.message ?? "invalid"}`);
    }
  }
}

/**
 * The widgets of a definition this reader may see (rule 3): one naming a hidden type or field is left out, and so is a
 * follower whose path they cannot walk or whose source is left out (ADR-0103), down a chain.
 */
export function readerDefinition(d: unknown, access: Access): DashboardDefinition {
  const widgets = d !== null && typeof d === "object" && Array.isArray((d as { widgets?: unknown }).widgets) ? ((d as { widgets: unknown[] }).widgets as unknown[]) : [];
  const context = contextTypeOf(d);
  const fieldOf = fieldsOf(access);
  let kept = widgets.filter((w): w is Widget => isWidget(w) && widgetVisible(access, w, context));
  for (;;) {
    const keys = new Map(kept.map((w) => [w.key, w]));
    const next = kept.filter((w) => {
      if (!w.follow) return true;
      const source = keys.get(w.follow.source);
      // A record follower (ADR-0103 slice 4) needs its row source; a web page's selection tokens name its fields.
      if (followsRecord(w)) {
        if (!source || !isRowSource(source) || w.follow.path !== "") return false;
        if (w.display === "fields" && w.type !== source.type) return false;
        if (w.display === "web") return embedTokens(String(w.options?.url)).every((t) => t.scope !== "selection" || !isFieldToken(t) || fieldOf(String(source.type), t.key) !== undefined);
        return true;
      }
      const end = typeof w.type === "string" ? walkLinkPath(fieldOf, w.type, w.follow.path) : null;
      return source !== undefined && end?.ok === true && end.to === source.type;
    });
    if (next.length === kept.length) break;
    kept = next;
  }
  // Tabs (ADR-0103 slice 3): each cut to the widgets kept; a tab whose stored widgets are all left out is left out
  // (its title may name what the reader cannot see), an empty one stays.
  const shown = new Set(kept.map((w) => w.key));
  const tabs = tabsOf(d as { tabs?: unknown })
    .map((t) => ({ key: t.key, title: t.title, widgets: t.widgets.filter((k) => shown.has(k)), stored: t.widgets.length }))
    .filter((t) => t.widgets.length || !t.stored)
    .map(({ stored: _stored, ...t }) => t);
  // A widget the stored tabs do not place (a damaged definition) is not drawn on any tab.
  if (tabs.length) {
    const placed = new Set(tabs.flatMap((t) => t.widgets));
    kept = kept.filter((w) => placed.has(w.key));
  }
  kept = kept.map((w) => readerWidget(access, w));
  return { widgets: kept, ...(context && access.schema.types.has(context) ? { context: { type: context } } : {}), ...(tabs.length ? { tabs } : {}) };
}

const SELECT = `
  SELECT d.*, u.name AS owner_name,
    coalesce((SELECT array_agg(r.key ORDER BY r.key) FROM dashboard_roles dr JOIN roles r ON r.id = dr.role_id WHERE dr.dashboard_id = d.id), '{}') AS role_keys
  FROM dashboards d JOIN users u ON u.id = d.owner_id`;

/**
 * Who may see a row, in SQL ($1 the reader's id, $2 whether they are an administrator): the owner; anyone when shared;
 * holders of one of its roles, studio-wide or in the dashboard's project, directly or through a group (as default
 * views, ADR-0065); administrators every one that is not private. For a dashboard of every project, a role held in
 * the project being viewed counts ($3, null outside a project); a studio dashboard counts studio-wide roles only.
 */
export const VISIBLE = `(
  d.owner_id = $1 OR d.visibility = 'shared' OR ($2 AND d.visibility <> 'private')
  OR (d.visibility = 'roles' AND EXISTS (
    SELECT 1 FROM dashboard_roles dr JOIN role_assignments ra ON ra.role_id = dr.role_id
    WHERE dr.dashboard_id = d.id
      AND (ra.user_id = $1 OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = $1))
      AND (ra.project_id IS NULL OR ra.project_id = CASE WHEN d.scope = 'project' THEN coalesce(d.project_id, $3::bigint) END))))`;

export function isAdmin(access: Access): boolean {
  return access.admin || access.user.isAdmin;
}

function toSummary(r: Record<string, any>, access: Access): DashboardSummary {
  return {
    id: Number(r.id),
    scope: r.scope,
    project: r.project_id === null ? null : Number(r.project_id),
    name: r.name,
    owner: { id: Number(r.owner_id), name: r.owner_name },
    visibility: r.visibility,
    roles: r.role_keys ?? [],
    version: r.version,
    updatedAt: new Date(r.updated_at).toISOString(),
    editable: isAdmin(access) || Number(r.owner_id) === access.user.id,
    context: contextTypeOf(r.definition),
  };
}

function toDashboard(r: Record<string, any>, access: Access): Dashboard {
  return { ...toSummary(r, access), definition: readerDefinition(r.definition, access) };
}

/**
 * The dashboards a reader may see on a page: a project's (its own and those of every project; the project must be
 * visible to them) or the studio's. Shared ones first, then by name.
 */
export async function listDashboards(ctx: DashboardContext, access: Access, scope: Scope, project: number | null, context: string | null = null): Promise<DashboardSummary[]> {
  if (scope === "project") {
    if (project === null) throw new ViewError(400, "a project's dashboards need the project");
    if (!(await ctx.projectVisible(access, project))) throw new ViewError(404, `project ${project} does not exist`);
  }
  const r = await ctx.pool.query(
    `${SELECT} WHERE d.scope = $4 AND ($4 = 'studio' OR d.project_id IS NULL OR d.project_id = $3::bigint) AND ${VISIBLE}
     ORDER BY d.visibility = 'private', lower(d.name), d.id`,
    [access.user.id, isAdmin(access), scope === "project" ? project : null, scope],
  );
  // Pages about a record (ADR-0103) are listed for their type's record pages only, and only when the type is visible.
  return r.rows.filter((row) => contextTypeOf(row.definition) === context && (context === null || access.schema.types.has(context))).map((row) => toSummary(row, access));
}

async function visibleRow(ctx: DashboardContext, db: pg.Pool | pg.ClientBase, access: Access, id: number, opts: { project?: number | null; lock?: boolean } = {}): Promise<Record<string, any>> {
  const lock = opts.lock ? " FOR UPDATE OF d" : "";
  // Administrators open any dashboard by its id, private ones included, to manage it.
  const r = await db.query(`${SELECT} WHERE d.id = $4 AND ($2 OR ${VISIBLE})${lock}`, [access.user.id, isAdmin(access), opts.project ?? null, id]);
  const row = r.rows[0];
  if (!row) throw new ViewError(404, `dashboard ${id} does not exist`);
  // A dashboard of one project is not even named to a reader who may not see the project.
  if (row.project_id !== null && !isAdmin(access) && !(await ctx.projectVisible(access, Number(row.project_id)))) throw new ViewError(404, `dashboard ${id} does not exist`);
  return row;
}

/**
 * One dashboard with the widgets the reader may see. `project`: the project it is viewed in, which must be visible to
 * the reader and be the dashboard's own (or any, for a dashboard of every project); a studio dashboard is viewed in
 * none. Viewed elsewhere it reads as missing, so a page never shows it under the wrong project.
 */
export async function getDashboard(ctx: DashboardContext, access: Access, id: number, project: number | null = null): Promise<Dashboard> {
  if (project !== null && !(await ctx.projectVisible(access, project))) throw new ViewError(404, `dashboard ${id} does not exist`);
  const row = await visibleRow(ctx, ctx.pool, access, id, { project });
  if (project !== null && (row.scope !== "project" || (row.project_id !== null && Number(row.project_id) !== project))) throw new ViewError(404, `dashboard ${id} does not exist in project ${project}`);
  return toDashboard(row, access);
}

/**
 * The roles a person may share a dashboard with: every role for administrators; for others the roles they hold
 * themselves, studio-wide or in the project (null: studio-wide only), so a list never names roles they do not know.
 */
export async function shareableRoles(db: pg.Pool | pg.ClientBase, access: Access, project: number | null, anyProject = false): Promise<Array<{ key: string; name: string }>> {
  const r = isAdmin(access)
    ? await db.query("SELECT key, name FROM roles ORDER BY builtin DESC, key")
    : await db.query(
        `SELECT DISTINCT r.key, r.name, r.builtin FROM roles r JOIN role_assignments ra ON ra.role_id = r.id
         WHERE (ra.user_id = $1 OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = $1))
           AND (ra.project_id IS NULL OR ra.project_id = $2::bigint OR $3)
         ORDER BY r.builtin DESC, r.key`,
        [access.user.id, project, anyProject],
      );
  return r.rows.map((x) => ({ key: x.key as string, name: x.name as string }));
}

/**
 * Role ids for keys the person may share with. A dashboard of every project counts roles held in any project (it is
 * seen in each project by that project's role holders), a studio dashboard studio-wide roles only.
 */
async function roleIds(c: pg.ClientBase, access: Access, scope: Scope, project: number | null, keys: string[], already: readonly string[] = []): Promise<number[]> {
  if (keys.length > MAX_ROLES) throw new ViewError(400, `at most ${MAX_ROLES} roles`);
  const unique = [...new Set(keys)];
  if (!unique.length) return [];
  const r = await c.query("SELECT id, key FROM roles WHERE key = ANY($1::text[])", [unique]);
  const found = new Map(r.rows.map((x) => [x.key as string, Number(x.id)]));
  // Roles the dashboard has already stay allowed: an owner keeps a role an administrator added.
  const allowed = new Set([...already, ...(await shareableRoles(c, access, project, scope === "project" && project === null)).map((x) => x.key)]);
  // A role the person does not hold reads as unknown: the answer does not tell which roles exist.
  const missing = unique.filter((k) => !found.has(k) || !allowed.has(k));
  if (missing.length) throw new ViewError(400, `unknown role ${missing.map((k) => `"${k}"`).join(", ")} (you may share with the roles you hold)`);
  return unique.map((k) => found.get(k)!);
}

async function journal(c: pg.ClientBase, actorId: number, id: number, projectId: number | null, op: "create" | "update" | "delete", changes: Record<string, unknown>): Promise<void> {
  const { last } = await appendEvents(c, actorId, [{ entityType: "_dashboard", entityId: id, op, projectId, changes }]);
  await notifyEvents(c, last);
}

function checkName(name: unknown): string {
  const n = typeof name === "string" ? name.trim() : "";
  if (!n || n.length > 200) throw new ViewError(400, "a name of 1 to 200 characters is required");
  return n;
}

function checkPlace(scope: Scope, project: number | null): void {
  if (scope === "studio" && project !== null) throw new ViewError(400, "a studio dashboard belongs to no project");
}

/**
 * The tabs of a save with the widgets the saver could not see put back (ADR-0103 slice 3): each into its stored tab;
 * a stored tab the saver removed (or never got) comes back at the end with only those widgets. A save without tabs
 * over a dashboard with tabs keeps the hidden widgets loose (the page then has no tabs; they count to its 20).
 */
function mergeHiddenTabs(sent: DashboardTab[] | undefined, storedTabs: DashboardTab[], hidden: Widget[]): { tabs?: DashboardTab[] } {
  if (!sent) return {};
  const tabs = sent.map((t) => ({ ...t, widgets: [...t.widgets] }));
  for (const w of hidden) {
    const home = storedTabs.find((t) => t.widgets.includes(w.key));
    let tab = tabs.find((t) => t.key === (home?.key ?? tabs[tabs.length - 1]?.key));
    if (!tab) {
      tab = { key: home!.key, title: home!.title, widgets: [] };
      tabs.push(tab);
    }
    tab.widgets.push(w.key);
  }
  return { tabs };
}

export interface DashboardInput {
  scope: Scope;
  project?: number | null;
  name: string;
  visibility?: Visibility;
  roles?: string[];
  definition: unknown;
}

export async function createDashboard(ctx: DashboardContext, access: Access, input: DashboardInput): Promise<Dashboard> {
  const project = input.project ?? null;
  checkPlace(input.scope, project);
  const name = checkName(input.name);
  const definition = checkDefinition(input.definition, access);
  const visibility = input.visibility ?? (input.roles?.length ? "roles" : "private");
  if (project !== null && !(await ctx.projectVisible(access, project))) throw new ViewError(404, `project ${project} does not exist`);
  return inTransaction(ctx.pool, async (c) => {
    const n = await c.query("SELECT count(*)::int AS n FROM dashboards WHERE owner_id = $1", [access.user.id]);
    if (n.rows[0].n >= MAX_DASHBOARDS_PER_USER) throw new ViewError(400, `at most ${MAX_DASHBOARDS_PER_USER} dashboards per person`);
    const roles = await roleIds(c, access, input.scope, project, input.roles ?? []);
    const r = await c.query("INSERT INTO dashboards (scope, project_id, owner_id, visibility, name, definition) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [
      input.scope,
      project,
      access.user.id,
      visibility,
      name,
      JSON.stringify(definition),
    ]);
    const id = Number(r.rows[0].id);
    if (roles.length) await c.query("INSERT INTO dashboard_roles (dashboard_id, role_id) SELECT $1, unnest($2::bigint[])", [id, roles]);
    const roleKeys = [...new Set(input.roles ?? [])].sort();
    await journal(c, access.user.id, id, project, "create", { dashboard: [null, { name, scope: input.scope, project, visibility, roles: roleKeys, definition }] });
    return toDashboard((await c.query(`${SELECT} WHERE d.id = $1`, [id])).rows[0], access);
  });
}

export interface DashboardPatch {
  name?: string;
  visibility?: Visibility;
  roles?: string[];
  project?: number | null;
  definition?: unknown;
  version?: number;
}

/** Changes a dashboard; only its owner or an administrator may. `version` guards against overwriting a newer save. */
export async function updateDashboard(ctx: DashboardContext, access: Access, id: number, patch: DashboardPatch): Promise<Dashboard> {
  const definition = patch.definition === undefined ? undefined : checkDefinition(patch.definition, access);
  const name = patch.name === undefined ? undefined : checkName(patch.name);
  if (patch.project !== undefined && patch.project !== null && !(await ctx.projectVisible(access, patch.project))) throw new ViewError(404, `project ${patch.project} does not exist`);
  return inTransaction(ctx.pool, async (c) => {
    const row = await visibleRow(ctx, c, access, id, { lock: true });
    if (!isAdmin(access) && Number(row.owner_id) !== access.user.id) throw new ViewError(403, "only the dashboard's owner or an administrator may change it");
    if (patch.version !== undefined && patch.version !== row.version) throw new ViewError(409, `the dashboard changed (now version ${row.version})`);
    const project = patch.project === undefined ? (row.project_id === null ? null : Number(row.project_id)) : patch.project;
    checkPlace(row.scope, project);
    const before = { name: row.name as string, project: row.project_id === null ? null : Number(row.project_id), visibility: row.visibility as Visibility, roles: (row.role_keys ?? []) as string[] };
    const after = {
      name: name ?? before.name,
      project,
      visibility: patch.visibility ?? (patch.roles?.length && patch.visibility === undefined ? "roles" : before.visibility),
      roles: patch.roles === undefined ? before.roles : [...new Set(patch.roles)].sort(),
    };
    // Widgets the person saving may not see were not sent to them: they stay as they were (rule 3 cuts what is
    // shown, not what is stored), after the widgets sent.
    // A new widget whose key a hidden one already has gets another key: it must not replace what others see.
    let stored = definition;
    // A context type hidden from the person saving was not sent to them: it stays.
    const storedContext = contextTypeOf(row.definition);
    if (definition && !definition.context && storedContext && !access.schema.types.has(storedContext)) stored = { ...definition, context: { type: storedContext } };
    if (definition && stored) {
      const kept = new Set(readerDefinition(row.definition, access).widgets.map((w) => w.key));
      const hidden = ((row.definition?.widgets ?? []) as Widget[]).filter((w) => !kept.has(w.key));
      const taken = new Set([...hidden.map((w) => w.key), ...definition.widgets.map((w) => w.key)]);
      const renamed = new Map<string, string>();
      const sent = definition.widgets.map((w) => {
        if (!hidden.some((x) => x.key === w.key)) return w;
        let n = 2;
        while (taken.has(`${w.key.slice(0, 36)}_${n}`)) n++;
        const key = `${w.key.slice(0, 36)}_${n}`;
        taken.add(key);
        renamed.set(w.key, key);
        return { ...w, key };
      });
      if (hidden.length) {
        const sentTabs = stored.tabs?.map((t) => ({ ...t, widgets: t.widgets.map((k) => renamed.get(k) ?? k) }));
        stored = { ...stored, widgets: [...sent, ...hidden], ...mergeHiddenTabs(sentTabs, tabsOf(row.definition), hidden) };
        const problem = stored.tabs ? tabsProblem(stored.tabs, stored.widgets) : stored.widgets.length > MAX_DASHBOARD_WIDGETS ? `at most ${MAX_DASHBOARD_WIDGETS} widgets per dashboard` : null;
        if (problem) throw new ViewError(400, `${problem} (${hidden.length} widgets you cannot see are kept)`);
      }
      // A record's fields widget was sent without the fields hidden from the saver (ADR-0103 slice 4): they stay.
      const storedByKey = new Map(((row.definition?.widgets ?? []) as Widget[]).map((w) => [w.key, w]));
      stored = { ...stored, widgets: stored.widgets.map((w) => keepHiddenFields(w, storedByKey.get(w.key), access)) };
    }
    if (patch.roles !== undefined) {
      const ids = await roleIds(c, access, row.scope, after.project, patch.roles, before.roles);
      await c.query("DELETE FROM dashboard_roles WHERE dashboard_id = $1", [id]);
      if (ids.length) await c.query("INSERT INTO dashboard_roles (dashboard_id, role_id) SELECT $1, unnest($2::bigint[])", [id, ids]);
    }
    await c.query("UPDATE dashboards SET name = $2, visibility = $3, project_id = $4, definition = $5, version = version + 1, updated_at = now() WHERE id = $1", [
      id,
      after.name,
      after.visibility,
      after.project,
      JSON.stringify(stored ?? row.definition),
    ]);
    await journal(c, access.user.id, id, after.project ?? before.project, "update", {
      dashboard: [
        { ...before, ...(definition ? { definition: row.definition } : {}) },
        { ...after, ...(stored ? { definition: stored } : {}) },
      ],
    });
    return toDashboard((await c.query(`${SELECT} WHERE d.id = $1`, [id])).rows[0], access);
  });
}

export async function deleteDashboard(ctx: DashboardContext, access: Access, id: number): Promise<void> {
  await inTransaction(ctx.pool, async (c) => {
    const row = await visibleRow(ctx, c, access, id, { lock: true });
    if (!isAdmin(access) && Number(row.owner_id) !== access.user.id) throw new ViewError(403, "only the dashboard's owner or an administrator may delete it");
    await c.query("DELETE FROM dashboards WHERE id = $1", [id]);
    await journal(c, access.user.id, id, row.project_id === null ? null : Number(row.project_id), "delete", {
      dashboard: [{ name: row.name, scope: row.scope, project: row.project_id === null ? null : Number(row.project_id), visibility: row.visibility, roles: row.role_keys ?? [], definition: row.definition }, null],
    });
  });
}

/**
 * A record's fields widget as saved, with the fields its stored version lists that the saver may not see put back at
 * the end (ADR-0103 slice 4): they were cut from what the saver got, not removed by them.
 */
function keepHiddenFields(w: Widget, was: Widget | undefined, access: Access): Widget {
  if (w.display !== "fields" || was?.display !== "fields" || was.type !== w.type || !Array.isArray(w.options?.fields) || !Array.isArray(was.options?.fields)) return w;
  const visible = access.schema.types.get(String(w.type))?.fields;
  const hidden = (was.options.fields as string[]).filter((k) => !visible?.has(k) && !(w.options!.fields as string[]).includes(k));
  if (!hidden.length) return w;
  return { ...w, options: { ...w.options, fields: [...(w.options.fields as string[]), ...hidden].slice(0, MAX_RECORD_FIELDS) } };
}
