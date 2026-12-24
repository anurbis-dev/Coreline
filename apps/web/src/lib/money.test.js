import { test } from "node:test";
import assert from "node:assert/strict";
import { amountState, budgetTone, burnChart, burnPercent, checkRate, costCurrency, costingState, financeFieldsIn, formatMoney, holdsFinance, hoursText, moneyModelOf, nextRate, PENDING_MS, rateOn, ratesBySubject, rateSubjects, timeLogTypeOf } from "./money.js";

/** @param {string} key @param {string} type @param {Record<string, unknown>} [extra] */
const f = (key, type, extra = {}) => ({ key, label: key[0]?.toUpperCase() + key.slice(1), type, required: false, filterable: true, unique: false, builtin: false, description: "", ...extra });
/** @param {string} key @param {any[]} fields */
const ty = (key, fields) => ({ key, label: key, labelPlural: key, projectScoped: true, description: "", core: false, projectDefault: true, searchable: false, displayField: "name", fields });
const SCHEMA = {
  version: 1,
  statusLists: {},
  entityTypes: [
    ty("time_log", [f("person", "entity", { targets: ["person"] }), f("task", "entity", { targets: ["task"] }), f("cost", "currency", { settings: { currency: "USD", finance: true, readOnly: true } })]),
    ty("person", [f("name", "text"), f("department", "entity", { targets: ["department"] }), f("salary", "currency", { settings: { currency: "USD", finance: true } })]),
    ty("department", [f("name", "text")]),
    ty("task", [f("entity", "entity", { targets: ["shot", "asset"] }), f("budget", "currency", { settings: { finance: true } })]),
    ty("shot", [f("budget", "currency", { settings: { finance: true } })]),
  ],
};

test("the money model and the finance ability from the reader's settings", () => {
  assert.equal(moneyModelOf({}), null);
  assert.equal(moneyModelOf({ "money.model": null }), null, "readers without the ability get null");
  assert.deepEqual(moneyModelOf({ "money.model": { cost: "cost", rateFrom: ["person", 3], budgets: [{ type: "project", field: "budget", path: "project" }, { type: 1 }] } }), {
    cost: "cost",
    bill: null,
    rateFrom: ["person"],
    hoursPerDay: 8,
    budgets: [{ type: "project", field: "budget", path: "project" }],
  });
  assert.equal(holdsFinance({ "money.finance": true }), true);
  assert.equal(holdsFinance({ "money.finance": "yes" }), false);
  assert.equal(holdsFinance({}), false);
});

test("a server-written amount without a value is pending while fresh, then has no rate", () => {
  const cost = SCHEMA.entityTypes[0]?.fields[2];
  assert.ok(cost);
  const now = Date.parse("2026-12-23T12:00:00Z");
  const at = (/** @type {number} */ ms) => new Date(now - ms).toISOString();
  assert.deepEqual(amountState(cost, { fields: { cost: 12.5 } }, now), { state: "value" });
  assert.deepEqual(amountState(cost, { fields: { cost: 0 } }, now), { state: "value" }, "zero is a value");
  assert.deepEqual(amountState(cost, { fields: { cost: null, updated_at: at(2000) } }, now), { state: "pending", until: now + PENDING_MS - 2000 });
  assert.deepEqual(amountState(cost, { fields: { cost: null, updated_at: at(PENDING_MS + 1) } }, now), { state: "none" });
  assert.deepEqual(amountState(cost, { fields: { cost: null } }, now), { state: "none" }, "no date: not pending");
  assert.deepEqual(amountState(cost, { fields: { cost: null, updated_at: new Date(now + 3_600_000).toISOString() } }, now), { state: "pending", until: now + PENDING_MS }, "a server clock ahead counts as just changed");
  assert.deepEqual(amountState(f("price", "currency"), { fields: {} }, now), { state: "empty" }, "an ordinary money field is just empty");
});

test("finance fields a role condition uses: links, search fields, related records", () => {
  assert.deepEqual(financeFieldsIn(SCHEMA, "time_log", { field: "cost", op: "gt", value: 10 }), ["Cost"]);
  assert.deepEqual(financeFieldsIn(SCHEMA, "time_log", { field: "task", op: "is", value: { field: "cost" } }), [], "values are not paths");
  assert.deepEqual(financeFieldsIn(SCHEMA, "time_log", { or: [{ field: "person.salary", op: "gt", value: 1 }, { not: { field: "person.name", op: "is", value: "x" } }] }), ["Salary"]);
  assert.deepEqual(financeFieldsIn(SCHEMA, "time_log", { field: "task.entity:shot.budget", op: "gt", value: 1 }), ["Budget"]);
  assert.deepEqual(financeFieldsIn(SCHEMA, "person", { search: "x", fields: ["name", "salary"] }), ["Salary"]);
  assert.deepEqual(financeFieldsIn(SCHEMA, "task", { related: "time_log.task", match: "any", where: { field: "cost", op: "gt", value: 0 } }), ["Cost"], "the related type's own fields");
  assert.deepEqual(financeFieldsIn(SCHEMA, "task", { related: "time_log.task", match: "any", where: { field: "person.salary", op: "gt", value: 0 } }), ["Salary"]);
  assert.deepEqual(financeFieldsIn(SCHEMA, "person", { field: "name", op: "is", value: "x" }), []);
  assert.deepEqual(financeFieldsIn(SCHEMA, "person", null), []);
});

test("rate subjects are where the rate paths end, in order, without repeats or broken paths", () => {
  const s = rateSubjects(SCHEMA, "time_log", ["person", "person.department", "person.missing", "task.entity:shot", "cost"]);
  assert.deepEqual(s.map((x) => [x.path, x.type.key]), [["person", "person"], ["person.department", "department"], ["task.entity:shot", "shot"]]);
  assert.deepEqual(rateSubjects(SCHEMA, "nope", ["person"]), []);
});

