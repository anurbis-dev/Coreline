// Client feedback (ADR-0099): decisions written into the configured field with the client's own access, client threads
// of note records, studio replies, and negative tests for every new path.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { checkSharingShape } from "./sharing-setting.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("client feedback setting", () => {
  test("decision and notes are checked for shape", () => {
    const base = { containers: [], items: {}, project: { fields: [] } };
    assert.equal(checkSharingShape({ ...base, items: { version: { fields: [], decision: { field: "client_status", approve: "a", changes: "b" } } } }), null);
    assert.match(String(checkSharingShape({ ...base, items: { version: { fields: [], decision: { field: "client_status", approve: "a", changes: "a" } } } })), /two different values/);
    assert.match(String(checkSharingShape({ ...base, items: { version: { fields: [], decision: { field: "x", approve: "a", changes: "b", extra: 1 } } } })), /decision/);
    assert.equal(checkSharingShape({ ...base, notes: null }), null);
    assert.match(String(checkSharingShape({ ...base, notes: { type: "note" } })), /notes must be/);
  });
});

describe("client feedback", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const v: Record<string, number> = {};

  const call = async (who: string | null, method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${tokens[who]}` } : {}, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const ok = <T extends { status: number; body: unknown }>(r: T, status = 200) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body as Record<string, any>;
  };
  const accept = async (login: string, name: string) => {
    const r = ok(await call("admin", "POST", "/api/admin/clients", { login, name }), 201);
    const token = String(r.invite.path).split("#")[1];
    tokens[login] = ok(await call(null, "POST", "/api/client/invite/accept", { token, password: `${login}-password-1`, returnToken: true })).token;
    return Number(r.user.id);
  };
  const version = async (id: number | undefined) => ok(await call("admin", "POST", "/api/query", { type: "version", filter: { field: "id", op: "is", value: id! }, limit: 1 })).records[0];
  /** "Show on client site", ticked or unticked through the ordinary batch route. */
  const setOnSite = async (id: number | undefined, on: boolean) => {
    const r = ok(await call("admin", "POST", "/api/query", { type: "playlist", filter: { field: "id", op: "is", value: id! }, limit: 1 })).records[0];
    ok(await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "playlist", id, version: r.version, fields: { client_review: on } }] }));
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms: new PermissionService(db.pool), secureCookies: false } });
    await app.ready();
    ids.admin = (await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true })).id;
    ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" })).id;
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    tokens.ann = (await auth.login("ann", "ann-password-1"))!.token;

    const p = ok(
      await call("admin", "POST", "/api/batch", {
        ops: [
          { op: "create", type: "project", ref: "m", fields: { name: "Moon", code: "moon" } },
          { op: "create", type: "version", ref: "v1", fields: { project: { type: "project", ref: "m" }, code: "v001", status: "rev" } },
          { op: "create", type: "version", ref: "v2", fields: { project: { type: "project", ref: "m" }, code: "v002", status: "rev" } },
          { op: "create", type: "version", ref: "v3", fields: { project: { type: "project", ref: "m" }, code: "v003 unshared" } },
          { op: "create", type: "version", ref: "v4", fields: { project: { type: "project", ref: "m" }, code: "v004 second list only" } },
          { op: "create", type: "version", ref: "v5", fields: { project: { type: "project", ref: "m" }, code: "v005 internal list" } },
        ],
      }),
    );
    [ids.moon, v.v1, v.v2, v.v3, v.v4, v.v5] = p.records.map((r: { id: number }) => r.id);
    const pl = ok(
      await call("admin", "POST", "/api/batch", {
        ops: [
          { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Acme dailies", versions: [{ type: "version", id: v.v1 }, { type: "version", id: v.v2 }] } },
          { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Beta dailies", client_review: true, versions: [{ type: "version", id: v.v1 }, { type: "version", id: v.v4 }] } },
          { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Internal", versions: [{ type: "version", id: v.v5 }] } },
        ],
      }),
    );
    [ids.acmeList, ids.betaList] = pl.records.map((r: { id: number }) => r.id);
    ids.acme = await accept("acme", "Acme Director");
    ids.acme2 = await accept("acme2", "Acme Producer");
    ids.beta = await accept("beta", "Beta Agency");
    ids.acmeGroup = ok(await call("admin", "POST", "/api/admin/client-groups", { project: ids.moon, name: "Acme" }), 201).group.id;
    ids.betaGroup = ok(await call("admin", "POST", "/api/admin/client-groups", { project: ids.moon, name: "Beta" }), 201).group.id;
    for (const [g, u] of [
      [ids.acmeGroup, ids.acme],
      [ids.acmeGroup, ids.acme2],
      [ids.betaGroup, ids.beta],
    ]) ok(await call("admin", "PUT", `/api/admin/client-groups/${g}/members/${u}`));
    // On the client site of Moon (both groups see both lists; each group has its own threads): one ticked on create,
    // one ticked later.
    await setOnSite(ids.acmeList, true);
    // An internal studio note on v1: never readable by a client.
    ids.internal = ok(await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.moon }, subject: "internal", body: "secret comp notes", about: { type: "version", id: v.v1 }, note_type: "internal" } }] })).records[0].id;
    // Studio automation reacts to the decision field (ADR-0087): nothing about statuses is hardcoded.
    ok(
      await call("admin", "POST", "/api/automation/rules", {
        key: "client_approves",
        name: "Client approval approves",
        type: "version",
        definition: { triggers: [{ on: "update", fields: ["client_status"] }], condition: { field: "client_status", op: "is", value: "approved" }, actions: [{ target: "self", set: { status: "apr" } }] },
      }),
      201,
    );
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("the sharing setting resolves the decision field and the notes", async () => {
    const r = ok(await call("admin", "GET", "/api/admin/client-sharing"));
    assert.deepEqual(r.items.version.decision, { field: "client_status", label: "Client status", approve: "approved", changes: "changes_requested", labels: { approve: "Approved", changes: "Changes requested" } });
    assert.equal(r.notes.type, "note");
    assert.deepEqual(r.problems, []);
  });

  test("a client approves with its own access; the write is journaled as the client and automation reacts", async () => {
    const before = ok(await call("acme", "GET", `/api/client/items/version/${v.v1}/feedback`));
    assert.equal(before.decision.current, null);
    assert.deepEqual(before.notes, []);
    const r = ok(await call("acme", "PUT", `/api/client/items/version/${v.v1}/decision`, { decision: "approve" }));
    assert.equal(r.decision.current, "approve");
    assert.deepEqual(r.decision.by, { name: "Acme Director", you: true });
    const rec = await version(v.v1);
    assert.equal(rec.fields.client_status, "approved");
    assert.equal(rec.fields.status, "apr", "the automation rule set the status");
    const ev = (await db.pool.query("SELECT actor_id, source, changes FROM events WHERE entity_type = 'version' AND entity_id = $1 AND changes ? 'client_status' ORDER BY seq DESC LIMIT 1", [v.v1])).rows[0];
    assert.equal(Number(ev.actor_id), ids.acme);
    assert.equal(ev.source, "client");
    assert.deepEqual(ev.changes.client_status, [null, "approved"]);
    // A fellow group member sees who decided; another client's group sees only that a client did.
    assert.deepEqual(ok(await call("acme2", "GET", `/api/client/items/version/${v.v1}/feedback`)).decision.by, { name: "Acme Director", you: false });
    assert.deepEqual(ok(await call("beta", "GET", `/api/client/items/version/${v.v1}/feedback`)).decision.by, { otherClient: true });
  });

  test("a client requests changes with a comment: one transaction writes the field, the note and its thread link", async () => {
    const r = ok(await call("acme", "PUT", `/api/client/items/version/${v.v2}/decision`, { decision: "changes", comment: "Warmer grade please.\nAnd less grain." }));
    assert.equal(r.decision.current, "changes");
    assert.equal(r.notes.length, 1);
    assert.equal(r.notes[0].text, "Warmer grade please.\nAnd less grain.");
    assert.deepEqual(r.notes[0].author, { name: "Acme Director", you: true });
    ids.comment = r.notes[0].id;
    const note = ok(await call("admin", "POST", "/api/query", { type: "note", filter: { field: "id", op: "is", value: ids.comment }, limit: 1 })).records[0];
    assert.equal(note.fields.subject, "Warmer grade please.");
    assert.equal(note.fields.note_type, "client");
    assert.deepEqual(note.fields.about, { type: "version", id: v.v2 });
    assert.equal(note.fields.author, null, "a client is not a person");
    // One database transaction: the batch's events and, right after them, the thread link's (a journal transaction of its own).
    const seqs = (await db.pool.query("SELECT seq FROM events WHERE (entity_type = 'version' AND entity_id = $1 AND changes ? 'client_status') OR (entity_type = 'note' AND entity_id = $2) OR (entity_type = '_client_note' AND entity_id = $2) ORDER BY seq", [v.v2, ids.comment])).rows.map((x) => Number(x.seq));
    assert.deepEqual(seqs, [seqs[0], seqs[0]! + 1, seqs[0]! + 2], "decision, note and thread link are journaled together");
    // The decision can change.
    assert.equal(ok(await call("acme2", "PUT", `/api/client/items/version/${v.v2}/decision`, { decision: "approve" })).decision.current, "approve");
    assert.equal(ok(await call("acme2", "PUT", `/api/client/items/version/${v.v2}/decision`, { decision: "changes" })).decision.by.name, "Acme Producer");
  });

  test("studio readers see client notes and decisions marked from the client, and reply client-visibly", async () => {
    const f = ok(await call("admin", "GET", `/api/client-feedback/version/${v.v2}`));
    assert.equal(f.enabled, true);
    assert.deepEqual(f.sharedWith, [{ id: ids.acmeGroup, name: "Acme" }, { id: ids.betaGroup, name: "Beta" }]);
    assert.equal(f.decision.current, "changes");
    assert.deepEqual(f.decision.by, { id: ids.acme2, name: "Acme Producer", client: true });
    assert.equal(f.notes.length, 1);
    assert.deepEqual(f.notes[0].author, { id: ids.acme, name: "Acme Director", client: true });
    assert.deepEqual(f.notes[0].group, { id: ids.acmeGroup, name: "Acme" });
    const r = ok(await call("admin", "POST", `/api/client-feedback/version/${v.v2}/replies`, { text: "On it, v003 tomorrow.", replyTo: ids.comment }), 201);
    const reply = r.notes.find((n: { text: string }) => n.text === "On it, v003 tomorrow.");
    assert.equal(reply.replyTo, ids.comment);
    assert.deepEqual(reply.group, { id: ids.acmeGroup, name: "Acme" });
    ids.reply = reply.id;
    // The client sees the reply as the studio's, in its thread; the internal note on v1 never shows.
    const c = ok(await call("acme", "GET", `/api/client/items/version/${v.v2}/feedback`));
    assert.deepEqual(
      c.notes.map((n: { id: number; author: unknown; replyTo: number | null }) => [n.id, n.author, n.replyTo]),
      [
        [ids.comment, { name: "Acme Director", you: true }],
        [ids.reply, { studio: true }, ids.comment],
      ].map((x) => (x.length === 2 ? [...x, null] : x)),
    );
    // A client replies in the thread.
    const cr = ok(await call("acme2", "POST", `/api/client/items/version/${v.v2}/notes`, { text: "Thanks!", replyTo: ids.reply }), 201);
    assert.equal(cr.notes.at(-1).replyTo, ids.reply);
  });

  test("a client never reads internal notes, other groups' threads, or notes turned internal", async () => {
    const acme = ok(await call("acme", "GET", `/api/client/items/version/${v.v1}/feedback`));
    assert.ok(!JSON.stringify(acme).includes("secret comp notes"));
    // Beta writes on v1, shared with both groups: Acme does not see Beta's thread, and the other way round.
    const b = ok(await call("beta", "POST", `/api/client/items/version/${v.v1}/notes`, { text: "Beta thinks the logo is small" }), 201);
    const betaNote = b.notes[0].id;
    ok(await call("acme", "POST", `/api/client/items/version/${v.v1}/notes`, { text: "Acme likes it" }), 201);
    const a = ok(await call("acme", "GET", `/api/client/items/version/${v.v1}/feedback`));
    assert.deepEqual(a.notes.map((n: { text: string }) => n.text), ["Acme likes it"]);
    ids.acmeOnV1 = a.notes[0].id;
    assert.deepEqual(ok(await call("beta", "GET", `/api/client/items/version/${v.v1}/feedback`)).notes.map((n: { text: string }) => n.text), ["Beta thinks the logo is small"]);
    // Replying into another group's thread or to the internal note is refused as if it did not exist.
    assert.equal((await call("acme", "POST", `/api/client/items/version/${v.v1}/notes`, { text: "x", replyTo: betaNote })).status, 404);
    assert.equal((await call("acme", "POST", `/api/client/items/version/${v.v1}/notes`, { text: "x", replyTo: ids.internal })).status, 404);
    // The studio turns the reply internal: it leaves the client's thread at once.
    const reply = ok(await call("admin", "POST", "/api/query", { type: "note", filter: { field: "id", op: "is", value: ids.reply }, limit: 1 })).records[0];
    ok(await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "note", id: ids.reply, version: reply.version, fields: { note_type: "internal" } }] }));
    const after = ok(await call("acme", "GET", `/api/client/items/version/${v.v2}/feedback`));
    assert.ok(!after.notes.some((n: { id: number }) => n.id === ids.reply));
    assert.ok(after.notes.every((n: { replyTo: number | null }) => n.replyTo !== ids.reply), "no reply points at a hidden note");
  });

  test("a client cannot decide or write on an unshared item, nor write any other field", async () => {
    for (const id of [v.v3, v.v5, 999999]) {
      assert.equal((await call("acme", "PUT", `/api/client/items/version/${id}/decision`, { decision: "approve" })).status, 404, `decision on ${id}`);
      assert.equal((await call("acme", "POST", `/api/client/items/version/${id}/notes`, { text: "x" })).status, 404, `note on ${id}`);
      assert.equal((await call("acme", "GET", `/api/client/items/version/${id}/feedback`)).status, 404, `feedback on ${id}`);
    }
    // A container is not an item.
    assert.equal((await call("acme", "PUT", `/api/client/items/playlist/${ids.acmeList}/decision`, { decision: "approve" })).status, 404);
    // Only the two decisions, no free value, no other field, no extra keys.
    assert.equal((await call("acme", "PUT", `/api/client/items/version/${v.v1}/decision`, { decision: "apr" })).status, 400);
    // Extra keys are dropped by the route schema: they cannot name another field or another audience.
    const statusBefore = (await version(v.v1)).fields.status;
    ok(await call("acme", "PUT", `/api/client/items/version/${v.v1}/decision`, { decision: "approve", field: "status", status: "omt" }));
    assert.equal((await version(v.v1)).fields.status, statusBefore);
    const odd = ok(await call("acme", "POST", `/api/client/items/version/${v.v1}/notes`, { text: "typed note", note_type: "internal", about: { type: "version", id: v.v3 } }), 201);
    const oddNote = ok(await call("admin", "POST", "/api/query", { type: "note", filter: { field: "id", op: "is", value: odd.notes.at(-1).id }, limit: 1 })).records[0];
    assert.deepEqual([oddNote.fields.note_type, oddNote.fields.about], ["client", { type: "version", id: v.v1 }]);
    assert.equal((await call("acme", "POST", `/api/client/items/version/${v.v1}/notes`, { text: "   " })).status, 400);
    // The studio write paths stay closed to a client: batch, query of notes, studio feedback and replies.
    assert.equal((await call("acme", "POST", "/api/batch", { ops: [{ op: "update", type: "version", id: v.v1, fields: { client_status: "changes_requested" } }] })).status, 403);
    assert.equal((await call("acme", "POST", "/api/query", { type: "note", limit: 10 })).status, 403);
    assert.equal((await call("acme", "GET", `/api/client-feedback/version/${v.v1}`)).status, 403);
    assert.equal((await call("acme", "POST", `/api/client-feedback/version/${v.v1}/replies`, { text: "x" })).status, 403);
    assert.equal((await call("acme", "GET", `/api/client-feedback/containers/playlist/${ids.acmeList}`)).status, 403);
    assert.equal((await call("acme", "GET", `/api/review-notes/version/${v.v1}`)).status, 403);
    // Unticking the box: what only that list held is gone for every client at the next request; what another ticked
    // list holds stays.
    await setOnSite(ids.betaList, false);
    for (const who of ["beta", "acme"]) {
      assert.equal((await call(who, "GET", `/api/client/items/version/${v.v4}/feedback`)).status, 404);
      assert.equal((await call(who, "PUT", `/api/client/items/version/${v.v4}/decision`, { decision: "changes" })).status, 404);
    }
    ok(await call("beta", "GET", `/api/client/items/version/${v.v1}/feedback`));
    assert.deepEqual(ok(await call("admin", "GET", `/api/client-feedback/version/${v.v4}`)).sharedWith, []);
    await setOnSite(ids.betaList, true);
    ok(await call("beta", "GET", `/api/client/items/version/${v.v4}/feedback`));
  });

  test("studio replies respect the studio reader's own rights and the item's groups", async () => {
    // Ann has no role: she cannot see versions, so neither the feedback nor a reply.
    assert.equal((await call("ann", "GET", `/api/client-feedback/version/${v.v1}`)).status, 404);
    assert.equal((await call("ann", "POST", `/api/client-feedback/version/${v.v1}/replies`, { text: "x" })).status, 404);
    // A new note for a group that does not see the item (none such: a guessed id) is refused; for Beta it lands in
    // Beta's thread only.
    assert.equal((await call("admin", "POST", `/api/client-feedback/version/${v.v2}/replies`, { text: "x", group: 999999 })).status, 400);
    assert.equal((await call("admin", "POST", `/api/client-feedback/version/${v.v5}/replies`, { text: "x", group: ids.betaGroup })).status, 400);
    ok(await call("admin", "POST", `/api/client-feedback/version/${v.v1}/replies`, { text: "For Beta only", group: ids.betaGroup }), 201);
    assert.ok(ok(await call("beta", "GET", `/api/client/items/version/${v.v1}/feedback`)).notes.some((n: { text: string }) => n.text === "For Beta only"));
    assert.ok(!ok(await call("acme", "GET", `/api/client/items/version/${v.v1}/feedback`)).notes.some((n: { text: string }) => n.text === "For Beta only"));
    // Replying to an internal note through the client path is refused (it is not in a client thread).
    assert.equal((await call("admin", "POST", `/api/client-feedback/version/${v.v1}/replies`, { text: "x", replyTo: ids.internal })).status, 404);
  });

  test("the container summary lists each item's decision and client notes", async () => {
    const r = ok(await call("admin", "GET", `/api/client-feedback/containers/playlist/${ids.acmeList}`));
    assert.deepEqual(r.sharedWith, [{ id: ids.acmeGroup, name: "Acme" }, { id: ids.betaGroup, name: "Beta" }]);
    assert.deepEqual(r.items.map((i: { id: number; decision: { current: string } }) => [i.id, i.decision.current]), [
      [v.v1, "approve"],
      [v.v2, "changes"],
    ]);
    assert.equal((await call("admin", "GET", `/api/client-feedback/containers/version/${v.v1}`)).status, 400);
  });

  test("the studio is told only about shares a client sees: a list's link to another project's record shares nothing", async () => {
    const other = ok(await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", ref: "s", fields: { name: "Sun", code: "sun" } }, { op: "create", type: "version", fields: { project: { type: "project", ref: "s" }, code: "sun v001" } }] }));
    const sunVersion = other.records[1].id;
    const list = ok(await call("admin", "POST", "/api/query", { type: "playlist", filter: { field: "id", op: "is", value: ids.acmeList }, limit: 1 })).records[0];
    ok(await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "playlist", id: ids.acmeList, version: list.version, fields: { versions: [...list.fields.versions, { type: "version", id: sunVersion }] } }] }));
    assert.deepEqual(ok(await call("admin", "GET", `/api/client-feedback/version/${sunVersion}`)).sharedWith, []);
    assert.equal((await call("admin", "POST", `/api/client-feedback/version/${sunVersion}/replies`, { text: "x", group: ids.acmeGroup })).status, 400);
    assert.equal((await call("acme", "GET", `/api/client/items/version/${sunVersion}/feedback`)).status, 404);
  });
});
