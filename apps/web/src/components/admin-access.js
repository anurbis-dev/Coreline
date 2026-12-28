// Admin panel, access sections (ADR-0009): users, groups, roles and their assignments.

import { RELATIVE_DATE_OPS } from "/shared/filter/types.ts";
import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, FormError, openForm } from "../lib/form.js";
import { formatDateTime } from "../lib/format.js";
import { realtime, USERS_EVENT } from "../lib/realtime.js";
import { ALL_TYPES, fromModel, newModel, OPS, parseRules, REVIEW_CAPS, RuleError, setEvery, setFieldFlag, setReviewCap, summarizeRule, toModel, usesOps, validateModels } from "../lib/rules.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";
import { button, reload } from "./admin-schema.js";
import { editFilter } from "./ct-filter-dialog.js";
import { financeFieldsIn } from "../lib/money.js";
import { accountFacts, identityList, keyList, newPasswordInputs, passwordRule, sessionList, showSecretOnce } from "./account-view.js";

/**
 * @typedef {{ id: number, login: string, name: string, email: string | null, isAdmin: boolean, active: boolean, kind?: "studio" | "client",
 *   person: { type: string, id: number } | null, createdAt: string, lastSignInAt: string | null,
 *   password: import("../lib/account.js").PasswordState, sessions: number, apiKeys: number, twoFactor?: boolean, identities?: number }} AdminUser
 * @typedef {{ key: string, name: string, members: number[] }} Group
 * @typedef {{ key: string, name: string, rules: import("../lib/rules.js").Rule[], abilities?: string[], builtin?: boolean }} Role
 * @typedef {{ role: string, userId: number | null, group: string | null, projectId: number | null }} Assignment
 * @typedef {import("../lib/form.js").Option} Option
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/rules.js").RuleModel} RuleModel
 * @typedef {"all" | "filtered" | "none"} OpAccess
 * @typedef {{ user: { id: number, login: string, name: string }, admin: boolean, project: number | null,
 *   types: { key: string, ops: Record<string, OpAccess>, fields: { view: "all" | string[], edit: "all" | string[] } }[],
 *   roles?: { key: string, name: string, project: number | null, group: { key: string, name: string } | null }[], memberOf?: number[] }} AccessReport
 */

/** @type {Record<string, string>} */
const OP_LABELS = { view: "admin.op.view", create: "admin.op.create", edit: "admin.op.edit", delete: "admin.op.delete" };

/**
 * The name of an entity type in a rule: its plural label, "All types" for `*`, the key for a type no longer known.
 * @param {Schema} schema
 * @param {string} key
 */
const typeName = (schema, key) => (key === ALL_TYPES ? t("admin.allTypes") : entityType(schema, key)?.labelPlural ?? key);

/**
 * "3 visible, 1 editable", "all visible, 1 editable" or "all fields".
 * @param {{ view: number | "all", edit: number | "all" } | null} fields
 */
const fieldsText = (fields) => {
  if (!fields) return t("admin.summaryAllFields");
  const n = (/** @type {number | "all"} */ v) => (v === "all" ? t("admin.summaryEvery") : v);
  return t("admin.summaryFields", { view: n(fields.view), edit: n(fields.edit) });
};

/** @returns {Promise<AdminUser[]>} */
const loadUsers = () => api("GET", "/admin/users").then((/** @type {{ users: AdminUser[] }} */ d) => d.users);

/**
 * Studio accounts only: client accounts (ADR-0098) never join groups or hold roles, and the server refuses it.
 * @returns {Promise<AdminUser[]>}
 */
const loadStudioUsers = () => loadUsers().then((users) => users.filter((u) => u.kind !== "client"));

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

/** Ends the live refresh of the users list or account page drawn last (one is shown at a time). */
let stopWatching = () => {};

/**
 * Redraws `el` whenever accounts change (ADR-0054: administrators hear `users` over the realtime socket), while
 * `el` is on the page; `ids` narrows it to some accounts.
 * @param {HTMLElement} el
 * @param {() => void} redraw
 * @param {number} [only]
 */
function watchUsers(el, redraw, only) {
  stopWatching();
  /** @param {Event} e */
  const onChange = (e) => {
    if (!el.isConnected) {
      stopWatching();
      return;
    }
    const ids = /** @type {CustomEvent<{ ids: number[] }>} */ (e).detail.ids;
    if (only === undefined || ids.includes(only)) redraw();
  };
  realtime.addEventListener(USERS_EVENT, onChange);
  stopWatching = () => realtime.removeEventListener(USERS_EVENT, onChange);
}

