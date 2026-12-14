import { test } from "node:test";
import assert from "node:assert/strict";
import { isRolledUp, noteRollupFilter } from "./record-rollup.js";

const about = { key: "about", targets: ["shot", "asset", "task", "version"] };
const shot = { type: "shot", id: 1 };

test("a shot's page shows the notes about it and about its versions and tasks", () => {
  assert.deepEqual(noteRollupFilter(about, shot, []), { field: "about", op: "is", value: shot });
  assert.deepEqual(noteRollupFilter(about, shot, [{ type: "version", id: 4 }, { type: "time_log", id: 9 }, { type: "task", id: 2 }]), {
    field: "about",
    op: "in",
    value: [shot, { type: "version", id: 4 }, { type: "task", id: 2 }],
  });
});

test("what came from the roll-up", () => {
  assert.equal(isRolledUp(shot, { type: "shot", id: 1 }), false);
  assert.equal(isRolledUp(shot, { type: "version", id: 1 }), true);
  assert.equal(isRolledUp(shot, null), false);
});
