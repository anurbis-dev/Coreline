import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { findMember, isZip, memberType, normalizeMemberPath, openMember, readZipIndex, ZipError } from "./zip.ts";
import { makeZip } from "./zip-testing.ts";

const source = (zip: Buffer) => ({
  read: async (start: number, end: number) => zip.subarray(start, end + 1),
  open: async (start: number, end: number) => Readable.from([zip.subarray(start, end + 1)]),
});

const texture = Buffer.alloc(5000, 7);
const files = [
  { name: "scene.gltf", data: '{"asset":{"version":"2.0"}}', deflate: true },
  { name: "scene.bin", data: Buffer.from([1, 2, 3, 4]) },
  { name: "Textures\\Wood_Color.PNG", data: texture, deflate: true },
  { name: "textures/", data: "" },
  { name: "../evil.txt", data: "x" },
  { name: "C:/abs.txt", data: "x" },
];

for (const zip64 of [false, true]) {
  test(`the index lists members with safe paths and unpacks them${zip64 ? " (ZIP64)" : ""}`, async () => {
    const zip = makeZip(files, { zip64, comment: "made by a test" });
    const s = source(zip);
    const index = await readZipIndex(s.read, zip.length);
    assert.deepEqual(index.map((m) => [m.path, m.size]), [["scene.gltf", 27], ["scene.bin", 4], ["Textures/Wood_Color.PNG", 5000]]);
    const tex = findMember(index, "Textures/Wood_Color.PNG")!;
    assert.deepEqual(await buffer(await openMember(s.read, s.open, tex, zip.length)), texture);
    assert.equal(String(await buffer(await openMember(s.read, s.open, findMember(index, "scene.gltf")!, zip.length))), '{"asset":{"version":"2.0"}}');
  });
}

test("a loader's name finds the member: exact, any letter case, or a unique file name anywhere", async () => {
  const zip = makeZip([...files, { name: "a/dup.png", data: "1" }, { name: "b/dup.png", data: "2" }]);
  const index = await readZipIndex(source(zip).read, zip.length);
  assert.equal(findMember(index, "scene.bin")?.path, "scene.bin");
  assert.equal(findMember(index, "./SCENE.BIN")?.path, "scene.bin");
  assert.equal(findMember(index, "textures/wood_color.png")?.path, "Textures/Wood_Color.PNG");
  // A model that names its textures by another folder, or by a Windows path, as Sight's model-res finds them.
  assert.equal(findMember(index, "maps/wood_color.png")?.path, "Textures/Wood_Color.PNG");
  assert.equal(findMember(index, "D:\\work\\Wood_Color.png"), null, "an absolute path is never a key");
  assert.equal(findMember(index, "work/Wood_Color.png")?.path, "Textures/Wood_Color.PNG");
  assert.equal(findMember(index, "x/dup.png"), null, "an ambiguous name finds nothing");
  assert.equal(findMember(index, "../scene.bin"), null);
  assert.equal(findMember(index, "evil.txt"), null);
});

test("member paths: no directories, no climbing out, no absolute paths", () => {
  assert.equal(normalizeMemberPath("a/./b//c.png"), "a/b/c.png");
  assert.equal(normalizeMemberPath("/a.png"), "a.png");
  assert.equal(normalizeMemberPath("a/../b.png"), null);
  assert.equal(normalizeMemberPath("c:\\x.png"), null);
  assert.equal(normalizeMemberPath("dir/"), null);
});

test("refused: not a zip, encrypted members, unknown compression, and a member that unpacks past its size", async () => {
  await assert.rejects(readZipIndex(source(Buffer.from("not a zip at all, just text....")).read, 31), ZipError);
  const enc = makeZip([{ name: "a.png", data: "x", encrypted: true }]);
  assert.deepEqual(await readZipIndex(source(enc).read, enc.length), []);
  const bomb = makeZip([{ name: "a.bin", data: Buffer.alloc(100_000), deflate: true, declaredSize: 10 }]);
  const s = source(bomb);
  const [m] = await readZipIndex(s.read, bomb.length);
  await assert.rejects(buffer(await openMember(s.read, s.open, m!, bomb.length)), /past its declared size/);
  await assert.rejects(openMember(s.read, s.open, { ...m!, method: 12 }, bomb.length), /unsupported compression/);
  // A directory that promises more than the member holds: the response would be cut short, so the stream fails.
  const short = makeZip([{ name: "a.bin", data: Buffer.alloc(1000, 1), deflate: true, declaredSize: 5000 }]);
  const s2 = source(short);
  const [m2] = await readZipIndex(s2.read, short.length);
  await assert.rejects(buffer(await openMember(s2.read, s2.open, m2!, short.length)), /shorter than declared/);
  // A stored member whose sizes disagree, a bomb by ratio, and a member past the end of the archive.
  const stored = makeZip([{ name: "a.bin", data: "abc", declaredSize: 10 }]);
  const [m3] = await readZipIndex(source(stored).read, stored.length);
  await assert.rejects(openMember(source(stored).read, source(stored).open, m3!, stored.length), /inconsistent sizes/);
  await assert.rejects(openMember(s.read, s.open, { ...m!, size: 100 * 1024 ** 2, compressedSize: 1000 }, bomb.length), /unpacks too far/);
  await assert.rejects(openMember(s.read, s.open, { ...m!, localOffset: bomb.length + 10 }, bomb.length), /broken zip member/);
});

test("members are served as pictures, models or plain bytes, never as a page", () => {
  assert.equal(memberType("a/B.PNG"), "image/png");
  assert.equal(memberType("x.glb"), "model/gltf-binary");
  for (const p of ["index.html", "a.svg", "a.js", "a.mtl", "a.bin", "noext"]) assert.equal(memberType(p), "application/octet-stream", p);
  assert.ok(isZip({ name: "Model.ZIP", mime: "application/octet-stream" }));
  assert.ok(isZip({ name: "pack", mime: "application/zip" }));
  assert.ok(!isZip({ name: "a.glb", mime: "model/gltf-binary" }));
});

test("a directory entry that points past the archive, or an index whose ZIP64 record is out of range, is refused cleanly", async () => {
  const zip = makeZip([{ name: "a.png", data: "x" }, { name: "b.png", data: "y" }]);
  // Move b.png's local offset (in the central directory) past the end of the archive.
  const broken = Buffer.from(zip);
  const dir = broken.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), broken.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 1);
  broken.writeUInt32LE(0x7fffffff, dir + 42);
  assert.deepEqual((await readZipIndex(source(broken).read, broken.length)).map((m) => m.path), ["a.png"]);
  const z64 = Buffer.from(makeZip([{ name: "a.png", data: "x" }], { zip64: true }));
  const loc = z64.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
  z64.writeBigUInt64LE(BigInt(z64.length + 100), loc + 8);
  await assert.rejects(readZipIndex(source(z64).read, z64.length), ZipError);
});
