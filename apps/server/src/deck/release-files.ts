// What the files of a Coreline Deck release are (ADR-0053): installers, update payloads, blockmaps and the update
// metadata electron-updater's generic provider reads. Pure, so it is tested without a database.

export type Platform = "windows" | "macos" | "linux";
export type FileKind = "nsis" | "dmg" | "zip" | "appimage" | "deb" | "rpm" | "blockmap" | "metadata";

export interface ReleaseFileInfo {
  platform: Platform;
  arch: string | null;
  kind: FileKind;
}

/** Installers a person downloads; the rest serve updates only. */
export const INSTALLER_KINDS: ReadonlySet<FileKind> = new Set(["nsis", "dmg", "appimage", "deb", "rpm"]);

export const CHANNEL_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;
export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const METADATA_RE = /^latest(?:-(mac|linux)(?:-(arm64))?)?\.yml$/;

const EXTENSIONS: Array<[string, Platform, FileKind]> = [
  [".exe", "windows", "nsis"],
  [".dmg", "macos", "dmg"],
  [".zip", "macos", "zip"],
  [".appimage", "linux", "appimage"],
  [".deb", "linux", "deb"],
  [".rpm", "linux", "rpm"],
];

/** The architecture named in a file name, as electron-builder writes it. */
export function archOf(name: string): string | null {
  const token = (re: RegExp) => new RegExp(`(?:^|[-_.])(?:${re.source})(?=[-_.]|$)`, "i").test(name);
  if (token(/arm64|aarch64/)) return "arm64";
  if (token(/x64|x86_64|amd64/)) return "x64";
  if (token(/universal/)) return "universal";
  if (token(/ia32|i386|i686|x86/)) return "ia32";
  if (token(/armv7l|armhf/)) return "armv7l";
  return null;
}

/** What a release file is, from its name; null for a file a release may not carry. */
export function classify(name: string): ReleaseFileInfo | null {
  if (!FILE_NAME_RE.test(name)) return null;
  const meta = METADATA_RE.exec(name);
  if (meta) {
    const platform: Platform = meta[1] === "mac" ? "macos" : meta[1] === "linux" ? "linux" : "windows";
    return { platform, arch: meta[2] ?? (platform === "linux" ? "x64" : null), kind: "metadata" };
  }
  const lower = name.toLowerCase();
  const blockmap = lower.endsWith(".blockmap");
  const base = blockmap ? lower.slice(0, -".blockmap".length) : lower;
  const hit = EXTENSIONS.find(([ext]) => base.endsWith(ext));
  if (!hit) return null;
  return { platform: hit[1], arch: archOf(name), kind: blockmap ? "blockmap" : hit[2] };
}

export function isMetadata(name: string): boolean {
  return METADATA_RE.test(name);
}

