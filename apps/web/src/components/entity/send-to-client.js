// "Send to client" (ADR-0098, slice 2): shares container records (a playlist by default, whatever `client.sharing`
// lists) with client groups of their project, and unshares them. One dialog for the record page and the grid's
// selection; a button in the record's head says who the record is shared with. Administrators only, as the server's
// client group calls are.

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { errorText, FormError, openForm } from "../../lib/form.js";
import { formatDateTime } from "../../lib/format.js";
import { links } from "../../lib/links.js";
import { currentUser } from "../../lib/session.js";
import {
  announceClientShares,
  CLIENT_SHARES_EVENT,
  forgetClientGroups,
  isContainer,
  knownClientGroups,
  knownClientSharing,
  loadClientGroups,
  loadClientSharing,
  sharedWith,
  shareChanges,
  sharePath,
  shareStates,
} from "../../lib/clients.js";
import { iconButton } from "../../ui/controls.js";
import { showMessage, showProgress } from "../../ui/toast.js";

/**
 * @typedef {import("../../lib/clients.js").ClientGroup} ClientGroup
 * @typedef {import("../../lib/clients.js").RecordRef} RecordRef
 * @typedef {RecordRef & { label: string }} Sendable
 */

/** The most records one dialog sends: each is one call per group. */
export const MAX_SEND = 100;

/**
 * Whether "Send to client" applies to records of this type for the signed-in person: an administrator, and the type a
 * container of the sharing setting. Undefined while the setting is not loaded yet (it is asked for then).
 * @param {string} typeKey
 * @returns {boolean | undefined}
 */
export function canSendToClient(typeKey) {
  if (!currentUser()?.isAdmin) return false;
  const sharing = knownClientSharing();
  if (!sharing) {
    void loadClientSharing().catch(() => {});
    return undefined;
  }
  return isContainer(sharing, typeKey);
}

/**
 * The record head's button: "Send to client" when no group shares the record, "Shared with Acme" (or a count) when
 * some do. Drawn at once from what is known, so a redraw of the head or a refresh does not blink; nothing until it is
 * known that the type is a container and which groups share it. When the groups cannot be loaded it offers the plain
 * action: the dialog then says what failed, with a way to try again.
 * @param {Sendable} record
 */
export function clientShareButton(record) {
  const el = h("span", { class: "ct-record__clients" });
  if (!currentUser()?.isAdmin) return el;
  let failed = false;
  const draw = () => {
    const sharing = knownClientSharing();
    if (!sharing) {
      loadClientSharing().then(
        () => el.isConnected && draw(),
        () => {},
      );
      return render(el);
    }
    if (!isContainer(sharing, record.type)) return render(el);
    const groups = knownClientGroups(record.projectId);
    // The cached answer, or a new read after a change: drawn again only when it brings other groups.
    loadClientGroups(record.projectId).then(
      (fresh) => {
        failed = false;
        if (fresh !== groups && el.isConnected) draw();
      },
      () => {
        if (groups || failed) return;
        failed = true;
        if (el.isConnected) draw();
      },
    );
    if (!groups && !failed) return render(el);
    const shared = groups ? sharedWith(groups, record) : [];
    const text = shared.length === 0 ? t("clients.send") : shared.length === 1 ? t("clients.sharedWithOne", { name: shared[0]?.name ?? "" }) : t("clients.sharedWithMany", { count: shared.length });
    const button = iconButton({
      icon: "people",
      text,
      label: shared.length ? t("clients.sharedWithList", { names: shared.map((g) => g.name).join(", ") }) : t("clients.send"),
      haspopup: true,
      class: shared.length ? "ct-record__clients-button ct-record__clients-button--shared" : "ct-record__clients-button",
      onclick: () => void openSendToClient([record]),
    });
    render(el, button);
  };
  /** @param {Event} e */
  const onChange = (e) => {
    if (!el.isConnected) {
      window.removeEventListener(CLIENT_SHARES_EVENT, onChange);
      return;
    }
    const project = /** @type {CustomEvent<{ project: number | null }>} */ (e).detail.project;
    if (project === null || project === record.projectId) draw();
  };
  window.addEventListener(CLIENT_SHARES_EVENT, onChange);
  draw();
  return el;
}

/**
 * Loads the groups of the records' projects fresh (another administrator may have changed them), with a progress
 * notice when it takes a while.
 * @param {number[]} projects
 * @returns {Promise<Map<number, ClientGroup[]>>}
 */
