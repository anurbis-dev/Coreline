// Client site branding (ADR-0101): the studio's name, logo and accent colour, stored as the `client.branding` setting.
// The logo's bytes are an object in the default storage (never a `files` row); the setting holds its reference. The
// public body is the only thing the client site's public pages read, and holds nothing else.

import { randomBytes, createHash } from "node:crypto";
import { Readable } from "node:stream";
import type pg from "pg";
import { normalizeBrandName, normalizeColor, textColorOn, type PublicBranding } from "@coreline/shared";
import { inTransaction } from "../journal.ts";
import { loadSettings, updateSettingsIn } from "../settings.ts";
import type { StorageAdapter } from "../files/storage.ts";
import { trashLater } from "../files/files.ts";
import { LOGO_FILE, LOGO_TYPES, MAX_LOGO_BYTES, type BrandingSetting, type LogoMime, type StoredLogo } from "./branding-setting.ts";

/** Where the client site loads a logo; the file part is the storage key's last segment, unique per upload. */
export const LOGO_PATH = "/api/client/branding/logo/";

export class BrandingError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export { DEFAULT_BRANDING, LOGO_TYPES, MAX_LOGO_BYTES, type BrandingSetting, type LogoMime, type StoredLogo } from "./branding-setting.ts";

/** What anyone, signed in or not, may read: the name, the colour with its text colour, and the logo's URL. */
export function publicBranding(setting: BrandingSetting): PublicBranding {
  const file = setting.logo ? setting.logo.key.slice(setting.logo.key.lastIndexOf("/") + 1) : null;
  return { name: setting.name, color: setting.color, colorText: setting.color ? textColorOn(setting.color) : null, logo: file ? `${LOGO_PATH}${file}` : null };
}

// --- Logo checks ---------------------------------------------------------------------------------

/** The logo's type from its bytes; what the uploader claimed is never used. Null when not one of LOGO_TYPES. */
export function sniffLogo(bytes: Buffer): LogoMime | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  // An SVG is text whose first element is <svg>; the full check is checkSvg.
  const head = bytes.subarray(0, 4096).toString("utf8").replace(/^\uFEFF/, "");
  if (/^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)) return "image/svg+xml";
  return null;
}

/** Drawing elements an SVG logo may use (compared in lower case). Anything else is refused. */
const SVG_ELEMENTS = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "defs",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "mask",
  "pattern",
  "use",
  "symbol",
  "style",
  "title",
  "desc",
]);

/** The five XML entities and character references, decoded, so a check sees what the renderer would see. */
function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);?/gi, (_, ref: string) => {
    const r = ref.toLowerCase();
    if (r.startsWith("#x")) return String.fromCodePoint(Math.min(parseInt(r.slice(2), 16), 0x10ffff));
    if (r.startsWith("#")) return String.fromCodePoint(Math.min(parseInt(r.slice(1), 10), 0x10ffff));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[r] ?? "";
  });
}

