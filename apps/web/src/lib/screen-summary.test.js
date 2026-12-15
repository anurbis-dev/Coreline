import { test } from "node:test";
import assert from "node:assert/strict";
import { reachedStart, statusChanges, summaryFileName, summaryText } from "./screen-summary.js";

const ev = (at, changes, name = "Ann") => ({ at, changes, actor: { name } });

test("status changes within the session, oldest first", () => {
  const events = [ev("2026-12-15T15:00:00Z", { status: ["rev", "apr"] }), ev("2026-12-15T14:00:00Z", { code: ["a", "b"] }), ev("2026-12-15T10:00:00Z", { status: ["wtg", "rev"] }, "Bo"), ev("2026-12-14T23:00:00Z", { status: ["x", "wtg"] })];
  assert.deepEqual(statusChanges(events, "status", "2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z"), [
    { from: "wtg", to: "rev", by: "Bo", at: "2026-12-15T10:00:00Z" },
    { from: "rev", to: "apr", by: "Ann", at: "2026-12-15T15:00:00Z" },
  ]);
  assert.equal(reachedStart(events, "2026-12-15T00:00:00Z"), true);
  assert.equal(reachedStart(events.slice(0, 2), "2026-12-15T00:00:00Z"), false);
  assert.equal(reachedStart([], "2026-12-15T00:00:00Z"), true);
});

test("the summary as text", () => {
  const text = summaryText(
    {
      title: "Dailies 12-15 · 2026-12-15",
      items: [
        { name: "sh010 v002", status: "Approved", changes: [{ from: "In review", to: "Approved", by: "Ann", at: "x" }], notes: [{ author: "Ann", subject: "s", body: "softer key\nless rim", at: "x" }] },
        { name: "sh020 v001", status: "", changes: [], notes: [], changesNote: "Status changes could not be read." },
      ],
    },
    { status: "Status", changed: (c) => `${c.by}: ${c.from} → ${c.to}`, noNotes: "No notes.", time: () => "15:00" },
  );
  assert.equal(text, "# Dailies 12-15 · 2026-12-15\n\n## sh010 v002\nStatus: Approved\n- 15:00 Ann: In review → Approved\n- Ann: softer key\n  less rim\n\n## sh020 v001\n- Status changes could not be read.\nNo notes.\n");
  assert.equal(summaryFileName("Dailies 12/15 ü", "2026-12-15"), "Dailies-12-15-u-2026-12-15-notes.md");
});
