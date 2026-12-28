// Admin panel, projects (ADR-0019, ADR-0022, ADR-0031): the list of projects and one project's settings: which
// entity types and fields it uses, its members with their roles, and copying another project's settings into it.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, formRow, openForm } from "../lib/form.js";
import { effectiveEnabled, fieldEffectiveEnabled, fieldSwitchState, fieldsPatch, nonMembers, sameRoles, switchState, switchableFields, typesPatch } from "../lib/project-settings.js";
import { navigate } from "../lib/router.js";
import { choicesOf, forgetSchema, loadSchema } from "../lib/schema.js";
import { showUndo } from "../ui/toast.js";
import { button, reload } from "./admin-schema.js";
import { refreshProjects } from "./ct-topbar.js";
import { PROJECT_COLOR_KEYS, projectColorPatch } from "../lib/color-settings.js";

/**
 * @typedef {{ id: number, name: string }} Project
 * @typedef {{ key: string, name: string }} Role
 * @typedef {{ user: { id: number, login: string, name: string, active: boolean }, roles: string[], addedAt: string }} Member
 * @typedef {import("./admin-access.js").AdminUser} AdminUser
 * @typedef {import("../lib/form.js").Option} Option
 * @typedef {import("../lib/project-settings.js").SwitchState} SwitchState
 */

/** The project type's key: the one built-in type every project-scoped record belongs to. */
const PROJECT_TYPE = "project";

/**
 * Every project the administrator may see, named by the project type's display field.
 * @returns {Promise<Project[]>}
 */
export async function loadProjects() {
  const schema = await loadSchema();
  const display = schema.entityTypes.find((x) => x.key === PROJECT_TYPE)?.displayField ?? null;
  const { records } = await api("POST", "/query", { type: PROJECT_TYPE, limit: 500, ...(display ? { sort: [{ field: display, dir: "asc" }] } : {}) });
  return records.map((/** @type {{ id: number, fields: Record<string, unknown> }} */ r) => ({ id: r.id, name: String((display && r.fields[display]) || `#${r.id}`) }));
}

// --- The list ------------------------------------------------------------------------------------

/** @param {HTMLElement} el */
export async function renderProjects(el) {
  const projects = await loadProjects();
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.projects")), projects.length ? button(t("admin.newFromTemplate"), () => void newFromTemplate(projects)) : null),
    h("p", { class: "ct-muted" }, t("admin.projectsIntro")),
    projects.length === 0 ? h("p", { class: "ct-muted" }, t("admin.noProjects")) : null,
    h(
      "ul",
      { class: "ct-list" },
      projects.map((p) => h("li", { class: "ct-list__item ct-list__item--link" }, h("a", { href: `/admin/projects/${p.id}` }, p.name))),
    ),
  );
}

/**
 * What a copy can take besides the pipeline settings and switches (ADR-0022, ADR-0063).
 * @param {boolean} fresh a new project: views, overview and task templates are usually wanted
 * @returns {import("../lib/form.js").FormField[]}
 */
function copyChoices(fresh) {
  return [
    { key: "views", label: t("admin.copyViews"), type: "checkbox", value: fresh },
    { key: "overview", label: t("admin.copyOverview"), type: "checkbox", value: fresh },
    { key: "taskTemplates", label: t("admin.copyTaskTemplates"), type: "checkbox", value: fresh },
    { key: "members", label: t("admin.copyMembers"), type: "checkbox" },
  ];
}

/** Field types the new-project form can ask for. */
const ASKABLE = new Set(["text", "longtext", "url", "email", "number", "percent", "currency", "date", "checkbox", "enum", "status"]);

/**
 * A form field for one of the project type's fields.
 * @param {import("../lib/schema.js").Schema} schema
 * @param {import("../lib/schema.js").Field} f
 * @param {boolean} required
 * @returns {import("../lib/form.js").FormField}
 */
function askField(schema, f, required) {
  const key = `field:${f.key}`;
  if (f.type === "checkbox") return { key, label: f.label, type: "checkbox" };
  if (f.type === "enum" || f.type === "status")
    return { key, label: f.label, type: "select", required, options: choicesOf(schema, f).filter((c) => !c.hidden).map((c) => ({ value: c.key, label: c.label ?? c.key })) };
  if (f.type === "number" || f.type === "percent" || f.type === "currency") return { key, label: f.label, type: "number", required };
  return { key, label: f.label, type: "text", required, ...(f.type === "date" ? { placeholder: "2026-12-31" } : {}) };
}

