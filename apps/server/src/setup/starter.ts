// A new server starts ready to use (ADR-0044): on the first start it applies the starter schema, notification rules,
// roles and departments from templates/, and the project bar order. A server that already has a schema is never touched.

import { readFile } from "node:fs/promises";
import type pg from "pg";
import { PROJECT_TYPE, type LoadedSchema, type MetaService } from "../meta/meta.ts";
import { importSchema } from "../meta/transfer.ts";
import { saveRule } from "../notifications/notifications.ts";
import { ADMIN_ROLE } from "../auth/auth.ts";
import type { PermissionService } from "../auth/permissions.ts";
import { applyBatch } from "../data/write.ts";
import { updateSettings } from "../settings.ts";
import { checkFeedRule, type FeedRule } from "../data/feed-rules.ts";
import { panelSectionProblem } from "../data/aggregate.ts";
import { checkTasksModel, type TasksModel } from "../tasks/model.ts";
import { checkWorkloadModel, type WorkloadModel } from "../people/workload-model.ts";
import type { OverviewSetting } from "../api/overview.ts";
import { checkMoneyModel, type MoneyModel } from "../money/model.ts";
import { seedLayout, type RecordLayout } from "../data/record-layouts.ts";
import { importRules, type RuleInput } from "../automation/service.ts";

export const TEMPLATES_DIR = new URL("../../../../templates/", import.meta.url);

/** Serializes first-start setup when several server processes start at once. */
const SETUP_LOCK = 7_007_045;

/** The departments a new studio starts with: records, so an administrator adds and renames them as data. */
export const STARTER_DEPARTMENTS = [
  { name: "Modeling", code: "model", color: "#4f8ef7" },
  { name: "Rigging", code: "rig", color: "#a06cf0" },
  { name: "Animation", code: "anim", color: "#36b37e" },
  { name: "FX", code: "fx", color: "#f28c28" },
  { name: "Lighting", code: "light", color: "#f2c94c" },
  { name: "Compositing", code: "comp", color: "#eb5757" },
  { name: "Production", code: "prod", color: "#8a94a6" },
];

/** The starter project bar (ADR-0045), in production order; the other starter types are under "More". */
export const STARTER_PROJECT_NAV = ["shot", "asset", "task", "version", "playlist", "note"];

/** The Filters panel's starter default sections (ADR-0048): ShotGrid's quick filters for the main pages. */
export const STARTER_FILTER_SECTIONS: Record<string, Array<{ field: string; bucket?: string }>> = {
  // Trees (ADR-0094): Episode > Sequence > Shot, and Asset type > Asset, in place of a flat sequence section.
  shot: [{ field: "status" }, { field: "sequence>episode" }, { field: "tags" }],
  asset: [{ field: "status" }, { field: "asset_type" }, { field: "tags" }],
  task: [{ field: "status" }, { field: "entity:shot>sequence>episode" }, { field: "entity:asset>asset_type" }, { field: "step" }, { field: "assignees" }, { field: "due", bucket: "week" }, { field: "tags" }],
  version: [{ field: "status" }, { field: "entity:shot>sequence>episode" }, { field: "artist" }, { field: "task.step" }, { field: "tags" }],
  playlist: [{ field: "status" }, { field: "owner" }, { field: "client_review" }],
  note: [{ field: "status" }, { field: "author" }, { field: "note_type" }],
};

/**
 * The starter's feed rules (ADR-0079): a shot, asset, sequence or episode shows its own changes, its tasks' lifecycle,
 * status and assignee changes, and its versions' and publishes' lifecycle and status; a task shows its versions' and
 * time logs'. Other types use the default rule.
 */
const PRODUCTION_FEED: FeedRule = {
  notes: true,
  lifecycle: true,
  statuses: true,
  fields: "all",
  cascades: false,
  related: {
    task: { lifecycle: true, statuses: true, fields: ["assignees"] },
    version: { lifecycle: true, statuses: true },
    published_file: { lifecycle: true, statuses: true },
  },
};
export const STARTER_FEEDS: Record<string, FeedRule> = {
  shot: PRODUCTION_FEED,
  asset: PRODUCTION_FEED,
  sequence: PRODUCTION_FEED,
  episode: PRODUCTION_FEED,
  task: { notes: true, lifecycle: true, statuses: true, fields: "all", cascades: false, related: { version: { lifecycle: true, statuses: true }, time_log: { lifecycle: true } } },
};

