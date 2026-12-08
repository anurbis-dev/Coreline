// Moving a task on the Gantt (ADR-0059): new start and end dates, and on request the tasks that wait for it moved by the
// same amount, as one journaled batch with the caller's permissions.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { queryRecords, QueryError } from "../data/query.ts";
import { applyBatch, type WriteOp } from "../data/write.ts";
import type { StoredRecord } from "../data/records.ts";
import { loadSettings } from "../settings.ts";
import { isTasksModel, modelFor } from "./model.ts";

export const MAX_SHIFTED = 2000;
const DAY = 86_400_000;

export interface ScheduleInput {
  id: number;
  version: number;
  start?: string | null;
  end?: string | null;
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

/** A date or date-time value moved by `delta` milliseconds: dates by whole days, rounded. */
function moved(v: unknown, kind: string, delta: number): unknown {
  const t = ms(v);
  if (t === null) return v;
  if (kind === "date") return new Date(t + Math.round(delta / DAY) * DAY).toISOString().slice(0, 10);
  return new Date(t + delta).toISOString();
}

export async function scheduleTask(pool: pg.Pool, schema: LoadedSchema, access: Access, input: ScheduleInput): Promise<ScheduleResult> {
  const stored = (await loadSettings(pool))["tasks.model"];
  const model = isTasksModel(stored) ? modelFor(stored, access) : null;
  if (!model || !model.start || !model.end) throw new QueryError("scheduling needs tasks.model with start and end fields you may see (ADR-0059)");
  const shift = input.shift ?? "none";
  if (shift === "dependents" && !model.dependencies) throw new QueryError("shifting dependents needs tasks.model.dependencies (ADR-0059)");
  if (input.start === undefined && input.end === undefined) throw new QueryError("expected start or end");
  const { type, start, end } = model;
  const task = schema.types.get(type)!;
  const kind = (k: string) => task.fields.get(k)!.def.type;

  const found = await queryRecords(pool, schema, { type, filter: { field: "id", op: "is", value: input.id }, limit: 1 }, access);
  const current = found.records[0];
  if (!current) throw new QueryError(`${type} ${input.id} not found`);
  const fields: Record<string, unknown> = {};
  if (input.start !== undefined) fields[start] = input.start;
  if (input.end !== undefined) fields[end] = input.end;
  const ops: WriteOp[] = [{ op: "update", type, id: input.id, version: input.version, fields }];

  let shifted = 0;
  if (shift === "dependents") {
    // How far the task moved: by its end, or by its start when it has no end before or after.
    const by = (k: string) => {
      if (!(k in fields)) return null;
      const a = ms(current.fields[k]);
      const b = ms(fields[k]);
      return a !== null && b !== null ? b - a : null;
    };
    const delta = by(end) ?? (ms(current.fields[end]) === null || fields[end] === null ? by(start) : null) ?? 0;
    if (delta !== 0) {
      const deps = model.dependencies!;
      const seen = new Set<number>([input.id]);
      let frontier = [input.id];
      const dependents: StoredRecord[] = [];
      while (frontier.length) {
        const next: number[] = [];
        for (let i = 0; i < frontier.length; i += 500) {
          const value = frontier.slice(i, i + 500).map((id) => ({ type, id }));
          let cursor: string | null = null;
          do {
            const page: Awaited<ReturnType<typeof queryRecords>> = await queryRecords(pool, schema, { type, filter: { field: deps, op: "contains_any", value }, limit: 1000, cursor }, access);
            for (const r of page.records) {
              if (seen.has(r.id)) continue;
              seen.add(r.id);
              dependents.push(r);
              next.push(r.id);
              if (dependents.length > MAX_SHIFTED) throw new QueryError(`more than ${MAX_SHIFTED} tasks wait for this one; move them in steps`);
            }
            cursor = page.nextCursor;
          } while (cursor);
        }
        frontier = next;
      }
      for (const r of dependents) {
        const f: Record<string, unknown> = {};
        for (const k of [start, end]) if (ms(r.fields[k]) !== null) f[k] = moved(r.fields[k], kind(k), delta);
        if (!Object.keys(f).length) continue;
        ops.push({ op: "update", type, id: r.id, version: r.version, fields: f });
        shifted++;
      }
    }
  }
  const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_SHIFTED + 1 });
  return { tx: res.seq?.first ?? null, record: res.records[0]!, shifted };
}
