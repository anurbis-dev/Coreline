// Admin panel, clients section (ADR-0098, slice 2): the client site's branding (ADR-0101, admin-branding.js), client accounts with their one-time invite links, client groups
// per project with their clients, the project's playlists on the client site (read only: that is each playlist's own
// "Show on client site" field, set in the grid or on its page), and what clients see (the `client.sharing` setting).
// Administrators only, as the server's calls are. The invite link is shown once, when it is made: the server keeps
// only its hash, so a lost link is replaced by a new one, never shown again.

import { t } from "../i18n/index.js";
import { api, ApiError } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, formSection, openForm } from "../lib/form.js";
import { formatDateTime } from "../lib/format.js";
import { realtime, USERS_EVENT } from "../lib/realtime.js";
import { replaceAddress } from "../lib/router.js";
import { entityType, loadSchema } from "../lib/schema.js";
import {
  containerCandidates,
  flagCandidates,
  forgetClientSharing,
  inviteState,
  loadClientSharing,
  readableFields,
  readableKeys,
  sharingSetting,
} from "../lib/clients.js";
import { checkItem } from "../ui/controls.js";
import { showError, showMessage } from "../ui/toast.js";
import { showSecretOnce } from "./account-view.js";
import { loadProjects } from "./admin-projects.js";
import { button } from "./admin-schema.js";
import { drawBranding } from "./admin-branding.js";

/**
 * @typedef {import("../lib/clients.js").ClientAccount} ClientAccount
 * @typedef {import("../lib/clients.js").ClientGroup} ClientGroup
 * @typedef {import("../lib/clients.js").ResolvedSharing} ResolvedSharing
 * @typedef {import("../lib/clients.js").SharingSetting} SharingSetting
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {{ id: number, name: string }} Project
 * @typedef {{ token: string, path: string, expiresAt: string }} Invite
 */

/** The setting's key; in single quotes, as other screens write setting keys. */
const SHARING = 'client.sharing';

/** @returns {Promise<ClientAccount[]>} */
const loadClients = () => api("GET", "/admin/clients").then((/** @type {{ clients: ClientAccount[] }} */ d) => d.clients);

/** Ends the live refresh of the accounts drawn last (one clients section is shown at a time). */
let stopWatching = () => {};

/** @param {HTMLElement} el */
export async function renderClients(el) {
  const [projects, schema] = await Promise.all([loadProjects(), loadSchema()]);
  const asked = Number(new URLSearchParams(location.search).get("project"));
  /** @type {{ project: number | null }} */
  const state = { project: projects.some((p) => p.id === asked) ? asked : (projects[0]?.id ?? null) };
  const accounts = h("div", { class: "ct-clients__block" }, h("p", { class: "ct-muted" }, t("app.loading")));
  const groups = h("div", { class: "ct-clients__block" }, h("p", { class: "ct-muted" }, t("app.loading")));
  const sharing = h("div", { class: "ct-clients__block" }, h("p", { class: "ct-muted" }, t("app.loading")));
  const drawAccounts = () => load(accounts, () => drawAccountList(accounts, projects, everything));
  const drawGroups = () => load(groups, () => drawGroupList(groups, projects, schema, state, everything));
  const drawSharing = () => load(sharing, () => drawSharingBlock(sharing, schema));
  // Account changes show in the groups (a revoked client) and group changes in the accounts (their groups).
  const everything = () => {
    drawAccounts();
    drawGroups();
  };
  // The client site's branding (ADR-0101) comes first: it is what every client sees before anything else.
  const branding = h("div", { class: "ct-clients__block ct-branding" });
  render(el, h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("clients.title"))), h("p", { class: "ct-muted" }, t("clients.intro")), branding, accounts, groups, sharing);
  drawBranding(branding);
  drawAccounts();
  drawGroups();
  drawSharing();
  // Accounts changed anywhere (another administrator, the CLI, a client accepting an invite) are drawn again: the
  // server tells administrators over the realtime socket (ADR-0054).
  stopWatching();
  const onUsers = () => {
    if (!el.isConnected) {
      stopWatching();
      return;
    }
    drawAccounts();
  };
  realtime.addEventListener(USERS_EVENT, onUsers);
  stopWatching = () => realtime.removeEventListener(USERS_EVENT, onUsers);
}

/**
 * Draws a block; while it loads again the shown copy stays, and a failure says why with Retry in its place.
 * @param {HTMLElement} el
 * @param {() => Promise<void>} draw
 */