/** CSS or an attribute value that could reach outside the image or run code. */
function unsafeText(raw: string): string | null {
  // CSS escapes too (`\69` is "i"), so "@\69mport" reads as "@import".
  const v = decodeXml(raw)
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) => String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)))
    .replace(/\\(.)/gs, "$1")
    .replace(/\s+/g, "")
    .toLowerCase();
  if (v.includes("javascript:") || v.includes("vbscript:")) return "a script URL";
  if (v.includes("@import")) return "an @import";
  if (v.includes("expression(")) return "a CSS expression";
  for (const m of v.matchAll(/url\(/g)) {
    const rest = v.slice(m.index + 4).replace(/^["']/, "");
    if (!rest.startsWith("#")) return "a url() that is not a #reference";
  }
  if (/(^|[^a-z])data:/.test(v)) return "a data: URL";
  return null;
}

const NAME = "[A-Za-z_][\\w.:-]*";
const TAG = new RegExp(`<(/?)(${NAME})((?:\\s+${NAME}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'))?)*)\\s*(/?)>`, "y");
const ATTR = new RegExp(`(${NAME})(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'))?`, "g");

/**
 * Checks an SVG logo strictly (ADR-0101): returns what is wrong, or null when it uses only plain drawing. The file is
 * refused, never rewritten. Served with a sandboxing CSP and shown only in <img>, so this is the first of two walls.
 */
export function checkSvg(bytes: Buffer): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "the SVG is not UTF-8 text";
  }
  text = text.replace(/^\uFEFF/, "");
  let i = 0;
  let root: string | null = null;
  let inStyle = false;
  const stack: string[] = [];
  const decl = /^\s*<\?xml\s[^?]*\?>/.exec(text);
  if (decl) i = decl[0].length;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const chunk = text.slice(i, lt < 0 ? text.length : lt);
    if (inStyle) {
      const bad = unsafeText(chunk);
      if (bad) return `the SVG's style has ${bad}`;
    } else if (/&(?!(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);)/i.test(chunk)) return "the SVG uses an entity that is not one of XML's own";
    if (lt < 0) break;
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end < 0) return "the SVG has an unclosed comment";
      i = end + 3;
      continue;
    }
    if (text.startsWith("<!", lt)) return "the SVG has a DOCTYPE, an entity declaration or CDATA";
    if (text.startsWith("<?", lt)) return "the SVG has a processing instruction";
    TAG.lastIndex = lt;
    const m = TAG.exec(text);
    if (!m) return "the SVG is not well-formed";
    const [whole, closing, rawName, attrs, selfClosing] = m as unknown as [string, string, string, string, string];
    const name = rawName.toLowerCase();
    const local = name.includes(":") ? name.slice(name.indexOf(":") + 1) : name;
    if (!SVG_ELEMENTS.has(local) || name.includes(":")) return `the SVG uses <${rawName}>, which a logo may not use; keep to shapes, paths, text and gradients, or upload a PNG`;
    if (closing) {
      if (stack.pop() !== name) return "the SVG is not well-formed";
      if (name === "style") inStyle = false;
    } else {
      if (root === null) {
        if (name !== "svg") return "the SVG's root element is not <svg>";
        root = name;
      } else if (stack.length === 0) return "the SVG has more than one root element";
      for (const a of attrs.matchAll(ATTR)) {
        const attr = (a[1] ?? "").toLowerCase();
        const value = a[2] ?? a[3] ?? "";
        if (attr.startsWith("on")) return `the SVG has an event attribute (${a[1]})`;
        if (attr === "href" || attr.endsWith(":href")) {
          if (!decodeXml(value).trim().startsWith("#")) return "the SVG links outside itself (href must be a #reference)";
          continue;
        }
        if (attr === "xml:base") return "the SVG sets xml:base";
        if (/&(?!(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);)/i.test(value)) return "the SVG uses an entity that is not one of XML's own";
        const bad = unsafeText(value);
        if (bad) return `the SVG's ${a[1]} attribute has ${bad}`;
      }
      if (!selfClosing) {
        stack.push(name);
        if (name === "style") inStyle = true;
      }
    }
    i = lt + whole.length;
  }
  if (root === null) return "the file has no <svg> element";
  if (stack.length) return "the SVG is not well-formed";
  return null;
}

/** The logo's type after every check, or a BrandingError saying what is wrong. */
export function checkLogo(bytes: Buffer): LogoMime {
  if (bytes.length === 0) throw new BrandingError(400, "the logo is empty");
  if (bytes.length > MAX_LOGO_BYTES) throw new BrandingError(413, `the logo is at most ${MAX_LOGO_BYTES / 1024} KiB`);
  const mime = sniffLogo(bytes);
  if (!mime) throw new BrandingError(400, "the logo must be a PNG, JPEG, WebP or SVG image");
  if (mime === "image/svg+xml") {
    const problem = checkSvg(bytes);
    if (problem) throw new BrandingError(400, problem);
  }
  return mime;
}

