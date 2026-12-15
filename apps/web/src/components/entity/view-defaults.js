// Default views per project and role (ADR-0065), the menu's dialogs: putting a shared view in a slot (a role or
// everyone, this project or the whole studio), the page's slots with Clear, and "view as user": which view a person of
// the project gets, which candidates are skipped for them and which of the view's fields they cannot see.

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { errorText, openForm } from "../../lib/form.js";
import { currentUser } from "../../lib/session.js";
import { icon } from "../../ui/icons.js";

/**
 * @typedef {import("../../lib/saved-views.js").SavedView} SavedView
 * @typedef {{ key: string, name: string }} RoleOption
 * @typedef {{ entityType: string, project: number | null, role: RoleOption | null, view: { id: number, name: string, shared: boolean, project: number | null }, setAt: string }} DefaultRow
 * @typedef {{ defaults: DefaultRow[], roles: RoleOption[], studio: boolean }} DefaultsList
 * @typedef {{ view: number, name: string | null, role: string | null, project: number | null, reason: "unshared" | "project" | "unfit" }} Skipped
 * @typedef {{ user: { id: number, name: string }, typeHidden: boolean, default: { view: number, name: string, role: string | null, project: number | null } | null, skipped: Skipped[], hidden: string[] }} CheckResult
 */

/**
 * The page's slots and the roles to choose from.
 * @param {string} type
 * @param {number | null} project
 */
function loadDefaults(type, project) {
  return /** @type {Promise<DefaultsList>} */ (api("GET", `/view-defaults?type=${encodeURIComponent(type)}${project === null ? "" : `&project=${project}`}`));
}

/**
 * Puts a view in a slot, or clears it (`view` null).
 * @param {string} type
 * @param {{ project: number | null, role: string | null }} slot
 * @param {number | null} view
 */
function putDefault(type, slot, view) {
  return api("PUT", "/view-defaults", { entityType: type, project: slot.project, role: slot.role, view });
}

/**
 * A slot's role as people read it.
 * @param {RoleOption | string | null} role
 * @param {RoleOption[]} roles
 */
function roleLabel(role, roles) {
  if (role === null) return t("viewDefaults.everyone");
  const key = typeof role === "string" ? role : role.key;
  return roles.find((r) => r.key === key)?.name ?? (typeof role === "string" ? role : role.name);
}

/**
 * "Set as default…": the role (or everyone) and, for a view of all projects on a project page, the scope.
 * @param {{ type: string, project: number | null, view: SavedView }} o
 * @returns {Promise<boolean>} whether a slot was set
 */
export async function setAsDefault(o) {
  const list = await loadDefaults(o.type, o.project);
  const studioChoice = o.project !== null && o.view.project === null && list.studio;
  return openForm({
    title: t("viewDefaults.setTitle", { name: o.view.name }),
    submitLabel: t("viewDefaults.setSubmit"),
    fields: [
      {
        key: "role",
        label: t("viewDefaults.role"),
        hint: t("viewDefaults.roleHint"),
        type: "select",
        value: "",
        options: [{ value: "", label: t("viewDefaults.everyone") }, ...list.roles.map((r) => ({ value: r.key, label: r.name }))],
      },
      ...(studioChoice
        ? [
            /** @type {import("../../lib/form.js").FormField} */ ({
              key: "scope",
              label: t("viewDefaults.scope"),
              type: "select",
              value: "project",
              options: [
                { value: "project", label: t("viewDefaults.scopeProject") },
                { value: "studio", label: t("viewDefaults.scopeStudio") },
              ],
            }),
          ]
        : []),
    ],
    submit: async (values) => {
      const project = o.project === null || values.scope === "studio" ? null : o.project;
      await putDefault(o.type, { project, role: values.role ? String(values.role) : null }, o.view.id);
    },
  });
}

/**
 * "Default views…": the page's slots with Clear, and the check of what one person gets.
 * @param {{ type: string, project: number | null, fieldLabel: (key: string) => string, onChange: () => void }} o
 */
