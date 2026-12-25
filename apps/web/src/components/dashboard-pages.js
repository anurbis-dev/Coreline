// "Pages…" (ADR-0103 slice 3): the dialog where the people who manage a place set its pinned dashboards (in order) and,
// for projects, the dashboard each role lands on. Changes are sent on Save, compared with the slots as stored then, so
// another manager's change in the meantime is not undone by accident.

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { forgetNav } from "../lib/dashboard-nav.js";
import { slotCandidates, slotRequests } from "../lib/dashboards.js";
import { h, render } from "../lib/dom.js";
import { FormError, errorText, openForm } from "../lib/form.js";
import { icon } from "../ui/icons.js";

/**
 * @typedef {import("../lib/dashboards.js").DashboardSummary} DashboardSummary
 * @typedef {import("../lib/dashboards.js").SlotState} SlotState
 * @typedef {{ id: number, name: string, scope: string, project: number | null, visibility: string }} SlotDashboard
 * @typedef {{ pins: { dashboard: SlotDashboard, position: number }[], defaults: { role: { key: string, name: string } | null, dashboard: SlotDashboard }[],
 *   roles: { key: string, name: string }[], studio: boolean }} Slots
 */

/** @param {number | null} place */
async function readSlots(place) {
  return /** @type {Slots} */ (await api("GET", `/dashboards/slots${place === null ? "" : `?project=${place}`}`));
}

/** @param {Slots} slots @returns {SlotState} */
function stateOf(slots) {
  return {
    pins: slots.pins.map((p) => p.dashboard.id),
    defaults: Object.fromEntries(slots.defaults.map((d) => [d.role?.key ?? "", d.dashboard.id])),
  };
}

/**
 * The ordered list of pins, edited in place: move up or down, take out, add one of the candidates.
 * @param {{ id: number, name: string }[]} start
 * @param {{ id: number, name: string }[]} candidates
 * @param {number} max
 */
function pinList(start, candidates, max) {
  let ids = start.map((p) => p.id);
  const names = new Map([...candidates, ...start].map((d) => [d.id, d.name || t("dashboard.pages.unnamed", { id: d.id })]));
  const el = h("div", { class: "ct-dash-pages__pins" });
  const draw = () => {
    const free = candidates.filter((d) => !ids.includes(d.id));
    const pick = h("select", { class: "ct-input", "aria-label": t("dashboard.pages.addPin") }, h("option", { value: "" }, t("dashboard.pages.choose")), free.map((d) => h("option", { value: String(d.id) }, d.name)));
    render(
      el,
      ids.length
        ? h(
            "ol",
            { class: "ct-dash-pages__list" },
            ids.map((id, i) =>
              h(
                "li",
                { class: "ct-dash-pages__row" },
                h("span", { class: "ct-dash-pages__name" }, names.get(id) ?? String(id)),
                h("button", { type: "button", class: "ct-tool", title: t("dashboard.pages.up"), "aria-label": t("dashboard.pages.up"), disabled: i === 0, onclick: () => ((ids = swap(ids, i, i - 1)), draw()) }, icon("arrow-up")),
                h("button", { type: "button", class: "ct-tool", title: t("dashboard.pages.down"), "aria-label": t("dashboard.pages.down"), disabled: i === ids.length - 1, onclick: () => ((ids = swap(ids, i, i + 1)), draw()) }, icon("arrow-down")),
                h("button", { type: "button", class: "ct-tool", title: t("dashboard.pages.unpin"), "aria-label": t("dashboard.pages.unpin"), onclick: () => ((ids = ids.filter((x) => x !== id)), draw()) }, icon("x")),
              ),
            ),
          )
        : h("p", { class: "ct-muted" }, t("dashboard.pages.noPins")),
      ids.length < max && free.length
        ? h(
            "div",
            { class: "ct-dash-pages__add" },
            pick,
            h(
              "button",
              {
                type: "button",
                class: "ct-button",
                onclick: () => {
                  if (!pick.value) return;
                  ids = [...ids, Number(pick.value)];
                  draw();
                },
              },
              t("dashboard.pages.pin"),
            ),
          )
        : ids.length >= max
          ? h("p", { class: "ct-muted" }, t("dashboard.pages.full", { count: max }))
          : null,
    );
  };
  draw();
  return { el, read: () => ids };
}

/** @param {number[]} list @param {number} a @param {number} b */
function swap(list, a, b) {
  const out = [...list];
  [out[a], out[b]] = [/** @type {number} */ (out[b]), /** @type {number} */ (out[a])];
  return out;
}

/**
 * Opens the dialog for a place. `scope`: a project page's ("project") or the studio page's ("studio"); `place`: the
 * slots' project (null: every project on a project page, the top bar on the studio's). `status` shows the read of the
 * slots and its failure on the page. Resolves when the dialog closes (true when something was saved).
 * @param {{ scope: "project" | "studio", place: number | null, project: number | null, dashboards: DashboardSummary[], status: HTMLElement,
 *   onSaved: () => void, onOtherPlace?: () => void }} o
 *   `onOtherPlace`: on a project page, opens the other place (this project / every project) when the reader manages both.
 * @returns {Promise<boolean>}
 */