/**
 * The starter schema's money model (ADR-0088): costs on time logs from the person's rate, else their department's;
 * budgets on projects, shots and assets. The fields and the finance role come from the templates.
 */
export const STARTER_MONEY_MODEL: MoneyModel = {
  cost: "cost",
  bill: null,
  rateFrom: ["person", "person.department"],
  hoursPerDay: 8,
  budgets: [
    { type: "project", field: "budget", path: "project" },
    { type: "shot", field: "budget", path: "task.entity:shot" },
    { type: "asset", field: "budget", path: "task.entity:asset" },
  ],
};

/** The starter schema's workload model (ADR-0064): people by department, tasks by bid in days, bookings. */
export const STARTER_WORKLOAD_MODEL: WorkloadModel = {
  person: "person",
  group: "department",
  tasks: { assignees: "assignees", bid: "bid", closed: ["fin", "omt"] },
  bookings: { type: "booking", person: "person", project: "on_project", kind: "kind", leave: ["leave"], from: "from", to: "to", percent: "percent" },
  hoursPerDay: 8,
};

/** The starter schema's task model (ADR-0058). */
export const STARTER_TASKS_MODEL: TasksModel = {
  type: "task",
  link: "entity",
  step: "step",
  name: "name",
  status: "status",
  start: "start",
  end: "due",
  dependencies: "upstream_tasks",
  // Split tasks (ADR-0071).
  pauses: "pauses",
  // Dependency types and lag (ADR-0075).
  dependencyTerms: "dependency_terms",
  // Milestones (ADR-0075).
  milestone: "milestone",
  templates: { type: "task_template", itemType: "task_template_item" },
  // Submitting for review asks for the time spent (ADR-0059).
  timeLogs: { type: "time_log", task: "task", person: "person", date: "date", duration: "duration", description: "description", askOn: ["rev"] },
};

/**
 * The starter's shared record page layouts (ADR-0069, ADR-0095), studio-wide for everyone: a person's page opens on
 * their tasks, then bookings and time, as a profile does in Jira, Asana or Linear; the other linking types stay one
 * click away in the page's tab editor. Role slots are added later from the page menu, over this one.
 */
export const STARTER_RECORD_LAYOUTS: Record<string, RecordLayout> = {
  person: {
    headerFields: ["department", "email"],
    tabs: ["link:task:assignees", "link:booking:person", "link:time_log:person", "activity", "fields"],
  },
};

/** A starter layout cut down to the fields and link tabs the schema has, so a trimmed template still starts. */
export function starterLayoutFor(schema: Pick<LoadedSchema, "types">, type: string, layout: RecordLayout): RecordLayout | null {
  const t = schema.types.get(type);
  if (!t) return null;
  const tabOk = (tab: string) => {
    if (tab === "activity" || tab === "fields") return true;
    const [, linkType = "", field = ""] = tab.split(":");
    const f = schema.types.get(linkType)?.fields.get(field);
    return f !== undefined && !f.def.computed && (f.def.type === "entity" || f.def.type === "multi_entity") && (f.def.targets ?? []).includes(type);
  };
  const tabs = (layout.tabs ?? []).filter(tabOk);
  const headerFields = (layout.headerFields ?? []).filter((k) => t.fields.has(k));
  // Without a link tab left, the page's own tab order is as good as this one.
  if (!tabs.some((x) => x.startsWith("link:"))) return null;
  return { headerFields, tabs };
}

const OPEN_TASK = { field: "status", op: "not_in", value: ["apr", "fin", "omt"] };
// Due before today, however long ago: not from today on (the far end only bounds the relative range).
const OVERDUE = { and: [{ field: "due", op: "is_not_null" }, { field: "due", op: "not_in_next", value: { n: 100, unit: "year" } }, OPEN_TASK] };

/**
 * The overview of a new server's projects (ADR-0062): the starter schema's keys, as data, editable like any setting.
 * Titles are keys of the web client's string table (rule 7); an administrator's own widgets use `title`.
 */
