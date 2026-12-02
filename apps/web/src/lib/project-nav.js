// The project bar (ADR-0045), the pure part: which of a project's types are tabs and which are under "More", from the
// studio's `ui.projectNav` setting, and the recent projects for the project switcher.

/**
 * @typedef {{ key: string, labelPlural: string, projectScoped: boolean, enabled?: boolean }} NavType
 * @typedef {{ tabs: string[] }} ProjectNav
 */

/**
 * Splits a project's enabled types into tabs, in the setting's order, and the rest, by name. With no setting, or a
 * setting that names none of these types, every type is a tab, by name: a schema of a studio's own still works.
 * @template {NavType} T
 * @param {T[]} types the project's schema types
 * @param {ProjectNav | null | undefined} nav
 * @returns {{ tabs: T[], more: T[] }}
 */
export function projectTabs(types, nav) {
  const used = types.filter((x) => x.projectScoped && x.enabled !== false).sort((a, b) => a.labelPlural.localeCompare(b.labelPlural));
  const byKey = new Map(used.map((x) => [x.key, x]));
  const tabs = /** @type {T[]} */ ((nav?.tabs ?? []).map((k) => byKey.get(k)).filter(Boolean));
  if (!tabs.length) return { tabs: used, more: [] };
  const shown = new Set(tabs);
  return { tabs, more: used.filter((x) => !shown.has(x)) };
}

/**
 * Where entering a project leads: its first tab. Until the overview page exists (stage 7) this is the type the
 * studio put first in the bar.
 * @param {NavType[]} types
 * @param {ProjectNav | null | undefined} nav
 * @returns {string | null} a type key
 */
export function landingType(types, nav) {
  const { tabs } = projectTabs(types, nav);
  return tabs[0]?.key ?? null;
}

/** How many recent projects the switcher remembers. */
export const RECENT_LIMIT = 5;

/**
 * Recent project ids with one more visited, most recent first, without repeats.
 * @param {unknown} stored the stored list, possibly damaged
 * @param {number} id
 * @returns {number[]}
 */
export function addRecent(stored, id) {
  return [id, ...cleanRecent(stored).filter((x) => x !== id)].slice(0, RECENT_LIMIT);
}

/**
 * A stored recent list, read safely: project ids only, no repeats, at most the limit.
 * @param {unknown} stored
 * @returns {number[]}
 */
export function cleanRecent(stored) {
  if (!Array.isArray(stored)) return [];
  return [...new Set(stored.filter((x) => Number.isSafeInteger(x) && x > 0))].slice(0, RECENT_LIMIT);
}

/**
 * Projects for the switcher: recent ones first (in visit order), then the others by name.
 * @template {{ id: number, display: string }} P
 * @param {P[]} projects
 * @param {number[]} recent
 * @returns {{ recent: P[], others: P[] }}
 */
export function switcherProjects(projects, recent) {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const first = /** @type {P[]} */ (recent.map((id) => byId.get(id)).filter(Boolean));
  const taken = new Set(first);
  return { recent: first, others: projects.filter((p) => !taken.has(p)).sort((a, b) => a.display.localeCompare(b.display)) };
}

/**
 * @typedef {{ key: string, label: string, inBar: boolean }} NavRow
 */

/**
 * Rows of the administrator's project bar editor: every project-scoped type, the tabs first in their order, then the
 * others by name. Types switched off in some project still appear: the setting is studio-wide.
 * @param {NavType[]} types the studio schema's types
 * @param {ProjectNav | null | undefined} nav
 * @returns {NavRow[]}
 */
export function navRows(types, nav) {
  const scoped = types.filter((x) => x.projectScoped).sort((a, b) => a.labelPlural.localeCompare(b.labelPlural));
  const byKey = new Map(scoped.map((x) => [x.key, x]));
  const tabs = (nav?.tabs ?? []).filter((k) => byKey.has(k));
  const inBar = new Set(tabs);
  return [
    ...tabs.map((k) => ({ key: k, label: /** @type {NavType} */ (byKey.get(k)).labelPlural, inBar: true })),
    ...scoped.filter((x) => !inBar.has(x.key)).map((x) => ({ key: x.key, label: x.labelPlural, inBar: false })),
  ];
}

/**
 * The rows with one moved up (-1) or down (+1); out of range leaves them as they are.
 * @param {NavRow[]} rows
 * @param {number} index
 * @param {-1 | 1} delta
 */
export function moveRow(rows, index, delta) {
  const to = index + delta;
  if (index < 0 || index >= rows.length || to < 0 || to >= rows.length) return rows;
  const out = [...rows];
  [out[index], out[to]] = [/** @type {NavRow} */ (out[to]), /** @type {NavRow} */ (out[index])];
  return out;
}

/**
 * The setting the editor's rows stand for.
 * @param {NavRow[]} rows
 * @returns {ProjectNav}
 */
export function navOfRows(rows) {
  return { tabs: rows.filter((r) => r.inBar).map((r) => r.key) };
}