function load(el, draw) {
  draw().catch((e) => {
    if (!el.isConnected) return;
    render(el, h("p", { class: "ct-form__error", role: "alert" }, errorText(e), " ", button(t("budget.retry"), () => load(el, draw))));
  });
}

// --- Accounts -----------------------------------------------------------------------------------

/**
 * @param {HTMLElement} el
 * @param {Project[]} projects
 * @param {() => void} changed
 */
async function drawAccountList(el, projects, changed) {
  const [clients, allGroups] = await Promise.all([loadClients(), api("GET", "/admin/client-groups").then((/** @type {{ groups: ClientGroup[] }} */ d) => d.groups)]);
  const projectName = (/** @type {number} */ id) => projects.find((p) => p.id === id)?.name ?? t("clients.projectNumber", { id });
  const now = Date.now();
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, t("clients.accounts")), button(t("clients.newClient"), () => void newClient(allGroups, projectName, changed), "ct-button--primary")),
    clients.length === 0 ? h("p", { class: "ct-muted" }, t("clients.noAccounts")) : null,
    h(
      "ul",
      { class: "ct-list" },
      clients.map((c) => {
        const s = inviteState(c, now);
        return h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: c.user.active ? "ct-admin__name" : "ct-admin__name ct-muted" }, c.user.name),
            h("code", { class: "ct-muted" }, c.user.login),
            c.user.email ? h("span", { class: "ct-muted" }, c.user.email) : null,
            h("span", { class: "ct-admin__flags" }, stateBadge(c, s)),
            h(
              "span",
              { class: "ct-muted ct-admin__choices" },
              c.groups.length ? t("clients.inGroups", { groups: c.groups.map((g) => `${g.name} (${projectName(g.project)})`).join(", ") }) : t("clients.inNoGroup"),
              " · ",
              t("account.lastSignInAt", { at: c.lastSignInAt ? formatDateTime(c.lastSignInAt) : t("account.never") }),
            ),
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            c.user.active ? button(t(s === "pending" ? "clients.replaceLink" : "clients.newLink"), () => void newLink(c, s === "pending", changed)) : null,
            button(t("admin.edit"), () => void editClient(c).then((ok) => ok && changed())),
            c.user.active
              ? button(t("clients.revoke"), () => void revoke(c).then((ok) => ok && changed()))
              : button(t("clients.restore"), () => void restore(c).then((ok) => ok && changed())),
          ),
        );
      }),
    ),
  );
}

/**
 * The account's state in one badge: a waiting link and until when, signed in, a link needed, or access revoked.
 * @param {ClientAccount} c
 * @param {import("../lib/clients.js").InviteState} s
 */
function stateBadge(c, s) {
  switch (s) {
    case "deactivated":
      return h("span", { class: "ct-badge" }, t("clients.stateRevoked"));
    case "pending":
      return h("span", { class: "ct-badge ct-badge--on" }, t("clients.statePending", { at: formatDateTime(/** @type {{ expiresAt: string }} */ (c.invite).expiresAt) }));
    case "signedIn":
      return h("span", { class: "ct-badge" }, t("clients.stateSignedIn"));
    case "expired":
      return h("span", { class: "ct-badge ct-badge--danger", title: t("clients.stateExpiredHint") }, t("clients.stateExpired"));
  }
}

/**
 * Shows a new invite link once, with Copy.
 * @param {string} name
 * @param {Invite} invite
 */
function showLink(name, invite) {
  const link = new URL(invite.path, location.origin).href;
  return showSecretOnce(t("clients.linkTitle", { name }), link, t("clients.linkNote", { name, at: formatDateTime(invite.expiresAt) }));
}

/**
 * A new client account, optionally in a group, and its first invite link.
 * @param {ClientGroup[]} groups
 * @param {(id: number) => string} projectName
 * @param {() => void} changed
 */
