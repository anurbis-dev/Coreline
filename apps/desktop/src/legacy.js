// Names from before the product was renamed to Coreline (ADR-0035), read as fallbacks for one transition period.
// The same rules as `@coreline/shared/node` (rename.ts); the window's main process loads JavaScript only.

/**
 * `CORELINE_<name>`, or the deprecated `CUETRACK_<name>` when the new variable is unset.
 * @param {Record<string, string | undefined>} env
 * @param {string} name the part after the prefix, for example "AGENT_CONFIG"
 * @returns {string | undefined}
 */
export function envVar(env, name) {
  return env[`CORELINE_${name}`] ?? env[`CUETRACK_${name}`];
}
