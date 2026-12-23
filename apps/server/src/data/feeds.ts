// Editing activity feed rules (ADR-0079): one type's rule, studio-wide or for a project, under the settings lock.

import type pg from "pg";
import { inTransaction } from "../journal.ts";
import { PROJECT_TYPE, tableFor, type LoadedSchema } from "../meta/meta.ts";
import type { NoteMirrorConfig } from "../review/mirror-config.ts";
import { loadSettings, SettingsError, updateSettingsIn, type Settings } from "../settings.ts";
import { checkFeedRule, checkFeedSetting, DEFAULT_RULE, isFeedRule, isFeedSetting, noiseFields, type FeedRule, type FeedSetting } from "./feed-rules.ts";

/** The studio's note type, whose events are notes in a feed. */
export function noteTypeOf(settings: Pick<Settings, "review.noteMirror">): string {
  return (settings["review.noteMirror"] as NoteMirrorConfig | null)?.type ?? "note";
}

/** The setting with what the editor needs: the default rule, the note type, and each type's noise fields. */
export async function readFeeds(pool: pg.Pool, schema: LoadedSchema): Promise<{ feeds: FeedSetting; defaultRule: FeedRule; noteType: string; noise: Record<string, string[]> }> {
  const settings = await loadSettings(pool);
  const noise = Object.fromEntries([...schema.types.values()].map((t) => [t.key, [...noiseFields(t)]]));
  return { feeds: settings["activity.feeds"], defaultRule: DEFAULT_RULE, noteType: noteTypeOf(settings), noise };
}

/** JSON with object keys sorted: jsonb reorders keys, so a stored rule reads back in another order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** Checks an `activity.feeds` value against the schema (the settings route's check). */
export async function checkFeeds(pool: pg.Pool, schema: LoadedSchema, value: unknown): Promise<void> {
  if (!isFeedSetting(value)) return; // the shape error comes from the settings check
  // Only rules that change are checked: one left as stored still saves after its type or a field it names was deleted
  // (such keys are ignored when the rule is read).
  const settings = await loadSettings(pool);
  const stored = settings["activity.feeds"];
  const same = (a: unknown, b: unknown) => b !== undefined && canonical(a) === canonical(b);
  const changed: FeedSetting = {
    types: Object.fromEntries(Object.entries(value.types).filter(([k, r]) => !same(r, stored.types[k]))),
    projects: Object.fromEntries(
      Object.entries(value.projects).map(([id, m]) => [id, Object.fromEntries(Object.entries(m).filter(([k, r]) => !same(r, stored.projects[id]?.[k])))]),
    ),
  };
  const problem = checkFeedSetting(schema, changed, noteTypeOf(settings));
  if (problem) throw new SettingsError(`activity.feeds: ${problem}`);
}

/**
 * Sets one type's rule, or with `null` removes it (back to the studio rule in a project, or to the default). Only that
 * entry changes, under the settings lock, so two administrators editing two types both keep their changes; journaled
 * as a settings change in the same transaction.
 */
export async function setFeedRule(pool: pg.Pool, schema: LoadedSchema, actorId: number, type: string, rule: unknown, project: number | null): Promise<{ rule: FeedRule | null }> {
  if (rule !== null && !isFeedRule(rule)) throw new SettingsError("rule must be a feed rule (ADR-0079) or null");
  return inTransaction(pool, async (c) => {
    await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
    const settings = await loadSettings(c);
    if (rule !== null) {
      const problem = checkFeedRule(schema, type, rule, noteTypeOf(settings));
      if (problem) throw new SettingsError(problem);
    } else if (!schema.types.has(type) && !(project === null ? settings["activity.feeds"].types[type] : settings["activity.feeds"].projects[String(project)]?.[type])) {
      // A rule of a type deleted since can still be removed.
      throw new SettingsError(`unknown entity type "${type}"`);
    }
    // A rule is set only for a live project; one left by a project deleted since can still be removed.
    if (project !== null && rule !== null) {
      const r = await c.query(`SELECT 1 FROM "${tableFor(PROJECT_TYPE)}" WHERE id = $1 AND deleted_at IS NULL`, [project]);
      if (!r.rowCount) throw new SettingsError(`project ${project} does not exist`);
    }
    const current = settings["activity.feeds"];
    const next: FeedSetting = { types: { ...current.types }, projects: { ...current.projects } };
    if (project === null) {
      if (rule === null) delete next.types[type];
      else next.types[type] = rule;
    } else {
      const own = { ...(next.projects[String(project)] ?? {}) };
      if (rule === null) delete own[type];
      else own[type] = rule;
      if (Object.keys(own).length) next.projects[String(project)] = own;
      else delete next.projects[String(project)];
    }
    await updateSettingsIn(c, actorId, { "activity.feeds": next });
    return { rule: rule as FeedRule | null };
  });
}
