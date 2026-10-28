// Admin panel, access sections (ADR-0009): users, groups, roles and their assignments.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { FormError, openForm } from "../lib/form.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";
import { button, reload } from "./admin-schema.js";

/**
 * @typedef {{ id: number, login: string, name: string, email: string | null, isAdmin: boolean, active: boolean,
 *   person: { type: string, id: number } | null }} AdminUser
 * @typedef {{ key: string, name: string, members: number[] }} Group
 * @typedef {{ key: string, name: string, rules: unknown[] }} Role
 * @typedef {{ role: string, userId: number | null, group: string | null, projectId: number | null }} Assignment
 * @typedef {import("../lib/form.js").Option} Option
 */

/** @returns {Promise<AdminUser[]>} */
const loadUsers = () => api("GET", "/admin/users").then((/** @type {{ users: AdminUser[] }} */ d) => d.users);

/**
 * Records of a type as options, named by its display field.
 * @param {string} type
 * @param {string | null} display
 * @returns {Promise<Option[]>}
 */
async function recordOptions(type, display) {
  const { records } = await api("POST", "/query", { type, limit: 500, ...(display ? { sort: [{ field: display, dir: "asc" }] } : {}) });
  return records.map((/** @type {{ id: number, fields: Record<string, any> }} */ r) => ({ value: `${type}:${r.id}`, label: String((display && r.fields[display]) || `#${r.id}`) }));
}

/**
 * The production records a user account can stand for (`{ "me": true }` in filters): records of studio-wide types.
 * @returns {Promise<Option[]>}
 */
async function personOptions() {
  const schema = await loadSchema();
  const types = schema.entityTypes.filter((x) => !x.projectScoped && x.key !== "project");
  const lists = await Promise.all(types.map((x) => recordOptions(x.key, x.displayField).then((opts) => opts.map((o) => ({ value: o.value, label: `${x.label}: ${o.label}` })))));
  return [{ value: "", label: t("admin.noPerson") }, ...lists.flat()];
}

/** @param {string} value "type:id" or "" */
function refFrom(value) {
  const m = /^([a-z0-9_]+):(\d+)$/.exec(value);
  return m ? { type: /** @type {string} */ (m[1]), id: Number(m[2]) } : null;
}

// --- Users --------------------------------------------------------------------------------------

/** @param {HTMLElement} el */
export async function renderUsers(el) {
  const [users, persons] = await Promise.all([loadUsers(), personOptions()]);
  const redraw = () => reload(el, () => renderUsers(el));
  const personLabel = (/** @type {AdminUser["person"]} */ p) => (p ? persons.find((o) => o.value === `${p.type}:${p.id}`)?.label ?? `${p.type} #${p.id}` : "");
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.users")), button(t("admin.addUser"), () => void editUser(null, persons).then((ok) => ok && redraw()), "ct-button--primary")),
    h(
      "ul",
      { class: "ct-list" },
      users.map((u) =>
        h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: u.active ? "ct-admin__name" : "ct-admin__name ct-muted" }, u.name),
            h("code", { class: "ct-muted" }, u.login),
            h(
              "span",
              { class: "ct-admin__flags" },
              u.isAdmin ? h("span", { class: "ct-badge" }, t("admin.administrator")) : null,
              u.active ? null : h("span", { class: "ct-badge" }, t("admin.inactive")),
              u.person ? h("span", { class: "ct-badge" }, personLabel(u.person)) : null,
            ),
          ),
          h("div", { class: "ct-admin__actions" }, button(t("admin.edit"), () => void editUser(u, persons).then((ok) => ok && redraw()))),
        ),
      ),
    ),
  );
}

/**
 * @param {AdminUser | null} user
 * @param {Option[]} persons
 */
