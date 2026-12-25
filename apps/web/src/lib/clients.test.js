import { test } from "node:test";
import assert from "node:assert/strict";
import { clientReadable, containerCandidates, inviteState, isContainer, readableKeys, sharedWith, shareChanges, sharePath, shareStates, sharingSetting } from "./clients.js";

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

/**
 * @param {number} id
 * @param {number} project
 * @param {string} name
 * @param {{ type: string, id: number }[]} [shared]
 * @returns {import("./clients.js").ClientGroup}
 */
const group = (id, project, name, shared = []) => ({
  id,
  project,
  name,
  createdAt: "2026-12-20T00:00:00Z",
  members: [],
  shares: shared.map((s) => ({ ...s, sharedAt: "2026-12-21T00:00:00Z", sharedBy: 1 })),
});

test("which groups share a record, by name", () => {
  const groups = [group(1, 10, "Zeta", [{ type: "playlist", id: 5 }]), group(2, 10, "Acme", [{ type: "playlist", id: 5 }]), group(3, 10, "Other", [{ type: "playlist", id: 6 }])];
  assert.deepEqual(sharedWith(groups, { type: "playlist", id: 5 }).map((g) => g.name), ["Acme", "Zeta"]);
  assert.deepEqual(sharedWith(groups, { type: "version", id: 5 }), [], "the type counts, not only the id");
});

test("share states count only the records of the group's own project", () => {
  const records = [
    { type: "playlist", id: 5, projectId: 10 },
    { type: "playlist", id: 6, projectId: 10 },
    { type: "playlist", id: 7, projectId: 20 },
  ];
  const states = shareStates([group(1, 10, "A", [{ type: "playlist", id: 5 }]), group(2, 10, "B", [{ type: "playlist", id: 5 }, { type: "playlist", id: 6 }]), group(3, 20, "C")], records);
  assert.deepEqual(states.get(1), { shared: 1, of: 2, state: "some" });
  assert.deepEqual(states.get(2), { shared: 2, of: 2, state: "all" });
  assert.deepEqual(states.get(3), { shared: 0, of: 1, state: "none" });
});

test("share changes: checked shares what is missing, unchecked unshares, indeterminate changes nothing", () => {
  const records = [
    { type: "playlist", id: 5, projectId: 10 },
    { type: "playlist", id: 6, projectId: 10 },
    { type: "playlist", id: 7, projectId: 20 },
  ];
  const a = group(1, 10, "A", [{ type: "playlist", id: 5 }]);
  const b = group(2, 10, "B", [{ type: "playlist", id: 5 }, { type: "playlist", id: 6 }]);
  const c = group(3, 20, "C", [{ type: "playlist", id: 7 }]);
  const d = group(4, 10, "D", [{ type: "playlist", id: 6 }]);
  const changes = shareChanges([a, b, c, d], records, new Map([[1, true], [2, false], [3, true], [4, null]]));
  assert.deepEqual(
    changes.map((x) => `${x.op} ${x.group.name} ${x.record.type}:${x.record.id}`),
    ["share A playlist:6", "unshare B playlist:5", "unshare B playlist:6"],
    "C already shares its project's record; D was left indeterminate; no record crosses projects",
  );
  assert.equal(sharePath(changes[0]), "/admin/client-groups/1/shares/playlist/6");
  assert.deepEqual(shareChanges([a], [...records, records[1]], new Map([[1, true]])).length, 1, "a record listed twice is shared once");
  assert.deepEqual(shareChanges([a], records, new Map()), [], "a group not in the choice is left alone");
});

test("a type is a container when the resolved setting lists it", () => {
  const sharing = { containers: [{ type: "playlist", items: "versions", itemType: "version", fields: [] }], items: {}, project: { fields: [] }, problems: [] };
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

test("the setting from the editor keeps item lists for the held types only", () => {
  const s = schema();
  const out = sharingSetting(
    {
      containers: [
        { type: "playlist", items: "versions", fields: ["code"] },
        { type: "playlist", items: "versions", fields: ["other"] },
      ],
      items: { version: { fields: ["code", "media"] }, shot: { fields: ["code"] } },
      project: { fields: ["name"] },
    },
    s,
  );
  assert.deepEqual(out, { containers: [{ type: "playlist", items: "versions", fields: ["code"] }], items: { version: { fields: ["code", "media"] } }, project: { fields: ["name"] } });
  assert.deepEqual(sharingSetting({ containers: [{ type: "playlist", items: "versions", fields: [] }], items: {}, project: { fields: [] } }, s).items, { version: { fields: [] } }, "a newly held type starts with no fields");
  // The decision field and the client notes part (ADR-0099) survive a save from the editor.
  const decision = { field: "client_status", approve: "approved", changes: "changes_requested" };
  const notes = { type: "note", anchor: "about", body: "body", subject: null, replyTo: null, audience: "note_type", client: "client" };
  const kept = sharingSetting({ containers: [{ type: "playlist", items: "versions", fields: [] }], items: { version: { fields: ["code"], decision } }, project: { fields: [] }, notes }, s);
  assert.deepEqual([kept.items.version, kept.notes], [{ fields: ["code"], decision }, notes]);
});

test("readable keys keep the schema's order and drop what clients may not read", () => {
  const version = schema().entityTypes.find((x) => x.key === "version");
  assert.deepEqual(readableKeys(["media", "shot", "gone", "code"], version), ["code", "media"]);
});

test("the last loaded groups stay known while a newer read runs, and a change announces itself", async () => {
  const { forgetClientGroups, knownClientGroups, loadClientGroups, CLIENT_SHARES_EVENT } = await import("./clients.js");
  const realFetch = globalThis.fetch;
  const hadWindow = "window" in globalThis;
  const target = new EventTarget();
  /** @type {any} */ (globalThis).window = target;
  /** @type {((v: Response) => void)[]} */
  const pending = [];
  globalThis.fetch = /** @type {any} */ (() => new Promise((resolve) => pending.push(resolve)));
  const answer = (/** @type {string} */ name) => new Response(JSON.stringify({ groups: [group(1, 77, name)] }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const first = loadClientGroups(77);
    assert.equal(knownClientGroups(77), null, "nothing is known before the first answer");
    pending.shift()?.(answer("Acme"));
    assert.equal((await first)[0]?.name, "Acme");
    assert.equal(loadClientGroups(77), first, "loaded once");
    const heard = [];
    target.addEventListener(CLIENT_SHARES_EVENT, (e) => heard.push(/** @type {CustomEvent} */ (e).detail.project));
    forgetClientGroups(77);
    assert.deepEqual(heard, [77]);
    const second = loadClientGroups(77);
    assert.notEqual(second, first, "read again after a change");
    assert.equal(knownClientGroups(77)?.[0]?.name, "Acme", "the last answer stays while the new one loads");
    pending.shift()?.(answer("Acme Ltd"));
    await second;
    assert.equal(knownClientGroups(77)?.[0]?.name, "Acme Ltd");
    const third = loadClientGroups(77, true);
    assert.notEqual(third, second, "fresh reads again");
    pending.shift()?.(new Response(JSON.stringify({ error: { code: "internal" } }), { status: 500 }));
    await assert.rejects(third);
    assert.equal(knownClientGroups(77)?.[0]?.name, "Acme Ltd", "a failed read keeps what was known");
  } finally {
    globalThis.fetch = realFetch;
    if (!hadWindow) delete (/** @type {any} */ (globalThis).window);
  }
});
