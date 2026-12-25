// The `client.branding` setting's shape (ADR-0101), apart from the service so settings.ts can check it without an
// import cycle.

import { isStoredColor, MAX_BRAND_NAME } from "@coreline/shared";
import { KEY_RE } from "../files/storage.ts";

/** Largest logo accepted, in bytes. */
export const MAX_LOGO_BYTES = 1024 ** 2;

export const LOGO_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg" } as const;
export type LogoMime = keyof typeof LOGO_TYPES;

export interface StoredLogo {
  storage: string;
  key: string;
  mime: LogoMime;
  size: number;
  sha256: string;
}

export interface BrandingSetting {
  name: string | null;
  color: string | null;
  logo: StoredLogo | null;
}

export const DEFAULT_BRANDING: BrandingSetting = { name: null, color: null, logo: null };

export const LOGO_FILE = /^logo-[0-9a-f]{32}\.(png|jpg|webp|svg)$/;

function isStoredLogo(v: unknown): v is StoredLogo {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    Object.keys(o).length === 5 &&
    typeof o.storage === "string" &&
    /^[a-z][a-z0-9_-]{0,39}$/.test(o.storage) &&
    typeof o.key === "string" &&
    KEY_RE.test(o.key) &&
    LOGO_FILE.test(o.key.slice(o.key.lastIndexOf("/") + 1)) &&
    typeof o.mime === "string" &&
    o.mime in LOGO_TYPES &&
    Number.isSafeInteger(o.size) &&
    (o.size as number) > 0 &&
    (o.size as number) <= MAX_LOGO_BYTES &&
    typeof o.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(o.sha256)
  );
}

/** The setting's shape check (settings.ts). */
export function isBrandingSetting(v: unknown): v is BrandingSetting {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(",");
  if (keys !== "color,logo,name") return false;
  if (o.name !== null && (typeof o.name !== "string" || o.name.length === 0 || [...o.name].length > MAX_BRAND_NAME)) return false;
  if (o.color !== null && !isStoredColor(o.color)) return false;
  return o.logo === null || isStoredLogo(o.logo);
}
