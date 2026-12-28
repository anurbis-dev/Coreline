// The Gantt panel of the tasks page (plan B4, ADR-0059), docked on the right like the inspector. Its rows are the
// grid's rows, in the grid's order and grouping (the Filters panel and the sort apply), drawn with the table's row
// height and scrolled with it. A bar is a task's start to its end; dragging it moves the task, dragging an end
// resizes it (`POST /api/tasks/schedule`, optionally moving the tasks that wait for it, one transaction with undo).
// Dragging from the dot at a bar's end to another bar makes that task wait for this one (the dependency field of
// `tasks.model`); a bar's menu removes a dependency. Arrows show dependencies: between rows drawn, to the edge toward
// a task in a row above or below, and as a short dashed stub to a task not on the page. A bar that starts before what
// it waits for ends is marked. A focused bar moves with the arrow keys (Shift: its end, Alt: its start), saved once
// the keys rest. A split task (ADR-0071) is drawn as its segments joined by a line across each pause: dragging a
// segment moves it alone, dragging the line moves the whole task; Alt+click or the menu splits it at a day, and the
// menu joins the parts around a pause. Dragging across the empty part of a row opens the create dialog for a new task
// on the days dragged, with the row's link and group fields filled in (ADR-0071). Bars are selected as the table's
// rows: Ctrl/Cmd+click toggles one, Shift+click adds the rows between, and Shift+dragging over empty space (or a drag
// from a group band) draws a marquee over the bars to select. Dragging a selected bar moves or resizes every selected
// bar by the same days, saved as one call with one undo (ADR-0071). A milestone (ADR-0075) is a diamond on its day that
// a drag moves; a task whose link to or from a milestone does not hold is flagged, and the menus make, unmake and create
// milestones. The critical path (ADR-0075) is read from the server on request and highlighted on the bars and arrows.
// A baseline (ADR-0082), a saved copy of the plan's dates, is drawn as a thin bar under each live bar, with the
// variance in the tooltip; the "Baseline" menu picks, saves and deletes them.

import { locale, t } from "../../i18n/index.js";
import { api, ApiError } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { canCreateHere, formFields } from "../../lib/create-form.js";
import { openCreateRecord } from "./create-record.js";
import { barEdges, barOf, dayOf, defaultRange, dragDates, drawnTaskFields, farLinks, ganttTip, groupDrag, isMilestone, linkLate, linkPath, linksOf, marqueeHits, missedMilestones, partAt, splitDatesOf, summaryBar, summaryOf, tapShowsTip, tipPlace, todayDay, upstreamOf, valueOf, workdayDrag, workdaysOn } from "../../lib/gantt.js";
import { holidayName, isWorkday, NO_HOLIDAYS } from "/shared/calendar.ts";
import { joinPause, LINK_KINDS, MAX_MOVES, moveSegment, splitAt, withTerm } from "/shared/schedule.ts";
import { linkTermLabel } from "../../lib/format.js";
import { baselineBar, baselineMatches, baselineVariance, idsToRead } from "../../lib/baseline.js";
import { baselineChoices } from "../../lib/page-config.js";
import { confirmAction, FormError, openForm } from "../../lib/form.js";
import { NAMES_EVENT, links } from "../../lib/links.js";
import { saveField } from "../../lib/save.js";
import { choicesOf } from "../../lib/schema.js";
import { fieldText } from "../../ui/fields.js";
import { iconButton } from "../../ui/controls.js";
import { openMenu } from "../../ui/popover.js";
import { showError, showMessage, showUndo } from "../../ui/toast.js";
import { Windowed } from "./windowed.js";

/**
 * @typedef {import("../ct-grid.js").CtGrid} Page
 * @typedef {import("../../lib/gantt.js").GanttModel} GanttModel
 * @typedef {import("../../lib/gantt.js").Bar} Bar
 * @typedef {import("../../lib/live-view.js").RecordData} RecordData
 * @typedef {import("../../lib/gantt.js").ScheduleDates} ScheduleDates
 */

const SVG = "http://www.w3.org/2000/svg";
/** Day widths, in pixels, from the widest zoom out to the closest zoom in. */
export const ZOOMS = [4, 8, 16, 28, 44];
/** A drag shorter than this many pixels is a click. */
const CLICK = 4;
/** Arrow key moves are saved once the keys rest this long. */
const NUDGE_REST = 600;
/** A bar's tooltip shows after the mouse rests on it this long (ADR-0071). */
const TIP_DELAY = 450;
/** Where a tapped bar's tooltip is a sheet across the screen: a phone, upright (narrow) or on its side (short). */
const SHEET = "(max-width: 40rem), (max-height: 32rem)";
/** A milestone's diamond, in pixels (ADR-0075). */
const DIAMOND = 14;
/** The critical path is read again this long after the loaded tasks last changed (ADR-0075). */
const CRITICAL_REST = 800;
/** A wait for the critical path shorter than this shows no "Finding…" (docs/ui-states.md rule 9). */
const CRITICAL_QUIET = 300;
let tipIds = 0;

export class GanttPane {
  el = h("aside", { class: "ct-gantt", "aria-label": t("gantt.title") });
  bar = h("div", { class: "ct-gantt__bar" });
  head = h("div", { class: "ct-gantt__head", "aria-hidden": "true" });
  /** Tasks being saved, with the dates they are drawn at meanwhile. @type {Map<number, ScheduleDates>} */
  pending = new Map();
  range = defaultRange(todayDay());
  /** The zoom and range the scale was last drawn for. */
  headKey = "";
  /** @type {import("/shared/calendar.ts").HolidaySet | null} the holidays the scale was drawn with */
  headHolidays = null;
  /** Whether the timeline was scrolled to today, which waits for the pane's width. */
  placed = false;
  /**
   * A bar moved with the arrow keys and not saved yet: drawn at its new dates until the keys rest.
   * @type {{ id: number, mode: import("../../lib/gantt.js").DragMode, days: number, timer: ReturnType<typeof setTimeout> } | null}
   */
  nudge = null;
  /** The bar moved with the keys, which keeps the focus through redraws. @type {number | null} */
  focusTask = null;
  /**
   * The page's rows by task, and the tasks waiting for each task: built when first needed after a redraw of the data
   * (`draw`), and reused by the scroll frames, which draw only other rows.
   * Also each task's bar as drawn (with dates being saved) and each group's summary (ADR-0075), by group path.
   * @type {{ rows: Map<number, number> | null, dependents: Map<number, number[]> | null, bars: Map<number, Bar | null> | null, summaries: Map<string, import("../../lib/gantt.js").Summary | null> }}
   */
  index = { rows: null, dependents: null, bars: null, summaries: new Map() };
  /** The bars' tooltip (ADR-0071): one element, reused for every bar. */
  tip = h("div", { class: "ct-gantt__tip", role: "tooltip", id: `ct-gantt-tip-${++tipIds}`, hidden: true });
  /** The bars' key hint, described along with the tooltip while it shows (`aria-describedby` hides `aria-description`). */
  keyHint = h("span", { id: `ct-gantt-keys-${tipIds}`, hidden: true });
  /**
   * The tooltip's bar and where it shows: at the mouse (`x`, `y`, the day under it), under the focused bar, or under
   * the tapped bar (`touch`: at the tapped point, as a bottom sheet on a phone); `key` is what it was drawn from, so a
   * move over the same part only moves it; `size` its last measured size.
   * @type {{ id: number, by: "mouse" | "focus" | "touch", x: number, y: number, day: number | null, key: string, size: { w: number, h: number } | null, timer: ReturnType<typeof setTimeout> | null } | null}
   */
  tipAt = null;
  /**
   * The last press on the rows: its pointer, when and where it started, and whether it opened the bar's menu (a long
   * press is not a tap). Another finger pressing meanwhile replaces it, so the first one's release is not a tap.
   */
  press = { id: -1, at: 0, x: 0, y: 0, menu: false };
  /**
   * A tap tooltip closes on the next press outside it (the sheet scrolls), a scroll of anything holding its bar (the
   * Gantt, the page; not a panel beside it that a redraw scrolled back), or a resize.
   * @param {Event} e
   */
  onTapAway = (e) => {
    const target = e.target;
    if (e.type === "pointerdown" && target instanceof Node && this.tip.contains(target)) return;
    if (e.type === "scroll" && target instanceof Element && !target.contains(this.tipBar())) return;
    this.hideTip();
  };
  /**
   * The critical path as last read (ADR-0075): critical tasks with their slack, critical links as "from>to", the plan's
   * finish, and how many dated tasks were taken. Kept while it is read again, so nothing flickers.
   * @type {{ slack: Map<number, number>, links: Set<string>, finish: string | null, unit: "workdays" | "days", considered: number } | null}
   */
  critical = null;
  /** Reading it: `loading` shows after a moment; `error` until the next read. @type {"idle" | "loading" | "error"} */
  criticalState = "idle";
  /** What the loaded tasks were when it was last asked for, so it is read again only when they change. */
  criticalKey = "";
  /** @type {ReturnType<typeof setTimeout> | null} */
  criticalTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  criticalQuiet = null;
  /** Each read's number: an answer to an older read is dropped. */
  criticalRead = 0;
  status = h("span", { class: "ct-gantt__status", role: "status" });
  /** The baseline's state, beside the critical path's (ADR-0082). */
  baseStatus = h("span", { class: "ct-gantt__status ct-gantt__status--baseline", role: "status" });
  /**
   * The baseline drawn (ADR-0082): its id and server record once read, its tasks' dates read so far (null: the task is
   * not in it), and the reading state: `loading` shows after a moment; `error` until retried; `gone` (deleted),
   * `other` (taken on other date fields) and `hidden` (on fields the reader may not see) until another choice. A
   * baseline never changes, so dates once read are kept until the choice changes.
   * @type {{ id: number | null, meta: import("../../lib/baseline.js").Baseline | null, dates: Map<number, import("../../lib/baseline.js").BaselineDates | null>,
   *   state: "idle" | "loading" | "error" | "gone" | "other" | "hidden", busy: boolean, timer: ReturnType<typeof setTimeout> | null, quiet: ReturnType<typeof setTimeout> | null, read: number }}
   */
  base = { id: null, meta: null, dates: new Map(), state: "idle", busy: false, timer: null, quiet: null, read: 0 };
  onNames = () => {
    if (this.tipAt && !this.tip.hidden) this.drawTip(true);
  };

  /**
   * @param {Page} page
   * @param {GanttModel} gm
   */
  constructor(page, gm) {
    this.page = page;
    this.gm = gm;
    this.win = new Windowed({
      count: () => page.rowCount(),
      height: () => this.rowHeight(),
      draw: (first, last) => this.drawRows(first, last),
      paused: () => page.editing,
    });
    this.win.headHeight = () => this.head.offsetHeight;
    this.win.scroller.classList.add("ct-gantt__scroller");
    this.win.scroller.prepend(this.head);
    this.svg = document.createElementNS(SVG, "svg");
    this.svg.classList.add("ct-gantt__arrows");
    this.svg.setAttribute("aria-hidden", "true");
    this.win.rows.append(this.svg);
    this.keyHint.textContent = this.canSplit() ? `${t("gantt.keyHint")} ${t("gantt.splitHint")}` : t("gantt.keyHint");
    this.el.append(this.bar, this.win.scroller, h("div", { class: "ct-gantt__statuses" }, this.status, this.baseStatus), this.tip, this.keyHint);
    this.win.scroller.addEventListener("scroll", () => {
      this.hideTip();
      this.followTable();
    }, { passive: true });
    this.win.rows.addEventListener("pointermove", (e) => this.onTipPointer(e));
    // A touch "leaves" when the finger lifts: only the mouse's tooltip goes with it.
    this.win.rows.addEventListener("pointerleave", () => {
      if (this.tipAt?.by === "mouse") this.hideTip();
    });
    this.win.rows.addEventListener("focusin", (e) => this.onTipFocus(e));
    this.win.rows.addEventListener("focusout", () => {
      if (this.tipAt?.by === "focus") this.hideTip();
    });
    links.addEventListener(NAMES_EVENT, this.onNames);
    this.win.rows.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    this.win.rows.addEventListener("contextmenu", (e) => this.onContextMenu(e));
    // A click or tap on a link's arrow opens its menu (ADR-0075); a right click or long press does too (onContextMenu).
    this.win.rows.addEventListener("click", (e) => {
      const hit = /** @type {Element} */ (e.target).closest("[data-link-task]");
      if (hit) this.openLinkMenu(/** @type {SVGElement} */ (hit), e);
    });
    this.win.rows.addEventListener("keydown", (e) => this.onKeyDown(e));
    this.drawBar();
  }

  /** Whether the reader may split and join tasks: the pauses field is there and theirs to edit (ADR-0071). */
  canSplit() {
    return this.gm.pauses !== null && this.gm.pauses.editable !== false;
  }

  /** The table's row height, so rows line up. */
  rowHeight() {
    return this.page.table?.rowHeight() ?? 32;
  }

  dayWidth() {
    return this.page.config?.ganttDay ?? 16;
  }

  /** Whether moves count working days (ADR-0071): the page's toggle, with date start and end. */
  workdays() {
    return workdaysOn(this.gm, this.page.config?.ganttWorkdays !== false);
  }

  /**
   * The days a pointer drag of `days` calendar days moves a bar by: working days counted from the edge dragged when
   * the pane counts them, else the days themselves.
   * @param {Bar} bar
   * @param {import("../../lib/gantt.js").DragMode} mode
   * @param {number} days
   */
  dragDays(bar, mode, days) {
    return this.workdays() ? workdayDrag(bar, mode, days, this.holidays()) : days;
  }

  /** @param {number} day */
  x(day) {
    return (day - this.range.from) * this.dayWidth();
  }

  /**
   * Scrolls with the table: the table's scroll sets this pane's, and this pane's the table's. A scroll that already
   * matches is not written back, so the two never echo each other.
   */
  syncFrom() {
    const table = this.page.table?.el;
    if (table && Math.abs(this.win.scroller.scrollTop - table.scrollTop) >= 1) this.win.scroller.scrollTop = table.scrollTop;
  }

  followTable() {
    const table = this.page.table?.el;
    if (table && Math.abs(table.scrollTop - this.win.scroller.scrollTop) >= 1) table.scrollTop = this.win.scroller.scrollTop;
  }

