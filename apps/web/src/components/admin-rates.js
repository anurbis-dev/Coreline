// Admin panel, rates section (ADR-0088): cost and bill rates with their effective dates, set on the records the money
// model's `rateFrom` paths reach (people, departments, whatever the studio chose), in the model's fallback order. For
// administrators and finance holders; the server refuses everyone else. Long lists get the panel's search box
// (admin-list-search.js). A change recomputes the costs of the logs it
// touches in the background: the follower's progress stays visible here until it is done (docs/ui-states.md, rule 4).

import { locale, t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, FormError, openForm } from "../lib/form.js";
import { checkRate, costCurrency, costingState, formatMoney, holdsFinance, moneyModelOf, nextRate, rateOn, ratesBySubject, rateSubjects, timeLogTypeOf } from "../lib/money.js";
import { loadSchema } from "../lib/schema.js";
import { button } from "./admin-schema.js";

/**
 * @typedef {import("../lib/money.js").Rate} Rate
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {{ id: number, name: string }} Subject
 */

/** How often the follower's status is read while it works. */
const POLL_MS = 1500;
/** Records listed per subject type; a studio with more uses the search box or the CLI. */
const SUBJECT_LIMIT = 500;

/** Today on the reader's calendar, `YYYY-MM-DD`. */
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** @param {string} day */
const formatDay = (day) => new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));

/**
 * @param {HTMLElement} el
 * @param {{ heading?: boolean }} [opts] `heading: false` when the page's own title already says "Rates"
 */
