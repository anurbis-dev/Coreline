// 3D files as the media worker and the server see them (ADR-0040, ADR-0112): which files are models, which of them
// are Gaussian splats, and which member of a model archive is its main model. The lists match the web client's
// (`MODEL3D_EXT` in review-store.js, `ARCHIVE_MODEL_EXT` in review-3d.js); a test reads both and compares.

/** File extensions the review screen opens in the 3D viewer, archives included. */
export const MODEL3D_EXT: ReadonlySet<string> = new Set([".zip", ".glb", ".gltf", ".stl", ".ply", ".obj", ".fbx", ".usd", ".usda", ".usdc", ".usdz", ".splat", ".spz", ".ksplat", ".sog"]);

/** Model formats in an archive, in the order the main model is chosen by (a scene before a single mesh). */
export const ARCHIVE_MODEL_EXT: readonly string[] = [".glb", ".gltf", ".fbx", ".usdz", ".usd", ".usdc", ".usda", ".obj", ".stl", ".ply", ".splat", ".spz", ".ksplat", ".sog"];

/** Extensions that are always Gaussian splats (a .ply is one only when its header says so). */
export const SPLAT_EXT: ReadonlySet<string> = new Set([".splat", ".spz", ".ksplat", ".sog"]);

/** The lower-case extension of a file name (".glb"), or "". */
export function extOf(name: string): string {
  const m = /\.[a-z0-9]+$/i.exec(name);
  return m ? m[0].toLowerCase() : "";
}

/** Whether a stored file is a 3D model or a model archive by its name (archives are checked for a model later). */
export function isModelFile(file: { name: string }): boolean {
  return MODEL3D_EXT.has(extOf(file.name));
}

/**
 * The model an archive opens with, as the review screen picks it (`pickMainModel` in review-3d.js): the best format,
 * then the shallowest path, then the one named like the archive, then by name. Null when the archive holds no model.
 */
export function pickMainModel(members: ReadonlyArray<{ path: string }>, archiveName: string): string | null {
  const want = archiveName.replace(/\.zip$/i, "").toLowerCase();
  const stem = (p: string) => p.slice(p.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "").toLowerCase();
  const ranked = members
    .map((m) => ({ path: m.path, rank: ARCHIVE_MODEL_EXT.indexOf(extOf(m.path)) }))
    .filter((m) => m.rank >= 0 && !/(^|\/)(__MACOSX|\.)/.test(m.path))
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.path.split("/").length - b.path.split("/").length ||
        Number(stem(b.path) === want) - Number(stem(a.path) === want) ||
        (a.path < b.path ? -1 : 1),
    );
  return ranked[0]?.path ?? null;
}

/** Whether a PLY header (the text before `end_header`) describes Gaussian splats, as Sight's `plyHeaderIsSplat` reads it. */
export function plyHeaderIsSplat(text: string): boolean {
  const header = text.split("end_header")[0] ?? "";
  return /^property\s+\S+\s+opacity\s*$/m.test(header) && /^property\s+\S+\s+(f_dc_0|scale_0|rot_0)\s*$/m.test(header);
}
