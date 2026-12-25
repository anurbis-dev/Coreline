// Dashboards (ADR-0074) around a page of widgets: the row of tabs (the overview, then the dashboards the reader may
// see) and the dialog that creates a dashboard or changes its name, place and who sees it.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { dashboardHref } from "../lib/dashboards.js";
import { h } from "../lib/dom.js";
import { FormError, confirmAction, openForm } from "../lib/form.js";
import { navigate } from "../lib/router.js";
import { icon } from "../ui/icons.js";
import { forgetRecordDashboards } from "./record-dashboard.js";
import { forgetNav } from "../lib/dashboard-nav.js";

/**
 * @typedef {import("../lib/dashboards.js").DashboardSummary} DashboardSummary
 * @typedef {import("../lib/overview.js").Widget} Widget
 */

/**
 * The tabs above a page of widgets.
 * @param {{ project: number | null, overview: boolean, dashboards: DashboardSummary[], current: number | null, onNew: (() => void) | null }} o
 */
export function dashboardTabs(o) {
  const tab = (/** @type {string} */ href, /** @type {string} */ label, /** @type {boolean} */ active, /** @type {string | null} */ hint = null) =>
    h("a", { href, class: `ct-dash__tab${active ? " ct-dash__tab--active" : ""}`, ...(active ? { "aria-current": "page" } : {}), ...(hint ? { title: hint } : {}) }, label);
  if (!o.overview && !o.dashboards.length && !o.onNew) return null;
  return h(
    "nav",
    { class: "ct-dash__tabs", "aria-label": t("dashboard.tabs") },
    // The overview's own address (ADR-0103 slice 3): `/projects/:id` may open a role's landing dashboard instead.
    o.overview && o.project !== null ? tab(`/projects/${o.project}/dashboards`, t("overview.title"), o.current === null) : null,
    ...o.dashboards.map((d) => tab(dashboardHref(o.project, d.id), d.name, d.id === o.current, d.visibility === "private" ? t("dashboard.visibility.private") : null)),
    o.onNew ? h("button", { type: "button", class: "ct-tool ct-dash__new", title: t("dashboard.new"), "aria-label": t("dashboard.new"), onclick: o.onNew }, icon("plus")) : null,
  );
}

/**
 * The dialog that creates a dashboard (with `widgets`, a copy of a page) or changes one. Saving opens the dashboard.
 * @param {{ scope: "project" | "studio", project: number | null, roles: { key: string, name: string }[], dashboard?: import("../lib/dashboards.js").Dashboard | null,
 *   widgets?: Widget[], title?: string, types?: { key: string, label: string }[] }} o
 *   `types`: the record types a dashboard may be about (ADR-0103), shown as "Shown on the page of".
 * @returns {Promise<unknown>}
 */
export function openDashboardSettings(o) {
  const d = o.dashboard ?? null;
  // The dashboard's own roles stay offered (and ticked) even when the person may not share with them: saving the
  // dialog for a new name must not take a role away.
  const roleOptions = [...o.roles.map((r) => ({ value: r.key, label: r.name })), ...(d?.roles ?? []).filter((k) => !o.roles.some((r) => r.key === k)).map((k) => ({ value: k, label: k }))];
  /** @type {import("../lib/form.js").FormField[]} */
  const fields = [
    { key: "name", label: t("dashboard.name"), type: "text", required: true, value: d?.name ?? "" },
    ...(o.scope === "project"
      ? [
          /** @type {import("../lib/form.js").FormField} */ ({
            key: "where",
            label: t("dashboard.where"),
            type: "select",
            value: d && d.project === null ? "all" : "this",
            options: [
              { value: "this", label: t("dashboard.where.this") },
              { value: "all", label: t("dashboard.where.all") },
            ],
          }),
        ]
      : []),
    {
      key: "visibility",
      label: t("dashboard.visibility"),
      type: "select",
      value: d?.visibility ?? "private",
      options: [
        { value: "private", label: t("dashboard.visibility.private") },
        { value: "shared", label: t("dashboard.visibility.shared") },
        ...(roleOptions.length || d?.visibility === "roles" ? [{ value: "roles", label: t("dashboard.visibility.roles") }] : []),
      ],
    },
    ...(o.types?.length || d?.definition?.context
      ? [
          /** @type {import("../lib/form.js").FormField} */ ({
            key: "context",
            label: t("dashboard.context"),
            type: "select",
            value: d?.definition?.context?.type ?? "",
            options: [
              { value: "", label: t("dashboard.contextNone") },
              ...(d?.definition?.context && !o.types?.some((x) => x.key === d.definition.context?.type) ? [{ value: d.definition.context.type, label: d.definition.context.type }] : []),
              ...(o.types ?? []).map((x) => ({ value: x.key, label: x.label })),
            ],
            hint: t("dashboard.contextHint"),
          }),
        ]
      : []),
    ...(roleOptions.length ? [/** @type {import("../lib/form.js").FormField} */ ({ key: "roles", label: t("dashboard.roles"), type: "checks", value: d?.roles ?? [], options: roleOptions, hint: t("dashboard.rolesHint") })] : []),
  ];
  return openForm({
    title: o.title ?? (d ? t("dashboard.settings") : t("dashboard.new")),
    submitLabel: d ? t("dashboard.saveSettings") : t("dashboard.create"),
    fields,
    submit: async (v) => {
      const visibility = String(v.visibility);
      const roles = visibility === "roles" ? /** @type {string[]} */ (v.roles ?? []) : [];
      if (visibility === "roles" && !roles.length) throw new FormError(t("dashboard.pickRole"));
      const project = o.scope === "project" ? (v.where === "all" ? null : o.project) : null;
      const same = d !== null && visibility === d.visibility && [...roles].sort().join() === [...d.roles].sort().join();
      // Who sees it is sent only when it changed.
      const body = { name: String(v.name).trim(), ...(same ? {} : { visibility, roles }), ...(o.scope === "project" ? { project } : {}) };
      // The record type it is about (ADR-0103): part of the definition, sent only when it changed.
      const type = typeof v.context === "string" && v.context ? v.context : null;
      const contextOf = (/** @type {Widget[]} */ widgets) => ({ widgets, ...(type ? { context: { type } } : {}) });
      const contextChanged = d !== null && "context" in v && type !== (d.definition?.context?.type ?? null);
      const saved = d
        ? await api("PATCH", `/dashboards/${d.id}`, { ...body, ...(contextChanged ? { definition: contextOf(d.definition.widgets) } : {}), version: d.version })
        : await api("POST", "/dashboards", { scope: o.scope, ...body, definition: contextOf(o.widgets ?? []) });
      forgetRecordDashboards();
      // A name or sharing change shows in the bars that pin it.
      forgetNav();
      navigate(dashboardHref(o.project, saved.id));
      return saved;
    },
  });
}

/**
 * Asks, then deletes a dashboard and goes back to the page's first tab.
 * @param {import("../lib/dashboards.js").Dashboard} d
 * @param {number | null} project
 */
export function deleteDashboard(d, project) {
  void confirmAction(t("dashboard.delete"), t("dashboard.deleteText", { name: d.name }), t("dashboard.deleteSubmit"), async () => {
    await api("DELETE", `/dashboards/${d.id}`);
    // Its pins and default slots went with it.
    forgetNav();
    navigate(project === null ? "/dashboards" : `/projects/${project}/dashboards`);
  });
}