async function newClient(groups, projectName, changed) {
  /** @type {{ user: { id: number, name: string }, invite: Invite } | null} */
  let made = null;
  /** @type {string | null} */
  let groupFailed = null;
  const ok = await openForm({
    title: t("clients.newClient"),
    submitLabel: t("clients.create"),
    fields: [
      { key: "name", label: t("admin.name"), type: "text", required: true, placeholder: t("clients.namePlaceholder") },
      { key: "login", label: t("admin.login"), type: "text", required: true, hint: t("clients.loginHint") },
      { key: "email", label: t("admin.email"), type: "text", hint: t("clients.emailHint") },
      {
        key: "group",
        label: t("clients.group"),
        type: "select",
        value: "",
        options: [{ value: "", label: t("clients.noGroup") }, ...groups.map((g) => ({ value: String(g.id), label: `${g.name} (${projectName(g.project)})` }))],
      },
    ],
    submit: async (v) => {
      // A second press after a group failure must not make the account twice.
      if (!made) made = await api("POST", "/admin/clients", { login: v.login.trim(), name: v.name.trim(), ...(v.email.trim() ? { email: v.email.trim() } : {}) });
      const created = /** @type {{ user: { id: number, name: string }, invite: Invite }} */ (made);
      if (v.group) {
        try {
          await api("PUT", `/admin/client-groups/${v.group}/members/${created.user.id}`);
        } catch (e) {
          groupFailed = errorText(e);
        }
      }
    },
  });
  if (!ok || !made) return;
  const created = /** @type {{ user: { id: number, name: string }, invite: Invite }} */ (made);
  changed();
  await showLink(created.user.name, created.invite);
  if (groupFailed) showMessage(t("clients.groupAddFailed", { details: groupFailed }), 0);
}

/**
 * A new invite link; one still waiting stops working, so that case asks first.
 * @param {ClientAccount} c
 * @param {boolean} waiting
 * @param {() => void} changed
 */
async function newLink(c, waiting, changed) {
  /** @type {Invite | null} */
  let invite = null;
  const run = async () => {
    invite = /** @type {{ invite: Invite }} */ (await api("POST", `/admin/clients/${c.user.id}/invite`)).invite;
  };
  const ok = waiting ? await confirmAction(t("clients.replaceLinkTitle", { name: c.user.name }), t("clients.replaceLinkText"), t("clients.replaceLink"), run) : await openForm({ title: t("clients.newLinkTitle", { name: c.user.name }), fields: [{ key: "text", label: t("clients.newLinkText"), type: "note" }], submitLabel: t("clients.newLink"), submit: run });
  if (!ok || !invite) return;
  changed();
  await showLink(c.user.name, invite);
}

/** @param {ClientAccount} c */
function editClient(c) {
  return openForm({
    title: t("admin.editUser", { name: c.user.name }),
    fields: [
      { key: "name", label: t("admin.name"), type: "text", required: true, value: c.user.name },
      { key: "email", label: t("admin.email"), type: "text", value: c.user.email ?? "", hint: t("clients.emailHint") },
    ],
    submit: (v) => api("PATCH", `/admin/users/${c.user.id}`, { name: v.name.trim(), email: v.email.trim() || null }),
  });
}

/** Deactivates the account, ends its sessions and its link. @param {ClientAccount} c */
function revoke(c) {
  return confirmAction(t("clients.revokeTitle", { name: c.user.name }), t("clients.revokeText"), t("clients.revoke"), async () => {
    const { sessionsRevoked } = await api("POST", `/admin/clients/${c.user.id}/revoke`);
    showMessage(t("clients.revoked", { name: c.user.name, count: sessionsRevoked }));
  });
}

/** Activates the account again; it signs in with its password, or a new link sets one. @param {ClientAccount} c */
function restore(c) {
  return openForm({
    title: t("clients.restoreTitle", { name: c.user.name }),
    fields: [{ key: "text", label: t("clients.restoreText"), type: "note" }],
    submitLabel: t("clients.restore"),
    submit: () => api("PATCH", `/admin/users/${c.user.id}`, { active: true }),
  });
}

// --- Groups -------------------------------------------------------------------------------------

/**
 * One project's client groups: their clients, what they share (with Unshare), rename and delete.
 * @param {HTMLElement} el
 * @param {Project[]} projects
 * @param {Schema} schema
 * @param {{ project: number | null }} state
 * @param {() => void} changed
 */