/** @param {Record<string, any>} v */
const copyBody = (v) => ({ members: Boolean(v.members), views: Boolean(v.views), overview: Boolean(v.overview), taskTemplates: Boolean(v.taskTemplates) });

/**
 * A new project from another one (ADR-0063): its name and other required text fields, and what to copy. Created and
 * filled in one transaction; Undo takes it all back.
 * @param {Project[]} projects
 */
async function newFromTemplate(projects) {
  const schema = await loadSchema();
  const type = schema.entityTypes.find((x) => x.key === PROJECT_TYPE);
  // The display field and every required field without a default, of the kinds a form can ask for; the rest keep
  // their defaults, and the server names anything still missing.
  const own = (type?.fields ?? []).filter(
    (f) => !f.builtin && f.editable !== false && ASKABLE.has(f.type) && (f.key === type?.displayField || (f.required && f.settings?.default === undefined)),
  );
  /** @type {{ id: number, tx?: number } | null} */
  let made = null;
  const ok = await openForm({
    title: t("admin.newFromTemplate"),
    submitLabel: t("admin.create"),
    fields: [
      { key: "from", label: t("admin.template"), type: "select", required: true, hint: t("admin.templateHint"), options: projects.map((p) => ({ value: String(p.id), label: p.name })) },
      ...own.map((f) => askField(schema, f, f.required || f.key === type?.displayField)),
      ...copyChoices(true),
    ],
    submit: async (v) => {
      const fields = Object.fromEntries(own.map((f) => [f.key, typeof v[`field:${f.key}`] === "string" ? v[`field:${f.key}`].trim() : v[`field:${f.key}`]]).filter(([, x]) => x !== "" && x !== null && x !== undefined));
      /** @type {{ project: { id: number }, tx?: number }} */
      const r = await api("POST", "/projects/from-template", { from: Number(v.from), fields, ...copyBody(v) });
      made = { id: r.project.id, ...(r.tx !== undefined ? { tx: r.tx } : {}) };
    },
  });
  if (!ok || !made) return;
  const { id, tx } = made;
  forgetSchema();
  refreshProjects();
  if (tx !== undefined)
    showUndo(t("admin.projectCreated"), async () => {
      await api("POST", "/undo", { tx });
      refreshProjects();
      navigate("/admin/projects");
    });
  navigate(`/admin/projects/${id}`);
}

// --- One project ---------------------------------------------------------------------------------

/**
 * @param {HTMLElement} el
 * @param {number} id
 */
export async function renderProjectSettings(el, id) {
  const projects = await loadProjects();
  const project = projects.find((p) => p.id === id);
  const back = h("p", {}, h("a", { href: "/admin/projects" }, t("admin.backToProjects")));
  if (!project) {
    render(el, h("p", {}, t("notFound.title")), back);
    return;
  }
  const loading = () => h("p", { class: "ct-muted" }, t("app.loading"));
  const types = h("section", { class: "ct-admin__block", "aria-label": t("admin.projectTypes") }, loading());
  const fields = h("section", { class: "ct-admin__block", "aria-label": t("admin.projectFields") }, loading());
  const members = h("section", { class: "ct-admin__block", "aria-label": t("admin.members") }, loading());
  const copy = h("section", { class: "ct-admin__block", "aria-label": t("admin.copySettings") });
  const color = h("section", { class: "ct-admin__block", "aria-label": t("color.projectTitle") }, loading());
  const drawFields = () => reload(fields, () => renderFieldSwitches(fields, id));
  // The fields block lists the types the project uses, so it follows the type switches.
  const drawTypes = () => reload(types, () => renderTypeSwitches(types, id, drawFields));
  const drawMembers = () => reload(members, () => renderMembers(members, id));
  render(
    el,
    back,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.settingsOf", { name: project.name })), h("span", { class: "ct-admin__actions" }, h("a", { class: "ct-button", href: `/admin/config?project=${id}` }, t("admin.projectConfig")), h("a", { class: "ct-button", href: `/projects/${id}` }, t("admin.openProject")))),
    types,
    fields,
    members,
    color,
    copy,
  );
  drawTypes();
  drawFields();
  drawMembers();
  reload(color, () => renderColor(color, id));
  renderCopy(copy, project, projects, () => {
    drawTypes();
    drawFields();
    drawMembers();
  });
}

