// Rates (ADR-0088): an internal cost rate and an optional bill rate per record (a person, a department, a step), with
// history by effective date. A system table guarded by the finance ability; every change writes a `_rate` event in
// the same transaction (rule 2). `_rate` events reach no reader but administrators through the journal.

import type pg from "pg";
import { isEntityRef, rateUnits, type EntityRef } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { prepare } from "../data/query.ts";

export const RATE_EVENT = "_rate";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class RateError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Rate {
  id: number;
  subject: EntityRef;
  effectiveFrom: string;
  unit: "hour" | "day";
  /** Decimal text with four digits after the point, as stored. */
  cost: string;
  bill: string | null;
  note: string;
  updatedBy: number | null;
  updatedAt: string;
}

export interface RateInput {
  subject: EntityRef;
  effectiveFrom: string;
  unit?: "hour" | "day";
  cost: string | number;
  bill?: string | number | null;
  note?: string;
}

/** Finance holders and administrators only; others get 403 without learning anything about rates. */
export function requireFinance(access: Access): void {
  if (!access.finance) throw new RateError(403, "rates need the finance ability");
}

function row(r: Record<string, unknown>): Rate {
  return {
    id: Number(r.id),
    subject: { type: r.subject_type as string, id: Number(r.subject_id) },
    effectiveFrom: r.effective_from as string,
    unit: r.unit as "hour" | "day",
    cost: r.cost as string,
    bill: (r.bill as string | null) ?? null,
    note: r.note as string,
    updatedBy: r.updated_by === null ? null : Number(r.updated_by),
    updatedAt: new Date(r.updated_at as string | Date).toISOString(),
  };
}

const COLUMNS = "id, subject_type, subject_id, to_char(effective_from, 'YYYY-MM-DD') AS effective_from, unit, cost::text AS cost, bill::text AS bill, note, updated_by, updated_at";

/** The subjects among these that the reader may see (rule 3: a rate does not reveal a hidden record), as "type:id". */
async function visibleSubjects(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, access: Access, refs: EntityRef[]): Promise<Set<string>> {
  const out = new Set<string>();
  const byType = new Map<string, number[]>();
  for (const r of refs) byType.set(r.type, [...(byType.get(r.type) ?? []), r.id]);
  for (const [type, ids] of byType) {
    if (!access.schema.types.has(type)) continue;
    const p = prepare(schema, { type, filter: { field: "id", op: "in", value: [...new Set(ids)] } }, access);
    const r = await db.query(`SELECT t.id FROM "${p.type.table}" t WHERE ${p.where.join(" AND ")}`, p.params);
    for (const row of r.rows) out.add(`${type}:${row.id}`);
  }
  return out;
}

/** Rates, newest first per subject; one subject's history with `subject`, else every subject's rows. Only subjects the reader may see. */
export async function listRates(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, access: Access, options: { subject?: EntityRef; current?: boolean; on?: string } = {}): Promise<Rate[]> {
  requireFinance(access);
  const on = options.on ?? new Date().toISOString().slice(0, 10);
  if (options.on !== undefined && !DATE_RE.test(options.on)) throw new RateError(400, "on must be a date YYYY-MM-DD");
  const where: string[] = [];
  const params: unknown[] = [];
  if (options.subject) {
    params.push(options.subject.type, options.subject.id);
    where.push(`subject_type = $${params.length - 1} AND subject_id = $${params.length}`);
  }
  if (options.current) {
    // The rate that holds on the date, one per subject.
    params.push(on);
    const sql = `SELECT DISTINCT ON (subject_type, subject_id) ${COLUMNS} FROM rates WHERE effective_from <= $${params.length}::date${where.length ? ` AND ${where.join(" AND ")}` : ""}
                 ORDER BY subject_type, subject_id, effective_from DESC`;
    return seen(db, schema, access, (await db.query(sql, params)).rows.map(row));
  }
  const sql = `SELECT ${COLUMNS} FROM rates${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY subject_type, subject_id, effective_from DESC LIMIT 10000`;
  return seen(db, schema, access, (await db.query(sql, params)).rows.map(row));
}

async function seen(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, access: Access, rates: Rate[]): Promise<Rate[]> {
  const visible = await visibleSubjects(db, schema, access, rates.map((r) => r.subject));
  return rates.filter((r) => visible.has(`${r.subject.type}:${r.subject.id}`));
}

