import { test } from "node:test";
import assert from "node:assert/strict";
import { fileSize, isPicture, noteLinks, thumbnailWants } from "./note-cards.js";

const fields = [
  { key: "project", type: "entity", label: "Project", targets: ["project"] },
  { key: "subject", type: "text", label: "Subject" },
  { key: "author", type: "entity", label: "Author", targets: ["person"] },
  { key: "about", type: "entity", label: "About", targets: ["shot", "version"] },
  { key: "to", type: "multi_entity", label: "To", targets: ["person"] },
  { key: "attachment", type: "file", label: "Attachment" },
  { key: "reply_to", type: "entity", label: "Reply to", targets: ["note"] },
  { key: "playlist", type: "entity", label: "Playlist", targets: ["playlist"] },
  { key: "cc", type: "multi_entity", label: "Cc", targets: ["person"] },
  { key: "refs", type: "multi_entity", label: "Also about", targets: ["shot", "asset"] },
  { key: "off", type: "entity", label: "Off", targets: ["shot"], enabled: false },
];

test("what a note links to, by its fields", () => {
  const v = {
    project: { type: "project", id: 1 },
    author: { type: "person", id: 2 },
    about: { type: "version", id: 9 },
    to: [{ type: "person", id: 3 }],
    cc: [],
    attachment: { id: 7, name: "frame.png", mime: "image/png", size: 2048 },
    reply_to: { type: "note", id: 4 },
    playlist: { type: "playlist", id: 1 },
    refs: [{ type: "shot", id: 5 }, { type: "asset", id: 6 }],
    off: { type: "shot", id: 8 },
  };
  const l = noteLinks(fields, v);
  assert.deepEqual(l.links.map((x) => [x.field.key, x.ref.id]), [["about", 9], ["playlist", 1], ["refs", 5], ["refs", 6]]);
  assert.deepEqual(l.people.map((x) => [x.field.key, x.refs.length]), [["to", 1]]);
  assert.deepEqual(l.files.map((x) => x.file.name), ["frame.png"]);
  assert.deepEqual(noteLinks(fields, {}), { links: [], people: [], files: [] });
});

test("pictures, sizes, thumbnails wanted", () => {
  assert.equal(isPicture({ id: 1, mime: "image/jpeg" }), true);
  assert.equal(isPicture({ id: 1, mime: "application/pdf" }), false);
  assert.equal(isPicture(null), false);
  assert.equal(fileSize(500, "en"), "500 byte");
  assert.equal(fileSize(2048, "en"), "2 kB");
  assert.equal(fileSize(2560, "en"), "2.5 kB");
  assert.equal(fileSize(15 * 1024 * 1024, "en"), "15 MB");
  const wants = thumbnailWants([{ links: [{ ref: { type: "shot", id: 1 } }] }, { links: [{ ref: { type: "shot", id: 1 } }, { ref: { type: "asset", id: 3 } }] }, { links: [] }]);
  assert.deepEqual([...wants], [["shot", [1]]]);
});
