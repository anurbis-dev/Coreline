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
/** Tasks listed by one cell read (ADR-0064 amendment of 2026-12-22). */
export const MAX_CELL_TASKS = 500;
const PAGE = 1000;
/** Up to this many people, their tasks are found through the assignee index. */
const FEW_PEOPLE = 50;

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
  /** Tasks with work in the week. */
  count: number;
}

/** A cell with the tasks behind it, as `POST /api/workload/cell` gives it. */
export interface WorkCellDetail extends WorkCell {
  tasks: { id: number; days: number }[];
}

export interface WorkloadGrid {
  weeks: string[];
  people: Array<WorkPerson & { unscheduled: { count: number; days: number }; weeks: WorkCell[] }>;
  truncated: boolean;
}

const round = (n: number) => Math.round(n * 100) / 100;
/**
 * Task days are summed as whole millionths of a day: the database hands tasks over in no fixed order, and floating
 * sums in another order could round a cell to another hundredth from one read to the next.
 */
const MICRO = 1e6;
const micro = (days: number) => Math.round(days * MICRO);

type GridOut<C> = { weeks: string[]; people: Array<WorkPerson & { unscheduled: { count: number; days: number }; weeks: C[] }> };

/**
 * The grid for weeks starting at `firstMonday`, summed task by task as they are read: each task's bid spread evenly
 * over the working days from its start to its end and shared between its assignees (one date: that day), bookings
 * counted at their share of each working day, leave taken off the capacity. Tasks without dates or bid are
 * unscheduled. Holidays are not working days: a week's capacity is its working days less leave. Cells hold sums and a
 * task count; with `detail`, each also lists its tasks (ADR-0064 amendment of 2026-12-22: the grid leaves them to the
 * cell read). Nothing is kept per task, so tasks need no objects.
 */
export class WorkloadSum {
  readonly rangeEnd: number;
  private readonly index: Map<number, number>;
  private readonly taskDays: Float64Array;
  private readonly booked: Float64Array;
  private readonly leave: Float64Array;
  private readonly count: Uint32Array;
  private readonly lists: Array<Map<number, number>> | null;
  private readonly unscheduled: { count: number; days: number }[];
  private readonly rows: number[] = [];
  private readonly holidays: HolidaySet;
  /** Working days before each day of the range, so a span inside it is counted with two reads, holidays or not. */
  private readonly before: Int32Array;
  /** Working days of each week. */
  private readonly weekDays: number[];

  readonly firstMonday: number;
  readonly weeks: number;
  readonly people: WorkPerson[];

  constructor(firstMonday: number, weeks: number, people: WorkPerson[], detail = false, holidays: HolidaySet = NO_HOLIDAYS) {
    this.firstMonday = firstMonday;
    this.weeks = weeks;
    this.people = people;
    this.holidays = holidays;
    this.rangeEnd = firstMonday + weeks * 7 - 1;
    this.before = new Int32Array(this.rangeEnd - firstMonday + 2);
    for (let d = firstMonday; d <= this.rangeEnd; d++) this.before[d - firstMonday + 1] = this.before[d - firstMonday]! + (isWorkday(d, holidays) ? 1 : 0);
    this.weekDays = Array.from({ length: weeks }, (_, w) => this.inRange(firstMonday + w * 7, firstMonday + w * 7 + 6));
    this.index = new Map(people.map((p, i) => [p.id, i]));
    // Flat arrays, a slot per person and week: tens of thousands of tasks add into them.
    const size = people.length * weeks;
    this.taskDays = new Float64Array(size);
    this.booked = new Float64Array(size);
    this.leave = new Float64Array(size);
    this.count = new Uint32Array(size);
    this.lists = detail ? Array.from({ length: size }, () => new Map()) : null;
    this.unscheduled = people.map(() => ({ count: 0, days: 0 }));
  }

  /** Working days from `from` to `to`, both in the range. */
  private inRange(from: number, to: number): number {
    return this.before[to - this.firstMonday + 1]! - this.before[from - this.firstMonday]!;
  }

