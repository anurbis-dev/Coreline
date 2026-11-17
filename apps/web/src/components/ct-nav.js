// Main navigation: the start page, my projects (the current one opened to its entity types), studio-wide types,
// and the admin panel. The shell shows it as a sidebar on wide screens and in a drawer on phones.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { notesOf } from "../lib/notes.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser, onSessionChange } from "../lib/session.js";

/** @type {Promise<{ id: number, display: string }[]> | null} */
let projects = null;
onSessionChange(() => (projects = null));

/** The navigations on the page (the sidebar and the drawer), so a membership change can redraw them. @type {Set<CtNav>} */
const navs = new Set();

/** Loads "my projects" again and redraws the navigation, after this client changed a project's members. */
export function refreshProjects() {
  projects = null;
  for (const nav of navs) void nav.update();
}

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

/** The shell calls `update()` after every route change. */
export class CtNav extends HTMLElement {
  connectedCallback() {
    navs.add(this);
  }

  disconnectedCallback() {
    navs.delete(this);
  }

  /** Redraws for the current address; data comes from caches after the first time. */
  async update() {
    const path = location.pathname;
    const projectId = projectOf(path);
    const user = currentUser();
    try {
      const [mine, studio, inProject] = await Promise.all([loadProjects(), loadSchema(), projectId === null ? null : loadSchema(projectId)]);
      // A later update may have started while this one waited.
      if (path !== location.pathname) return;
      const link = (/** @type {string} */ href, /** @type {string} */ text, exact = true) => {
        const here = exact ? path === href : path === href || path.startsWith(`${href}/`);
        return h("a", { class: "ct-nav__link", href, "aria-current": here ? "page" : null }, text);
      };
      const shownProjects = projectId !== null && !mine.some((p) => p.id === projectId) ? [...mine, { id: projectId, display: t("grid.project") }] : mine;
      render(
        this,
        h(
          "nav",
          { class: "ct-nav", "aria-label": t("nav.main") },
          h("ul", { class: "ct-nav__list" }, h("li", {}, link("/", t("nav.home")))),
          h("h2", { class: "ct-nav__heading" }, t("home.projects")),
          shownProjects.length === 0 ? h("p", { class: "ct-nav__empty ct-muted" }, t("nav.noProjects")) : null,
          h(
            "ul",
            { class: "ct-nav__list" },
            shownProjects.map((p) =>
              h(
                "li",
                {},
                link(`/projects/${p.id}`, p.display),
                p.id === projectId && inProject
                  ? h(
                      "ul",
                      { class: "ct-nav__list ct-nav__list--nested" },
                      notesOf(inProject) ? h("li", {}, link(`/projects/${p.id}/notes`, t("notes.title"), false)) : null,
                      inProject.entityTypes.filter((x) => x.projectScoped && x.enabled !== false).map((x) => h("li", {}, link(`/projects/${p.id}/${x.key}`, x.labelPlural))),
                    )
                  : null,
              ),
            ),
          ),
          h("h2", { class: "ct-nav__heading" }, t("home.studio")),
          h("ul", { class: "ct-nav__list" }, studio.entityTypes.filter((x) => !x.projectScoped).map((x) => h("li", {}, link(`/data/${x.key}`, x.labelPlural)))),
          user?.isAdmin ? h("ul", { class: "ct-nav__list ct-nav__list--end" }, h("li", {}, link("/admin", t("admin.title"), false))) : null,
        ),
      );
    } catch {
      // Without data the navigation keeps the start page link; pages show their own errors.
      if (path === location.pathname) render(this, h("nav", { class: "ct-nav", "aria-label": t("nav.main") }, h("a", { class: "ct-nav__link", href: "/" }, t("nav.home"))));
    }
  }
}

