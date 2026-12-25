// A dashboard about one record (ADR-0103), drawn as a tab of that record's page: its widgets read relative to the
// record (`{ "context": "record" }` in their filters) in the record's project, and linked widgets work as on any
// dashboard. The record page keeps this element across its own redraws, so the widgets are not read again each time.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { withWidgets } from "../lib/dashboards.js";
import { drawable } from "../lib/overview.js";
import { loadSchema } from "../lib/schema.js";
import { DashboardPage } from "./dashboard-page.js";

/**
 * @typedef {import("../lib/overview.js").Widget} Widget
 * @typedef {import("../lib/dashboards.js").Dashboard} Dashboard
 * @typedef {{ id: number, record: { type: string, id: number }, projectId: number | null }} RecordDashboardConfig
 */

/** How long a type's list of record dashboards is kept in this browser (as record layouts, ADR-0069). */
const LIST_MS = 30_000;
/** @type {Map<string, { at: number, list: Promise<{ id: number, name: string }[]> }>} */
const lists = new Map();

/**
 * The dashboards about records of a type that the reader may see: a project type's in its project, a studio type's
 * among the studio's dashboards.
 * @param {string} type
 * @param {number | null} project
 * @returns {Promise<{ id: number, name: string }[]>}
 */
export function recordDashboards(type, project) {
  const key = `${type}|${project ?? ""}`;
  const held = lists.get(key);
  if (held && Date.now() - held.at < LIST_MS) return held.list;
  const query = project === null ? `scope=studio&context=${encodeURIComponent(type)}` : `scope=project&project=${project}&context=${encodeURIComponent(type)}`;
  const list = api("GET", `/dashboards?${query}`).then(
    (r) => (Array.isArray(r?.dashboards) ? r.dashboards.map((/** @type {any} */ d) => ({ id: Number(d.id), name: String(d.name) })) : []),
    (e) => {
      lists.delete(key);
      throw e;
    },
  );
  lists.set(key, { at: Date.now(), list });
  return list;
}

/** Forgets the lists read, after this client made, renamed or deleted a dashboard. */
export function forgetRecordDashboards() {
  lists.clear();
}

export class CtRecordDashboard extends DashboardPage {
  /** @type {RecordDashboardConfig | null} */
  config = null;
  /** @type {Dashboard | null} */
  dashboard = null;
  /** Whether the page is loaded and live; a move inside the record page (a redraw) keeps it. */
  started = false;
  /** Set while `reload` tears down and loads again on purpose. */
  forced = false;

  /** @override */
  get projectId() {
    return this.config?.projectId ?? null;
  }

  /** @override */
  get pageRecord() {
    return this.config?.record ?? null;
  }

  /** @override */
  get contextType() {
    return this.dashboard?.definition?.context?.type ?? null;
  }

  /** @override */
  get canEdit() {
    return Boolean(this.dashboard?.editable);
  }

  /** @override */
  pageTitle() {
    return this.dashboard?.name ?? "";
  }

  /** The record page owns the document's title. @override */
  setTitle() {}

  /** @override */
  emptyText() {
    return t("dashboard.noWidgets");
  }

  /** @override */
  connectedCallback() {
    if (this.started && !this.forced) return;
    this.started = true;
    const config = this.config;
    if (!config) return;
    render(this, h("p", { class: "ct-muted" }, t("app.loading")));
    const project = config.projectId;
    Promise.all([loadSchema(project ?? undefined), api("GET", `/dashboards/${config.id}${project !== null ? `?project=${project}` : ""}`)]).then(
      ([schema, dashboard]) => {
        if (!this.isConnected || this.config !== config) return;
        this.dashboard = dashboard;
        this.start(schema, drawable(dashboard.definition?.widgets));
      },
      (e) => this.isConnected && this.config === config && this.pageFailure(e),
    );
  }

  /** @override */
  disconnectedCallback() {
    if (this.forced) return super.disconnectedCallback();
    // render() takes the element out and puts it back in one go: stop only if it stays out.
    queueMicrotask(() => {
      if (this.isConnected || !this.started) return;
      this.started = false;
      super.disconnectedCallback();
    });
  }

  /** @override */
  reload() {
    this.forced = true;
    try {
      super.reload();
    } finally {
      this.forced = false;
    }
  }

  /** @override */
  async freshWidgets() {
    if (!this.dashboard || !this.config) return [];
    const project = this.config.projectId;
    const d = /** @type {Dashboard} */ (await api("GET", `/dashboards/${this.dashboard.id}${project !== null ? `?project=${project}` : ""}`));
    this.dashboard = d;
    return d.definition.widgets;
  }

  /** @param {Widget[]} widgets @override */
  async saveWidgets(widgets) {
    if (!this.dashboard) return;
    await api("PATCH", `/dashboards/${this.dashboard.id}`, { definition: withWidgets(this.dashboard, widgets), version: this.dashboard.version });
    if (this.isConnected) this.reload();
  }
}
