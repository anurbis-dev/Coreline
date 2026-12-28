// Server-wide settings edited by administrators (ADR-0015). Defaults live here; the table holds overrides.

import type pg from "pg";
import { appendEvents, inTransaction, notifyEvents, type NewEvent } from "./journal.ts";
import { DEFAULT_NOTE_MIRROR, checkMirrorShape } from "./review/mirror-config.ts";
import { checkSharingShape, DEFAULT_CLIENT_SHARING } from "./clients/sharing-setting.ts";
import { DEFAULT_BRANDING, isBrandingSetting, type BrandingSetting } from "./clients/branding-setting.ts";
import { isWorkloadModel, type WorkloadModel } from "./people/workload-model.ts";
import { isTasksModel, type TasksModel } from "./tasks/model.ts";
import { isMoneyModel, type MoneyModel } from "./money/model.ts";
import { EMPTY_FEEDS, isFeedSetting, type FeedSetting } from "./data/feed-rules.ts";
import { EMPTY_OVERVIEW, isOverview, MAX_WIDGETS, type OverviewSetting } from "./api/overview.ts";
import { CHANNEL_RE, SEMVER_RE } from "./deck/release-files.ts";
import { holidaySet, isEmbedHostList, isHolidayList, MAX_EMBED_HOSTS, MAX_HOLIDAYS, type Holiday, type HolidaySet } from "@coreline/shared";
import { isVideoPreset, isVideoSize, VIDEO_PRESETS, VIDEO_SIZES } from "./files/media-settings.ts";
import { COLOR_DISPLAYS, COLOR_SPACES, COLOR_VIEWS, isColorDisplay, isColorSpace, isColorView, isProjectColor, type ProjectColor } from "./files/color.ts";

const GiB = 1024 ** 3;

/** Who must use a second factor when signing in with a password (ADR-0114). */
export const TWO_FACTOR_POLICIES = ["optional", "admins", "everyone"] as const;
export type TwoFactorPolicy = (typeof TWO_FACTOR_POLICIES)[number];
/** Settings changed only through the sign-in policy route (ADR-0114). */
export const AUTH_SETTINGS = ["auth.ssoRequired", "auth.breakGlass", "auth.twoFactor", "auth.sessionDays"] as const;

interface Spec {
  default: unknown;
  check(value: unknown): boolean;
  hint: string;
}

const int = (min: number, max: number): Pick<Spec, "check" | "hint"> => ({
  check: (v) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max,
  hint: `an integer from ${min} to ${max}`,
});

/** The project bar (ADR-0045): entity type keys shown as tabs, in order; other enabled types go under "More". */
export interface ProjectNav {
  tabs: string[];
}

export const MAX_NAV_TABS = 30;

const TYPE_KEY = /^[a-z][a-z0-9_]{0,39}$/;

/** Whether a value is a project bar setting: `{ tabs: [type keys] }`, no repeats. Keys are not checked against the schema. */
export function isProjectNav(v: unknown): v is ProjectNav {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  if (keys.length !== 1 || keys[0] !== "tabs") return false;
  const tabs = (v as { tabs: unknown }).tabs;
  return Array.isArray(tabs) && tabs.length <= MAX_NAV_TABS && tabs.every((k) => typeof k === "string" && TYPE_KEY.test(k)) && new Set(tabs).size === tabs.length;
}

/** The Filters panel's default sections per entity type (ADR-0048): field paths, with a bucket for dates and numbers. */
export type FilterSections = Record<string, Array<{ field: string; bucket?: string | { width: number } }>>;

export const MAX_FILTER_SECTIONS = 20;
const PATH = /^[a-z][a-z0-9_]{0,39}(:[a-z][a-z0-9_]{0,39})?(\.[a-z][a-z0-9_]{0,39}(:[a-z][a-z0-9_]{0,39})?){0,7}$/;

