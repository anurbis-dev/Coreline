// The workload grid (ADR-0064): people × weeks from task bids, dates and bookings, read under the reader's
// permissions. `computeWorkload` is the pure part (days in, grid out); `readWorkload` fetches what it needs.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { queryRecords, QueryError } from "../data/query.ts";
import type { StoredRecord } from "../data/records.ts";
import type { TasksModel } from "../tasks/model.ts";
import { workloadFor, type WorkloadModel } from "./workload-model.ts";

const DAY = 86_400_000;
export const MAX_WEEKS = 26;
export const MAX_PEOPLE = 500;
export const MAX_TASKS = 20_000;
/** Tasks listed per cell. */
export const MAX_CELL_TASKS = 50;
const PAGE = 1000;

/** Day numbers are days since 1970-01-01 (a Thursday). */
export const weekday = (day: number) => (((day + 4) % 7) + 7) % 7; // 0 Sunday … 6 Saturday
export const isWorkday = (day: number) => weekday(day) >= 1 && weekday(day) <= 5;
/** The Monday of a day's week. */
export const mondayOf = (day: number) => day - ((weekday(day) + 6) % 7);
export const dayOfDate = (iso: string) => Math.floor(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / DAY);
export const dateOfDay = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);

/** Working days (Monday to Friday) from `from` to `to`, both included, counted without walking the days. */
export function workdaysBetween(from: number, to: number): number {
  if (to < from) return 0;
  const days = to - from + 1;
  let count = Math.floor(days / 7) * 5;
  for (let d = from + Math.floor(days / 7) * 7; d <= to; d++) if (isWorkday(d)) count++;
  return count;
}

export interface WorkTask {
  id: number;
  assignees: number[];
  /** Days of work; null when there is no bid. */
  bid: number | null;
  /** Day numbers, both included; null when not set. */
  start: number | null;
  end: number | null;
}

export interface WorkBooking {
  person: number;
  leave: boolean;
  from: number;
  to: number;
  /** 0..1 of each working day. */
  share: number;
}

export interface WorkPerson {
  id: number;
  name: string;
  group: { type: string; id: number } | null;
}

export interface WorkCell {
  capacity: number;
  taskDays: number;
  booked: number;
  leave: number;
  load: number | null;
  over: boolean;
  tasks: { id: number; days: number }[];
}