  /** As much scroll room below the rows as the table has (its summary row, its scrollbar), so the last rows line up. */
  matchHeight() {
    const table = this.page.table?.el;
    if (!table) return;
    const spacer = this.win.spacer;
    const current = parseFloat(spacer.style.marginBottom) || 0;
    const diff = table.scrollHeight - table.clientHeight - (this.win.scroller.scrollHeight - this.win.scroller.clientHeight);
    const next = Math.max(0, current + diff);
    if (Math.abs(next - current) >= 1) spacer.style.marginBottom = `${next}px`;
  }

  /** Widens the timeline to the bars of the loaded tasks, keeping the days in view where they are. */
  fitRange() {
    const records = this.page.view?.records;
    if (!records) return;
    /** @type {Bar[]} */
    const bars = [];
    for (const r of records.values()) {
      const b = barOf(r.fields, this.gm);
      if (b) bars.push(b);
    }
    const next = defaultRange(todayDay(), bars);
    if (next.from === this.range.from && next.to === this.range.to) return;
    const shift = (this.range.from - next.from) * this.dayWidth();
    this.range = next;
    if (this.placed) this.win.scroller.scrollLeft += shift;
  }

  /** The pane's own bar: zoom, today, whether waiting tasks move too, close. */
  drawBar() {
    const config = this.page.config;
    if (!config) return;
    const zoom = ZOOMS.indexOf(this.dayWidth());
    render(
      this.bar,
      h("span", { class: "ct-gantt__title", title: `${t("gantt.drawHint")} ${t("gantt.selectHint")}` }, t("gantt.title")),
      iconButton({ icon: "minus", label: t("gantt.zoomOut"), onclick: () => this.setZoom(Math.max(0, zoom - 1)) }),
      iconButton({ icon: "plus", label: t("gantt.zoomIn"), onclick: () => this.setZoom(Math.min(ZOOMS.length - 1, zoom + 1)) }),
      h("button", { type: "button", class: "ct-button ct-gantt__today", onclick: () => this.scrollToDay(todayDay()) }, t("gantt.today")),
      this.gm.dependencies
        ? h(
            "label",
            { class: "ct-gantt__shift", title: t("gantt.shiftHint") },
            h("span", { class: "ct-gantt__shift-label" }, t("gantt.shift")),
            // Waiting tasks: stay, keep their gaps, or are pushed only as far as their links need (ADR-0075).
            h(
              "select",
              {
                class: "ct-input ct-input--small",
                onchange: (e) => {
                  const v = /** @type {HTMLSelectElement} */ (e.target).value;
                  config.ganttShift = v === "push" ? "push" : v === "keep";
                  this.page.saveConfig();
                },
              },
              ...[
                ["none", t("gantt.shiftNone")],
                ["keep", t("gantt.shiftKeep")],
                ["push", t("gantt.shiftPush")],
              ].map(([value, label]) => h("option", { value, selected: (config.ganttShift === "push" ? "push" : config.ganttShift ? "keep" : "none") === value }, label)),
            ),
          )
        : null,
      workdaysOn(this.gm, true)
        ? h(
            "label",
            { class: "ct-check ct-gantt__shift", title: t("gantt.workdaysHint") },
            h("input", {
              type: "checkbox",
              checked: config.ganttWorkdays,
              onchange: (e) => {
                config.ganttWorkdays = /** @type {HTMLInputElement} */ (e.target).checked;
                this.page.saveConfig();
                this.draw();
              },
            }),
            t("gantt.workdays"),
          )
        : null,
      this.gm.dependencies
        ? h(
            "button",
            {
              type: "button",
              class: `ct-button ct-gantt__critical-toggle${config.ganttCritical ? " ct-button--active" : ""}`,
              "aria-pressed": config.ganttCritical ? "true" : "false",
              title: t("gantt.criticalHint"),
              onclick: () => this.setCritical(!config.ganttCritical),
            },
            t("gantt.critical"),
          )
        : null,
      // Baselines (ADR-0082): pick one to draw under the bars, save the plan as one, delete one.
      h(
        "button",
        {
          type: "button",
          class: "ct-button ct-gantt__baseline-menu",
          "aria-haspopup": "menu",
          "aria-pressed": this.chosenBaseline() !== null ? "true" : "false",
          title: t("gantt.baselineHint"),
          onclick: (/** @type {Event} */ e) => void this.openBaselineMenu(/** @type {HTMLButtonElement} */ (e.currentTarget)),
        },
        this.base.meta && this.base.meta.id === this.chosenBaseline() ? t("gantt.baselineNamed", { name: this.base.meta.name }) : t("gantt.baseline"),
      ),
      h("span", { class: "ct-gantt__spacer" }),
      iconButton({ icon: "x", label: t("gantt.close"), onclick: () => this.page.setGantt(false) }),
    );
    this.drawStatus();
    this.drawBaseStatus();
  }

  /** @param {number} index */
  setZoom(index) {
    const config = this.page.config;
    const w = ZOOMS[index];
    if (!config || w === undefined || w === this.dayWidth()) return;
    // The day in the middle stays in the middle.
    const middle = this.range.from + (this.win.scroller.scrollLeft + this.win.scroller.clientWidth / 2) / this.dayWidth();
    config.ganttDay = w;
    this.page.saveConfig();
    this.drawBar();
    this.draw();
    this.win.scroller.scrollLeft = Math.max(0, this.x(middle) - this.win.scroller.clientWidth / 2);
  }

  /**
   * Turns the critical path's highlight on or off (ADR-0075).
   * @param {boolean} on
   */
  setCritical(on) {
    const config = this.page.config;
    if (!config) return;
    config.ganttCritical = on;
    this.page.saveConfig();
    if (!on) {
      this.critical = null;
      this.criticalKey = "";
      this.criticalState = "idle";
      this.criticalRead++;
      if (this.criticalTimer) clearTimeout(this.criticalTimer);
      if (this.criticalQuiet) clearTimeout(this.criticalQuiet);
      this.criticalTimer = this.criticalQuiet = null;
    }
    this.drawBar();
    this.draw();
  }

  /**
   * Asks for the critical path again once the loaded tasks rest after a change (the first time at once). Its key is
   * the loaded tasks' ids and versions: a change of a task's dates or links arrives as a new version.
   */
  followCritical() {
    if (!this.page.config?.ganttCritical || !this.gm.dependencies) return;
    const records = this.page.view?.records;
    if (!records || !this.page.view?.ready) return;
    let sum = 0;
    for (const r of records.values()) sum = (sum + r.id * 31 + r.version * 1_000_003) % 2_147_483_647;
    const key = `${records.size}:${sum}`;
    if (key === this.criticalKey) return;
    const first = this.criticalKey === "";
    this.criticalKey = key;
    if (this.criticalTimer) clearTimeout(this.criticalTimer);
    this.criticalTimer = setTimeout(() => void this.readCritical(), first ? 0 : CRITICAL_REST);
  }

  async readCritical() {
    this.criticalTimer = null;
    const read = ++this.criticalRead;
    // "Finding…" only for a wait long enough to see, and only when there is no answer to keep showing meanwhile.
    if (this.criticalQuiet) clearTimeout(this.criticalQuiet);
    this.criticalQuiet = setTimeout(() => {
      if (read !== this.criticalRead) return;
      this.criticalState = "loading";
      this.drawStatus();
    }, CRITICAL_QUIET);
    // The project only for a project-scoped task type: the server refuses it for one that is not.
    const project = this.page.type?.projectScoped ? this.page.projectId : null;
    try {
      const res = /** @type {{ finish: string | null, tasks: number[], slack: number[], links: { from: number, to: number }[], unit: "workdays" | "days", considered: number }} */ (
        await api("GET", `/tasks/critical-path${project !== null && project !== undefined ? `?project=${project}` : ""}`)
      );
      if (read !== this.criticalRead) return;
      this.critical = {
        slack: new Map(res.tasks.map((id, i) => [id, res.slack[i] ?? 0])),
        links: new Set(res.links.map((l) => `${l.from}>${l.to}`)),
        finish: res.finish,
        unit: res.unit,
        considered: res.considered,
      };
      this.criticalState = "idle";
    } catch (err) {
      if (read !== this.criticalRead) return;
      console.warn("critical path refused", err);
      this.criticalState = "error";
    } finally {
      if (read === this.criticalRead && this.criticalQuiet) {
        clearTimeout(this.criticalQuiet);
        this.criticalQuiet = null;
      }
    }
    this.drawStatus();
    this.win.draw();
    if (this.tipAt && !this.tip.hidden) this.drawTip(true);
  }

  /** The critical path's state beside its toggle: finding, what it found, or that it failed with a way to retry. */
  drawStatus() {
    const cp = this.critical;
    if (!this.page.config?.ganttCritical) {
      render(this.status);
      return;
    }
    if (this.criticalState === "error") {
      render(
        this.status,
        h("span", { class: "ct-gantt__status-error" }, t("gantt.criticalFailed")),
        h("button", { type: "button", class: "ct-button ct-button--small", onclick: () => void this.readCritical() }, t("gantt.retry")),
      );
      return;
    }
    if (!cp) {
      render(this.status, this.criticalState === "loading" ? t("gantt.criticalLoading") : "");
      return;
    }
    if (!cp.slack.size) {
      render(this.status, t(cp.considered ? "gantt.criticalNone" : "gantt.criticalNoDates"));
      return;
    }
    // A loop, not a spread: a long plan can have more critical tasks than a call takes arguments.
    let late = 0;
    for (const v of cp.slack.values()) if (v < late) late = v;
    const fmt = new Intl.DateTimeFormat(locale(), { month: "short", day: "numeric", timeZone: cp.unit === "workdays" ? "UTC" : undefined });
    const finish = cp.finish ? fmt.format(new Date(cp.unit === "workdays" ? `${cp.finish}T00:00:00Z` : cp.finish)) : "";
    // Separate phrases, each with its own plural: how many, how late (when a link on the path does not hold), the finish.
    const parts = [t("gantt.criticalCount", { count: cp.slack.size })];
    if (late < 0) parts.push(t(cp.unit === "days" ? "gantt.criticalLateDays" : "gantt.criticalLateWorkdays", { count: Math.round(-late * 10) / 10 }));
    if (finish) parts.push(t("gantt.criticalFinish", { finish }));
    render(
      this.status,
      h("span", { class: late < 0 ? "ct-gantt__status-late" : "" }, parts.join(" · ")),
      this.criticalState === "loading" ? h("span", { class: "ct-gantt__status-busy", "aria-label": t("gantt.criticalLoading") }) : null,
    );
  }

  /**
   * Whether a baseline is drawn: one is chosen, its record read, taken on the model's own date fields.
   */
  showsBaseline() {
    const b = this.base;
    return b.meta !== null && b.id === this.chosenBaseline() && (b.state === "idle" || b.state === "loading");
  }

  /** The page's project as a baseline choice's key: the page config is per entity type, a baseline per project. */
  baselineKey() {
    const project = this.page.type?.projectScoped ? this.page.projectId : null;
    return project !== null && project !== undefined ? String(project) : "all";
  }

  /** The baseline chosen for this page's project, or null. */
  chosenBaseline() {
    return this.page.config?.ganttBaseline[this.baselineKey()] ?? null;
  }

  /**
   * Draws a baseline under the bars, or none (ADR-0082).
   * @param {number | null} id
   */
  setBaseline(id) {
    const config = this.page.config;
    if (!config) return;
    const choices = { ...config.ganttBaseline };
    delete choices[this.baselineKey()];
    config.ganttBaseline = baselineChoices(id === null ? choices : { ...choices, [this.baselineKey()]: id });
    this.page.saveConfig();
    this.resetBaseline();
    this.drawBar();
    this.draw();
  }

  /** Forgets the baseline read; an answer to an earlier read is dropped. */
  resetBaseline() {
    const b = this.base;
    if (b.timer) clearTimeout(b.timer);
    if (b.quiet) clearTimeout(b.quiet);
    this.base = { id: null, meta: null, dates: new Map(), state: "idle", busy: false, timer: null, quiet: null, read: b.read + 1 };
  }

  /**
   * Reads the chosen baseline's record, then the dates of loaded tasks not read yet, once the loaded rows rest (the
   * first time at once), as the critical path follows them.
   */
  followBaseline() {
    const id = this.chosenBaseline();
    if (id === null) {
      if (this.base.id !== null) this.resetBaseline();
      return;
    }
    if (this.base.id !== id) {
      this.resetBaseline();
      this.base.id = id;
    }
    const b = this.base;
    const records = this.page.view?.records;
    if (!records || !this.page.view?.ready || b.busy || (b.state !== "idle" && b.state !== "loading")) return;
    const first = b.meta === null;
    if (!first && !idsToRead(records.keys(), b.dates).length) return;
    if (b.timer) clearTimeout(b.timer);
    b.timer = setTimeout(() => void this.readBaseline(), first ? 0 : CRITICAL_REST);
  }

  async readBaseline() {
    const b = this.base;
    b.timer = null;
    const id = b.id;
    if (id === null) return;
    const read = ++b.read;
    b.busy = true;
    // "Reading…" only for a wait long enough to see (docs/ui-states.md rule 9).
    if (b.quiet) clearTimeout(b.quiet);
    b.quiet = setTimeout(() => {
      if (read !== this.base.read) return;
      this.base.state = "loading";
      this.drawBaseStatus();
    }, CRITICAL_QUIET);
    try {
      if (!b.meta) {
        const meta = /** @type {import("../../lib/baseline.js").Baseline} */ (await api("GET", `/baselines/${id}`));
        if (read !== this.base.read) return;
        b.meta = meta;
        // Another project's baseline (an id kept from elsewhere) reads as missing here.
        if (String(meta.project ?? "all") !== this.baselineKey()) b.state = "gone";
        else if (!baselineMatches(meta, this.gm)) b.state = "other";
      }
      const records = this.page.view?.records;
      for (const ids of b.state === "idle" || b.state === "loading" ? idsToRead(records ? records.keys() : [], b.dates) : []) {
        const res = /** @type {{ entries: { id: number, start: string | null, end: string | null }[] }} */ (await api("POST", `/baselines/${id}/tasks`, { ids }));
        if (read !== this.base.read) return;
        for (const i of ids) b.dates.set(i, null);
        for (const e of res.entries) b.dates.set(e.id, { start: e.start, end: e.end });
      }
      if (b.state === "loading") b.state = "idle";
    } catch (err) {
      if (read !== this.base.read) return;
      const status = err instanceof ApiError ? err.status : 0;
      // A deleted baseline reads as missing; fields the reader may not see as a bad request.
      b.state = status === 404 ? "gone" : status === 400 ? "hidden" : "error";
      if (b.state === "error") console.warn("baseline refused", err);
    } finally {
      if (read === this.base.read) {
        b.busy = false;
        if (b.quiet) clearTimeout(b.quiet);
        b.quiet = null;
      }
    }
    if (read !== this.base.read) return;
    this.drawBar();
    this.draw();
    if (this.tipAt && !this.tip.hidden) this.drawTip(true);
  }

