// Where a record's page is, and which types link to a type. Pure, so it is tested without a browser.

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./schema.js").Field} Field
 */

/**
 * @param {Schema} schema
 * @param {{ type: string, id: number }} ref
 * @param {number | null} [projectId] the project the reader is in; a project-scoped record opens inside it
 */
export function recordHref(schema, ref, projectId = null) {
  const type = schema.entityTypes.find((x) => x.key === ref.type);
  return type?.projectScoped && projectId !== null ? `/projects/${projectId}/${ref.type}/${ref.id}` : `/data/${ref.type}/${ref.id}`;
}

/**
 * Link fields of other types that point at this type, each giving a tab on the record page. The built-in project
 * link is left out: a project's records have the project bar. So are links the project switched off (ADR-0031).
 * @param {Schema} schema
 * @param {string} typeKey
 * @returns {{ type: EntityType, field: Field }[]}
 */
export function linkingFields(schema, typeKey) {
  /** @type {{ type: EntityType, field: Field }[]} */
  const out = [];
  for (const type of schema.entityTypes) {
    if (type.enabled === false) continue;
    for (const field of type.fields) {
      if (field.builtin || field.enabled === false || (field.type !== "entity" && field.type !== "multi_entity")) continue;
      if ((field.targets ?? []).includes(typeKey)) out.push({ type, field });
    }
  }
  return out;
}

/**
 * Whether a record of a project is shown with a schema loaded for another project or none (the inbox and My Tasks
 * load the studio-wide one): its fields would ignore what that project switched off (ADR-0031).
 * @param {Schema} schema
 * @param {number | null | undefined} projectId the record's project
 */
export function needsProjectSchema(schema, projectId) {
  return typeof projectId === "number" && schema.project !== projectId;
}

/**
 * The filter for records that link to a record through a field.
 * @param {Field} field
 * @param {{ type: string, id: number }} ref
 */
export function linkFilter(field, ref) {
  return { field: field.key, op: field.type === "multi_entity" ? "contains" : "is", value: { type: ref.type, id: ref.id } };
}
