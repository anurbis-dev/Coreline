import { test } from "node:test";
import assert from "node:assert/strict";
import { changeRows, conflictParts, emptyFilter, eventLink, fieldLabel, journalPath, readFilter, shorten, startsTx, typeLabel, undoable, writeFilter } from "./journal.js";

/** @param {string} key @param {string} type @param {any} [settings] */
const field = (key, type, settings) => ({ key, label: key.toUpperCase(), type, required: false, filterable: false, unique: false, builtin: false, description: "", settings });
/** @param {string} key @param {any[]} fields @param {boolean} [projectScoped] */
const type = (key, fields, projectScoped = true) => ({ key, label: `${key[0]?.toUpperCase()}${key.slice(1)}`, labelPlural: key, projectScoped, description: "", core: false, projectDefault: true, searchable: true, displayField: "code", fields });

/** @type {import("./schema.js").Schema} */
const schema = {
  version: 1,
  statusLists: { task: { label: "Task", statuses: [{ key: "ip", label: "In progress" }, { key: "fin", label: "Final" }] } },
  entityTypes: [
    type("project", [field("name", "text")], false),
    type("shot", [field("code", "text"), field("frames", "number"), field("omit", "checkbox"), field("project", "entity"), field("status", "status", { statusList: "task" })]),
    type("note", [field("subject", "text")]),
    type("person", [field("name", "text")], false),
  ],
};
const retired = { entityTypes: [{ key: "camera", label: "Camera" }], fields: [{ entityType: "shot", key: "old_bid", label: "Old bid" }] };

/** @param {Partial<import("./journal.js").JournalEvent>} x @returns {import("./journal.js").JournalEvent} */
const event = (x) => ({ seq: 10, tx: 10, at: "2026-11-17T10:00:00.000Z", actor: null, entityType: "shot", entityId: 5, op: "update", projectId: 2, changes: {}, ...x });

test("the filter round-trips through the address, empty values left out", () => {
  const filter = { ...emptyFilter(), actor: "3", type: "shot", op: "update", from: "2026-11-01" };
  assert.equal(writeFilter(filter), "?actor=3&type=shot&op=update&from=2026-11-01");
  assert.deepEqual(readFilter(writeFilter(filter)), filter);
  assert.equal(writeFilter(emptyFilter()), "");
  assert.deepEqual(readFilter("?nope=1&id=%207%20"), { ...emptyFilter(), id: "7" });
});

test("the API path turns days into a local time range with both days included", () => {
  const path = journalPath({ ...emptyFilter(), from: "2026-11-01", to: "2026-11-03" }, { before: "2026-11-01T10:00:00.000000Z|99", limit: 50 });
  const params = new URLSearchParams(path.split("?")[1]);
  assert.equal(params.get("from"), new Date(2026, 10, 1).toISOString());
  assert.equal(params.get("to"), new Date(2026, 10, 4).toISOString());
  assert.equal(params.get("before"), "2026-11-01T10:00:00.000000Z|99");
  assert.equal(params.get("limit"), "50");
  assert.equal(journalPath(emptyFilter()), "/journal");
});

test("the API path drops an id without a type and values that are not ids", () => {
  assert.equal(journalPath({ ...emptyFilter(), id: "5" }), "/journal");
  assert.equal(journalPath({ ...emptyFilter(), type: "_settings", id: "0" }), "/journal?type=_settings&id=0");
  assert.equal(journalPath({ ...emptyFilter(), actor: "ann", project: "x", op: "frob", from: "yesterday" }), "/journal");
  assert.equal(journalPath({ ...emptyFilter(), actor: "4", project: "2", op: "delete" }), "/journal?actor=4&project=2&op=delete");
});

test("changes show field labels and formatted values, retired fields by their old label or key", () => {
  const rows = changeRows(
    event({
      changes: {
        code: ["sh010", "sh020"],
        frames: [null, 1001],
        omit: [true, false],
        status: ["ip", "fin"],
        project: [null, { type: "project", id: 2 }],
        old_bid: [3, 4],
        gone: [{ a: 1 }, null],
      },
    }),
    schema,
    retired,
    { locale: "en", linkName: (ref) => (ref.id === 2 ? "Moon" : undefined) },
  );
  assert.deepEqual(
    rows.map((r) => (r.pair ? [r.label, r.before, r.after] : [r.label, r.value])),
    [
      ["CODE", "sh010", "sh020"],
      ["FRAMES", "", "1001"],
      ["OMIT", "✓", "✗"],
      ["STATUS", "In progress", "Final"],
      ["PROJECT", "", "Moon"],
      ["Old bid", "3", "4"],
      ["gone", '{"a":1}', ""],
    ],
  );
});