  /** The baseline's state: reading, its name and how many loaded tasks finish later than it, or what went wrong. */
  drawBaseStatus() {
    const b = this.base;
    if (this.chosenBaseline() === null) {
      render(this.baseStatus);
      return;
    }
    const name = b.meta?.name ?? "";
    if (b.state === "error") {
      render(
        this.baseStatus,
        h("span", { class: "ct-gantt__status-error" }, t("gantt.baselineFailed")),
        h(
          "button",
          {
            type: "button",
            class: "ct-button ct-button--small",
            onclick: () => {
              this.base.state = "idle";
              void this.readBaseline();
            },
          },
          t("gantt.retry"),
        ),
      );
      return;
    }
    if (b.state === "gone" || b.state === "other" || b.state === "hidden") {
      const text = b.state === "gone" ? t("gantt.baselineGone") : b.state === "other" ? t("gantt.baselineOther", { name }) : t("gantt.baselineHidden");
      render(this.baseStatus, h("span", {}, text), h("button", { type: "button", class: "ct-button ct-button--small", onclick: () => this.setBaseline(null) }, t("gantt.baselineHide")));
      return;
    }
    if (!b.meta) {
      render(this.baseStatus, b.state === "loading" ? t("gantt.baselineLoading") : "");
      return;
    }
    let late = 0;
    for (const r of this.page.view?.records.values() ?? []) {
      const d = b.dates.get(r.id);
      if (!d) continue;
      const v = baselineVariance(r.fields, d, this.gm, this.holidays());
      if (v.finish !== null && v.finish > 0) late++;
    }
    render(
      this.baseStatus,
      h("span", { class: late ? "ct-gantt__status-late" : "" }, `${t("gantt.baselineNamed", { name })} · ${late ? t("gantt.baselineLate", { count: late }) : t("gantt.baselineOnTrack")}`),
      b.state === "loading" ? h("span", { class: "ct-gantt__status-busy", "aria-label": t("gantt.baselineLoading") }) : null,
    );
  }

  /**
   * A task's baseline as a thin bar along the bottom of its row (ADR-0082); in the late color when its live finish is
   * later.
   * @param {RecordData} record
   * @param {Record<string, unknown>} fields the live fields, with dates being saved
   */
  drawBaselineOf(record, fields) {
    if (!this.showsBaseline()) return null;
    const dates = this.base.dates.get(record.id);
    const bar = dates ? baselineBar(dates, this.gm) : null;
    if (!dates || !bar) return null;
    const v = baselineVariance(fields, dates, this.gm, this.holidays());
    const x0 = this.x(bar.from);
    const x1 = this.x(bar.to);
    return h("span", { class: `ct-gantt__baseline${v.finish !== null && v.finish > 0 ? " ct-gantt__baseline--late" : ""}`, "aria-hidden": "true", style: `left:${x0}px;width:${Math.max(2, x1 - x0)}px` });
  }

  /** Whether the reader may save and delete baselines: they may edit both dates here (the server checks it again). */
  canBaseline() {
    return this.gm.start.editable !== false && this.gm.end.editable !== false;
  }

  /**
   * The "Baseline" menu (ADR-0082): none, the project's baselines, save the plan as one, delete the one drawn. The
   * list is read when the menu opens (baselines are not live).
   * @param {HTMLButtonElement} anchor
   */
  async openBaselineMenu(anchor) {
    if (anchor.disabled) return;
    const project = this.page.type?.projectScoped ? this.page.projectId : null;
    anchor.disabled = true;
    const slow = setTimeout(() => {
      anchor.textContent = t("gantt.baselineListLoading");
    }, CRITICAL_QUIET);
    /** @type {import("../../lib/baseline.js").Baseline[]} */
    let list;
    try {
      list = /** @type {{ baselines: import("../../lib/baseline.js").Baseline[] }} */ (await api("GET", `/baselines${project !== null && project !== undefined ? `?project=${project}` : ""}`)).baselines;
    } catch (err) {
      showError(err);
      return;
    } finally {
      clearTimeout(slow);
      anchor.disabled = false;
      this.drawBar();
    }
    const current = this.chosenBaseline();
    const shown = list.find((b) => b.id === current) ?? null;
    const fmt = new Intl.DateTimeFormat(locale(), { dateStyle: "medium" });
    const edit = this.canBaseline();
    // The button was drawn again: anchor the menu to the new one.
    const button = this.bar.querySelector(".ct-gantt__baseline-menu") ?? anchor;
    void openMenu({
      anchor: button,
      align: "end",
      items: [
        { heading: t("gantt.baselineHeading") },
        { label: t("gantt.baselineNone"), checked: current === null, onSelect: () => this.setBaseline(null) },
        ...list.map((b) => ({ label: b.name, hint: fmt.format(new Date(b.createdAt)), checked: b.id === current, onSelect: () => this.setBaseline(b.id) })),
        ...(list.length ? [] : [{ label: t("gantt.baselineEmpty"), disabled: true }]),
        ...(edit ? [{ separator: true }, { label: t("gantt.baselineSave"), onSelect: () => void this.saveBaseline(project) }] : []),
        ...(edit && shown ? [{ label: t("gantt.baselineDelete", { name: shown.name }), danger: true, onSelect: () => void this.deleteBaseline(shown) }] : []),
      ],
    });
  }

  /**
   * Saves the plan's dates as a new baseline and draws it (ADR-0082).
   * @param {number | null | undefined} project
   */
  async saveBaseline(project) {
    const fmt = new Intl.DateTimeFormat(locale(), { dateStyle: "medium" });
    await openForm({
      title: t("gantt.baselineSaveTitle"),
      columns: false,
      submitLabel: t("gantt.baselineSaveAction"),
      fields: [{ key: "name", label: t("gantt.baselineName"), type: "text", value: t("gantt.baselineDefaultName", { date: fmt.format(new Date()) }), required: true, hint: t("gantt.baselineSaveHint") }],
      submit: async (v) => {
        const name = String(v.name ?? "").trim();
        if (!name) throw new FormError(t("gantt.baselineNameMissing"));
        const made = /** @type {{ id: number, name: string, tasks: number }} */ (await api("POST", "/baselines", { name, ...(project !== null && project !== undefined ? { project } : {}) }));
        this.setBaseline(made.id);
        showMessage(t("gantt.baselineSaved", { name: made.name, count: made.tasks }));
      },
    });
  }

  /**
   * Deletes a baseline after asking (it cannot be undone).
   * @param {import("../../lib/baseline.js").Baseline} baseline
   */
  async deleteBaseline(baseline) {
    await confirmAction(t("gantt.baselineDeleteTitle", { name: baseline.name }), t("gantt.baselineDeleteText"), t("gantt.baselineDeleteAction"), async () => {
      await api("DELETE", `/baselines/${baseline.id}`);
      if (this.chosenBaseline() === baseline.id) this.setBaseline(null);
      showMessage(t("gantt.baselineDeleted", { name: baseline.name }));
    });
  }

  /** @param {number} day */
  scrollToDay(day) {
    this.win.scroller.scrollTo({ left: Math.max(0, this.x(day) - this.win.scroller.clientWidth / 4), behavior: "smooth" });
  }

  /** Redraws the scale and the rows. */
  draw() {
    // The data or the rows may have changed: the indexes are built again when needed.
    this.index = { rows: null, dependents: null, bars: null, summaries: new Map() };
    this.fitRange();
    const width = (this.range.to - this.range.from) * this.dayWidth();
    this.win.spacer.style.width = `${width}px`;
    this.head.style.width = `${width}px`;
    // The scale is as tall as the table's head, so rows line up; the pane's controls sit over its right end.
    const headHeight = `${this.page.table?.head.offsetHeight ?? 32}px`;
    this.head.style.height = headHeight;
    this.bar.style.height = headHeight;
    this.el.style.setProperty("--ct-gantt-day", `${this.dayWidth()}px`);
    // Empty parts of rows draw new tasks for readers who may create them.
    this.el.classList.toggle("ct-gantt--draw", this.canDrawTask());
    this.el.style.setProperty("--ct-table-row", `${this.rowHeight()}px`);
    this.el.style.setProperty("--ct-gantt-today", `${this.x(todayDay())}px`);
    // Weekends shaded when moves count working days: a band from each Saturday, every seven days.
    this.el.classList.toggle("ct-gantt--workdays", this.workdays());
    this.el.classList.toggle("ct-gantt--baseline", this.showsBaseline());
    let saturday = this.range.from;
    while (new Date(saturday * 86_400_000).getUTCDay() !== 6) saturday++;
    this.el.style.setProperty("--ct-gantt-weekend", `${this.x(saturday)}px`);
    // The scale and the holiday bands change only with the zoom, the range and the holidays.
    const headKey = `${this.dayWidth()}:${this.range.from}:${this.range.to}`;
    if (headKey !== this.headKey || this.holidays() !== this.headHolidays) {
      this.headKey = headKey;
      this.headHolidays = this.holidays();
      this.drawHead();
      this.drawHolidays();
    }
    this.win.draw();
    this.matchHeight();
    this.syncFrom();
    this.followCritical();
    this.followBaseline();
    this.drawBaseStatus();
    // Today a quarter of the way in, the first time the pane has a width.
    if (!this.placed && this.win.scroller.clientWidth > 0) {
      this.placed = true;
      this.win.scroller.scrollLeft = Math.max(0, this.x(todayDay()) - this.win.scroller.clientWidth / 4);
    }
  }

  /** The studio's holidays (ADR-0071 amendment "holidays"), from the Gantt model. */
  holidays() {
    return this.gm.holidays ?? NO_HOLIDAYS;
  }

  /**
   * Holidays shaded under the rows like weekends: one gradient across the range with a band per holiday in it, so the
   * rows draw nothing for them. Holidays on weekends are not in the set, so no day is shaded twice.
   */
  drawHolidays() {
    const { days } = this.holidays();
    const w = this.dayWidth();
    /** @type {string[]} */
    const stops = [];
    let last = 0;
    for (const d of days) {
      if (d < this.range.from) continue;
      if (d >= this.range.to) break;
      const x = this.x(d);
      stops.push(`transparent ${last}px ${x}px`, `var(--ct-gantt-off) ${x}px ${x + w}px`);
      last = x + w;
    }
    this.el.style.setProperty("--ct-gantt-holidays", stops.length ? `linear-gradient(to right, ${stops.join(", ")}, transparent ${last}px)` : "none");
    this.el.style.setProperty("--ct-gantt-holidays-width", `${Math.max(1, last)}px`);
  }

  /** The scale: months, and days or weeks under them by zoom. */
  drawHead() {
    const w = this.dayWidth();
    const step = w >= 16 ? 1 : 7;
    /** @type {Node[]} */
    const marks = [];
    const fmtMonth = new Intl.DateTimeFormat(locale(), { month: "short", year: "numeric", timeZone: "UTC" });
    for (let d = this.range.from; d < this.range.to; d++) {
      const date = new Date(d * 86_400_000);
      if (date.getUTCDate() === 1 || d === this.range.from) marks.push(h("span", { class: "ct-gantt__month", style: `left:${this.x(d)}px` }, fmtMonth.format(date)));
      // Weeks start on Monday.
      if (step === 1 || date.getUTCDay() === 1) {
        const holiday = step === 1 ? holidayName(d, this.holidays()) : null;
        marks.push(
          h(
            "span",
            { class: `ct-gantt__day${step === 1 && !isWorkday(d, this.holidays()) ? " ct-gantt__day--off" : ""}${holiday ? " ct-gantt__day--holiday" : ""}`, style: `left:${this.x(d)}px;width:${step * w}px`, ...(holiday ? { title: holiday } : {}) },
            String(date.getUTCDate()),
          ),
        );
      }
    }
    render(this.head, marks);
  }

  /**
   * The rows from `first` to `last`: groups as bands, tasks with their bars; arrows between the bars drawn.
   * @param {number} first
   * @param {number} last
   */
  drawRows(first, last) {
    const { page, gm } = this;
    const height = this.rowHeight();
    /** @type {Map<number, { y: number, bar: Bar }>} */
    const placed = new Map();
    /** @type {Node[]} */
    const rows = [];
    for (let i = first; i < last; i++) {
      const row = page.rowAt(i);
      if (row.kind === "group") {
        rows.push(h("div", { class: "ct-gantt__row ct-gantt__row--group" }, this.drawSummary(row)));
        continue;
      }
      const record = page.view?.records.get(row.id);
      const fields = record ? { ...record.fields, ...this.pendingFields(record) } : null;
      const bar = fields ? barOf(fields, gm) : null;
      if (bar && record) placed.set(record.id, { y: (i - first) * height + height / 2, bar });
      rows.push(
        h(
          "div",
          { class: `ct-gantt__row${page.selected.has(row.id) ? " ct-gantt__row--selected" : ""}`, "data-id": row.id },
          bar && record && fields ? this.drawBarOf(record, fields, bar) : null,
          record && fields ? this.drawBaselineOf(record, fields) : null,
        ),
      );
    }
    this.drawArrows(placed, (last - first) * height, first, last);
    // A bar moved with the keys keeps the focus through the redraw, when the focus was on it (the old rows are still in
    // the page here).
    const active = document.activeElement;
    if (this.focusTask !== null && active instanceof HTMLElement && active.dataset.task === String(this.focusTask) && this.win.rows.contains(active)) {
      queueMicrotask(() => this.refocus());
    }
    // An open tooltip follows its bar's new dates (a key move, a live change), once the new rows are in.
    if (this.tipAt && !this.tip.hidden) queueMicrotask(() => this.drawTip());
    return [this.svg, ...rows];
  }

  /**
   * A task's dates as drawn while it is saved.
   * @param {RecordData} record
   */
  pendingFields(record) {
    const p = this.pending.get(record.id) ?? this.nudgeDates(record);
    return p ? this.datesFields(p) : {};
  }

