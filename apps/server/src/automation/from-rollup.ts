// Status rollups (ADR-0058) turned into automation rules (ADR-0087, "Existing cascades and rollups"). A rollup with
// `auto` was written by a journal follower after commit, as the server; its rules run inside the write that changed
// the linked records, are undone with it and show in the run log. The converter writes one rule per rollup step and one
// for `else`, and switches `auto` off, in one transaction; the rollup itself stays, as a read-time suggestion.

import type pg from "pg";
import type { LoadedSchema } from "../meta/meta.ts";
import { schemaEvent } from "../meta/meta.ts";
import { isRollupShape, rollupProblem, type RollupRule } from "../tasks/rollups.ts";
import { AutomationError, checkInput, inTx, insertRule, type RuleInput } from "./service.ts";
import type { RuleRecord } from "./rules.ts";

/** A rule key is at most 40 characters; the base leaves room for "_else", "_20" and a "_v9" retry suffix. */
const BASE_MAX = 32;
/** The API's limits on a rule's name and description (automation-routes.ts), so a made rule can be saved back. */
const NAME_MAX = 200;
const DESCRIPTION_MAX = 2000;
/** Values a description names before "and N more". */
const LISTED = 6;

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export interface FromRollupResult {
  /** The rules made (or that would be, on a dry run), in order. */
  rules: Array<RuleInput | RuleRecord>;
  /** Whether `auto` was on before (and is now off, unless a dry run). */
  wasAuto: boolean;
  dryRun: boolean;
}

/** A status or choice value's label, the key when it has none. */
function valueLabel(schema: LoadedSchema, type: string, field: string, value: string): string {
  const f = schema.types.get(type)?.fields.get(field);
  if (!f) return value;
  if (f.def.type === "status") return schema.statusLists.get(f.settings.statusList as string)?.statuses.find((s) => s.key === value)?.label ?? value;
  const choices = (f.settings.values as Array<{ key: string; label?: string }> | undefined) ?? [];
  return choices.find((c) => c.key === value)?.label ?? value;
}

/**
 * The rules equivalent to a rollup, in its order. Rollup semantics (ADR-0058): with no linked records, no suggestion;
 * otherwise the first step that holds (`all`: every linked value in the list, an empty value is in no list; `any`: at
 * least one is), else `else`. So step i's rule holds when step i does and no step before it does; the `else` rule when
 * there is a linked record and no step holds. The conditions exclude each other, so at most one rule writes for a
 * record, whatever the rules' order. Each also requires the field to differ from the value it writes, as the follower
 * wrote only where the value differed, so a rule that has nothing to do neither writes nor counts as having acted.
 * Triggered by the linked records: created, deleted, restored, relinked, or their rollup field changed, as the
 * follower was. Keys are `<base>_<n>` and `<base>_else`.
 */
export function rulesFromRollup(schema: LoadedSchema, parentType: string, field: string, rollup: RollupRule, base: string): RuleInput[] {
  const parent = schema.types.get(parentType);
  const child = schema.types.get(rollup.type);
  const fieldMeta = parent?.fields.get(field);
  if (!parent || !child || !fieldMeta) throw new AutomationError(404, `unknown field "${field}" on "${parentType}"`);
  const related = `${rollup.type}.${rollup.via}`;
  const holds = (step: RollupRule["rules"][number]) =>
    step.all
      ? { related, match: "all", where: { field: rollup.field, op: "in", value: step.all } }
      : { related, match: "any", where: { field: rollup.field, op: "in", value: step.any } };
  const differs = (value: string) => ({ field, op: "is_not", value });
  const triggers = [{ on: "related", via: related, fields: [rollup.field] }];
  const childField = child.fields.get(rollup.field)?.label ?? rollup.field;
  const names = (values: string[]) => {
    const shown = values.slice(0, LISTED).map((v) => valueLabel(schema, rollup.type, rollup.field, v)).join(", ");
    return values.length > LISTED ? `${shown} and ${values.length - LISTED} more` : shown;
  };
  const from = `${fieldMeta.label} from ${child.labelPlural}`;
  const madeFrom = `Made from the status rollup of ${parent.label}.${fieldMeta.label} (ADR-0058).`;
  const out: RuleInput[] = [];
  rollup.rules.forEach((step, i) => {
    const then = valueLabel(schema, parentType, field, step.then);
    const when = step.all ? `all ${child.labelPlural} have ${childField} ${names(step.all)}` : `any of the ${child.labelPlural} has ${childField} ${names(step.any ?? [])}`;
    out.push({
      key: `${base}_${i + 1}`,
      name: cut(`${from}: ${then}`, NAME_MAX),
      description: cut(`${madeFrom} Sets ${fieldMeta.label} to ${then} when ${when}${i ? ", and no rule before it holds" : ""}.`, DESCRIPTION_MAX),
      type: parentType,
      definition: {
        triggers,
        condition: { and: [...rollup.rules.slice(0, i).map((s) => ({ not: holds(s) })), holds(step), differs(step.then)] },
        actions: [{ target: "self", set: { [field]: step.then } }],
      },
    });
  });
  if (rollup.else) {
    const then = valueLabel(schema, parentType, field, rollup.else);
    out.push({
      key: `${base}_else`,
      name: cut(`${from}: ${then} otherwise`, NAME_MAX),
      description: cut(`${madeFrom} Sets ${fieldMeta.label} to ${then} when there are ${child.labelPlural} and none of the other rules holds.`, DESCRIPTION_MAX),
      type: parentType,
      definition: {
        triggers,
        condition: { and: [...rollup.rules.map((s) => ({ not: holds(s) })), { related, match: "any" }, differs(rollup.else)] },
        actions: [{ target: "self", set: { [field]: rollup.else } }],
      },
    });
  }
  return out;
}

