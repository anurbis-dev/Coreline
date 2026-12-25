import { test } from "node:test";
import assert from "node:assert/strict";
import { clientHref, clientLanding, inviteFailure, inviteToken, isClientAccount, mediaFieldOf, neighbours, recordName, resolveClientRoute, safeClientNext, shownFields, threads } from "./client-site.js";

/** @type {import("./client-site.js").ClientTypes} */
const types = {
  project: { label: "Project", labelPlural: "Projects", displayField: "name", fields: [{ key: "name", label: "Name", type: "text" }] },
  playlist: { label: "Playlist", labelPlural: "Playlists", displayField: "code", fields: [{ key: "code", label: "Code", type: "text" }, { key: "date", label: "Date", type: "datetime" }, { key: "description", label: "Description", type: "longtext" }] },
  version: {
    label: "Version",
    labelPlural: "Versions",
    displayField: null,
    fields: [
      { key: "thumbnail", label: "Thumbnail", type: "image" },
      { key: "code", label: "Code", type: "text" },
      { key: "media", label: "Media", type: "file" },
      { key: "frames", label: "Frames", type: "number" },
      { key: "description", label: "Description", type: "longtext" },
    ],
  },
};

test("client routes resolve with checked parameters", () => {
  assert.deepEqual(resolveClientRoute("/client"), { page: "home", public: false, params: {} });
  assert.deepEqual(resolveClientRoute("/client/"), { page: "home", public: false, params: {} });
  assert.deepEqual(resolveClientRoute("/client/invite"), { page: "invite", public: true, params: {} });
  assert.deepEqual(resolveClientRoute("/client/login"), { page: "signIn", public: true, params: {} });
  assert.deepEqual(resolveClientRoute("/client/playlist/12"), { page: "container", public: false, params: { type: "playlist", id: 12 } });
  assert.deepEqual(resolveClientRoute("/client/playlist/12/review/7"), { page: "review", public: false, params: { type: "playlist", id: 12, item: 7 } });
  for (const bad of ["/client/Playlist/1", "/client/playlist/0", "/client/playlist/-1", "/client/playlist/1e3", "/client/playlist/01", "/client/playlist/1/review/x", "/client/playlist/1/other/2", "/projects/1", "/client/a/b/c/d/e"]) {
    assert.equal(resolveClientRoute(bad), null, bad);
  }
});

test("links between client pages", () => {
  assert.equal(clientHref.home(), "/client");
  assert.equal(clientHref.container("playlist", 3), "/client/playlist/3");
  assert.equal(clientHref.review("playlist", 3, 9), "/client/playlist/3/review/9");
  assert.equal(clientHref.signIn(), "/client/login");
  assert.equal(clientHref.signIn("/client"), "/client/login");
  assert.equal(clientHref.signIn("/client/playlist/3"), "/client/login?next=%2Fclient%2Fplaylist%2F3");
});

test("after signing in a client returns only to a client page", () => {
  assert.equal(safeClientNext("/client/playlist/3/review/9"), "/client/playlist/3/review/9");
  assert.equal(safeClientNext("/client/playlist/3?x=1"), "/client/playlist/3?x=1");
  for (const bad of [null, "", "/", "/projects/1", "/admin", "//evil.example/client", "/\\evil", "https://evil.example/client", "/client/login", "/client/invite#tok", "/client/x/y/z/w/v"]) {
    assert.equal(safeClientNext(bad), "/client", String(bad));
  }
});

test("a client account in the studio app goes to the client page it is on or asked for, never a studio page", () => {
  assert.equal(clientLanding("/client/playlist/3", null), "/client/playlist/3");
  assert.equal(clientLanding("/login?next=%2Fclient%2Fplaylist%2F3", "/client/playlist/3"), "/client/playlist/3");
  assert.equal(clientLanding("/projects/1", null), "/client");
  assert.equal(clientLanding("/login?next=%2Fprojects%2F1", "/projects/1"), "/client");
  assert.equal(clientLanding("/client/login", null), "/client");
  assert.equal(clientLanding("/clients", null), "/client");
});