async function drawGroupList(el, projects, schema, state, changed) {
  const picker = h(
    "select",
    {
      class: "ct-input ct-admin__switch",
      "aria-label": t("clients.project"),
      onchange: () => {
        state.project = picker.value ? Number(picker.value) : null;
        replaceAddress(`/admin/clients${state.project ? `?project=${state.project}` : ""}`);
        load(el, () => drawGroupList(el, projects, schema, state, changed));
      },
    },
    projects.map((p) => h("option", { value: String(p.id), selected: p.id === state.project }, p.name)),
  );
  const project = state.project;
  const head = h(
    "div",
    { class: "ct-admin__bar" },
    h("div", { class: "ct-clients__title" }, h("h3", { class: "ct-admin__subtitle" }, t("clients.groups")), projects.length ? picker : null),
    project !== null ? button(t("clients.newGroup"), () => void newGroup(project).then((ok) => ok && changed()), "ct-button--primary") : null,
  );
  if (project === null) {
    render(el, head, h("p", { class: "ct-muted" }, t("clients.noProjects")));
    return;
  }
  const [groups, clients, onSite] = await Promise.all([
    api("GET", `/admin/client-groups?project=${project}`).then((/** @type {{ groups: ClientGroup[] }} */ d) => d.groups),
    loadClients(),
    containersOnSite(schema, project),
  ]);
  // The picker moved on while this loaded: that project's draw wins.
  if (state.project !== project) return;
  render(
    el,
    head,
    h("p", { class: "ct-muted" }, t("clients.groupsIntro")),
    drawOnSite(onSite, project),
    groups.length === 0 ? h("p", { class: "ct-muted" }, t("clients.noGroups")) : null,
    h(
      "ul",
      { class: "ct-list" },
      groups.map((g) =>
        h(
          "li",
          { class: "ct-list__item ct-admin__item ct-clients__group" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: "ct-admin__name" }, g.name),
            h(
              "span",
              { class: "ct-muted ct-admin__choices" },
              g.members.length ? g.members.map((m) => (m.active ? m.name : t("clients.memberRevoked", { name: m.name }))).join(", ") : t("clients.noClientsInGroup"),
            ),
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            button(t("clients.members"), () => void editMembers(g, clients).then((ok) => ok && changed())),
            button(t("clients.rename"), () => void renameGroup(g).then((ok) => ok && changed())),
            button(t("form.remove"), () => void deleteGroup(g).then((ok) => ok && changed())),
          ),
        ),
      ),
    ),
  );
}

/**
 * @typedef {{ type: string, label: string, flagLabel: string, records: { id: number, name: string }[], more: boolean } | { type: string, label: string, error: unknown }} OnSiteList
 */

/** At most this many of a type are listed; the rest are a link to the grid. */
const ON_SITE_LIMIT = 50;

/**
 * Per container type of the setting, the project's records on the client site now, as the server's scope counts them
 * (live, flag on, flag field used in the project), by name. A type whose names cannot be read says so on its own line,
 * so one bad type never hides the rest.
 * @param {Schema} schema
 * @param {number} project
 * @returns {Promise<OnSiteList[]>}
 */
async function containersOnSite(schema, project) {
  const [sharing, site] = await Promise.all([loadClientSharing(), api("GET", `/admin/client-site?project=${project}`)]);
  const onSite = /** @type {{ containers: { type: string, id: number }[] }} */ (site).containers;
  return Promise.all(
    sharing.containers.map(async (c) => {
      const type = entityType(schema, c.type);
      const label = type?.labelPlural ?? c.type;
      const ids = onSite.filter((x) => x.type === c.type).map((x) => x.id);
      const shown = ids.slice(0, ON_SITE_LIMIT);
      try {
        const display = type?.displayField ?? null;
        const found = shown.length ? await api("POST", "/query", { type: c.type, filter: { field: "id", op: "in", value: shown }, limit: shown.length }) : { records: [] };
        const names = new Map(/** @type {{ id: number, fields: Record<string, unknown> }[]} */ (found.records).map((r) => [r.id, String((display && r.fields[display]) || `#${r.id}`)]));
        return {
          type: c.type,
          label,
          flagLabel: type?.fields.find((f) => f.key === c.flag)?.label ?? c.flag,
          records: shown.map((id) => ({ id, name: names.get(id) ?? `#${id}` })),
          more: ids.length > ON_SITE_LIMIT,
        };
      } catch (error) {
        return { type: c.type, label, error };
      }
    }),
  );
}

/**
 * "On the client site": what every client group of the project sees, read only, each linked to its record. How to
 * change it is said in place: the record's own flag field.
 * @param {OnSiteList[]} lists
 * @param {number} project
 */