test("system events and unknown types show raw values, plain values as single rows", () => {
  const rows = changeRows(event({ entityType: "_schema", entityId: 7, op: "schema", projectId: null, changes: { field: [null, { entityType: "shot", key: "x" }], retired: true } }), schema, retired);
  assert.deepEqual(rows, [
    { key: "field", label: "field", before: "", after: '{"entityType":"shot","key":"x"}', pair: true },
    { key: "retired", label: "retired", value: "true", pair: false },
  ]);
  const gone = changeRows(event({ entityType: "camera", changes: { lens: [null, { type: "lens", id: 3 }] } }), schema, retired);
  assert.deepEqual(gone, [{ key: "lens", label: "lens", before: "", after: "lens #3", pair: true }]);
});

test("labels of types and fields", () => {
  assert.deepEqual(typeLabel("shot", schema, retired), { text: "Shot", translate: false });
  assert.deepEqual(typeLabel("camera", schema, retired), { text: "Camera", translate: false });
  assert.deepEqual(typeLabel("_settings", schema, retired), { text: "journal.system.settings", translate: true });
  assert.deepEqual(typeLabel("mystery", schema, retired), { text: "mystery", translate: false });
  assert.equal(fieldLabel("shot", "code", schema, retired), "CODE");
  assert.equal(fieldLabel("shot", "nope", schema, retired), "nope");
});

test("long values are cut", () => {
  assert.deepEqual(shorten("short"), { text: "short", cut: false });
  const cut = shorten("x".repeat(200), 10);
  assert.equal(cut.cut, true);
  assert.equal(cut.text.length, 10);
  assert.ok(cut.text.endsWith("…"));
});

test("links go to the record's page or grid, or the admin page of a system change", () => {
  const only = (/** @type {number} */ id) => `?f=${encodeURIComponent(JSON.stringify({ field: "id", op: "is", value: id }))}`;
  assert.equal(eventLink(event({}), schema), `/projects/2/shot${only(5)}`);
  assert.equal(eventLink(event({ projectId: null }), schema), `/data/shot${only(5)}`);
  assert.equal(eventLink(event({ entityType: "person", entityId: 3, projectId: null }), schema), `/data/person${only(3)}`);
  assert.equal(eventLink(event({ entityType: "project", entityId: 2, projectId: null }), schema), "/projects/2");
  assert.equal(eventLink(event({ entityType: "note", entityId: 9 }), schema), "/projects/2/notes/9");
  assert.equal(eventLink(event({ entityType: "_schema", projectId: null }), schema), "/admin/types");
  assert.equal(eventLink(event({ entityType: "_member", entityId: 2 }), schema), "/admin/projects/2");
  assert.equal(eventLink(event({ entityType: "_pipeline", entityId: 0, projectId: null }), schema), null);
  assert.equal(eventLink(event({ entityType: "_settings", projectId: null }), schema), null);
  assert.equal(eventLink(event({ entityType: "_user", entityId: 7, projectId: null }), schema), "/admin/users/7");
  assert.equal(eventLink(event({ entityType: "_webhook", entityId: 3, projectId: null }), schema), "/admin/webhooks");
  assert.equal(eventLink(event({ entityType: "camera" }), schema), null);
});

test("undo is offered once per transaction run, for record changes only", () => {
  const events = [event({ seq: 5, tx: 4 }), event({ seq: 4, tx: 4 }), event({ seq: 3, tx: 3 }), event({ seq: 2, tx: 2, entityType: "_settings" })];
  assert.deepEqual(events.map((_, i) => startsTx(events, i)), [true, false, true, true]);
  assert.deepEqual(events.map(undoable), [true, true, true, false]);
  assert.equal(undoable(event({ op: "purge" })), false, "a permanent delete cannot be undone");
});

test("undo conflicts name the field and translate the reasons the server gives", () => {
  assert.deepEqual(conflictParts({ type: "shot", id: 5, field: "code", reason: "changed again since" }, schema, retired), { field: "CODE", reasonKey: "journal.conflict.changedAgain", reason: "changed again since" });
  assert.deepEqual(conflictParts({ type: "shot", id: 5, field: "old_bid", reason: "changed again since" }, schema, retired).field, "Old bid");
  assert.deepEqual(conflictParts({ type: "shot", id: 5, reason: "the record no longer exists" }, schema, retired), { field: null, reasonKey: "journal.conflict.gone", reason: "the record no longer exists" });
  for (const reason of ["already deleted", "restored since", "deleted since"]) assert.ok(conflictParts({ type: "shot", id: 1, reason }, schema, retired).reasonKey);
  assert.deepEqual(conflictParts({ type: "shot", id: 5, reason: "something new" }, schema, retired), { field: null, reasonKey: null, reason: "something new" });
});