test("the invite token comes from the fragment and must look like one", () => {
  assert.equal(inviteToken("#cli_abcDEF123-_x"), "cli_abcDEF123-_x");
  assert.equal(inviteToken("cli_abcDEF123"), "cli_abcDEF123");
  for (const bad of ["", "#", "#short", "#has space here", "#<script>", `#${"a".repeat(201)}`]) assert.equal(inviteToken(bad), null, bad);
});

test("a failed accept maps to an honest state", () => {
  assert.equal(inviteFailure({ status: 404, code: "invite_invalid" }), "invalid");
  assert.equal(inviteFailure({ status: 400, code: "invalid" }), "password");
  assert.equal(inviteFailure({ status: 429, code: "too_many_attempts" }), "busy");
  assert.equal(inviteFailure({ status: 0, code: "network" }), "network");
  assert.equal(inviteFailure({ status: 500, code: "internal" }), "unknown");
  assert.equal(inviteFailure(new Error("x")), "unknown");
});

test("a record is named by its visible display field, else by type and id", () => {
  assert.equal(recordName(types, "playlist", { id: 3, fields: { code: " Client dailies " } }), "Client dailies");
  assert.equal(recordName(types, "playlist", { id: 3, fields: { code: "" } }), "Playlist 3");
  assert.equal(recordName(types, "version", { id: 9, fields: { code: "v001" } }), "Version 9");
  assert.equal(recordName(undefined, "shot", { id: 2 }), "shot 2");
});

test("a page prints visible text fields with values, never files, pictures or links", () => {
  const rows = shownFields(types, "version", { code: "v001", media: { id: 4 }, thumbnail: { id: 5 }, frames: 48, description: "" }, { locale: "en" });
  assert.deepEqual(rows.map((r) => [r.key, r.text]), [["code", "v001"], ["frames", "48"]]);
  assert.deepEqual(shownFields(types, "playlist", { code: "x", description: "for Acme" }).map((r) => r.key), ["description"], "the display field is the title");
  assert.deepEqual(shownFields(types, "version", { code: "v001" }, { skip: ["code"] }), []);
  assert.deepEqual(shownFields(types, "nothing", { a: 1 }), []);
});

test("an item plays its first visible file field, else a picture", () => {
  assert.equal(mediaFieldOf(types, "version"), "media");
  assert.equal(mediaFieldOf({ v: { label: "V", labelPlural: "V", displayField: null, fields: [{ key: "still", label: "Still", type: "image" }] } }, "v"), "still");
  assert.equal(mediaFieldOf(types, "playlist"), null);
});

test("neighbours in the list", () => {
  const items = [{ id: 5 }, { id: 2 }, { id: 9 }];
  assert.deepEqual(neighbours(items, 5), { index: 0, prev: null, next: { id: 2 } });
  assert.deepEqual(neighbours(items, 2), { index: 1, prev: { id: 5 }, next: { id: 9 } });
  assert.deepEqual(neighbours(items, 9), { index: 2, prev: { id: 2 }, next: null });
  assert.deepEqual(neighbours(items, 4), { index: -1, prev: null, next: null });
});

test("only client accounts belong on the client site", () => {
  assert.equal(isClientAccount({ kind: "client" }), true);
  assert.equal(isClientAccount({ kind: "studio" }), false);
  assert.equal(isClientAccount(null), false);
});

test("client feedback threads: roots in order, replies under their root (ADR-0099)", () => {
  const notes = [
    { id: 1, replyTo: null },
    { id: 2, replyTo: null },
    { id: 3, replyTo: 1 },
    { id: 4, replyTo: 3 },
    // A reply whose note the client no longer sees starts its own topic.
    { id: 5, replyTo: 99 },
  ];
  assert.deepEqual(
    threads(notes).map((x) => [x.root.id, x.replies.map((r) => r.id)]),
    [
      [1, [3, 4]],
      [2, []],
      [5, []],
    ],
  );
});
