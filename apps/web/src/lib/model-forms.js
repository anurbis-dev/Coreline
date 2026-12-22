// Forms for the studio models (plan A7): the task model (ADR-0058, ADR-0059) and the workload model (ADR-0064), the
// pure part. Which fields of a type can fill each slot of a model, mirroring the server's checks
// (apps/server/src/tasks/model.ts, apps/server/src/people/workload-model.ts), so a form offers only fields the server
// would take; and which slot a refusal from the server names, so the form can show it next to that slot.

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ key: string, types: string[], optional?: boolean, oneTarget?: boolean, selfLink?: boolean, linksTo?: string }} Slot
 *   `oneTarget`: links to exactly one type; `selfLink`: links to its own type only; `linksTo`: the slot's link must
 *   reach the type named by this key of the form's context (`task`, `person`)
 */

/** Short text types a task's name can be (the server's text types without long text). */
const NAME_TYPES = ["text", "url", "email", "color"];
const TEXT = ["text", "longtext", "url", "email", "color"];

/** @type {Slot[]} */
export const TASK_SLOTS = [
  { key: "name", types: NAME_TYPES, optional: true },
  { key: "status", types: ["status", "enum"], optional: true },
  { key: "link", types: ["entity"], optional: true },
  { key: "step", types: ["entity"], optional: true, oneTarget: true },
  { key: "start", types: ["date", "datetime"], optional: true },
  { key: "end", types: ["date", "datetime"], optional: true },
  { key: "dependencies", types: ["multi_entity"], optional: true, selfLink: true },
  // Split tasks (ADR-0071); the server also wants date start and end fields.
  { key: "pauses", types: ["date_ranges"], optional: true },
  // Kind and lag per dependency (ADR-0075); the server also wants the dependencies slot.
  { key: "dependencyTerms", types: ["link_terms"], optional: true },
  // A checked task is a milestone (ADR-0075); the server also wants start and end of one type.
  { key: "milestone", types: ["checkbox"], optional: true },
];

/** @type {Slot[]} */
export const TIME_LOG_SLOTS = [
  { key: "task", types: ["entity"], linksTo: "task" },
  { key: "person", types: ["entity"] },
  { key: "date", types: ["date"] },
  { key: "duration", types: ["duration", "number"] },
  { key: "description", types: TEXT, optional: true },
];

/** @type {Slot[]} */
export const WORKLOAD_TASK_SLOTS = [
  { key: "assignees", types: ["entity", "multi_entity"], linksTo: "person" },
  { key: "bid", types: ["number", "duration"] },
];

/** @type {Slot} */
export const WORKLOAD_GROUP_SLOT = { key: "group", types: ["entity"], optional: true };

/** @type {Slot[]} */
export const BOOKING_SLOTS = [
  { key: "person", types: ["entity"], linksTo: "person" },
  { key: "from", types: ["date"] },
  { key: "to", types: ["date"] },
  { key: "project", types: ["entity"], optional: true },
  { key: "kind", types: ["enum", "status"], optional: true },
  { key: "percent", types: ["number", "percent"], optional: true },
];

/** @param {Field} f */
export const targetsOf = (f) => f.targets ?? f.settings?.targets ?? [];

/**
 * The fields of a type that can fill a slot.
 * @param {EntityType | undefined} type
 * @param {Slot} slot
 * @param {Record<string, string | null | undefined>} [context] type keys the slot's `linksTo` names
 * @returns {Field[]}
 */
export function slotFields(type, slot, context = {}) {
  if (!type) return [];
  return type.fields.filter((f) => {
    if (!slot.types.includes(f.type)) return false;
    const targets = targetsOf(f);
    if (slot.oneTarget && targets.length !== 1) return false;
    if (slot.selfLink && !(targets.length === 1 && targets[0] === type.key)) return false;
    if (slot.linksTo) {
      const want = context[slot.linksTo];
      if (!want || !targets.includes(want)) return false;
    }
    return true;
  });
}

/**
 * The slot a settings refusal names, and its text: "tasks.model: timeLogs.task: …" names `timeLogs.task`. A refusal
 * about the whole model ("unknown entity type …") names no slot.
 * @param {string} message
 * @param {string} setting `tasks.model` or `workload.model`
 * @returns {{ path: string | null, text: string }}
 */
export function problemPath(message, setting) {
  const rest = message.startsWith(`${setting}: `) ? message.slice(setting.length + 2) : message;
  const m = /^([a-zA-Z]+(?:\.[a-zA-Z]+)?): (.+)$/.exec(rest);
  return m ? { path: /** @type {string} */ (m[1]), text: /** @type {string} */ (m[2]) } : { path: null, text: rest };
}