function drawOnSite(lists, project) {
  return h(
    "section",
    { class: "ct-clients__onsite", "aria-label": t("clients.onSiteTitle") },
    h("h4", { class: "ct-clients__onsite-title" }, t("clients.onSiteTitle")),
    lists.length === 0 ? h("p", { class: "ct-muted" }, t("clients.noContainers")) : null,
    lists.map((l) =>
      "error" in l
        ? h("p", { class: "ct-form__error", role: "alert" }, t("clients.onSiteFailed", { type: l.label }), " ", errorText(l.error))
        : h(
            "div",
            {},
            h("p", { class: "ct-muted" }, t("clients.onSiteHint", { type: l.label, field: l.flagLabel })),
            l.records.length === 0
              ? h("p", { class: "ct-muted" }, t("clients.onSiteNone", { type: l.label }))
              : h(
                  "ul",
                  { class: "ct-clients__shares", "aria-label": l.label },
                  l.records.map((r) => h("li", { class: "ct-clients__share" }, h("a", { class: "ct-link", href: `/projects/${project}/${l.type}/${r.id}` }, r.name))),
                  l.more ? h("li", { class: "ct-muted" }, t("clients.onSiteMore", { count: ON_SITE_LIMIT, type: l.label })) : null,
                ),
          ),
    ),
  );
}

/** @param {number} project */
function newGroup(project) {
  return openForm({
    title: t("clients.newGroup"),
    submitLabel: t("clients.create"),
    fields: [{ key: "name", label: t("admin.name"), type: "text", required: true, placeholder: t("clients.groupNameExample") }],
    submit: async (v) => {
      await api("POST", "/admin/client-groups", { project, name: v.name.trim() });
    },
  });
}

/** @param {ClientGroup} g */
function renameGroup(g) {
  return openForm({
    title: t("clients.renameTitle", { name: g.name }),
    fields: [{ key: "name", label: t("admin.name"), type: "text", required: true, value: g.name }],
    submit: async (v) => {
      await api("PATCH", `/admin/client-groups/${g.id}`, { name: v.name.trim() });
    },
  });
}

/** @param {ClientGroup} g */
function deleteGroup(g) {
  return confirmAction(t("clients.deleteTitle", { name: g.name }), t("clients.deleteText", { members: g.members.length }), t("form.remove"), async () => {
    await api("DELETE", `/admin/client-groups/${g.id}`);
  });
}

/**
 * The group's clients as check boxes: active client accounts, plus revoked ones still in it (so they can be taken out).
 * @param {ClientGroup} g
 * @param {ClientAccount[]} clients
 */
function editMembers(g, clients) {
  const inGroup = new Set(g.members.map((m) => m.id));
  const offered = clients.filter((c) => c.user.active || inGroup.has(c.user.id));
  if (offered.length === 0) {
    return openForm({ title: t("clients.membersOf", { name: g.name }), fields: [{ key: "text", label: t("clients.noAccountsYet"), type: "note" }], submitLabel: t("account.done"), submit: async () => {} }).then(() => false);
  }
  return openForm({
    title: t("clients.membersOf", { name: g.name }),
    fields: [
      {
        key: "members",
        label: t("clients.accounts"),
        type: "checks",
        value: [...inGroup].map(String),
        options: offered.map((c) => ({ value: String(c.user.id), label: `${c.user.name} (${c.user.login})${c.user.active ? "" : ` · ${t("clients.stateRevoked")}`}` })),
      },
    ],
    submit: async (v) => {
      const chosen = new Set(/** @type {string[]} */ (v.members).map(Number));
      for (const c of offered) {
        const was = inGroup.has(c.user.id);
        if (was === chosen.has(c.user.id)) continue;
        await api(was ? "DELETE" : "PUT", `/admin/client-groups/${g.id}/members/${c.user.id}`);
        // What was saved stays saved: a retry after a failure changes only the rest.
        if (was) inGroup.delete(c.user.id);
        else inGroup.add(c.user.id);
      }
    },
  });
}

// --- What clients see ---------------------------------------------------------------------------

/**
 * The sharing setting as it resolves now: per shareable type, the list it shares along and the fields clients read;
 * what the server left out, and Edit.
 * @param {HTMLElement} el
 * @param {Schema} schema
 */