function editUser(user, persons) {
  const self = user?.id === currentUser()?.id;
  return openForm({
    title: user ? t("admin.editUser", { name: user.name }) : t("admin.addUser"),
    fields: [
      ...(user ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "login", label: t("admin.login"), type: "text", required: true })]),
      { key: "name", label: t("admin.name"), type: "text", required: true, value: user?.name ?? "" },
      ...(user ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "email", label: t("admin.email"), type: "text" })]),
      { key: "password", label: user ? t("admin.newPassword") : t("admin.password"), type: "password", required: !user, hint: t("admin.passwordHint") },
      { key: "person", label: t("admin.person"), hint: t("admin.personHint"), type: "select", value: user?.person ? `${user.person.type}:${user.person.id}` : "", options: persons },
      { key: "isAdmin", label: t("admin.isAdminQuestion"), type: "checkbox", value: user?.isAdmin ?? false, disabled: self },
      ...(user ? [/** @type {import("../lib/form.js").FormField} */ ({ key: "active", label: t("admin.activeQuestion"), type: "checkbox", value: user.active, disabled: self })] : []),
    ],
    submit: (v) => {
      const person = refFrom(v.person);
      if (!user) {
        return api("POST", "/admin/users", { login: v.login.trim(), name: v.name, ...(v.email ? { email: v.email } : {}), password: v.password, isAdmin: v.isAdmin, person });
      }
      return api("PATCH", `/admin/users/${user.id}`, {
        name: v.name,
        person,
        ...(v.password ? { password: v.password } : {}),
        ...(self ? {} : { isAdmin: v.isAdmin, active: v.active }),
      });
    },
  });
}

// --- Groups -------------------------------------------------------------------------------------

/** @param {HTMLElement} el */
export async function renderGroups(el) {
  const [users, groups] = await Promise.all([loadUsers(), api("GET", "/admin/groups").then((/** @type {{ groups: Group[] }} */ d) => d.groups)]);
  const redraw = () => reload(el, () => renderGroups(el));
  const nameOf = (/** @type {number} */ id) => users.find((u) => u.id === id)?.name ?? `#${id}`;
  render(
    el,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title" }, t("admin.groups")),
      button(
        t("admin.addGroup"),
        () =>
          void openForm({
            title: t("admin.addGroup"),
            fields: [
              { key: "name", label: t("admin.name"), type: "text", required: true },
              { key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint") },
            ],
            submit: (v) => api("POST", "/admin/groups", { key: v.key.trim(), name: v.name }),
          }).then((ok) => ok && redraw()),
        "ct-button--primary",
      ),
    ),
    groups.length === 0 ? h("p", { class: "ct-muted" }, t("admin.noGroups")) : null,
    h(
      "ul",
      { class: "ct-list" },
      groups.map((g) =>
        h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: "ct-admin__name" }, g.name),
            h("code", { class: "ct-muted" }, g.key),
            h("span", { class: "ct-muted ct-admin__choices" }, g.members.length ? g.members.map(nameOf).join(", ") : t("admin.noMembers")),
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            button(t("admin.members"), () =>
              void openForm({
                title: t("admin.membersOf", { name: g.name }),
                fields: [{ key: "members", label: t("admin.users"), type: "checks", value: g.members.map(String), options: users.map((u) => ({ value: String(u.id), label: `${u.name} (${u.login})` })) }],
                submit: async (v) => {
                  const chosen = new Set(/** @type {string[]} */ (v.members).map(Number));
                  for (const u of users) {
                    const was = g.members.includes(u.id);
                    if (was !== chosen.has(u.id)) await api("POST", `/admin/groups/${g.key}/members`, { userId: u.id, remove: was });
                  }
                },
              }).then((ok) => ok && redraw()),
            ),
          ),
        ),
      ),
    ),
  );
}

// --- Roles --------------------------------------------------------------------------------------