/** @param {HTMLElement} el */
export async function renderUsers(el) {
  const [users, persons, schema, projects] = await Promise.all([loadUsers(), personOptions(), loadSchema(), recordOptions("project", "name").catch(() => [])]);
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
            h("a", { class: u.active ? "ct-admin__name" : "ct-admin__name ct-muted", href: `/admin/users/${u.id}` }, u.name),
            h("code", { class: "ct-muted" }, u.login),
            h(
              "span",
              { class: "ct-admin__flags" },
              // A client account is never mistaken for staff (ADR-0098); it is managed in the clients section.
              u.kind === "client" ? h("span", { class: "ct-badge ct-badge--on" }, t("clients.clientBadge")) : null,
              u.isAdmin ? h("span", { class: "ct-badge" }, t("admin.administrator")) : null,
              u.active ? null : h("span", { class: "ct-badge" }, t("admin.inactive")),
              u.password.set ? null : h("span", { class: "ct-badge" }, t("account.passwordNotSet")),
              u.password.mustChange ? h("span", { class: "ct-badge ct-badge--on" }, t("account.passwordMustChange")) : null,
              u.twoFactor ? h("span", { class: "ct-badge" }, t("admin.twoFactorBadge")) : null,
              u.identities ? h("span", { class: "ct-badge" }, t("admin.ssoBadge")) : null,
              u.person ? h("span", { class: "ct-badge" }, personLabel(u.person)) : null,
            ),
            h("span", { class: "ct-muted ct-admin__choices" }, t("account.lastSignInAt", { at: u.lastSignInAt ? formatDateTime(u.lastSignInAt) : t("account.never") })),
          ),
          u.kind === "client"
            ? h("div", { class: "ct-admin__actions" }, h("a", { class: "ct-button", href: "/admin/clients" }, t("clients.manage")))
            : h(
                "div",
                { class: "ct-admin__actions" },
                h("a", { class: "ct-button", href: `/admin/users/${u.id}` }, t("account.account")),
                button(t("admin.access"), () => showAccess(u, schema, projects)),
                button(t("admin.edit"), () => void editUser(u, persons).then((ok) => ok && redraw())),
              ),
        ),
      ),
    ),
  );
  watchUsers(el, redraw);
}

/**
 * One account (ADR-0054): its system fields, password actions, sessions and API keys. Works for the administrator's
 * own account too; the server keeps the current session and refuses to lock out the last administrator.
 * @param {HTMLElement} el
 * @param {number} id
 */
export async function renderUserAccount(el, id) {
  /** @type {[{ account: import("../lib/account.js").Account }, Option[], Schema, Option[]]} */
  const [{ account }, persons, schema, projects] = await Promise.all([
    api("GET", `/admin/users/${id}/account`),
    personOptions(),
    loadSchema(),
    recordOptions("project", "name").catch(() => []),
  ]);
  const redraw = () => reload(el, () => renderUserAccount(el, id));
  const user = account.user;
  const self = user.id === currentUser()?.id;
  const base = `/admin/users/${id}`;
  const failure = h("p", { class: "ct-form__error", role: "alert" });
  /** Runs an action and redraws; a refusal is shown above the sections. */
  const act = (/** @type {() => Promise<unknown>} */ run) => {
    failure.textContent = "";
    return run().then(redraw, (e) => {
      failure.textContent = errorText(e);
    });
  };
  const sessionsCount = account.sessions.filter((s) => !s.current).length;
  render(
    el,
    h("p", {}, h("a", { href: "/admin/users" }, `← ${t("admin.users")}`)),
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title" }, user.name),
      h(
        "div",
        { class: "ct-admin__actions" },
        button(t("admin.edit"), () => void editUser(adminUserOf(account), persons).then((ok) => ok && redraw())),
      ),
    ),
    self ? h("p", { class: "ct-muted" }, t("account.yourOwn")) : null,
    failure,
    accountFacts(account),
    // "View as user" (plan A7): what this person may see and change. The same panel across the page's redraws (an
    // action, an account event): its project and open rows stay, and its answer is asked again behind it.
    h("h3", { class: "ct-admin__subtitle" }, t("admin.viewAs", { name: user.name })),
    viewAsPanel(user, schema, projects),
    h("h3", { class: "ct-admin__subtitle" }, t("account.password")),
    h("p", { class: "ct-muted" }, passwordRule()),
    h(
      "div",
      { class: "ct-admin__actions ct-account__actions" },
      button(t("account.setPassword"), () => void setPasswordForm(user, self).then((ok) => ok && redraw())),
      button(t("account.resetPassword"), () => void resetPassword(user, self).then((ok) => ok && redraw())),
      account.password.mustChange
        ? button(t("account.cancelRequirement"), () => void act(() => api("POST", `${base}/password/require-change`, { required: false })))
        : h(
            "button",
            {
              type: "button",
              class: "ct-button",
              disabled: !account.password.set,
              title: account.password.set ? null : t("account.requireNeedsPassword"),
              onclick: () => void act(() => api("POST", `${base}/password/require-change`, { required: true })),
            },
            t("account.requireChange"),
          ),
    ),
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h3", { class: "ct-admin__subtitle" }, t("account.sessionsCount", { count: account.sessions.length })),
      (self ? sessionsCount : account.sessions.length)
        ? button(t(self ? "account.signOutOthers" : "account.signOutAll"), () => void act(() => api("DELETE", `${base}/sessions`)))
        : null,
    ),
    sessionList(account.sessions, (s) => (s.current ? null : () => api("DELETE", `${base}/sessions/${s.id}`).then(redraw))),
    h("h3", { class: "ct-admin__subtitle" }, t("account.apiKeys")),
    keyList(account.apiKeys, (k) => api("DELETE", `${base}/api-keys/${k.id}`).then(redraw)),
    // Second factor and provider identities (ADR-0114).
    h("h3", { class: "ct-admin__subtitle" }, t("twoFactor.title")),
    h(
      "p",
      { class: "ct-muted" },
      account.twoFactor?.enabled ? t("admin.twoFactorOn", { count: account.twoFactor.recoveryCodesLeft }) : t(account.twoFactor?.required ? "admin.twoFactorMissing" : "admin.twoFactorOff"),
    ),
    account.twoFactor?.enabled
      ? h(
          "div",
          { class: "ct-admin__actions ct-account__actions" },
          button(t("admin.twoFactorReset"), () =>
            void confirmAction(t("admin.twoFactorReset"), t("admin.twoFactorResetText", { name: user.name }), t("admin.twoFactorReset"), () => api("DELETE", `${base}/2fa`)).then((ok) => ok && redraw()),
          ),
        )
      : null,
    user.kind !== "client"
      ? h(
          "div",
          { class: "ct-admin__bar" },
          h("h3", { class: "ct-admin__subtitle" }, t("account.identities")),
          button(t("admin.linkIdentity"), () => void linkIdentity(id).then((ok) => ok && redraw())),
        )
      : null,
    user.kind !== "client" ? identityList(account.identities ?? [], (i) => api("DELETE", `${base}/identities/${i.id}`).then(redraw)) : null,
  );
  watchUsers(el, redraw, id);
}

