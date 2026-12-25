// Tabs inside a dashboard (ADR-0103 slice 3), the part every client shares: the shape of `definition.tabs`, which
// widgets the open tab holds, and the edits of the tab list (the web client and the CLI make the same definitions).

/** Tabs a dashboard holds at most, and widgets per tab (one `read-many` reads the open tab). */
export const MAX_TABS = 10;
export const MAX_TAB_WIDGETS = 20;
export const MAX_TAB_TITLE = 80;

const KEY = /^[a-z][a-z0-9_]{0,39}$/;

export interface DashboardTab {
  key: string;
  title: string;
  /** Widget keys, each in exactly one tab. */
  widgets: string[];
}

/** The few keys of a widget the tabs depend on. */
export interface TabWidget {
  key: string;
  follow?: { source: string; path: string } | undefined;
}

export interface TabbedDefinition<W extends TabWidget = TabWidget> {
  widgets: W[];
  tabs?: DashboardTab[];
  [more: string]: unknown;
}

/**
 * What is wrong with a definition's `tabs`, or null (also when it has none): 1–10 tabs with distinct keys and titles of
 * 1–80 characters; every widget in exactly one tab; at most 20 widgets a tab; a follower in its source's tab.
 */
export function tabsProblem(tabs: unknown, widgets: readonly TabWidget[]): string | null {
  if (tabs === undefined) return null;
  if (!Array.isArray(tabs) || tabs.length < 1 || tabs.length > MAX_TABS) return `definition.tabs must be a list of 1 to ${MAX_TABS} tabs`;
  const keys = new Set<string>();
  const where = new Map<string, string>();
  const known = new Set(widgets.map((w) => w.key));
  for (const [i, t] of tabs.entries()) {
    if (t === null || typeof t !== "object" || Array.isArray(t)) return `tab ${i + 1} must be { "key", "title", "widgets" }`;
    const extra = Object.keys(t).filter((k) => k !== "key" && k !== "title" && k !== "widgets");
    if (extra.length) return `tab ${i + 1}: unknown keys ${extra.join(", ")}`;
    const { key, title, widgets: list } = t as Record<string, unknown>;
    if (typeof key !== "string" || !KEY.test(key)) return `tab ${i + 1}: a key of a-z, 0-9 and _ (up to 40, starting with a letter) is required`;
    if (keys.has(key)) return `tab key "${key}" is used twice`;
    keys.add(key);
    if (typeof title !== "string" || !title.trim() || title.length > MAX_TAB_TITLE) return `tab "${key}": a title of 1 to ${MAX_TAB_TITLE} characters is required`;
    if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) return `tab "${key}": widgets must be a list of widget keys`;
    if (list.length > MAX_TAB_WIDGETS) return `tab "${key}": at most ${MAX_TAB_WIDGETS} widgets a tab`;
    for (const w of list as string[]) {
      if (!known.has(w)) return `tab "${key}" names "${w}", which is not a widget of this dashboard`;
      const other = where.get(w);
      if (other !== undefined) return `widget "${w}" is in two tabs ("${other}" and "${key}")`;
      where.set(w, key);
    }
  }
  const loose = widgets.find((w) => !where.has(w.key));
  if (loose) return `widget "${loose.key}" is in no tab: with tabs, every widget is in one`;
  const across = widgets.find((w) => w.follow && where.get(w.follow.source) !== undefined && where.get(w.follow.source) !== where.get(w.key));
  if (across) return `widget "${across.key}" follows "${across.follow!.source}" on another tab: a widget follows one of its own tab`;
  return null;
}

/** A definition's tabs when well formed enough to read, else none. */
export function tabsOf(d: { tabs?: unknown } | null | undefined): DashboardTab[] {
  const tabs = d?.tabs;
  if (!Array.isArray(tabs)) return [];
  return tabs.filter(
    (t): t is DashboardTab => t !== null && typeof t === "object" && typeof t.key === "string" && typeof t.title === "string" && Array.isArray(t.widgets),
  );
}

/**
 * The tab a page opens (the one asked for, else the first; null without tabs) and its widgets, in the stored order.
 * Without tabs, every widget.
 */
export function openTab<W extends TabWidget>(d: { widgets: W[]; tabs?: unknown }, key: string | null | undefined): { tab: DashboardTab | null; widgets: W[] } {
  const tabs = tabsOf(d);
  if (!tabs.length) return { tab: null, widgets: d.widgets };
  const tab = tabs.find((t) => t.key === key) ?? tabs[0]!;
  const keys = new Set(tab.widgets);
  return { tab, widgets: d.widgets.filter((w) => keys.has(w.key)) };
}

/** A key for a new tab from its title, unused among `taken`. */
export function tabKey(title: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base =
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^[^a-z]+/, "")
      .replace(/_+$/, "")
      .slice(0, 36) || "tab";
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

/** An edit refused, with why (a full tab, an unknown key...). */
export class TabEditError extends Error {}

/**
 * A definition with one tab's widgets replaced by `widgets` (in that order); the other tabs and their widgets are
 * kept. Without tabs, the whole list. A new widget whose key another tab's widget has gets a free key.
 */
