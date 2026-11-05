// The top of every page (ADR-0030): the global bar (inbox, my tasks, projects, people, studio data, search, the user's
// menu) and, inside a project, the project bar with the project's entity types from the schema.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText, openForm } from "../lib/form.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { CHANGE_EVENT, LiveView } from "../lib/live-view.js";
import { notesOf } from "../lib/notes.js";
import { myTasksFilter, tasksOf } from "../lib/pipeline.js";
import { SCHEMA_EVENT, UNREAD_EVENT, realtime } from "../lib/realtime.js";
import { recordHref } from "../lib/record-paths.js";
import { navigate } from "../lib/router.js";
import { forgetSchema, loadSchema } from "../lib/schema.js";
import { currentUser, onSessionChange, signOut } from "../lib/session.js";
import { iconButton } from "../ui/controls.js";
import { icon } from "../ui/icons.js";
import { openMenu, openPopover } from "../ui/popover.js";
import { showError } from "../ui/toast.js";

/** @type {Promise<{ id: number, display: string }[]> | null} */
let projects = null;
onSessionChange(() => (projects = null));

function loadProjects() {
  if (!projects) {
    projects = api("GET", "/me/projects").then((/** @type {{ projects: { id: number, display: string }[] }} */ d) => d.projects);
    projects.catch(() => (projects = null));
  }
  return projects;
}

/** The project a path is inside, if any. @param {string} path */
function projectOf(path) {
  const m = /^\/projects\/(\d+)(\/|$)/.exec(path);
  return m ? Number(m[1]) : null;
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
  inboxBadge = h("span", { class: "ct-count ct-count--on ct-mono", hidden: true });
  tasksBadge = h("span", { class: "ct-count ct-count--on ct-mono", hidden: true });
  projectsBadge = h("span", { class: "ct-count ct-count--on ct-mono", hidden: true });
  searchBox = h("input", {
    class: "ct-input ct-bar__search",
    type: "search",
    placeholder: t("nav.search"),
    "aria-label": t("nav.search"),
    oninput: () => this.onSearchInput(this.searchBox),
    onkeydown: (e) => this.onSearchKey(/** @type {KeyboardEvent} */ (e)),
  });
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
  onUnread = () => this.drawCounts();
  onNames = () => void this.drawProject();
  onSchema = () => {
    loadSchema().then(
      (schema) => this.drawGlobal(schema),
      () => {},
    );
    void this.drawProject();
  };

  connectedCallback() {
    render(this, this.global, this.project);
    realtime.addEventListener(UNREAD_EVENT, this.onUnread);
    links.addEventListener(NAMES_EVENT, this.onNames);
    realtime.addEventListener(SCHEMA_EVENT, this.onSchema);
    realtime.keepOpen = true;
    realtime.connect();
    void this.start();
  }

  disconnectedCallback() {
    realtime.removeEventListener(UNREAD_EVENT, this.onUnread);
    links.removeEventListener(NAMES_EVENT, this.onNames);
    realtime.removeEventListener(SCHEMA_EVENT, this.onSchema);
    this.stopTasks?.();
    this.stopTasks = null;
  }

  async start() {
    this.drawGlobal();
    try {
      const [mine, schema] = await Promise.all([loadProjects(), loadSchema()]);
      this.projectsBadge.textContent = String(mine.length);
      this.projectsBadge.hidden = mine.length === 0;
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
    void this.update();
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
            class: "ct-avatar ct-avatar--button ct-mono",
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
        { label: t("nav.theme"), icon: "palette", onSelect: () => navigate("/settings/theme") },
        ...(user?.isAdmin ? [{ label: t("admin.title"), icon: "shield", onSelect: () => navigate("/admin") }] : []),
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
      render(this.project);
      return;
    }
    try {
      const schema = await loadSchema(projectId);
      if (path !== location.pathname) return;
      links.setTypes(schema.entityTypes);
      const types = schema.entityTypes.filter((x) => x.projectScoped && x.enabled !== false);
      const notes = notesOf(schema);
      const tab = (/** @type {string} */ href, /** @type {string} */ label) => {
        const here = path === href || path.startsWith(`${href}/`);
        return h("a", { class: `ct-bar__tab${here ? " ct-bar__tab--active" : ""}`, href, "aria-current": here ? "page" : null }, label);
      };
      this.project.hidden = false;
      render(
        this.project,
        h(
          "div",
          { class: "ct-bar__tabs", "data-pan": "" },
          h("a", { class: "ct-bar__project-name ct-mono", href: `/data/project/${projectId}`, title: t("nav.projectDetails") }, links.name({ type: "project", id: projectId }) ?? t("grid.project")),
          types.map((x) => (notes && x.key === notes.type.key ? tab(`/projects/${projectId}/notes`, x.labelPlural) : tab(`/projects/${projectId}/${x.key}`, x.labelPlural))),
        ),
        currentUser()?.isAdmin ? iconButton({ icon: "settings", label: t("nav.projectSettings"), onclick: () => void this.openProjectSettings(projectId) }) : null,
      );
    } catch {
      this.project.hidden = true;
    }
  }

  /**
   * Which entity types this project uses (ADR-0019). Base types are always on.
   * @param {number} projectId
   */
  async openProjectSettings(projectId) {
    try {
      const schema = await loadSchema(projectId);
      const types = schema.entityTypes.filter((x) => x.projectScoped);
      const switchable = types.filter((x) => !x.core);
      const saved = await openForm({
        title: t("project.settings"),
        fields: [
          {
            key: "types",
            label: t("project.activeTypes"),
            type: "checks",
            value: switchable.filter((x) => x.enabled !== false).map((x) => x.key),
            options: switchable.map((x) => ({ value: x.key, label: x.labelPlural })),
          },
        ],
        submit: async (v) => {
          /** @type {Record<string, boolean>} */
          const body = {};
          for (const x of switchable) body[x.key] = v.types.includes(x.key);
          await api("PUT", `/projects/${projectId}/entity-types`, { types: body });
        },
      });
      if (saved) {
        forgetSchema();
        await this.drawProject();
      }
    } catch (e) {
      showError(errorText(e));
    }
  }

  // --- Search ----------------------------------------------------------------------------------

  /** @param {HTMLInputElement} box */
  onSearchInput(box) {
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => void this.search(box), 200);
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
      this.results = openPopover({ anchor: box, className: "ct-pop--search", content: h("div", { class: "ct-menu" }, rows), onClose: () => (this.results = null) });
    } catch {
      // Search is a convenience; a failure just shows no results.
    }
  }

  /**
   * On a phone the search box lives in a panel under its button.
   * @param {HTMLElement} anchor
   */
  openPhoneSearch(anchor) {
    const box = h("input", { class: "ct-input", type: "search", placeholder: t("nav.search"), "aria-label": t("nav.search"), oninput: () => this.onSearchInput(box) });
    openPopover({ anchor, align: "end", className: "ct-pop--phone-search", content: box });
    box.focus();
  }
}
