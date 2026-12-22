// Moving a task on the Gantt (ADR-0059): new start and end dates, and on request the tasks that wait for it moved by the
// same amount, as one journaled batch with the caller's permissions.

import type pg from "pg";
import { PermissionError, type Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { queryRecords, QueryError } from "../data/query.ts";
import { applyBatch, ConflictError, type WriteOp } from "../data/write.ts";
import { canonical, type StoredRecord } from "../data/records.ts";
import { holidaysOf, loadSettings } from "../settings.ts";
import { isTasksModel, modelFor } from "./model.ts";
import { addWorkdaysTo, dayNumber, fitPauses, normalizeFieldValue, shiftSplit, shiftWorkdays, workdayDiffOf, type DayRange } from "@coreline/shared";

export const MAX_SHIFTED = 2000;
/** Tasks moved together by one call (ADR-0071: a multi-selection on the Gantt). */
export const MAX_MOVES = 500;
/** Tasks walked to find them, dated or not. */
const MAX_WALKED = 10_000;
const DAY = 86_400_000;

/** One task's new dates. */
export interface ScheduleMove {
  id: number;
  version: number;
  start?: string | null;
  end?: string | null;
  /** The pauses of a split task (ADR-0071), fitted to the new dates; left out, they follow a move and stay on a resize. */
  pauses?: DayRange[] | null;
}

/** One task (the fields of a move), or several moved together (`moves`, ADR-0071) as one batch with one undo. */
export type ScheduleInput = (ScheduleMove | { moves: ScheduleMove[] }) & {
  shift?: "none" | "dependents";
  /**
   * How dependents shift (ADR-0071): `calendar` (the default) by the same days; `working` by the same working days of
   * the studio calendar, each from its own dates, keeping its length in working days. Working days need date fields.
   */
  days?: "calendar" | "working";
};

export interface ScheduleResult {
  tx: number | null;
  /** The first moved task, as the caller may see it. */
  record: StoredRecord;
  /** Every moved task, in the order of the moves. */
  records: StoredRecord[];
  /** Dependents moved with them. */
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

/** Every task that waits for one of `roots` through `deps`, directly or not, that the caller may see; at most `limit`. */
async function dependentsOf(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, access: Access, type: string, deps: string, roots: readonly number[], limit: number): Promise<StoredRecord[]> {
  const seen = new Set<number>(roots);
  let frontier = [...roots];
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
          if (out.length > limit) throw new QueryError(`more than ${limit} tasks wait for these; move them in steps`);
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    frontier = next;
  }
  return out;
}

/**
 * How far each walked dependent moves: the largest amount among the tasks it waits for, moved or walked (ADR-0071).
 * The largest is the one that keeps every wait: later when they move later, the least early when they move earlier.
 * `moved` holds the moved tasks' own amounts; tasks outside the walk do not count, as before.
 */
export function shiftAmounts(moved: ReadonlyMap<number, number>, dependents: ReadonlyArray<{ id: number; upstream: readonly number[] }>): Map<number, number> {
  const upstream = new Map(dependents.map((d) => [d.id, d.upstream]));
  const out = new Map<number, number>();
  const amount = (id: number, depth: number): number | null => {
    if (moved.has(id)) return moved.get(id)!;
    if (out.has(id)) return out.get(id)!;
    const ups = upstream.get(id);
    // Not in the walk, or deeper than any acyclic graph of these tasks (a cycle is refused on write, ADR-0058).
    if (!ups || depth > upstream.size) return null;
    let best: number | null = null;
    for (const u of ups) {
      const a = amount(u, depth + 1);
      if (a !== null && (best === null || a > best)) best = a;
    }
    if (best !== null) out.set(id, best);
    return best;
  };
  for (const d of dependents) amount(d.id, 0);
  return out;
}

export async function scheduleTask(pool: pg.Pool, schema: LoadedSchema, access: Access, input: ScheduleInput): Promise<ScheduleResult> {
  const settings = await loadSettings(pool);
  const stored = settings["tasks.model"];
  const holidays = holidaysOf(settings);
  const model = isTasksModel(stored) ? modelFor(stored, access) : null;
  if (!model || !model.start || !model.end) throw new QueryError("scheduling needs tasks.model with start and end fields you may see (ADR-0059)");
  const shift = input.shift ?? "none";
  if (shift === "dependents" && !model.dependencies) throw new QueryError("shifting dependents needs tasks.model.dependencies (ADR-0059)");
  const many = "moves" in input;
  const moves: ScheduleMove[] = many ? input.moves : [input];
  if (!moves.length) throw new QueryError("expected at least one move");
  if (moves.length > MAX_MOVES) throw new QueryError(`at most ${MAX_MOVES} tasks move at once`);
  if (new Set(moves.map((m) => m.id)).size !== moves.length) throw new QueryError("each task is moved once");
  const where = (i: number) => (many ? `move ${i}: ` : "");
  const { type, start, end } = model;
  // Pauses the caller may see but not edit stay as they are: a move leaves them on their days, as for a hidden field.
  const pauses = model.pauses && access.canEditField(type, model.pauses) ? model.pauses : null;
  for (const [i, m] of moves.entries()) {
    if (m.start === undefined && m.end === undefined && m.pauses === undefined) throw new QueryError(`${where(i)}expected start, end or pauses`);
    if (m.pauses !== undefined && !model.pauses) throw new QueryError(`${where(i)}pauses need tasks.model.pauses with a field you may see (ADR-0071)`);
    if (m.pauses !== undefined && !pauses) throw new PermissionError(`field "${model.pauses}" is not editable for you`);
  }
  const task = schema.types.get(type)!;
  // One amount for every date of every dependent: whole days when either field holds dates, so a duration never changes.
  const days = task.fields.get(start)!.def.type === "date" || task.fields.get(end)!.def.type === "date";
  const working = input.days === "working";
  if (working && !(task.fields.get(start)!.def.type === "date" && task.fields.get(end)!.def.type === "date")) throw new QueryError("working days need date start and end fields (ADR-0071)");

  const found = await queryRecords(pool, schema, { type, filter: { field: "id", op: "in", value: moves.map((m) => m.id) }, limit: moves.length }, access);
  const byId = new Map(found.records.map((r) => [r.id, r]));
  const ops: WriteOp[] = [];
  /** How far each moved task's dependents move: milliseconds, or working days with `days: "working"`. */
  const amounts = new Map<number, number>();
  for (const [i, m] of moves.entries()) {
    const current = byId.get(m.id);
    // As a batch answers for a missing or hidden record.
    if (!current) throw new ConflictError(i, null);
    const fields: Record<string, unknown> = {};
    if (m.start !== undefined) fields[start] = m.start;
    if (m.end !== undefined) fields[end] = m.end;
    if (pauses) {
      const s0 = current.fields[start];
      const e0 = current.fields[end];
      const s1 = start in fields ? fields[start] : s0;
      const e1 = end in fields ? fields[end] : e0;
      let next: DayRange[] | null;
      if (m.pauses !== undefined) {
        // Checked as the field's type checks it, so a bad range is refused rather than dropped.
        const checked = normalizeFieldValue(task.fields.get(pauses)!.def, m.pauses);
        if (!checked.ok) throw new QueryError(`${where(i)}pauses: ${checked.message}`);
        next = fitPauses(s1, e1, checked.value);
      }
      else {
        // A move takes the pauses along; a resize leaves them on their days, without the ones no longer inside.
        const ds = diffDays(s0, s1);
        const de = diffDays(e0, e1);
        const now = current.fields[pauses] as DayRange[] | null;
        // In working days, a move that keeps every segment's working days takes the pauses along segment by segment.
        const wd = working && now && ds !== 0 ? workdayDiffOf(s0, s1, holidays) : null;
        const along = wd ? shiftWorkdays({ start: s0 as string, end: e0 as string, pauses: now }, wd, holidays) : null;
        if (along && along.start === s1 && along.end === e1) next = fitPauses(s1, e1, along.pauses);
        else next = fitPauses(s1, e1, ds !== null && ds === de && ds !== 0 && now ? shiftSplit({ start: s0 as string, end: e0 as string, pauses: now }, ds).pauses : now);
      }
      // jsonb keeps its own key order, so values are compared in canonical form.
      if (canonical(next) !== canonical(current.fields[pauses] ?? null)) fields[pauses] = next;
    }
    ops.push({ op: "update", type, id: m.id, version: m.version, fields });
    // How far the task moved: by its end, or by its start when it has no end before or after. In working days, the
    // working days passed; otherwise milliseconds.
    const by = (k: string) => {
      if (!(k in fields)) return null;
      if (working) return workdayDiffOf(current.fields[k], fields[k], holidays);
      const a = ms(current.fields[k]);
      const b = ms(fields[k]);
      return a !== null && b !== null ? b - a : null;
    };
    const raw = by(end) ?? (ms(current.fields[end]) === null || fields[end] === null ? by(start) : null) ?? 0;
    amounts.set(m.id, days && !working ? Math.sign(raw) * Math.round(Math.abs(raw) / DAY) * DAY : raw);
  }

  let shifted = 0;
  let plan: ((client: pg.ClientBase) => Promise<WriteOp[]>) | undefined;
  if (shift === "dependents" && [...amounts.values()].some((a) => a !== 0)) {
    const deps = model.dependencies!;
    // Planned inside the write's transaction. Locks are taken in the order every dependency writer takes them (rows,
    // then the dependency lock, ADR-0058), so the two cannot deadlock: the walk, the rows it found, then the lock. A
    // task that started waiting for one of these in between would be left behind, so the move is refused. Only a
    // dependency write journaled since the walk began can do that: the walk is repeated just then.
    const roots = [...amounts.keys()];
    plan = async (client) => {
      const since = Number((await client.query("SELECT seq FROM journal_counter")).rows[0].seq);
      const dependents = await dependentsOf(client, schema, access, type, deps, roots, MAX_WALKED);
      await client.query(`SELECT 1 FROM "${task.table}" WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`, [[...roots, ...dependents.map((r) => r.id)]]);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`coreline:dependencies:${type}`]);
      const written = await client.query(
        "SELECT 1 FROM events WHERE seq > $1 AND entity_type = $2 AND (op IN ('create', 'restore') OR changes ? $3) LIMIT 1",
        [since, type, deps],
      );
      if (written.rowCount) {
        const again = await dependentsOf(client, schema, access, type, deps, roots, MAX_WALKED);
        const known = new Set(dependents.map((r) => r.id));
        if (again.length !== known.size || again.some((r) => !known.has(r.id))) throw new ConflictError(0, null);
      }
      /** A dependent moved by `delta` milliseconds; a split one keeps its pauses, which move with it (ADR-0071). */
      const calendarShift = (v: Record<string, unknown>, delta: number): Record<string, unknown> | null => {
        const f: Record<string, unknown> = {};
        for (const k of [start, end]) if (ms(v[k]) !== null) f[k] = moved(v[k], delta);
        if (!Object.keys(f).length) return null;
        // Pauses need date fields, so delta is whole days.
        if (pauses && Array.isArray(v[pauses])) f[pauses] = shiftSplit({ start: "1970-01-01", end: "1970-01-01", pauses: v[pauses] as DayRange[] }, Math.round(delta / DAY)).pauses;
        return f;
      };
      /**
       * A dependent moved by `n` working days from its own dates: each segment keeps its working days, so its length
       * in working days stays and every date lands on a working day. A task with one date moves that date.
       */
      const workdayShift = (v: Record<string, unknown>, n: number): Record<string, unknown> | null => {
        const s0 = dayNumber(v[start]) !== null ? (v[start] as string) : null;
        const e0 = dayNumber(v[end]) !== null ? (v[end] as string) : null;
        if (s0 && e0 && s0 <= e0) {
          const next = shiftWorkdays({ start: s0, end: e0, pauses: pauses ? fitPauses(s0, e0, v[pauses]) : null }, n, holidays);
          const f: Record<string, unknown> = { [start]: next.start, [end]: next.end };
          if (pauses && canonical(next.pauses) !== canonical(v[pauses] ?? null)) f[pauses] = next.pauses;
          return f;
        }
        // Inverted or with one date: each date on its own.
        const f: Record<string, unknown> = {};
        if (s0) f[start] = addWorkdaysTo(s0, n, holidays);
        if (e0) f[end] = addWorkdaysTo(e0, n, holidays);
        return Object.keys(f).length ? f : null;
      };
      const upstreamOf = (r: StoredRecord) => (Array.isArray(r.fields[deps]) ? (r.fields[deps] as Array<{ id: number }>).map((x) => x.id) : []);
      const shiftBy = shiftAmounts(amounts, dependents.map((r) => ({ id: r.id, upstream: upstreamOf(r) })));
      const more: WriteOp[] = [];
      for (const r of dependents) {
        const delta = shiftBy.get(r.id) ?? 0;
        if (delta === 0) continue;
        const f = working ? workdayShift(r.fields, delta) : calendarShift(r.fields, delta);
        if (!f) continue;
        more.push({ op: "update", type, id: r.id, version: r.version, fields: f });
      }
      if (more.length > MAX_SHIFTED) throw new QueryError(`this would move ${more.length} tasks; at most ${MAX_SHIFTED} at once`);
      shifted = more.length;
      return more;
    };
  }
  const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_SHIFTED + MAX_MOVES, ...(plan ? { plan } : {}) });
  const records = res.records.slice(0, moves.length);
  return { tx: res.seq?.first ?? null, record: records[0]!, records, shifted };
}
