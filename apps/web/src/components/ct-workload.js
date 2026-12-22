// The workload page (ADR-0064, plan B5): people × weeks from task bids, dates and bookings, overbooked weeks in red,
// leave shaded. A click on a week lists its tasks (with days) and the person's bookings that week. Studio-wide at
// /workload, or one project's at /projects/:project/workload. The numbers come from `POST /api/workload` under the
// reader's permissions, and are read again when tasks or bookings change (ADR-0048 aggregates_stale). The grid holds
// sums only; a cell's tasks come from `POST /api/workload/cell` when it is opened (ADR-0064 amendment of 2026-12-22).

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { recordHref } from "../lib/record-paths.js";
import { choicesOf, loadSchema } from "../lib/schema.js";
import { createStaleWatch } from "../lib/stale-watch.js";
import { loadUiSettings, tasksModelOf, workloadModelOf } from "../lib/ui-settings.js";
import { addWeeks, cellLevel, groupPeople, mondayOf, rowOffsets, today, windowRange } from "../lib/workload.js";
import { iconButton } from "../ui/controls.js";
import { navigate } from "../lib/router.js";
import { openPopover } from "../ui/popover.js";

/**
 * @typedef {{ capacity: number, taskDays: number, booked: number, leave: number, load: number | null, over: boolean, count: number }} Cell
 * @typedef {{ id: number, projectId: number | null, fields: Record<string, unknown> }} BookingRecord
 * @typedef {{ week: string, cell: Cell, tasks: { id: number, name: string | null, projectId: number | null, days: number }[], more: number, bookings: BookingRecord[] }} CellDetail
 * @typedef {{ id: number, name: string, group: { type: string, id: number } | null, unscheduled: { count: number, days: number }, weeks: Cell[] }} Row
 * @typedef {{ weeks: string[], people: Row[], truncated: boolean }} Grid
 */

const WEEK_CHOICES = [4, 8, 12, 26];
/** Rows drawn above and below the view. */
const WINDOW_MARGIN = 12;

/**
 * A value of the page's address, when it has the expected form.
 * @param {string} key
 * @param {RegExp} form
 */
function readParam(key, form) {
  const v = new URLSearchParams(location.search).get(key);
  return v !== null && form.test(v) ? v : null;
}

