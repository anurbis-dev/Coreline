// The workload grid (ADR-0064): people × weeks from task bids, dates and bookings, read under the reader's
// permissions. `computeWorkload` is the pure part (days in, grid out); `readWorkload` fetches what it needs.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { prepare, queryRecords, QueryError } from "../data/query.ts";
import { fieldValueExpr, linkExpressions } from "../filter/compile.ts";
import type { StoredRecord } from "../data/records.ts";
import type { TasksModel } from "../tasks/model.ts";
import { workloadFor, type WorkloadModel } from "./workload-model.ts";
import { isWorkday, NO_HOLIDAYS, weekday, workdaysBetween, type HolidaySet } from "@coreline/shared";

const DAY = 86_400_000;
export const MAX_WEEKS = 26;
export const MAX_PEOPLE = 500;
/** Tasks read for one grid: five plain values each, so a large project's weeks fit (ADR-0064 amendment). */
export const MAX_TASKS = 200_000;
/** Bookings read for one grid. */
export const MAX_BOOKINGS = 20_000;
/** Tasks listed per cell. */
export const MAX_CELL_TASKS = 50;
const PAGE = 1000;

/** Day numbers are days since 1970-01-01 (a Thursday). The calendar is the studio's, shared with the Gantt (ADR-0071). */
/** The Monday of a day's week. */
export const mondayOf = (day: number) => day - ((weekday(day) + 6) % 7);
export const dayOfDate = (iso: string) => Math.floor(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / DAY);
export const dateOfDay = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);

