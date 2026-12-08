// My Tasks (ADR-0034): the signed-in person's tasks across projects, live, with the chosen task beside them.

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { viewFilter } from "../lib/grid-state.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { CHANGE_EVENT } from "../lib/live-view.js";
import { myTasksFilter, tasksOf } from "../lib/pipeline.js";
import { recordHref } from "../lib/record-paths.js";
import { readPersonal, writePersonal } from "../lib/personal-storage.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";
import { views } from "../lib/views.js";
import { chip, iconButton } from "../ui/controls.js";
import { fieldText } from "../ui/fields.js";
import { openSheet } from "../ui/sheet.js";
import { splitResizer } from "../ui/split.js";
import { showError } from "../ui/toast.js";
import { activeFilterCount, filterButtonMenu, listKeys, openFacets } from "./entity/facets.js";
import { RecordList } from "./entity/record-list.js";
import { createRecordView } from "./entity/record-view.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("./entity/record-view.js").CtRecordView} CtRecordView
 */

const PHONE = "(max-width: 40rem)";
const WIDTH_KEY = "coreline-my-tasks-width";

export class CtMyTasks extends HTMLElement {
  /** @type {Schema | null} */
  schema = null;
  /** @type {ReturnType<typeof tasksOf>} */
  tasks = null;
  /** @type {import("../lib/live-view.js").LiveView | null} */
  view = null;
  /** @type {(() => void) | null} */
  stop = null;
  /** @type {number | null} */
  chosen = null;
  /** @type {import("../lib/grid-state.js").GridState} */
  state = { q: "", filter: null, sort: [] };
  /** @type {CtRecordView | null} */
  detail = null;
  /** @type {RecordList | null} */
  list = null;
  head = h("div", { class: "ct-split-list__head" });
  frame = 0;
  phone = matchMedia(PHONE);
  onChange = () => this.schedule();

  connectedCallback() {
    document.title = `${t("nav.myTasks")} · ${t("app.name")}`;
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    loadSchema().then(
      (schema) => this.start(schema),
      (e) => render(this, h("p", { class: "ct-form__error", role: "alert" }, t(errorMessageKey(e)))),
    );
  }

  disconnectedCallback() {
    this.releaseView();
    links.removeEventListener(NAMES_EVENT, this.onChange);
    cancelAnimationFrame(this.frame);
  }

  /** @param {Schema} schema */
  start(schema) {
    if (!this.isConnected) return;
    this.schema = schema;
    links.setTypes(schema.entityTypes);
    this.tasks = tasksOf(schema);
    if (!this.tasks) {
      render(this, h("p", { class: "ct-page__loading ct-muted" }, t("myTasks.unavailable")));
      return;
    }
    if (!currentUser()?.person) {
      render(this, h("p", { class: "ct-page__loading ct-muted" }, t("myTasks.noPerson")));
      return;
    }
    const list = new RecordList({
      count: () => this.view?.ids.length ?? 0,
      idAt: (i) => /** @type {number} */ (this.view?.ids[i]),
      isActive: (id) => this.chosen === id,
      ready: () => Boolean(this.view?.ready),
      drawn: (first, last) => void this.view?.ensure(first, last + 100).catch((e) => showError(t(errorMessageKey(e)))),
      draw: (id) => this.drawRow(id),
      onClick: (id) => this.choose(id),
      keepsScroll: true,
    });
    this.list = list;
    let width = 340;
    width = Number(readPersonal(WIDTH_KEY)) || width;
    const pane = h("div", { class: "ct-split-list__pane" }, this.head, list.el);
    pane.style.width = this.phone.matches ? "100%" : `${width}px`;
    if (this.phone.matches) render(this, h("div", { class: "ct-split-list" }, pane));
    else {
      this.detail = createRecordView();
      this.detail.classList.add("ct-page__detail");
      this.detail.clear();
      render(
        this,
        h(
          "div",
          { class: "ct-split-list" },
          pane,
          splitResizer({
            label: t("grid.resizePanel"),
            get: () => width,
            set: (w) => {
              width = w;
              pane.style.width = `${w}px`;
            },
            done: () => writePersonal(WIDTH_KEY, String(width)),
            min: 260,
            max: 620,
          }),
          this.detail,
        ),
      );
    }
    links.addEventListener(NAMES_EVENT, this.onChange);
    this.subscribe();
  }