/** @param {HTMLElement} el */
export async function renderRoles(el) {
  const [users, groups, data, projects] = await Promise.all([
    loadUsers(),
    api("GET", "/admin/groups").then((/** @type {{ groups: Group[] }} */ d) => d.groups),
    /** @type {Promise<{ roles: Role[], assignments: Assignment[] }>} */ (api("GET", "/admin/roles")),
    recordOptions("project", "name").catch(() => []),
  ]);
  const redraw = () => reload(el, () => renderRoles(el));
  const who = (/** @type {Assignment} */ a) =>
    a.userId !== null ? users.find((u) => u.id === a.userId)?.name ?? `#${a.userId}` : groups.find((g) => g.key === a.group)?.name ?? String(a.group);
  const where = (/** @type {Assignment} */ a) => (a.projectId === null ? t("admin.everywhere") : projects.find((p) => p.value === `project:${a.projectId}`)?.label ?? `#${a.projectId}`);
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.roles")), button(t("admin.addRole"), () => void editRole(null, data.roles).then((ok) => ok && redraw()), "ct-button--primary")),
    h("p", { class: "ct-muted" }, t("admin.rolesIntro")),
    data.roles.length === 0 ? h("p", { class: "ct-muted" }, t("admin.noRoles")) : null,
    h(
      "ul",
      { class: "ct-list" },
      data.roles.map((role) => {
        const assignments = data.assignments.filter((a) => a.role === role.key);
        return h(
          "li",
          { class: "ct-list__item ct-admin__item ct-admin__item--block" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: "ct-admin__name" }, role.name),
            h("code", { class: "ct-muted" }, role.key),
            h("span", { class: "ct-badge" }, t("admin.ruleCount", { count: role.rules.length })),
          ),
          h(
            "ul",
            { class: "ct-admin__assignments" },
            assignments.map((a) =>
              h(
                "li",
                {},
                h("span", {}, `${who(a)} · ${where(a)}`),
                button(
                  t("form.remove"),
                  () =>
                    void api("POST", `/admin/roles/${role.key}/assignments`, {
                      ...(a.userId !== null ? { userId: a.userId } : { group: a.group }),
                      projectId: a.projectId,
                      remove: true,
                    }).then(redraw),
                  "ct-button--quiet",
                ),
              ),
            ),
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            button(t("admin.assign"), () => void assignRole(role, users, groups, projects).then((ok) => ok && redraw())),
            button(t("admin.edit"), () => void editRole(role, data.roles).then((ok) => ok && redraw())),
          ),
        );
      }),
    ),
  );
}

/** A starting rule, so the JSON editor shows the shape. */
const EXAMPLE_RULES = [{ entityType: "*", ops: ["view"] }];

/**
 * @param {Role | null} role
 * @param {Role[]} roles every role, so a new one cannot replace an existing key (PUT saves by key)
 */
function editRole(role, roles) {
  return openForm({
    title: role ? t("admin.editRole", { name: role.name }) : t("admin.addRole"),
    fields: [
      { key: "name", label: t("admin.name"), type: "text", required: true, value: role?.name ?? "" },
      ...(role ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint") })]),
      { key: "rules", label: t("admin.rules"), hint: t("admin.rulesHint"), type: "textarea", code: true, required: true, value: JSON.stringify(role?.rules ?? EXAMPLE_RULES, null, 2) },
    ],
    submit: (v) => {
      if (!role && roles.some((r) => r.key === v.key.trim())) throw new FormError(t("admin.keyTaken"));
      let rules;
      try {
        rules = JSON.parse(v.rules);
      } catch {
        throw new FormError(t("admin.rulesNotJson"));
      }
      if (!Array.isArray(rules)) throw new FormError(t("admin.rulesNotJson"));
      return api("PUT", `/admin/roles/${role?.key ?? v.key.trim()}`, { name: v.name, rules });
    },
  });
}

/**
 * @param {Role} role
 * @param {AdminUser[]} users
 * @param {Group[]} groups
 * @param {Option[]} projects
 */
function assignRole(role, users, groups, projects) {
  return openForm({
    title: t("admin.assignRole", { name: role.name }),
    fields: [
      {
        key: "to",
        label: t("admin.assignTo"),
        type: "select",
        required: true,
        options: [...users.map((u) => ({ value: `user:${u.id}`, label: `${u.name} (${u.login})` })), ...groups.map((g) => ({ value: `group:${g.key}`, label: t("admin.groupOption", { name: g.name }) }))],
      },
      { key: "project", label: t("admin.inProject"), type: "select", options: [{ value: "", label: t("admin.everywhere") }, ...projects] },
    ],
    submit: (v) => {
      const [kind, id] = String(v.to).split(":");
      const project = refFrom(v.project);
      return api("POST", `/admin/roles/${role.key}/assignments`, { ...(kind === "user" ? { userId: Number(id) } : { group: id }), projectId: project?.id ?? null });
    },
  });
}