  /** Adds a task. `assignees` is not kept, so a caller may reuse the array. `shares`: how many share the bid. */
  task(id: number, assignees: readonly number[], shares: number, bid: number | null, start: number | null, end: number | null): void {
    const { rows, index, firstMonday, rangeEnd, weeks } = this;
    rows.length = 0;
    for (const a of assignees) {
      const i = index.get(a);
      if (i !== undefined) rows.push(i);
    }
    if (!rows.length) return;
    // Without dates: unscheduled, whatever the week shown. With dates but no bid: no load to place.
    if (start === null && end === null) {
      for (const i of rows) {
        const u = this.unscheduled[i]!;
        u.count++;
        u.days += micro((bid ?? 0) / shares);
      }
      return;
    }
    if (bid === null || bid <= 0) return;
    const from = Math.min(start ?? end!, end ?? start!);
    const to = Math.max(start ?? end!, end ?? start!);
    if (to < firstMonday || from > rangeEnd) return;
    // The bid is spread over all the task's working days (counted, however long the task); in the range, each week
    // takes its share by the working days it holds, counted without walking the days. A task only on days off counts
    // on its days as they are.
    const total = workdaysBetween(from, to, this.holidays);
    const weekendOnly = total === 0;
    const perDay = bid / (weekendOnly ? to - from + 1 : total) / shares;
    const lo = Math.max(from, firstMonday);
    const hi = Math.min(to, rangeEnd);
    for (let w = Math.floor((lo - firstMonday) / 7); w <= Math.floor((hi - firstMonday) / 7); w++) {
      const ws = Math.max(lo, firstMonday + w * 7);
      const we = Math.min(hi, firstMonday + w * 7 + 6);
      const days = weekendOnly ? we - ws + 1 : this.inRange(ws, we);
      if (days <= 0) continue;
      const share = micro(perDay * days);
      for (const i of rows) {
        const k = i * weeks + w;
        this.taskDays[k]! += share;
        this.count[k]!++;
        if (this.lists) this.lists[k]!.set(id, (this.lists[k]!.get(id) ?? 0) + share);
      }
    }
  }

  /** Adds `count` tasks without dates, assigned alike, whose bids sum to `bids` (null: none has one). */
  undated(assignees: readonly number[], shares: number, count: number, bids: number | null): void {
    for (const a of assignees) {
      const i = this.index.get(a);
      if (i === undefined) continue;
      const u = this.unscheduled[i]!;
      u.count += count;
      u.days += micro((bids ?? 0) / shares);
    }
  }

  booking(b: WorkBooking): void {
    const { firstMonday, rangeEnd, weeks } = this;
    const i = this.index.get(b.person);
    if (i === undefined) return;
    const lo = Math.max(b.from, firstMonday);
    const hi = Math.min(b.to, rangeEnd);
    for (let w = Math.floor((lo - firstMonday) / 7); lo <= hi && w <= Math.floor((hi - firstMonday) / 7); w++) {
      const days = this.inRange(Math.max(lo, firstMonday + w * 7), Math.min(hi, firstMonday + w * 7 + 6));
      if (b.leave) this.leave[i * weeks + w]! += b.share * days;
      else this.booked[i * weeks + w]! += b.share * days;
    }
  }

  private cell(k: number): WorkCell {
    const taskDays = this.taskDays[k]! / MICRO;
    const booked = this.booked[k]!;
    const leave = this.leave[k]!;
    const weekDays = this.weekDays[k % this.weeks]!;
    const capacity = Math.max(0, weekDays - leave);
    const used = Math.max(taskDays, booked);
    const load = capacity > 0 ? used / capacity : used > 0 ? null : 0;
    return {
      capacity: round(capacity),
      taskDays: round(taskDays),
      booked: round(booked),
      leave: round(leave),
      load: load === null ? null : round(load),
      // Over when the work passes what is left after leave, or bookings and leave pass the week.
      over: load === null || load > 1 + 1e-9 || booked + leave > weekDays + 1e-9,
      count: this.lists ? this.lists[k]!.size : this.count[k]!,
    };
  }