export function openDefaults(o) {
  const slotsBox = h("div", { class: "ct-view-defaults__slots", "aria-busy": "true" }, h("p", { class: "ct-muted" }, t("app.loading")));
  const checkBox = h("div", { class: "ct-view-defaults__check" });
  const title = t("viewDefaults.title");
  const dialog = h(
    "dialog",
    { class: "ct-dialog ct-view-defaults", "aria-label": title },
    h(
      "div",
      { class: "ct-dialog__form" },
      h("h2", { class: "ct-dialog__title" }, title),
      h("div", { class: "ct-dialog__body" }, h("p", { class: "ct-muted" }, t("viewDefaults.intro")), slotsBox, h("h3", { class: "ct-view-defaults__heading" }, t("viewDefaults.checkTitle")), checkBox),
      h("div", { class: "ct-dialog__actions" }, h("span", { class: "ct-dialog__spacer" }), h("button", { type: "button", class: "ct-button ct-button--primary", onclick: () => dialog.close() }, t("nav.close"))),
    ),
  );
  /** @type {RoleOption[]} */
  let roles = [];

  const drawSlots = async () => {
    slotsBox.setAttribute("aria-busy", "true");
    try {
      const list = await loadDefaults(o.type, o.project);
      roles = list.roles;
      render(
        slotsBox,
        list.defaults.length === 0
          ? h("p", { class: "ct-muted" }, t("viewDefaults.none"))
          : h(
              "table",
              { class: "ct-view-defaults__table" },
              h("thead", {}, h("tr", {}, h("th", {}, t("viewDefaults.role")), h("th", {}, t("viewDefaults.scope")), h("th", {}, t("viewDefaults.view")), h("th", {}))),
              h(
                "tbody",
                {},
                list.defaults.map((d) => {
                  // A studio-wide slot is cleared only by someone who may set studio-wide slots.
                  const clearable = d.project !== null || list.studio;
                  return h(
                    "tr",
                    {},
                    h("td", {}, roleLabel(d.role, roles)),
                    h("td", {}, d.project === null ? t("viewDefaults.scopeStudio") : t("viewDefaults.scopeProject")),
                    h("td", {}, d.view.shared ? d.view.name : h("span", { class: "ct-muted", title: t("viewDefaults.unsharedHint") }, t("viewDefaults.unshared"))),
                    h(
                      "td",
                      { class: "ct-view-defaults__actions" },
                      clearable
                        ? h(
                            "button",
                            {
                              type: "button",
                              class: "ct-button ct-button--quiet",
                              onclick: async (/** @type {Event} */ e) => {
                                const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
                                b.disabled = true;
                                try {
                                  await putDefault(o.type, { project: d.project, role: d.role?.key ?? null }, null);
                                  o.onChange();
                                  await drawSlots();
                                } catch (err) {
                                  b.disabled = false;
                                  // One message per row: a second failure replaces the first.
                                  const cell = /** @type {HTMLElement} */ (b.parentElement);
                                  cell.querySelector(".ct-form__error")?.remove();
                                  cell.append(h("span", { class: "ct-form__error", role: "alert" }, errorText(err)));
                                }
                              },
                            },
                            icon("x", { size: 12 }),
                            t("viewDefaults.clear"),
                          )
                        : null,
                    ),
                  );
                }),
              ),
            ),
      );
    } catch (err) {
      render(slotsBox, h("p", { class: "ct-form__error", role: "alert" }, errorText(err)));
    } finally {
      slotsBox.setAttribute("aria-busy", "false");
    }
  };

  void drawSlots();
  void drawCheck(checkBox, o, () => roles);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/**
 * The people who can be checked: the project's members, or every account for an administrator outside projects.
 * @param {number | null} project
 * @returns {Promise<{ id: number, name: string }[] | null>} null when this page has nobody to offer
 */
async function people(project) {
  if (project !== null) {
    const res = /** @type {{ members: { user: { id: number, name: string, active: boolean } }[] }} */ (await api("GET", `/projects/${project}/members`));
    return res.members.filter((m) => m.user.active).map((m) => ({ id: m.user.id, name: m.user.name }));
  }
  if (!currentUser()?.isAdmin) return null;
  const res = /** @type {{ users: { id: number, name: string, active: boolean }[] }} */ (await api("GET", "/admin/users"));
  return res.users.filter((u) => u.active).map((u) => ({ id: u.id, name: u.name }));
}

/**
 * The check: a person, then what they get.
 * @param {HTMLElement} box
 * @param {{ type: string, project: number | null, fieldLabel: (key: string) => string }} o
 * @param {() => RoleOption[]} roles
 */
async function drawCheck(box, o, roles) {
  render(box, h("p", { class: "ct-muted" }, t("app.loading")));
  /** @type {{ id: number, name: string }[] | null} */
  let list;
  try {
    list = await people(o.project);
  } catch (err) {
    render(box, h("p", { class: "ct-form__error", role: "alert" }, errorText(err)));
    return;
  }
  if (list === null || list.length === 0) {
    render(box, h("p", { class: "ct-muted" }, t(list === null ? "viewDefaults.checkNobody" : "viewDefaults.checkNoMembers")));
    return;
  }
  const select = h(
    "select",
    { class: "ct-input", "aria-label": t("viewDefaults.person") },
    list.map((p) => h("option", { value: String(p.id) }, p.name)),
  );
  const result = h("div", { class: "ct-view-defaults__result", "aria-live": "polite" });
  const run = async () => {
    result.setAttribute("aria-busy", "true");
    render(result, h("p", { class: "ct-muted" }, t("viewDefaults.checking")));
    try {
      const at = `type=${encodeURIComponent(o.type)}${o.project === null ? "" : `&project=${o.project}`}`;
      const r = /** @type {CheckResult} */ (await api("GET", `/view-defaults/check?${at}&user=${select.value}`));
      render(result, checkResult(r, o.fieldLabel, roles()));
    } catch (err) {
      render(result, h("p", { class: "ct-form__error", role: "alert" }, errorText(err)));
    } finally {
      result.setAttribute("aria-busy", "false");
    }
  };
  render(
    box,
    h("p", { class: "ct-muted" }, t(o.project === null ? "viewDefaults.checkPeopleAll" : "viewDefaults.checkPeopleMembers")),
    h("div", { class: "ct-view-defaults__picker" }, select, h("button", { type: "button", class: "ct-button", onclick: () => void run() }, icon("user", { size: 14 }), t("viewDefaults.check"))),
    result,
  );
}

/**
 * What one person gets, in words.
 * @param {CheckResult} r
 * @param {(key: string) => string} fieldLabel
 * @param {RoleOption[]} roles
 */
function checkResult(r, fieldLabel, roles) {
  if (r.typeHidden) return h("p", {}, t("viewDefaults.typeHidden", { name: r.user.name }));
  const reason = (/** @type {Skipped} */ s) => t(`viewDefaults.reason.${s.reason}`);
  return h(
    "div",
    {},
    r.default
      ? h(
          "p",
          {},
          t("viewDefaults.gets", {
            name: r.user.name,
            view: r.default.name,
            role: roleLabel(r.default.role, roles),
            scope: r.default.project === null ? t("viewDefaults.scopeStudio") : t("viewDefaults.scopeProject"),
          }),
        )
      : h("p", {}, t("viewDefaults.getsNone", { name: r.user.name })),
    r.hidden.length ? h("p", { class: "ct-muted" }, t("viewDefaults.hidden", { fields: r.hidden.map(fieldLabel).join(", ") })) : null,
    r.skipped.length
      ? h(
          "ul",
          { class: "ct-view-defaults__skipped" },
          r.skipped.map((s) => h("li", {}, t("viewDefaults.skipped", { view: s.name ?? t("viewDefaults.unshared"), role: roleLabel(s.role, roles), reason: reason(s) }))),
        )
      : null,
  );
}