async function drawSharingBlock(el, schema) {
  forgetClientSharing();
  const resolved = await loadClientSharing();
  const fieldNames = (/** @type {string} */ type, /** @type {string[]} */ keys) => {
    const meta = entityType(schema, type);
    return keys.length ? keys.map((k) => meta?.fields.find((f) => f.key === k)?.label ?? k).join(", ") : t("clients.noFields");
  };
  const typeName = (/** @type {string} */ type) => entityType(schema, type)?.labelPlural ?? type;
  const redraw = () => load(el, () => drawSharingBlock(el, schema));
  render(
    el,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h3", { class: "ct-admin__subtitle" }, t("clients.whatClientsSee")),
      h("div", { class: "ct-admin__actions" }, button(t("admin.edit"), () => void editSharing(schema).then((ok) => ok && redraw(), showError)), button(t("clients.resetSharing"), () => void resetSharing().then((ok) => ok && redraw()))),
    ),
    h("p", { class: "ct-muted" }, t("clients.sharingIntro")),
    resolved.containers.length === 0 ? h("p", { class: "ct-form__error", role: "alert" }, t("clients.noContainers")) : null,
    h(
      "dl",
      { class: "ct-clients__sharing" },
      resolved.containers.flatMap((c) => [
        h("dt", {}, t("clients.containerLine", { type: typeName(c.type), items: entityType(schema, c.type)?.fields.find((f) => f.key === c.items)?.label ?? c.items })),
        h("dd", {}, t("clients.flagIs", { type: entityType(schema, c.type)?.label ?? c.type, field: entityType(schema, c.type)?.fields.find((f) => f.key === c.flag)?.label ?? c.flag }), h("br"), fieldNames(c.type, c.fields)),
        h("dt", {}, typeName(c.itemType)),
        h("dd", {}, fieldNames(c.itemType, resolved.items[c.itemType]?.fields ?? [])),
      ]),
      h("dt", {}, typeName("project")),
      h("dd", {}, fieldNames("project", resolved.project.fields)),
    ),
    resolved.problems.length
      ? h("div", { class: "ct-clients__problems", role: "note" }, h("p", {}, t("clients.sharingProblems")), h("ul", {}, resolved.problems.map((p) => h("li", { class: "ct-muted" }, h("code", {}, p)))))
      : null,
  );
}

/**
 * The editor: which records can be sent (a type and its list), and the fields clients see of them, of what they hold
 * and of the project. Only fields a client may read are offered (no links, computed or finance fields).
 * @param {Schema} schema
 */