  private out<C>(cell: (k: number) => C): GridOut<C> {
    const { weeks, firstMonday } = this;
    return {
      weeks: Array.from({ length: weeks }, (_, w) => dateOfDay(firstMonday + w * 7)),
      people: this.people.map((p, i) => ({
        ...p,
        unscheduled: { count: this.unscheduled[i]!.count, days: round(this.unscheduled[i]!.days / MICRO) },
        weeks: Array.from({ length: weeks }, (_, w) => cell(i * weeks + w)),
      })),
    };
  }

  /** The grid: sums per cell. */
  result(): GridOut<WorkCell> {
    return this.out((k) => this.cell(k));
  }

  /** The grid with each cell's tasks, most days first; only with `detail`. */
  detailed(): GridOut<WorkCellDetail> {
    const lists = this.lists;
    if (!lists) throw new Error("detailed() needs a WorkloadSum made with detail");
    return this.out((k) => ({
      ...this.cell(k),
      tasks: [...lists[k]!].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([id, days]) => ({ id, days: round(days / MICRO) })),
    }));
  }
}

/** The grid from tasks and bookings at hand (the pure form of `WorkloadSum`). */
export function computeWorkload(firstMonday: number, weeks: number, people: WorkPerson[], tasks: WorkTask[], bookings: WorkBooking[], holidays?: HolidaySet): GridOut<WorkCell>;
export function computeWorkload(firstMonday: number, weeks: number, people: WorkPerson[], tasks: WorkTask[], bookings: WorkBooking[], holidays: HolidaySet | undefined, options: { detail: true }): GridOut<WorkCellDetail>;
export function computeWorkload(firstMonday: number, weeks: number, people: WorkPerson[], tasks: WorkTask[], bookings: WorkBooking[], holidays: HolidaySet = NO_HOLIDAYS, options?: { detail: true }) {
  const sum = new WorkloadSum(firstMonday, weeks, people, options?.detail === true, holidays);
  for (const t of tasks) sum.task(t.id, t.assignees, t.shares ?? t.assignees.length, t.bid, t.start, t.end);
  for (const b of bookings) sum.booking(b);
  return options?.detail ? sum.detailed() : sum.result();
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
 * The tasks of a grid as the values the grid needs (assignee ids, how many share the bid, bid, start and end as day
 * numbers; the id too with `ids`), in one statement under the reader's permissions: the same filter and row conditions
 * as /api/query, without reading whole records. A field the reader may not see reads as none; tasks assigned to nobody
 * are not read. With a list of people (a group, or people asked for), only their tasks are read: the assignee ids
 * overlap the people's (an array overlap per row; the filter language's "contains any" of hundreds of people tested
 * each one against every row). Without one (everyone the reader sees), the grid drops other people's shares itself.
 *
 * The tasks come back as one text, a line per task, aggregated in parallel by PostgreSQL (ADR-0064 amendment of
 * 2026-12-22): tens of thousands of rows cost more to send and parse row by row than the grid's arithmetic. Assignees
 * are a single id when the list holds one (most tasks), and the stored list as JSON otherwise.
 */
