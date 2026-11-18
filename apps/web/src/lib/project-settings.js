// Project settings (ADR-0019, ADR-0022, ADR-0031), the pure part: the three-state entity type and field switches
// and their patches, and who can still be added as a member.

/**
 * @typedef {"default" | "on" | "off"} SwitchState
 * @typedef {{ key: string, projectScoped: boolean, core: boolean, projectDefault: boolean, enabled?: boolean,
 *   enabledOverride?: boolean | null }} SwitchableType
 * @typedef {{ key: string, projectDefault?: boolean, alwaysOn?: string | null, enabled?: boolean,
 *   enabledOverride?: boolean | null }} SwitchableField
 * @typedef {SwitchableType & { fields: SwitchableField[] }} TypeWithFields
 * @typedef {{ id: number, name: string, login: string, active: boolean }} UserLike
 * @typedef {{ user: { id: number }, roles: string[] }} MemberLike
 */

/**
 * The state of a type's switch in a project, as the schema reports it.
 * @param {SwitchableType} type
 * @returns {SwitchState}
 */
export function switchState(type) {
  if (type.core || !type.projectScoped) return "on";
  if (type.enabledOverride === true) return "on";
  if (type.enabledOverride === false) return "off";
  return "default";
}

/**
 * Whether a type would be enabled in the project with a switch state.
 * @param {SwitchableType} type
 * @param {SwitchState} state
 */
export function effectiveEnabled(type, state) {
  if (type.core || !type.projectScoped) return true;
  return state === "default" ? type.projectDefault : state === "on";
}

/**
 * The body of PUT /api/projects/:id/entity-types for the switches that changed: `null` goes back to the default.
 * Core and studio-wide types are never in it, whatever the controls say.
 * @param {SwitchableType[]} types
 * @param {Record<string, SwitchState>} chosen the controls' values by type key
 * @returns {Record<string, boolean | null>}
 */
export function typesPatch(types, chosen) {
  /** @type {Record<string, boolean | null>} */
  const patch = {};
  for (const type of types) {
    if (type.core || !type.projectScoped) continue;
    const state = chosen[type.key];
    if (state === undefined || state === switchState(type)) continue;
    patch[type.key] = state === "default" ? null : state === "on";
  }
  return patch;
}

/**
 * The state of a field's switch in a project, as the schema reports it (ADR-0031). Always-used fields are "on".
 * @param {SwitchableField} field
 * @returns {SwitchState}
 */
export function fieldSwitchState(field) {
  if (field.alwaysOn || field.projectDefault === undefined) return "on";
  if (field.enabledOverride === true) return "on";
  if (field.enabledOverride === false) return "off";
  return "default";
}

/**
 * Whether a field would be used in the project with a switch state.
 * @param {SwitchableField} field
 * @param {SwitchState} state
 */
export function fieldEffectiveEnabled(field, state) {
  if (field.alwaysOn || field.projectDefault === undefined) return true;
  return state === "default" ? field.projectDefault : state === "on";
}

/**
 * The fields a project can switch: per project-scoped type the project uses, its fields that are not always used.
 * Types without such fields are left out.
 * @template {TypeWithFields} T
 * @param {T[]} types
 * @returns {Array<{ type: T, fields: T["fields"] }>}
 */
export function switchableFields(types) {
  return types
    .filter((t) => t.projectScoped && t.enabled !== false)
    .map((type) => ({ type, fields: type.fields.filter((f) => f.projectDefault !== undefined && !f.alwaysOn) }))
    .filter((x) => x.fields.length > 0);
}

/**
 * The body of PUT /api/projects/:id/fields for the switches that changed, keyed type.field; `null` goes back to
 * the field's default. Always-used fields and fields of studio-wide types are never in it.
 * @param {TypeWithFields[]} types
 * @param {Record<string, SwitchState>} chosen the controls' values by type.field
 * @returns {Record<string, boolean | null>}
 */
export function fieldsPatch(types, chosen) {
  /** @type {Record<string, boolean | null>} */
  const patch = {};
  for (const type of types) {
    if (!type.projectScoped) continue;
    for (const field of type.fields) {
      if (field.alwaysOn || field.projectDefault === undefined) continue;
      const key = `${type.key}.${field.key}`;
      const state = chosen[key];
      if (state === undefined || state === fieldSwitchState(field)) continue;
      patch[key] = state === "default" ? null : state === "on";
    }
  }
  return patch;
}

/**
 * Fields a screen may show and write in a project: those the project does not switch off (ADR-0031).
 * @template {{ enabled?: boolean }} F
 * @param {F[]} fields
 * @returns {F[]}
 */
export function usedFields(fields) {
  return fields.filter((f) => f.enabled !== false);
}

/**
 * Users who are not members yet, by name; deactivated accounts after the others.
 * @template {UserLike} U
 * @param {U[]} users
 * @param {MemberLike[]} members
 * @returns {U[]}
 */
export function nonMembers(users, members) {
  const taken = new Set(members.map((m) => m.user.id));
  return users
    .filter((u) => !taken.has(u.id))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name) || a.id - b.id);
}

/**
 * Whether two role lists name the same roles (order and repeats do not matter).
 * @param {string[]} a
 * @param {string[]} b
 */
export function sameRoles(a, b) {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((r) => y.has(r));
}