async function freshGroups(projects) {
  /** @type {{ close: () => void } | null} */
  let progress = null;
  const slow = setTimeout(() => (progress = showProgress(t("clients.loadingGroups"))), 300);
  try {
    const lists = await Promise.all(projects.map((p) => loadClientGroups(p, true)));
    return new Map(projects.map((p, i) => [p, lists[i] ?? []]));
  } finally {
    clearTimeout(slow);
    /** @type {{ close: () => void } | null} */ (progress)?.close();
  }
}

/**
 * The dialog: client groups of the records' projects, each checked when it shares every record it can take, half
 * checked when it shares some (left as it is unless clicked), with its clients named. A group can be made here; its
 * clients are added in the admin panel. Saving shares and unshares, then says what changed.
 * @param {Sendable[]} records
 * @param {string} [typePlural] the records' type, for the title of several ("Send 3 Playlists to client")
 * @returns {Promise<boolean>} whether anything was saved
 */
export async function openSendToClient(records, typePlural) {
  if (!records.length) return false;
  if (records.length > MAX_SEND) {
    showMessage(t("batch.tooMany", { max: MAX_SEND }));
    return false;
  }
  const projects = [...new Set(records.map((r) => r.projectId))];
  /** @type {Map<number, ClientGroup[]>} */
  let byProject;
  try {
    byProject = await freshGroups(projects);
  } catch (e) {
    return retryLater(e, records, typePlural);
  }
  /** What each box says now: true, false, or null for a half-checked box left alone. @type {Map<number, boolean | null>} */
  const chosen = new Map();
  const all = () => [...byProject.values()].flat();
  const reset = () => {
    chosen.clear();
    for (const [id, s] of shareStates(all(), records)) chosen.set(id, s.state === "all" ? true : s.state === "none" ? false : null);
  };
  reset();
  const list = h("div", { class: "ct-send-client" });
  const one = records.length === 1 ? records[0] : null;

  const drawList = () => {
    const states = shareStates(all(), records);
    render(
      list,
      projects.map((p) => {
        const groups = byProject.get(p) ?? [];
        return h(
          "section",
          { class: "ct-send-client__project" },
          projects.length > 1 ? h("h3", { class: "ct-send-client__project-name" }, links.name({ type: "project", id: p }) ?? t("clients.projectNumber", { id: p })) : null,
          groups.length === 0 ? h("p", { class: "ct-muted ct-send-client__empty" }, t("clients.noGroupsInProject")) : null,
          groups.map((g) => groupRow(g, states.get(g.id) ?? { shared: 0, of: 0, state: "none" })),
          newGroupRow(p),
        );
      }),
    );
  };

  /**
   * @param {ClientGroup} g
   * @param {{ shared: number, of: number, state: "all" | "none" | "some" }} s
   */
  const groupRow = (g, s) => {
    const want = chosen.get(g.id);
    const box = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", checked: want === true }));
    box.indeterminate = want === null;
    // Only this row is drawn again (its hint follows the box), so names typed into a new group's box stay and focus
    // stays on the box.
    box.addEventListener("change", () => {
      chosen.set(g.id, box.checked);
      const next = groupRow(g, s);
      row.replaceWith(next);
      next.querySelector("input")?.focus();
    });
    const share = one ? g.shares.find((x) => x.type === one.type && x.id === one.id) : undefined;
    const members = g.members.filter((m) => m.active);
    const row = h(
      "label",
      { class: "ct-send-client__group" },
      box,
      h(
        "span",
        { class: "ct-send-client__text" },
        h("span", { class: "ct-send-client__name" }, g.name),
        h(
          "span",
          { class: "ct-muted ct-send-client__members" },
          members.length ? members.map((m) => m.name).join(", ") : h("a", { class: "ct-link", href: `/admin/clients?project=${g.project}`, onclick: closeDialog }, t("clients.groupHasNoClients")),
        ),
        share && want === true
          ? h("span", { class: "ct-muted ct-send-client__when" }, t("clients.sharedAt", { at: formatDateTime(share.sharedAt) }))
          : s.state === "some" && want === null
            ? h("span", { class: "ct-muted ct-send-client__when" }, t("clients.sharedSome", { shared: s.shared, of: s.of }))
            : s.state !== "none" && want === false
              ? h("span", { class: "ct-send-client__when ct-send-client__when--off" }, t("clients.willUnshare"))
              : null,
      ),
    );
    return row;
  };

  /** A name box and a button that makes a client group in the project, checked at once. @param {number} project */
  const newGroupRow = (project) => {
    const name = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input", type: "text", maxlength: 200, placeholder: t("clients.newGroupName"), "aria-label": t("clients.newGroupName") }));
    const status = h("span", { class: "ct-muted", role: "status" });
    const create = /** @type {HTMLButtonElement} */ (
      h(
        "button",
        {
          type: "button",
          class: "ct-button",
          onclick: async () => {
            const value = name.value.trim();
            if (!value) {
              name.focus();
              return;
            }
            create.disabled = true;
            status.className = "ct-muted";
            status.textContent = t("clients.creatingGroup");
            try {
              const { group } = await api("POST", "/admin/client-groups", { project, name: value });
              byProject.set(project, [...(byProject.get(project) ?? []), group]);
              chosen.set(group.id, true);
              forgetClientGroups(project);
              // In place, before this box: what is typed for other projects stays.
              const section = row.parentElement;
              section?.querySelector(".ct-send-client__empty")?.remove();
              row.before(groupRow(group, { shared: 0, of: records.filter((r) => r.projectId === project).length, state: "none" }));
              name.value = "";
              status.textContent = "";
              create.disabled = false;
            } catch (e) {
              create.disabled = false;
              status.className = "ct-form__error";
              status.textContent = errorText(e);
            }
          },
        },
        t("clients.createGroup"),
      )
    );
    // Enter in the box makes the group rather than saving the dialog.
    name.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        create.click();
      }
    });
    const row = h("div", { class: "ct-send-client__new" }, name, create, status);
    return row;
  };

  drawList();
  const title = one ? t("clients.sendOne", { name: one.label }) : t("clients.sendMany", { count: records.length, type: typePlural ?? t("clients.records") });
  return openForm({
    title,
    submitLabel: t("clients.save"),
    fields: [
      { key: "intro", label: t("clients.sendIntro"), type: "note" },
      { key: "groups", label: t("clients.groups"), type: "custom", element: list, read: () => null, section: false, wide: true },
    ],
    submit: async () => {
      const changes = shareChanges(all(), records, chosen);
      if (!changes.length) {
        showMessage(t("clients.noChanges"));
        return;
      }
      /** @type {string[]} */
      const failures = [];
      for (const c of changes) {
        try {
          await api(c.op === "share" ? "PUT" : "DELETE", sharePath(c));
          // What the server took is kept here too, in case the groups cannot be read again below.
          const g = c.group;
          if (c.op === "share") g.shares = [...g.shares, { type: c.record.type, id: c.record.id, sharedAt: new Date().toISOString(), sharedBy: null }];
          else g.shares = g.shares.filter((x) => !(x.type === c.record.type && x.id === c.record.id));
        } catch (e) {
          failures.push(`${c.group.name}: ${errorText(e)}`);
        }
      }
      // The groups as they are now, whatever failed: the boxes show the truth before the person tries again.
      let reread = true;
      try {
        byProject = await freshGroups(projects);
      } catch {
        reread = false;
      }
      for (const p of projects) reread ? announceClientShares(p) : forgetClientGroups(p);
      reset();
      drawList();
      if (failures.length) throw new FormError(t(reread ? "clients.someFailed" : "clients.someFailedUnread", { failed: failures.length, count: changes.length, details: failures.join("; ") }));
      showMessage(resultText(changes));
    },
  });
}

