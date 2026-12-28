// Admin panel, calendar section (ADR-0071 amendment "holidays"): the studio's holidays, days off on top of weekends.
// The Gantt's working days, task moves by working days and the workload's capacity skip them. One holiday is added or
// removed at a time on the server, so two administrators editing at once both keep their changes.

import { locale, t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText } from "../lib/form.js";
import { forgetUiSettings } from "../lib/ui-settings.js";
import { button } from "./admin-schema.js";

/** @typedef {{ date: string, name: string, yearly?: boolean }} Holiday */

/** @param {string} date "YYYY-MM-DD" */
const formatDay = (date) => new Intl.DateTimeFormat(locale(), { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));

/** @param {string} date */
const formatYearly = (date) => new Intl.DateTimeFormat(locale(), { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));

/** @param {HTMLElement} el */
export async function renderCalendar(el) {
  /** @type {Holiday[]} */
  let holidays = (await api("GET", "/calendar/holidays")).holidays ?? [];
  const status = h("p", { class: "ct-muted", role: "status" });
  const list = h("ul", { class: "ct-list" });
  const date = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input", type: "date", required: true, "aria-label": t("calendar.date") }));
  const name = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input", type: "text", required: true, maxlength: 100, placeholder: t("calendar.namePlaceholder"), "aria-label": t("calendar.name") }));
  const yearly = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox" }));
  let busy = false;

  /**
   * Runs one change with its state shown until the server answers; the list is redrawn from the answer.
   * @param {string} working
   * @param {() => Promise<{ holidays: Holiday[] }>} call
   * @param {string} done
   */
  const change = async (working, call, done) => {
    if (busy) return false;
    busy = true;
    el.querySelectorAll("button").forEach((b) => (b.disabled = true));
    status.className = "ct-muted";
    status.setAttribute("role", "status");
    status.textContent = working;
    try {
      holidays = (await call()).holidays;
      // Screens draw working days from the ui settings: the next load takes the new list.
      forgetUiSettings();
      status.textContent = done;
      return true;
    } catch (e) {
      status.className = "ct-form__error";
      status.setAttribute("role", "alert");
      status.textContent = errorText(e);
      return false;
    } finally {
      busy = false;
      draw();
    }
  };

  const draw = () => {
    render(
      list,
      holidays.length
        ? holidays.map((x) =>
            h(
              "li",
              { class: "ct-list__item ct-admin__item" },
              h(
                "div",
                { class: "ct-admin__main" },
                h("span", { class: "ct-admin__name" }, x.name),
                h("span", { class: "ct-muted ct-num" }, x.yearly ? formatYearly(x.date) : formatDay(x.date)),
                x.yearly ? h("span", { class: "ct-badge" }, t("calendar.yearlyBadge", { year: x.date.slice(0, 4) })) : null,
              ),
              h(
                "div",
                { class: "ct-admin__actions" },
                button(t("form.remove"), () => void change(t("calendar.removing", { name: x.name }), () => api("DELETE", `/calendar/holidays/${x.date}`), t("calendar.removed", { name: x.name }))),
              ),
            ),
          )
        : [h("li", { class: "ct-list__item ct-muted" }, t("calendar.empty"))],
    );
    el.querySelectorAll("button").forEach((b) => (b.disabled = busy));
  };

  const add = async (/** @type {Event} */ e) => {
    e.preventDefault();
    if (!date.value || !name.value.trim()) {
      status.className = "ct-form__error";
      status.setAttribute("role", "alert");
      status.textContent = t("calendar.needDateAndName");
      return;
    }
    const body = { date: date.value, name: name.value.trim(), ...(yearly.checked ? { yearly: true } : {}) };
    const ok = await change(t("calendar.saving"), () => api("POST", "/calendar/holidays", body), t("calendar.added", { name: body.name }));
    if (ok) {
      name.value = "";
      yearly.checked = false;
    }
  };

  draw();
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.calendar"))),
    h("p", { class: "ct-muted" }, t("calendar.intro")),
    h(
      "form",
      { class: "ct-calendar__add", onsubmit: add },
      date,
      name,
      h("label", { class: "ct-check" }, yearly, h("span", {}, t("calendar.yearly"))),
      h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("calendar.add")),
    ),
    status,
    list,
  );
}