export async function readTasks(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  input: { type: string; filter: unknown; timeZone: string; assignees: string; bid: string; start: string; end: string; people: number[] | null; personType: string; ids?: boolean; hoursPerDay: number },
  max: number,
  sum: WorkloadSum,
): Promise<{ cut: boolean }> {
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
  if (!a) return { cut: false };
  const list = valueOf(a);
  // Only links to the person type get a share, but a bid is shared by every assignee (ADR-0064): a link field may
  // also point at other types, with the same ids.
  let typeParam: string | null = null;
  const personType = () => (typeParam ??= param(input.personType, "text"));
  const link = a.type === "multi_entity" ? null : linkExpressions(schema.storage, "t", type.key, a);
  const elements = `jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END)`;
  const isPerson = link ? (link.type ? `${link.type} = ${personType()}` : "TRUE") : "";
  const personIds = () =>
    link
      ? `CASE WHEN ${link.id} IS NOT NULL AND ${isPerson} THEN ARRAY[${link.id}] ELSE '{}'::bigint[] END`
      : `ARRAY(SELECT (e->>'id')::bigint FROM ${elements} e WHERE e->>'type' = ${personType()})`;
  const shares = link ? `(CASE WHEN ${link.id} IS NULL THEN 0 ELSE 1 END)` : `(CASE WHEN jsonb_typeof(${list}) = 'array' THEN jsonb_array_length(${list}) ELSE 0 END)`;
  const b = def(input.bid);
  // As stored (numeric): its text needs no float conversion.
  const bid = b ? `(${valueOf(b)})::numeric` : "NULL::numeric";
  const conds = [...where, `${shares} > 0`];
  const peopleParam = input.people ? param(input.people, "bigint[]") : null;
  // A few people (a cell, the board's columns, a small group): their tasks found through the assignee index first,
  // a containment test per person on a list (GIN), the column compared on a link (B-tree).
  if (input.people && input.people.length <= FEW_PEOPLE) {
    conds.push(
      link
        ? `${link.id} = ANY(${peopleParam})`
        : `(${input.people.map((id) => `${list} @> ${param(JSON.stringify([{ type: input.personType, id }]), "jsonb")}`).join(" OR ") || "FALSE"})`,
    );
  }
  // With a list of people: the person ids, matched in SQL. Everyone: a lone person's id as it is stored, or the stored
  // list, read in JavaScript; unnesting every row's list in SQL cost as much as the rest of the read.
  const assignees = input.people
    ? personIds()
    : link
      ? `CASE WHEN ${isPerson} THEN ${link.id} END`
      : `CASE WHEN ${shares} = 1 THEN CASE WHEN ${list}->0->>'type' = ${personType()} THEN ${list}->0->>'id' END ELSE ${list}::text END`;
  const start = dayOf(input.start);
  const end = dayOf(input.end);
  const inner = (extra: string | null) => `SELECT t.id, ${assignees} AS a, ${shares} AS n, ${bid} AS b, ${start} AS s, ${end} AS e
    FROM "${type.table}" t WHERE ${[...conds, ...(extra ? [extra] : [])].join(" AND ")}`;
  const ids = input.people ? "array_to_string(x.a, ',')" : "x.a";
  // A line per task: [id] n bid start end assignees (empty for none, ids joined by commas, or a JSON list). Days count
  // from the grid's first Monday, so they are short.
  const fm = sum.firstMonday;
  const line = `concat(${input.ids ? "x.id, ' ', " : ""}x.n, ' ', x.b, ' ', x.s - ${fm}, ' ', x.e - ${fm}, ' ', ${ids})`;
  const from = (extra: string | null) => `(${inner(extra)}${input.people ? " OFFSET 0" : ""}) x${peopleParam ? ` WHERE x.a && ${peopleParam}` : ""}`;
  const run = async (text: string) => (await pool.query({ text, values: params, rowMode: "array" })).rows[0] as [string | null, string];
  const scale = b?.type === "duration" ? 1 / 3600 / input.hoursPerDay : 1;
  const parse = (text: string | null) =>
    parseTaskLines(text ?? "", input.ids === true, input.personType, scale, (id, as, n, bd, st, en) => sum.task(id, as, n, bd, st === null ? null : st + fm, en === null ? null : en + fm));
  if (!input.ids) {
    // The grid: tasks without dates only count per person, so they come summed by assignee list, as lines of the same
    // form (the count where the id goes, the bids' sum as the bid). Both statements run side by side.
    const [dated, undated] = await Promise.all([
      run(`SELECT string_agg(${line}, E'\\n'), count(*) FROM ${from(`(${start} IS NOT NULL OR ${end} IS NOT NULL)`)}`),
      run(`SELECT string_agg(concat(x.c, ' ', x.n, ' ', x.b, '   ', ${ids}), E'\\n'), sum(x.c) FROM (SELECT x.a, x.n, count(*) AS c, sum(x.b) AS b FROM ${from(`${start} IS NULL AND ${end} IS NULL`)} GROUP BY x.a, x.n) x`),
    ]);
    if (Number(dated[1]) + Number(undated[1] ?? 0) <= max) {
      parse(dated[0]);
      parseTaskLines(undated[0] ?? "", true, input.personType, scale, (count, as, n, bd) => sum.undated(as, n, count, bd));
      return { cut: false };
    }
  } else {
    const row = await run(`SELECT string_agg(${line}, E'\\n'), count(*) FROM ${from(null)}`);
    if (Number(row[1]) <= max) {
      parse(row[0]);
      return { cut: false };
    }
  }
  // More than the limit: the first tasks by id, one by one, so a cut grid always keeps the same ones.
  parse(
    (
      await run(
        peopleParam
          ? `SELECT string_agg(${line}, E'\\n') FROM (SELECT * FROM (${inner(null)} OFFSET 0) x WHERE x.a && ${peopleParam} ORDER BY x.id LIMIT ${max}) x`
          : `SELECT string_agg(${line}, E'\\n') FROM (${inner(null)} ORDER BY t.id LIMIT ${max}) x`,
      )
    )[0],
  );
  return { cut: true };
}

