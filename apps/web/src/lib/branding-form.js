// The admin screen's checks on a logo before it is sent (ADR-0101). The server checks again and reads the type from
// the bytes; these only spare a pointless upload and say what is wrong at once.

/** Largest logo, as the server's limit. */
export const MAX_LOGO_BYTES = 1024 * 1024;

export const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"];
/** The file picker's filter. */
export const LOGO_ACCEPT = ".png,.jpg,.jpeg,.webp,.svg,image/png,image/jpeg,image/webp,image/svg+xml";

/**
 * The translation key of what is wrong with a chosen logo file, or null.
 * @param {{ size: number, type: string, name?: string }} file
 */
export function logoFileProblem(file) {
  const byName = /\.(png|jpe?g|webp|svg)$/i.test(file.name ?? "");
  if (!LOGO_TYPES.includes(file.type) && !(file.type === "" && byName)) return "branding.logoType";
  if (file.size === 0) return "branding.logoEmpty";
  if (file.size > MAX_LOGO_BYTES) return "branding.logoTooLarge";
  return null;
}
