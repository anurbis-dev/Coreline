// The "Add chart" form of the project overview (ADR-0063): the type, the kind of chart, the field to group by (a date
// and a bucket for a line), and the measure. Its choices depend on each other, so it is one custom form field.

import { t } from "../i18n/index.js";
import { CHART_BUCKETS, CHART_DISPLAYS, CHART_OPS, groupFields, measureFields } from "../lib/charts.js";
import { h, render } from "../lib/dom.js";
import { FormError } from "../lib/form.js";

/**
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/charts.js").ChartChoice} ChartChoice
 */

let ids = 0;

/**
 * @param {string} label
 * @param {HTMLSelectElement} select
 */
function labelled(label, select) {
  select.id = `ct-chart-${++ids}`;
  return h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: select.id }, label), select);
}

/**
 * @param {HTMLSelectElement} select
 * @param {{ value: string, label: string }[]} options
 */
function fill(select, options) {
  const was = select.value;
  render(select, ...options.map((o) => h("option", { value: o.value }, o.label)));
  if (options.some((o) => o.value === was)) select.value = was;
}

/**
 * The chart's choices as one form field.
 * @param {EntityType[]} types the project's types a chart can count
 * @returns {{ element: HTMLElement, read: () => ChartChoice }}
 */
export function chartEditor(types) {
  const type = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input", required: true }));
  const display = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input" }));
  const field = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input", required: true }));
  const bucket = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input" }));
  const op = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input" }));
  const measure = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input" }));
  fill(type, types.map((x) => ({ value: x.key, label: x.labelPlural })));
  fill(display, CHART_DISPLAYS.map((d) => ({ value: d, label: t(`chart.display.${d}`) })));
  fill(bucket, CHART_BUCKETS.map((b) => ({ value: b, label: t(`chart.bucket.${b}`) })));
  bucket.value = "week";
  const bucketRow = labelled(t("chart.bucket"), bucket);
  const measureRow = labelled(t("chart.measureField"), measure);
  const fieldRow = labelled(t("chart.groupBy"), field);
  const none = h("p", { class: "ct-form__hint ct-muted" });

  const refresh = () => {
    const x = types.find((y) => y.key === type.value);
    const fields = x ? x.fields : [];
    const line = display.value === "line";
    const groups = groupFields(fields, line ? "line" : "bar");
    fill(field, groups.map((f) => ({ value: f.key, label: f.label })));
    const numbers = measureFields(fields);
    fill(measure, numbers.map((f) => ({ value: f.key, label: f.label })));
    // A pie shows shares, which an average has not.
    fill(op, CHART_OPS.filter((o) => o === "count" || (numbers.length && !(o === "avg" && display.value === "pie"))).map((o) => ({ value: o, label: t(`chart.op.${o}`) })));
    bucketRow.hidden = !line;
    measureRow.hidden = op.value === "count";
    none.textContent = groups.length ? "" : t(line ? "chart.noDates" : "chart.noGroups");
    none.hidden = Boolean(groups.length);
  };
  for (const s of [type, display, op]) s.addEventListener("change", refresh);
  refresh();

  const element = h(
    "div",
    { class: "ct-chart-form" },
    labelled(t("chart.type"), type),
    labelled(t("chart.display"), display),
    fieldRow,
    none,
    bucketRow,
    labelled(t("chart.measure"), op),
    measureRow,
  );
  return {
    element,
    read: () => {
      if (!type.value || !field.value) throw new FormError(t(display.value === "line" ? "chart.noDates" : "chart.noGroups"));
      const o = /** @type {ChartChoice["op"]} */ (op.value);
      if (o !== "count" && !measure.value) throw new FormError(t("chart.noMeasure"));
      return /** @type {ChartChoice} */ ({
        type: type.value,
        display: /** @type {ChartChoice["display"]} */ (display.value),
        field: field.value,
        ...(display.value === "line" ? { bucket: /** @type {ChartChoice["bucket"]} */ (bucket.value) } : {}),
        op: o,
        ...(o === "count" ? {} : { measure: measure.value }),
      });
    },
  };
}