export function withTabWidgets<D extends TabbedDefinition>(d: D, key: string | null, widgets: D["widgets"]): D {
  const tabs = tabsOf(d);
  if (!tabs.length) return { ...d, widgets };
  const tab = tabs.find((t) => t.key === key) ?? tabs[0]!;
  const others = new Set(tabs.filter((t) => t !== tab).flatMap((t) => t.widgets));
  const taken = new Set([...others, ...widgets.map((w) => w.key)]);
  const placed = widgets.map((w) => {
    if (!others.has(w.key)) return w;
    let n = 2;
    while (taken.has(`${w.key.slice(0, 36)}_${n}`)) n++;
    const fresh = `${w.key.slice(0, 36)}_${n}`;
    taken.add(fresh);
    return { ...w, key: fresh };
  });
  const kept = d.widgets.filter((w) => others.has(w.key));
  return {
    ...d,
    widgets: [...kept, ...placed],
    tabs: tabs.map((t) => (t === tab ? { ...t, widgets: placed.map((w) => w.key) } : t)),
  };
}

/**
 * A definition with a new tab at the end. The first tab added to a page without tabs makes two: the widgets so far
 * become the first, titled `firstTitle`.
 */
export function addTab<D extends TabbedDefinition>(d: D, title: string, firstTitle: string, key?: string): { definition: D; key: string } {
  const name = title.trim();
  if (!name || name.length > MAX_TAB_TITLE) throw new TabEditError(`a title of 1 to ${MAX_TAB_TITLE} characters is required`);
  let tabs = tabsOf(d);
  if (!tabs.length) tabs = [{ key: tabKey(firstTitle, []), title: firstTitle.trim().slice(0, MAX_TAB_TITLE) || "1", widgets: d.widgets.map((w) => w.key) }];
  if (tabs.length >= MAX_TABS) throw new TabEditError(`at most ${MAX_TABS} tabs`);
  const taken = tabs.map((t) => t.key);
  if (key !== undefined && (!KEY.test(key) || taken.includes(key))) throw new TabEditError(`tab key "${key}" is not valid or is taken`);
  const k = key ?? tabKey(name, taken);
  return { definition: { ...d, tabs: [...tabs, { key: k, title: name, widgets: [] }] }, key: k };
}

/** A definition with a tab renamed. */
export function renameTab<D extends TabbedDefinition>(d: D, key: string, title: string): D {
  const name = title.trim();
  if (!name || name.length > MAX_TAB_TITLE) throw new TabEditError(`a title of 1 to ${MAX_TAB_TITLE} characters is required`);
  const tabs = tabsOf(d);
  if (!tabs.some((t) => t.key === key)) throw new TabEditError(`no tab "${key}"`);
  return { ...d, tabs: tabs.map((t) => (t.key === key ? { ...t, title: name } : t)) };
}

/** A definition with a tab moved one place left (-1) or right (+1). */
export function moveTab<D extends TabbedDefinition>(d: D, key: string, by: -1 | 1): D {
  const tabs = [...tabsOf(d)];
  const i = tabs.findIndex((t) => t.key === key);
  if (i < 0) throw new TabEditError(`no tab "${key}"`);
  const j = i + by;
  if (j < 0 || j >= tabs.length) return d;
  [tabs[i], tabs[j]] = [tabs[j]!, tabs[i]!];
  return { ...d, tabs };
}

/**
 * A definition without a tab and its widgets. Followers of a removed widget left on other tabs cannot exist (a follow
 * stays within its tab). The last tab removed leaves a page without tabs.
 */
export function removeTab<D extends TabbedDefinition>(d: D, key: string): D {
  const tabs = tabsOf(d);
  const tab = tabs.find((t) => t.key === key);
  if (!tab) throw new TabEditError(`no tab "${key}"`);
  const gone = new Set(tab.widgets);
  const rest = tabs.filter((t) => t !== tab);
  const { tabs: _tabs, ...base } = d;
  const widgets = d.widgets.filter((w) => !gone.has(w.key));
  return (rest.length ? { ...base, widgets, tabs: rest } : { ...base, widgets }) as D;
}

/**
 * A definition with a widget moved to another tab, after that tab's widgets (its grid place is dropped, so the page
 * places it at the end). A follow that would cross tabs is dropped: the moved widget's own, and its followers'.
 * Returns the keys whose follow was dropped.
 */
export function moveWidgetToTab<D extends TabbedDefinition>(d: D, widget: string, to: string): { definition: D; unlinked: string[] } {
  type W = D["widgets"][number];
  const tabs = tabsOf(d);
  const target = tabs.find((t) => t.key === to);
  if (!target) throw new TabEditError(`no tab "${to}"`);
  const w = d.widgets.find((x) => x.key === widget);
  if (!w) throw new TabEditError(`no widget "${widget}"`);
  if (target.widgets.includes(widget)) return { definition: d, unlinked: [] };
  if (target.widgets.length >= MAX_TAB_WIDGETS) throw new TabEditError(`tab "${target.title}" holds ${MAX_TAB_WIDGETS} widgets already`);
  const unlinked: string[] = [];
  const widgets = d.widgets.map((x) => {
    let next = x;
    if (x.key === widget) {
      const { grid: _grid, ...rest } = x as W & { grid?: unknown };
      next = rest as W;
      if (x.follow && !target.widgets.includes(x.follow.source)) unlinked.push(x.key);
    } else if (x.follow?.source === widget) unlinked.push(x.key);
    if (unlinked.includes(x.key)) {
      const { follow: _follow, ...rest } = next;
      next = rest as W;
    }
    return next;
  });
  return {
    definition: { ...d, widgets, tabs: tabs.map((t) => (t.key === to ? { ...t, widgets: [...t.widgets, widget] } : { ...t, widgets: t.widgets.filter((k) => k !== widget) })) },
    unlinked,
  };
}