  /**
   * Schedule dates as the task's fields.
   * @param {ScheduleDates} p
   */
  datesFields(p) {
    return {
      ...(p.start !== undefined ? { [this.gm.start.key]: p.start } : {}),
      ...(p.end !== undefined ? { [this.gm.end.key]: p.end } : {}),
      ...(p.pauses !== undefined && this.gm.pauses ? { [this.gm.pauses.key]: p.pauses } : {}),
    };
  }

  /**
   * @param {RecordData} record
   * @param {Record<string, unknown>} fields
   * @param {Bar} bar
   */
  drawBarOf(record, fields, bar) {
    const { gm, page } = this;
    const name = gm.name ? fields[gm.name.key] : null;
    const label = typeof name === "string" && name ? name : `#${record.id}`;
    // Marked when it starts before a task it waits for ends (both on this page).
    const early = linksOf(fields, gm).some((link) => {
      const up = page.view?.records.get(link.id);
      const upBar = up ? barOf({ ...up.fields, ...this.pendingFields(up) }, gm) : null;
      return upBar !== null && linkLate(bar, upBar, link, workdaysOn(gm, true), this.holidays());
    });
    // Flagged when a link to or from a milestone on this page does not hold (ADR-0075).
    const misses = this.misses(record, bar).length > 0;
    const milestone = bar.milestone === true;
    const status = gm.status ?? page.type?.fields.find((f) => f.type === "status");
    const color = status ? choicesOf(page.schema, status).find((c) => c.key === fields[status.key])?.color : undefined;
    const dw = this.dayWidth();
    // A split task: its segments over a line across the pauses (the line is the bar itself, and moves the whole task).
    const segments = bar.segments?.map((s, i) => h("span", { class: "ct-gantt__seg", "data-seg": i, style: `left:${(s.from - bar.from) * dw}px;width:${(s.to - s.from) * dw}px` }));
    const el = h(
      "div",
      {
        class: `ct-gantt__task${milestone ? " ct-gantt__task--milestone" : ""}${segments ? " ct-gantt__task--split" : ""}${early ? " ct-gantt__task--early" : ""}${misses ? " ct-gantt__task--misses" : ""}${this.critical?.slack.has(record.id) ? " ct-gantt__task--critical" : ""}${this.pending.has(record.id) ? " ct-gantt__task--saving" : ""}${page.selected.has(record.id) ? " ct-gantt__task--selected" : ""}`,
        "aria-selected": page.selected.has(record.id) ? "true" : "false",
        "data-task": record.id,
        tabindex: "0",
        "aria-label": label,
        "aria-description": milestone ? t("gantt.milestoneKeyHint") : this.canSplit() ? `${t("gantt.keyHint")} ${t("gantt.splitHint")}` : t("gantt.keyHint"),
        style: this.barStyle(bar),
      },
      segments ?? null,
      milestone ? null : h("span", { class: "ct-gantt__handle ct-gantt__handle--start", "data-mode": "start" }),
      h("span", { class: "ct-gantt__label" }, label),
      milestone ? null : h("span", { class: "ct-gantt__handle ct-gantt__handle--end", "data-mode": "end" }),
      gm.dependencies ? h("span", { class: "ct-gantt__link", "data-mode": "link", title: t("gantt.linkHint") }) : null,
    );
    if (color) el.style.setProperty("--ct-gantt-color", color);
    return el;
  }

  /**
   * Where a bar is drawn: its left and width (a milestone's diamond around its day).
   * @param {Bar} bar
   */
  barStyle(bar) {
    const { x0, x1 } = this.edges(bar);
    return `left:${x0}px;width:${bar.milestone ? DIAMOND : Math.max(6, x1 - x0)}px`;
  }

  /**
   * A bar's left and right edges in pixels (a milestone's diamond points).
   * @param {Bar} bar
   */
  edges(bar) {
    return barEdges(bar, (d) => this.x(d), DIAMOND);
  }

  /**
   * The tasks at the other ends of a task's links, loaded on the page: what it waits for, and the tasks waiting for it,
   * each with its link's kind and lag (ADR-0075).
   * @param {RecordData} record
   */
  linkEnds(record) {
    const { gm } = this;
    const records = this.page.view?.records;
    /** @returns {import("../../lib/gantt.js").LinkEnd} */
    const end = (/** @type {number} */ id, /** @type {import("../../lib/gantt.js").Link} */ link) => {
      const r = records?.get(id);
      return { id, bar: r ? barOf({ ...r.fields, ...this.pendingFields(r) }, gm) : null, milestone: r ? isMilestone(r.fields, gm) : false, kind: link.kind, lag: link.lag };
    };
    const upstream = linksOf(record.fields, gm).map((l) => end(l.id, l));
    const downstream = (this.dependentsIndex().get(record.id) ?? []).flatMap((d) => {
      const r = records?.get(d);
      const link = r ? linksOf(r.fields, gm).find((l) => l.id === record.id) : undefined;
      return link ? [end(d, link)] : [];
    });
    return { upstream, downstream };
  }

  /**
   * The milestones a task misses (ADR-0075), among the tasks loaded.
   * @param {RecordData} record
   * @param {Bar} bar
   */
  misses(record, bar) {
    if (!this.gm.milestone || !this.gm.dependencies || bar.milestone) return [];
    const { upstream, downstream } = this.linkEnds(record);
    return missedMilestones(bar, upstream, downstream, workdaysOn(this.gm, true), this.holidays());
  }

  /**
   * The tasks that miss a milestone (ADR-0075): the ones it waits for that end too late, and the ones waiting for it
   * that do not hold their link.
   * @param {RecordData} record
   * @param {Bar} bar the milestone
   */
  missedBy(record, bar) {
    if (!bar.milestone || !this.gm.dependencies) return [];
    const { upstream, downstream } = this.linkEnds(record);
    const whole = workdaysOn(this.gm, true);
    return [
      ...upstream.filter((u) => !u.milestone && u.bar && linkLate(bar, u.bar, u, whole, this.holidays())),
      ...downstream.filter((d) => !d.milestone && d.bar && linkLate(/** @type {Bar} */ (d.bar), bar, d, whole, this.holidays())),
    ].map((e) => e.id);
  }

  /**
   * Arrows from the end of each task waited for to the start of the task waiting, for the rows drawn; a dependency on
   * a task outside them runs to the top or bottom edge, or ends in a short dashed stub when that task is not on the page.
   * @param {Map<number, { y: number, bar: Bar }>} placed
   * @param {number} height
   * @param {number} first
   * @param {number} last
   */
  drawArrows(placed, height, first, last) {
    const { gm, page } = this;
    const width = (this.range.to - this.range.from) * this.dayWidth();
    this.svg.setAttribute("width", String(width));
    this.svg.setAttribute("height", String(height));
    /** @type {string[]} */
    const paths = [];
    /** Links on the critical path (ADR-0075), drawn over the others. @type {string[]} */
    const criticalPaths = [];
    /** @type {{ d: string, task: number, up: number, kind: string, label: string, x: number, y: number, end: boolean }[]} */
    const hits = [];
    for (const [id, to] of placed) {
      const record = page.view?.records.get(id);
      if (!record) continue;
      for (const link of linksOf(record.fields, gm)) {
        const from = placed.get(link.id);
        if (!from) continue;
        // From the predecessor's side to this task's side, by the link's kind (ADR-0075).
        const fromEdges = this.edges(from.bar);
        const toEdges = this.edges(to.bar);
        const d = linkPath(link.kind, { ...fromEdges, y: from.y }, { ...toEdges, y: to.y });
        if (this.critical?.links.has(`${link.id}>${id}`)) criticalPaths.push(d);
        else paths.push(d);
        const end = link.kind === "ff" || link.kind === "sf";
        hits.push({ d, task: id, up: link.id, kind: link.kind, label: linkTermLabel(link.kind, link.lag), x: end ? toEdges.x1 : toEdges.x0, y: to.y, end });
      }
    }
    /** @type {string[]} */
    const stubs = [];
    const records = page.view?.records;
    if (gm.dependencies && records && placed.size) {
      const rowOf = (/** @type {number} */ id) => this.rowsIndex().get(id) ?? null;
      // Only the pairs that touch a drawn task: what each drawn task waits for, and the tasks waiting for it.
      const dependents = this.dependentsIndex();
      /** @type {[number, number[]][]} */
      const loaded = [];
      for (const id of placed.keys()) {
        const r = records.get(id);
        if (r) loaded.push([id, upstreamOf(r.fields, gm)]);
        for (const d of dependents.get(id) ?? []) if (!placed.has(d)) loaded.push([d, [id]]);
      }
      for (const link of farLinks(placed.keys(), loaded, rowOf, first, last)) {
        const at = /** @type {{ y: number, bar: Bar }} */ (placed.get(link.id));
        const other = records.get(link.other);
        const otherBar = other ? barOf({ ...other.fields, ...this.pendingFields(other) }, gm) : null;
        const atEdges = this.edges(at.bar);
        if (link.side === "off") {
          if (link.dir === "in") stubs.push(`M${atEdges.x0 - 14},${at.y} H${atEdges.x0}`);
          else stubs.push(`M${atEdges.x1},${at.y} H${atEdges.x1 + 14}`);
          continue;
        }
        const edge = link.side === "up" ? 0 : height;
        if (link.dir === "in") {
          const x2 = atEdges.x0;
          const x1 = otherBar ? this.edges(otherBar).x1 : x2 - 12;
          const bend = Math.max(x1 + 6, Math.min(x2 - 6, x1 + 12));
          paths.push(`M${bend},${edge} V${at.y} H${x2}`);
        } else {
          const x1 = atEdges.x1;
          const x2 = otherBar ? this.edges(otherBar).x0 : x1 + 12;
          const bend = Math.max(x1 + 6, Math.min(x2 - 6, x1 + 12));
          paths.push(`M${x1},${at.y} H${bend} V${edge}`);
        }
      }
    }
    const path = (/** @type {string} */ d, /** @type {string} */ cls) => {
      const p = document.createElementNS(SVG, "path");
      p.setAttribute("d", d);
      p.setAttribute("class", cls);
      return p;
    };
    // Each link drawn between two bars has a wider, invisible line to press (its menu), and a label when it is not a
    // plain finish-to-start (ADR-0075).
    const hitPaths = hits.map((hit) => {
      const p = path(hit.d, "ct-gantt__arrow-hit");
      p.dataset.linkTask = String(hit.task);
      p.dataset.linkUp = String(hit.up);
      const title = document.createElementNS(SVG, "title");
      title.textContent = t("gantt.linkTitle", { from: this.taskName(hit.up), to: this.taskName(hit.task), kind: t(`gantt.kind.${hit.kind}`) });
      p.append(title);
      return p;
    });
    const labels = hits.filter((hit) => hit.label).map((hit) => {
      const text = document.createElementNS(SVG, "text");
      text.setAttribute("class", "ct-gantt__link-label");
      text.setAttribute("x", String(hit.end ? hit.x + 3 : hit.x - 3));
      text.setAttribute("y", String(hit.y - 5));
      text.setAttribute("text-anchor", hit.end ? "start" : "end");
      text.textContent = hit.label;
      return text;
    });
    this.svg.replaceChildren(...paths.map((d) => path(d, "ct-gantt__arrow")), ...criticalPaths.map((d) => path(d, "ct-gantt__arrow ct-gantt__arrow--critical")), ...stubs.map((d) => path(d, "ct-gantt__arrow ct-gantt__arrow--off")), ...labels, ...hitPaths);
  }

  /** The page's row of each task. */
  rowsIndex() {
    if (!this.index.rows) {
      const rows = new Map();
      for (let i = 0, n = this.page.rowCount(); i < n; i++) {
        const row = this.page.rowAt(i);
        if (row.kind !== "group") rows.set(row.id, i);
      }
      this.index.rows = rows;
    }
    return this.index.rows;
  }

  /**
   * A loaded task's bar as drawn (its dates being saved included), read once per redraw of the data.
   * @param {number} id
   */
  drawnBar(id) {
    if (!this.index.bars) this.index.bars = new Map();
    const bars = this.index.bars;
    if (bars.has(id)) return /** @type {Bar | null} */ (bars.get(id));
    const r = this.page.view?.records.get(id);
    const bar = r ? barOf({ ...r.fields, ...this.pendingFields(r) }, this.gm) : null;
    bars.set(id, bar);
    return bar;
  }

  /**
   * A group's summary (ADR-0075 amendment "group summary bars"): the span of its tasks' bars, folded once per redraw.
   * @param {import("../../lib/grouping.js").GroupRow} row
   */
  summary(row) {
    const summaries = this.index.summaries;
    if (!summaries.has(row.path)) summaries.set(row.path, summaryOf(row.ids.map((id) => this.drawnBar(id))));
    return /** @type {import("../../lib/gantt.js").Summary | null} */ (summaries.get(row.path));
  }

  /**
   * A group band's summary bar: its span, its milestones as small diamonds, how many tasks it holds in its name.
   * @param {import("../../lib/grouping.js").GroupRow} row
   */
  drawSummary(row) {
    const sum = this.summary(row);
    if (!sum) return null;
    const x0 = this.x(sum.from);
    const x1 = this.x(sum.to);
    const fmt = (/** @type {number} */ d) => fieldText(this.page.schema, this.gm.end, valueOf(d, this.gm.end.type));
    // A date end is the last day: the summary's last day is the one before its `to`.
    const last = this.gm.end.type === "date" ? sum.to - 1 : sum.to;
    const title = [
      row.label,
      sum.from === last ? fmt(sum.from) : t("gantt.summarySpan", { from: fmt(sum.from), to: fmt(last) }),
      t("gantt.summaryTasks", { count: sum.dated + sum.undated }),
      ...(sum.undated ? [t("gantt.summaryUndated", { count: sum.undated })] : []),
    ].join(" · ");
    const saving = row.ids.some((id) => this.pending.has(id));
    const movable = this.canMoveGroups();
    return h(
      "div",
      {
        class: `ct-gantt__summary${saving ? " ct-gantt__summary--saving" : ""}${movable ? " ct-gantt__summary--movable" : ""}`,
        "data-group": row.path,
        title: `${title}${movable ? `\n${t("gantt.summaryHint")}` : ""}`,
        "aria-label": title,
        style: `left:${x0}px;width:${Math.max(6, x1 - x0)}px`,
      },
      ...sum.milestones.map((d) => h("span", { class: "ct-gantt__summary-milestone", style: `left:${this.x(d) - x0}px` })),
    );
  }