/**
 * What was done, by group: "Sent to Acme, Beta", "No longer shared with Acme", or both.
 * @param {import("../../lib/clients.js").ShareChange[]} changes
 */
function resultText(changes) {
  const names = (/** @type {"share" | "unshare"} */ op) => [...new Set(changes.filter((c) => c.op === op).map((c) => c.group.name))].join(", ");
  const sent = names("share");
  const removed = names("unshare");
  if (sent && removed) return t("clients.sentAndRemoved", { sent, removed });
  return sent ? t("clients.sentTo", { names: sent }) : t("clients.removedFrom", { names: removed });
}

/**
 * A load that failed: the reason, and Retry.
 * @param {unknown} e
 * @param {Sendable[]} records
 * @param {string | undefined} typePlural
 */
function retryLater(e, records, typePlural) {
  return openForm({
    title: t("clients.send"),
    submitLabel: t("budget.retry"),
    fields: [{ key: "text", label: `${t("clients.loadFailed")} ${errorText(e)}`, type: "note" }],
    submit: async () => {
      queueMicrotask(() => void openSendToClient(records, typePlural));
    },
  }).then(() => false);
}

/** Closes the dialog a link sits in before the link opens its page. @param {Event} e */
function closeDialog(e) {
  /** @type {HTMLElement} */ (e.currentTarget).closest("dialog")?.close();
}