/**
 * The lines of `readTasks`, scanned character by character and handed over one by one, with bids times `bidScale`: a
 * split, a slice and an object per task cost as much as the statement (ADR-0064 amendment of 2026-12-22). The
 * assignee array is reused from task to task. Exported for its tests.
 */
export function parseTaskLines(
  text: string,
  withIds: boolean,
  personType: string,
  bidScale: number,
  visit: (id: number, assignees: number[], shares: number, bid: number | null, start: number | null, end: number | null) => void,
): void {
  const assignees: number[] = [];
  const len = text.length;
  let pos = 0;
  // An integer up to the next space (or the line's end); null when empty.
  const int = (): number | null => {
    let c = text.charCodeAt(pos);
    if (c === 32) {
      pos++;
      return null;
    }
    let sign = 1;
    if (c === 45) {
      sign = -1;
      c = text.charCodeAt(++pos);
    }
    let v = 0;
    while (c >= 48 && c <= 57) {
      v = v * 10 + (c - 48);
      c = text.charCodeAt(++pos);
    }
    pos++;
    return sign * v;
  };
  while (pos < len) {
    const id = withIds ? int()! : 0;
    const n = int()!;
    // The bid is a float: read as text up to the space.
    let bid: number | null = null;
    if (text.charCodeAt(pos) === 32) pos++;
    else {
      const sp = text.indexOf(" ", pos);
      bid = Number(text.slice(pos, sp)) * bidScale;
      pos = sp + 1;
    }
    const start = int();
    const end = int();
    assignees.length = 0;
    const c = text.charCodeAt(pos);
    if (c === 91 /* [ */) {
      // A JSON list holds no newline (JSONB writes it as \n), so the line ends at the next one.
      let next = text.indexOf("\n", pos);
      if (next === -1) next = len;
      for (const x of JSON.parse(text.slice(pos, next)) as unknown[]) {
        if (x && typeof x === "object" && (x as { type?: unknown }).type === personType) {
          const v = Number((x as { id?: unknown }).id);
          if (Number.isInteger(v)) assignees.push(v);
        }
      }
      pos = next + 1;
    } else {
      // Ids joined by commas, or none: digits until the line's end.
      let v = 0;
      let digits = false;
      for (;;) {
        const d = pos < len ? text.charCodeAt(pos) : 10;
        pos++;
        if (d >= 48 && d <= 57) {
          v = v * 10 + (d - 48);
          digits = true;
        } else {
          if (digits) assignees.push(v);
          v = 0;
          digits = false;
          if (d === 10) break;
        }
      }
    }
    visit(id, assignees, n, bid, start, end);
  }
}