/**
 * The three-state control of a switch: the default (with what it means), on, or off.
 * @param {{ label: string, chosen: SwitchState, defaultOn: boolean, onchange: (state: SwitchState) => void }} o
 */
function switchSelect(o) {
  const onOff = (/** @type {boolean} */ on) => (on ? t("admin.switchOn") : t("admin.switchOff"));
  const option = (/** @type {SwitchState} */ value, /** @type {string} */ label) => h("option", { value, selected: o.chosen === value }, label);
  return h(
    "select",
    {
      class: "ct-input ct-admin__switch",
      "aria-label": o.label,
      onchange: (e) => o.onchange(/** @type {SwitchState} */ (/** @type {HTMLSelectElement} */ (e.target).value)),
    },
    option("default", t("admin.switchDefault", { state: onOff(o.defaultOn) })),
    option("on", t("admin.switchOn")),
    option("off", t("admin.switchOff")),
  );
}

// --- Entity types --------------------------------------------------------------------------------

/**
 * Every project-scoped type with a three-state switch: the type's default, on, or off. Studio-wide types are not
 * listed: they are the same in every project. Only the switches that changed are sent.
 * @param {HTMLElement} el
 * @param {number} id
 * @param {() => void} saved called after the switches were saved
 */
async function renderTypeSwitches(el, id, saved) {
  // Another administrator (or the copy below) may have changed the switches since the schema was cached.
  forgetSchema();
  const schema = await loadSchema(id);
  const list = schema.entityTypes.filter((x) => x.projectScoped);
  /** @type {Record<string, SwitchState>} */
  const chosen = Object.fromEntries(list.map((x) => [x.key, switchState(x)]));
  const message = h("p", { class: "ct-form__error", role: "alert" });
  // The switches sit in a fieldset so they can all be locked while a save is on its way: a change made during the
  // request would be lost when the list is drawn again from the server's answer.
  const switches = h("fieldset", { class: "ct-admin__fieldset" });
  const save = h(
    "button",
    {
      type: "button",
      class: "ct-button ct-button--primary",
      disabled: true,
      onclick: async () => {
        save.disabled = true;
        switches.disabled = true;
        message.textContent = "";
        try {
          await api("PUT", `/projects/${id}/entity-types`, { types: typesPatch(list, chosen) });
          reload(el, () => renderTypeSwitches(el, id, saved));
          saved();
        } catch (e) {
          message.textContent = errorText(e);
          switches.disabled = false;
          save.disabled = false;
        }
      },
    },
    t("form.save"),
  );
  const refresh = () => (save.disabled = Object.keys(typesPatch(list, chosen)).length === 0);
  const onOff = (/** @type {boolean} */ on) => (on ? t("admin.switchOn") : t("admin.switchOff"));
  render(
    switches,
    h(
      "ul",
      { class: "ct-list" },
      list.map((x) => {
        const state = h("span", { class: "ct-badge" });
        const show = () => {
          const on = effectiveEnabled(x, chosen[x.key] ?? "default");
          state.textContent = onOff(on);
          state.classList.toggle("ct-badge--on", on);
        };
        show();
        const option = (/** @type {SwitchState} */ value, /** @type {string} */ label) => h("option", { value, selected: chosen[x.key] === value }, label);
        const select = h(
          "select",
          {
            class: "ct-input ct-admin__switch",
            "aria-label": t("admin.switchFor", { name: x.labelPlural }),
            disabled: x.core,
            onchange: (e) => {
              chosen[x.key] = /** @type {SwitchState} */ (/** @type {HTMLSelectElement} */ (e.target).value);
              show();
              refresh();
            },
          },
          x.core ? h("option", { value: "on", selected: true }, t("admin.alwaysOn")) : [option("default", t("admin.switchDefault", { state: onOff(x.projectDefault) })), option("on", t("admin.switchOn")), option("off", t("admin.switchOff"))],
        );
        return h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: "ct-admin__name" }, x.labelPlural),
            h("code", { class: "ct-muted" }, x.key),
            h("span", { class: "ct-admin__flags" }, state, x.core ? h("span", { class: "ct-badge" }, t("admin.core")) : null),
          ),
          h("div", { class: "ct-admin__actions" }, select),
        );
      }),
    ),
  );
  render(el, h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, t("admin.projectTypes")), save), h("p", { class: "ct-muted" }, t("admin.projectTypesIntro")), switches, message);
}

