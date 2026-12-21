// Module resolution for the web client's tests: browser code imports the shared package's pure modules from /shared/,
// which the server serves (ADR-0026); under Node the same imports resolve to the package's sources.

const root = new URL("../../../packages/shared/src/", import.meta.url);

/** @type {import("node:module").ResolveHook} */
export async function resolve(specifier, context, next) {
  if (specifier.startsWith("/shared/")) return next(new URL(specifier.slice("/shared/".length), root).href, context);
  return next(specifier, context);
}
