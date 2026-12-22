// Studio holidays (ADR-0071 amendment "holidays"): one holiday added or removed at a time, kept in the
// `calendar.holidays` setting. Each change reads and writes the list under the settings lock, in one transaction with
// its journal event, so two administrators adding holidays at once both keep theirs.

import type pg from "pg";
import { isHoliday, MAX_HOLIDAYS, type Holiday } from "@coreline/shared";
import { inTransaction } from "./journal.ts";
import { loadSettings, SettingsError, updateSettingsIn } from "./settings.ts";

const byDate = (a: Holiday, b: Holiday) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

/** Adds a holiday, or replaces the one on the same date. The list is kept sorted by date. */
export async function addHoliday(pool: pg.Pool, actorId: number | null, input: unknown): Promise<{ holidays: Holiday[]; replaced: boolean }> {
  const raw = input as Record<string, unknown> | null;
  const h = raw && typeof raw === "object" ? { date: raw.date, name: typeof raw.name === "string" ? raw.name.trim() : raw.name, ...(raw.yearly ? { yearly: true } : {}) } : raw;
  if (!isHoliday(h)) throw new SettingsError('a holiday is { "date": "YYYY-MM-DD", "name": "1 to 100 characters", "yearly"?: boolean }');
  return inTransaction(pool, async (c) => {
    await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
    const list = (await loadSettings(c))["calendar.holidays"];
    const replaced = list.some((x) => x.date === h.date);
    const next = [...list.filter((x) => x.date !== h.date), h].sort(byDate);
    if (next.length > MAX_HOLIDAYS) throw new SettingsError(`at most ${MAX_HOLIDAYS} holidays`);
    const after = await updateSettingsIn(c, actorId, { "calendar.holidays": next });
    return { holidays: after["calendar.holidays"], replaced };
  });
}

/** Removes the holiday on a date; null when there is none. */
export async function removeHoliday(pool: pg.Pool, actorId: number | null, date: string): Promise<Holiday[] | null> {
  return inTransaction(pool, async (c) => {
    await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
    const list = (await loadSettings(c))["calendar.holidays"];
    if (!list.some((x) => x.date === date)) return null;
    const after = await updateSettingsIn(c, actorId, { "calendar.holidays": list.filter((x) => x.date !== date) });
    return after["calendar.holidays"];
  });
}