export async function renderRates(el, opts = {}) {
  const [schema, settings] = await Promise.all([loadSchema(), api("GET", "/ui-settings").then((r) => /** @type {Record<string, unknown>} */ (r.settings ?? {}))]);
  const title = opts.heading === false ? null : h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.rates")));
  if (!holdsFinance(settings)) return render(el, title, h("p", { class: "ct-muted" }, t("rates.financeOnly")));
  const model = moneyModelOf(settings);
  const logType = timeLogTypeOf(settings);
  if (!model || !logType) return render(el, title, h("p", { class: "ct-muted" }, t("rates.noModel")));
  const currency = costCurrency(schema, logType, model);
  const subjects = rateSubjects(schema, logType, model.rateFrom);
  if (!subjects.length) return render(el, title, h("p", { class: "ct-muted" }, t("rates.noSubjects")));

  // The records rates can be set on, per type, and every rate (the server lists at most 10,000).
  const lists = await Promise.all(
    subjects.map(async (s) => {
      const body = await api("POST", "/query", { type: s.type.key, limit: SUBJECT_LIMIT });
      const display = s.type.displayField;
      /** @type {Subject[]} */
      const records = (body.records ?? []).map((/** @type {{ id: number, fields: Record<string, unknown> }} */ r) => ({ id: r.id, name: display && r.fields[display] ? String(r.fields[display]) : `#${r.id}` }));
      records.sort((a, b) => a.name.localeCompare(b.name));
      return { ...s, records, more: Boolean(body.nextCursor) };
    }),
  );
  /** @type {Map<string, Rate[]>} */
  let rates = ratesBySubject((await api("GET", "/money/rates")).rates ?? []);

  const status = h("div", { class: "ct-rates__status", role: "status" });
  const message = h("p", { class: "ct-muted", role: "status" });
  const sections = h("div", { class: "ct-rates__sections" });
  /** @type {Set<string>} the subjects whose history is open */
  const open = new Set();
  let busy = false;

  // --- The cost follower's progress ------------------------------------------------------------------------------
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let watching = false;
  const poll = async () => {
    timer = undefined;
    if (!el.isConnected) return;
    /** @type {ReturnType<typeof costingState>} */
    let s;
    try {
      s = costingState(await api("GET", "/money/status"));
    } catch (e) {
      // A failed read is said as such; the next one tries again while a change is being worked through.
      render(status, h("p", { class: "ct-form__error", role: "alert" }, t("rates.statusFailed", { error: errorText(e) })));
      if (watching) timer = setTimeout(poll, POLL_MS * 2);
      return;
    }
    if (s.kind === "working") {
      render(status, h("p", { class: "ct-rates__working" }, h("span", { class: "ct-field__spinner", "aria-hidden": "true" }), s.count ? t("rates.recomputing", { count: s.count }) : t("rates.recomputingStart")));
      watching = true;
      timer = setTimeout(poll, POLL_MS);
      return;
    }
    if (s.kind === "off") render(status, h("p", { class: "ct-rates__off" }, t("rates.costingOff", { reason: s.text })));
    else if (s.kind === "problem") render(status, h("p", { class: "ct-form__error", role: "alert" }, t("rates.costingProblem", { problem: s.text })));
    else render(status, watching ? h("p", { class: "ct-rates__done" }, t("rates.upToDate")) : null);
    watching = false;
  };
  const watch = () => {
    watching = true;
    if (timer !== undefined) clearTimeout(timer);
    void poll();
  };

  // --- Changes -----------------------------------------------------------------------------------------------------
  /**
   * Runs one change; the list is read again from the server after it, and the follower watched until it is done.
   * @param {string} working
   * @param {() => Promise<unknown>} call
   * @param {string} done
   */
  const change = async (working, call, done) => {
    if (busy) return false;
    busy = true;
    message.className = "ct-muted";
    message.setAttribute("role", "status");
    message.textContent = working;
    try {
      await call();
      rates = ratesBySubject((await api("GET", "/money/rates")).rates ?? []);
      message.textContent = done;
      watch();
      return true;
    } catch (e) {
      message.className = "ct-form__error";
      message.setAttribute("role", "alert");
      message.textContent = errorText(e);
      return false;
    } finally {
      busy = false;
      draw();
    }
  };

  /**
   * The rate dialog: a new rate from a date; the same date replaces the rate set for it.
   * @param {EntityType} type
   * @param {Subject} subject
   * @param {Rate | null} from a rate to start from
   */
  const editRate = (type, subject, from) =>
    openForm({
      title: t("rates.setTitle", { name: subject.name }),
      submitLabel: t("rates.save"),
      fields: [
        { key: "effectiveFrom", label: t("rates.effectiveFrom"), type: "date", required: true, value: today(), hint: t("rates.effectiveFromHint") },
        { key: "cost", label: t("rates.cost", { currency }), type: "text", required: true, value: from ? Number(from.cost) : "", placeholder: "0.00" },
        {
          key: "unit",
          label: t("rates.unit"),
          type: "select",
          value: from?.unit ?? "hour",
          options: [
            { value: "hour", label: t("rates.perHour") },
            { value: "day", label: t("rates.perDay", { hours: model.hoursPerDay }) },
          ],
        },
        { key: "bill", label: t("rates.bill", { currency }), type: "text", value: from?.bill ? Number(from.bill) : "", hint: t("rates.billHint") },
        { key: "note", label: t("rates.note"), type: "text", value: "" },
      ],
      submit: async (v) => {
        const r = checkRate(v);
        if (!r.ok) throw new FormError(t(r.error));
        const ok = await change(
          t("rates.saving", { name: subject.name }),
          () => api("PUT", "/money/rates", { subject: { type: type.key, id: subject.id }, ...r.value }),
          t("rates.saved", { name: subject.name, date: formatDay(r.value.effectiveFrom) }),
        );
        // The dialog stays open with the reason when the server refused.
        if (!ok) throw new FormError(message.textContent ?? "");
      },
    });

  /**
   * @param {Subject} subject
   * @param {Rate} rate
   */
  const removeRate = (subject, rate) =>
    confirmAction(t("rates.deleteTitle"), t("rates.deleteText", { name: subject.name, date: formatDay(rate.effectiveFrom) }), t("rates.delete"), async () => {
      const ok = await change(t("rates.deleting"), () => api("DELETE", `/money/rates/${rate.id}`), t("rates.deleted", { name: subject.name, date: formatDay(rate.effectiveFrom) }));
      if (!ok) throw new FormError(message.textContent ?? "");
    });

  /** @param {Rate} r */
  const amount = (r) => `${formatMoney(r.cost, currency, { maxDecimals: 4 })} ${t(r.unit === "day" ? "rates.slashDay" : "rates.slashHour")}`;

  // --- Drawing -----------------------------------------------------------------------------------------------------
  const draw = () => {
    const day = today();
    render(
      sections,
      lists.map((s, i) => {
        const shown = s.records;
        return h(
          "section",
          { class: "ct-rates__section", "aria-label": s.type.labelPlural },
          h("h3", { class: "ct-rates__heading" }, s.type.labelPlural, h("span", { class: "ct-muted ct-rates__order" }, i === 0 ? t("rates.orderFirst") : t("rates.orderThen"))),
          h(
            "ul",
            { class: "ct-list ct-rates__list" },
            shown.length
              ? shown.map((subject) => {
                  const key = `${s.type.key}:${subject.id}`;
                  const history = rates.get(key) ?? [];
                  const now = rateOn(history, day);
                  const next = nextRate(history, day);
                  const expanded = open.has(key);
                  return h(
                    "li",
                    { class: "ct-list__item ct-rates__item" },
                    h(
                      "div",
                      { class: "ct-rates__row" },
                      h("span", { class: "ct-admin__name ct-rates__name" }, subject.name),
                      h(
                        "span",
                        { class: "ct-rates__current" },
                        now ? h("span", { class: "ct-num" }, amount(now)) : h("span", { class: "ct-muted" }, t(history.length ? "rates.notYet" : "rates.none")),
                        now ? h("span", { class: "ct-muted ct-rates__since" }, t("rates.since", { date: formatDay(now.effectiveFrom) })) : null,
                        now?.bill ? h("span", { class: "ct-muted ct-num ct-rates__bill" }, t("rates.billShort", { amount: formatMoney(now.bill, currency, { maxDecimals: 4 }) })) : null,
                        next ? h("span", { class: "ct-badge" }, t("rates.nextOn", { amount: amount(next), date: formatDay(next.effectiveFrom) })) : null,
                      ),
                      h(
                        "span",
                        { class: "ct-admin__actions" },
                        history.length
                          ? h(
                              "button",
                              {
                                type: "button",
                                class: "ct-button ct-button--quiet",
                                "aria-expanded": String(expanded),
                                onclick: () => {
                                  if (expanded) open.delete(key);
                                  else open.add(key);
                                  draw();
                                },
                              },
                              t("rates.history", { count: history.length }),
                            )
                          : null,
                        button(t("rates.set"), () => void editRate(s.type, subject, now ?? next)),
                      ),
                    ),
                    expanded
                      ? h(
                          "ol",
                          { class: "ct-rates__history" },
                          history.map((r) =>
                            h(
                              "li",
                              { class: `ct-rates__entry${r === now ? " ct-rates__entry--current" : ""}` },
                              h("span", { class: "ct-num" }, formatDay(r.effectiveFrom)),
                              h("span", { class: "ct-num" }, amount(r)),
                              h("span", { class: "ct-muted ct-num ct-rates__entry-bill" }, r.bill ? t("rates.billShort", { amount: formatMoney(r.bill, currency, { maxDecimals: 4 }) }) : ""),
                              h("span", { class: "ct-muted ct-rates__note" }, r.note),
                              button(t("rates.delete"), () => void removeRate(subject, r), "ct-button--quiet ct-rates__delete"),
                            ),
                          ),
                        )
                      : null,
                  );
                })
              : [h("li", { class: "ct-list__item ct-muted" }, t("rates.noRecords", { type: s.type.labelPlural }))],
          ),
          s.more ? h("p", { class: "ct-muted ct-form__hint" }, t("rates.more", { count: SUBJECT_LIMIT })) : null,
        );
      }),
    );
    el.querySelectorAll(".ct-rates__sections button").forEach((b) => ((/** @type {HTMLButtonElement} */ (b)).disabled = busy));
  };

  draw();
  render(el, title, h("p", { class: "ct-muted" }, t("rates.intro", { currency, hours: model.hoursPerDay })), status, message, sections);
  void poll();
}