/**
 * Links the account to a provider's subject (ADR-0114): for people whose email the provider does not verify, or to
 * prepare an account before its first sign-in.
 * @param {number} userId
 */
async function linkIdentity(userId) {
  /** @type {{ providers: { key: string, name: string }[] }} */
  const { providers } = await api("GET", "/admin/auth/providers");
  if (!providers.length) {
    await openForm({ title: t("admin.linkIdentity"), fields: [{ key: "note", label: t("admin.noProviders"), type: "note" }], submitLabel: t("account.done"), submit: async () => {} });
    return false;
  }
  return openForm({
    title: t("admin.linkIdentity"),
    fields: [
      { key: "provider", label: t("admin.provider"), type: "select", value: providers[0]?.key ?? "", options: providers.map((p) => ({ value: p.key, label: p.name })) },
      { key: "subject", label: t("admin.subject"), type: "text", required: true, hint: t("admin.subjectHint"), code: true },
    ],
    submitLabel: t("admin.link"),
    submit: (v) => api("POST", `/admin/users/${userId}/identities`, { provider: v.provider, subject: String(v.subject).trim() }),
  });
}

/**
 * The list's shape of an account, for the edit form.
 * @param {import("../lib/account.js").Account} account
 * @returns {AdminUser}
 */
function adminUserOf(account) {
  return { ...account.user, createdAt: account.createdAt, lastSignInAt: account.lastSignInAt, password: account.password, sessions: account.sessions.length, apiKeys: account.apiKeys.length };
}

/**
 * Sessions end by default when it is someone else's account; for one's own, the other sessions end only on request
 * and the current one always stays (the server keeps it).
 * @param {boolean} self
 */
const revokeField = (self) =>
  /** @type {import("../lib/form.js").FormField} */ ({ key: "revoke", label: t(self ? "account.signOutMyOthers" : "account.signOutTheirs"), type: "checkbox", value: !self });

/**
 * An administrator types a new password for the account.
 * @param {import("../lib/account.js").AccountUser} user
 * @param {boolean} self
 */
function setPasswordForm(user, self) {
  const fresh = newPasswordInputs(user.login, "ct-set-password");
  return openForm({
    title: t("account.setPasswordFor", { name: user.name }),
    fields: [
      { key: "password", label: t("account.password"), type: "custom", section: true, element: h("div", { class: "ct-form__rows" }, fresh.elements), read: fresh.read },
      { key: "mustChange", label: t("account.mustChangeNext"), type: "checkbox", value: false },
      revokeField(self),
    ],
    submitLabel: t("account.setPassword"),
    submit: (v) => api("PUT", `/admin/users/${user.id}/password`, { password: v.password, mustChange: v.mustChange, revokeSessions: v.revoke }),
  });
}

/**
 * A one-time password made by the server, shown once; the user sets their own at the next sign-in.
 * @param {import("../lib/account.js").AccountUser} user
 * @param {boolean} self
 */
async function resetPassword(user, self) {
  /** @type {string | null} */
  let temporary = null;
  const ok = await openForm({
    title: t("account.resetPasswordFor", { name: user.name }),
    fields: [{ key: "text", label: t("account.resetIntro"), type: "note" }, revokeField(self)],
    submitLabel: t("account.resetPassword"),
    danger: true,
    submit: async (v) => {
      temporary = (await api("POST", `/admin/users/${user.id}/password/reset`, { revokeSessions: v.revoke })).temporaryPassword;
    },
  });
  if (ok && temporary) await showSecretOnce(t("account.temporaryPassword"), temporary, t("account.temporaryNote", { login: user.login }));
  temporary = null;
  return ok;
}

/**
 * "Why can X see this?": the access panel in a dialog, from the users list.
 * @param {AdminUser} user
 * @param {Schema} schema
 * @param {Option[]} projects
 */
function showAccess(user, schema, projects) {
  const dialog = h("dialog", { class: "ct-dialog ct-dialog--wide", "aria-label": t("admin.accessOf", { name: user.name }) });
  render(
    dialog,
    h(
      "form",
      { method: "dialog", class: "ct-dialog__form" },
      h("h2", { class: "ct-dialog__title" }, t("admin.accessOf", { name: user.name })),
      h("div", { class: "ct-dialog__body ct-form" }, accessPanel(user, schema, projects).el),
      h("div", { class: "ct-dialog__actions" }, h("span", { class: "ct-dialog__spacer" }), h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("dialog.close"))),
    ),
  );
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/** The account page's "View as" panel, kept across the page's redraws. @type {{ id: number, el: HTMLElement, refresh: () => void } | null} */
let viewAs = null;

/**
 * The account page's panel: the one drawn before for the same person, asked again, or a new one.
 * @param {{ id: number, name: string }} user
 * @param {Schema} schema
 * @param {Option[]} projects
 */