test("rate history by subject, the rate on a day and the next one", () => {
  /** @param {number} id @param {string} from @param {number} [subject] */
  const r = (id, from, subject = 1) => ({ id, subject: { type: "person", id: subject }, effectiveFrom: from, unit: /** @type {const} */ ("hour"), cost: "10.0000", bill: null, note: "", updatedBy: null, updatedAt: "" });
  const map = ratesBySubject([r(1, "2026-01-01"), r(2, "2026-06-01"), r(3, "2027-01-01"), r(4, "2026-03-01", 2)]);
  assert.deepEqual(map.get("person:1")?.map((x) => x.id), [3, 2, 1]);
  assert.equal(rateOn(map.get("person:1"), "2026-07-01")?.id, 2);
  assert.equal(rateOn(map.get("person:1"), "2026-06-01")?.id, 2, "effective on its own date");
  assert.equal(rateOn(map.get("person:1"), "2025-12-31"), null);
  assert.equal(nextRate(map.get("person:1"), "2026-07-01")?.id, 3);
  assert.equal(nextRate(map.get("person:2"), "2026-07-01"), null);
});

test("rate input is checked as the server checks it", () => {
  assert.deepEqual(checkRate({ effectiveFrom: "2026-01-01", cost: " 60,5 ", unit: "day", note: " x " }), { ok: true, value: { effectiveFrom: "2026-01-01", cost: "60.5", bill: null, unit: "day", note: "x" } });
  assert.deepEqual(checkRate({ effectiveFrom: "2026-01-01", cost: 60, bill: "90" }), { ok: true, value: { effectiveFrom: "2026-01-01", cost: "60", bill: "90", unit: "hour", note: "" } });
  assert.deepEqual(checkRate({ effectiveFrom: "2026-13-45", cost: "1" }), { ok: false, error: "rates.errorDate" });
  assert.deepEqual(checkRate({ effectiveFrom: "", cost: "1" }), { ok: false, error: "rates.errorDate" });
  assert.deepEqual(checkRate({ effectiveFrom: "2026-01-01", cost: "" }), { ok: false, error: "rates.errorAmount" });
  assert.deepEqual(checkRate({ effectiveFrom: "2026-01-01", cost: "-1" }), { ok: false, error: "rates.errorAmount" });
  assert.deepEqual(checkRate({ effectiveFrom: "2026-01-01", cost: "1.23456" }), { ok: false, error: "rates.errorAmount" }, "at most four decimals");
  assert.deepEqual(checkRate({ effectiveFrom: "2026-01-01", cost: "1", bill: "abc" }), { ok: false, error: "rates.errorBill" });
});

test("money and hours by locale", () => {
  assert.equal(formatMoney(1234.5, "USD", { locale: "en-US" }), "$1,234.50");
  assert.equal(formatMoney("60.1250", "USD", { locale: "en-US", maxDecimals: 4 }), "$60.125");
  assert.equal(formatMoney(1234, "JPY", { locale: "en-US" }), "¥1,234");
  assert.equal(formatMoney(null, "USD"), "");
  assert.equal(hoursText(5400, "en-US"), "1.5");
  assert.equal(hoursText(3600 * 1234, "en-US"), "1,234");
});

test("burn, the chart's series and a row's tone", () => {
  assert.equal(burnPercent(0.456), 46);
  assert.equal(burnPercent(null), null);
  const c = burnChart([{ week: "2026-01-05", cost: 10, cumulative: 10 }, { week: "2026-01-12", cost: 0, cumulative: 10 }, { week: "2026-01-19", cost: 150, cumulative: 160 }], 100);
  assert.deepEqual(c, { dates: ["2026-01-05", "2026-01-12", "2026-01-19"], spent: [10, 10, 160], budget: 100, max: 160 });
  assert.deepEqual(burnChart(undefined, null), { dates: [], spent: [], budget: null, max: 0 });
  assert.equal(burnChart([], 0).budget, null, "a zero budget draws no line");
  assert.equal(budgetTone({ variance: 5, burn: 1.05 }), "over");
  assert.equal(budgetTone({ variance: -5, burn: 0.95 }), "near");
  assert.equal(budgetTone({ variance: -50, burn: 0.5 }), "ok");
  assert.equal(budgetTone({ variance: null, burn: null }), "none");
});

test("the time log type, the cost currency and the follower's state", () => {
  assert.equal(timeLogTypeOf({ "tasks.model": { type: "task", timeLogs: { type: "time_log" } } }), "time_log");
  assert.equal(timeLogTypeOf({ "tasks.model": { type: "task", timeLogs: null } }), null);
  const model = /** @type {any} */ (moneyModelOf({ "money.model": { cost: "cost", rateFrom: [] } }));
  assert.equal(costCurrency(SCHEMA, "time_log", model), "USD");
  assert.equal(costCurrency(SCHEMA, "nope", model), "USD");
  assert.deepEqual(costingState({ on: false, off: "no model" }), { kind: "off", count: 0, text: "no model" });
  assert.deepEqual(costingState({ on: true, pending: 120, behind: 0 }), { kind: "working", count: 120, text: "" });
  assert.deepEqual(costingState({ on: true, pending: 0, behind: 3 }), { kind: "working", count: 0, text: "" });
  assert.deepEqual(costingState({ on: true, pending: 0, behind: 0, problem: "boom" }), { kind: "problem", count: 0, text: "boom" });
  assert.deepEqual(costingState({ on: true, pending: 0, behind: 0, problem: null }), { kind: "done", count: 0, text: "" });
});
