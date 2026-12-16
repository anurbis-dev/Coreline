import { test } from "node:test";
import assert from "node:assert/strict";
import { assignLinks, composerFields, insertMention, linkTypes, mentionAt, pastedName } from "./note-composer.js";

const fields = [
  { key: "project", type: "entity", label: "Project", targets: ["project"] },
  { key: "thumbnail", type: "image", label: "Thumbnail" },
  { key: "subject", type: "text", label: "Subject" },
  { key: "author", type: "entity", label: "Author", targets: ["person"] },
  { key: "about", type: "entity", label: "About", targets: ["shot", "version"] },
  { key: "to", type: "multi_entity", label: "To", targets: ["person"] },
  { key: "attachment", type: "file", label: "Attachment" },
  { key: "reply_to", type: "entity", label: "Reply to", targets: ["note"] },
  { key: "playlist", type: "entity", label: "Playlist", targets: ["playlist"] },
  { key: "cc", type: "multi_entity", label: "Cc", targets: ["person"] },
  { key: "links", type: "multi_entity", label: "Also about", targets: ["shot", "asset", "version"] },
];

test("the fields the composer fills", () => {
  const c = composerFields(fields);
  assert.deepEqual(c.links.map((f) => f.key), ["about", "playlist", "links"]);
  assert.deepEqual(c.people.map((f) => f.key), ["to", "cc"]);
  assert.deepEqual(c.files.map((f) => f.key), ["attachment"], "file fields, not the record's own picture");
  assert.deepEqual(composerFields(fields.filter((f) => f.key !== "attachment")).files.map((f) => f.key), ["thumbnail"]);
  assert.deepEqual(linkTypes(c.links), ["shot", "version", "playlist", "asset"]);
});

test("chosen links go to the first field that takes them", () => {
  const { links } = composerFields(fields);
  const r = assignLinks(links, [{ type: "shot", id: 1 }, { type: "version", id: 2 }, { type: "asset", id: 3 }, { type: "playlist", id: 4 }, { type: "task", id: 5 }, { type: "version", id: 2 }]);
  assert.deepEqual(r.values, {
    about: { type: "shot", id: 1 },
    links: [{ type: "version", id: 2 }, { type: "asset", id: 3 }],
    playlist: { type: "playlist", id: 4 },
  });
  assert.deepEqual(r.left, [{ type: "task", id: 5 }]);
  // Without a list field, a second record of the same kind has nowhere to go.
  assert.deepEqual(assignLinks(links.filter((f) => f.key !== "links"), [{ type: "shot", id: 1 }, { type: "shot", id: 2 }]).left, [{ type: "shot", id: 2 }]);
});

test("the mention being typed", () => {
  assert.deepEqual(mentionAt("hi @mi", 6), { start: 3, query: "mi" });
  assert.deepEqual(mentionAt("@", 1), { start: 0, query: "" });
  assert.deepEqual(mentionAt("hi @Mia Ch", 10), { start: 3, query: "Mia Ch" });
  assert.equal(mentionAt("mail a@b", 8), null, "not inside a word");
  assert.equal(mentionAt("hi there", 8), null);
  assert.deepEqual(insertMention("hi @mi and", 3, 6, "Mia Chen"), { text: "hi @Mia Chen  and", caret: 13 });
  assert.equal(pastedName(new Date(2026, 11, 15, 9, 5, 7), "image/png"), "screenshot-20261215-090507.png");
});