export class CtWorkload extends HTMLElement {
  /** @type {{ project?: string }} */
  params = {};
  /** @type {import("../lib/schema.js").Schema | null} */
  schema = null;
  /** @type {import("../lib/ui-settings.js").WorkloadModel | null} */
  model = null;
  /** @type {import("../lib/ui-settings.js").TasksModel | null} */
  tasks = null;
  // The week, the number of weeks and the group are kept in the address, so they survive choosing a project.
  from = mondayOf(readParam("from", /^\d{4}-\d{2}-\d{2}$/) ?? today());
  weeks = WEEK_CHOICES.includes(Number(readParam("weeks", /^\d+$/))) ? Number(readParam("weeks", /^\d+$/)) : 8;
  /** @type {number | null} */
  group = readParam("group", /^\d+$/) ? Number(readParam("group", /^\d+$/)) : null;
  /** @type {Grid | null} */
  grid = null;
  /** @type {string | null} */
  error = null;
  loading = false;
  ticket = 0;
  /** @type {ResizeObserver | undefined} */
  resize;
  /** @type {{ id: number, name: string }[]} */
  projects = [];
  /** @type {Map<number, string>} */
  groups = new Map();
  controls = h("div", { class: "ct-workload__controls" });
  body = h("div", { class: "ct-workload__body" });
  /** Scrolling or resizing draws the rows in view, once a frame. */
  scheduleWindow = () => {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.drawWindow());
  };
  status = h("p", { class: "ct-muted ct-workload__status", role: "status" });
  /**
   * The drawn part of the grid: row tops, the head, the spacers around the drawn rows, and the rows drawn.
   * @type {{ offsets: number[], isGroup: boolean[], groupHeight: number, personHeight: number, head: HTMLElement, top: HTMLElement, rows: HTMLElement, bottom: HTMLElement, draw: (i: number) => HTMLElement, drawn: Map<number, HTMLElement>, first: number, last: number } | null}
   */
  window = null;
  frame = 0;
  /** Tasks and bookings changing read the grid again, at most once a second. */
  watches = [createStaleWatch(() => this.load()), createStaleWatch(() => this.load())];

  get projectId() {
    return this.params.project ? Number(this.params.project) : null;
  }

  connectedCallback() {
    document.title = `${t("workload.title")} · ${t("app.name")}`;
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    Promise.all([loadSchema(this.projectId), loadUiSettings()]).then(
      ([schema, ui]) => this.start(schema, ui),
      (e) => render(this, h("p", { class: "ct-form__error", role: "alert" }, t(errorMessageKey(e)))),
    );
  }

  disconnectedCallback() {
    for (const w of this.watches) w.stop();
    this.resize?.disconnect();
    cancelAnimationFrame(this.frame);
    this.ticket++;
  }

  /**
   * @param {import("../lib/schema.js").Schema} schema
   * @param {import("../lib/ui-settings.js").UiSettings} ui
   */
  async start(schema, ui) {
    if (!this.isConnected) return;
    this.schema = schema;
    this.model = workloadModelOf(ui);
    this.tasks = tasksModelOf(ui);
    const title = h("h1", { class: "ct-page-title", tabindex: "-1" }, t("workload.title"));
    if (!this.model || !this.tasks) {
      render(this, h("div", { class: "ct-workload" }, title, h("p", { class: "ct-muted" }, t("workload.off"))));
      return;
    }
    render(this, h("div", { class: "ct-workload" }, h("div", { class: "ct-workload__top" }, title, this.controls), this.status, this.body));
    this.body.addEventListener("scroll", this.scheduleWindow, { passive: true });
    this.resize = new ResizeObserver(this.scheduleWindow);
    this.resize.observe(this.body);
    // The project and group choices, read once; the grid does not wait for them.
    void this.loadChoices();
    for (const [i, type] of [this.tasks.type, this.model.bookings?.type].entries()) if (type) this.watches[i]?.set(type, [], undefined);
    this.drawControls();
    this.load();
  }

  async loadChoices() {
    const model = this.model;
    if (!model || !this.schema) return;
    const groupType = model.group ? this.schema.entityTypes.find((x) => x.key === model.person)?.fields.find((f) => f.key === model.group)?.targets?.[0] : undefined;
    const nameOf = (/** @type {{ id: number, fields: Record<string, unknown> }} */ r, /** @type {string} */ typeKey) => {
      const display = this.schema?.entityTypes.find((x) => x.key === typeKey)?.displayField;
      return String((display ? r.fields[display] : null) ?? r.fields.name ?? r.fields.code ?? `#${r.id}`);
    };
    try {
      const [projects, groups] = await Promise.all([
        api("POST", "/query", { type: "project", limit: 500 }),
        groupType ? api("POST", "/query", { type: groupType, limit: 500 }) : Promise.resolve({ records: [] }),
      ]);
      this.projects = projects.records.map((/** @type {any} */ r) => ({ id: r.id, name: nameOf(r, "project") })).sort((/** @type {any} */ a, /** @type {any} */ b) => a.name.localeCompare(b.name));
      this.groups = new Map(groups.records.map((/** @type {any} */ r) => [r.id, nameOf(r, groupType ?? "")]));
      this.drawControls();
      this.draw();
    } catch {
      // Without them the page still shows the grid, without the choices.
    }
  }

  drawControls() {
    const model = this.model;
    if (!model) return;
    const go = (/** @type {number} */ by) => {
      this.from = by === 0 ? mondayOf(today()) : addWeeks(this.from, by);
      this.drawControls();
      this.load();
    };
    render(
      this.controls,
      iconButton({ icon: "chevron-left", label: t("workload.earlier"), onclick: () => go(-Math.max(1, Math.floor(this.weeks / 2))) }),
      h("button", { type: "button", class: "ct-button", onclick: () => go(0) }, t("workload.thisWeek")),
      iconButton({ icon: "chevron-right", label: t("workload.later"), onclick: () => go(Math.max(1, Math.floor(this.weeks / 2))) }),
      h(
        "select",
        {
          class: "ct-input",
          "aria-label": t("workload.weeks"),
          onchange: (e) => {
            this.weeks = Number(/** @type {HTMLSelectElement} */ (e.target).value);
            this.load();
          },
        },
        WEEK_CHOICES.map((n) => h("option", { value: String(n), selected: n === this.weeks }, t("workload.weekCount", { count: n }))),
      ),
      h(
        "select",
        {
          class: "ct-input",
          "aria-label": t("workload.project"),
          onchange: (e) => {
            const v = /** @type {HTMLSelectElement} */ (e.target).value;
            navigate(`${v ? `/projects/${v}/workload` : "/workload"}${this.query()}`);
          },
        },
        h("option", { value: "", selected: this.projectId === null }, t("workload.allProjects")),
        this.projects.map((p) => h("option", { value: String(p.id), selected: p.id === this.projectId }, p.name)),
        // This page's project while the list is not read (or cannot be).
        this.projectId !== null && !this.projects.some((p) => p.id === this.projectId) ? h("option", { value: String(this.projectId), selected: true }, t("workload.thisProject")) : null,
      ),
      this.groups.size
        ? h(
            "select",
            {
              class: "ct-input",
              "aria-label": t("workload.group"),
              onchange: (e) => {
                const v = /** @type {HTMLSelectElement} */ (e.target).value;
                this.group = v ? Number(v) : null;
                this.load();
              },
            },
            h("option", { value: "", selected: this.group === null }, t("workload.allGroups")),
            [...this.groups].sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) => h("option", { value: String(id), selected: id === this.group }, name)),
          )
        : null,
    );
  }

  /** The page's choices as an address query. */
  query() {
    const q = new URLSearchParams({ from: this.from, weeks: String(this.weeks), ...(this.group !== null ? { group: String(this.group) } : {}) });
    return `?${q}`;
  }

  /** Reads the grid; a newer request wins over an older one still on its way. */
  load() {
    history.replaceState(history.state, "", `${location.pathname}${this.query()}`);
    const ticket = ++this.ticket;
    this.loading = true;
    this.drawStatus();
    api("POST", "/workload", {
      from: this.from,
      weeks: this.weeks,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(this.projectId !== null ? { project: this.projectId } : {}),
      ...(this.group !== null ? { group: this.group } : {}),
    }).then(
      (/** @type {Grid} */ grid) => {
        if (ticket !== this.ticket) return;
        this.grid = grid;
        this.error = null;
        this.loading = false;
        this.draw();
      },
      (e) => {
        if (ticket !== this.ticket) return;
        this.error = t(errorMessageKey(e));
        this.loading = false;
        this.draw();
      },
    );
  }

  /** Loading keeps the last grid on screen and says so; an error says it beside what was shown last. */
  drawStatus() {
    this.status.textContent = this.loading ? t("workload.loading") : this.error ? t("workload.failed", { error: this.error }) : this.grid?.truncated ? t("workload.truncated") : "";
    this.status.classList.toggle("ct-form__error", Boolean(this.error) && !this.loading);
  }

  draw() {
    this.drawStatus();
    const grid = this.grid;
    if (!grid) return;
    if (!grid.people.length) {
      this.window = null;
      render(this.body, h("p", { class: "ct-muted" }, t("workload.nobody")));
      return;
    }
    const fmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
    const thisWeek = mondayOf(today());
    const cols = `minmax(10rem, 14rem) repeat(${grid.weeks.length}, minmax(4.5rem, 1fr)) minmax(5rem, 6rem)`;
    const head = h(
      "div",
      { class: "ct-workload__row ct-workload__row--head", role: "row", "aria-rowindex": "1", style: `grid-template-columns:${cols}` },
      h("div", { class: "ct-workload__name", role: "columnheader" }, t("workload.person")),
      grid.weeks.map((w) => h("div", { class: `ct-workload__week${w === thisWeek ? " ct-workload__week--now" : ""}`, role: "columnheader" }, fmt.format(new Date(`${w}T00:00:00Z`)))),
      h("div", { class: "ct-workload__week", role: "columnheader", title: t("workload.unscheduledHint") }, t("workload.unscheduled")),
    );
    const groups = groupPeople(grid.people, (id) => this.groups.get(id) ?? `#${id}`);
    const showGroups = groups.length > 1 || (groups[0]?.id ?? null) !== null;
    /** @type {Array<{ group: string } | { person: Row }>} */
    const items = groups.flatMap((g) => [...(showGroups ? [{ group: g.name || t("workload.noGroup") }] : []), ...g.people.map((person) => ({ person }))]);
    /** @param {number} i */
    const drawItem = (i) => {
      const item = /** @type {{ group: string } | { person: Row }} */ (items[i]);
      const index = String(i + 2);
      if ("group" in item) return h("div", { class: "ct-workload__group", role: "row", "aria-rowindex": index }, item.group);
      const p = item.person;
      return h(
        "div",
        { class: "ct-workload__row", role: "row", "aria-rowindex": index, style: `grid-template-columns:${cols}` },
        h("div", { class: "ct-workload__name", role: "rowheader" }, h("a", { href: this.schema ? recordHref(this.schema, { type: this.model?.person ?? "", id: p.id }) : "#" }, p.name)),
        p.weeks.map((c, w) => this.drawCell(p, c, grid.weeks[w] ?? "")),
        h("div", { class: "ct-workload__unscheduled ct-num ct-muted", role: "gridcell" }, p.unscheduled.count ? t("workload.unscheduledCount", { count: p.unscheduled.count, days: p.unscheduled.days }) : ""),
      );
    };
    // Only the rows near the view are drawn: a whole studio's 26 weeks are 13,000 cells, too many to lay out at once.
    // A read again (live changes, choices) keeps the place the reader scrolled to.
    const scrolled = this.body.scrollTop;
    const top = h("div", { "aria-hidden": "true" });
    const rows = h("div", { class: "ct-workload__rows" });
    const bottom = h("div", { "aria-hidden": "true" });
    render(this.body, h("div", { class: "ct-workload__grid", role: "grid", "aria-label": t("workload.title"), "aria-rowcount": String(items.length + 1) }, head, top, rows, bottom));
    // Row heights come from the page's styles: one row of each kind drawn and measured (a fallback while hidden).
    const firstGroup = items.findIndex((x) => "group" in x);
    const firstPerson = items.findIndex((x) => "person" in x);
    render(rows, [firstGroup, firstPerson].filter((i) => i >= 0).map(drawItem));
    const measured = [...rows.children].map((el) => /** @type {HTMLElement} */ (el).offsetHeight);
    rows.replaceChildren();
    const groupHeight = (firstGroup >= 0 ? measured.shift() : 0) || 32;
    const personHeight = measured.shift() || 42;
    const isGroup = items.map((x) => "group" in x);
    const offsets = rowOffsets(isGroup.map((g) => (g ? groupHeight : personHeight)));
    this.window = { offsets, isGroup, groupHeight, personHeight, head, top, rows, bottom, draw: drawItem, drawn: new Map(), first: -1, last: -1 };
    bottom.style.height = `${offsets[offsets.length - 1] ?? 0}px`;
    this.body.scrollTop = scrolled;
    this.drawWindow();
  }

  /**
   * Row heights change with zoom, fonts loading late or a narrower window: measured again from the rows drawn, and the
   * row tops rebuilt when they differ, so the spacers keep matching the rows.
   * @param {NonNullable<CtWorkload["window"]>} win
   */
  remeasure(win) {
    let group = 0;
    let person = 0;
    for (const [i, el] of win.drawn) {
      if (win.isGroup[i] ? group : person) continue;
      if (win.isGroup[i]) group = el.offsetHeight;
      else person = el.offsetHeight;
      if (group && person) break;
    }
    if ((!group || group === win.groupHeight) && (!person || person === win.personHeight)) return;
    win.groupHeight = group || win.groupHeight;
    win.personHeight = person || win.personHeight;
    win.offsets = rowOffsets(win.isGroup.map((g) => (g ? win.groupHeight : win.personHeight)));
    win.first = -1;
    win.last = -1;
  }

  /**
   * Draws the rows in view and `WINDOW_MARGIN` more on each side, once the view leaves the rows drawn. Rows still in
   * range are kept as they are.
   */
  drawWindow() {
    const win = this.window;
    if (!win) return;
    this.remeasure(win);
    const view = this.body.clientHeight || window.innerHeight;
    const top = this.body.scrollTop - win.head.offsetHeight;
    const seen = windowRange(win.offsets, top, view, 0);
    if (win.last > win.first && seen.first >= win.first && seen.last <= win.last) return;
    const { first, last } = windowRange(win.offsets, top, view, WINDOW_MARGIN);
    win.first = first;
    win.last = last;
    win.top.style.height = `${win.offsets[first]}px`;
    win.bottom.style.height = `${(win.offsets[win.offsets.length - 1] ?? 0) - (win.offsets[last] ?? 0)}px`;
    // Rows still in range stay in the page untouched, so a focused cell (keyboard use) keeps its focus.
    const kept = new Map();
    for (let i = first; i < last; i++) kept.set(i, win.drawn.get(i) ?? win.draw(i));
    for (const [i, el] of win.drawn) if (!kept.has(i)) el.remove();
    let next = null;
    for (let i = last - 1; i >= first; i--) {
      const el = kept.get(i);
      if (el.parentNode !== win.rows) win.rows.insertBefore(el, next);
      next = el;
    }
    win.drawn = kept;
  }

  /**
   * @param {Row} person
   * @param {Cell} cell
   * @param {string} week
   */
  drawCell(person, cell, week) {
    const level = cellLevel(cell);
    const pct = cell.load === null ? "∞" : `${Math.round(cell.load * 100)}%`;
    const title = t("workload.cellHint", { tasks: cell.taskDays, booked: cell.booked, leave: cell.leave, capacity: cell.capacity });
    const fill = cell.load === null ? 100 : Math.min(100, Math.round((cell.load / 1.5) * 100));
    return h(
      "button",
      {
        type: "button",
        class: `ct-workload__cell ct-workload__cell--${level}${cell.leave > 0 ? " ct-workload__cell--leave" : ""}`,
        role: "gridcell",
        title,
        "aria-label": `${person.name}, ${week}: ${pct}. ${title}`,
        onclick: (e) => this.openCell(/** @type {HTMLElement} */ (e.currentTarget), person, cell, week),
      },
      h("span", { class: "ct-workload__bar", style: `height:${fill}%` }),
      level === "empty" && cell.leave === 0 ? "" : h("span", { class: "ct-workload__pct ct-num" }, cell.leave >= 5 ? t("workload.onLeave") : pct),
    );
  }

  /**
   * The tasks behind a week and the person's bookings in it, read when the cell is opened: the grid holds sums only.
   * The popover says "Loading…" meanwhile, and a failed read says so with Try again.
   * @param {HTMLElement} anchor
   * @param {Row} person
   * @param {Cell} cell
   * @param {string} week
   */
  openCell(anchor, person, cell, week) {
    const schema = this.schema;
    const model = this.model;
    const tm = this.tasks;
    if (!schema || !model || !tm) return;
    const fmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
    const title = h("h3", { class: "ct-workload__detail-title" }, t("workload.detailTitle", { person: person.name, week: fmt.format(new Date(`${week}T00:00:00Z`)) }));
    const box = h("div", { class: "ct-workload__detail", "aria-busy": "true" });
    // The sums are known from the grid; the lists below them are read now.
    const sums = (/** @type {Cell} */ c) => h("p", { class: "ct-muted" }, t("workload.cellHint", { tasks: c.taskDays, booked: c.booked, leave: c.leave, capacity: c.capacity }));
    const pop = openPopover({ anchor, content: box });
    if (!pop) return;
    const read = () => {
      render(box, title, sums(cell), h("p", { class: "ct-muted", role: "status" }, t("workload.cellLoading")));
      box.setAttribute("aria-busy", "true");
      api("POST", "/workload/cell", {
        week,
        person: person.id,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(this.projectId !== null ? { project: this.projectId } : {}),
      }).then(
        (/** @type {CellDetail} */ detail) => {
          box.removeAttribute("aria-busy");
          if (box.isConnected) render(box, title, sums(detail.cell), this.drawDetail(detail));
        },
        (e) => {
          box.removeAttribute("aria-busy");
          if (!box.isConnected) return;
          render(
            box,
            title,
            sums(cell),
            h("p", { class: "ct-form__error", role: "alert" }, t("workload.cellFailed", { error: t(errorMessageKey(e)) })),
            h("button", { type: "button", class: "ct-button", onclick: read }, t("workload.retry")),
          );
        },
      );
    };
    read();
  }

  /**
   * A cell's tasks and bookings, as read.
   * @param {CellDetail} detail
   */
  drawDetail(detail) {
    const schema = this.schema;
    const model = this.model;
    const tm = this.tasks;
    if (!schema || !model || !tm) return null;
    const b = model.bookings;
    // A booking's kind by its label in the schema.
    const kindField = b?.kind ? schema.entityTypes.find((x) => x.key === b.type)?.fields.find((f) => f.key === b.kind) : undefined;
    const kindLabel = (/** @type {BookingRecord} */ r) => {
      const v = kindField ? r.fields[kindField.key] : null;
      if (!kindField || v === null || v === undefined) return "";
      return choicesOf(schema, kindField).find((c) => c.key === v)?.label ?? String(v);
    };
    return h(
      "div",
      {},
      detail.tasks.length
        ? h(
            "ul",
            { class: "ct-workload__list" },
            detail.tasks.map((x) =>
              h(
                "li",
                {},
                h("a", { href: recordHref(schema, { type: tm.type, id: x.id }, x.projectId ?? this.projectId) }, x.name ?? `#${x.id}`),
                h("span", { class: "ct-num ct-muted" }, t("workload.days", { days: x.days })),
              ),
            ),
          )
        : h("p", { class: "ct-muted" }, t("workload.noTasks")),
      detail.more > 0 ? h("p", { class: "ct-muted" }, t("workload.moreTasks", { count: detail.more })) : null,
      detail.bookings.length && b
        ? [
            h("h4", { class: "ct-workload__detail-sub" }, t("workload.bookings")),
            h(
              "ul",
              { class: "ct-workload__list" },
              detail.bookings.map((r) =>
                h(
                  "li",
                  {},
                  h("a", { href: recordHref(schema, { type: b.type, id: r.id }) }, t("workload.bookingLine", { kind: kindLabel(r), from: String(r.fields[b.from] ?? ""), to: String(r.fields[b.to] ?? "") })),
                  b.percent && r.fields[b.percent] !== null && r.fields[b.percent] !== undefined ? h("span", { class: "ct-num ct-muted" }, `${r.fields[b.percent]}%`) : null,
                ),
              ),
            ),
          ]
        : null,
    );
  }
}
