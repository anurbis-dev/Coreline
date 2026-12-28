// A project's budget (ADR-0088, section 9), at /projects/:project/budget, for finance holders: budget, spent, remaining
// and burn; the cumulative weekly cost against the budget line; per budgeted type its records most over budget first;
// time logged without a cost and logs still waiting for the cost follower. The figures come from
// `GET /api/money/budget` under the reader's rights. They are read again when a time log or a budget field changes
// (ADR-0048 aggregates_stale), at most every few seconds: a rate change can recompute thousands of logs, each one an
// event, and one read covers them all.

import { locale, t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { linePath } from "../lib/charts.js";
import { budgetTone, burnChart, burnPercent, formatMoney, holdsFinance, hoursText, moneyModelOf, timeLogTypeOf } from "../lib/money.js";
import { recordHref } from "../lib/overview.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { createStaleWatch } from "../lib/stale-watch.js";

/**
 * @typedef {{ budget: number | null, spent: number, remaining: number | null, variance: number | null, burn: number | null, seconds: number }} Figures
 * @typedef {Figures & { record: { type: string, id: number }, name: string | null }} Row
 * @typedef {{ project: { id: number, name: string | null }, configured: boolean, reason?: string, currency?: string, decimals?: number,
 *   total?: Figures & { logs: number }, unrated?: { logs: number, seconds: number }, pending?: number,
 *   weeks?: import("../lib/money.js").BudgetWeek[], types?: { type: string, field: string, path: string, rows: Row[], truncated: boolean }[] }} Report
 */

/** The report is read again at most this often while changes keep coming (see the header). */
const REREAD_MS = 3000;
/** "Loading…" is shown only after this long, so a quick answer does not blink (docs/ui-states.md, rule 9). */
const QUIET_MS = 300;

/** @param {string} day */
const formatDay = (day) => new Intl.DateTimeFormat(locale(), { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));

export class CtBudget extends HTMLElement {
  /** @type {{ project?: string }} */
  params = {};
  /** @type {Report | null} the last answer, kept on screen while a new one loads */
  report = null;
  /** @type {string | null} */
  error = null;
  loading = false;
  ticket = 0;
  /** @type {import("../lib/schema.js").Schema | null} */
  schema = null;
  /** @type {string | null} */
  logType = null;
  status = h("div", { class: "ct-budget__status", role: "status" });
  body = h("div", { class: "ct-budget__body" });
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  quiet = undefined;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  later = undefined;
  lastRead = 0;
  watch = createStaleWatch(() => this.stale());

  get projectId() {
    return Number(this.params.project);
  }

  connectedCallback() {
    document.title = `${t("budget.title")} · ${t("app.name")}`;
    this.open();
  }

  /**
   * Reads the schema and the reader's settings from the server: the stored copy could predate a new finance role, and
   * "for finance holders" is shown only when the server said so (docs/ui-states.md, rule 1).
   */
  open() {
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    Promise.all([loadSchema(this.projectId), api("GET", "/ui-settings").then((r) => /** @type {Record<string, unknown>} */ (r.settings ?? {}))]).then(
      ([schema, ui]) => this.start(schema, ui),
      (e) => {
        if (!this.isConnected) return;
        render(
          this,
          h("p", { class: "ct-form__error", role: "alert" }, t("budget.loadFailed", { error: t(errorMessageKey(e)) }), " ", h("button", { type: "button", class: "ct-button", onclick: () => this.open() }, t("budget.retry"))),
        );
      },
    );
  }

  disconnectedCallback() {
    this.watch.stop();
    this.ticket++;
    clearTimeout(this.quiet);
    clearTimeout(this.later);
  }

  /**
   * @param {import("../lib/schema.js").Schema} schema
   * @param {Record<string, unknown>} ui
   */
  start(schema, ui) {
    if (!this.isConnected) return;
    this.schema = schema;
    const title = h("h1", { class: "ct-page-title", tabindex: "-1" }, t("budget.title"));
    // Without the ability the server answers 403; the page says why instead of showing an empty frame.
    if (!holdsFinance(ui)) return render(this, h("div", { class: "ct-budget" }, title, h("p", { class: "ct-muted" }, t("budget.financeOnly"))));
    const model = moneyModelOf(ui);
    this.logType = timeLogTypeOf(ui);
    this.costField = model?.cost ?? null;
    render(this, h("div", { class: "ct-budget" }, title, this.status, this.body));
    // Time logs of any project and the budget fields along the model's paths: the report changes with either.
    if (this.logType && model) this.watch.set(this.logType, model.budgets.map((b) => `${b.path}.${b.field}`), undefined);
    this.load();
  }

  /** A change the report depends on: read again now, or once the last read is old enough. */
  stale() {
    const wait = this.lastRead + REREAD_MS - Date.now();
    if (wait <= 0 || !this.report) return this.load();
    if (this.later === undefined) {
      this.later = setTimeout(() => {
        this.later = undefined;
        this.load();
      }, wait);
    }
  }

  load() {
    const ticket = ++this.ticket;
    this.lastRead = Date.now();
    this.loading = true;
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => this.drawStatus(), QUIET_MS);
    api("GET", `/money/budget?project=${this.projectId}`).then(
      (/** @type {Report} */ report) => {
        if (ticket !== this.ticket) return;
        this.report = report;
        this.error = null;
        this.done();
      },
      (e) => {
        if (ticket !== this.ticket) return;
        this.error = t(errorMessageKey(e));
        this.done();
      },
    );
  }

  done() {
    this.loading = false;
    clearTimeout(this.quiet);
    this.draw();
  }

  /** Loading keeps the last answer on screen and says so; an error says it beside what was shown last, with Retry. */
  drawStatus() {
    if (this.loading) {
      render(this.status, h("p", { class: "ct-muted" }, this.report ? t("budget.updating") : t("app.loading")));
      return;
    }
    render(
      this.status,
      this.error
        ? h(
            "p",
            { class: "ct-form__error ct-budget__error", role: "alert" },
            t(this.report ? "budget.refreshFailed" : "budget.loadFailed", { error: this.error }),
            " ",
            h("button", { type: "button", class: "ct-button", onclick: () => this.load() }, t("budget.retry")),
          )
        : null,
    );
  }

  draw() {
    this.drawStatus();
    const r = this.report;
    if (!r) return render(this.body);
    if (!r.configured || !r.total || !r.currency) {
      return render(this.body, h("div", { class: "ct-budget__empty" }, h("p", {}, t("budget.notConfigured")), r.reason ? h("p", { class: "ct-muted" }, r.reason) : null));
    }
    const currency = r.currency;
    const money = (/** @type {number | null | undefined} */ n) => (n === null || n === undefined ? "—" : formatMoney(n, currency));
    render(
      this.body,
      this.cards(r.total, money),
      this.notices(r),
      this.chart(r, money),
      (r.types ?? []).map((x) => this.table(x, money)),
    );
  }

  /**
   * Budget, spent, remaining, burn.
   * @param {Figures & { logs: number }} total
   * @param {(n: number | null | undefined) => string} money
   */
  cards(total, money) {
    const tone = budgetTone(total);
    const pct = burnPercent(total.burn);
    const card = (/** @type {string} */ label, /** @type {Node | string} */ value, /** @type {Node | string | null} */ note, extra = "") =>
      h("div", { class: `ct-budget__card${extra}` }, h("p", { class: "ct-budget__label" }, label), h("p", { class: "ct-num ct-budget__value" }, value), note ? h("p", { class: "ct-muted ct-budget__note" }, note) : null);
    const bar = h("span", { class: "ct-budget__bar-fill" });
    bar.style.width = `${Math.min(100, Math.max(0, pct ?? 0))}%`;
    return h(
      "div",
      { class: "ct-budget__cards" },
      card(t("budget.budget"), total.budget === null ? t("budget.noBudget") : money(total.budget), total.budget === null ? t("budget.noBudgetHint") : null, total.budget === null ? " ct-budget__card--none" : ""),
      card(t("budget.spent"), money(total.spent), t("budget.hours", { hours: hoursText(total.seconds), count: total.logs })),
      card(
        tone === "over" ? t("budget.over") : t("budget.remaining"),
        total.remaining === null ? "—" : money(tone === "over" ? total.variance : total.remaining),
        null,
        tone === "over" ? " ct-budget__card--over" : "",
      ),
      card(
        t("budget.burn"),
        pct === null ? "—" : `${pct}%`,
        pct === null ? null : h("span", { class: `ct-budget__bar ct-budget__bar--${tone}`, role: "img", "aria-label": t("budget.burnLabel", { pct }) }, bar),
        tone === "over" ? " ct-budget__card--over" : tone === "near" ? " ct-budget__card--near" : "",
      ),
    );
  }

  /**
   * Time logged without a cost, and logs still being costed.
   * @param {Report} r
   */
  notices(r) {
    const out = [];
    if (r.pending) {
      out.push(h("p", { class: "ct-budget__notice" }, h("span", { class: "ct-field__spinner", "aria-hidden": "true" }), t("budget.pending", { count: r.pending })));
    }
    if (r.unrated?.logs) {
      const href = this.unratedHref();
      out.push(
        h(
          "p",
          { class: "ct-budget__notice ct-budget__notice--warn" },
          t("budget.unrated", { hours: hoursText(r.unrated.seconds), count: r.unrated.logs }),
          href ? [" ", h("a", { class: "ct-link", href }, t("budget.showLogs"))] : null,
        ),
      );
    }
    return out.length ? h("div", { class: "ct-budget__notices" }, out) : null;
  }

  /** The project's time logs without a cost, in their grid. */
  unratedHref() {
    const type = this.logType ? entityType(/** @type {import("../lib/schema.js").Schema} */ (this.schema), this.logType) : null;
    const cost = this.costField;
    if (!type || !cost) return null;
    return `/projects/${this.projectId}/${encodeURIComponent(type.key)}?f=${encodeURIComponent(JSON.stringify({ field: cost, op: "is_null" }))}`;
  }

  /** @type {string | null} the cost field's key, from the money model */
  costField = null;

  /**
   * The cumulative weekly cost against the budget line.
   * @param {Report} r
   * @param {(n: number | null | undefined) => string} money
   */
  chart(r, money) {
    const c = burnChart(r.weeks, r.total?.budget);
    const heading = h("h2", { class: "ct-section-title" }, t("budget.chartTitle"));
    if (!c.dates.length) return h("section", { class: "ct-budget__section" }, heading, h("p", { class: "ct-muted" }, t("budget.noLogs")));
    const W = 600;
    const H = 160;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("class", "ct-chart__line ct-budget__chart");
    svg.setAttribute("aria-hidden", "true");
    const path = (/** @type {string} */ d, /** @type {string} */ cls, /** @type {string} */ color) => {
      const p = document.createElementNS(ns, "path");
      p.setAttribute("d", d);
      p.setAttribute("transform", "translate(0 2)");
      p.setAttribute("class", cls);
      p.style.stroke = color;
      svg.append(p);
      return p;
    };
    path(`M0 ${H}H${W}`, "ct-chart__axis", "var(--ct-border)");
    const spentColor = "var(--ct-series-1)";
    const budgetColor = "var(--ct-text-muted)";
    if (c.budget !== null) path(linePath(c.dates.map((_, i) => ({ value: i, n: c.budget })), W, H - 4, c.max), "ct-chart__stroke ct-chart__stroke--dashed", budgetColor);
    const d = linePath(c.spent.map((n, i) => ({ value: i, n })), W, H - 4, c.max);
    path(d, "ct-chart__stroke", spentColor);
    if (c.dates.length <= 60) path(d.replace(/[ML]([\d.]+) ([\d.]+)/g, "M$1 $2h0"), "ct-chart__marks", spentColor);
    const step = c.dates.length > 1 ? W / (c.dates.length - 1) : W;
    for (const [i, date] of c.dates.entries()) {
      const x = c.dates.length > 1 ? i * step : W / 2;
      const col = document.createElementNS(ns, "rect");
      col.setAttribute("x", String(Math.max(0, x - step / 2)));
      col.setAttribute("width", String(step));
      col.setAttribute("y", "0");
      col.setAttribute("height", String(H));
      col.setAttribute("class", "ct-chart__hit");
      const tip = document.createElementNS(ns, "title");
      tip.textContent = t("budget.weekTip", { week: formatDay(date), spent: money(c.spent[i]), weekCost: money(r.weeks?.[i]?.cost) });
      col.append(tip);
      svg.append(col);
    }
    const dot = (/** @type {string} */ color, dashed = false) => {
      const el = h("span", { class: `ct-overview__dot${dashed ? " ct-budget__dot--dashed" : ""}`, "aria-hidden": "true" });
      el.style.background = dashed ? "transparent" : color;
      el.style.borderColor = color;
      return el;
    };
    const first = c.dates[0];
    const last = c.dates[c.dates.length - 1];
    return h(
      "section",
      { class: "ct-budget__section" },
      heading,
      h(
        "div",
        { class: "ct-chart__line-wrap" },
        h("span", { class: "ct-num ct-muted ct-chart__max" }, money(c.max)),
        svg,
        h("div", { class: "ct-chart__dates ct-num ct-muted" }, h("span", {}, first ? formatDay(first) : ""), h("span", {}, last && last !== first ? formatDay(last) : "")),
      ),
      h(
        "ul",
        { class: "ct-overview__legend ct-chart__series-legend" },
        h("li", {}, dot(spentColor), t("budget.legendSpent")),
        c.budget !== null ? h("li", {}, dot(budgetColor, true), t("budget.legendBudget", { amount: money(c.budget) })) : null,
      ),
      h(
        "div",
        { class: "ct-visually-hidden" },
        h(
          "table",
          {},
          h("caption", {}, t("budget.chartTitle")),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, t("budget.week")), h("th", { scope: "col" }, t("budget.weekCost")), h("th", { scope: "col" }, t("budget.legendSpent")))),
          h("tbody", {}, c.dates.map((day, i) => h("tr", {}, h("th", { scope: "row" }, formatDay(day)), h("td", {}, money(r.weeks?.[i]?.cost)), h("td", {}, money(c.spent[i]))))),
        ),
      ),
    );
  }

  /**
   * One budgeted type's records, most over budget first; on a phone each row is a card.
   * @param {{ type: string, field: string, rows: Row[], truncated: boolean }} x
   * @param {(n: number | null | undefined) => string} money
   */
  table(x, money) {
    const type = this.schema ? entityType(this.schema, x.type) : null;
    const label = type?.labelPlural ?? x.type;
    const over = x.rows.filter((row) => budgetTone(row) === "over").length;
    const heading = h("h2", { class: "ct-section-title ct-budget__type-title" }, label, over ? h("span", { class: "ct-badge ct-budget__over-badge" }, t("budget.overCount", { count: over })) : null);
    if (!x.rows.length) return h("section", { class: "ct-budget__section" }, heading, h("p", { class: "ct-muted" }, t("budget.noRows", { type: label })));
    const cols = [t("budget.colBudget"), t("budget.spent"), t("budget.remaining"), t("budget.colVariance"), t("budget.burn")];
    const cell = (/** @type {number} */ i, /** @type {Node | string} */ value, extra = "") => h("td", { class: `ct-num${extra}`, "data-label": cols[i] }, value);
    return h(
      "section",
      { class: "ct-budget__section" },
      heading,
      h(
        "div",
        { class: "ct-budget__table-wrap" },
        h(
          "table",
          { class: "ct-budget__table" },
          h("caption", { class: "ct-visually-hidden" }, label),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, t("budget.colName")), cols.map((c) => h("th", { scope: "col", class: "ct-num" }, c)))),
          h(
            "tbody",
            {},
            x.rows.map((row) => {
              const tone = budgetTone(row);
              const pct = burnPercent(row.burn);
              return h(
                "tr",
                { class: `ct-budget__row ct-budget__row--${tone}` },
                h("th", { scope: "row" }, h("a", { class: "ct-link", href: recordHref(row.record, this.projectId, type) }, row.name ?? `#${row.record.id}`)),
                cell(0, row.budget === null ? h("span", { class: "ct-muted" }, t("budget.noBudgetShort")) : money(row.budget)),
                cell(1, money(row.spent)),
                cell(2, money(row.remaining)),
                cell(3, row.variance === null ? "—" : `${row.variance > 0 ? "+" : ""}${money(row.variance)}`, tone === "over" ? " ct-budget__over" : ""),
                cell(4, pct === null ? "—" : `${pct}%`, tone === "over" ? " ct-budget__over" : tone === "near" ? " ct-budget__near" : ""),
              );
            }),
          ),
        ),
      ),
      x.truncated ? h("p", { class: "ct-muted ct-form__hint" }, t("budget.truncated", { count: x.rows.length })) : null,
    );
  }
}
