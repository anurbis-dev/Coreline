// Shared schema types, filter language, protocol, and validators live here.
// Keep this package free of Node-only APIs: it runs in browsers and the agent too.

export const PROJECT_NAME = "Coreline";
export * from "./schema.ts";
export * from "./filter/index.ts";
export { CASE_CONTEXT, CASE_SCHEMA, CASE_RECORDS, FILTER_CASES, RELATED_CASES, type FilterCase, type RelatedCase } from "./filter/cases.ts";
export * from "./formula/index.ts";
export * from "./values.ts";
export * from "./defaults.ts";
export * from "./paths/index.ts";
export * from "./accounts.ts";
export * from "./edl.ts";
export * from "./csv.ts";
export * from "./calendar.ts";
export * from "./schedule.ts";
export * from "./widgets.ts";
export * from "./embed.ts";
export * from "./dashboard-tabs.ts";
export * from "./money.ts";
export * from "./duration.ts";
export * from "./client-live.ts";
export * from "./branding.ts";
export * from "./recipient-path.ts";
export * from "./names.ts";