export async function openPagesDialog(o) {
  o.status.classList.remove("ct-form__error");
  o.status.textContent = t("dashboard.pages.loading");
  let slots;
  try {
    slots = await readSlots(o.place);
    o.status.textContent = "";
  } catch (e) {
    o.status.textContent = t(errorMessageKey(e));
    o.status.classList.add("ct-form__error");
    return false;
  }
  const candidates = slotCandidates(o.dashboards, o.scope, o.place).map((d) => ({ id: d.id, name: d.name }));
  const start = stateOf(slots);
  const pins = pinList(
    slots.pins.map((p) => ({ id: p.dashboard.id, name: p.dashboard.name })),
    candidates,
    6,
  );
  /** @type {Map<number, string>} */
  const landingNames = new Map();
  for (const d of candidates) landingNames.set(d.id, d.name);
  for (const d of slots.defaults) if (!landingNames.has(d.dashboard.id)) landingNames.set(d.dashboard.id, d.dashboard.name || t("dashboard.pages.unnamed", { id: d.dashboard.id }));
  /** One select per role: none (the overview), or a dashboard. @param {string} role @param {string} label */
  const landingField = (role, label) => {
    const current = start.defaults[role] ?? null;
    const ids = [...new Set([...candidates.map((d) => d.id), ...(current !== null ? [current] : [])])];
    return /** @type {import("../lib/form.js").FormField} */ ({
      key: `landing:${role}`,
      label,
      type: "select",
      value: current === null ? "" : String(current),
      options: [{ value: "", label: role ? t("dashboard.pages.inherit") : t("dashboard.pages.overview") }, ...ids.map((id) => ({ value: String(id), label: landingNames.get(id) ?? String(id) }))],
    });
  };
  const where = o.scope === "studio" ? t("dashboard.pages.topBar") : o.place === null ? t("dashboard.pages.everyProject") : t("dashboard.pages.thisProject");
  // This project's slots, or every project's: one dialog at a time, switched by a button (studio-wide managers only).
  const other =
    o.scope === "project" && o.onOtherPlace && (o.place !== null ? slots.studio : true)
      ? h(
          "button",
          {
            type: "button",
            class: "ct-button ct-button--quiet",
            onclick: (/** @type {Event} */ e) => {
              /** @type {HTMLElement} */ (e.currentTarget)?.closest("dialog")?.close();
              o.onOtherPlace?.();
            },
          },
          o.place === null ? t("dashboard.pages.toThis") : t("dashboard.pages.toEvery"),
        )
      : null;
  /** @type {import("../lib/form.js").FormField[]} */
  const fields = [
    ...(other ? [/** @type {import("../lib/form.js").FormField} */ ({ key: "other", label: t("dashboard.pages.where"), type: "custom", element: h("div", { class: "ct-dash-pages__where" }, h("span", {}, where), other), read: () => null })] : []),
    { key: "pins", label: o.scope === "studio" ? t("dashboard.pages.pinsTop") : t("dashboard.pages.pins"), type: "custom", element: pins.el, read: pins.read, hint: t("dashboard.pages.pinsHint") },
    ...(o.scope === "project"
      ? [landingField("", t("dashboard.pages.landingEveryone")), ...slots.roles.map((r) => landingField(r.key, t("dashboard.pages.landingRole", { role: r.name })))]
      : []),
  ];
  return openForm({
    title: t("dashboard.pages.title", { where }),
    submitLabel: t("dashboard.pages.save"),
    columns: false,
    fields,
    submit: async (v) => {
      /** @type {SlotState} */
      const want = { pins: /** @type {number[]} */ (v.pins), defaults: {} };
      for (const [k, value] of Object.entries(v)) if (k.startsWith("landing:")) want.defaults[k.slice(8)] = value ? Number(value) : null;
      // Compared with the slots as stored now: what someone else changed meanwhile and this dialog did not touch stays.
      const now = stateOf(await readSlots(o.place));
      // A pin another manager added meanwhile stays, after the ones chosen here.
      const extra = now.pins.filter((id) => !start.pins.includes(id) && !want.pins.includes(id));
      const touched = { pins: [...want.pins, ...extra], defaults: Object.fromEntries(Object.entries(want.defaults).filter(([role, id]) => id !== (start.defaults[role] ?? null))) };
      const base = { pins: now.pins, defaults: Object.fromEntries(Object.keys(touched.defaults).map((role) => [role, now.defaults[role] ?? null])) };
      const requests = slotRequests(base, touched, o.place);
      let done = 0;
      try {
        for (const r of requests) {
          await api(r.method, r.path, r.body);
          done++;
        }
      } catch (e) {
        if (done) {
          forgetNav();
          o.onSaved();
        }
        throw new FormError(done ? t("dashboard.pages.partial", { done, total: requests.length, reason: errorText(e) }) : errorText(e));
      }
      forgetNav();
      if (requests.length) o.onSaved();
    },
  });
}