/** The `version` of an electron-builder update metadata file (latest.yml). */
export function metadataVersion(yml: string): string | null {
  const m = /^version:[ \t]*(['"]?)([^'"\s#]+)\1[ \t]*(?:#.*)?$/m.exec(yml);
  return m ? m[2]! : null;
}

/** The files an update metadata file names (`files[].url` and `path`), decoded. */
export function metadataFiles(yml: string): string[] {
  const names = new Set<string>();
  for (const m of yml.matchAll(/^[ \t]*(?:-[ \t]+)?(?:url|path):[ \t]*(['"]?)([^'"\s#]+)\1[ \t]*$/gm)) {
    let value = m[2]!;
    try {
      value = decodeURIComponent(value);
    } catch {
      // kept as written
    }
    // Only names next to the metadata are served; an absolute URL points elsewhere and is not checked.
    if (!/^[a-z]+:\/\//i.test(value)) names.add(value.slice(value.lastIndexOf("/") + 1));
  }
  return [...names];
}

/** The version in an installer name made from `coreline-deck-${version}-${os}-${arch}.${ext}`. */
export function versionFromName(name: string): string | null {
  const m = /-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+?)?)-(?:win|mac|linux|darwin|windows)/i.exec(name);
  return m && SEMVER_RE.test(m[1]!) ? m[1]! : null;
}

/** Compares semantic versions: negative when a < b. Build metadata is ignored; a prerelease sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER_RE.exec(a);
  const pb = SEMVER_RE.exec(b);
  if (!pa || !pb) throw new Error(`not a semantic version: ${!pa ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return Math.sign(d);
  }
  const ra = pa[4];
  const rb = pb[4];
  if (ra === rb) return 0;
  if (ra === undefined) return 1;
  if (rb === undefined) return -1;
  const xa = ra.split(".");
  const xb = rb.split(".");
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const ia = xa[i];
    const ib = xb[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb && Number(ia) !== Number(ib)) return Math.sign(Number(ia) - Number(ib));
    if (na !== nb) return na ? -1 : 1;
    if (!na && ia !== ib) return ia < ib ? -1 : 1;
  }
  return 0;
}

export class ReleaseInputError extends Error {
  readonly details: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.details = details;
  }
}

/**
 * Checks a release's files and works out its version: given, else from the metadata files, else from the installer
 * names. Every metadata file must carry that version and name only files in the release.
 */
export function checkRelease(input: { version?: string; files: Array<{ name: string; metadata?: string }> }): { version: string; files: Array<{ name: string } & ReleaseFileInfo> } {
  if (input.files.length === 0) throw new ReleaseInputError("a release needs at least one file");
  const seen = new Set<string>();
  const files = input.files.map((f) => {
    const info = classify(f.name);
    if (!info) throw new ReleaseInputError(`"${f.name}" is not a Deck installer, update payload, blockmap, or latest*.yml`);
    if (seen.has(f.name)) throw new ReleaseInputError(`"${f.name}" is given twice`);
    seen.add(f.name);
    return { name: f.name, ...info };
  });
  const metadata = input.files.filter((f) => isMetadata(f.name));
  const metaVersions = new Map(metadata.map((f) => [f.name, metadataVersion(f.metadata ?? "")]));
  for (const [name, v] of metaVersions) if (!v || !SEMVER_RE.test(v)) throw new ReleaseInputError(`${name} has no valid version`);
  let version = input.version;
  if (version === undefined) {
    const found = new Set([...metaVersions.values()] as string[]);
    if (found.size === 0) for (const f of files) if (INSTALLER_KINDS.has(f.kind) || f.kind === "zip") {
      const v = versionFromName(f.name);
      if (v) found.add(v);
    }
    if (found.size > 1) throw new ReleaseInputError(`the files name different versions: ${[...found].join(", ")}`);
    version = [...found][0];
    if (!version) throw new ReleaseInputError("cannot tell the release version from the files: give it");
  }
  if (!SEMVER_RE.test(version)) throw new ReleaseInputError(`"${version}" is not a semantic version`);
  for (const [name, v] of metaVersions) if (v !== version) throw new ReleaseInputError(`${name} is for version ${v}, not ${version}`);
  const missing: string[] = [];
  for (const f of metadata) for (const named of metadataFiles(f.metadata ?? "")) if (!seen.has(named)) missing.push(`${f.name}: ${named}`);
  if (missing.length) throw new ReleaseInputError(`metadata names files that are not in the release: ${missing.join(", ")}`, { missing });
  return { version, files };
}

/** The value of setting `deck.updateFeed` turned into the feed URL Decks use; null keeps the feed on this server. */
export function feedUrl(setting: string | null, channel: string): string {
  if (!setting) return `/api/deck/updates/${channel}/`;
  const url = setting.replaceAll("{channel}", channel);
  return url.endsWith("/") ? url : `${url}/`;
}

/**
 * The channel a Deck follows (ADR-0056): its workstation's assignment, else its user's, else the studio channel. An
 * assigned channel is followed only while it serves a release at least as new as the studio channel's, so a
 * workstation on "beta" gets new versions first and never stays behind the rest of the studio.
 */
export function effectiveChannel(o: {
  studio: string;
  device: string | null;
  user: string | null;
  served: ReadonlyMap<string, string>;
}): { channel: string; assigned: "device" | "user" | null } {
  const assigned = o.device ?? o.user;
  const by = o.device ? "device" : o.user ? "user" : null;
  if (!assigned || !by || assigned === o.studio) return { channel: o.studio, assigned: assigned === o.studio ? by : null };
  const mine = o.served.get(assigned);
  const studio = o.served.get(o.studio);
  if (mine && (!studio || compareVersions(mine, studio) >= 0)) return { channel: assigned, assigned: by };
  return { channel: o.studio, assigned: by };
}

/** The highest of the given versions (nulls ignored); null when there is none. */
export function maxVersion(...versions: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const v of versions) if (v && SEMVER_RE.test(v) && (best === null || compareVersions(v, best) > 0)) best = v;
  return best;
}

/**
 * The version below which Decks on a channel must update at once, after publishing `version` there: the version
 * itself when published as mandatory, else the earlier requirement while it is not above the new version.
 */
export function nextRequired(before: string | null, version: string, mandatory: boolean): string | null {
  if (mandatory) return version;
  return before && compareVersions(before, version) <= 0 ? before : null;
}