  /** Stops drawing the current view and hands it back to the view cache (ADR-0046). */
  releaseView() {
    this.view?.removeEventListener(CHANGE_EVENT, this.onChange);
    this.stop?.();
    this.stop = null;
  }

  subscribe() {
    const tasks = /** @type {NonNullable<ReturnType<typeof tasksOf>>} */ (this.tasks);
    this.releaseView();
    const key = tasks.type.key;
    const filter = viewFilter(this.state, null, myTasksFilter(), this.tasks ? listKeys(/** @type {Schema} */ (this.schema), this.tasks.type) : undefined);
    const { view, release } = views.open(
      { type: key, ...(filter ? { filter } : {}), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
      { fetchRecords: async (ids) => (await api("POST", "/query", { type: key, filter: { field: "id", op: "in", value: ids }, limit: ids.length })).records },
    );
    view.addEventListener(CHANGE_EVENT, this.onChange);
    this.view = view;
    this.stop = release;
    this.schedule();
  }

  /** @param {number} id */
  choose(id) {
    const tasks = /** @type {NonNullable<ReturnType<typeof tasksOf>>} */ (this.tasks);
    this.chosen = id;
    const record = this.view?.records.get(id);
    const props = { schema: /** @type {Schema} */ (this.schema), type: tasks.type, id, projectId: record?.projectId ?? null };
    if (this.detail) this.detail.setRecord(props);
    else {
      const content = createRecordView();
      content.setRecord(props);
      openSheet({ content, label: tasks.type.label });
    }
    this.schedule();
  }

  schedule() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      this.drawHead();
      this.list?.win.draw();
      const first = this.view?.ids[0];
      if (this.chosen === null && first !== undefined && this.view?.records.has(first) && this.detail) this.choose(first);
    });
  }

  drawHead() {
    const tasks = this.tasks;
    if (!tasks) return;
    const filters = activeFilterCount(this.state);
    const filterButton = iconButton({
      icon: "filter",
      label: t("grid.filter"),
      text: filters ? t("grid.filterCount", { count: filters }) : t("grid.filter"),
      active: filters > 0,
      haspopup: true,
      class: "ct-tool--text",
      onclick: (e) =>
        openFacets({
          anchor: /** @type {HTMLElement} */ (e.currentTarget),
          schema: /** @type {Schema} */ (this.schema),
          type: tasks.type,
          projectId: null,
          extra: myTasksFilter(),
          state: () => this.state,
          update: (state) => {
            this.state = state;
            this.list?.keeper?.cancel();
            this.subscribe();
          },
        }),
    });
    filterButtonMenu(filterButton, {
      schema: /** @type {Schema} */ (this.schema),
      type: tasks.type,
      state: () => this.state,
      update: (state) => {
        this.state = state;
        this.list?.keeper?.cancel();
        this.subscribe();
        this.drawHead();
      },
    });
    render(
      this.head,
      h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, t("myTasks.title", { count: this.view?.ids.length ?? 0 })),
      filterButton,
    );
  }

  /** @param {number} id */
  drawRow(id) {
    const tasks = /** @type {NonNullable<ReturnType<typeof tasksOf>>} */ (this.tasks);
    const schema = /** @type {Schema} */ (this.schema);
    const r = this.view?.records.get(id);
    if (!r) return [h("span", { class: "ct-table__placeholder" })];
    const type = tasks.type;
    const display = type.displayField ? type.fields.find((f) => f.key === type.displayField) : undefined;
    const status = tasks.statuses.find((c) => c.key === r.fields[tasks.status.key]);
    const due = tasks.due;
    const entity = tasks.entity ? r.fields[tasks.entity.key] : null;
    const project = r.projectId;
    return [
      h(
        "div",
        { class: "ct-record-row__top" },
        h("a", { class: "ct-table__title", href: recordHref(schema, { type: type.key, id }, project) }, display ? fieldText(schema, display, r.fields[display.key]) || `#${id}` : `#${id}`),
        status ? chip({ label: status.label ?? status.key, color: status.color, small: true }) : null,
      ),
      h(
        "p",
        { class: "ct-record-row__text" },
        entity ? h("a", { class: "ct-link", href: recordHref(schema, entity, project) }, links.name(entity) ?? "…") : null,
        due && r.fields[due.key] ? h("span", { class: "ct-muted" }, ` · ${t("myTasks.due", { date: fieldText(schema, due, r.fields[due.key]) })}`) : null,
      ),
    ];
  }
}
