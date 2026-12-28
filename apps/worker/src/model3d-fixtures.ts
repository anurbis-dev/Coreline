// Small generated 3D files for tests (ADR-0112): a cube as GLB, as .gltf + .bin, as OBJ and as ASCII STL.

/** A unit cube: 24 vertices (4 per face, so each face has its own normal), 12 triangles, two materials. */
function cube(): { positions: Float32Array; normals: Float32Array; indicesA: Uint16Array; indicesB: Uint16Array } {
  const faces: Array<{ n: [number, number, number]; c: Array<[number, number, number]> }> = [
    { n: [1, 0, 0], c: [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]] },
    { n: [-1, 0, 0], c: [[-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, -1, -1]] },
    { n: [0, 1, 0], c: [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1]] },
    { n: [0, -1, 0], c: [[-1, -1, 1], [-1, -1, -1], [1, -1, -1], [1, -1, 1]] },
    { n: [0, 0, 1], c: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
    { n: [0, 0, -1], c: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
  ];
  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const a: number[] = [];
  const b: number[] = [];
  faces.forEach((f, i) => {
    f.c.forEach((p, k) => {
      positions.set(p.map((x) => x * 0.5), (i * 4 + k) * 3);
      normals.set(f.n, (i * 4 + k) * 3);
    });
    const o = i * 4;
    // The top and one side in the second material, the rest in the first.
    (i === 2 || i === 4 ? b : a).push(o, o + 1, o + 2, o, o + 2, o + 3);
  });
  return { positions, normals, indicesA: new Uint16Array(a), indicesB: new Uint16Array(b) };
}

/** The glTF document of the cube and its binary buffer. */
function cubeGltf(bufferUri?: string): { json: Record<string, unknown>; bin: Buffer } {
  const c = cube();
  const parts = [Buffer.from(c.positions.buffer), Buffer.from(c.normals.buffer), Buffer.from(c.indicesA.buffer), Buffer.from(c.indicesB.buffer)];
  const offsets: number[] = [];
  let at = 0;
  for (const p of parts) {
    offsets.push(at);
    at += Math.ceil(p.length / 4) * 4;
  }
  const bin = Buffer.alloc(at);
  parts.forEach((p, i) => p.copy(bin, offsets[i]));
  const json = {
    asset: { version: "2.0", generator: "coreline test" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, rotation: [0, 0.2588, 0, 0.9659] }],
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 },
          { attributes: { POSITION: 0, NORMAL: 1 }, indices: 3, material: 1 },
        ],
      },
    ],
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.1, 1], metallicFactor: 0, roughnessFactor: 0.6 } },
      { pbrMetallicRoughness: { baseColorFactor: [0.1, 0.4, 0.9, 1], metallicFactor: 0, roughnessFactor: 0.6 } },
    ],
    buffers: [{ byteLength: bin.length, ...(bufferUri ? { uri: bufferUri } : {}) }],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0], byteLength: parts[0]!.length, target: 34962 },
      { buffer: 0, byteOffset: offsets[1], byteLength: parts[1]!.length, target: 34962 },
      { buffer: 0, byteOffset: offsets[2], byteLength: parts[2]!.length, target: 34963 },
      { buffer: 0, byteOffset: offsets[3], byteLength: parts[3]!.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: "VEC3", min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
      { bufferView: 1, componentType: 5126, count: 24, type: "VEC3" },
      { bufferView: 2, componentType: 5123, count: c.indicesA.length, type: "SCALAR" },
      { bufferView: 3, componentType: 5123, count: c.indicesB.length, type: "SCALAR" },
    ],
  };
  return { json, bin };
}

/** A binary glTF (GLB) of a two-coloured cube. */
export function cubeGlb(): Buffer {
  const { json, bin } = cubeGltf();
  let text = Buffer.from(JSON.stringify(json));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + text.length + 8 + bin.length, 8);
  const chunk = (type: number, data: Buffer) => {
    const h = Buffer.alloc(8);
    h.writeUInt32LE(data.length, 0);
    h.writeUInt32LE(type, 4);
    return Buffer.concat([h, data]);
  };
  return Buffer.concat([header, chunk(0x4e4f534a, text), chunk(0x004e4942, bin)]);
}

/** A .gltf naming its buffer as a sibling file, and that buffer. */
export function cubeGltfWithBin(binName = "cube.bin"): { gltf: string; bin: Buffer } {
  const { json, bin } = cubeGltf(binName);
  return { gltf: JSON.stringify(json), bin };
}

/** The cube as OBJ text (no normals: the renderer shades faces flat). */
export function cubeObj(): string {
  const c = cube();
  const lines: string[] = [];
  for (let i = 0; i < 24; i++) lines.push(`v ${c.positions[i * 3]} ${c.positions[i * 3 + 1]} ${c.positions[i * 3 + 2]}`);
  const idx = [...c.indicesA, ...c.indicesB];
  for (let i = 0; i < idx.length; i += 3) lines.push(`f ${idx[i]! + 1} ${idx[i + 1]! + 1} ${idx[i + 2]! + 1}`);
  return lines.join("\n") + "\n";
}

/** The cube as ASCII STL. */
export function cubeStl(): string {
  const c = cube();
  const idx = [...c.indicesA, ...c.indicesB];
  const out = ["solid cube"];
  for (let i = 0; i < idx.length; i += 3) {
    const n = [c.normals[idx[i]! * 3], c.normals[idx[i]! * 3 + 1], c.normals[idx[i]! * 3 + 2]];
    out.push(`facet normal ${n.join(" ")}`, "outer loop");
    for (let k = 0; k < 3; k++) out.push(`vertex ${c.positions[idx[i + k]! * 3]} ${c.positions[idx[i + k]! * 3 + 1]} ${c.positions[idx[i + k]! * 3 + 2]}`);
    out.push("endloop", "endfacet");
  }
  out.push("endsolid cube");
  return out.join("\n") + "\n";
}

/** The header of a Gaussian-splat PLY with one splat (enough for the sniff). */
export function splatPly(): Buffer {
  const header = ["ply", "format binary_little_endian 1.0", "element vertex 1", "property float x", "property float y", "property float z", "property float f_dc_0", "property float opacity", "end_header", ""].join("\n");
  return Buffer.concat([Buffer.from(header, "latin1"), Buffer.alloc(20)]);
}