function viewAsPanel(user, schema, projects) {
  if (viewAs?.id === user.id) {
    viewAs.refresh();
    return viewAs.el;
  }
  const made = accessPanel(user, schema, projects);
  viewAs = { id: user.id, ...made };
  return made.el;
}

/**
 * "View as user" (plan A7): what a person may see and change, studio-wide or inside one project. Where it comes from
 * (their roles and projects), then one row per type they may see, with the operations and, opened, the fields they
 * see, may change, and do not see.
 * @param {{ id: number, name: string }} user
 * @param {Schema} schema
 * @param {Option[]} projects
 */
function accessPanel(user, schema, projects) {
  const body = h("div", { class: "ct-access", "aria-live": "polite" });
  const id = `ct-access-project-${user.id}`;
  const select = h(
    "select",
    { class: "ct-input", id, onchange: () => load() },
    h("option", { value: "" }, t("admin.everywhere")),
    projects.map((p) => h("option", { value: p.value }, p.label)),
  );
  let asked = 0;
  // The answer shown stays (dimmed) while the next one is asked for; only the answer to the last question is drawn.
  const load = () => {
    const mine = ++asked;
    body.setAttribute("aria-busy", "true");
    const project = refFrom(select.value);
    api("GET", `/admin/users/${user.id}/access${project ? `?project=${project.id}` : ""}`)
      .then(
        (/** @type {AccessReport} */ report) => mine === asked && render(body, drawAccess(report, schema, projects)),
        (e) => mine === asked && render(body, h("p", { class: "ct-form__error", role: "alert" }, errorText(e))),
      )
      .finally(() => mine === asked && body.setAttribute("aria-busy", "false"));
  };
  render(body, h("p", { class: "ct-muted" }, t("app.loading")));
  load();
  const panel = h(
    "div",
    { class: "ct-access__panel" },
    h("p", { class: "ct-muted" }, t("admin.accessIntro")),
    h("div", { class: "ct-form__field ct-access__project" }, h("label", { class: "ct-label", for: id }, t("admin.inProject")), select),
    body,
  );
  return { el: panel, refresh: load };
}

/**
 * Where a person's access comes from, and the matrix: one row per visible type, a cell per operation, and the fields.
 * @param {AccessReport} report
 * @param {Schema} schema
 * @param {Option[]} projects
 */