function amount(v: unknown, what: string): string {
  if (typeof v !== "string" && typeof v !== "number") throw new RateError(400, `${what} must be an amount`);
  const units = rateUnits(v);
  if (units === null || units < 0n) throw new RateError(400, `${what} must be an amount of 0 or more with at most 4 decimals`);
  const s = units.toString().padStart(5, "0");
  return `${s.slice(0, -4)}.${s.slice(-4)}`;
}

/** Checks an input and returns what to store. */
async function checked(db: pg.ClientBase, schema: LoadedSchema, access: Access, input: RateInput): Promise<{ subject: EntityRef; effectiveFrom: string; unit: "hour" | "day"; cost: string; bill: string | null; note: string }> {
  if (!isEntityRef(input.subject)) throw new RateError(400, "subject must be a record { type, id }");
  if (!access.schema.types.has(input.subject.type)) throw new RateError(400, `unknown entity type "${input.subject.type}"`);
  if (!(await visibleSubjects(db, schema, access, [input.subject])).size) throw new RateError(400, `${input.subject.type} ${input.subject.id} does not exist`);
  if (typeof input.effectiveFrom !== "string" || !DATE_RE.test(input.effectiveFrom) || Number.isNaN(Date.parse(`${input.effectiveFrom}T00:00:00Z`)))
    throw new RateError(400, "effectiveFrom must be a date YYYY-MM-DD");
  const unit = input.unit ?? "hour";
  if (unit !== "hour" && unit !== "day") throw new RateError(400, 'unit must be "hour" or "day"');
  const note = input.note ?? "";
  if (typeof note !== "string" || note.length > 500) throw new RateError(400, "note must be text of at most 500 characters");
  return {
    subject: { type: input.subject.type, id: input.subject.id },
    effectiveFrom: input.effectiveFrom,
    unit,
    cost: amount(input.cost, "cost"),
    bill: input.bill === undefined || input.bill === null ? null : amount(input.bill, "bill"),
    note,
  };
}

/** What a `_rate` event records of a rate. */
function snapshot(r: Rate): Record<string, unknown> {
  return { subject: r.subject, effectiveFrom: r.effectiveFrom, unit: r.unit, cost: r.cost, bill: r.bill, note: r.note };
}

/**
 * Sets the subject's rate from a date: a new row, or the row already starting on that date changed. Journaled as a
 * `_rate` event; the cost follower recomputes the logs it affects.
 */
export async function setRate(pool: pg.Pool, schema: LoadedSchema, access: Access, input: RateInput): Promise<Rate> {
  requireFinance(access);
  return inTransaction(pool, async (c) => {
    const v = await checked(c, schema, access, input);
    const before = await c.query(`SELECT ${COLUMNS} FROM rates WHERE subject_type = $1 AND subject_id = $2 AND effective_from = $3 FOR UPDATE`, [v.subject.type, v.subject.id, v.effectiveFrom]);
    const saved = await c.query(
      `INSERT INTO rates (subject_type, subject_id, effective_from, unit, cost, bill, note, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (subject_type, subject_id, effective_from) DO UPDATE SET unit = EXCLUDED.unit, cost = EXCLUDED.cost, bill = EXCLUDED.bill,
         note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING ${COLUMNS}`,
      [v.subject.type, v.subject.id, v.effectiveFrom, v.unit, v.cost, v.bill, v.note, access.user.id],
    );
    const after = row(saved.rows[0]);
    const was = before.rowCount ? row(before.rows[0]) : null;
    if (!was || JSON.stringify(snapshot(was)) !== JSON.stringify(snapshot(after))) {
      const { last } = await appendEvents(c, access.user.id, [{ entityType: RATE_EVENT, entityId: after.id, op: was ? "update" : "create", projectId: null, changes: { rate: [was ? snapshot(was) : null, snapshot(after)] } }]);
      await notifyEvents(c, last);
    }
    return after;
  });
}

/** Removes one rate row: the subject's previous rate holds again from that date. Journaled. */
export async function deleteRate(pool: pg.Pool, schema: LoadedSchema, access: Access, id: number): Promise<Rate> {
  requireFinance(access);
  return inTransaction(pool, async (c) => {
    const r = await c.query(`DELETE FROM rates WHERE id = $1 RETURNING ${COLUMNS}`, [id]);
    if (!r.rowCount || !(await visibleSubjects(c, schema, access, [row(r.rows[0]).subject])).size) throw new RateError(404, `rate ${id} not found`);
    const was = row(r.rows[0]);
    const { last } = await appendEvents(c, access.user.id, [{ entityType: RATE_EVENT, entityId: id, op: "delete", projectId: null, changes: { rate: [snapshot(was), null] } }]);
    await notifyEvents(c, last);
    return was;
  });
}