// --- Fields --------------------------------------------------------------------------------------

/**
 * Per project-scoped type the project uses, its fields with the same three-state switch as types (ADR-0031).
 * Always-used fields (built-in, required, the name field, thumbnail sources) are not listed.
 * @param {HTMLElement} el
 * @param {number} id
 */
async function renderFieldSwitches(el, id) {
  forgetSchema();
  const schema = await loadSchema(id);
  const groups = switchableFields(schema.entityTypes);
  /** @type {Record<string, SwitchState>} */
  const chosen = {};
  for (const g of groups) for (const f of g.fields) chosen[`${g.type.key}.${f.key}`] = fieldSwitchState(f);
  const message = h("p", { class: "ct-form__error", role: "alert" });
  const switches = h("fieldset", { class: "ct-admin__fieldset" });
  const save = h(
    "button",
    {
      type: "button",
      class: "ct-button ct-button--primary",
      disabled: true,
      onclick: async () => {
        save.disabled = true;
        switches.disabled = true;
        message.textContent = "";
        try {
          await api("PUT", `/projects/${id}/fields`, { fields: fieldsPatch(schema.entityTypes, chosen) });
          reload(el, () => renderFieldSwitches(el, id));
        } catch (e) {
          message.textContent = errorText(e);
          switches.disabled = false;
          save.disabled = false;
        }
      },
    },
    t("form.save"),
  );
  const refresh = () => (save.disabled = Object.keys(fieldsPatch(schema.entityTypes, chosen)).length === 0);
  render(
    switches,
    groups.flatMap((g) => [
      h("h4", { class: "ct-admin__group" }, g.type.labelPlural),
      h(
        "ul",
        { class: "ct-list" },
        g.fields.map((f) => {
          const key = `${g.type.key}.${f.key}`;
          const state = h("span", { class: "ct-badge" });
          const show = () => {
            const on = fieldEffectiveEnabled(f, chosen[key] ?? "default");
            state.textContent = on ? t("admin.switchOn") : t("admin.switchOff");
            state.classList.toggle("ct-badge--on", on);
          };
          show();
          const select = switchSelect({
            label: t("admin.fieldSwitchFor", { field: f.label, type: g.type.labelPlural }),
            chosen: chosen[key] ?? "default",
            defaultOn: f.projectDefault !== false,
            onchange: (value) => {
              chosen[key] = value;
              show();
              refresh();
            },
          });
          return h(
            "li",
            { class: "ct-list__item ct-admin__item" },
            h("div", { class: "ct-admin__main" }, h("span", { class: "ct-admin__name" }, f.label), h("code", { class: "ct-muted" }, f.key), h("span", { class: "ct-admin__flags" }, state)),
            h("div", { class: "ct-admin__actions" }, select),
          );
        }),
      ),
    ]),
  );
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, t("admin.projectFields")), groups.length ? save : null),
    h("p", { class: "ct-muted" }, groups.length ? t("admin.projectFieldsIntro") : t("admin.noSwitchableFields")),
    switches,
    message,
  );
}

// --- Members -------------------------------------------------------------------------------------

/**
 * @param {HTMLElement} el
 * @param {number} id
 */