// --- Changes -------------------------------------------------------------------------------------

export interface BrandingStorage {
  readonly defaultStorage: string;
  storage(name: string): StorageAdapter;
}

export interface BrandingChanges {
  name?: string | null;
  color?: string | null;
}

export class BrandingService {
  private readonly pool: pg.Pool;
  private readonly files: BrandingStorage | null;
  constructor(pool: pg.Pool, files: BrandingStorage | null) {
    this.pool = pool;
    this.files = files;
  }

  async get(): Promise<BrandingSetting> {
    return (await loadSettings(this.pool))["client.branding"];
  }

  /** Sets or clears the name and the colour; a field left out stays. */
  async set(actorId: number, changes: BrandingChanges): Promise<BrandingSetting> {
    if (changes.name === undefined && changes.color === undefined) throw new BrandingError(400, "give a name or a colour (null clears one)");
    const patch: Partial<BrandingSetting> = {};
    if (changes.name !== undefined) {
      try {
        patch.name = changes.name === null ? null : normalizeBrandName(changes.name);
      } catch (e) {
        throw new BrandingError(400, (e as Error).message);
      }
    }
    if (changes.color !== undefined) {
      if (changes.color === null || changes.color.trim() === "") patch.color = null;
      else {
        const color = normalizeColor(changes.color);
        if (!color) throw new BrandingError(400, "the colour must be #RRGGBB or #RGB");
        patch.color = color;
      }
    }
    return this.write(actorId, (now) => ({ ...now, ...patch }));
  }

  /** Stores a new logo in the default storage and points the setting at it; the old one goes to the storage trash. */
  async setLogo(actorId: number, bytes: Buffer): Promise<BrandingSetting> {
    if (!this.files) throw new BrandingError(503, "this server has no file storage");
    const mime = checkLogo(bytes);
    const storage = this.files.defaultStorage;
    // A new key every time: a replaced logo's removal never races with a new upload of the same image.
    const key = `branding/logo-${randomBytes(16).toString("hex")}.${LOGO_TYPES[mime]}`;
    await this.files.storage(storage).put(key, Readable.from([bytes]), bytes.length);
    const logo: StoredLogo = { storage, key, mime, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    try {
      return await this.write(actorId, (now) => ({ ...now, logo }));
    } catch (e) {
      await this.files.storage(storage).remove(key).catch(() => {});
      throw e;
    }
  }

  async clear(actorId: number, what: { name?: boolean; color?: boolean; logo?: boolean } = { name: true, color: true, logo: true }): Promise<BrandingSetting> {
    return this.write(actorId, (now) => ({ name: what.name ? null : now.name, color: what.color ? null : now.color, logo: what.logo ? null : now.logo }));
  }

  /** The current logo's bytes for the public route, only when `file` names the current logo. */
  async logo(file: string): Promise<{ logo: StoredLogo; data: Readable } | null> {
    if (!this.files || !LOGO_FILE.test(file)) return null;
    const { logo } = await this.get();
    if (!logo || !logo.key.endsWith(`/${file}`)) return null;
    try {
      return { logo, data: await this.files.storage(logo.storage).read(logo.key) };
    } catch {
      return null;
    }
  }

  /** One `_settings` event in the same transaction as the change; a logo no longer referenced is trashed there too. */
  private async write(actorId: number, change: (now: BrandingSetting) => BrandingSetting): Promise<BrandingSetting> {
    return inTransaction(this.pool, async (c) => {
      await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
      const now = (await loadSettings(c))["client.branding"];
      const next = change(now);
      const empty = next.name === null && next.color === null && next.logo === null;
      const after = (await updateSettingsIn(c, actorId, { "client.branding": empty ? null : next }))["client.branding"];
      if (now.logo && now.logo.key !== after.logo?.key) await trashLater(c, now.logo.storage, now.logo.key);
      return after;
    });
  }
}
