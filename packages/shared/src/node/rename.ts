// Names from before the product was renamed to Coreline (ADR-0035), read as fallbacks for one transition period.

export const ENV_PREFIX = "CORELINE_";
/** Deprecated: read only when the CORELINE_ variable is unset. */
export const LEGACY_ENV_PREFIX = "CUETRACK_";

/**
 * `CORELINE_<name>`, or the deprecated `CUETRACK_<name>` when the new variable is unset.
 * @param name the part after the prefix, for example "SERVER"
 */
export function envVar(env: Record<string, string | undefined>, name: string): string | undefined {
  return env[ENV_PREFIX + name] ?? env[LEGACY_ENV_PREFIX + name];
}

/** Both names of a variable, for environments handed to other programs that may still read the old one. */
export function envPair(name: string, value: string): Record<string, string> {
  return { [ENV_PREFIX + name]: value, [LEGACY_ENV_PREFIX + name]: value };
}