/** The key base for a field's rules: `<type>_<field>_rollup`, shortened to fit. */
export function rollupKeyBase(parentType: string, field: string): string {
  return `${parentType}_${field}_rollup`.slice(0, BASE_MAX).replace(/_+$/, "");
}

/**
 * Converts a field's rollup to rules and switches its `auto` off, in one transaction (ADR-0087). Refused when the field
 * has no valid rollup, when the rollup suggests nothing, or when live rules made from it exist (converting twice would
 * write every value twice). A dry run returns the rules it would make and writes nothing.
 * Turning `auto` off writes nothing by itself, as turning it on did not: records follow on their linked records' next
 * change, now through the rules.
 */
export async function convertRollup(pool: pg.Pool, schema: LoadedSchema, actorId: number, parentType: string, field: string, dryRun = false): Promise<FromRollupResult> {
  const meta = schema.types.get(parentType)?.fields.get(field);
  if (!meta) throw new AutomationError(404, `unknown field "${field}" on "${parentType}"`);
  const rollup = meta.settings.rollup;
  if (rollup === undefined || rollup === null) throw new AutomationError(400, `${parentType}.${field} has no status rollup`);
  if (!isRollupShape(rollup)) throw new AutomationError(400, `${parentType}.${field} has a malformed status rollup`);
  const problem = rollupProblem(schema, parentType, meta.def, rollup);
  if (problem) throw new AutomationError(400, `the status rollup of ${parentType}.${field} does not fit the schema: ${problem}`);
  if (!rollup.rules.length && !rollup.else) throw new AutomationError(400, `the status rollup of ${parentType}.${field} suggests nothing; there are no rules to make`);
  const wasAuto = rollup.auto === true;
  const base = rollupKeyBase(parentType, field);
  const keyed = async (db: pg.Pool | pg.ClientBase) => {
    // Rules of an earlier conversion, live: refused. Their keys, deleted: the next free suffix ("_v2"), since a deleted
    // rule's key stays taken.
    const taken = (await db.query("SELECT key, entity_type, definition, deleted_at IS NULL AS live FROM automation_rules WHERE key LIKE $1", [`${base.replace(/_/g, "\\_")}%`])).rows as Array<{
      key: string;
      entity_type: string;
      definition: { actions?: Array<{ target?: unknown; set?: Record<string, unknown> }> };
      live: boolean;
    }>;
    const variants = [base, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${base}_v${n}`)];
    // Ours: a converter key that sets this field on its own record. Another field can share the key base (underscores
    // in keys, or long keys cut to the same 32 characters); its rules only take keys, so the next variant is used.
    const ours = (t: (typeof taken)[number]) =>
      variants.some((b) => t.key === `${b}_else` || new RegExp(`^${b}_\\d+$`).test(t.key)) &&
      t.entity_type === parentType &&
      (t.definition.actions ?? []).some((a) => a.target === "self" && a.set !== undefined && field in a.set);
    const live = taken.filter((t) => t.live && ours(t)).map((t) => t.key);
    if (live.length) throw new AutomationError(409, `rules made from this rollup exist (${live.join(", ")}); delete them first to convert it again`);
    for (const b of variants) {
      const rules = rulesFromRollup(schema, parentType, field, rollup, b);
      if (!rules.some((r) => taken.some((t) => t.key === r.key))) return rules;
    }
    throw new AutomationError(409, `every key for this rollup's rules is taken (${base}_…); delete or rename rules first`);
  };
  if (dryRun) {
    const rules = await keyed(pool);
    for (const r of rules) checkInput(schema, r);
    return { rules, wasAuto, dryRun: true };
  }
  return inTx(pool, schema, async (c) => {
    const rules = await keyed(c);
    for (const r of rules) checkInput(schema, r);
    const made: RuleRecord[] = [];
    for (const r of rules) made.push(await insertRule(c, actorId, r));
    if (wasAuto) {
      const row = (await c.query("SELECT label, settings FROM fields WHERE entity_type = $1 AND key = $2 AND deleted_at IS NULL FOR UPDATE", [parentType, field])).rows[0] as { label: string; settings: Record<string, unknown> } | undefined;
      if (!row) throw new AutomationError(404, `unknown field "${field}" on "${parentType}"`);
      const settings = { ...row.settings, rollup: { ...(row.settings.rollup as RollupRule), auto: false } };
      await c.query("UPDATE fields SET settings = $3, updated_at = now() WHERE entity_type = $1 AND key = $2", [parentType, field, settings]);
      await schemaEvent(c, actorId, { field: [{ entityType: parentType, key: field, label: row.label, settings: row.settings }, { entityType: parentType, key: field, settings }] }, [parentType]);
    }
    return { rules: made, wasAuto, dryRun: false };
  });
}