export interface WorkloadGrid {
  weeks: string[];
  people: Array<WorkPerson & { unscheduled: { count: number; days: number }; weeks: WorkCell[] }>;
  truncated: boolean;
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * The grid for weeks starting at `firstMonday`: each task's bid spread evenly over the working days from its start to
 * its end and shared between its assignees (one date: that day), bookings counted at their share of each working
 * day, leave taken off the capacity. Tasks without dates or bid are unscheduled.
 */
export function computeWorkload(firstMonday: number, weeks: number, people: WorkPerson[], tasks: WorkTask[], bookings: WorkBooking[]): Omit<WorkloadGrid, "truncated"> {
  const rangeEnd = firstMonday + weeks * 7 - 1;
  const index = new Map(people.map((p, i) => [p.id, i]));
  const grid = people.map(() => Array.from({ length: weeks }, () => ({ taskDays: 0, booked: 0, leave: 0, tasks: new Map<number, number>() })));
  const unscheduled = people.map(() => ({ count: 0, days: 0 }));
  for (const t of tasks) {
    const who = t.assignees.filter((id) => index.has(id));
    if (!who.length) continue;
    // Without dates: unscheduled, whatever the week shown. With dates but no bid: no load to place.
    if (t.start === null && t.end === null) {
      for (const id of who) {
        const u = unscheduled[index.get(id)!]!;
        u.count++;
        u.days += (t.bid ?? 0) / t.assignees.length;
      }
      continue;
    }
    if (t.bid === null || t.bid <= 0) continue;
    const from = Math.min(t.start ?? t.end!, t.end ?? t.start!);
    const to = Math.max(t.start ?? t.end!, t.end ?? t.start!);
    if (to < firstMonday || from > rangeEnd) continue;
    // The bid is spread over all the task's working days (counted, however long the task); only the days in the
    // range are walked. A task only on a weekend counts on its days as they are.
    const total = workdaysBetween(from, to);
    const weekendOnly = total === 0;
    const perDay = t.bid / (weekendOnly ? to - from + 1 : total) / t.assignees.length;
    for (let d = Math.max(from, firstMonday); d <= Math.min(to, rangeEnd); d++) {
      if (!weekendOnly && !isWorkday(d)) continue;
      const w = Math.floor((d - firstMonday) / 7);
      for (const id of who) {
        const cell = grid[index.get(id)!]![w]!;
        cell.taskDays += perDay;
        cell.tasks.set(t.id, (cell.tasks.get(t.id) ?? 0) + perDay);
      }
    }
  }
  for (const b of bookings) {
    const i = index.get(b.person);
    if (i === undefined) continue;
    for (let d = Math.max(b.from, firstMonday); d <= Math.min(b.to, rangeEnd); d++) {
      if (!isWorkday(d)) continue;
      const cell = grid[i]![Math.floor((d - firstMonday) / 7)]!;
      if (b.leave) cell.leave += b.share;
      else cell.booked += b.share;
    }
  }
  return {
    weeks: Array.from({ length: weeks }, (_, w) => dateOfDay(firstMonday + w * 7)),
    people: people.map((p, i) => ({
      ...p,
      unscheduled: { count: unscheduled[i]!.count, days: round(unscheduled[i]!.days) },
      weeks: grid[i]!.map((c) => {
        const capacity = Math.max(0, 5 - c.leave);
        const used = Math.max(c.taskDays, c.booked);
        const load = capacity > 0 ? used / capacity : used > 0 ? null : 0;
        return {
          capacity: round(capacity),
          taskDays: round(c.taskDays),
          booked: round(c.booked),
          leave: round(c.leave),
          load: load === null ? null : round(load),
          // Over when the work passes what is left after leave, or bookings and leave pass the week.
          over: load === null || load > 1 + 1e-9 || c.booked + c.leave > 5 + 1e-9,
          tasks: [...c.tasks]
            .sort((a, b) => b[1] - a[1] || a[0] - b[0])
            .slice(0, MAX_CELL_TASKS)
            .map(([id, days]) => ({ id, days: round(days) })),
        };
      }),
    })),
  };
}

export interface WorkloadInput {
  from: string;
  weeks: number;
  project?: number;
  people?: number[];
  group?: number;
  timeZone?: string;
}

/** Every record a query matches, page by page, up to `max`; `cut` when there were more. */
async function queryAll(pool: pg.Pool, schema: LoadedSchema, access: Access, type: string, filter: unknown, max: number, timeZone?: string) {
  const out: StoredRecord[] = [];
  let cursor: string | null = null;
  do {
    const res = await queryRecords(pool, schema, { type, filter, limit: Math.min(PAGE, max - out.length + 1), cursor, ...(timeZone ? { timeZone } : {}) }, access);
    out.push(...res.records);
    cursor = res.nextCursor;
  } while (cursor && out.length <= max);
  return { records: out.slice(0, max), cut: out.length > max || cursor !== null };
}

/** A date or date-time value as a day number, in `timeZone` for date-times. */
function dayOfValue(value: unknown, timeZone: string): number | null {
  if (typeof value !== "string" || !value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return dayOfDate(value);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const local = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  return dayOfDate(local);
}

const refIds = (v: unknown): number[] =>
  (Array.isArray(v) ? v : v ? [v] : []).map((r) => Number((r as { id?: unknown })?.id)).filter((id) => Number.isInteger(id));

/** Reads the grid (ADR-0064) under the reader's permissions. */
export async function readWorkload(pool: pg.Pool, schema: LoadedSchema, access: Access, all: { model: WorkloadModel | null; tasks: TasksModel | null }, input: WorkloadInput): Promise<WorkloadGrid> {
  const model = workloadFor(all.model, all.tasks, access);
  const tm = all.tasks;
  if (!model || !tm?.start || !tm.end) throw new QueryError("the workload is off: workload.model and tasks.model with start and end are needed, and visible to you");
  if (!Number.isInteger(input.weeks) || input.weeks < 1 || input.weeks > MAX_WEEKS) throw new QueryError(`weeks must be 1..${MAX_WEEKS}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.from) || Number.isNaN(dayOfDate(input.from))) throw new QueryError("from must be a date (YYYY-MM-DD)");
  const timeZone = input.timeZone ?? "UTC";
  const firstMonday = mondayOf(dayOfDate(input.from));
  const lastDay = firstMonday + input.weeks * 7 - 1;
  const taskType = access.schema.types.get(tm.type)!;

  // The rows: the people asked for, or of the group, or every person the reader sees.
  const personFilter: unknown[] = [];
  if (input.people?.length) personFilter.push({ field: "id", op: "in", value: input.people });
  if (input.group !== undefined && model.group) {
    const groupType = access.schema.types.get(model.person)?.fields.get(model.group)?.def.targets?.[0];
    if (groupType) personFilter.push({ field: model.group, op: "is", value: { type: groupType, id: input.group } });
  }
  const peopleRead = await queryAll(pool, schema, access, model.person, personFilter.length ? { and: personFilter } : undefined, MAX_PEOPLE);
  const personType = schema.types.get(model.person);
  const display = personType?.displayField ?? null;
  const people: WorkPerson[] = peopleRead.records
    .map((r) => {
      const group = model.group ? refIds(r.fields[model.group])[0] : undefined;
      const groupType = model.group ? access.schema.types.get(model.person)?.fields.get(model.group)?.def.targets?.[0] : undefined;
      return { id: r.id, name: String((display ? r.fields[display] : null) ?? `#${r.id}`), group: group !== undefined && groupType ? { type: groupType, id: group } : null };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
  if (!people.length) return { ...computeWorkload(firstMonday, input.weeks, [], [], []), truncated: peopleRead.cut };
  const refs = people.map((p) => ({ type: model.person, id: p.id }));

  // Tasks of those people that overlap the range, and those without dates (unscheduled).
  // Date-times are read in the reader's time zone: their bounds are a day wider than the range in UTC, and the days
  // outside it are clipped when the grid is computed.
  const value = (key: string, day: number, end: boolean) => {
    const f = taskType.fields.get(key)!.def;
    if (f.type === "date") return dateOfDay(day);
    return new Date((day + (end ? 2 : -1)) * DAY).toISOString();
  };
  const assigneesDef = taskType.fields.get(model.tasks.assignees)!.def;
  const assigned = assigneesDef.type === "multi_entity" ? { field: model.tasks.assignees, op: "contains_any", value: refs } : { field: model.tasks.assignees, op: "in", value: refs };
  const s = tm.start;
  const e = tm.end;
  const closed = model.tasks.closed.length && tm.status && taskType.fields.has(tm.status) ? [{ not: { field: tm.status, op: "in", value: model.tasks.closed } }] : [];
  const taskFilter = {
    and: [
      assigned,
      ...closed,
      ...(input.project !== undefined && taskType.projectScoped ? [{ field: "project", op: "is", value: { type: "project", id: input.project } }] : []),
      {
        or: [
          { and: [{ field: s, op: "lte", value: value(s, lastDay, true) }, { field: e, op: "gte", value: value(e, firstMonday, false) }] },
          { and: [{ field: s, op: "is_null" }, { field: e, op: "is_null" }] },
          { and: [{ field: s, op: "is_null" }, { field: e, op: "gte", value: value(e, firstMonday, false) }, { field: e, op: "lte", value: value(e, lastDay, true) }] },
          { and: [{ field: e, op: "is_null" }, { field: s, op: "gte", value: value(s, firstMonday, false) }, { field: s, op: "lte", value: value(s, lastDay, true) }] },
        ],
      },
    ],
  };
  const tasksRead = await queryAll(pool, schema, access, tm.type, taskFilter, MAX_TASKS, timeZone);
  const bidDef = taskType.fields.get(model.tasks.bid);
  const toDays = (v: unknown) => {
    const n = typeof v === "number" ? v : v === null || v === undefined ? null : Number(v);
    if (n === null || Number.isNaN(n)) return null;
    return bidDef?.def.type === "duration" ? n / 3600 / model.hoursPerDay : n;
  };
  const tasks: WorkTask[] = tasksRead.records.map((r) => ({
    id: r.id,
    assignees: refIds(r.fields[model.tasks.assignees]),
    // A bid the reader may not see counts as none.
    bid: bidDef ? toDays(r.fields[model.tasks.bid]) : null,
    start: dayOfValue(r.fields[s], timeZone),
    end: dayOfValue(r.fields[e], timeZone),
  }));

  // Bookings of those people that overlap the range: in the project when one is asked for, and leave.
  let bookings: WorkBooking[] = [];
  let bookingsCut = false;
  const b = model.bookings;
  if (b) {
    const bookingType = access.schema.types.get(b.type)!;
    const isLeave = (r: StoredRecord) => (b.kind ? b.leave.includes(String(r.fields[b.kind] ?? "")) : b.project ? refIds(r.fields[b.project]).length === 0 : false);
    const read = await queryAll(
      pool,
      schema,
      access,
      b.type,
      {
        and: [
          { field: b.person, op: "in", value: refs },
          { field: b.from, op: "lte", value: dateOfDay(lastDay) },
          { field: b.to, op: "gte", value: dateOfDay(firstMonday) },
        ],
      },
      MAX_TASKS,
    );
    bookingsCut = read.cut;
    bookings = read.records
      .filter((r) => {
        if (input.project === undefined || isLeave(r)) return true;
        return b.project ? refIds(r.fields[b.project]).includes(input.project) : bookingType.projectScoped ? r.projectId === input.project : true;
      })
      .map((r) => {
        // An empty percent is the whole day, as without the field.
        const raw = b.percent ? r.fields[b.percent] : null;
        const pct = raw === null || raw === undefined || raw === "" ? 100 : Number(raw);
        const from = dayOfValue(r.fields[b.from], timeZone);
        const to = dayOfValue(r.fields[b.to], timeZone);
        return { person: refIds(r.fields[b.person])[0] ?? 0, leave: isLeave(r), from: from ?? to ?? 0, to: to ?? from ?? -1, share: Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) / 100 : 1 };
      })
      .filter((x) => x.from <= x.to);
  }
  return { ...computeWorkload(firstMonday, input.weeks, people, tasks, bookings), truncated: peopleRead.cut || tasksRead.cut || bookingsCut };
}
