// One cell of the workload grid opened (ADR-0064 amendment of 2026-12-22): the grid's sums at once, then the tasks
// behind the week and the person's bookings in it, read when the cell is opened. The workload page and a dashboard's
// heatmap (ADR-0074) open the same popover.

import { locale, t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { recordHref } from "../lib/record-paths.js";
import { choicesOf } from "../lib/schema.js";
import { openPopover } from "../ui/popover.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/ui-settings.js").WorkloadModel} WorkloadModel
 * @typedef {import("../lib/ui-settings.js").TasksModel} TasksModel
 * @typedef {{ capacity: number, taskDays: number, booked: number, leave: number, load: number | null, over: boolean, count: number }} Cell
 * @typedef {{ id: number, projectId: number | null, fields: Record<string, unknown> }} BookingRecord
 * @typedef {{ week: string, cell: Cell, tasks: { id: number, name: string | null, projectId: number | null, days: number }[], more: number, bookings: BookingRecord[] }} CellDetail
 */

/**
 * The tasks behind a week and the person's bookings in it, read when the cell is opened: the grid holds sums only.
 * The popover says "Loading…" meanwhile, and a failed read says so with Try again.
 * @param {{ anchor: HTMLElement, schema: Schema, model: WorkloadModel, tasks: TasksModel, person: { id: number, name: string }, cell: Cell, week: string, projectId: number | null }} where
 *   `projectId`: the project the grid was read in, or null for the studio's
 */
export function openWorkloadCell({ anchor, schema, model, tasks: tm, person, cell, week, projectId }) {
  const fmt = new Intl.DateTimeFormat(locale(), { day: "numeric", month: "short", timeZone: "UTC" });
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
      ...(projectId !== null ? { project: projectId } : {}),
    }).then(
      (/** @type {CellDetail} */ detail) => {
        box.removeAttribute("aria-busy");
        if (box.isConnected) render(box, title, sums(detail.cell), drawDetail(schema, model, tm, detail, projectId));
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
 * @param {Schema} schema
 * @param {WorkloadModel} model
 * @param {TasksModel} tm
 * @param {CellDetail} detail
 * @param {number | null} projectId
 */
function drawDetail(schema, model, tm, detail, projectId) {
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
              h("a", { href: recordHref(schema, { type: tm.type, id: x.id }, x.projectId ?? projectId) }, x.name ?? `#${x.id}`),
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