export const STARTER_OVERVIEW: OverviewSetting = {
  widgets: [
    { key: "steps", titleKey: "overview.widget.steps", display: "progress", read: "aggregate", type: "task", body: { type: "task", groupBy: [{ field: "step" }], aggregates: [{ field: "status", op: "breakdown" }] } },
    { key: "shots", titleKey: "overview.widget.shots", display: "breakdown", read: "group-counts", type: "shot", body: { type: "shot", field: "status" } },
    { key: "assets", titleKey: "overview.widget.assets", display: "breakdown", read: "group-counts", type: "asset", body: { type: "asset", field: "status" } },
    {
      key: "overdue",
      titleKey: "overview.widget.overdue",
      display: "list",
      read: "query",
      type: "task",
      filter: OVERDUE,
      body: {
        type: "task",
        filter: OVERDUE,
        sort: [{ field: "due" }],
        limit: 20,
      },
    },
    {
      key: "due_this_week",
      titleKey: "overview.widget.due_this_week",
      display: "list",
      read: "query",
      type: "task",
      filter: { and: [{ field: "due", op: "in_calendar", value: { unit: "week" } }, OPEN_TASK] },
      body: { type: "task", filter: { and: [{ field: "due", op: "in_calendar", value: { unit: "week" } }, OPEN_TASK] }, sort: [{ field: "due" }], limit: 20 },
    },
    {
      key: "versions",
      titleKey: "overview.widget.versions",
      display: "strip",
      read: "query",
      type: "version",
      body: { type: "version", sort: [{ field: "id", dir: "desc" }], limit: 12, columns: [{ key: "thumb", thumbnail: true }] },
    },
    {
      key: "notes",
      titleKey: "overview.widget.notes",
      display: "list",
      read: "query",
      type: "note",
      filter: { field: "status", op: "in", value: ["open", "in_progress"] },
      body: { type: "note", filter: { field: "status", op: "in", value: ["open", "in_progress"] }, sort: [{ field: "id", dir: "desc" }], limit: 20 },
    },
    { key: "activity", titleKey: "overview.widget.activity", display: "activity", read: "activity", body: { limit: 30 } },
    { key: "team", titleKey: "overview.widget.team", display: "team", read: "members", body: {} },
  ],
  projects: {},
};

interface RolesDocument {
  format: "coreline-roles";
  roles: Record<string, { name: string; rules: unknown; abilities?: unknown }>;
}

interface RulesDocument {
  rules: Record<string, Parameters<typeof saveRule>[4]>;
}

const readJson = async <T>(name: string, dir: URL): Promise<T> => JSON.parse(await readFile(new URL(name, dir), "utf8")) as T;

/** Reads and checks an automation rules document (`templates/automation-rules.json`, ADR-0096); a bare array is taken too. */
export function parseAutomationDocument(doc: unknown): RuleInput[] {
  if (Array.isArray(doc)) return doc as RuleInput[];
  const d = doc as { format?: unknown; rules?: unknown } | null;
  if (!d || d.format !== "coreline-automation" || !Array.isArray(d.rules)) throw new Error('not an automation document: expected { "format": "coreline-automation", "rules": [ ... ] }');
  return d.rules as RuleInput[];
}

/** Reads and checks a roles document (`templates/roles.json`). */
export function parseRolesDocument(doc: unknown): RolesDocument["roles"] {
  const d = doc as Partial<RolesDocument> | null;
  if (!d || d.format !== "coreline-roles" || typeof d.roles !== "object" || d.roles === null) throw new Error('not a roles document: expected { "format": "coreline-roles", "roles": { ... } }');
  return d.roles;
}

/**
 * Applies the starter content when the server is fresh: no entity type but the built-in project type, and no role but
 * the built-in Administrator. Returns whether it did. Safe to call on every start and from several processes.
 */