/** A tree section (ADR-0094): a link path, then 1 to 3 parent field keys, joined by ">". */
const TREE = /^[a-z][a-z0-9_]{0,39}(:[a-z][a-z0-9_]{0,39})?(\.[a-z][a-z0-9_]{0,39}(:[a-z][a-z0-9_]{0,39})?){0,7}(>[a-z][a-z0-9_]{0,39}){1,3}$/;

/** Shape only; fields are checked against the schema when a reader gets them (unknown or hidden ones are left out). */
export function isFilterSections(v: unknown): v is FilterSections {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  return Object.entries(v).every(
    ([type, list]) =>
      TYPE_KEY.test(type) &&
      Array.isArray(list) &&
      list.length <= MAX_FILTER_SECTIONS &&
      new Set(list.map((x) => JSON.stringify(x))).size === list.length &&
      list.every((x) => {
        if (x === null || typeof x !== "object" || Array.isArray(x)) return false;
        const o = x as Record<string, unknown>;
        if (Object.keys(o).some((k) => k !== "field" && k !== "bucket")) return false;
        if (typeof o.field !== "string" || !(PATH.test(o.field) || (TREE.test(o.field) && o.bucket === undefined))) return false;
        const b = o.bucket;
        return (
          b === undefined ||
          ["day", "week", "month", "year"].includes(b as string) ||
          (typeof b === "object" && b !== null && Object.keys(b).length === 1 && typeof (b as { width?: unknown }).width === "number" && (b as { width: number }).width > 0 && Number.isFinite((b as { width: number }).width))
        );
      }),
  );
}

