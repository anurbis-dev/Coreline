// The top of every page (ADR-0034): the global bar (inbox, my tasks, projects, people, studio data, search, the user's
// menu) and, inside a project, the project bar: a project switcher and the project's entity types, ordered by the
// studio's `ui.projectNav` setting (ADR-0045), with the rest under "More". With a project banner (ADR-0078) the bar is
// tinted with it, blurred and darkened, outside the overview, with the banner's colour as a strip under it.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { sameValue, store, storedThenFresh } from "../lib/local-store.js";
import { h, render } from "../lib/dom.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { CHANGE_EVENT, LiveView } from "../lib/live-view.js";
import { notesOf } from "../lib/notes.js";
import { myTasksFilter, tasksOf } from "../lib/pipeline.js";
import { SCHEMA_EVENT, UNREAD_EVENT, realtime } from "../lib/realtime.js";
import { recordHref } from "../lib/record-paths.js";
import { navigate } from "../lib/router.js";
import { addRecent, cleanRecent, projectTabs, RECENT_LIMIT } from "../lib/project-nav.js";
import { searchSuggestions, switcherGroups } from "../lib/marks.js";
import { MARKS_EVENT, currentMarks, loadMarks, marksEvents, recordProjectVisit } from "../lib/personal-marks.js";
import { starButton } from "./star-button.js";
import { BANNER_FIELD, bannerField, isOverviewPath, watchProject } from "../lib/project-banner.js";
import { widgetsOf } from "../lib/overview.js";
import { readPersonal, writePersonal } from "../lib/personal-storage.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { loadTheme, saveTheme, schemeOf, switchScheme } from "../lib/theme.js";
import { loadUiSettings, projectNavOf, uiSettings, workloadModelOf } from "../lib/ui-settings.js";
import { loadNav, onNavChange } from "../lib/dashboard-nav.js";
import { holdsFinance, moneyModelOf } from "../lib/money.js";
import { changeLanguage, currentUser, onSessionChange, signOut } from "../lib/session.js";
import { languageMenuItems, languageMenuLabel } from "../lib/language-menu.js";
import { iconButton } from "../ui/controls.js";
import { icon } from "../ui/icons.js";
import { openMenu, openPopover } from "../ui/popover.js";

/** @type {Promise<{ id: number, display: string }[]> | null} */
let projects = null;
/** Whether the stored list may be drawn: not once members changed (here or, as the server said, elsewhere). */
let storedUsable = true;
onSessionChange(() => (projects = null));

/**
 * "My projects": after a reload the stored list at once, checked with the server behind it (ADR-0057 amendment); a
 * different answer replaces it and redraws the count.
 */
function loadProjects() {
  if (projects) return projects;
  const { held, fresh } = storedThenFresh("projects", async () => /** @type {{ id: number, display: string }[]} */ ((await api("GET", "/me/projects")).projects), storedUsable);
  if (Array.isArray(held)) {
    const mine = Promise.resolve(/** @type {{ id: number, display: string }[]} */ (held));
    projects = mine;
    fresh.then(
      (list) => {
        if (projects === mine) storedUsable = true;
        if (projects !== mine || sameValue(list, held)) return;
        projects = Promise.resolve(list);
        for (const bar of topbars) void bar.drawProjectCount();
      },
      () => {},
    );
    return mine;
  }
  const mine = fresh;
  projects = mine;
  mine.then(
    () => {
      // The server's answer is stored now: later reloads may draw it.
      if (projects === mine) storedUsable = true;
    },
    () => {
      if (projects === mine) projects = null;
    },
  );
  return mine;
}

/** How many projects the switcher lists besides the recent ones; "All projects" opens the full list. */
const SWITCHER_LIMIT = 50;

/**
 * Projects the reader may see (the server filters by permissions), not only those they are a member of: an
 * administrator is often a member of none. The recent ones, wherever they are, and the ones changed last.
 * @param {number[]} recent
 * Each with its banner's colour when known (ADR-0078): the small picture's column, so no big picture is signed.
 * @returns {Promise<{ id: number, display: string, color?: string }[]>}
 */
