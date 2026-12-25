import { test } from "node:test";
import assert from "node:assert/strict";
import { clientReadable, containerCandidates, flagCandidates, inviteState, isContainer, onSiteFilter, readableKeys, sharingSetting } from "./clients.js";

const NOW = Date.parse("2026-12-25T12:00:00Z");

/** @param {Partial<import("./clients.js").ClientAccount>} o */
const account = (o = {}) => ({
  user: { id: 1, login: "jane", name: "Jane", email: null, active: true, kind: "client" },
  createdAt: "2026-12-20T00:00:00Z",
  lastSignInAt: null,
  invite: null,
  groups: [],
  ...o,
});

test("an account's invite state: deactivated, link waiting, signed in, or a new link needed", () => {
  assert.equal(inviteState(account({ invite: { expiresAt: "2026-12-26T00:00:00Z" } }), NOW), "pending");
  assert.equal(inviteState(account(), NOW), "expired", "never signed in and no link: the link was used up, replaced or expired");
  assert.equal(inviteState(account({ lastSignInAt: "2026-12-21T00:00:00Z" }), NOW), "signedIn");
  // A new link for someone who signed in before (a forgotten password) is waiting until it is used.
  assert.equal(inviteState(account({ lastSignInAt: "2026-12-21T00:00:00Z", invite: { expiresAt: "2026-12-26T00:00:00Z" } }), NOW), "pending");
  // The page stayed open past the expiry: it no longer says the link works.
  assert.equal(inviteState(account({ invite: { expiresAt: "2026-12-25T11:59:59Z" } }), NOW), "expired");
  const off = account({ invite: { expiresAt: "2026-12-26T00:00:00Z" } });
  off.user.active = false;
  assert.equal(inviteState(off, NOW), "deactivated");
});

test("the containers on a project's client site: the flag on, in that project", () => {
  const c = { type: "playlist", items: "versions", itemType: "version", flag: "client_review", fields: [] };
  assert.deepEqual(onSiteFilter(c, 10), { and: [{ field: "project", op: "is", value: { type: "project", id: 10 } }, { field: "client_review", op: "is", value: true }] });
});

test("a type is a container when the resolved setting lists it", () => {
  const sharing = { containers: [{ type: "playlist", items: "versions", itemType: "version", flag: "client_review", fields: [] }], items: {}, project: { fields: [] }, problems: [] };
  assert.equal(isContainer(sharing, "playlist"), true);
  assert.equal(isContainer(sharing, "version"), false);
  assert.equal(isContainer(null, "playlist"), false);
});

/** @returns {import("./schema.js").Field} */
const field = (/** @type {Partial<import("./schema.js").Field>} */ o) => ({ key: "x", label: "X", type: "text", required: false, filterable: true, unique: false, builtin: false, description: "", ...o });

test("clients read stored fields only: no links, computed, finance or built-in fields", () => {
  assert.equal(clientReadable(field({ type: "text" })), true);
  assert.equal(clientReadable(field({ type: "file" })), true);
  assert.equal(clientReadable(field({ type: "entity" })), false);
  assert.equal(clientReadable(field({ type: "multi_entity" })), false);
  assert.equal(clientReadable(field({ type: "number", computed: true })), false);
  assert.equal(clientReadable(field({ type: "number", settings: { finance: true } })), false);
  assert.equal(clientReadable(field({ type: "date", builtin: true })), false);
  assert.equal(clientReadable(field({ type: "rollup" })), false);
});

/** @returns {import("./schema.js").Schema} */
const schema = () => ({
  version: 1,
  statusLists: {},
  entityTypes: [
    /** @type {any} */ ({ key: "project", label: "Project", labelPlural: "Projects", projectScoped: false, fields: [field({ key: "name" }), field({ key: "budget", type: "number", settings: { finance: true } })] }),
    /** @type {any} */ ({
      key: "playlist",
      label: "Playlist",
      labelPlural: "Playlists",
      projectScoped: true,
      fields: [
        field({ key: "code" }),
        field({ key: "versions", type: "multi_entity", targets: ["version"] }),
        field({ key: "mixed", type: "multi_entity", targets: ["version", "shot"] }),
        field({ key: "people", type: "multi_entity", targets: ["person"] }),
        field({ key: "rolled", type: "multi_entity", targets: ["version"], computed: true }),
        field({ key: "locked", type: "checkbox" }),
        field({ key: "client_review", type: "checkbox" }),
        field({ key: "all_approved", type: "checkbox", computed: true }),
      ],
    }),
    /** @type {any} */ ({ key: "version", label: "Version", labelPlural: "Versions", projectScoped: true, fields: [field({ key: "code" }), field({ key: "media", type: "file" }), field({ key: "shot", type: "entity", targets: ["shot"] })] }),
    /** @type {any} */ ({ key: "shot", label: "Shot", labelPlural: "Shots", projectScoped: true, fields: [field({ key: "code" })] }),
    /** @type {any} */ ({ key: "person", label: "Person", labelPlural: "People", projectScoped: false, fields: [field({ key: "name" })] }),
  ],
});

test("container candidates: a stored list of links to one project type", () => {
  assert.deepEqual(
    containerCandidates(schema()).map((c) => `${c.type.key}.${c.field.key}→${c.itemType.key}`),
    ["playlist.versions→version"],
    "not a list to two types, to a studio-wide type, or a computed list",
  );
});

test("flag candidates: stored checkboxes of the type, client_review first", () => {
  const playlist = schema().entityTypes.find((x) => x.key === "playlist");
  assert.deepEqual(flagCandidates(playlist).map((f) => f.key), ["client_review", "locked"], "not a computed checkbox");
  assert.deepEqual(flagCandidates(undefined), []);
});

test("the setting from the editor keeps item lists for the held types only", () => {
  const s = schema();
  const out = sharingSetting(
    {
      containers: [
        { type: "playlist", items: "versions", flag: "client_review", fields: ["code"] },
        { type: "playlist", items: "versions", flag: "locked", fields: ["other"] },
      ],
      items: { version: { fields: ["code", "media"] }, shot: { fields: ["code"] } },
      project: { fields: ["name"] },
    },
    s,
  );
  assert.deepEqual(out, { containers: [{ type: "playlist", items: "versions", flag: "client_review", fields: ["code"] }], items: { version: { fields: ["code", "media"] } }, project: { fields: ["name"] } });
  assert.deepEqual(sharingSetting({ containers: [{ type: "playlist", items: "versions", flag: "client_review", fields: [] }], items: {}, project: { fields: [] } }, s).items, { version: { fields: [] } }, "a newly held type starts with no fields");
  // The decision field and the client notes part (ADR-0099) survive a save from the editor.
  const decision = { field: "client_status", approve: "approved", changes: "changes_requested" };
  const notes = { type: "note", anchor: "about", body: "body", subject: null, replyTo: null, audience: "note_type", client: "client" };
  const kept = sharingSetting({ containers: [{ type: "playlist", items: "versions", flag: "client_review", fields: [] }], items: { version: { fields: ["code"], decision } }, project: { fields: [] }, notes }, s);
  assert.deepEqual([kept.items.version, kept.notes], [{ fields: ["code"], decision }, notes]);
});

test("readable keys keep the schema's order and drop what clients may not read", () => {
  const version = schema().entityTypes.find((x) => x.key === "version");
  assert.deepEqual(readableKeys(["media", "shot", "gone", "code"], version), ["code", "media"]);
});

