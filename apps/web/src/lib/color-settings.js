// Colour management of review renditions (ADR-0106), the pure part the admin screens share: the choices of the
// studio settings and a project's overrides, and the next `media.projectColor` value after a project's change.
// Values are the server's keys (apps/server/src/files/color.ts); labels are translation keys.

/** @typedef {{ value: string, label: string }} ColorOption */
/** @typedef {{ linearColorSpace?: string, colorView?: string, colorDisplay?: string }} ProjectOverride */

/** @type {readonly ColorOption[]} */
export const COLOR_SPACE_OPTIONS = [
  { value: "lin_rec709", label: "color.space.linRec709" },
  { value: "acescg", label: "color.space.acescg" },
  { value: "aces2065", label: "color.space.aces2065" },
  { value: "lin_rec2020", label: "color.space.linRec2020" },
  { value: "acescct", label: "color.space.acescct" },
  { value: "logc3", label: "color.space.logc3" },
  { value: "srgb", label: "color.space.srgb" },
  { value: "rec709", label: "color.space.rec709" },
];

/** @type {readonly ColorOption[]} */
export const COLOR_VIEW_OPTIONS = [
  { value: "standard", label: "color.view.standard" },
  { value: "filmic", label: "color.view.filmic" },
];

/** @type {readonly ColorOption[]} */
export const COLOR_DISPLAY_OPTIONS = [
  { value: "srgb", label: "color.display.srgb" },
  { value: "rec709", label: "color.display.rec709" },
];

/** The three settings a project can override, with the studio key each falls back to. */
export const PROJECT_COLOR_KEYS = /** @type {const} */ ([
  { key: "linearColorSpace", studio: 'media.linearColorSpace', label: "color.linearSpace", options: COLOR_SPACE_OPTIONS },
  { key: "colorView", studio: 'media.colorView', label: "color.view", options: COLOR_VIEW_OPTIONS },
  { key: "colorDisplay", studio: 'media.colorDisplay', label: "color.display", options: COLOR_DISPLAY_OPTIONS },
]);

/**
 * The project overrides after one project's choice: empty strings mean "studio default" and are left out, and a
 * project with nothing left is removed. The stored value is not changed.
 * @param {unknown} stored the current `media.projectColor`
 * @param {number} projectId
 * @param {Record<string, string>} choice by `PROJECT_COLOR_KEYS` key
 * @returns {Record<string, ProjectOverride>}
 */
export function projectColorPatch(stored, projectId, choice) {
  /** @type {Record<string, ProjectOverride>} */
  const next = stored && typeof stored === "object" && !Array.isArray(stored) ? { ...(/** @type {Record<string, ProjectOverride>} */ (stored)) } : {};
  /** @type {ProjectOverride} */
  const own = {};
  for (const { key, options } of PROJECT_COLOR_KEYS) {
    const v = choice[key];
    if (v && options.some((o) => o.value === v)) own[key] = v;
  }
  if (Object.keys(own).length) next[String(projectId)] = own;
  else delete next[String(projectId)];
  return next;
}