async function switchableProjects(recent) {
  const schema = await loadSchema();
  const field = schema.entityTypes.find((x) => x.key === "project")?.displayField ?? null;
  const columns = bannerField(schema) ? [{ key: "color", picture: { field: BANNER_FIELD } }] : [];
  /** @param {object} body */
  const query = async (body) =>
    /** @type {{ records: { id: number, fields: Record<string, unknown>, columns?: Record<string, any> }[] }} */ (await api("POST", "/query", { type: "project", ...body, ...(columns.length ? { columns } : {}) })).records;
  const [latest, visited] = await Promise.all([
    query({ sort: [{ field: "updated_at", dir: "desc" }], limit: SWITCHER_LIMIT }),
    recent.length ? query({ filter: { field: "id", op: "in", value: recent }, limit: recent.length }) : [],
  ]);
  /** @type {Map<number, { id: number, display: string, color?: string }>} */
  const out = new Map();
  for (const r of [...visited, ...latest]) {
    const color = r.columns?.color?.color;
    out.set(r.id, {
      id: r.id,
      display: field && typeof r.fields[field] === "string" ? /** @type {string} */ (r.fields[field]) : `#${r.id}`,
      ...(typeof color === "string" && /^#[0-9a-fA-F]{6}$/.test(color) ? { color } : {}),
    });
  }
  return [...out.values()];
}

/** The top bars on the page, so a membership change can redraw their project count. @type {Set<CtTopbar>} */
const topbars = new Set();

/**
 * Loads "my projects" again and redraws their count: after this client changed a project's members, and when the
 * server says permissions changed (the store is cleared then), so a membership change made elsewhere shows too.
 */
export function refreshProjects() {
  projects = null;
  storedUsable = false;
  if (!currentUser()) return;
  for (const bar of topbars) void bar.drawProjectCount();
}
store.onClear(refreshProjects);

/** The project a path is inside, if any. @param {string} path */
function projectOf(path) {
  const m = /^\/projects\/(\d+)(\/|$)/.exec(path);
  return m ? Number(m[1]) : null;
}

const RECENT_KEY = "coreline-recent-projects";

/** @returns {number[]} recent project ids, most recent first, in this browser */
function recentProjects() {
  try {
    return cleanRecent(JSON.parse(readPersonal(RECENT_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

/** @param {number} id */
function rememberProject(id) {
  const list = recentProjects();
  if (list[0] !== id) writePersonal(RECENT_KEY, JSON.stringify(addRecent(list, id)));
}

/** @param {string} color a project banner's colour */
function swatch(color) {
  const dot = h("span", { class: "ct-chip__dot", "aria-hidden": "true" });
  dot.style.background = color;
  return dot;
}

/** The app's mark. */
function logo() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 28 28");
  svg.setAttribute("width", "22");
  svg.setAttribute("height", "22");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "ct-logo");
  const add = (/** @type {string} */ tag, /** @type {Record<string, string>} */ attrs) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  };
  add("rect", { x: "1", y: "1", width: "26", height: "26", rx: "5", class: "ct-logo__box" });
  add("path", { d: "M6 9H22", class: "ct-logo__line ct-logo__line--dim" });
  add("path", { d: "M6 14H18", class: "ct-logo__line ct-logo__line--strong" });
  add("path", { d: "M6 19H14", class: "ct-logo__line ct-logo__line--mid" });
  add("circle", { cx: "21", cy: "14", r: "2", class: "ct-logo__dot" });
  return svg;
}

export class CtTopbar extends HTMLElement {
  global = h("header", { class: "ct-bar ct-bar--global" });
  project = h("nav", { class: "ct-bar ct-bar--project", hidden: true, "aria-label": t("nav.project") });
  inboxBadge = h("span", { class: "ct-count ct-count--on ct-num", hidden: true });
  tasksBadge = h("span", { class: "ct-count ct-count--on ct-num", hidden: true });
  projectsBadge = h("span", { class: "ct-count ct-count--on ct-num", hidden: true });
  searchBox = h("input", {
    class: "ct-input ct-bar__search",
    type: "search",
    placeholder: t("nav.search"),
    "aria-label": t("nav.search"),
    oninput: () => this.onSearchInput(this.searchBox),
    onfocus: () => this.onSearchInput(this.searchBox, true),
    onkeydown: (e) => this.onSearchKey(/** @type {KeyboardEvent} */ (e)),
  });
  /** The box whose empty-query suggestions (favourites and recent records, ADR-0090) are open, if any. @type {HTMLInputElement | null} */
  suggesting = null;
  onMarks = () => {
    // Redrawn only while the person is still in the empty box: a change must not open the panel by itself later.
    const box = this.suggesting;
    if (box && !box.value.trim() && box.isConnected && document.activeElement === box) void this.suggest(box);
  };
  /** @type {import("../ui/popover.js").PopoverHandle | null} */
  results = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  searchTimer = undefined;
  searchTicket = 0;
  /** @type {string | null} */
  firstResult = null;
  /** @type {LiveView | null} */
  myTasks = null;
  /** @type {(() => void) | null} */
  stopTasks = null;
  /**
   * What the project bar was last built from; the same inputs again only move the highlight.
   * @type {{ projectId: number, schema: unknown, ui: unknown, name: string, admin: boolean, current: unknown, overviewHref: string | null, budgetHref?: string | null, pinKey?: string } | null}
   */
  projectDrawn = null;
  /** The project whose banner is watched, as `id:withBanner`, and how to stop. */
  bannerKey = "";
  /** @type {(() => void) | null} */
  stopBanner = null;
  /** @type {import("../lib/project-banner.js").Banner | null} */
  banner = null;
  /** The blurred picture behind the project bar: one element, kept across redraws so it does not load again. */
  backdrop = h("span", { class: "ct-bar__backdrop", "aria-hidden": "true" });
  /** @type {HTMLImageElement} */
  backdropImg = /** @type {HTMLImageElement} */ (h("img", { class: "ct-bar__backdrop-img", alt: "", decoding: "async", fetchpriority: "low" }));
  onUnread = () => this.drawCounts();
  onNames = () => void this.drawProject();
  /** Whether the reader has the workload page. */
  workload = false;
  /** Studio dashboards pinned into the top bar for this reader (ADR-0103 slice 3). @type {import("../lib/dashboard-nav.js").NavPin[]} */
  topPins = [];
  /** The slots changed here: both bars read their pins again. */
  onNav = () => {
    this.projectDrawn = null;
    void this.loadTopPins();
    void this.drawProject();
  };
  /** @type {(() => void) | null} */
  stopNav = null;
  /** Whether the reader holds the finance ability (ADR-0088): rates in the user menu, the project's budget tab. */
  finance = false;
  onUiSettings = () => {
    void this.drawProject();
    void loadUiSettings().then((ui) => {
      this.finance = holdsFinance(ui);
      const on = workloadModelOf(ui) !== null;
      if (on === this.workload) return;
      this.workload = on;
      void loadSchema().then((schema) => this.drawGlobal(schema), () => this.drawGlobal());
    });
  };
  onSchema = () => {
    loadSchema().then(
      (schema) => this.drawGlobal(schema),
      () => {},
    );
    void this.drawProject();
  };

  connectedCallback() {
    topbars.add(this);
    render(this, this.global, this.project);
    realtime.addEventListener(UNREAD_EVENT, this.onUnread);
    links.addEventListener(NAMES_EVENT, this.onNames);
    realtime.addEventListener(SCHEMA_EVENT, this.onSchema);
    uiSettings.addEventListener("change", this.onUiSettings);
    marksEvents.addEventListener(MARKS_EVENT, this.onMarks);
    realtime.keepOpen = true;
    realtime.connect();
    this.stopNav = onNavChange(this.onNav);
    void this.start();
  }

  /** The top bar's pins; without them (a failed read) the bar keeps its fixed links. */
  async loadTopPins() {
    try {
      const nav = await loadNav(null);
      const same = JSON.stringify(nav.pins) === JSON.stringify(this.topPins);
      this.topPins = nav.pins;
      if (!same) void loadSchema().then((schema) => this.drawGlobal(schema), () => this.drawGlobal());
    } catch {
      // Asked again on the next change.
    }
  }

  disconnectedCallback() {
    topbars.delete(this);
    realtime.removeEventListener(UNREAD_EVENT, this.onUnread);
    links.removeEventListener(NAMES_EVENT, this.onNames);
    realtime.removeEventListener(SCHEMA_EVENT, this.onSchema);
    uiSettings.removeEventListener("change", this.onUiSettings);
    marksEvents.removeEventListener(MARKS_EVENT, this.onMarks);
    this.watchBanner(null, false);
    // Drawn afresh when attached again, so the banner is watched again too.
    this.projectDrawn = null;
    this.stopTasks?.();
    this.stopTasks = null;
    this.stopNav?.();
    this.stopNav = null;
  }

  async start() {
    this.drawGlobal();
    try {
      const [mine, schema, ui] = await Promise.all([loadProjects(), loadSchema(), loadUiSettings()]);
      // The workload link, when the reader gets a workload model (ADR-0064).
      this.workload = workloadModelOf(ui) !== null;
      this.finance = holdsFinance(ui);
      this.showProjectCount(mine.length);
      if (tasksOf(schema) && currentUser()?.person) {
        // A live view of ids only: the count stays right without fetching any record.
        const view = new LiveView(async () => []);
        view.addEventListener(CHANGE_EVENT, () => this.drawCounts());
        this.myTasks = view;
        this.stopTasks = realtime.subscribe({ type: "task", filter: myTasksFilter() }, (msg) => view.apply(msg));
      }
      this.drawGlobal(schema);
    } catch {
      // Without data the bar keeps its fixed links; pages show their own errors.
    }
    void this.loadTopPins();
    void this.update();
  }

  /** @param {number} count */
  showProjectCount(count) {
    this.projectsBadge.textContent = String(count);
    this.projectsBadge.hidden = count === 0;
  }

  async drawProjectCount() {
    try {
      this.showProjectCount((await loadProjects()).length);
    } catch {
      // The count is a convenience; the old one stays.
    }
  }

  drawCounts() {
    this.inboxBadge.textContent = String(realtime.unread);
    this.inboxBadge.hidden = realtime.unread === 0;
    const tasks = this.myTasks?.ids.length ?? 0;
    this.tasksBadge.textContent = String(tasks);
    this.tasksBadge.hidden = tasks === 0;
  }

  /** @param {import("../lib/schema.js").Schema} [schema] */
  drawGlobal(schema) {
    const user = currentUser();
    const has = (/** @type {string} */ key) => !schema || schema.entityTypes.some((x) => x.key === key);
    const studio = (schema?.entityTypes ?? []).filter((x) => !x.projectScoped && x.key !== "project" && x.key !== "person");
    const initials = (user?.name ?? "")
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0] ?? "")
      .join("")
      .toUpperCase();
    render(
      this.global,
      h(
        "div",
        { class: "ct-bar__start" },
        h("a", { class: "ct-bar__brand", href: "/projects", "aria-label": t("app.name") }, logo(), h("span", { class: "ct-bar__brand-name" }, t("app.name"))),
        h(
          "nav",
          { class: "ct-bar__nav", "aria-label": t("nav.main") },
          this.navLink("/inbox", "inbox", t("nav.inbox"), this.inboxBadge),
          has("task") ? this.navLink("/my-tasks", "tasks", t("nav.myTasks"), this.tasksBadge) : null,
          has("project") ? this.navLink("/projects", "projects", t("nav.projects"), this.projectsBadge) : null,
          has("person") ? this.navLink("/data/person", "people", t("nav.people")) : null,
          this.workload ? this.navLink("/workload", "activity", t("nav.workload")) : null,
          // Studio dashboards (ADR-0074): every signed-in user may keep their own.
          this.navLink("/dashboards", "layout", t("nav.dashboards")),
          // Studio dashboards pinned into the top bar (ADR-0103 slice 3), only those this reader may open.
          ...this.topPins.map((p) => this.navLink(`/dashboards/${p.id}`, "layout", p.name)),
          studio.length
            ? h(
                "button",
                {
                  type: "button",
                  class: `ct-bar__link${location.pathname.startsWith("/data/") && !location.pathname.startsWith("/data/person") && !location.pathname.startsWith("/data/project") ? " ct-bar__link--active" : ""}`,
                  title: t("nav.studio"),
                  "aria-haspopup": "menu",
                  onclick: (e) =>
                    void openMenu({
                      anchor: /** @type {Element} */ (e.currentTarget),
                      items: studio.map((x) => ({ label: x.labelPlural, onSelect: () => navigate(`/data/${x.key}`) })),
                    }),
                },
                icon("data"),
                h("span", { class: "ct-bar__link-text" }, t("nav.studio")),
              )
            : null,
        ),
      ),
      h(
        "div",
        { class: "ct-bar__end" },
        h("div", { class: "ct-bar__search-box" }, icon("search", { class: "ct-bar__search-icon" }), this.searchBox),
        iconButton({ icon: "search", label: t("nav.search"), class: "ct-bar__search-button", onclick: (e) => this.openPhoneSearch(/** @type {HTMLElement} */ (e.currentTarget)) }),
        h(
          "button",
          {
            type: "button",
            class: "ct-avatar ct-avatar--button",
            title: user?.name,
            "aria-label": t("nav.userMenu"),
            "aria-haspopup": "menu",
            onclick: (e) => this.openUserMenu(/** @type {Element} */ (e.currentTarget)),
          },
          initials,
        ),
      ),
    );
    this.drawCounts();
    this.markActive();
  }

  /**
   * @param {string} href
   * @param {string} iconName
   * @param {string} label
   * @param {HTMLElement} [badge]
   */
  navLink(href, iconName, label, badge) {
    return h("a", { class: "ct-bar__link", href, title: label, "data-nav": href }, icon(iconName), h("span", { class: "ct-bar__link-text" }, label), badge ?? null);
  }

  markActive() {
    const path = location.pathname;
    for (const link of this.global.querySelectorAll("[data-nav]")) {
      const href = /** @type {HTMLElement} */ (link).dataset.nav ?? "";
      const here = path === href || path.startsWith(`${href}/`) || (href === "/projects" && path === "/");
      link.classList.toggle("ct-bar__link--active", here && projectOf(path) === null);
      if (here) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }

  /** @param {Element} anchor */
  openUserMenu(anchor) {
    const user = currentUser();
    openMenu({
      anchor,
      align: "end",
      items: [
        { heading: user?.name ?? "" },
        // One step between light and dark; switching back gives the person's own colors back (lib/theme.js).
        (() => {
          const dark = schemeOf(loadTheme().colors) === "dark";
          return { label: t(dark ? "nav.lightTheme" : "nav.darkTheme"), icon: dark ? "sun" : "moon", onSelect: () => saveTheme(switchScheme(loadTheme())) };
        })(),
        { label: t("account.mine"), icon: "user", onSelect: () => navigate("/account") },
        // The journal as the reader may see it (ADR-0068); administrators also have the full one in Admin.
        { label: t("history.title"), icon: "activity", onSelect: () => navigate("/history") },
        // Records moved to the Trash that the reader may see (ADR-0077); restoring needs the delete right.
        { label: t("trash.title"), icon: "trash", onSelect: () => navigate("/trash") },
        { label: t("nav.theme"), icon: "palette", onSelect: () => navigate("/settings/theme") },
        // The interface language (ADR-0115): stored on the server, so it follows the person to every device.
        { label: languageMenuLabel(), icon: "languages", submenu: () => languageMenuItems(changeLanguage) },
        { label: t("nav.downloadDeck"), icon: "download", onSelect: () => navigate("/deck") },
        ...(user?.isAdmin ? [{ label: t("admin.title"), icon: "shield", onSelect: () => navigate("/admin") }] : []),
        // Finance holders who are not administrators reach the rate editor from here (ADR-0088).
        ...(!user?.isAdmin && this.finance ? [{ label: t("admin.rates"), icon: "shield", onSelect: () => navigate("/admin/rates") }] : []),
        { separator: true },
        {
          label: t("nav.signOut"),
          icon: "sign-out",
          onSelect: () => {
            signOut()
              .catch(() => {
                // The session may already be gone on the server; the sign-in page is shown either way.
              })
              .finally(() => navigate("/login", { replace: true }));
          },
        },
      ],
    });
  }

  /** Redraws for the current address; the shell calls it after every route change. */
  async update() {
    this.closeResults();
    this.markActive();
    await this.drawProject();
  }

  async drawProject() {
    const path = location.pathname;
    const projectId = projectOf(path);
    if (projectId === null) {
      this.project.hidden = true;
      this.projectDrawn = null;
      this.watchBanner(null, false);
      render(this.project);
      return;
    }
    try {
      const [schema, ui, nav] = await Promise.all([loadSchema(projectId), loadUiSettings(), loadNav(projectId).catch(() => null)]);
      if (path !== location.pathname) return;
      links.setTypes(schema.entityTypes);
      const { tabs, more } = projectTabs(schema.entityTypes, projectNavOf(ui));
      rememberProject(projectId);
      recordProjectVisit(projectId);
      const notes = notesOf(schema);
      const hrefOf = (/** @type {import("../lib/schema.js").EntityType} */ x) => (notes && x.key === notes.type.key ? `/projects/${projectId}/notes` : `/projects/${projectId}/${x.key}`);
      // The overview is the project's own address: it is "here" only there, not on every page under it (ADR-0062).
      // With a landing dashboard (ADR-0103 slice 3) the first tab leads there; it is "here" on every dashboard page.
      const pins = nav?.pins ?? [];
      const overviewHref = widgetsOf(ui, projectId).length || nav?.landing ? `/projects/${projectId}` : null;
      const pinHrefs = pins.map((p) => `/projects/${projectId}/dashboards/${p.id}`);
      // The project's dashboards are tabs of the overview's page (ADR-0074); a pinned one is its own tab.
      const isHere = (/** @type {string} */ href) =>
        path === href ||
        (href !== overviewHref ? !pinHrefs.includes(href) && path.startsWith(`${href}/`) : path.startsWith(`${href}/dashboards`) && !pinHrefs.some((p) => path === p || path.startsWith(`${p}/`)));
      // A type under "More" that is open now is named on the button, so the bar always says where you are.
      const current = more.find((x) => isHere(hrefOf(x)));
      const name = links.name({ type: "project", id: projectId }) ?? t("grid.project");
      const admin = Boolean(currentUser()?.isAdmin);
      // The project's budget (ADR-0088), for finance holders when the money model budgets something.
      const budgetHref = holdsFinance(ui) && (moneyModelOf(ui)?.budgets.length ?? 0) > 0 ? `/projects/${projectId}/budget` : null;
      // Moving between tabs of the same project only moves the highlight: the bar is not rebuilt, so nothing in it
      // flickers or loses hover and focus.
      const pinKey = JSON.stringify(pins);
      const drawn = { projectId, schema, ui, name, admin, current, overviewHref, budgetHref, pinKey };
      const last = this.projectDrawn;
      if (last && !this.project.hidden && Object.entries(drawn).every(([k, v]) => last[/** @type {keyof typeof last} */ (k)] === v)) {
        for (const a of this.project.querySelectorAll("a.ct-bar__tab")) {
          const here = isHere(a.getAttribute("href") ?? "");
          a.classList.toggle("ct-bar__tab--active", here);
          if (here) a.setAttribute("aria-current", "page");
          else a.removeAttribute("aria-current");
        }
        this.applyBanner(projectId);
        return;
      }
      this.projectDrawn = drawn;
      const tab = (/** @type {import("../lib/schema.js").EntityType} */ x) => {
        const href = hrefOf(x);
        const here = isHere(href);
        return h("a", { class: `ct-bar__tab${here ? " ct-bar__tab--active" : ""}`, href, "data-label": x.labelPlural, "aria-current": here ? "page" : null }, x.labelPlural);
      };
      const moreButton = more.length
        ? h(
            "button",
            {
              type: "button",
              class: `ct-bar__tab ct-bar__tab--more${current ? " ct-bar__tab--active" : ""}`,
              "aria-haspopup": "menu",
              "aria-expanded": "false",
              onclick: (e) => {
                const anchor = /** @type {Element} */ (e.currentTarget);
                anchor.setAttribute("aria-expanded", "true");
                openMenu({
                  anchor,
                  items: more.map((x) => ({ label: x.labelPlural, active: x === current, onSelect: () => navigate(hrefOf(x)) })),
                  onClose: () => anchor.setAttribute("aria-expanded", "false"),
                });
              },
            },
            current ? current.labelPlural : t("nav.more"),
            icon("chevron-down", { class: "ct-bar__caret" }),
          )
        : null;
      this.project.hidden = false;
      render(
        this.project,
        h(
          "div",
          { class: "ct-bar__tabs", "data-pan": "" },
          h(
            "button",
            {
              type: "button",
              class: "ct-bar__project-name",
              title: t("nav.switchProject"),
              "aria-haspopup": "menu",
              "aria-expanded": "false",
              onclick: (e) => void this.openSwitcher(/** @type {Element} */ (e.currentTarget), projectId),
            },
            h("span", { class: "ct-bar__project-text" }, name),
            icon("chevron-down", { class: "ct-bar__caret" }),
          ),
          overviewHref
            ? h(
                "a",
                { class: `ct-bar__tab${isHere(overviewHref) ? " ct-bar__tab--active" : ""}`, href: overviewHref, "data-label": t("overview.title"), "aria-current": isHere(overviewHref) ? "page" : null },
                t("overview.title"),
              )
            : null,
          // Pinned dashboards (ADR-0103 slice 3), only those this reader may open, after the overview.
          pins.map((p, i) => {
            const href = /** @type {string} */ (pinHrefs[i]);
            const here = isHere(href);
            return h("a", { class: `ct-bar__tab${here ? " ct-bar__tab--active" : ""}`, href, "data-label": p.name, "aria-current": here ? "page" : null }, p.name);
          }),
          tabs.map(tab),
          moreButton,
          budgetHref
            ? h(
                "a",
                { class: `ct-bar__tab${isHere(budgetHref) ? " ct-bar__tab--active" : ""}`, href: budgetHref, "data-label": t("budget.title"), "aria-current": isHere(budgetHref) ? "page" : null },
                t("budget.title"),
              )
            : null,
        ),
        // The project's settings menu: its Trash for every member (ADR-0077), its settings for administrators.
        iconButton({
          icon: "settings",
          label: t("nav.projectMenu"),
          haspopup: true,
          onclick: (e) =>
            void openMenu({
              anchor: /** @type {Element} */ (e.currentTarget),
              align: "end",
              items: [
                ...(admin ? [{ label: t("nav.projectSettings"), icon: "settings", onSelect: () => navigate(`/admin/projects/${projectId}`) }] : []),
                { label: t("trash.projectTrash"), icon: "trash", onSelect: () => navigate(`/projects/${projectId}/trash`) },
              ],
            }),
        }),
      );
      // The banner is read after the bar is drawn, so it never delays it; its picture fades in when loaded.
      this.project.prepend(this.backdrop);
      this.watchBanner(projectId, Boolean(bannerField(schema)));
      this.applyBanner(projectId);
    } catch {
      this.project.hidden = true;
    }
  }

  /**
   * Watches the project's banner (ADR-0078) while its pages are open; null stops.
   * @param {number | null} projectId
   * @param {boolean} withBanner whether the reader's schema has the banner field
   */
  watchBanner(projectId, withBanner) {
    const key = projectId === null ? "" : `${projectId}:${withBanner}`;
    if (key === this.bannerKey) return;
    this.stopBanner?.();
    this.stopBanner = null;
    this.bannerKey = key;
    this.banner = null;
    if (projectId === null) return this.applyBanner(null);
    this.applyBanner(projectId);
    this.stopBanner = watchProject(projectId, withBanner, (state) => {
      this.banner = state.banner;
      this.applyBanner(projectId);
    });
  }

  /**
   * Tints the bar with the banner outside the overview (whose large header shows it): the small picture, blurred and
   * darkened behind a scrim (CSS), and the banner's colour as a strip under the bar. Without a picture the bar is plain.
   * @param {number | null} projectId
   */
  applyBanner(projectId) {
    const b = this.banner;
    const url = projectId !== null && b?.url && !isOverviewPath(location.pathname, projectId) ? b.url : null;
    const bar = this.project;
    bar.classList.toggle("ct-bar--banner", url !== null);
    if (url && b?.color) bar.style.setProperty("--ct-banner-color", b.color);
    else bar.style.removeProperty("--ct-banner-color");
    const img = this.backdropImg;
    if (!url) {
      img.classList.remove("ct-bar__backdrop-img--shown");
      return;
    }
    if (img.getAttribute("src") === url) return;
    img.classList.remove("ct-bar__backdrop-img--shown");
    img.onload = () => {
      if (img.getAttribute("src") === url) img.classList.add("ct-bar__backdrop-img--shown");
    };
    // A picture that cannot be loaded leaves the scrim over the bar's own colour: tabs stay readable.
    img.onerror = null;
    img.src = url;
    if (!this.backdrop.contains(img)) this.backdrop.append(img);
  }

  /**
   * The project switcher: recent projects first, then the others; the project's details at the end.
   * @param {Element} anchor
   * @param {number} projectId the project open now
   */
  async openSwitcher(anchor, projectId) {
    // The person's favourites and recent projects follow them between devices (ADR-0090); until the server's lists
    // are known (or when they cannot be read), this browser's own recent list stands in.
    const known = currentMarks().marks ?? (await loadMarks().catch(() => null));
    const marks = known ?? { favourites: [], recents: recentProjects().map((id) => ({ type: "project", id, display: null, project: null, at: "" })) };
    const wanted = [...new Set([...marks.favourites, ...marks.recents].filter((m) => m.type === "project").map((m) => m.id))];
    /** @type {{ id: number, display: string }[]} */
    let visible = [];
    try {
      visible = await switchableProjects(wanted);
    } catch {
      // Without the list the menu still offers the details and all projects.
    }
    const { favourites, recent, others } = switcherGroups(visible, marks, RECENT_LIMIT);
    /** @type {import("../ui/popover.js").PopoverHandle | null} */
    let menu = null;
    const item = (/** @type {{ id: number, display: string, color?: string }} */ p) => {
      const go = h(
        "button",
        {
          type: "button",
          class: `ct-menu__item${p.id === projectId ? " ct-menu__item--active" : ""}`,
          role: "menuitem",
          onclick: () => {
            menu?.close();
            navigate(`/projects/${p.id}`);
          },
        },
        p.color ? swatch(p.color) : null,
        h("span", { class: "ct-menu__label" }, p.display),
      );
      return { element: h("div", { class: "ct-menu__row" }, go, starButton({ type: "project", id: p.id, display: () => p.display })) };
    };
    anchor.setAttribute("aria-expanded", "true");
    menu = openMenu({
      anchor,
      onClose: () => anchor.setAttribute("aria-expanded", "false"),
      items: [
        ...(favourites.length ? [{ heading: t("marks.favourites") }, ...favourites.map(item)] : []),
        ...(recent.length ? [{ heading: t("nav.recentProjects") }, ...recent.map(item)] : []),
        ...(others.length ? [{ heading: t("nav.otherProjects") }, ...others.map(item)] : []),
        { separator: true },
        { label: t("nav.projectDetails"), onSelect: () => navigate(`/data/project/${projectId}`) },
        { label: t("nav.allProjects"), icon: "projects", onSelect: () => navigate("/projects") },
      ],
    });
  }

  // --- Search ----------------------------------------------------------------------------------

  /**
   * @param {HTMLInputElement} box
   * @param {boolean} [focused] the box was just focused: an empty box shows its suggestions at once
   */
  onSearchInput(box, focused = false) {
    clearTimeout(this.searchTimer);
    if (!box.value.trim()) {
      ++this.searchTicket;
      void this.suggest(box);
      return;
    }
    if (focused) return;
    this.suggesting = null;
    this.searchTimer = setTimeout(() => void this.search(box), 200);
  }

  /**
   * What an empty search box offers (ADR-0090): the person's favourites and the records they opened last, each read
   * by the server through their permissions. While the lists load the panel says so (after a moment, so a quick
   * answer does not blink); when they cannot be read it says so with a way to try again; with neither, no panel.
   * @param {HTMLInputElement} box
   */
  async suggest(box) {
    const ticket = this.searchTicket;
    this.suggesting = box;
    void loadMarks();
    /** @type {import("../lib/schema.js").Schema} */
    let schema;
    try {
      schema = await loadSchema(projectOf(location.pathname));
    } catch {
      return;
    }
    if (ticket !== this.searchTicket || box.value.trim() || this.suggesting !== box) return;
    const { marks, state } = currentMarks();
    const { favourites, recent } = searchSuggestions(marks, (k) => entityType(schema, k)?.label ?? null, 8);
    /** @type {Node[]} */
    const rows = [];
    const link = (/** @type {import("../lib/marks.js").Mark & { label: string, typeLabel: string }} */ m) => {
      const href = m.type === "project" ? `/projects/${m.id}` : recordHref(schema, { type: m.type, id: m.id }, m.project);
      return h(
        "a",
        {
          class: "ct-menu__item",
          href,
          onclick: () => {
            box.value = "";
            this.suggesting = null;
            this.closeResults();
          },
        },
        h("span", { class: "ct-menu__label" }, m.label),
        h("span", { class: "ct-search-suggest__type" }, m.typeLabel),
      );
    };
    if (favourites.length) rows.push(h("div", { class: "ct-menu__heading" }, icon("star"), " ", t("marks.favourites")), ...favourites.map(link));
    if (recent.length) rows.push(h("div", { class: "ct-menu__heading" }, icon("history"), " ", t("marks.recent")), ...recent.map(link));
    if (!marks && state === "failed")
      rows.push(
        h(
          "p",
          { class: "ct-search-suggest__state ct-muted", role: "status" },
          t("marks.loadFailed"),
          " ",
          h("button", { type: "button", class: "ct-link-button", onclick: () => void loadMarks(true) }, t("marks.retry")),
        ),
      );
    if (!rows.length && !marks && state === "loading") {
      // Shown only if the lists are still loading after a moment (docs/ui-states.md rule 9).
      setTimeout(() => {
        if (ticket === this.searchTicket && this.suggesting === box && !box.value.trim() && currentMarks().state === "loading" && document.activeElement === box) {
          this.showPanel(box, [h("p", { class: "ct-search-suggest__state ct-muted", role: "status" }, t("app.loading"))]);
        }
      }, 300);
      return;
    }
    if (!rows.length) {
      // Nothing to offer: no panel, but a star or an open elsewhere while the box stays focused still shows here.
      const old = this.results;
      this.results = null;
      old?.close();
      return;
    }
    this.showPanel(box, rows);
  }

  /**
   * Opens the panel under a search box with these rows, replacing the one open.
   * @param {HTMLInputElement} box
   * @param {Node[]} rows
   */
  showPanel(box, rows) {
    const old = this.results;
    this.results = null;
    old?.close();
    const panel = openPopover({
      anchor: box,
      className: "ct-pop--search",
      content: h("div", { class: "ct-menu" }, rows),
      // Closed by the person (a press outside, Escape): the suggestions stay closed until the box is used again.
      onClose: () => {
        if (this.results !== panel) return;
        this.results = null;
        this.suggesting = null;
      },
      focus: false,
    });
    this.results = panel;
  }

  /** @param {KeyboardEvent} e */
  onSearchKey(e) {
    if (e.key === "Enter" && this.firstResult) {
      navigate(this.firstResult);
      this.searchBox.value = "";
      this.closeResults();
    }
  }

  closeResults() {
    this.suggesting = null;
    this.results?.close();
    this.results = null;
    this.firstResult = null;
  }

  /** @param {HTMLInputElement} box */
  async search(box) {
    const q = box.value.trim();
    const ticket = ++this.searchTicket;
    if (!q) {
      this.closeResults();
      return;
    }
    try {
      const projectId = projectOf(location.pathname);
      const [{ results }, schema] = await Promise.all([api("GET", `/search?q=${encodeURIComponent(q)}&limit=8`), loadSchema(projectId)]);
      if (ticket !== this.searchTicket) return;
      this.closeResults();
      /** @type {Node[]} */
      const rows = [];
      for (const group of results) {
        rows.push(h("div", { class: "ct-menu__heading" }, group.label));
        for (const r of group.records) {
          const href = recordHref(schema, { type: group.type, id: r.id }, r.project ?? null);
          this.firstResult ??= href;
          rows.push(h("a", { class: "ct-menu__item", href, onclick: () => ((box.value = ""), this.closeResults()) }, h("span", { class: "ct-menu__label" }, r.display)));
        }
      }
      if (!rows.length) rows.push(h("p", { class: "ct-picker-list__empty ct-muted" }, t("grid.empty")));
      this.results = openPopover({ anchor: box, className: "ct-pop--search", content: h("div", { class: "ct-menu" }, rows), onClose: () => (this.results = null), focus: false });
    } catch {
      // Search is a convenience; a failure just shows no results.
    }
  }

  /**
   * On a phone the search box lives in a panel under its button.
   * @param {HTMLElement} anchor
   */
  openPhoneSearch(anchor) {
    const box = h("input", {
      class: "ct-input",
      type: "search",
      placeholder: t("nav.search"),
      "aria-label": t("nav.search"),
      oninput: () => this.onSearchInput(box),
      onfocus: () => this.onSearchInput(box, true),
    });
    openPopover({ anchor, align: "end", className: "ct-pop--phone-search", content: box });
    box.focus();
  }
}