function drawAccess(report, schema, projects) {
  const projectName = (/** @type {number} */ id) => projects.find((p) => p.value === `project:${id}`)?.label ?? `#${id}`;
  // "all" counts every field for view and the type's own fields for edit (system fields are never editable).
  const fieldsOf = (/** @type {string} */ key) => entityType(schema, key)?.fields ?? [];
  const listOf = (/** @type {"all" | string[]} */ list, /** @type {string} */ key, /** @type {"view" | "edit"} */ which) =>
    list === "all" ? fieldsOf(key).filter((f) => which === "view" || !f.builtin).map((f) => f.key) : list;
  // The record's system columns are named here: the schema gives them their keys as labels.
  /** @type {Record<string, string>} */
  const system = { id: "admin.systemField.id", created_at: "admin.systemField.created_at", updated_at: "admin.systemField.updated_at", project: "admin.systemField.project" };
  const label = (/** @type {string} */ type, /** @type {string} */ key) => (system[key] ? t(system[key]) : (fieldsOf(type).find((f) => f.key === key)?.label ?? key));
  const roles = report.roles ?? [];
  const memberOf = report.memberOf ?? [];
  const names = (/** @type {string} */ type, /** @type {string[]} */ keys) => (keys.length ? keys.map((k) => label(type, k)).join(", ") : t("admin.accessNoFields"));
  return [
    report.admin ? h("p", { class: "ct-muted" }, t("admin.accessAdmin")) : null,
    h(
      "dl",
      { class: "ct-access__source" },
      h("dt", {}, t("admin.accessRoles")),
      h(
        "dd",
        {},
        roles.length
          ? roles.map((r) =>
              h(
                "span",
                { class: "ct-badge" },
                t("admin.accessRole", { role: r.name, where: r.project === null ? t("admin.everywhere") : projectName(r.project) }),
                r.group ? h("span", { class: "ct-muted" }, ` · ${t("admin.accessViaGroup", { group: r.group.name })}`) : null,
              ),
            )
          : h("span", { class: "ct-muted" }, t("admin.accessNoRoles")),
      ),
      h("dt", {}, t("admin.accessMemberOf")),
      h("dd", {}, memberOf.length ? memberOf.map((p) => h("span", { class: "ct-badge" }, projectName(p))) : h("span", { class: "ct-muted" }, t("admin.accessNoProjects"))),
    ),
    report.types.length === 0 ? h("p", { class: "ct-muted" }, t("admin.accessNone")) : null,
    report.types.length === 0
      ? null
      : h(
          "div",
          { class: "ct-access__scroll" },
          h(
            "table",
            { class: "ct-access__table" },
            h("thead", {}, h("tr", {}, h("th", {}, t("admin.accessType")), OPS.map((op) => h("th", {}, t(OP_LABELS[op] ?? op))), h("th", {}, t("admin.fields")))),
            report.types.map((row) => {
              const sees = listOf(row.fields.view, row.key, "view");
              const changes = listOf(row.fields.edit, row.key, "edit");
              const hidden = fieldsOf(row.key)
                .map((f) => f.key)
                .filter((k) => !sees.includes(k));
              const detail = h(
                "tr",
                { class: "ct-access__detail", hidden: true },
                h(
                  "td",
                  { colspan: String(OPS.length + 2) },
                  h(
                    "dl",
                    { class: "ct-access__fields" },
                    h("dt", {}, t("admin.accessSees")),
                    h("dd", {}, names(row.key, sees)),
                    h("dt", {}, t("admin.accessChanges")),
                    h("dd", {}, names(row.key, changes)),
                    h("dt", {}, t("admin.accessHidden")),
                    h("dd", {}, hidden.length ? names(row.key, hidden) : t("admin.accessNoneHidden")),
                  ),
                ),
              );
              const toggle = h(
                "button",
                {
                  type: "button",
                  class: "ct-button ct-button--quiet ct-access__toggle",
                  "aria-expanded": "false",
                  onclick: () => {
                    detail.hidden = !detail.hidden;
                    toggle.setAttribute("aria-expanded", String(!detail.hidden));
                  },
                },
                row.fields.view === "all" && row.fields.edit === "all" ? t("admin.summaryAllFields") : t("admin.summaryFields", { view: sees.length, edit: changes.length }),
              );
              return h(
                "tbody",
                {},
                h(
                  "tr",
                  {},
                  h("th", { scope: "row" }, typeName(schema, row.key)),
                  OPS.map((op) => {
                    const value = row.ops[op] ?? "none";
                    return h("td", { class: `ct-access__cell ct-access__cell--${value}` }, t(`admin.accessLevel.${value}`));
                  }),
                  h("td", {}, toggle),
                ),
                detail,
              );
            }),
          ),
        ),
  ];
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
      { key: "login", label: t("admin.login"), type: "text", required: true, value: user?.login ?? "", hint: t("admin.loginHint") },
      { key: "name", label: t("admin.name"), type: "text", required: true, value: user?.name ?? "" },
      { key: "email", label: t("admin.email"), type: "text", value: user?.email ?? "" },
      ...(user
        ? []
        : [
            /** @type {import("../lib/form.js").FormField} */ ({ key: "password", label: t("admin.password"), type: "password", hint: `${passwordRule()} ${t("admin.passwordOptional")}` }),
            /** @type {import("../lib/form.js").FormField} */ ({ key: "mustChange", label: t("account.mustChangeNext"), type: "checkbox", value: true }),
          ]),
      { key: "person", label: t("admin.person"), hint: t("admin.personHint"), type: "select", value: user?.person ? `${user.person.type}:${user.person.id}` : "", options: persons },
      { key: "isAdmin", label: t("admin.isAdminQuestion"), type: "checkbox", value: user?.isAdmin ?? false, disabled: self },
      ...(user ? [/** @type {import("../lib/form.js").FormField} */ ({ key: "active", label: t("admin.activeQuestion"), type: "checkbox", value: user.active, disabled: self })] : []),
    ],
    submit: (v) => {
      const person = refFrom(v.person);
      const email = v.email.trim() || null;
      if (!user) {
        return api("POST", "/admin/users", {
          login: v.login.trim(),
          name: v.name,
          ...(email ? { email } : {}),
          ...(v.password ? { password: v.password, mustChangePassword: v.mustChange } : {}),
          isAdmin: v.isAdmin,
          person,
        });
      }
      return api("PATCH", `/admin/users/${user.id}`, {
        ...(v.login.trim() !== user.login ? { login: v.login.trim() } : {}),
        name: v.name,
        email,
        person,
        ...(self ? {} : { isAdmin: v.isAdmin, active: v.active }),
      });
    },
  });
}

// --- Groups -------------------------------------------------------------------------------------

/** @param {HTMLElement} el */
export async function renderGroups(el) {
  const [users, groups] = await Promise.all([loadStudioUsers(), api("GET", "/admin/groups").then((/** @type {{ groups: Group[] }} */ d) => d.groups)]);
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
  const [users, groups, data, projects, schema] = await Promise.all([
    loadStudioUsers(),
    api("GET", "/admin/groups").then((/** @type {{ groups: Group[] }} */ d) => d.groups),
    /** @type {Promise<{ roles: Role[], assignments: Assignment[] }>} */ (api("GET", "/admin/roles")),
    recordOptions("project", "name").catch(() => []),
    loadSchema(),
  ]);
  const redraw = () => reload(el, () => renderRoles(el));
  /** One line per rule: "Tasks: view, edit · filtered rows · 3 visible, 1 editable". */
  const ruleLine = (/** @type {import("../lib/rules.js").Rule} */ rule) => {
    const s = summarizeRule(rule);
    return [`${typeName(schema, s.entityType)}: ${s.ops.map((op) => t(OP_LABELS[op] ?? op)).join(", ")}`, t(s.filtered ? "admin.summaryRowsFiltered" : "admin.summaryRowsAny"), fieldsText(s.fields)].join(" · ");
  };
  const who = (/** @type {Assignment} */ a) =>
    a.userId !== null ? users.find((u) => u.id === a.userId)?.name ?? `#${a.userId}` : groups.find((g) => g.key === a.group)?.name ?? String(a.group);
  const where = (/** @type {Assignment} */ a) => (a.projectId === null ? t("admin.everywhere") : projects.find((p) => p.value === `project:${a.projectId}`)?.label ?? `#${a.projectId}`);
  // A refused change, such as removing the last administrator (ADR-0044).
  const failure = h("p", { class: "ct-form__error", role: "alert" });
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.roles")), button(t("admin.addRole"), () => void editRole(null, data.roles, schema).then((ok) => ok && redraw()), "ct-button--primary")),
    h("p", { class: "ct-muted" }, t("admin.rolesIntro")),
    failure,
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
            role.builtin
              ? h("span", { class: "ct-badge", title: t("admin.builtinRoleHint") }, t("admin.builtinRole"))
              : h("span", { class: "ct-badge" }, t("admin.ruleCount", { count: role.rules.length })),
            // Abilities besides record rules (ADR-0065).
            role.abilities?.includes("project_views") ? h("span", { class: "ct-badge", title: t("admin.abilityProjectViewsHint") }, t("admin.abilityProjectViewsBadge")) : null,
            role.abilities?.includes("project_layouts") ? h("span", { class: "ct-badge", title: t("admin.abilityProjectLayoutsHint") }, t("admin.abilityProjectLayoutsBadge")) : null,
            role.abilities?.includes("finance") ? h("span", { class: "ct-badge", title: t("admin.abilityFinanceHint") }, t("admin.abilityFinanceBadge")) : null,
            role.abilities?.includes("project_dashboards") ? h("span", { class: "ct-badge", title: t("admin.abilityProjectDashboardsHint") }, t("admin.abilityProjectDashboardsBadge")) : null,
          ),
          role.builtin
            ? h("p", { class: "ct-muted" }, t("admin.builtinRoleHint"))
            : h("ul", { class: "ct-admin__rules" }, role.rules.length === 0 ? h("li", { class: "ct-muted" }, t("admin.noRulesYet")) : role.rules.map((rule) => h("li", {}, ruleLine(rule)))),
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
                    }).then(redraw, (e) => {
                      failure.textContent = errorText(e);
                    }),
                  "ct-button--quiet",
                ),
              ),
            ),
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            button(t("admin.assign"), () => void assignRole(role, users, groups, projects).then((ok) => ok && redraw())),
            role.builtin ? null : button(t("admin.edit"), () => void editRole(role, data.roles, schema).then((ok) => ok && redraw())),
          ),
        );
      }),
    ),
  );
}