async function renderMembers(el, id) {
  const [members, users, roles] = await Promise.all([
    api("GET", `/projects/${id}/members`).then((/** @type {{ members: Member[] }} */ d) => d.members),
    api("GET", "/admin/users").then((/** @type {{ users: AdminUser[] }} */ d) => d.users),
    api("GET", "/admin/roles").then((/** @type {{ roles: Role[] }} */ d) => d.roles),
  ]);
  const redraw = () => {
    reload(el, () => renderMembers(el, id));
    // "My projects" in the top bar may include or lose this project for the administrator.
    refreshProjects();
  };
  const roleName = (/** @type {string} */ key) => roles.find((r) => r.key === key)?.name ?? key;
  /** @type {Option[]} */
  const roleOptions = roles.map((r) => ({ value: r.key, label: r.name }));
  const candidates = nonMembers(users, members);
  render(
    el,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h3", { class: "ct-admin__subtitle" }, t("admin.members")),
      candidates.length === 0 ? h("span", { class: "ct-muted" }, t("admin.everyoneIsMember")) : button(t("admin.addMember"), () => void addMember(id, candidates, roleOptions).then((ok) => ok && redraw()), "ct-button--primary"),
    ),
    h("p", { class: "ct-muted" }, t("admin.membersIntro")),
    members.length === 0 ? h("p", { class: "ct-muted" }, t("admin.noProjectMembers")) : null,
    h(
      "ul",
      { class: "ct-list" },
      members.map((m) =>
        h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: m.user.active ? "ct-admin__name" : "ct-admin__name ct-muted" }, m.user.name),
            h("code", { class: "ct-muted" }, m.user.login),
            h(
              "span",
              { class: "ct-admin__flags" },
              m.user.active ? null : h("span", { class: "ct-badge" }, t("admin.inactive")),
              m.roles.length ? m.roles.map((r) => h("span", { class: "ct-badge" }, roleName(r))) : h("span", { class: "ct-muted" }, t("admin.noProjectRoles")),
            ),
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            button(t("admin.editRoles"), () => void editRoles(id, m, roleOptions).then((ok) => ok && redraw())),
            button(t("form.remove"), () =>
              void confirmAction(t("admin.removeMemberTitle", { name: m.user.name }), t("admin.removeMemberText"), t("form.remove"), () => api("DELETE", `/projects/${id}/members/${m.user.id}`)).then((ok) => ok && redraw()),
            ),
          ),
        ),
      ),
    ),
  );
}

/**
 * @param {number} id
 * @param {AdminUser[]} candidates users who are not members yet
 * @param {Option[]} roleOptions
 */
function addMember(id, candidates, roleOptions) {
  return openForm({
    title: t("admin.addMember"),
    submitLabel: t("admin.add"),
    fields: [
      {
        key: "user",
        label: t("admin.user"),
        type: "select",
        required: true,
        options: candidates.map((u) => ({ value: String(u.id), label: u.active ? `${u.name} (${u.login})` : `${u.name} (${u.login}) · ${t("admin.inactive")}` })),
      },
      ...roleFields([], roleOptions),
    ],
    submit: (v) => api("PUT", `/projects/${id}/members/${Number(v.user)}`, { roles: v.roles ?? [] }),
  });
}

/**
 * @param {number} id
 * @param {Member} member
 * @param {Option[]} roleOptions
 */
function editRoles(id, member, roleOptions) {
  return openForm({
    title: t("admin.rolesOf", { name: member.user.name }),
    fields: roleFields(member.roles, roleOptions),
    submit: async (v) => {
      /** @type {string[]} */
      const roles = v.roles ?? [];
      // Nothing to save when the roles are as before: no event, no permissions refresh.
      if (sameRoles(roles, member.roles)) return;
      await api("PUT", `/projects/${id}/members/${member.user.id}`, { roles });
    },
  });
}

/**
 * The project roles to tick, or a note when the studio has no roles yet.
 * @param {string[]} value
 * @param {Option[]} roleOptions
 * @returns {import("../lib/form.js").FormField[]}
 */
function roleFields(value, roleOptions) {
  if (roleOptions.length === 0) return [{ key: "note", label: t("admin.memberRoles"), type: "custom", element: h("p", { class: "ct-muted" }, t("admin.noRolesYet")), read: () => null }];
  return [{ key: "roles", label: t("admin.memberRoles"), hint: t("admin.memberRolesHint"), type: "checks", value, options: roleOptions }];
}

// --- Review colour (ADR-0106) ---------------------------------------------------------------------

/**
 * The project's overrides of the studio's colour settings for previews: each one the studio default or a value.
 * @param {HTMLElement} el
 * @param {number} id
 */