export interface WorkTask {
  id: number;
  assignees: number[];
  /** Days of work; null when there is no bid. */
  bid: number | null;
  /** How many assignees share the bid, of any type; `assignees` holds the people among them. Default: all of them. */
  shares?: number;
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
 * day, leave taken off the capacity. Tasks without dates or bid are unscheduled. Holidays are not working days: a week's
 * capacity is its working days less leave.
 */
export function computeWorkload(firstMonday: number, weeks: number, people: WorkPerson[], tasks: WorkTask[], bookings: WorkBooking[], holidays: HolidaySet = NO_HOLIDAYS): Omit<WorkloadGrid, "truncated"> {
  const rangeEnd = firstMonday + weeks * 7 - 1;
  // Working days before each day of the range, so a span inside it is counted with two reads, holidays or not.
  const before = new Int32Array(rangeEnd - firstMonday + 2);
  for (let d = firstMonday; d <= rangeEnd; d++) before[d - firstMonday + 1] = before[d - firstMonday]! + (isWorkday(d, holidays) ? 1 : 0);
  const inRange = (from: number, to: number) => before[to - firstMonday + 1]! - before[from - firstMonday]!;
  const weekDays = Array.from({ length: weeks }, (_, w) => inRange(firstMonday + w * 7, firstMonday + w * 7 + 6));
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
        u.days += (t.bid ?? 0) / (t.shares ?? t.assignees.length);
      }
      continue;
    }
    if (t.bid === null || t.bid <= 0) continue;
    const from = Math.min(t.start ?? t.end!, t.end ?? t.start!);
    const to = Math.max(t.start ?? t.end!, t.end ?? t.start!);
    if (to < firstMonday || from > rangeEnd) continue;
    // The bid is spread over all the task's working days (counted, however long the task); in the range, each week
    // takes its share by the working days it holds, counted without walking the days. A task only on days off counts
    // on its days as they are.
    const total = workdaysBetween(from, to, holidays);
    const weekendOnly = total === 0;
    const perDay = t.bid / (weekendOnly ? to - from + 1 : total) / (t.shares ?? t.assignees.length);
    const lo = Math.max(from, firstMonday);
    const hi = Math.min(to, rangeEnd);
    for (let w = Math.floor((lo - firstMonday) / 7); w <= Math.floor((hi - firstMonday) / 7); w++) {
      const ws = Math.max(lo, firstMonday + w * 7);
      const we = Math.min(hi, firstMonday + w * 7 + 6);
      const days = weekendOnly ? we - ws + 1 : inRange(ws, we);
      if (days <= 0) continue;
      const share = perDay * days;
      for (const id of who) {
        const cell = grid[index.get(id)!]![w]!;
        cell.taskDays += share;
        cell.tasks.set(t.id, (cell.tasks.get(t.id) ?? 0) + share);
      }
    }
  }
  for (const b of bookings) {
    const i = index.get(b.person);
    if (i === undefined) continue;
    const lo = Math.max(b.from, firstMonday);
    const hi = Math.min(b.to, rangeEnd);
    for (let w = Math.floor((lo - firstMonday) / 7); lo <= hi && w <= Math.floor((hi - firstMonday) / 7); w++) {
      const days = inRange(Math.max(lo, firstMonday + w * 7), Math.min(hi, firstMonday + w * 7 + 6));
      const cell = grid[i]![w]!;
      if (b.leave) cell.leave += b.share * days;
      else cell.booked += b.share * days;
    }
  }
  return {
    weeks: Array.from({ length: weeks }, (_, w) => dateOfDay(firstMonday + w * 7)),
    people: people.map((p, i) => ({
      ...p,
      unscheduled: { count: unscheduled[i]!.count, days: round(unscheduled[i]!.days) },
      weeks: grid[i]!.map((c, w) => {
        const capacity = Math.max(0, weekDays[w]! - c.leave);
        const used = Math.max(c.taskDays, c.booked);
        const load = capacity > 0 ? used / capacity : used > 0 ? null : 0;
        return {
          capacity: round(capacity),
          taskDays: round(c.taskDays),
          booked: round(c.booked),
          leave: round(c.leave),
          load: load === null ? null : round(load),
          // Over when the work passes what is left after leave, or bookings and leave pass the week.
          over: load === null || load > 1 + 1e-9 || c.booked + c.leave > weekDays[w]! + 1e-9,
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

/**
 * The tasks of a grid as the five values the grid needs (id, assignees, bid, start and end as day numbers), in one
 * statement under the reader's permissions: the same filter and row conditions as /api/query, without reading whole
 * records page by page. A field the reader may not see reads as none; tasks assigned to nobody are not read. With a list
 * of people (a group, or people asked for), only their tasks are read: the assignee ids overlap the people's (an array
 * overlap per row; the filter language's "contains any" of hundreds of people tested each one against every row).
 * Without one (everyone the reader sees), the grid drops other people's shares itself.
 */
async function readTasks(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  input: { type: string; filter: unknown; timeZone: string; assignees: string; bid: string; start: string; end: string; people: number[] | null; personType: string },
  max: number,
): Promise<{ tasks: WorkTask[]; cut: boolean; bidType: string | null }> {
  const { type, where, params } = prepare(schema, { type: input.type, filter: input.filter, timeZone: input.timeZone }, access);
  const visible = access.schema.types.get(input.type)!.fields;
  const def = (key: string) => (visible.has(key) ? (schema.types.get(input.type)?.fields.get(key)?.def ?? null) : null);
  const param = (value: unknown, cast: string) => {
    params.push(value);
    return `$${params.length}::${cast}`;
  };
  // Added only when a date-time needs it: an unused parameter is refused by PostgreSQL.
  let tz: string | null = null;
  const zone = () => (tz ??= param(input.timeZone, "text"));
  const valueOf = (d: NonNullable<ReturnType<typeof def>>) => fieldValueExpr(schema.storage, "t", type.key, d).expr;
  const dayOf = (key: string) => {
    const d = def(key);
    if (!d) return "NULL::int";
    return d.type === "datetime" ? `((${valueOf(d)} AT TIME ZONE ${zone()})::date - DATE '1970-01-01')` : `((${valueOf(d)})::date - DATE '1970-01-01')`;
  };
  const a = def(input.assignees);
  if (!a) return { tasks: [], cut: false, bidType: null };
  const list = valueOf(a);
  // Only links to the person type get a share, but a bid is shared by every assignee (ADR-0064): a link field may
  // also point at other types, with the same ids.
  let typeParam: string | null = null;
  const personType = () => (typeParam ??= param(input.personType, "text"));
  const link = a.type === "multi_entity" ? null : linkExpressions(schema.storage, "t", type.key, a);
  const elements = `jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END)`;
  const personIds = () =>
    link
    ? `CASE WHEN ${link.id} IS NOT NULL AND ${link.type ? `${link.type} = ${personType()}` : "TRUE"} THEN ARRAY[${link.id}] ELSE '{}'::bigint[] END`
    : `ARRAY(SELECT (e->>'id')::bigint FROM ${elements} e WHERE e->>'type' = ${personType()})`;
  const shares = link ? `(CASE WHEN ${link.id} IS NULL THEN 0 ELSE 1 END)` : `(CASE WHEN jsonb_typeof(${list}) = 'array' THEN jsonb_array_length(${list}) ELSE 0 END)`;
  const b = def(input.bid);
  const bid = b ? `(${valueOf(b)})::float8` : "NULL::float8";
  const conds = [...where, `${shares} > 0`];
  // With a list of people: the person ids, matched in SQL. Everyone: the stored list (or the link as one), read in
  // JavaScript; unnesting every row's list in SQL cost as much as the rest of the read.
  const assignees = input.people ? personIds() : link ? `jsonb_build_array(jsonb_build_object('id', ${link.id}, 'type', ${link.type ?? personType()}))` : list;
  const inner = `SELECT t.id, ${assignees} AS a, ${shares} AS n, ${bid} AS b, ${dayOf(input.start)} AS s, ${dayOf(input.end)} AS e
    FROM "${type.table}" t WHERE ${conds.join(" AND ")}`;
  // Ordered by id, so a grid cut at the limit always keeps the same tasks.
  const sql = input.people
    ? `SELECT * FROM (${inner} OFFSET 0) x WHERE x.a && ${param(input.people, "bigint[]")} ORDER BY x.id LIMIT ${max + 1}`
    : `${inner} ORDER BY t.id LIMIT ${max + 1}`;
  const ids = (v: unknown): number[] =>
    !Array.isArray(v)
      ? []
      : input.people
        ? v.map(Number).filter((x) => Number.isInteger(x))
        : v.filter((x) => x && typeof x === "object" && (x as { type?: unknown }).type === input.personType).map((x) => Number((x as { id?: unknown }).id)).filter((x) => Number.isInteger(x));
  // Rows as arrays: tens of thousands of them, and an object per row cost more than the grid's arithmetic.
  const raw = (await pool.query({ text: sql, values: params, rowMode: "array" })).rows as Array<[string, unknown, number, number | null, number | null, number | null]>;
  const tasks: WorkTask[] = [];
  for (let k = 0; k < Math.min(raw.length, max); k++) {
    const [id, as, n, bd, st, en] = raw[k]!;
    tasks.push({
      id: Number(id),
      assignees: ids(as),
      shares: Number(n),
      bid: bd === null ? null : Number(bd),
      start: st === null ? null : Number(st),
      end: en === null ? null : Number(en),
    });
  }
  return { tasks, cut: raw.length > max, bidType: b?.type ?? null };
}

/** Reads the grid (ADR-0064) under the reader's permissions. */
export async function readWorkload(pool: pg.Pool, schema: LoadedSchema, access: Access, all: { model: WorkloadModel | null; tasks: TasksModel | null; holidays?: HolidaySet }, input: WorkloadInput): Promise<WorkloadGrid> {
  const model = workloadFor(all.model, all.tasks, access);
  const tm = all.tasks;
  if (!model || !tm?.start || !tm.end) throw new QueryError("the workload is off: workload.model and tasks.model with start and end are needed, and visible to you");
  if (!Number.isInteger(input.weeks) || input.weeks < 1 || input.weeks > MAX_WEEKS) throw new QueryError(`weeks must be 1..${MAX_WEEKS}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.from) || Number.isNaN(dayOfDate(input.from))) throw new QueryError("from must be a date (YYYY-MM-DD)");
  const timeZone = input.timeZone ?? "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new QueryError(`unknown time zone "${timeZone}"`);
  }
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
  if (!people.length) return { ...computeWorkload(firstMonday, input.weeks, [], [], [], all.holidays), truncated: peopleRead.cut };
  const refs = people.map((p) => ({ type: model.person, id: p.id }));
  // Every person the reader sees is a row: no need to narrow the tasks to them in SQL.
  const everyone = !input.people?.length && input.group === undefined && !peopleRead.cut;

  // Tasks of those people that overlap the range, and those without dates (unscheduled).
  // Date-times are read in the reader's time zone: their bounds are a day wider than the range in UTC, and the days
  // outside it are clipped when the grid is computed.
  const value = (key: string, day: number, end: boolean) => {
    const f = taskType.fields.get(key)!.def;
    if (f.type === "date") return dateOfDay(day);
    return new Date((day + (end ? 2 : -1)) * DAY).toISOString();
  };
  const s = tm.start;
  const e = tm.end;
  const closed = model.tasks.closed.length && tm.status && taskType.fields.has(tm.status) ? [{ not: { field: tm.status, op: "in", value: model.tasks.closed } }] : [];
  const taskFilter = {
    and: [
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
  const read = await readTasks(pool, schema, access, { type: tm.type, filter: taskFilter, timeZone, assignees: model.tasks.assignees, bid: model.tasks.bid, start: s, end: e, people: everyone ? null : people.map((p) => p.id), personType: model.person }, MAX_TASKS);
  // Days of work: a number field holds days, a duration field seconds.
  const tasks: WorkTask[] = read.tasks.map((t) => ({ ...t, bid: t.bid === null ? null : read.bidType === "duration" ? t.bid / 3600 / model.hoursPerDay : t.bid }));
  const tasksRead = { cut: read.cut };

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
      MAX_BOOKINGS,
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
  return { ...computeWorkload(firstMonday, input.weeks, people, tasks, bookings, all.holidays), truncated: peopleRead.cut || tasksRead.cut || bookingsCut };
}