function isFeedUrl(v: unknown): boolean {
  if (typeof v !== "string" || v.length > 500) return false;
  try {
    const url = new URL(v.replaceAll("{channel}", "stable"));
    return (url.protocol === "https:" || url.protocol === "http:") && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export const SETTINGS = {
  "uploads.maxFileSize": { default: 20 * GiB, ...int(1, 1024 * GiB) },
  "uploads.dailyBytesPerUser": { default: 200 * GiB, ...int(0, 1024 ** 5) },
  "uploads.maxActivePerUser": { default: 20, ...int(1, 1000) },
  // Records in the Trash longer than this many days are deleted for good by a daily job (ADR-0081); 0 = never.
  "trash.retentionDays": { default: 0, ...int(0, 3650) },
  "media.maxProcessSize": { default: 50 * GiB, ...int(0, 1024 * GiB) },
  "media.maxProcessDuration": { default: 3 * 3600, ...int(0, 48 * 3600) },
  "media.originals": { default: "keep", check: (v) => v === "keep" || v === "delete", hint: '"keep" or "delete"' },
  "media.deleteOriginalsAfterHours": { default: 24, ...int(0, 24 * 365) },
  // What the worker makes from a video (ADR-0072). New values apply to files processed from then on; existing
  // renditions are made again only when asked.
  "media.videoSize": { default: "1080p", check: isVideoSize, hint: Object.keys(VIDEO_SIZES).map((k) => `"${k}"`).join(", ") },
  "media.videoQuality": { default: 20, ...int(10, 35) },
  "media.videoPreset": { default: "faster", check: isVideoPreset, hint: VIDEO_PRESETS.map((k) => `"${k}"`).join(", ") },
  // kbit/s; 0 takes the cap of the chosen size.
  "media.videoMaxBitrate": { default: 0, ...int(0, 200_000) },
  "media.videoKeyframeSeconds": { default: 1, ...int(1, 10) },
  "media.audioBitrate": { default: 128, ...int(32, 512) },
  "media.posterPosition": { default: 10, ...int(0, 100) },
  "media.posterWidth": { default: 1280, ...int(160, 3840) },
  "media.filmstripFrames": { default: 60, ...int(1, 200) },
  "media.filmstripTileWidth": { default: 240, ...int(80, 480) },
  // Colour management of review renditions (ADR-0106): the space scene-linear files (EXR, HDR) are in, the view that
  // turns scene light into display light, and the display the pictures are encoded for; per-project overrides on top.
  // A file can name its own space (files.color_space). "srgb" as the linear space shows linear files unconverted.
  "media.linearColorSpace": { default: "lin_rec709", check: isColorSpace, hint: Object.keys(COLOR_SPACES).map((k) => `"${k}"`).join(", ") },
  "media.colorView": { default: "standard", check: isColorView, hint: COLOR_VIEWS.map((k) => `"${k}"`).join(", ") },
  "media.colorDisplay": { default: "srgb", check: isColorDisplay, hint: COLOR_DISPLAYS.map((k) => `"${k}"`).join(", ") },
  "media.projectColor": { default: {} as ProjectColor, check: isProjectColor, hint: '{ "<project id>": { "linearColorSpace"?, "colorView"?, "colorDisplay"? } }' },
  // Review notes mirrored into note records (ADR-0042); checked against the schema by the settings route too.
  "review.noteMirror": { default: DEFAULT_NOTE_MIRROR, check: (v) => checkMirrorShape(v) === null, hint: "a note mirror configuration (ADR-0042)" },
  // What client accounts see (ADR-0098): shareable containers, their items and the fields clients read. Resolved
  // against the schema on read; anything that no longer qualifies is left out.
  "client.sharing": { default: DEFAULT_CLIENT_SHARING, check: (v) => checkSharingShape(v) === null, hint: "a client sharing configuration (ADR-0098)" },
  // The client site's branding (ADR-0101): studio name, accent colour and the logo's storage reference. Changed only
  // through /api/admin/branding (a logo reference must come from an upload); the public part is /api/client/branding.
  "client.branding": { default: DEFAULT_BRANDING as BrandingSetting, check: isBrandingSetting, hint: "a client branding setting (ADR-0101), set through /api/admin/branding" },
  // An empty list shows every enabled type as a tab, by name: a server with a schema of its own works without it.
  "ui.projectNav": { default: { tabs: [] } as ProjectNav, check: isProjectNav, hint: `{ "tabs": [up to ${MAX_NAV_TABS} distinct entity type keys] }` },
  // A type without an entry gets the client's ranking of its fields (status, links, choices, people, tags).
  "ui.filterSections": { default: {} as FilterSections, check: isFilterSections, hint: `{ "<type>": [up to ${MAX_FILTER_SECTIONS} { "field": "<path>" | "<link path>><parent>[><parent>...]" (a tree), "bucket"? }] }` },
  // The task model (ADR-0058): which types and fields are tasks, steps, dependencies, templates; null switches those
  // features off. Checked against the schema by the settings route.
  "tasks.model": { default: null as TasksModel | null, check: isTasksModel, hint: '{ "type": "<task type>", "link"?, "step"?, "name"?, "status"?, "start"?, "end"?, "dependencies"?, "pauses"?, "templates"?: { "type", "itemType" }, "timeLogs"?: { "type", "task", "person", "date", "duration", "description"?, "askOn": [statuses] } }' },
  // The workload model (ADR-0064): the person type, the task fields that assign and bid, the booking type and fields;
  // null switches the workload off. Checked against the schema by the settings route.
  "workload.model": {
    default: null as WorkloadModel | null,
    check: isWorkloadModel,
    hint: '{ "person": "<type>", "group"?, "tasks": { "assignees", "bid" }, "bookings"?: { "type", "person", "project"?, "kind"?, "leave"?: [values], "from", "to", "percent"? }, "hoursPerDay"? }',
  },
  // The money model (ADR-0088): the time log's cost and bill fields, the rate paths, the budgets; null switches costing
  // off. Checked against the schema by the settings route; read by finance holders only.
  "money.model": {
    default: null as MoneyModel | null,
    check: isMoneyModel,
    hint: '{ "cost": "<money field of the time log>", "bill"?, "rateFrom": ["<link path from the time log>", ...], "hoursPerDay"?, "budgets"?: [{ "type", "field", "path" }] }',
  },
  // The project overview (ADR-0062): widgets as data, each an existing read and a display; per-project overrides.
  "ui.overview": {
    default: EMPTY_OVERVIEW as OverviewSetting,
    check: isOverview,
    hint: `{ "widgets": [up to ${MAX_WIDGETS} { "key", "display", "read": query|count|aggregate|group-counts|columns|activity|members, "body", "title"?, "type"?, "filter"? }], "projects": { "<id>": { "widgets": [...] } } }; a bar, pie or line chart reads aggregate with one groupBy and one count, sum or avg`,
  },
  // Activity feed rules (ADR-0079): which events each type's feed shows, with per-project overrides. Checked against
  // the schema by the settings route.
  "activity.feeds": {
    default: EMPTY_FEEDS as FeedSetting,
    check: isFeedSetting,
    hint: '{ "types": { "<type>": { "notes"?, "lifecycle"?, "statuses"?, "fields"?: "all"|[keys], "cascades"?, "related"?: { "<type>"|"*": { "lifecycle"?, "statuses"?, "fields"?, "cascades"? } } } }, "projects": { "<id>": { "<type>": rule } } }',
  },
  // Hosts a dashboard's web page widget may embed (ADR-0103 slice 4); the web page's CSP `frame-src` allows the same.
  // Changed one host at a time through /api/embed-hosts (or here as a whole list).
  "ui.embedHosts": { default: [] as string[], check: isEmbedHostList, hint: `up to ${MAX_EMBED_HOSTS} distinct hosts in lower case: "host", "host:port" or "*.domain"` },
  // Studio holidays (ADR-0071 amendment "holidays"): days off on top of weekends, for the Gantt's working days, task
  // moves by working days and workload capacity. A yearly holiday comes back on the same month and day.
  "calendar.holidays": { default: [] as Holiday[], check: isHolidayList, hint: `up to ${MAX_HOLIDAYS} { "date": "YYYY-MM-DD", "name", "yearly"?: boolean } with distinct dates` },
  // Coreline Deck updates (ADR-0053): the channel Decks follow, where they look (null: this server), the oldest Deck
  // this server accepts (on top of the one in the code), and how many releases are kept.
  "deck.channel": { default: "stable", check: (v) => typeof v === "string" && CHANNEL_RE.test(v), hint: "a channel name (a-z, 0-9, -)" },
  "deck.updateFeed": { default: null as string | null, check: isFeedUrl, hint: "an http(s) URL of a generic update feed; {channel} is replaced" },
  "deck.minimumVersion": { default: null as string | null, check: (v) => typeof v === "string" && SEMVER_RE.test(v), hint: "a semantic version such as 0.2.0" },
  "deck.keepReleases": { default: 5, ...int(1, 100) },
  // Sign-in policy (ADR-0114). Changed only through /api/admin/auth/policy, which checks the keys together (SSO required
  // needs a provider and a break-glass administrator); the generic settings route refuses them.
  "auth.ssoRequired": { default: false, check: (v) => typeof v === "boolean", hint: "true or false" },
  "auth.breakGlass": {
    default: [] as string[],
    check: (v) => Array.isArray(v) && v.length <= 20 && v.every((x) => typeof x === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(x)) && new Set(v).size === v.length,
    hint: "up to 20 distinct logins",
  },
  "auth.twoFactor": { default: "optional" as TwoFactorPolicy, check: (v) => TWO_FACTOR_POLICIES.includes(v as TwoFactorPolicy), hint: '"optional", "admins" or "everyone"' },
  "auth.sessionDays": { default: 30, ...int(1, 90) },
} satisfies Record<string, Spec>;

/** Settings every signed-in user may read, because screens are drawn from them (ADR-0045, ADR-0048). */
export const PUBLIC_SETTINGS = ["ui.projectNav", "ui.filterSections", "tasks.model", "ui.overview", "workload.model", "calendar.holidays", "money.model", "ui.embedHosts"] as const satisfies readonly SettingKey[];

export type SettingKey = keyof typeof SETTINGS;
export type Settings = { [K in SettingKey]: (typeof SETTINGS)[K]["default"] };

export class SettingsError extends Error {}

let lastHolidays: { key: string; set: HolidaySet } | null = null;

/** The studio's holidays, precomputed; the last set is kept while the setting is unchanged. */
export function holidaysOf(settings: Pick<Settings, "calendar.holidays">): HolidaySet {
  const list = settings["calendar.holidays"];
  const key = JSON.stringify(list);
  if (lastHolidays?.key !== key) lastHolidays = { key, set: holidaySet(list) };
  return lastHolidays.set;
}

/** JSON with object keys sorted: jsonb reorders keys, so a stored object reads back in another order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** All settings with defaults filled in. */
export async function loadSettings(db: pg.Pool | pg.ClientBase): Promise<Settings> {
  const out = Object.fromEntries(Object.entries(SETTINGS).map(([k, s]) => [k, s.default])) as Record<string, unknown>;
  for (const row of (await db.query("SELECT key, value FROM settings")).rows) if (row.key in SETTINGS) out[row.key] = row.value;
  return out as Settings;
}

/** Validates and saves changes; `null` resets a setting to its default. Writes one journal event. */
export async function updateSettings(pool: pg.Pool, actorId: number | null, changes: Record<string, unknown>): Promise<Settings> {
  const keys = Object.keys(changes);
  if (keys.length === 0) throw new SettingsError("no settings given");
  for (const key of keys) {
    const spec = (SETTINGS as Record<string, Spec>)[key];
    if (!spec) throw new SettingsError(`unknown setting "${key}"`);
    if (changes[key] !== null && !spec.check(changes[key])) throw new SettingsError(`${key} must be ${spec.hint}${key === "review.noteMirror" ? `: ${checkMirrorShape(changes[key])}` : key === "client.sharing" ? `: ${checkSharingShape(changes[key])}` : ""}`);
  }
  return inTransaction(pool, (c) => updateSettingsIn(c, actorId, changes));
}

/**
 * `updateSettings` inside a transaction the caller holds (ADR-0063: a project copy writes its overview with the rest).
 * With `journal`, the event is put there for the caller to append last (ADR-0007) instead of appended here.
 */
export async function updateSettingsIn(c: pg.ClientBase, actorId: number | null, changes: Record<string, unknown>, journal?: NewEvent[]): Promise<Settings> {
  const keys = Object.keys(changes);
  for (const key of keys) {
    const spec = (SETTINGS as Record<string, Spec>)[key];
    if (!spec) throw new SettingsError(`unknown setting "${key}"`);
    if (changes[key] !== null && !spec.check(changes[key])) throw new SettingsError(`${key} must be ${spec.hint}`);
  }
  // One writer at a time, so the before/after values in the journal are exact.
  await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
  const before = await loadSettings(c);
  for (const key of keys) {
    if (changes[key] === null) await c.query("DELETE FROM settings WHERE key = $1", [key]);
    else
      await c.query(
        `INSERT INTO settings (key, value, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [key, JSON.stringify(changes[key]), actorId],
      );
  }
  const after = await loadSettings(c);
  const diff = Object.fromEntries(keys.filter((k) => canonical(before[k as SettingKey]) !== canonical(after[k as SettingKey])).map((k) => [k, [before[k as SettingKey], after[k as SettingKey]]]));
  // The mirror's note type decides whose rows follow review permissions (ADR-0110): compiled access is stale.
  if ("review.noteMirror" in diff) await c.query("UPDATE permissions_version SET version = version + 1");
  if (Object.keys(diff).length) {
    const event: NewEvent = { entityType: "_settings", entityId: 0, op: "update", projectId: null, changes: diff };
    if (journal) journal.push(event);
    else {
      const { last } = await appendEvents(c, actorId, [event]);
      await notifyEvents(c, last);
    }
  }
  return after;
}