async function renderColor(el, id) {
  const { settings } = /** @type {{ settings: Record<string, unknown> }} */ (await api("GET", "/settings"));
  const stored = /** @type {Record<string, Record<string, string>>} */ (settings['media.projectColor'] ?? {});
  const own = stored[String(id)] ?? {};
  const status = h("p", { class: "ct-muted", role: "status" });
  const error = h("p", { class: "ct-form__error", role: "alert" });
  /** @type {Record<string, HTMLSelectElement>} */
  const selects = {};
  const rows = PROJECT_COLOR_KEYS.map(({ key, studio, label, options }) => {
    const studioValue = String(settings[studio] ?? "");
    const studioLabel = options.find((o) => o.value === studioValue)?.label;
    const select = h(
      "select",
      { class: "ct-input", "aria-label": t(label) },
      h("option", { value: "", selected: !own[key] }, t("color.studioDefault", { value: studioLabel ? t(studioLabel) : studioValue })),
      ...options.map((o) => h("option", { value: o.value, selected: own[key] === o.value }, t(o.label))),
    );
    selects[key] = /** @type {HTMLSelectElement} */ (select);
    const selectId = `project-color-${key}`;
    select.id = selectId;
    return formRow(t(label), select, { id: selectId });
  });
  const save = button(t("form.save"), () => void store());
  const store = async () => {
    const b = /** @type {HTMLButtonElement} */ (save);
    b.disabled = true;
    error.textContent = "";
    status.textContent = t("color.projectSaving");
    try {
      const choice = Object.fromEntries(Object.entries(selects).map(([k, s]) => [k, s.value]));
      // Read again just before writing: another project's overrides may have changed since the page opened.
      const fresh = /** @type {{ settings: Record<string, unknown> }} */ (await api("GET", "/settings")).settings['media.projectColor'];
      await api("PATCH", "/settings", { 'media.projectColor': projectColorPatch(fresh, id, choice) });
      status.textContent = t("color.projectSaved");
    } catch (err) {
      status.textContent = "";
      error.textContent = errorText(err);
    } finally {
      b.disabled = false;
    }
  };
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, t("color.projectTitle")), save),
    h("p", { class: "ct-muted" }, t("color.projectIntro")),
    h("div", { class: "ct-form" }, ...rows),
    status,
    error,
  );
}

// --- Copy settings -------------------------------------------------------------------------------

/**
 * @param {HTMLElement} el
 * @param {Project} project
 * @param {Project[]} projects
 * @param {() => void} done redraws the blocks the copy changed
 */
function renderCopy(el, project, projects, done) {
  const others = projects.filter((p) => p.id !== project.id);
  const result = h("p", { class: "ct-muted", role: "status" });
  const copy = () =>
    void openForm({
      title: t("admin.copySettingsTo", { name: project.name }),
      submitLabel: t("admin.copy"),
      fields: [
        { key: "from", label: t("admin.copyFrom"), type: "select", required: true, hint: t("admin.copyFromHint"), options: others.map((p) => ({ value: String(p.id), label: p.name })) },
        ...copyChoices(false),
      ],
      submit: async (v) => {
        const from = others.find((p) => p.id === Number(v.from));
        /** @type {{ pipeline: boolean, entityTypes: number, fields: number, members: number, views: number, layouts: number, overview: boolean, taskTemplates: number }} */
        const r = await api("POST", `/projects/${project.id}/copy-settings`, { from: Number(v.from), ...copyBody(v) });
        result.textContent = [
          t("admin.copied", {
            name: from?.name ?? v.from,
            pipeline: r.pipeline ? t("admin.copiedPipeline") : t("admin.copiedNoPipeline"),
            types: t("admin.copiedTypes", { count: r.entityTypes }),
            fields: t("admin.copiedFields", { count: r.fields }),
            members: t("admin.copiedMembers", { count: r.members }),
          }),
          v.views ? t("admin.copiedViews", { count: r.views }) : "",
          v.views && r.layouts ? t("admin.copiedLayouts", { count: r.layouts }) : "",
          v.overview ? t(r.overview ? "admin.copiedOverview" : "admin.copiedNoOverview") : "",
          v.taskTemplates ? t("admin.copiedTaskTemplates", { count: r.taskTemplates }) : "",
        ]
          .filter(Boolean)
          .join(" ");
        // Copied views and the overview are read when their pages open; the switches are in the schema.
        forgetSchema();
      },
    }).then((ok) => ok && done());
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, t("admin.copySettings")), others.length ? button(t("admin.copy"), copy) : null),
    h("p", { class: "ct-muted" }, others.length ? t("admin.copySettingsIntro") : t("admin.noOtherProjects")),
    result,
  );
}
