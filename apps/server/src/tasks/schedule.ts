// Moving a task on the Gantt (ADR-0059): new start and end dates, and on request the tasks that wait for it moved by the
// same amount, as one journaled batch with the caller's permissions.

import type pg from "pg";
import { PermissionError, type Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { queryRecords, QueryError } from "../data/query.ts";
import { applyBatch, ConflictError, type WriteOp } from "../data/write.ts";
import { canonical, type StoredRecord } from "../data/records.ts";
import { loadSettings } from "../settings.ts";
import { isTasksModel, modelFor } from "./model.ts";
import { dayNumber, fitPauses, normalizeFieldValue, shiftSplit, type DayRange } from "@coreline/shared";

export const MAX_SHIFTED = 2000;
/** Tasks walked to find them, dated or not. */
const MAX_WALKED = 10_000;
const DAY = 86_400_000;

export interface ScheduleInput {
  id: number;
  version: number;
  start?: string | null;
  end?: string | null;
  /** The pauses of a split task (ADR-0071), fitted to the new dates; left out, they follow a move and stay on a resize. */
  pauses?: DayRange[] | null;
  shift?: "none" | "dependents";
}

export interface ScheduleResult {
  tx: number | null;
  record: StoredRecord;
  /** Dependents moved with it. */
  shifted: number;
}

/** Milliseconds of a date ("YYYY-MM-DD", UTC midnight) or date-time value; null when it is neither. */
function ms(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00Z` : v);
  return Number.isFinite(t) ? t : null;
}

/** A date or date-time value moved by `delta` milliseconds (whole days for dates: the caller rounds). */
function moved(v: unknown, delta: number): unknown {
  const t = ms(v);
  if (t === null) return v;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return new Date(t + delta).toISOString().slice(0, 10);
  return new Date(t + delta).toISOString();
}

/** Whole days from one date to another; null unless both are dates. */
function diffDays(a: unknown, b: unknown): number | null {
  const x = dayNumber(a);
  const y = dayNumber(b);
  return x !== null && y !== null ? y - x : null;
}

/** Every task that waits for `id` through `deps`, directly or not, that the caller may see; at most `limit`. */
async function dependentsOf(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, access: Access, type: string, deps: string, id: number, limit: number): Promise<StoredRecord[]> {
  const seen = new Set<number>([id]);
  let frontier = [id];
  const out: StoredRecord[] = [];
  while (frontier.length) {
    const next: number[] = [];
    for (let i = 0; i < frontier.length; i += 500) {
      const value = frontier.slice(i, i + 500).map((x) => ({ type, id: x }));
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof queryRecords>> = await queryRecords(db, schema, { type, filter: { field: deps, op: "contains_any", value }, limit: 1000, cursor }, access);
        for (const r of page.records) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          out.push(r);
          next.push(r.id);
          if (out.length > limit) throw new QueryError(`more than ${limit} tasks wait for this one; move them in steps`);
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    frontier = next;
  }
  return out;
}

export async function scheduleTask(pool: pg.Pool, schema: LoadedSchema, access: Access, input: ScheduleInput): Promise<ScheduleResult> {
  const stored = (await loadSettings(pool))["tasks.model"];
  const model = isTasksModel(stored) ? modelFor(stored, access) : null;
  if (!model || !model.start || !model.end) throw new QueryError("scheduling needs tasks.model with start and end fields you may see (ADR-0059)");
  const shift = input.shift ?? "none";
  if (shift === "dependents" && !model.dependencies) throw new QueryError("shifting dependents needs tasks.model.dependencies (ADR-0059)");
  if (input.start === undefined && input.end === undefined && input.pauses === undefined) throw new QueryError("expected start, end or pauses");
  if (input.pauses !== undefined && !model.pauses) throw new QueryError("pauses need tasks.model.pauses with a field you may see (ADR-0071)");
  // Pauses the caller may see but not edit stay as they are: a move leaves them on their days, as for a hidden field.
  const pauses = model.pauses && access.canEditField(model.type, model.pauses) ? model.pauses : null;
  if (input.pauses !== undefined && !pauses) throw new PermissionError(`field "${model.pauses}" is not editable for you`);
  const { type, start, end } = model;
  const task = schema.types.get(type)!;
  // One amount for every date of every dependent: whole days when either field holds dates, so a duration never changes.
  const days = task.fields.get(start)!.def.type === "date" || task.fields.get(end)!.def.type === "date";

  const found = await queryRecords(pool, schema, { type, filter: { field: "id", op: "is", value: input.id }, limit: 1 }, access);
  const current = found.records[0];
  // As a batch answers for a missing or hidden record.
  if (!current) throw new ConflictError(0, null);
  const fields: Record<string, unknown> = {};
  if (input.start !== undefined) fields[start] = input.start;
  if (input.end !== undefined) fields[end] = input.end;
  if (pauses) {
    const s0 = current.fields[start];
    const e0 = current.fields[end];
    const s1 = start in fields ? fields[start] : s0;
    const e1 = end in fields ? fields[end] : e0;
    let next: DayRange[] | null;
    if (input.pauses !== undefined) {
      // Checked as the field's type checks it, so a bad range is refused rather than dropped.
      const checked = normalizeFieldValue(task.fields.get(pauses)!.def, input.pauses);
      if (!checked.ok) throw new QueryError(`pauses: ${checked.message}`);
      next = fitPauses(s1, e1, checked.value);
    }
    else {
      // A move takes the pauses along; a resize leaves them on their days, without the ones no longer inside.
      const ds = diffDays(s0, s1);
      const de = diffDays(e0, e1);
      const now = current.fields[pauses] as DayRange[] | null;
      next = fitPauses(s1, e1, ds !== null && ds === de && ds !== 0 && now ? shiftSplit({ start: s0 as string, end: e0 as string, pauses: now }, ds).pauses : now);
    }
    // jsonb keeps its own key order, so values are compared in canonical form.
    if (canonical(next) !== canonical(current.fields[pauses] ?? null)) fields[pauses] = next;
  }
  const ops: WriteOp[] = [{ op: "update", type, id: input.id, version: input.version, fields }];

  let shifted = 0;
  let verify: ((client: pg.ClientBase) => Promise<void>) | undefined;
  if (shift === "dependents") {
    // How far the task moved: by its end, or by its start when it has no end before or after.
    const by = (k: string) => {
      if (!(k in fields)) return null;
      const a = ms(current.fields[k]);
      const b = ms(fields[k]);
      return a !== null && b !== null ? b - a : null;
    };
    const raw = by(end) ?? (ms(current.fields[end]) === null || fields[end] === null ? by(start) : null) ?? 0;
    const delta = days ? Math.sign(raw) * Math.round(Math.abs(raw) / DAY) * DAY : raw;
    if (delta !== 0) {
      const deps = model.dependencies!;
      const dependents = await dependentsOf(pool, schema, access, type, deps, input.id, MAX_WALKED);
      for (const r of dependents) {
        const f: Record<string, unknown> = {};
        for (const k of [start, end]) if (ms(r.fields[k]) !== null) f[k] = moved(r.fields[k], delta);
        if (!Object.keys(f).length) continue;
        // A split dependent keeps its pauses: they move with it (ADR-0071). Pauses need date fields, so delta is whole days.
        if (pauses && Array.isArray(r.fields[pauses])) f[pauses] = shiftSplit({ start: "1970-01-01", end: "1970-01-01", pauses: r.fields[pauses] as DayRange[] }, Math.round(delta / DAY)).pauses;
        ops.push({ op: "update", type, id: r.id, version: r.version, fields: f });
        shifted++;
      }
      if (shifted > MAX_SHIFTED) throw new QueryError(`this would move ${shifted} tasks; at most ${MAX_SHIFTED} at once`);
      // A task that started waiting for one of these while the move was planned would be left behind: after dependency
      // writers are done (their lock, ADR-0058), the walk must find the same tasks.
      const planned = new Set(dependents.map((r) => r.id));
      verify = async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`coreline:dependencies:${type}`]);
        const now = await dependentsOf(client, schema, access, type, deps, input.id, MAX_WALKED);
        if (now.length !== planned.size || now.some((r) => !planned.has(r.id))) throw new ConflictError(0, current);
      };
    }
  }
  const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_SHIFTED + 1, ...(verify ? { verify } : {}) });
  return { tx: res.seq?.first ?? null, record: res.records[0]!, shifted };
}