async function editSharing(schema) {
  const [settings, resolved] = await Promise.all([api("GET", "/settings"), api("GET", "/admin/client-sharing")]);
  const stored = /** @type {SharingSetting} */ (settings.settings[SHARING]);
  const candidates = containerCandidates(schema);
  const typeOf = (/** @type {string} */ key) => schema.entityTypes.find((x) => x.key === key);
  /** @type {SharingSetting} */
  const draft = {
    containers: stored.containers
      .filter((c) => candidates.some((x) => x.type.key === c.type && x.field.key === c.items) && flagCandidates(typeOf(c.type)).length > 0)
      // A stored flag that no longer qualifies is kept and shown as a problem: the administrator picks another field,
      // never an arbitrary checkbox in its place.
      .map((c) => ({ ...c, fields: readableKeys(c.fields, typeOf(c.type)) })),
    // The decision field and client notes (ADR-0099) are not edited here: kept as stored while they resolve against the
    // schema, dropped when they do not (a server set up before `client_status` existed), so the setting can still be saved.
    items: Object.fromEntries(
      Object.entries(stored.items).map(([k, v]) => [k, { fields: readableKeys(v.fields, typeOf(k)), ...(v.decision && resolved.items?.[k]?.decision ? { decision: v.decision } : {}) }]),
    ),
    project: { fields: readableKeys(stored.project.fields, typeOf("project")) },
    ...(stored.notes !== undefined ? { notes: stored.notes && resolved.notes ? stored.notes : null } : {}),
  };
  const body = h("div", { class: "ct-clients__editor" });
  /**
   * Check items for a type's readable fields; a click adds or removes the key in `list`.
   * @param {string} typeKey
   * @param {string[]} list
   */
  const fieldChecks = (typeKey, list) => {
    const fields = readableFields(typeOf(typeKey));
    if (!fields.length) return h("p", { class: "ct-muted" }, t("clients.noReadableFields"));
    return h(
      "div",
      { class: "ct-clients__checks" },
      fields.map((f) =>
        checkItem({
          checked: list.includes(f.key),
          label: f.label,
          onclick: () => {
            const i = list.indexOf(f.key);
            if (i >= 0) list.splice(i, 1);
            else list.push(f.key);
            draw();
          },
        }),
      ),
    );
  };
  const draw = () => {
    const setting = sharingSetting(draft, schema);
    render(
      body,
      formSection(t("clients.shareableSection"), [
        candidates.length === 0 ? h("p", { class: "ct-muted" }, t("clients.noCandidates")) : null,
        ...candidates.map((c) => {
          const on = draft.containers.find((x) => x.type === c.type.key && x.items === c.field.key);
          // The flag that puts a record on the client site: a stored checkbox of the type (ADR-0098).
          const flags = flagCandidates(c.type);
          return h(
            "div",
            { class: "ct-clients__candidate" },
            checkItem({
              checked: Boolean(on),
              label: t("clients.containerLine", { type: c.type.labelPlural, items: c.field.label }),
              onclick: () => {
                if (on) draft.containers = draft.containers.filter((x) => x !== on);
                // One list per type: choosing another list of the same type replaces it.
                else if (flags[0])
                  draft.containers = [
                    ...draft.containers.filter((x) => x.type !== c.type.key),
                    { type: c.type.key, items: c.field.key, flag: flags[0].key, fields: readableKeys(c.type.displayField ? [c.type.displayField] : [], c.type) },
                  ];
                draw();
              },
            }),
            !on && flags.length === 0 ? h("p", { class: "ct-form__hint ct-muted" }, t("clients.needsFlag", { type: c.type.label })) : null,
            on
              ? h(
                  "div",
                  { class: "ct-clients__nested" },
                  flags.length > 1 || !flags.some((f) => f.key === on.flag)
                    ? h(
                        "label",
                        { class: "ct-clients__flag" },
                        h("span", { class: "ct-form__hint ct-muted" }, t("clients.flagOf", { type: c.type.label })),
                        h(
                          "select",
                          {
                            class: "ct-input",
                            onchange: (/** @type {Event} */ e) => {
                              on.flag = /** @type {HTMLSelectElement} */ (e.target).value;
                              draw();
                            },
                          },
                          flags.some((f) => f.key === on.flag) ? null : h("option", { value: on.flag, selected: true, disabled: true }, t("clients.flagChoose")),
                          flags.map((f) => h("option", { value: f.key, selected: f.key === on.flag }, f.label)),
                        ),
                        flags.some((f) => f.key === on.flag) ? null : h("span", { class: "ct-form__error", role: "alert" }, t("clients.flagGone", { field: on.flag })),
                      )
                    : h("p", { class: "ct-form__hint ct-muted" }, t("clients.flagIs", { type: c.type.label, field: flags[0]?.label ?? on.flag })),
                  h("p", { class: "ct-form__hint ct-muted" }, t("clients.fieldsOf", { type: c.type.label })),
                  fieldChecks(c.type.key, on.fields),
                )
              : null,
          );
        }),
      ]),
      Object.keys(setting.items).map((itemType) => {
        if (!draft.items[itemType]) draft.items[itemType] = { fields: [] };
        return formSection(t("clients.itemsSection", { type: typeOf(itemType)?.labelPlural ?? itemType }), [fieldChecks(itemType, /** @type {{ fields: string[] }} */ (draft.items[itemType]).fields)]);
      }),
      formSection(t("clients.projectSection"), [fieldChecks("project", draft.project.fields)]),
      h("p", { class: "ct-form__hint ct-muted" }, t("clients.neverShown")),
    );
  };
  draw();
  const start = JSON.stringify(sharingSetting(draft, schema));
  return openForm({
    title: t("clients.whatClientsSee"),
    keepEdits: { dirty: () => JSON.stringify(sharingSetting(draft, schema)) !== start },
    fields: [{ key: "editor", label: t("clients.whatClientsSee"), type: "rows", element: body, read: () => null }],
    submit: async () => {
      const unset = draft.containers.find((c) => !flagCandidates(typeOf(c.type)).some((f) => f.key === c.flag));
      if (unset) throw new ApiError(400, "invalid", t("clients.flagMissing", { type: typeOf(unset.type)?.label ?? unset.type }));
      await api("PATCH", "/settings", { [SHARING]: sharingSetting(draft, schema) });
      forgetClientSharing();
    },
  });
}

/** Back to the studio default: playlists with their versions. */
function resetSharing() {
  return confirmAction(t("clients.resetSharingTitle"), t("clients.resetSharingText"), t("clients.resetSharing"), async () => {
    await api("PATCH", "/settings", { [SHARING]: null });
    forgetClientSharing();
  });
}
