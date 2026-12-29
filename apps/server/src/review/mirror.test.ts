import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { importSchema, type SchemaDocument } from "../meta/transfer.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { Notifier } from "../notifications/notifier.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { DEFAULT_NOTE_MIRROR, anchorFor, checkMirrorShape, resolveFrames, resolveMirror, stateFor, statusFor } from "./mirror-config.ts";

const T0 = 1_790_000_000_000;
const hex = (n: number) => n.toString(16).padStart(16, "0");
const note = (id: string, data: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  id,
  kind: "note",
  shape_kind: null,
  x: null,
  y: null,
  w: null,
  h: null,
  rotation: 0,
  z_index: 0,
  color: null,
  locked: 0,
  created_at: T0,
  updated_at: T0,
  ...over,
  data: { text: "Too dark\nlift the shadows", created: T0, status: "open", ctx: null, shots: [], ...data },
});
const templates = new URL("../../../../templates/", import.meta.url);

describe("review notes mirrored into note records (ADR-0042)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let notifier: Notifier;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const batch = async (who: string, ops: unknown[]) => call(who, "POST", "/api/batch", { ops });
  const review = (id = ids.v1!) => `/api/review/version/${id}/media`;
  const putRow = async (who: string, row: Record<string, unknown>, id = ids.v1!) => {
    const r = await call(who, "PUT", `${review(id)}/rows/${row.id}`, row);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  /** Mirrored notes of a review row: the note itself and its replies, by link. */
  const linked = async (rowId: string) =>
    (await db.pool.query("SELECT reply_id, note_id FROM review_note_links WHERE row_id = $1 ORDER BY reply_id", [rowId])).rows.map((r) => ({ reply: r.reply_id as string, id: Number(r.note_id) }));
  const getNote = async (who: string, id: number) => {
    const r = await call(who, "POST", "/api/query", { type: "note", filter: { field: "id", op: "is", value: id }, includeDeleted: true });
    return r.body.records?.[0] as { id: number; version: number; deleted?: boolean; fields: Record<string, any> } | undefined;
  };
  const storedRow = async (rowId: string, id = ids.v1!) => (await call("admin", "GET", review(id))).body.rows.find((r: { id: string }) => r.id === rowId);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const doc = JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")) as SchemaDocument;
    await importSchema(db.pool, meta, null, doc);
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password-1", isAdmin: true });
    tokens.admin = (await auth.login("admin", "admin-password-1"))!.token;
    const seeded = await batch("admin", [
      { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
      { op: "create", type: "person", ref: "ann", fields: { name: "Ann" } },
      { op: "create", type: "person", ref: "bob", fields: { name: "Bob" } },
      { op: "create", type: "person", ref: "carl", fields: { name: "Carl" } },
      { op: "create", type: "version", fields: { project: { type: "project", ref: "p" }, code: "v1", artist: { type: "person", ref: "bob" } } },
      { op: "create", type: "version", fields: { project: { type: "project", ref: "p" }, code: "v2", artist: { type: "person", ref: "bob" } } },
    ]);
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    ["p", "annP", "bobP", "carlP", "v1", "v2"].forEach((k, i) => (ids[k] = seeded.body.records[i].id));
    for (const [login, name, person] of [["ann", "Ann", ids.annP], ["bob", "Bob", ids.bobP], ["carl", "Carl", ids.carlP], ["client", "Client", null]] as const) {
      ids[login] = (await auth.createUser({ login, name, password: `${login}-password-1`, person: person ? { type: "person", id: person } : null })).id;
      tokens[login] = (await auth.login(login, `${login}-password-1`))!.token;
    }
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit", "delete"] }]);
    // Edits notes and writes reviews, but never changes a note's state (ADR-0039).
    await perms.saveRole("writer", "Writer", [{ entityType: "*", ops: ["view", "create", "edit"], review: ["view", "write"] }]);
    // Sees records and notes, not reviews.
    await perms.saveRole("client", "Client", [{ entityType: "*", ops: ["view"], review: [] }]);
    await perms.assignRole("editor", { userId: ids.ann! });
    await perms.assignRole("editor", { userId: ids.bob! });
    await perms.assignRole("writer", { userId: ids.carl! });
    await perms.assignRole("client", { userId: ids.client! });
    const rules = JSON.parse(await readFile(new URL("notification-rules.json", templates), "utf8")).rules as Record<string, object>;
    for (const [key, rule] of Object.entries(rules)) assert.equal((await call("admin", "PUT", `/api/notification-rules/${key}`, rule)).status, 200, key);
    notifier = new Notifier({ pool: db.pool, schemas: new SchemaCache(db.pool, meta), perms });
  });
  after(async () => {
    await notifier.stop();
    await app.close();
    await db.drop();
  });

  test("the configuration resolves against the starter schema, and maps states both ways", async () => {
    assert.equal(checkMirrorShape(DEFAULT_NOTE_MIRROR), null);
    assert.match(checkMirrorShape({ ...DEFAULT_NOTE_MIRROR, states: { wip: "open" } }) ?? "", /unknown Sight note state/);
    const schema = await new MetaService(db.pool).load();
    const r = resolveMirror(schema, DEFAULT_NOTE_MIRROR);
    assert.ok("mirror" in r);
    assert.equal(anchorFor(r.mirror, "version"), "about");
    assert.equal(anchorFor(r.mirror, "playlist"), "playlist", "the one other link that can point at the type");
    assert.equal(anchorFor(r.mirror, "person"), null);
    assert.deepEqual(resolveMirror(schema, { ...DEFAULT_NOTE_MIRROR, states: { ...DEFAULT_NOTE_MIRROR.states, done: "finished" } }), { problem: '"finished" is not a status of note.status' });
    assert.deepEqual(resolveMirror(schema, { ...DEFAULT_NOTE_MIRROR, enabled: false }), { problem: null });
    // closed stands for done: kept while the review says done, sent back as done.
    assert.equal(statusFor(DEFAULT_NOTE_MIRROR, "done", "closed"), "closed");
    assert.equal(statusFor(DEFAULT_NOTE_MIRROR, "open", "closed"), "open");
    assert.equal(statusFor(DEFAULT_NOTE_MIRROR, "progress", null), "in_progress");
    assert.equal(stateFor(DEFAULT_NOTE_MIRROR, "closed"), "done");
    assert.equal(stateFor(DEFAULT_NOTE_MIRROR, "in_progress"), "progress");
    assert.equal(stateFor(DEFAULT_NOTE_MIRROR, "on_hold"), null);
    // The settings route checks it against the schema.
    const bad = await call("admin", "PATCH", "/api/settings", { "review.noteMirror": { ...DEFAULT_NOTE_MIRROR, type: "nope" } });
    assert.equal(bad.status, 400);
    assert.match(JSON.stringify(bad.body), /no entity type/);
    assert.equal((await call("admin", "PATCH", "/api/settings", { "review.noteMirror": { ...DEFAULT_NOTE_MIRROR, extra: 1 } })).status, 400);
    // A required field the mirror does not fill leaves it inactive rather than refusing review writes.
    const required = { ...schema, types: new Map(schema.types) };
    const noteType = schema.types.get("note")!;
    const fields = new Map(noteType.fields);
    fields.set("category", { ...noteType.fields.get("subject")!, def: { key: "category", type: "text" }, required: true, builtin: false, settings: {} });
    required.types.set("note", { ...noteType, fields });
    assert.match((resolveMirror(required, DEFAULT_NOTE_MIRROR) as { problem: string }).problem, /note.category is required/);
    assert.ok("mirror" in resolveMirror(required, { ...DEFAULT_NOTE_MIRROR, set: { category: "review" } }));
    const status = await call("ann", "GET", "/api/review/note-mirror");
    assert.equal(status.body.active, true);
  });

  test("a review note becomes a note record on the reviewed record, addressed to its artist, in one transaction", async () => {
    const res = await putRow("ann", note(hex(1)));
    const [link] = await linked(hex(1));
    assert.ok(link);
    const n = (await getNote("ann", link.id))!;
    assert.equal(n.fields.body, "Too dark\nlift the shadows");
    assert.equal(n.fields.subject, "Too dark");
    assert.equal(n.fields.status, "open");
    assert.deepEqual(n.fields.author, { type: "person", id: ids.annP });
    assert.deepEqual(n.fields.about, { type: "version", id: ids.v1 });
    assert.deepEqual(n.fields.to, [{ type: "person", id: ids.bobP }]);
    // The review event and the note's event share one transaction; the link is journaled with the review event.
    const ev = (await db.pool.query("SELECT seq, tx_seq, entity_type, op, changes FROM events WHERE seq <= $1 ORDER BY seq DESC LIMIT 2", [res.seq])).rows;
    assert.deepEqual(ev.map((e) => e.entity_type).sort(), ["_review", "note"]);
    assert.equal(ev[0].tx_seq, ev[1].tx_seq);
    const rv = ev.find((e) => e.entity_type === "_review");
    assert.equal(rv.seq, res.seq, "the write answers the review event's seq");
    assert.deepEqual(rv.changes.notes[hex(1)], [null, { type: "note", id: link.id }]);
    // The artist is told through the note_to rule; the writer is not.
    await notifier.runOnce();
    assert.equal((await call("bob", "GET", "/api/notifications/unread")).body.unread, 1);
    assert.equal((await call("ann", "GET", "/api/notifications/unread")).body.unread, 0);
    // The same row again changes nothing and makes no second note.
    const again = await putRow("ann", note(hex(1)));
    assert.equal(again.changed, false);
    assert.equal((await linked(hex(1))).length, 1);
  });

  test("content and state from the review update the note; closed survives a done review", async () => {
    const [link] = await linked(hex(1));
    await putRow("ann", note(hex(1), { text: "Brighter please", edited_at: T0 + 10, status: "progress", status_at: T0 + 10 }));
    let n = (await getNote("ann", link!.id))!;
    assert.equal(n.fields.body, "Brighter please");
    assert.equal(n.fields.status, "in_progress");
    // Bob closes it in Coreline: the review takes "done" with a state event by Bob.
    const closed = await batch("bob", [{ op: "update", type: "note", id: n.id, version: n.version, fields: { status: "closed" } }]);
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    let row = await storedRow(hex(1));
    assert.equal(row.data.status, "done");
    const ev = row.data.replies.at(-1);
    assert.equal(ev.event, "done");
    assert.equal(ev.author, "Bob");
    n = (await getNote("ann", link!.id))!;
    assert.equal(n.fields.status, "closed", "the mirror's own pass keeps closed");
    // A text edit in the review leaves the status alone.
    await putRow("ann", note(hex(1), { text: "Brighter, and warmer", edited_at: T0 + 20 }));
    n = (await getNote("ann", link!.id))!;
    assert.equal(n.fields.body, "Brighter, and warmer");
    assert.equal(n.fields.status, "closed");
    // Reopened in the review: the note opens.
    await putRow("ann", note(hex(1), { status: "open", status_at: Date.now() + 1000 }));
    assert.equal((await getNote("ann", link!.id))!.fields.status, "open");
    // A status that stands for no state changes nothing in the review.
    row = await storedRow(hex(1));
    assert.equal(row.data.status, "open");
  });

  test("replies go both ways without duplicates; fields the review owns are refused", async () => {
    const [link] = await linked(hex(1));
    // A reply written in the review becomes a reply note, addressed to the thread without its writer.
    const row = await storedRow(hex(1));
    await putRow("ann", { ...row, data: { ...row.data, replies: [...row.data.replies, { id: hex(100), text: "See frame 12", created: T0 + 30 }] } });
    let links = await linked(hex(1));
    const reply = links.find((l) => l.reply === hex(100))!;
    const r = (await getNote("ann", reply.id))!;
    assert.equal(r.fields.body, "See frame 12");
    assert.deepEqual(r.fields.reply_to, { type: "note", id: link!.id });
    assert.equal(r.fields.subject, "Re: Brighter, and warmer");
    assert.deepEqual(r.fields.to, [{ type: "person", id: ids.bobP }]);
    // A reply written in Coreline joins the review's thread, and is not mirrored back as a second note.
    const mine = await batch("bob", [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, reply_to: { type: "note", id: link!.id }, body: "Done in v2", author: { type: "person", id: ids.bobP } } }]);
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    const stored = await storedRow(hex(1));
    const added = stored.data.replies.find((x: { text?: string }) => x.text === "Done in v2");
    assert.ok(added);
    assert.equal(added.author, "Bob");
    links = await linked(hex(1));
    assert.equal(links.find((l) => l.reply === added.id)?.id, mine.body.records[0].id);
    const thread = await call("ann", "POST", "/api/query", { type: "note", filter: { field: "reply_to", op: "is", value: { type: "note", id: link!.id } } });
    assert.equal(thread.body.records.length, 2);
    // What the review owns cannot be changed here.
    const n = (await getNote("bob", link!.id))!;
    assert.equal((await batch("bob", [{ op: "update", type: "note", id: n.id, version: n.version, fields: { body: "rewritten" } }])).status, 400);
    assert.equal((await batch("bob", [{ op: "delete", type: "note", id: n.id, version: n.version }])).status, 400);
    assert.equal((await batch("bob", [{ op: "delete", type: "note", id: reply.id, version: r.version }])).status, 400);
    // Fields the mirror does not own are free.
    const cc = await batch("bob", [{ op: "update", type: "note", id: n.id, version: n.version, fields: { cc: [{ type: "person", id: ids.carlP }] } }]);
    assert.equal(cc.status, 200, JSON.stringify(cc.body));
  });

  test("a state set in Coreline wins over a reviewer clock that ran ahead; a reply keeps the body its writer typed", async () => {
    await putRow("ann", note(hex(6), { text: "Clock check", status: "progress", status_at: Date.now() + 120_000 }));
    const [link] = await linked(hex(6));
    const n = (await getNote("bob", link!.id))!;
    assert.equal(n.fields.status, "in_progress");
    assert.equal((await batch("bob", [{ op: "update", type: "note", id: n.id, version: n.version, fields: { status: "done" } }])).status, 200);
    assert.equal((await storedRow(hex(6))).data.status, "done");
    // The admin has no person: the review shows their name, the record keeps the text they wrote.
    const r = await batch("admin", [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, reply_to: { type: "note", id: link!.id }, body: " Looks good " } }]);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const reply = r.body.records[0];
    const after = (await getNote("admin", reply.id))!;
    assert.equal(after.version, reply.version, "no second write of the reply");
    assert.equal(after.fields.body, reply.fields.body);
  });

  test("links made for another note type are left alone when the setting changes type", async () => {
    const meta = new MetaService(db.pool);
    await meta.createEntityType(null, { key: "memo", label: "Memo", projectScoped: true });
    await meta.createField(null, "memo", { key: "body", label: "Body", type: "longtext" });
    await meta.createField(null, "memo", { key: "reply_to", label: "Reply to", type: "entity", settings: { targets: ["memo"] } });
    await meta.createField(null, "memo", { key: "about", label: "About", type: "entity", settings: { targets: ["version"] } });
    const memo = { ...DEFAULT_NOTE_MIRROR, type: "memo", fields: { body: "body", replyTo: "reply_to" }, states: {}, extraStates: {}, set: {} };
    const set = await call("admin", "PATCH", "/api/settings", { "review.noteMirror": memo });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const before = await linked(hex(1));
    await putRow("ann", note(hex(1), { text: "Edited after the switch", edited_at: Date.now() }));
    assert.deepEqual(await linked(hex(1)), before, "no second link, no memo for an already mirrored note");
    await putRow("ann", note(hex(7), { text: "New one" }));
    const [fresh] = (await db.pool.query("SELECT note_type FROM review_note_links WHERE row_id = $1", [hex(7)])).rows;
    assert.equal(fresh.note_type, "memo");
    assert.equal((await call("admin", "PATCH", "/api/settings", { "review.noteMirror": null })).status, 200);
  });

  test("a status change needs noteState on the review, and the review must be visible", async () => {
    const [link] = await linked(hex(1));
    const n = (await getNote("carl", link!.id))!;
    const refused = await batch("carl", [{ op: "update", type: "note", id: n.id, version: n.version, fields: { status: "done" } }]);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error.message, /noteState/);
    assert.equal((await getNote("carl", link!.id))!.fields.status, "open", "nothing stored");
    // Carl may still reply: replies need write.
    const ok = await batch("carl", [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, reply_to: { type: "note", id: link!.id }, body: "Noted" } }]);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // The source of a mirrored note: for those who see the review only.
    const src = await call("ann", "GET", `/api/review-notes/note/${link!.id}`);
    assert.deepEqual(src.body, { type: "version", id: ids.v1, field: "media", row: hex(1), reply: null });
    assert.equal((await call("client", "GET", `/api/review-notes/note/${link!.id}`)).status, 404);
    assert.equal((await call("ann", "GET", `/api/review-notes/note/${ok.body.records[0].id + 1000}`)).status, 404);
  });

  test("a note written in compare mirrors like any note; its source names the takes the reader can see (ADR-0111)", async () => {
    const v1 = `version/${ids.v1}/media`;
    const v2 = `version/${ids.v2}/media`;
    const hidden = "version/999999/media";
    const compare = { ids: [v2, v1, hidden, v1, "not an id", "version/1/no_such_field"], sel: v2, layout: "swipe", blend: "over", dir: "x", starts: {} };
    await putRow("ann", note(hex(40), { text: "Wipe: the new grade is warmer", ctx: { t: 1.5, hold: 0 }, compare }), ids.v2);
    const [link] = await linked(hex(40));
    assert.ok(link, "mirrored into a note record");
    const n = (await getNote("ann", link!.id))!;
    assert.deepEqual(n.fields.about, { type: "version", id: ids.v2 }, "on the selected layer's take");
    assert.equal(n.fields.body, "Wipe: the new grade is warmer");
    assert.deepEqual((await storedRow(hex(40), ids.v2)).data.compare, compare, "the row keeps FORMAT.md `compare` as written");
    const src = await call("ann", "GET", `/api/review-notes/note/${link!.id}`);
    assert.equal(src.status, 200, JSON.stringify(src.body));
    assert.deepEqual(src.body, {
      type: "version", id: ids.v2, field: "media", row: hex(40), reply: null,
      compare: { takes: [{ type: "version", id: ids.v2, field: "media" }, { type: "version", id: ids.v1, field: "media" }], at: 1.5 },
    });
    // One take left that the reader can see: no comparison to open.
    await putRow("ann", note(hex(41), { text: "Alone", compare: { ids: [v2, hidden], sel: v2 } }), ids.v2);
    const [alone] = await linked(hex(41));
    const src2 = await call("ann", "GET", `/api/review-notes/note/${alone!.id}`);
    assert.equal(src2.status, 200);
    assert.equal(src2.body.compare, undefined);
  });

  test("a deleted review note deletes its records, a revived one restores them", async () => {
    await putRow("ann", note(hex(2), { text: "Remove the wire" }));
    const row = await storedRow(hex(2));
    await putRow("ann", { ...row, data: { ...row.data, replies: [{ id: hex(200), text: "which one?", created: T0 + 1 }] } });
    const links = await linked(hex(2));
    assert.equal(links.length, 2);
    const del = await call("ann", "DELETE", `${review()}/rows/${hex(2)}?deletedAt=${Date.now()}`);
    assert.equal(del.status, 200);
    for (const l of links) assert.equal((await getNote("ann", l.id))!.deleted, true, `note ${l.id} deleted`);
    // Content edited after the delete brings the note back, its reply too.
    await putRow("ann", note(hex(2), { text: "Remove the wire, left side", edited_at: Date.now() + 5000, replies: [{ id: hex(200), text: "which one?", created: T0 + 1 }] }));
    for (const l of links) assert.equal((await getNote("ann", l.id))!.deleted, false, `note ${l.id} restored`);
    assert.equal((await getNote("ann", links[0]!.id))!.fields.body, "Remove the wire, left side");
  });

  test("merges and .srev imports mirror once; unknown authors stay in the text", async () => {
    const pkg = { format: "sight-review", version: 1, app: "Sight", author: "Zed", asset: { id: "x", name: "a.mov" }, annotations: [note(hex(3), { text: "Grade is off", author: "Zed" })], deleted: [] };
    assert.equal((await call("bob", "POST", `${review(ids.v2)}/import`, pkg)).status, 200);
    assert.equal((await call("bob", "POST", `${review(ids.v2)}/import`, pkg)).status, 200);
    const links = await linked(hex(3));
    assert.equal(links.length, 1);
    const n = (await getNote("ann", links[0]!.id))!;
    assert.equal(n.fields.body, "Zed: Grade is off");
    assert.equal(n.fields.author ?? null, null);
    assert.deepEqual(n.fields.about, { type: "version", id: ids.v2 });
    // Another user's name in a merge stays a name: Bob cannot make a note look written by Ann.
    await call("bob", "POST", `${review(ids.v2)}/merge`, { rows: [note(hex(4), { text: "Fine by me", author: "Ann" })] });
    const forged = (await getNote("ann", (await linked(hex(4)))[0]!.id))!;
    assert.equal(forged.fields.author ?? null, null);
    assert.equal(forged.fields.body, "Ann: Fine by me");
    // The writer's own name maps to their person; who writes next does not change the body.
    await call("bob", "POST", `${review(ids.v2)}/merge`, { rows: [note(hex(9), { text: "Mine", author: "Bob" })] });
    const own = (await getNote("bob", (await linked(hex(9)))[0]!.id))!;
    assert.deepEqual(own.fields.author, { type: "person", id: ids.bobP });
    assert.equal(own.fields.body, "Mine");
    await call("ann", "PUT", `${review(ids.v2)}/rows/${hex(9)}`, note(hex(9), { text: "Mine", author: "Bob", status: "done", status_at: Date.now() }));
    const later = (await getNote("bob", own.id))!;
    assert.equal(later.fields.status, "done");
    assert.equal(later.fields.body, "Mine");
    assert.equal(later.version, own.version + 1, "only the status changed");
  });

  test("with the mirror off nothing is mirrored; mirroring a review again catches up", async () => {
    assert.equal((await call("admin", "PATCH", "/api/settings", { "review.noteMirror": { ...DEFAULT_NOTE_MIRROR, enabled: false } })).status, 200);
    assert.deepEqual((await call("ann", "GET", "/api/review/note-mirror")).body.active, false);
    await putRow("ann", note(hex(5), { text: "Later" }));
    assert.equal((await linked(hex(5))).length, 0);
    assert.equal((await call("ann", "POST", `${review()}/mirror`)).status, 409);
    // The links still keep the review's fields from being changed here.
    const [first] = await linked(hex(1));
    const n = (await getNote("bob", first!.id))!;
    assert.equal((await batch("bob", [{ op: "update", type: "note", id: n.id, version: n.version, fields: { body: "rewritten" } }])).status, 400);
    assert.equal((await call("admin", "PATCH", "/api/settings", { "review.noteMirror": null })).status, 200);
    assert.equal((await call("client", "POST", `${review()}/mirror`)).status, 404);
    const r = await call("ann", "POST", `${review()}/mirror`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.notes >= 1);
    assert.equal((await linked(hex(5))).length, 1);
    // A second pass finds nothing to do.
    assert.deepEqual((await call("ann", "POST", `${review()}/mirror`)).body, { seq: null, notes: 0 });
  });
  test("a note's frame (ADR-0123): the source frame from the file's rate and the record's first frame, owned by the review", async () => {
    const schema = await new MetaService(db.pool).load();
    assert.deepEqual(resolveFrames(schema, DEFAULT_NOTE_MIRROR), { frame: "frame", frameEnd: "frame_end", startFrame: { version: "first_frame" } });
    // Roles left out take their defaults; null, a missing field or a field that is no number turns a role off.
    const { frame: _f, frameEnd: _e, ...older } = DEFAULT_NOTE_MIRROR.fields;
    assert.equal(resolveFrames(schema, { ...DEFAULT_NOTE_MIRROR, fields: older }).frame, "frame");
    assert.deepEqual(resolveFrames(schema, { ...DEFAULT_NOTE_MIRROR, fields: { ...older, frame: null } }), { frame: null, frameEnd: null, startFrame: { version: "first_frame" } });
    assert.equal(resolveFrames(schema, { ...DEFAULT_NOTE_MIRROR, fields: { ...older, frame: "subject" } }).frame, null);
    assert.deepEqual(resolveFrames(schema, { ...DEFAULT_NOTE_MIRROR, startFrame: { version: "nope", shot: "cut_in" } }).startFrame, { shot: "cut_in" });
    assert.ok("mirror" in resolveMirror(schema, { ...DEFAULT_NOTE_MIRROR, fields: { ...older, frame: "nope" } }), "a missing frame field never stops the mirror");
    assert.match(checkMirrorShape({ ...DEFAULT_NOTE_MIRROR, startFrame: { version: 3 } }) ?? "", /startFrame/);
    assert.deepEqual((await call("ann", "GET", "/api/review/note-mirror")).body.frames, { type: "note", frame: "frame", frameEnd: "frame_end", startFrame: { version: "first_frame" } });

    const file = Number((await db.pool.query("INSERT INTO files (storage, key, name, size, mime, sha256, status, kind, fps) VALUES ('disk', 'k/f1', 'f1.mov', 1, 'video/quicktime', '', 'ready', 'video', 24) RETURNING id")).rows[0].id);
    const made = await batch("admin", [{ op: "create", type: "version", fields: { project: { type: "project", id: ids.p }, code: "v3", first_frame: 1001, media: { id: file } } }]);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const v3 = made.body.records[0].id as number;
    await putRow("ann", note(hex(30), { text: "Flicker here", ctx: { t: 0.5 } }), v3);
    const [link] = await linked(hex(30));
    let n = (await getNote("ann", link!.id))!;
    assert.equal(n.fields.frame, 1013, "1001 + round(0.5 s × 24 fps)");
    assert.equal(n.fields.frame_end, null);
    // The frame is journaled with the note's create, in the review write's transaction.
    const ev = (await db.pool.query("SELECT changes FROM events WHERE entity_type = 'note' AND entity_id = $1 ORDER BY seq", [n.id])).rows;
    assert.deepEqual(ev[0].changes.frame, [null, 1013]);
    // The note moved to another time in the review: the frame follows.
    await putRow("ann", note(hex(30), { text: "Flicker here", ctx: { t: 1 }, edited_at: T0 + 5 }), v3);
    n = (await getNote("ann", link!.id))!;
    assert.equal(n.fields.frame, 1025);
    // A note with no time (a picture note) has no frame; neither does a file with no frame rate.
    await putRow("ann", note(hex(31), { text: "Still" }), v3);
    assert.equal((await getNote("ann", (await linked(hex(31)))[0]!.id))!.fields.frame, null);
    await putRow("ann", note(hex(32), { text: "No rate", ctx: { t: 2 } }));
    assert.equal((await getNote("ann", (await linked(hex(32)))[0]!.id))!.fields.frame, null);
    // The review owns the frame: changing it on the mirrored note is refused.
    const moved = await batch("bob", [{ op: "update", type: "note", id: n.id, version: n.version, fields: { frame: 1 } }]);
    assert.equal(moved.status, 400);
    assert.match(JSON.stringify(moved.body), /review screen/);
    // A note written in Coreline holds any frame or range, and filters see it.
    const own = await batch("bob", [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, body: "Range", about: { type: "version", id: v3 }, frame: 1010, frame_end: 1020 } }]);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    const hits = await call("bob", "POST", "/api/query", { type: "note", filter: { and: [{ field: "frame", op: "lte", value: 1015 }, { field: "frame_end", op: "gte", value: 1015 }] } });
    assert.deepEqual(hits.body.records.map((r: { fields: { body: string } }) => r.fields.body), ["Range"]);
  });
});