interface Parts {
  /** The grid summed from the people's tasks and bookings. */
  sum: WorkloadSum;
  /** The bookings as read (cell reads list them). */
  bookingRecords: StoredRecord[];
  truncated: boolean;
}

/**
 * The grid read under the reader's permissions: its people, their tasks and bookings, summed as they come. `detail`
 * keeps each cell's tasks (a cell read).
 */
async function readParts(pool: pg.Pool, schema: LoadedSchema, access: Access, all: { model: WorkloadModel | null; tasks: TasksModel | null; holidays?: HolidaySet }, input: WorkloadInput, detail = false): Promise<Parts> {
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
  const sum = new WorkloadSum(firstMonday, input.weeks, people, detail, all.holidays);
  if (!people.length) return { sum, bookingRecords: [], truncated: peopleRead.cut };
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
  // Tasks and bookings are read side by side: the bookings' read costs less than the tasks', and is hidden by it.
  const [read, booked] = await Promise.all([
    readTasks(pool, schema, access, { type: tm.type, filter: taskFilter, timeZone, assignees: model.tasks.assignees, bid: model.tasks.bid, start: s, end: e, people: everyone ? null : people.map((p) => p.id), personType: model.person, ids: detail, hoursPerDay: model.hoursPerDay }, MAX_TASKS, sum),
    readBookings(pool, schema, access, model, { refs, firstMonday, lastDay, project: input.project, timeZone }),
  ]);
  for (const b of booked.bookings) sum.booking(b);
  return { sum, bookingRecords: booked.records, truncated: peopleRead.cut || read.cut || booked.cut };
}

/** Bookings of some people that overlap a range: in the project when one is asked for, and leave. */
async function readBookings(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  model: WorkloadModel,
  o: { refs: { type: string; id: number }[]; firstMonday: number; lastDay: number; project: number | undefined; timeZone: string },
): Promise<{ bookings: WorkBooking[]; records: StoredRecord[]; cut: boolean }> {
  const b = model.bookings;
  if (!b) return { bookings: [], records: [], cut: false };
  const { refs, firstMonday, lastDay, project, timeZone } = o;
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
  const records = read.records.filter((r) => {
    if (project === undefined || isLeave(r)) return true;
    return b.project ? refIds(r.fields[b.project]).includes(project) : bookingType.projectScoped ? r.projectId === project : true;
  });
  const bookings = records
    .map((r) => {
      // An empty percent is the whole day, as without the field.
      const raw = b.percent ? r.fields[b.percent] : null;
      const pct = raw === null || raw === undefined || raw === "" ? 100 : Number(raw);
      const from = dayOfValue(r.fields[b.from], timeZone);
      const to = dayOfValue(r.fields[b.to], timeZone);
      return { person: refIds(r.fields[b.person])[0] ?? 0, leave: isLeave(r), from: from ?? to ?? 0, to: to ?? from ?? -1, share: Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) / 100 : 1 };
    })
    .filter((x) => x.from <= x.to);
  return { bookings, records, cut: read.cut };
}

/** Reads the grid (ADR-0064) under the reader's permissions: sums per cell, without the tasks behind them. */
export async function readWorkload(pool: pg.Pool, schema: LoadedSchema, access: Access, all: { model: WorkloadModel | null; tasks: TasksModel | null; holidays?: HolidaySet }, input: WorkloadInput): Promise<WorkloadGrid> {
  const parts = await readParts(pool, schema, access, all, input);
  return { ...parts.sum.result(), truncated: parts.truncated };
}