export async function ensureStarterSetup(pool: pg.Pool, meta: MetaService, perms: PermissionService, dir: URL = TEMPLATES_DIR): Promise<boolean> {
  const lock = await pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock($1)", [SETUP_LOCK]);
    const types = await pool.query("SELECT 1 FROM entity_types WHERE key <> $1 LIMIT 1", [PROJECT_TYPE]);
    const roles = await pool.query("SELECT 1 FROM roles WHERE key <> $1 LIMIT 1", [ADMIN_ROLE]);
    if (types.rowCount || roles.rowCount) return false;

    const plan = await importSchema(pool, meta, null, await readJson("production-schema.json", dir));
    if (plan.conflicts.length) throw new Error(`starter schema conflicts: ${JSON.stringify(plan.conflicts)}`);
    const schema = await meta.load();
    for (const [key, rule] of Object.entries((await readJson<RulesDocument>("notification-rules.json", dir)).rules)) {
      await saveRule(pool, schema, null, key, rule);
    }
    for (const [key, role] of Object.entries(parseRolesDocument(await readJson("roles.json", dir)))) {
      await perms.saveRole(key, role.name, role.rules, role.abilities);
    }
    if (schema.types.has("department")) {
      await applyBatch(pool, schema, null, STARTER_DEPARTMENTS.map((fields) => ({ op: "create" as const, type: "department", fields })));
    }
    const tabs = STARTER_PROJECT_NAV.filter((k) => schema.types.has(k));
    if (tabs.length) await updateSettings(pool, null, { "ui.projectNav": { tabs } });
    // Only sections the schema has: a template without one of these fields still starts.
    const sections = Object.fromEntries(
      Object.entries(STARTER_FILTER_SECTIONS)
        .filter(([type]) => schema.types.has(type))
        .map(([type, list]) => [type, list.filter((s) => panelSectionProblem(schema, type, s) === null)] as const)
        .filter(([, list]) => list.length > 0),
    );
    if (Object.keys(sections).length) await updateSettings(pool, null, { "ui.filterSections": sections });
    // The task model of the starter schema (ADR-0058), when the schema it was imported as still fits it.
    if (schema.types.has(STARTER_TASKS_MODEL.type) && checkTasksModel(schema, STARTER_TASKS_MODEL) === null) await updateSettings(pool, null, { "tasks.model": STARTER_TASKS_MODEL });
    await updateSettings(pool, null, { "ui.overview": STARTER_OVERVIEW });
    // The workload model of the starter schema (ADR-0064), when the schema and the task model fit it.
    if (schema.types.has(STARTER_WORKLOAD_MODEL.person) && checkWorkloadModel(schema, STARTER_WORKLOAD_MODEL, STARTER_TASKS_MODEL) === null) await updateSettings(pool, null, { "workload.model": STARTER_WORKLOAD_MODEL });
    // The money model (ADR-0088), when the schema and the task model fit it.
    if (checkMoneyModel(schema, STARTER_MONEY_MODEL, STARTER_TASKS_MODEL) === null) await updateSettings(pool, null, { "money.model": STARTER_MONEY_MODEL });
    // Feed rules for the production types (ADR-0079); a related type the schema lacks drops out of a rule.
    const feeds = Object.fromEntries(
      Object.entries(STARTER_FEEDS)
        .filter(([type]) => schema.types.has(type))
        .map(([type, rule]) => [type, { ...rule, related: Object.fromEntries(Object.entries(rule.related ?? {}).filter(([k]) => schema.types.has(k))) }] as const)
        .filter(([type, rule]) => checkFeedRule(schema, type, rule, "note") === null),
    );
    if (Object.keys(feeds).length) await updateSettings(pool, null, { "activity.feeds": { types: feeds, projects: {} } });
    // Shared record page layouts (ADR-0095), each cut down to what the schema has.
    for (const [type, layout] of Object.entries(STARTER_RECORD_LAYOUTS)) {
      const fitted = starterLayoutFor(schema, type, layout);
      if (fitted) await seedLayout(pool, schema, { entityType: type, kind: "page", project: null, role: null }, fitted);
    }
    // Review status sync (ADR-0096): the rules that fit the schema; a trimmed template skips the rest.
    const automation = await importRules(pool, await meta.load(), null, parseAutomationDocument(await readJson("automation-rules.json", dir)));
    for (const s of automation.skipped) console.warn(`starter automation rule "${s.key}" skipped: ${s.reason}`);
    console.log("starter setup applied: schema, notification rules, roles, departments, project bar, filter sections, task model, overview, workload, feed rules, money, record layouts, automation rules (ADR-0044, ADR-0045, ADR-0048, ADR-0058, ADR-0062, ADR-0064, ADR-0079, ADR-0088, ADR-0095, ADR-0096)");
    return true;
  } finally {
    await lock.query("SELECT pg_advisory_unlock($1)", [SETUP_LOCK]).catch(() => {});
    lock.release();
  }
}
