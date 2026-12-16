import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyHistoryFilter, fieldHistory, historyPath, readHistoryFilter, writeHistoryFilter } from "./field-history.js";

const schema = /** @type {any} */ ({ version: 1, statusLists: {}, entityTypes: [{ key: "task", label: "Task", fields: [{ key: "bid", type: "number", label: "Bid" }] }] });
const bid = /** @type {any} */ ({ key: "bid", type: "number", label: "Bid" });
const ev = (seq, op, changes, name = "Ann") => ({ seq, tx: seq, at: "2026-12-15T10:00:00Z", op, type: "task", id: 1, display: null, project: 1, actor: name ? { id: 2, login: "ann", name } : null, changes });

test("a field's history, newest first", () => {
  const rows = fieldHistory([ev(9, "update", { bid: [3, 4] }), ev(8, "update", { name: ["a", "b"] }), ev(2, "create", { bid: 3 }, null)], bid, schema);
  assert.deepEqual(rows.map((r) => [r.seq, r.who, r.op, r.before, r.after]), [
    [9, "Ann", "update", "3", "4"],
    [2, null, "create", "", "3"],
  ]);
});

test("the journal page's filter in the address and the activity query", () => {
  const f = { ...emptyHistoryFilter(), project: "3", type: "task", field: "status", op: "update", from: "2026-12-01", to: "2026-12-15", mine: true };
  const back = readHistoryFilter(writeHistoryFilter(f));
  assert.deepEqual(back, f);
  assert.equal(readHistoryFilter("?field=status").field, "", "a field needs its type");
  assert.equal(readHistoryFilter("?op=schema&project=x").op, "");
  const path = new URL(`http://x${historyPath(f, { me: 7, before: 120, limit: 30 })}`);
  assert.equal(path.pathname, "/activity");
  assert.deepEqual(
    ["project", "type", "field", "op", "actor", "before", "limit"].map((k) => path.searchParams.get(k)),
    ["3", "task", "status", "update", "7", "120", "30"],
  );
  assert.equal(new Date(String(path.searchParams.get("from"))).getDate(), 1);
  assert.equal(new Date(String(path.searchParams.get("to"))).getDate(), 16, "the day after `to`: both days included");
  assert.equal(new URL(`http://x${historyPath({ ...f, mine: true }, {})}`).searchParams.get("actor"), null, "no user, no actor");
});