/**
 * Tasks' names (their display field, else the task model's name field) and projects, under the reader's permissions:
 * a task the reader cannot see is left out, and a name field they cannot see reads as null. One statement by id, not
 * /api/query's paged read in its sort order.
 */
async function readNames(pool: pg.Pool, schema: LoadedSchema, access: Access, tm: TasksModel, ids: number[]): Promise<Map<number, { name: string | null; projectId: number | null }>> {
  const out = new Map<number, { name: string | null; projectId: number | null }>();
  if (!ids.length) return out;
  const { type, where, params } = prepare(schema, { type: tm.type, filter: { field: "id", op: "in", value: ids } }, access);
  const key = schema.types.get(tm.type)?.displayField ?? tm.name;
  const def = key && access.schema.types.get(tm.type)?.fields.has(key) ? schema.types.get(tm.type)?.fields.get(key)?.def : undefined;
  const name = def && schema.storage.field(type.key, def).kind !== "query" ? `(${fieldValueExpr(schema.storage, "t", type.key, def).expr})::text` : "NULL::text";
  const res = await pool.query({ text: `SELECT t.id, t.project_id, ${name} FROM "${type.table}" t WHERE ${where.join(" AND ")}`, values: params, rowMode: "array" });
  for (const [id, project, n] of res.rows as Array<[string, string | null, string | null]>) out.set(Number(id), { name: n, projectId: project === null ? null : Number(project) });
  return out;
}

export interface WorkloadCellInput {
  /** A day of the week; the cell is its Monday's week. */
  week: string;
  person: number;
  project?: number;
  timeZone?: string;
}

export interface WorkloadCell {
  week: string;
  person: WorkPerson;
  cell: WorkCell;
  /** The tasks behind the cell, most days first, at most `MAX_CELL_TASKS`; `name` is null when the reader cannot see it. */
  tasks: Array<{ id: number; name: string | null; projectId: number | null; days: number }>;
  /** Tasks left out past the limit. */
  more: number;
  /** The person's bookings that week (leave included), as records the reader may see. */
  bookings: StoredRecord[];
  truncated: boolean;
}

/**
 * One cell of the grid with the tasks behind it (ADR-0064 amendment of 2026-12-22), read when the cell is opened: the
 * same rules and permissions as the grid, for one person and one week, so its sums match the grid's cell. Null when
 * the reader cannot see the person.
 */
export async function readWorkloadCell(pool: pg.Pool, schema: LoadedSchema, access: Access, all: { model: WorkloadModel | null; tasks: TasksModel | null; holidays?: HolidaySet }, input: WorkloadCellInput): Promise<WorkloadCell | null> {
  const parts = await readParts(pool, schema, access, all, { from: input.week, weeks: 1, people: [input.person], ...(input.project !== undefined ? { project: input.project } : {}), ...(input.timeZone ? { timeZone: input.timeZone } : {}) }, true);
  const person = parts.sum.people[0];
  if (!person) return null;
  const grid = parts.sum.detailed();
  const firstMonday = parts.sum.firstMonday;
  const { tasks: listed, ...cell } = grid.people[0]!.weeks[0]!;
  const shown = listed.slice(0, MAX_CELL_TASKS);
  const names = await readNames(pool, schema, access, all.tasks!, shown.map((x) => x.id));
  return {
    week: grid.weeks[0]!,
    person,
    cell,
    tasks: shown.map((x) => ({ id: x.id, name: names.get(x.id)?.name ?? null, projectId: names.get(x.id)?.projectId ?? null, days: x.days })),
    more: listed.length - shown.length,
    bookings: parts.bookingRecords.filter((r) => {
      const from = dayOfValue(r.fields[all.model?.bookings?.from ?? ""], input.timeZone ?? "UTC");
      const to = dayOfValue(r.fields[all.model?.bookings?.to ?? ""], input.timeZone ?? "UTC");
      return (from ?? to ?? 0) <= firstMonday + 6 && (to ?? from ?? -1) >= firstMonday;
    }),
    truncated: parts.truncated,
  };
}
