// Server-wide settings edited by administrators (ADR-0015). Defaults live here; the table holds overrides.

import type pg from "pg";
import { appendEvents, inTransaction, notifyEvents } from "./journal.ts";
import { DEFAULT_NOTE_MIRROR, checkMirrorShape } from "./review/mirror-config.ts";

const GiB = 1024 ** 3;

interface Spec {
  default: unknown;
  check(value: unknown): boolean;
  hint: string;
}

const int = (min: number, max: number): Pick<Spec, "check" | "hint"> => ({
  check: (v) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max,
  hint: `an integer from ${min} to ${max}`,
});

export const SETTINGS = {
  "uploads.maxFileSize": { default: 20 * GiB, ...int(1, 1024 * GiB) },
  "uploads.dailyBytesPerUser": { default: 200 * GiB, ...int(0, 1024 ** 5) },
  "uploads.maxActivePerUser": { default: 20, ...int(1, 1000) },
  "media.maxProcessSize": { default: 50 * GiB, ...int(0, 1024 * GiB) },
  "media.maxProcessDuration": { default: 3 * 3600, ...int(0, 48 * 3600) },
  "media.originals": { default: "keep", check: (v) => v === "keep" || v === "delete", hint: '"keep" or "delete"' },
  "media.deleteOriginalsAfterHours": { default: 24, ...int(0, 24 * 365) },
  // Review notes mirrored into note records (ADR-0042); checked against the schema by the settings route too.
  "review.noteMirror": { default: DEFAULT_NOTE_MIRROR, check: (v) => checkMirrorShape(v) === null, hint: "a note mirror configuration (ADR-0042)" },
} satisfies Record<string, Spec>;

export type SettingKey = keyof typeof SETTINGS;
export type Settings = { [K in SettingKey]: (typeof SETTINGS)[K]["default"] };

export class SettingsError extends Error {}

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
    if (changes[key] !== null && !spec.check(changes[key])) throw new SettingsError(`${key} must be ${spec.hint}${key === "review.noteMirror" ? `: ${checkMirrorShape(changes[key])}` : ""}`);
  }
  return inTransaction(pool, async (c) => {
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
    if (Object.keys(diff).length) {
      const { last } = await appendEvents(c, actorId, [{ entityType: "_settings", entityId: 0, op: "update", projectId: null, changes: diff }]);
      await notifyEvents(c, last);
    }
    return after;
  });
}