/**
 * @param {Role | null} role
 * @param {Role[]} roles every role, so a new one cannot replace an existing key (PUT saves by key)
 * @param {Schema} schema
 */
function editRole(role, roles, schema) {
  const builder = ruleBuilder(schema, role?.rules ?? [fromModel(newModel())]);
  return openForm({
    title: role ? t("admin.editRole", { name: role.name }) : t("admin.addRole"),
    fields: [
      { key: "name", label: t("admin.name"), type: "text", required: true, value: role?.name ?? "" },
      ...(role ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint") })]),
      { key: "rules", label: t("admin.rules"), type: "custom", wide: true, element: builder.element, read: builder.read },
      { key: "projectViews", label: t("admin.abilityProjectViews"), hint: t("admin.abilityProjectViewsHint"), type: "checkbox", value: role?.abilities?.includes("project_views") ?? false },
      { key: "projectLayouts", label: t("admin.abilityProjectLayouts"), hint: t("admin.abilityProjectLayoutsHint"), type: "checkbox", value: role?.abilities?.includes("project_layouts") ?? false },
      { key: "finance", label: t("admin.abilityFinance"), hint: t("admin.abilityFinanceHint"), type: "checkbox", value: role?.abilities?.includes("finance") ?? false },
      { key: "projectDashboards", label: t("admin.abilityProjectDashboards"), hint: t("admin.abilityProjectDashboardsHint"), type: "checkbox", value: role?.abilities?.includes("project_dashboards") ?? false },
    ],
    submit: (v) => {
      if (!role && roles.some((r) => r.key === v.key.trim())) throw new FormError(t("admin.keyTaken"));
      // Abilities this screen does not know stay as they are.
      const known = ["project_views", "project_layouts", "finance", "project_dashboards"];
      const others = (role?.abilities ?? []).filter((a) => !known.includes(a));
      const abilities = [
        ...others,
        ...(v.projectViews ? ["project_views"] : []),
        ...(v.projectLayouts ? ["project_layouts"] : []),
        ...(v.finance ? ["finance"] : []),
        ...(v.projectDashboards ? ["project_dashboards"] : []),
      ];
      return api("PUT", `/admin/roles/${role?.key ?? v.key.trim()}`, { name: v.name, rules: v.rules, abilities });
    },
  });
}

/**
 * A warning under a rule whose row condition uses a finance field (ADR-0088): the server ignores the rule for people
 * without the finance ability, since the rows they saw would tell the amounts.
 * @param {Schema} schema
 * @param {{ entityType: string, where?: unknown }} m
 */
function financeWarning(schema, m) {
  if (m.where === undefined) return null;
  const named = financeFieldsIn(schema, m.entityType, m.where);
  return named.length ? h("p", { class: "ct-form__hint ct-rules__warning", role: "note" }, t("admin.conditionFinance", { fields: named.join(", ") })) : null;
}

/**
 * The text for a problem found in the rules: which rule and what is wrong.
 * @param {unknown} e
 */
function ruleProblemText(e) {
  if (e instanceof RuleError && e.code !== "notList") return t(`admin.ruleProblem.${e.code}`, { n: e.index + 1 });
  return t("admin.rulesNotJson");
}

/**
 * The permission matrix editor (ADR-0009): a list of rule cards, each with an entity type, the operations, a row
 * condition from the filter builder, and field lists; plus the same rules as JSON, kept in sync both ways.
 * @param {Schema} schema
 * @param {import("../lib/rules.js").Rule[]} initial
 * @returns {{ element: HTMLElement, read: () => import("../lib/rules.js").Rule[] }}
 */
function ruleBuilder(schema, initial) {
  const relative = new Set(RELATIVE_DATE_OPS);
  /** The type's own fields: system fields are always visible and never editable. */
  const ownFields = (/** @type {string} */ key) => entityType(schema, key)?.fields.filter((f) => !f.builtin) ?? [];
  const keysOf = (/** @type {string} */ key) => ownFields(key).map((f) => f.key);
  /** @type {RuleModel[]} */
  let models = initial.map(toModel);
  const typeOptions = [{ value: ALL_TYPES, label: t("admin.allTypes") }, ...schema.entityTypes.map((x) => ({ value: x.key, label: x.labelPlural }))];

  const list = h("div", { class: "ct-rules" });
  const json = h("textarea", { class: "ct-input ct-form__textarea ct-form__textarea--code", spellcheck: "false", "aria-label": t("admin.rulesJson") });
  const jsonError = h("p", { class: "ct-form__error", role: "alert" });
  let jsonBad = false;
  json.addEventListener("input", () => {
    try {
      models = parseRules(json.value).map(toModel);
      jsonBad = false;
      jsonError.textContent = "";
      drawList();
    } catch (e) {
      jsonBad = true;
      jsonError.textContent = ruleProblemText(e);
    }
  });
  const syncJson = () => {
    json.value = JSON.stringify(models.map(fromModel), null, 2);
    jsonError.textContent = "";
    jsonBad = false;
  };
  /** After a change made in the cards. */
  const changed = () => {
    drawList();
    syncJson();
  };

  /**
   * @param {RuleModel} m
   * @param {number} i
   */
  const drawRule = (m, i) => {
    const any = m.entityType === ALL_TYPES;
    const fields = ownFields(m.entityType);
    const canPick = !any && fields.length > 0;
    const mayEdit = m.ops.includes("edit") || m.ops.includes("create");
    const move = (/** @type {number} */ to) => {
      models.splice(to, 0, ...models.splice(i, 1));
      changed();
    };
    const iconButton = (/** @type {string} */ text, /** @type {string} */ label, /** @type {boolean} */ disabled, /** @type {() => void} */ onclick) =>
      h("button", { type: "button", class: "ct-button ct-button--quiet ct-rules__icon", "aria-label": label, disabled, onclick }, text);
    const condition = async () => {
      const type = entityType(schema, m.entityType);
      if (!type) return;
      const where = await editFilter({ schema, type, filter: m.where ?? null });
      if (where === undefined) return;
      m.where = where ?? undefined;
      changed();
    };
    return h(
      "section",
      { class: "ct-form__section ct-rules__rule", "aria-label": t("admin.rule", { n: i + 1 }) },
      h(
        "div",
        { class: "ct-form__section-head" },
        h("span", { class: "ct-form__section-title" }, t("admin.rule", { n: i + 1 })),
        h("span", { class: "ct-dialog__spacer" }),
        iconButton("↑", t("form.moveUp"), i === 0, () => move(i - 1)),
        iconButton("↓", t("form.moveDown"), i === models.length - 1, () => move(i + 1)),
        iconButton("✕", t("admin.removeRule"), false, () => {
          models.splice(i, 1);
          changed();
        }),
      ),
      h(
        "div",
        { class: "ct-form__field" },
        h("label", { class: "ct-label", for: `ct-rule-type-${i}` }, t("admin.entityType")),
        h(
          "select",
          {
            class: "ct-input",
            id: `ct-rule-type-${i}`,
            onchange: (e) => {
              m.entityType = /** @type {HTMLSelectElement} */ (e.target).value;
              // The condition and the field lists named the old type's fields.
              m.where = undefined;
              m.fields = null;
              changed();
            },
          },
          typeOptions.some((o) => o.value === m.entityType) ? null : h("option", { value: m.entityType, selected: true }, m.entityType),
          typeOptions.map((o) => h("option", { value: o.value, selected: o.value === m.entityType }, o.label)),
        ),
      ),
      h(
        "fieldset",
        { class: "ct-form__checks" },
        h("legend", { class: "ct-label" }, t("admin.operations")),
        OPS.map((op) =>
          h(
            "label",
            { class: "ct-check" },
            h("input", {
              type: "checkbox",
              checked: m.ops.includes(op),
              onchange: (e) => {
                const on = /** @type {HTMLInputElement} */ (e.target).checked;
                m.ops = OPS.filter((x) => (x === op ? on : m.ops.includes(x)));
                changed();
              },
            }),
            t(OP_LABELS[op] ?? op),
          ),
        ),
      ),
      // Review capabilities on file and image fields (ADR-0039), for a type that has such fields.
      any || ownFields(m.entityType).some((f) => f.type === "file" || f.type === "image")
        ? h(
            "fieldset",
            { class: "ct-form__checks" },
            h("legend", { class: "ct-label" }, t("admin.reviewCaps")),
            REVIEW_CAPS.map((cap) =>
              h(
                "label",
                { class: "ct-check" },
                h("input", {
                  type: "checkbox",
                  checked: (m.review ?? REVIEW_CAPS).includes(cap),
                  onchange: (e) => {
                    m.review = setReviewCap(m.review, cap, /** @type {HTMLInputElement} */ (e.target).checked);
                    changed();
                  },
                }),
                t(`admin.reviewCap.${cap}`),
              ),
            ),
            h("p", { class: "ct-form__hint ct-muted" }, t("admin.reviewCapsHint")),
          )
        : null,
      h(
        "div",
        { class: "ct-form__field" },
        h("span", { class: "ct-label" }, t("admin.rows")),
        h(
          "div",
          { class: "ct-rules__rows" },
          h("span", {}, t(m.where === undefined ? "admin.rowsAny" : "admin.rowsFiltered")),
          h("button", { type: "button", class: "ct-button", disabled: any || !entityType(schema, m.entityType), onclick: () => void condition() }, t(m.where === undefined ? "admin.setCondition" : "admin.editCondition")),
          m.where === undefined
            ? null
            : button(
                t("admin.clearCondition"),
                () => {
                  m.where = undefined;
                  changed();
                },
                "ct-button--quiet",
              ),
        ),
        m.where === undefined ? null : h("code", { class: "ct-rules__where" }, JSON.stringify(m.where)),
        financeWarning(schema, m),
        any ? h("p", { class: "ct-form__hint ct-muted" }, t("admin.conditionNeedsType")) : null,
      ),
      h(
        "fieldset",
        { class: "ct-form__checks" },
        h("legend", { class: "ct-label" }, t("admin.fields")),
        everyToggle(m, "view", canPick),
        everyToggle(m, "edit", canPick),
        any ? h("p", { class: "ct-form__hint ct-muted ct-rules__line" }, t("admin.fieldsNeedType")) : null,
        !any && fields.length === 0 ? h("p", { class: "ct-form__hint ct-muted ct-rules__line" }, t("admin.noOwnFields")) : null,
        m.fields === null || !canPick ? null : drawFields(m, fields, mayEdit),
        // Lists pasted for every type, or for a type without known fields, are shown rather than hidden.
        m.fields !== null && !canPick ? h("code", { class: "ct-rules__where ct-rules__line" }, JSON.stringify(fromModel(m).fields)) : null,
      ),
    );
  };

  /**
   * "Every field visible" / "Every field editable": on means the list is left out of the rule, so fields added
   * to the type later are included too. Narrowing needs a type with fields to pick from.
   * @param {RuleModel} m
   * @param {"view" | "edit"} which
   * @param {boolean} canPick
   */
  const everyToggle = (m, which, canPick) => {
    const every = m.fields === null || m.fields[which] === "all";
    return h(
      "label",
      { class: "ct-check" },
      h("input", {
        type: "checkbox",
        checked: every,
        disabled: every && !canPick,
        onchange: (e) => {
          m.fields = setEvery(m.fields, which, /** @type {HTMLInputElement} */ (e.target).checked, keysOf(m.entityType));
          changed();
        },
      }),
      t(which === "view" ? "admin.everyFieldVisible" : "admin.everyFieldEditable"),
    );
  };

  /**
   * Per field: see and edit. Checking edit checks see; unchecking see unchecks edit (rules.js keeps that).
   * @param {RuleModel} m
   * @param {import("../lib/schema.js").Field[]} fields
   * @param {boolean} mayEdit whether the rule grants edit or create at all
   */
  const drawFields = (m, fields, mayEdit) => {
    const lists = /** @type {import("../lib/rules.js").FieldLists} */ (m.fields);
    // An "all" column shows every box checked and fixed; edit under "all" counts only visible fields.
    const visible = (/** @type {string} */ key) => lists.view === "all" || lists.view.includes(key);
    const checked = (/** @type {string} */ key, /** @type {"view" | "edit"} */ which) =>
      which === "view" ? visible(key) : (lists.edit === "all" || lists.edit.includes(key)) && visible(key);
    const box = (/** @type {string} */ key, /** @type {"view" | "edit"} */ which) =>
      h("input", {
        type: "checkbox",
        "aria-label": t(which === "view" ? "admin.fieldSee" : "admin.fieldEdit"),
        checked: checked(key, which),
        disabled: lists[which] === "all" || (which === "edit" && !mayEdit),
        onchange: (e) => {
          m.fields = setFieldFlag(lists, key, which, /** @type {HTMLInputElement} */ (e.target).checked);
          changed();
        },
      });
    return h(
      "div",
      { class: "ct-rules__fields ct-rules__line", role: "group", "aria-label": t("admin.fields") },
      h("span", { class: "ct-label" }, t("admin.field")),
      h("span", { class: "ct-label" }, t("admin.fieldSee")),
      h("span", { class: "ct-label" }, t("admin.fieldEdit")),
      fields.flatMap((f) => [h("span", { class: "ct-rules__field" }, f.label), box(f.key, "view"), box(f.key, "edit")]),
      mayEdit ? null : h("p", { class: "ct-form__hint ct-muted ct-rules__fields-hint" }, t("admin.fieldEditNeedsOp")),
    );
  };

  const drawList = () =>
    render(
      list,
      models.length === 0 ? h("p", { class: "ct-muted" }, t("admin.noRulesYet")) : null,
      models.map(drawRule),
      button(t("admin.addRule"), () => {
        models.push(newModel());
        changed();
      }),
    );

  changed();
  return {
    element: h(
      "div",
      { class: "ct-rules__editor" },
      list,
      h("details", { class: "ct-rules__advanced" }, h("summary", {}, t("admin.advancedJson")), h("p", { class: "ct-form__hint ct-muted" }, t("admin.rulesHint")), json, jsonError),
    ),
    read: () => {
      if (jsonBad) throw new FormError(jsonError.textContent || t("admin.rulesNotJson"));
      const problem = validateModels(models)[0];
      if (problem) throw new FormError(t(`admin.ruleProblem.${problem.code}`, { n: problem.index + 1 }));
      const dated = models.findIndex((m) => usesOps(m.where, relative));
      if (dated >= 0) throw new FormError(t("admin.ruleProblem.relativeDates", { n: dated + 1 }));
      return models.map(fromModel);
    },
  };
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