  /** Whether the reader may move a group by its summary: a move writes both dates, so both are theirs to edit. */
  canMoveGroups() {
    return this.gm.start.editable !== false && this.gm.end.editable !== false;
  }

  /** The loaded tasks waiting for each task. */
  dependentsIndex() {
    if (!this.index.dependents) {
      /** @type {Map<number, number[]>} */
      const map = new Map();
      for (const r of this.page.view?.records.values() ?? []) {
        for (const up of upstreamOf(r.fields, this.gm)) {
          if (up === r.id) continue;
          const list = map.get(up);
          if (list) list.push(r.id);
          else map.set(up, [r.id]);
        }
      }
      this.index.dependents = map;
    }
    return this.index.dependents;
  }

  /**
   * The dates a bar moved with the keys is drawn at, or null.
   * @param {RecordData} record
   */
  nudgeDates(record) {
    const n = this.nudge;
    if (!n || n.id !== record.id) return null;
    const bar = barOf(record.fields, this.gm);
    return bar ? dragDates(bar, this.gm, n.mode, n.days, this.workdays()) : null;
  }

  /**
   * Arrow keys on a focused bar: a day earlier or later (Shift: the end, Alt: the start); Enter saves at once, Escape
   * puts the bar back.
   * @param {KeyboardEvent} e
   */
  onKeyDown(e) {
    if (e.key === "Escape") this.hideTip();
    const barEl = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest("[data-task]"));
    if (!barEl || e.ctrlKey || e.metaKey) return;
    const arrow = e.key === "ArrowLeft" || e.key === "ArrowRight";
    // An arrow on a bar is always the bar's: never the pane's scroll, nor the browser's Back (Alt+Left).
    if (arrow) e.preventDefault();
    const id = Number(barEl.dataset.task);
    const record = this.page.view?.records.get(id);
    if (!record || this.pending.has(id) || this.page.editing) return;
    if (e.key === "Enter" && this.nudge?.id === id) {
      e.preventDefault();
      this.commitNudge();
      return;
    }
    if (e.key === "Escape" && this.nudge?.id === id) {
      e.preventDefault();
      e.stopPropagation();
      clearTimeout(this.nudge.timer);
      this.nudge = null;
      this.draw();
      return;
    }
    if (!arrow) return;
    const mode = e.shiftKey ? "end" : e.altKey ? "start" : "move";
    // Another bar or another end: the earlier move is saved first, and this bar waits for its save.
    if (this.nudge && (this.nudge.id !== id || this.nudge.mode !== mode)) {
      this.commitNudge();
      if (this.pending.has(id)) return;
    }
    const was = this.nudge?.days ?? 0;
    const days = was + (e.key === "ArrowRight" ? 1 : -1);
    // A press past what the dates allow (an end at its start) is not counted, so the next press back moves at once.
    const bar = barOf(record.fields, this.gm);
    // A key press is a day, or a working day when the pane counts them.
    const wd = this.workdays();
    if (!bar || JSON.stringify(dragDates(bar, this.gm, mode, days, wd)) === JSON.stringify(dragDates(bar, this.gm, mode, was, wd))) return;
    if (this.nudge) clearTimeout(this.nudge.timer);
    this.nudge = { id, mode, days, timer: setTimeout(() => this.commitNudge(), NUDGE_REST) };
    this.focusTask = id;
    this.draw();
  }

  /** Saves the bar moved with the keys. */
  commitNudge() {
    const n = this.nudge;
    if (!n) return;
    clearTimeout(n.timer);
    this.nudge = null;
    const record = this.page.view?.records.get(n.id);
    const bar = record ? barOf(record.fields, this.gm) : null;
    const dates = bar ? dragDates(bar, this.gm, n.mode, n.days, this.workdays()) : null;
    if (record && dates) void this.schedule(record, dates);
    else this.draw();
  }

  /** Focuses the bar moved with the keys again after a redraw, unless the focus went somewhere else meanwhile. */
  refocus() {
    const id = this.focusTask;
    if (id === null) return;
    // Only when the redraw took the focus away (it is on nothing now).
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const el = /** @type {HTMLElement | null} */ (this.win.rows.querySelector(`[data-task="${id}"]`));
    el?.focus({ preventScroll: true });
  }

  /** The pane is replaced or closed: a move made with the keys is saved now. */
  dispose() {
    if (this.nudge) this.commitNudge();
    this.criticalRead++;
    if (this.criticalTimer) clearTimeout(this.criticalTimer);
    if (this.criticalQuiet) clearTimeout(this.criticalQuiet);
    this.resetBaseline();
    this.focusTask = null;
    this.hideTip();
    links.removeEventListener(NAMES_EVENT, this.onNames);
  }

  /**
   * A mouse over a bar shows its tooltip once it rests (ADR-0071); moving on the bar moves it, and over a split task
   * follows the part under the pointer. Never for touch or pen (no hover there: a tap shows it, `showTapTip`), nor
   * during a drag or with a button held.
   * @param {PointerEvent} e
   */
  onTipPointer(e) {
    if (e.pointerType !== "mouse") return;
    const barEl = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest("[data-task]"));
    if (!barEl || e.buttons !== 0 || this.page.editing) {
      if (this.tipAt?.by === "mouse") this.hideTip();
      return;
    }
    const id = Number(barEl.dataset.task);
    const rect = this.win.rows.getBoundingClientRect();
    const day = this.range.from + (e.clientX - rect.left) / this.dayWidth();
    const at = this.tipAt;
    if (at && at.id === id && at.by === "mouse") {
      at.x = e.clientX;
      at.y = e.clientY;
      at.day = day;
      if (!this.tip.hidden) this.drawTip();
      return;
    }
    this.hideTip();
    this.tipAt = { id, by: "mouse", x: e.clientX, y: e.clientY, day, key: "", size: null, timer: setTimeout(() => this.showTip(), TIP_DELAY) };
  }

  /**
   * A bar focused from the keyboard shows its tooltip under it; a bar focused by a press (the pointer) does not.
   * @param {FocusEvent} e
   */
  onTipFocus(e) {
    const barEl = /** @type {HTMLElement} */ (e.target);
    if (!barEl.dataset?.task || !barEl.matches(":focus-visible") || this.page.editing) return;
    this.hideTip();
    this.tipAt = { id: Number(barEl.dataset.task), by: "focus", x: 0, y: 0, day: null, key: "", size: null, timer: null };
    this.showTip();
  }

  showTip() {
    const at = this.tipAt;
    if (!at) return;
    at.timer = null;
    if (this.page.editing) return this.hideTip();
    this.drawTip();
  }

  /** Hides the tooltip, and forgets a tooltip about to show. */
  hideTip() {
    const at = this.tipAt;
    if (at?.timer) clearTimeout(at.timer);
    if (at) this.win.rows.querySelector(`[data-task="${at.id}"]`)?.removeAttribute("aria-describedby");
    if (at?.by === "touch") this.tapListeners(false);
    this.tipAt = null;
    this.tip.hidden = true;
  }

  /**
   * A tap on a bar (touch or pen) shows its tooltip under the bar, at the tapped point, or as a bottom sheet on a phone
   * (ADR-0071 amendment "tooltip on touch"); the next press or scroll anywhere closes it.
   * @param {number} id
   * @param {PointerEvent} u the release of the tap
   */
  showTapTip(id, u) {
    this.hideTip();
    if (this.page.editing) return;
    const rect = this.win.rows.getBoundingClientRect();
    const day = this.range.from + (u.clientX - rect.left) / this.dayWidth();
    this.tipAt = { id, by: "touch", x: u.clientX, y: u.clientY, day, key: "", size: null, timer: null };
    this.tapListeners(true);
    this.drawTip();
  }

  /** The bar the tooltip is about, as drawn now. */
  tipBar() {
    return this.tipAt ? this.win.rows.querySelector(`[data-task="${this.tipAt.id}"]`) : null;
  }

  /** @param {boolean} on */
  tapListeners(on) {
    const method = on ? "addEventListener" : "removeEventListener";
    document[method]("pointerdown", this.onTapAway, true);
    document[method]("scroll", this.onTapAway, true);
    window[method]("resize", this.onTapAway);
  }

  /**
   * Draws the tooltip's content when what it shows changed (or `force`), then places it inside the viewport: at the
   * mouse, or under the focused bar. Measures only after the content changed, so moving the mouse only writes.
   * @param {boolean} [force]
   */
  drawTip(force = false) {
    const at = this.tipAt;
    const record = at ? this.page.view?.records.get(at.id) : null;
    const barEl = at ? /** @type {HTMLElement | null} */ (this.win.rows.querySelector(`[data-task="${at.id}"]`)) : null;
    if (!at || !record || !barEl) return this.hideTip();
    // A redraw can drop the focus without a focusout (the focused bar was removed): its tooltip goes with it.
    if (at.by === "focus" && document.activeElement !== barEl) return this.hideTip();
    const content = this.tipContent(record, at.day);
    if (!content) return this.hideTip();
    // On a phone (narrow, or a phone on its side: short) a tapped bar's tooltip is a sheet across the screen, at the
    // bottom, or at the top when the bar is in the lower half, so it never covers the bar tapped.
    const sheet = at.by === "touch" && window.matchMedia(SHEET).matches;
    const r = barEl.getBoundingClientRect();
    const top = sheet && r.top + r.height / 2 > window.innerHeight / 2;
    if (force || content.key !== at.key || sheet !== this.tip.classList.contains("ct-gantt__tip--sheet")) {
      at.key = content.key;
      render(this.tip, content.nodes);
      this.tip.classList.toggle("ct-gantt__tip--sheet", sheet);
      this.tip.hidden = false;
      at.size = { w: this.tip.offsetWidth, h: this.tip.offsetHeight };
    }
    // The bar may have been drawn again since.
    barEl.setAttribute("aria-describedby", `${this.tip.id} ${this.keyHint.id}`);
    this.tip.classList.toggle("ct-gantt__tip--top", top);
    if (sheet) {
      this.tip.style.transform = "";
      return;
    }
    const { x, y } = tipPlace({
      by: at.by,
      size: at.size ?? { w: 0, h: 0 },
      point: { x: at.x, y: at.y },
      bar: { left: r.left, top: r.top, bottom: r.bottom },
      paneLeft: this.el.getBoundingClientRect().left,
      viewport: { w: window.innerWidth, h: window.innerHeight },
    });
    this.tip.style.transform = `translate(${x}px, ${y}px)`;
  }

  /**
   * A task's name for the reader: its name field, or its id.
   * @param {number} id
   */
  taskName(id) {
    const r = this.page.view?.records.get(id);
    const n = r && this.gm.name ? r.fields[this.gm.name.key] : null;
    return typeof n === "string" && n ? n : `#${id}`;
  }

  /**
   * The tooltip of a task (ADR-0071), from the loaded record: everything in it comes from the permission-filtered view
   * and schema, so a field the reader may not see is not in it.
   * @param {RecordData} record
   * @param {number | null} day the day under the pointer, or null on keyboard focus
   * @returns {{ key: string, nodes: Node[] } | null}
   */
  tipContent(record, day) {
    const { gm, page } = this;
    const fields = { ...record.fields, ...this.pendingFields(record) };
    const bar = barOf(fields, gm);
    if (!bar) return null;
    const statusField = gm.status ?? page.type?.fields.find((f) => f.type === "status");
    const statusValue = statusField ? fields[statusField.key] : null;
    const status = statusField && typeof statusValue === "string" && statusValue ? (choicesOf(page.schema, statusField).find((c) => c.key === statusValue)?.label ?? statusValue) : null;
    const people = gm.assignees ? fields[gm.assignees.key] : null;
    const refs = /** @type {unknown[]} */ (Array.isArray(people) ? people : people ? [people] : []);
    const assignees = refs.flatMap((r) => {
      const ref = /** @type {{ type?: unknown, id?: unknown }} */ (r);
      return ref && typeof ref.type === "string" && typeof ref.id === "number" ? [links.name({ type: ref.type, id: ref.id }) ?? "…"] : [];
    });
    const upstream = linksOf(fields, gm).map((link) => {
      const up = page.view?.records.get(link.id);
      return { name: this.taskName(link.id), bar: up ? barOf({ ...up.fields, ...this.pendingFields(up) }, gm) : null, kind: link.kind, lag: link.lag };
    });
    const tip = ganttTip({ name: this.taskName(record.id), bar, day, status, assignees, upstream, wholeDays: workdaysOn(gm, true), holidays: this.holidays() });
    const fmt = new Intl.DateTimeFormat(locale(), { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    const span = (/** @type {{ from: number, to: number }} */ s) => (s.to - s.from <= 1 ? fmt.format(new Date(s.from * 86_400_000)) : fmt.formatRange(new Date(s.from * 86_400_000), new Date((s.to - 1) * 86_400_000)));
    const text = (/** @type {import("../../lib/schema.js").Field} */ f) => fieldText(page.schema, f, fields[f.key]);
    const workdays = (/** @type {number} */ n) => t("gantt.tipWorkdays", { count: n });
    /** @type {[string, string, string?][]} label, value, class */
    const rows = [];
    if (tip.part && "segment" in tip.part) {
      rows.push([t("gantt.tipPart", { n: tip.part.segment + 1, count: tip.segments.length }), `${span(tip.part)} · ${workdays(tip.part.workdays)}`]);
    } else if (tip.part) rows.push([t("gantt.tipPause"), span(tip.part)]);
    if (tip.holiday) rows.push([t("gantt.tipHoliday"), tip.holiday]);
    if (bar.milestone) rows.push([t("gantt.tipMilestone"), dayOf(fields[gm.end.key], gm.end.type) !== null ? text(gm.end) : text(gm.start)]);
    else if (tip.start && tip.end && !bar.inverted) rows.push([t("gantt.tipDates"), `${text(gm.start)} – ${text(gm.end)}`]);
    else {
      if (tip.start) rows.push([gm.start.label, text(gm.start)]);
      if (tip.end) rows.push([gm.end.label, text(gm.end)]);
    }
    if (tip.workdays !== null) rows.push([tip.segments.length ? t("gantt.tipTotal", { count: tip.segments.length }) : t("gantt.tipDuration"), workdays(tip.workdays)]);
    if (statusField && tip.status) rows.push([statusField.label, tip.status]);
    if (gm.assignees) rows.push([gm.assignees.label, tip.assignees.length ? tip.assignees.join(", ") : t("gantt.tipNobody")]);
    // On the critical path (ADR-0075): no slack, or how late its path already is.
    const slack = this.critical?.slack.get(record.id);
    if (slack !== undefined) rows.push([t("gantt.critical"), slack < 0 ? t(this.critical?.unit === "days" ? "gantt.criticalLateDays" : "gantt.criticalLateWorkdays", { count: Math.round(-slack * 10) / 10 }) : t("gantt.criticalNoSlack")]);
    // The baseline (ADR-0082): its days, and how far the live start and finish moved from it.
    const based = this.showsBaseline() ? this.base.dates.get(record.id) : undefined;
    if (based === null) rows.push([t("gantt.baseline"), t("gantt.baselineNotIn")]);
    else if (based) {
      const was = baselineBar(based, gm);
      if (was) rows.push([t("gantt.baseline"), span(was)]);
      const v = baselineVariance(fields, based, gm, this.holidays());
      const moved = (/** @type {number} */ n, /** @type {string} */ type) =>
        n === 0 ? t("gantt.varianceNone") : t(`gantt.variance${n > 0 ? "Later" : "Earlier"}${type === "date" ? "Workdays" : "Days"}`, { count: Math.abs(n) });
      if (v.start !== null) rows.push([t("gantt.varianceStart"), moved(v.start, gm.start.type)]);
      if (v.finish !== null) rows.push([t("gantt.varianceFinish"), moved(v.finish, gm.end.type)]);
    }
    // Milestones missed (ADR-0075); a milestone lists the tasks that miss it.
    const misses = this.misses(record, bar).map((m) => t(m.side === "awaited" ? "gantt.missesMilestone" : "gantt.breaksMilestone", { milestone: this.taskName(m.id) }));
    const missedBy = this.missedBy(record, bar).map((id) => this.taskName(id));
    const nodes = [
      h("strong", { class: "ct-gantt__tip-name" }, tip.name),
      ...misses.map((m) => h("p", { class: "ct-gantt__tip-early" }, m)),
      tip.early ? h("p", { class: "ct-gantt__tip-early" }, t("gantt.earlyHint", { task: tip.name })) : null,
      h("dl", { class: "ct-gantt__tip-rows" }, ...rows.flatMap(([label, value]) => [h("dt", {}, label), h("dd", {}, value)])),
      tip.waitsFor.length
        ? h(
            "div",
            { class: "ct-gantt__tip-waits" },
            h("span", { class: "ct-gantt__tip-label" }, t("gantt.waitsFor")),
            h("ul", {}, ...tip.waitsFor.map((w) => h("li", w.early ? { class: "ct-gantt__tip-late" } : {}, linkTermLabel(w.kind, w.lag) ? `${w.name} (${linkTermLabel(w.kind, w.lag)})` : w.name))),
          )
        : null,
      missedBy.length
        ? h("div", { class: "ct-gantt__tip-waits" }, h("span", { class: "ct-gantt__tip-label" }, t("gantt.missedBy")), h("ul", {}, ...missedBy.map((n) => h("li", { class: "ct-gantt__tip-late" }, n))))
        : null,
    ].filter((n) => n !== null);
    return { key: JSON.stringify([tip, rows, misses, missedBy]), nodes: /** @type {Node[]} */ (nodes) };
  }

  /** @param {PointerEvent} e */
  onPointerDown(e) {
    this.hideTip();
    this.press = { id: e.pointerId, at: e.timeStamp, x: e.clientX, y: e.clientY, menu: false };
    if (e.button !== 0) return;
    let target = /** @type {HTMLElement} */ (e.target);
    let barEl = /** @type {HTMLElement | null} */ (target.closest("[data-task]"));
    if (!barEl) {
      // With a mouse (the Gantt is a desktop panel; touch and pen drags scroll): Shift+drag over empty space, or a drag
      // from a group band, selects bars with a marquee; a plain drag on the empty part of a task row draws a new task.
      // A group's summary moves the group with a mouse (ADR-0075); touch and pen drags scroll, as on the band.
      const summaryEl = /** @type {HTMLElement | null} */ (target.closest("[data-group]"));
      if (summaryEl && e.pointerType === "mouse") {
        this.dragSummary(e, summaryEl);
        return;
      }
      if (e.pointerType !== "mouse") return;
      const rowEl = /** @type {HTMLElement | null} */ (target.closest(".ct-gantt__row[data-id]"));
      const band = target.closest(".ct-gantt__row--group");
      if ((rowEl || band) && (e.shiftKey || band)) this.marquee(e);
      else if (rowEl && this.canDrawTask()) this.drawTask(e, rowEl);
      return;
    }
    const id = Number(barEl.dataset.task);
    // The keys follow the bar pressed now, not the one moved with them before; it keeps the focus through redraws.
    this.focusTask = id;
    // A move made with the keys is saved before the pointer takes over; that redraws the rows, so the bar pressed is
    // found again.
    if (this.nudge) {
      const mode = /** @type {HTMLElement | null} */ (target.closest("[data-mode]"))?.dataset.mode;
      this.commitNudge();
      barEl = /** @type {HTMLElement | null} */ (this.win.rows.querySelector(`[data-task="${id}"]`));
      if (!barEl) return;
      const again = mode ? /** @type {HTMLElement | null} */ (barEl.querySelector(`[data-mode="${mode}"]`)) : null;
      if (again) target = again;
      else if (mode) return;
      else target = barEl;
    }
    barEl.focus({ preventScroll: true });
    const record = this.page.view?.records.get(id);
    // Not while a cell is being edited (the table keeps its editor), nor while this task is saved. A group drag waits
    // for every selected task's save (they are drawn as saving meanwhile).
    const group = this.page.selected.has(id) && this.page.selected.size > 1;
    if (!record || this.pending.has(id) || this.page.editing) return;
    if (group && [...this.page.selected].some((s) => this.pending.has(s))) return;
    const mode = /** @type {HTMLElement | null} */ (target.closest("[data-mode]"))?.dataset.mode ?? "move";
    const seg = /** @type {HTMLElement | null} */ (target.closest("[data-seg]"));
    e.preventDefault();
    barEl.setPointerCapture(e.pointerId);
    if (mode === "link") this.dragLink(e, barEl, record);
    else if (group) this.dragGroup(e, barEl, record, /** @type {import("../../lib/gantt.js").DragMode} */ (mode));
    else if (mode === "move" && seg && this.canSplit()) this.dragSegment(e, barEl, seg, record, Number(seg.dataset.seg));
    else this.dragBar(e, barEl, record, /** @type {import("../../lib/gantt.js").DragMode} */ (mode));
  }

  /**
   * Moves or resizes a bar with the pointer; on release, saves the new dates. A short drag is a click: it selects the
   * row as the table does.
   * @param {PointerEvent} e
   * @param {HTMLElement} barEl
   * @param {RecordData} record
   * @param {import("../../lib/gantt.js").DragMode} mode
   */
  dragBar(e, barEl, record, mode) {
    const bar = barOf(record.fields, this.gm);
    if (!bar) return;
    const startX = e.clientX;
    const left = this.edges(bar).x0;
    const width = (bar.to - bar.from) * this.dayWidth();
    this.page.editing = true;
    const wd = this.workdays();
    const move = (/** @type {PointerEvent} */ m) => {
      const dx = m.clientX - startX;
      if (wd) {
        // Snapped to working days, as it will be saved.
        const dates = dragDates(bar, this.gm, mode, workdayDrag(bar, mode, dx / this.dayWidth(), this.holidays()), true);
        const next = dates ? barOf({ ...record.fields, ...this.datesFields(dates) }, this.gm) : bar;
        if (next) barEl.style.cssText += `;${this.barStyle(next)}`;
        return;
      }
      if (mode === "move" || bar.milestone) barEl.style.left = `${left + dx}px`;
      else if (mode === "start") {
        barEl.style.left = `${Math.min(left + dx, left + width - 6)}px`;
        barEl.style.width = `${Math.max(6, width - dx)}px`;
      } else barEl.style.width = `${Math.max(6, width + dx)}px`;
    };
    const up = (/** @type {PointerEvent} */ u) => {
      barEl.removeEventListener("pointermove", move);
      barEl.removeEventListener("pointerup", up);
      barEl.removeEventListener("pointercancel", up);
      this.page.editing = false;
      // What arrived during the drag is drawn now, in the table too.
      this.page.scheduleDraw();
      const dx = u.clientX - startX;
      if (Math.abs(dx) < CLICK) {
        if (u.type === "pointerup") this.click(record, u);
        return;
      }
      const dates = u.type === "pointerup" ? dragDates(bar, this.gm, mode, this.dragDays(bar, mode, dx / this.dayWidth()), wd) : null;
      if (dates) void this.schedule(record, dates);
    };
    barEl.addEventListener("pointermove", move);
    barEl.addEventListener("pointerup", up);
    barEl.addEventListener("pointercancel", up);
  }

  /**
   * Moves or resizes every selected bar with the one pressed, by the same days; on release, saves them as one call
   * (ADR-0071). Selected tasks scrolled out of view move too. A short drag is a click.
   * @param {PointerEvent} e
   * @param {HTMLElement} barEl
   * @param {RecordData} record
   * @param {import("../../lib/gantt.js").DragMode} mode
   */
  dragGroup(e, barEl, record, mode) {
    const records = this.page.view?.records;
    if (!records) return;
    /** @type {{ id: number, bar: Bar }[]} */
    const bars = [];
    for (const id of this.page.selected) {
      const r = records.get(id);
      const bar = r ? barOf(r.fields, this.gm) : null;
      if (bar) bars.push({ id, bar });
    }
    // The bars drawn now, each previewed at the dates the drag gives it (a bar the drag cannot change stays put).
    const drawn = bars.flatMap(({ id, bar }) => {
      const el = /** @type {HTMLElement | null} */ (this.win.rows.querySelector(`[data-task="${id}"]`));
      return el ? [{ el, bar, fields: records.get(id)?.fields ?? {} }] : [];
    });
    const startX = e.clientX;
    // Working days are counted from the bar pressed, and every selected bar moves by as many from its own dates.
    const wd = this.workdays();
    const pressed = barOf(record.fields, this.gm);
    const days = (/** @type {number} */ dx) => (pressed ? this.dragDays(pressed, mode, dx / this.dayWidth()) : 0);
    this.page.editing = true;
    const move = (/** @type {PointerEvent} */ m) => {
      const by = days(m.clientX - startX);
      for (const { el, bar, fields } of drawn) {
        const dates = dragDates(bar, this.gm, mode, by, wd);
        const next = dates ? barOf({ ...fields, ...this.datesFields(dates) }, this.gm) : bar;
        if (!next) continue;
        el.style.cssText += `;${this.barStyle(next)}`;
      }
    };
    const up = (/** @type {PointerEvent} */ u) => {
      barEl.removeEventListener("pointermove", move);
      barEl.removeEventListener("pointerup", up);
      barEl.removeEventListener("pointercancel", up);
      this.page.editing = false;
      this.page.scheduleDraw();
      const dx = u.clientX - startX;
      if (Math.abs(dx) < CLICK) {
        if (u.type === "pointerup") this.click(record, u);
        return;
      }
      const moves = u.type === "pointerup" ? groupDrag(bars, this.gm, mode, days(dx), wd) : [];
      if (moves.length) void this.scheduleMany(moves);
      else this.draw();
    };
    barEl.addEventListener("pointermove", move);
    barEl.addEventListener("pointerup", up);
    barEl.addEventListener("pointercancel", up);
  }

  /**
   * Moves a group by its summary bar (ADR-0075): every dated task of the group by the same days, previewed on the bars
   * drawn, saved as one `moves` call with one undo. A short press selects the group's tasks (Ctrl/Cmd adds them).
   * @param {PointerEvent} e
   * @param {HTMLElement} el the summary
   */
  dragSummary(e, el) {
    const page = this.page;
    const records = page.view?.records;
    const path = el.dataset.group;
    const row = page.groups?.find((g) => g.kind === "group" && g.path === path);
    if (!records || !row || row.kind !== "group" || page.editing) return;
    // A move made with the keys is saved first; that redraws the rows, so the summary pressed is found again.
    if (this.nudge) {
      this.commitNudge();
      const again = /** @type {HTMLElement | null} */ ([...this.win.rows.querySelectorAll("[data-group]")].find((n) => /** @type {HTMLElement} */ (n).dataset.group === path) ?? null);
      if (!again) return;
      el = again;
    }
    // Not while one of its tasks is saved: the drag would start from dates (and versions) about to change.
    if (row.ids.some((id) => this.pending.has(id))) return;
    const sum = this.summary(row);
    if (!sum) return;
    /** @type {{ id: number, bar: Bar }[]} */
    const bars = [];
    for (const id of row.ids) {
      const r = records.get(id);
      const bar = r ? barOf(r.fields, this.gm) : null;
      if (bar) bars.push({ id, bar });
    }
    const movable = this.canMoveGroups() && bars.length <= MAX_MOVES;
    const members = new Set(row.ids);
    // The group's bars drawn now, each previewed at the dates the drag gives it.
    const drawn = [...this.win.rows.querySelectorAll("[data-task]")].flatMap((node) => {
      const id = Number(/** @type {HTMLElement} */ (node).dataset.task);
      const bar = members.has(id) ? bars.find((b) => b.id === id)?.bar : undefined;
      return bar ? [{ el: /** @type {HTMLElement} */ (node), id }] : [];
    });
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    // Working days are counted from the summary's start, and every task moves by as many from its own dates.
    const wd = this.workdays();
    const origin = summaryBar(sum);
    const days = (/** @type {number} */ dx) => this.dragDays(origin, "move", dx / this.dayWidth());
    page.editing = true;
    const move = (/** @type {PointerEvent} */ m) => {
      if (!movable) return;
      const dx = m.clientX - startX;
      if (Math.abs(dx) < CLICK) return;
      const by = days(dx);
      /** @type {Map<number, Bar>} */
      const next = new Map();
      for (const { id, bar } of bars) {
        const dates = dragDates(bar, this.gm, "move", by, wd);
        next.set(id, (dates ? barOf({ ...records.get(id)?.fields, ...this.datesFields(dates) }, this.gm) : null) ?? bar);
      }
      for (const { el: barEl, id } of drawn) {
        const bar = next.get(id);
        if (bar) barEl.style.cssText += `;${this.barStyle(bar)}`;
      }
      // The summary previewed from its tasks' new bars (working days can stretch it across weekends).
      const preview = summaryOf(next.values());
      if (!preview) return;
      const x0 = this.x(preview.from);
      el.style.left = `${x0}px`;
      el.style.width = `${Math.max(6, this.x(preview.to) - x0)}px`;
      el.querySelectorAll(".ct-gantt__summary-milestone").forEach((m, i) => {
        const d = preview.milestones[i];
        if (d !== undefined) /** @type {HTMLElement} */ (m).style.left = `${this.x(d) - x0}px`;
      });
    };
    const up = (/** @type {PointerEvent} */ u) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      page.editing = false;
      page.scheduleDraw();
      if (u.type !== "pointerup") return this.draw();
      const dx = u.clientX - startX;
      if (Math.abs(dx) < CLICK) {
        page.selectRows(row.ids, u.ctrlKey || u.metaKey);
        return;
      }
      if (bars.length > MAX_MOVES) {
        showError(t("gantt.groupTooBig", { max: MAX_MOVES }));
        return;
      }
      const moves = movable ? groupDrag(bars, this.gm, "move", days(dx), wd) : [];
      if (moves.length) void this.scheduleMany(moves);
      else this.draw();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  }

  /**
   * Draws a marquee from the pointer; on release, the bars it touches become the selection (added to it with Ctrl or
   * Cmd), as the table's rows. A short drag is a click on empty space: nothing changes.
   * @param {PointerEvent} e
   */
  marquee(e) {
    e.preventDefault();
    const area = this.win.spacer;
    area.setPointerCapture(e.pointerId);
    const height = this.rowHeight();
    const at = (/** @type {PointerEvent} */ p) => {
      const r = area.getBoundingClientRect();
      return { x: p.clientX - r.left, y: Math.max(0, Math.min(p.clientY - r.top, r.height - 1)) };
    };
    const start = at(e);
    const box = h("div", { class: "ct-gantt__marquee", "aria-hidden": "true" });
    this.page.editing = true;
    const place = (/** @type {{ x: number, y: number }} */ p) => {
      box.style.left = `${Math.min(start.x, p.x)}px`;
      box.style.top = `${Math.min(start.y, p.y)}px`;
      box.style.width = `${Math.abs(p.x - start.x)}px`;
      box.style.height = `${Math.abs(p.y - start.y)}px`;
    };
    const move = (/** @type {PointerEvent} */ m) => {
      const p = at(m);
      if (!box.isConnected && Math.hypot(p.x - start.x, p.y - start.y) < CLICK) return;
      if (!box.isConnected) area.append(box);
      place(p);
    };
    const up = (/** @type {PointerEvent} */ u) => {
      area.removeEventListener("pointermove", move);
      area.removeEventListener("pointerup", up);
      area.removeEventListener("pointercancel", up);
      const drew = box.isConnected;
      box.remove();
      this.page.editing = false;
      this.page.scheduleDraw();
      if (u.type !== "pointerup" || !drew) return;
      const end = at(u);
      const dw = this.dayWidth();
      const rowAt = (/** @type {number} */ i) => {
        if (i >= this.page.rowCount()) return null;
        const row = this.page.rowAt(i);
        if (row.kind === "group") return null;
        const r = this.page.view?.records.get(row.id);
        return r ? { id: r.id, bar: barOf({ ...r.fields, ...this.pendingFields(r) }, this.gm) } : null;
      };
      const hits = marqueeHits(rowAt, Math.floor(start.y / height), Math.floor(end.y / height), this.range.from + Math.min(start.x, end.x) / dw, this.range.from + Math.max(start.x, end.x) / dw);
      this.page.selectRows(hits, u.ctrlKey || u.metaKey);
    };
    area.addEventListener("pointermove", move);
    area.addEventListener("pointerup", up);
    area.addEventListener("pointercancel", up);
  }

  /** Whether the reader may create tasks on this page with their dates, which drawing one needs. */
  canDrawTask() {
    const type = this.page.type;
    if (!type || !this.page.schema || this.page.editing || !canCreateHere(type, this.page.projectId)) return false;
    // Dates the reader's create form cannot set would be dropped from the dialog: the drag would look like nothing.
    const form = formFields(type);
    return form.some((f) => f.key === this.gm.start.key) && form.some((f) => f.key === this.gm.end.key);
  }

  /**
   * Draws a new task across the empty part of a row: a ghost bar follows the pointer over whole days, and on release
   * the create dialog opens with those days as its dates and what the row implies (`drawnTaskFields`). On the row of
   * a task without dates, the drag gives that task its dates instead. A short drag is nothing.
   * The dialog is the one way records are created (defaults, required fields, the role's form, undo).
   * @param {PointerEvent} e
   * @param {HTMLElement} rowEl
   */
  drawTask(e, rowEl) {
    e.preventDefault();
    rowEl.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const first = this.dayAt(startX);
    const ghost = h("div", { class: "ct-gantt__ghost", "aria-hidden": "true" });
    /** @param {number} x */
    const span = (x) => {
      const day = this.dayAt(x);
      return { from: Math.min(first, day), to: Math.max(first, day) + 1 };
    };
    const place = (/** @type {number} */ x) => {
      const s = span(x);
      ghost.style.left = `${this.x(s.from)}px`;
      ghost.style.width = `${(s.to - s.from) * this.dayWidth()}px`;
    };
    // Rows are not redrawn meanwhile, so the ghost stays.
    this.page.editing = true;
    const move = (/** @type {PointerEvent} */ m) => {
      if (Math.abs(m.clientX - startX) < CLICK) return;
      if (!ghost.isConnected) rowEl.append(ghost);
      place(m.clientX);
    };
    const up = (/** @type {PointerEvent} */ u) => {
      rowEl.removeEventListener("pointermove", move);
      rowEl.removeEventListener("pointerup", up);
      rowEl.removeEventListener("pointercancel", up);
      ghost.remove();
      this.page.editing = false;
      this.page.scheduleDraw();
      if (u.type !== "pointerup" || Math.abs(u.clientX - startX) < CLICK) return;
      const { from, to } = span(u.clientX);
      const record = this.page.view?.records.get(Number(rowEl.dataset.id));
      // The row's own task has no dates yet: the drag schedules it rather than making a second task for its shot.
      if (record && !barOf(record.fields, this.gm)) {
        const dates = drawnTaskFields(this.gm, from, to, null, []);
        void this.schedule(record, { start: /** @type {string} */ (dates[this.gm.start.key]), end: /** @type {string} */ (dates[this.gm.end.key]) });
        return;
      }
      const groupKeys = this.page.config?.group.map((g) => g.field) ?? [];
      const type = this.page.type;
      const schema = this.page.schema;
      if (!type || !schema) return;
      const initial = drawnTaskFields(this.gm, from, to, record?.fields ?? null, groupKeys);
      void openCreateRecord({ schema, type, projectId: this.page.projectId, initial }).catch((err) => showError(err));
    };
    rowEl.addEventListener("pointermove", move);
    rowEl.addEventListener("pointerup", up);
    rowEl.addEventListener("pointercancel", up);
  }

  /**
   * A click on a bar selects its row as the table does; Alt+click splits a task at the day clicked (ADR-0071). A tap
   * (touch or pen) also shows the bar's tooltip, unless it was a long press.
   * @param {RecordData} record
   * @param {PointerEvent} u
   */
  click(record, u) {
    if (u.altKey && this.canSplit()) {
      const split = this.splitAtPoint(record, u.clientX);
      if (split) void this.schedule(record, split, "split");
      return;
    }
    this.page.onRowClick(record.id, u);
    const press = this.press;
    const moved = Math.hypot(u.clientX - press.x, u.clientY - press.y);
    if (press.id === u.pointerId && tapShowsTip({ pointerType: u.pointerType, held: u.timeStamp - press.at, moved, menu: press.menu })) this.showTapTip(record.id, u);
  }

  /**
   * The day under a point of the screen.
   * @param {number} clientX
   */
  dayAt(clientX) {
    return Math.floor(this.range.from + (clientX - this.win.rows.getBoundingClientRect().left) / this.dayWidth());
  }

  /**
   * A task split at the day under a point: its new dates and pauses, or null when it cannot be split there.
   * @param {RecordData} record
   * @param {number} clientX
   * @returns {ScheduleDates | null}
   */
  splitAtPoint(record, clientX) {
    const split = splitDatesOf(record.fields, this.gm);
    return split ? splitAt(split, valueOf(this.dayAt(clientX), "date")) : null;
  }

  /**
   * Moves one segment of a split task with the pointer; on release, saves the dates and pauses it gives. The pauses
   * beside it give way, and a segment stops at its neighbour (they join). A short drag is a click.
   * @param {PointerEvent} e
   * @param {HTMLElement} barEl
   * @param {HTMLElement} segEl
   * @param {RecordData} record
   * @param {number} index
   */
  dragSegment(e, barEl, segEl, record, index) {
    const split = splitDatesOf(record.fields, this.gm);
    if (!split) return;
    const startX = e.clientX;
    const left = parseFloat(segEl.style.left) || 0;
    this.page.editing = true;
    const move = (/** @type {PointerEvent} */ m) => {
      segEl.style.left = `${left + m.clientX - startX}px`;
    };
    const up = (/** @type {PointerEvent} */ u) => {
      barEl.removeEventListener("pointermove", move);
      barEl.removeEventListener("pointerup", up);
      barEl.removeEventListener("pointercancel", up);
      this.page.editing = false;
      this.page.scheduleDraw();
      const dx = u.clientX - startX;
      if (Math.abs(dx) < CLICK) {
        if (u.type === "pointerup") this.click(record, u);
        return;
      }
      const next = u.type === "pointerup" ? moveSegment(split, index, Math.round(dx / this.dayWidth())) : null;
      if (next) void this.schedule(record, next, "partMoved");
      else this.draw();
    };
    barEl.addEventListener("pointermove", move);
    barEl.addEventListener("pointerup", up);
    barEl.addEventListener("pointercancel", up);
  }

  /**
   * Draws a line from a bar's dot to the pointer; released over another bar, that task waits for this one.
   * @param {PointerEvent} e
   * @param {HTMLElement} barEl
   * @param {RecordData} source
   */
  dragLink(e, barEl, source) {
    const rows = this.win.rows.getBoundingClientRect();
    // The bar's own dot: the element pressed may have been drawn again since.
    const dot = (barEl.querySelector('[data-mode="link"]') ?? barEl).getBoundingClientRect();
    const x1 = dot.left + dot.width / 2 - rows.left;
    const y1 = dot.top + dot.height / 2 - rows.top;
    const line = document.createElementNS(SVG, "path");
    line.setAttribute("class", "ct-gantt__arrow ct-gantt__arrow--drawing");
    this.svg.append(line);
    // Rows are not redrawn meanwhile: the line and the bar holding the pointer stay.
    this.page.editing = true;
    const move = (/** @type {PointerEvent} */ m) => line.setAttribute("d", `M${x1},${y1} L${m.clientX - rows.left},${m.clientY - rows.top}`);
    const up = (/** @type {PointerEvent} */ u) => {
      barEl.removeEventListener("pointermove", move);
      barEl.removeEventListener("pointerup", up);
      barEl.removeEventListener("pointercancel", up);
      line.remove();
      this.page.editing = false;
      this.page.scheduleDraw();
      if (u.type !== "pointerup") return;
      const under = /** @type {HTMLElement | null} */ (document.elementFromPoint(u.clientX, u.clientY)?.closest("[data-task]") ?? null);
      const targetId = Number(under?.dataset.task);
      const target = this.page.view?.records.get(targetId);
      if (!target || target.id === source.id) return;
      void this.addDependency(target, source);
    };
    barEl.addEventListener("pointermove", move);
    barEl.addEventListener("pointerup", up);
    barEl.addEventListener("pointercancel", up);
  }

  /**
   * Whether the tasks waiting move too, and by working days when the pane counts them and the bar moved as a whole
   * (ADR-0071: a split, a join and a segment's move stay in calendar days, as in the CLI).
   * @param {boolean} [whole]
   */
  shiftBody(whole = true) {
    const mode = this.page.config?.ganttShift;
    return { shift: mode && this.gm.dependencies ? (mode === "push" ? "push" : "dependents") : "none", ...(whole && this.workdays() ? { days: "working" } : {}) };
  }

  /**
   * Saves a drag: the task's new dates, and the tasks waiting for it when the pane says so; the toast offers undo.
   * @param {RecordData} record
   * @param {ScheduleDates} dates
   * @param {"moved" | "split" | "joined" | "partMoved"} [done] what the toast says was done
   */
  async schedule(record, dates, done = "moved") {
    // Pauses the reader may not edit are left to the server, which keeps them on their days.
    if (!this.canSplit() && "pauses" in dates) {
      const { pauses: _, ...rest } = dates;
      dates = rest;
    }
    this.pending.set(record.id, dates);
    this.draw();
    try {
      const res = /** @type {{ tx: number | null, shifted: number, record: RecordData }} */ (
        await api("POST", "/tasks/schedule", { id: record.id, version: record.version, ...dates, ...this.shiftBody(done === "moved") })
      );
      // The saved task (its dates and version) is drawn at once; tasks moved with it arrive live.
      if (res.record) this.page.view?.put(res.record);
      const tx = res.tx;
      const message = res.shifted ? t("gantt.movedWith", { count: res.shifted }) : t(`gantt.${done}`);
      if (tx !== null && tx !== undefined) showUndo(message, () => api("POST", "/undo", { tx }));
    } catch (e) {
      showError(e);
    } finally {
      this.pending.delete(record.id);
      this.draw();
    }
  }

  /**
   * Saves a drag of several selected bars as one call with one undo (ADR-0071); the tasks waiting for them move too
   * when the pane says so.
   * @param {{ id: number, dates: ScheduleDates }[]} moves
   */
  async scheduleMany(moves) {
    const records = this.page.view?.records;
    if (!records) return;
    const split = this.canSplit();
    const sent = moves.flatMap(({ id, dates }) => {
      const record = records.get(id);
      if (!record) return [];
      // Pauses the reader may not edit are left to the server, which keeps them on their days.
      const { pauses, ...rest } = dates;
      const d = split && pauses !== undefined ? { ...rest, pauses } : rest;
      return [{ record, dates: d }];
    });
    if (!sent.length) return;
    for (const { record, dates } of sent) this.pending.set(record.id, dates);
    this.draw();
    try {
      const res = /** @type {{ tx: number | null, shifted: number, records: RecordData[] }} */ (
        await api("POST", "/tasks/schedule", {
          moves: sent.map(({ record, dates }) => ({ id: record.id, version: record.version, ...dates })),
          ...this.shiftBody(),
        })
      );
      // The saved tasks (their dates and versions) are drawn at once; tasks moved with them arrive live.
      for (const r of res.records ?? []) this.page.view?.put(r);
      const message = res.shifted ? t("gantt.movedManyWith", { count: sent.length, shifted: res.shifted }) : t("gantt.movedMany", { count: sent.length });
      if (res.tx !== null && res.tx !== undefined) showUndo(message, () => api("POST", "/undo", { tx: res.tx }));
    } catch (e) {
      showError(e);
    } finally {
      for (const { record } of sent) this.pending.delete(record.id);
      this.draw();
    }
  }

  /**
   * A task saved from the pane, taken into the view at once (its version for the next change, its arrows).
   * @param {RecordData} saved
   */
  took(saved) {
    this.page.view?.put(saved);
    this.page.scheduleDraw();
  }

  /**
   * Makes `target` wait for `source` (the dependency field; the server refuses a loop).
   * @param {RecordData} target
   * @param {RecordData} source
   */
  async addDependency(target, source) {
    const deps = this.gm.dependencies;
    if (!deps) return;
    const now = upstreamOf(target.fields, this.gm);
    if (now.includes(source.id)) return;
    const list = [...(Array.isArray(target.fields[deps.key]) ? target.fields[deps.key] : []), { type: this.gm.type.key, id: source.id }];
    // Terms left behind by an earlier link to the same task would come back with it (ADR-0075): a new link is plain.
    const terms = this.gm.terms;
    if (terms && terms.editable !== false && linksOf({ ...target.fields, [deps.key]: list }, this.gm).some((l) => l.id === source.id && (l.kind !== "fs" || l.lag !== 0))) {
      try {
        const res = await api("POST", "/batch", {
          ops: [{ op: "update", type: target.type, id: target.id, version: target.version, fields: { [deps.key]: list, [terms.key]: withTerm(target.fields[terms.key], source.id, null, list.map((r) => Number(r.id))) } }],
        });
        if (res.records?.[0]) this.took(res.records[0]);
        const tx = res.seq?.first;
        if (tx !== null && tx !== undefined) showUndo(t("undo.fieldChanged", { field: deps.label }), () => api("POST", "/undo", { tx }));
      } catch (e) {
        showError(e);
      }
      return;
    }
    await saveField(target, deps, list, (saved) => this.took(saved));
  }

  /** Whether the reader may set a link's kind and lag (ADR-0075). */
  canEditLinks() {
    return this.gm.terms !== null && this.gm.terms.editable !== false;
  }

  /**
   * A link's menu, from its arrow (ADR-0075): what it ties, edit its kind and lag, or remove it.
   * @param {SVGElement} hit
   * @param {MouseEvent} e
   */
  openLinkMenu(hit, e) {
    const record = this.page.view?.records.get(Number(hit.dataset.linkTask));
    const up = Number(hit.dataset.linkUp);
    if (!record || !this.gm.dependencies) return;
    const link = linksOf(record.fields, this.gm).find((l) => l.id === up);
    if (!link) return;
    const label = linkTermLabel(link.kind, link.lag);
    void openMenu({
      point: { x: e.clientX, y: e.clientY },
      items: [
        { heading: t("gantt.linkHeading", { from: this.taskName(up), to: this.taskName(record.id), kind: label ? `${t(`gantt.kind.${link.kind}`)} ${label}` : t(`gantt.kind.${link.kind}`) }) },
        ...(this.canEditLinks() ? [{ label: t("gantt.editLink"), onSelect: () => void this.editLink(record, up) }] : []),
        { label: t("gantt.removeLink"), onSelect: () => void this.removeLink(record, up) },
      ],
    });
  }

  /**
   * The small form for a link's kind and lag (ADR-0075), saved as one update of the task.
   * @param {RecordData} record the task waiting
   * @param {number} up the task it waits for
   */
  async editLink(record, up) {
    const link = linksOf(record.fields, this.gm).find((l) => l.id === up);
    if (!link) return;
    const whole = workdaysOn(this.gm, true);
    await openForm({
      title: t("gantt.editLinkTitle", { from: this.taskName(up), to: this.taskName(record.id) }),
      columns: false,
      fields: [
        { key: "kind", label: t("gantt.linkKind"), type: "select", value: link.kind, options: LINK_KINDS.map((k) => ({ value: k, label: t(`gantt.kind.${k}`) })) },
        { key: "lag", label: whole ? t("gantt.lagWorkdays") : t("gantt.lagDays"), type: "number", value: link.lag, hint: t("gantt.lagHint") },
      ],
      submit: async (v) => {
        const lag = v.lag === null ? 0 : Number(v.lag);
        if (!Number.isInteger(lag) || Math.abs(lag) > 365) throw new FormError(t("gantt.lagInvalid"));
        // The task as loaded now: a live change since the menu opened gives the newer version.
        const now = this.page.view?.records.get(record.id) ?? record;
        await this.saveLink(now, up, { kind: /** @type {import("/shared/schedule.ts").LinkKind} */ (v.kind), lag }, t("gantt.linkSaved"));
      },
    });
  }

  /**
   * Stops a task waiting for another: the link and its terms go in one update.
   * @param {RecordData} record
   * @param {number} up
   */
  async removeLink(record, up) {
    try {
      await this.saveLink(record, up, null, t("gantt.linkRemoved"));
    } catch (e) {
      showError(e);
    }
  }

  /**
   * One update of a task's links (ADR-0075): with `term` the link's kind and lag, without it the link removed with its
   * terms. Terms of links that are gone are dropped on the way. Throws for the caller to show; undo by the transaction.
   * @param {RecordData} record
   * @param {number} up
   * @param {{ kind: import("/shared/schedule.ts").LinkKind, lag: number } | null} term
   * @param {string} message
   */
  async saveLink(record, up, term, message) {
    const deps = /** @type {import("../../lib/schema.js").Field} */ (this.gm.dependencies);
    const list = Array.isArray(record.fields[deps.key]) ? /** @type {{ type: string, id: number }[]} */ (record.fields[deps.key]) : [];
    const keep = term ? list : list.filter((r) => Number(r?.id) !== up);
    /** @type {Record<string, unknown>} */
    const fields = term ? {} : { [deps.key]: keep };
    const terms = this.gm.terms;
    if (terms && terms.editable !== false) {
      const next = withTerm(record.fields[terms.key], up, term, keep.map((r) => Number(r.id)));
      if (JSON.stringify(next) !== JSON.stringify(record.fields[terms.key] ?? null)) fields[terms.key] = next;
    }
    if (!Object.keys(fields).length) return;
    const res = /** @type {{ records?: RecordData[], seq?: { first: number } | null }} */ (
      await api("POST", "/batch", { ops: [{ op: "update", type: record.type, id: record.id, version: record.version, fields }] })
    );
    const saved = res.records?.[0];
    if (saved) this.took(saved);
    const tx = res.seq?.first;
    if (tx !== null && tx !== undefined) showUndo(message, () => api("POST", "/undo", { tx }));
  }

  /** Whether the reader may make tasks milestones and back (ADR-0075): the box and both dates. */
  canEditMilestone() {
    // The server keeps a milestone on one date only for a writer who may edit both.
    return this.gm.milestone !== null && this.gm.milestone.editable !== false && this.gm.start.editable !== false && this.gm.end.editable !== false;
  }

  /**
   * The bar menu's "Make milestone" or "Make a task" (ADR-0075), or null when the reader may not, or for a task with no
   * date (a milestone is its date).
   * @param {RecordData} record
   * @returns {import("../../ui/popover.js").MenuItem | null}
   */
  milestoneItem(record) {
    if (!this.canEditMilestone() || this.pending.has(record.id)) return null;
    const on = isMilestone(record.fields, this.gm);
    if (!on && !barOf(record.fields, this.gm)) return null;
    return { label: t(on ? "gantt.makeTask" : "gantt.makeMilestone"), onSelect: () => void this.setMilestone(record, !on) };
  }

  /**
   * Makes a task a milestone, or a milestone a task (ADR-0075): one update of the box, with undo. The server sets the
   * milestone's start to its end and drops a split task's pauses (a milestone has no parts).
   * @param {RecordData} record
   * @param {boolean} on
   */
  async setMilestone(record, on) {
    const box = /** @type {import("../../lib/schema.js").Field} */ (this.gm.milestone);
    const now = this.page.view?.records.get(record.id) ?? record;
    /** @type {Record<string, unknown>} */
    const fields = { [box.key]: on };
    try {
      const res = /** @type {{ records?: RecordData[], seq?: { first: number } | null }} */ (
        await api("POST", "/batch", { ops: [{ op: "update", type: now.type, id: now.id, version: now.version, fields }] })
      );
      const saved = res.records?.[0];
      if (saved) this.took(saved);
      const tx = res.seq?.first;
      if (tx !== null && tx !== undefined) showUndo(t(on ? "gantt.madeMilestone" : "gantt.madeTask"), () => api("POST", "/undo", { tx }));
    } catch (e) {
      showError(e);
    }
  }

  /** Whether the reader may create milestones on this page: tasks with their dates, and the box in their create form. */
  canDrawMilestone() {
    const type = this.page.type;
    return this.canDrawTask() && this.gm.milestone !== null && type !== null && type !== undefined && formFields(type).some((f) => f.key === this.gm.milestone?.key);
  }

  /**
   * The menu of an empty part of a row (right click, long press on touch): a new milestone on the day pressed
   * (ADR-0075), through the create dialog with the box checked and what the row implies, as drawing a task does.
   * @param {MouseEvent} e
   */
  openRowMenu(e) {
    const rowEl = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest(".ct-gantt__row[data-id]"));
    if (!rowEl || !this.canDrawMilestone()) return;
    e.preventDefault();
    const day = this.dayAt(e.clientX);
    const fmt = new Intl.DateTimeFormat(locale(), { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    void openMenu({
      point: { x: e.clientX, y: e.clientY },
      items: [{ label: t("gantt.newMilestone", { date: fmt.format(new Date(day * 86_400_000)) }), onSelect: () => this.newMilestone(rowEl, day) }],
    });
  }

  /**
   * Opens the create dialog for a milestone on a day of a row.
   * @param {HTMLElement} rowEl
   * @param {number} day
   */
  newMilestone(rowEl, day) {
    const type = this.page.type;
    const schema = this.page.schema;
    const box = this.gm.milestone;
    if (!type || !schema || !box) return;
    const record = this.page.view?.records.get(Number(rowEl.dataset.id));
    const groupKeys = this.page.config?.group.map((g) => g.field) ?? [];
    const initial = drawnTaskFields(this.gm, day, day + 1, record?.fields ?? null, groupKeys);
    // One date on both sides: the day (its start on date-times).
    initial[this.gm.end.key] = initial[this.gm.start.key];
    initial[box.key] = true;
    void openCreateRecord({ schema, type, projectId: this.page.projectId, initial }).catch((err) => showError(err));
  }

  /**
   * A bar's menu (right-click, or a long press on a touch screen): split the task at the day pressed or join the parts
   * around the pause pressed (ADR-0071), and the tasks it waits for, each to stop waiting for.
   * @param {MouseEvent} e
   */
  onContextMenu(e) {
    this.hideTip();
    // A long press on a touch screen opens the menu while the finger is down: its release is not a tap.
    this.press.menu = true;
    const hit = /** @type {Element} */ (e.target).closest("[data-link-task]");
    if (hit) {
      e.preventDefault();
      this.openLinkMenu(/** @type {SVGElement} */ (hit), e);
      return;
    }
    const barEl = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest("[data-task]"));
    if (!barEl) {
      this.openRowMenu(e);
      return;
    }
    const deps = this.gm.dependencies;
    const record = this.page.view?.records.get(Number(barEl.dataset.task));
    const kind = record ? this.milestoneItem(record) : null;
    if (!record || (!deps && !this.canSplit() && !kind)) return;
    e.preventDefault();
    /** @type {import("../../ui/popover.js").MenuItem[]} */
    const parts = kind ? [kind] : [];
    // Not while this task is saved. A long press on a touch screen starts a drag first, which the menu ends. A milestone
    // has no parts.
    if (this.canSplit() && !this.pending.has(record.id) && !isMilestone(record.fields, this.gm)) {
      const split = this.splitAtPoint(record, e.clientX);
      if (split) parts.push({ label: t("gantt.splitHere"), onSelect: () => void this.schedule(record, split, "split") });
      const bar = barOf(record.fields, this.gm);
      const part = bar ? partAt(bar, this.dayAt(e.clientX)) : null;
      const dates = splitDatesOf(record.fields, this.gm);
      const joined = part && "pause" in part && dates ? joinPause(dates, part.pause) : null;
      if (joined) parts.push({ label: t("gantt.joinParts"), onSelect: () => void this.schedule(record, joined, "joined") });
    }
    if (!deps) {
      if (parts.length) void openMenu({ point: { x: e.clientX, y: e.clientY }, items: parts });
      return;
    }
    const ups = upstreamOf(record.fields, this.gm);
    const nameOf = (/** @type {number} */ id) => this.taskName(id);
    void openMenu({
      point: { x: e.clientX, y: e.clientY },
      items: [
        ...parts,
        ...(parts.length ? [{ separator: true }] : []),
        ...(ups.length
        ? [
            { heading: t("gantt.waitsFor") },
            ...ups.flatMap((id) => [
              ...(this.canEditLinks() ? [{ label: t("gantt.editLinkTo", { task: nameOf(id) }), onSelect: () => void this.editLink(record, id) }] : []),
              {
                label: t("gantt.stopWaiting", { task: nameOf(id) }),
                onSelect: () => void this.removeLink(record, id),
              },
            ]),
          ]
        : [{ heading: t("gantt.waitsForNothing") }]),
      ],
    });
  }
}
