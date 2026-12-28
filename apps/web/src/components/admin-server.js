// Admin panel, server sections: settings (ADR-0015: upload limits, media processing, original retention) and
// storage (ADR-0024: what each storage holds, checking one, moving files between them).

import { locale, t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import {
  BYTE_UNITS,
  displayValue,
  joinValue,
  ORIGINALS,
  SETTING_SPECS,
  settingProblem,
  settingsPatch,
  splitValue,
  startsDeletingOriginals,
} from "../lib/admin-settings.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, formRow, formSection, FormError, openForm } from "../lib/form.js";
import { button, reload } from "./admin-schema.js";
import { mountModels } from "./admin-models.js";
import { loadProjects } from "./admin-projects.js";
import { confirmRegenerate } from "./regenerate-dialog.js";
import { cancelJob, jobProgress, jobTitle, loadJobs } from "../lib/regenerate.js";

/**
 * @typedef {import("../lib/admin-settings.js").SettingSpec} SettingSpec
 * @typedef {import("../lib/admin-settings.js").Unit} Unit
 * @typedef {{ default: string, storages: { name: string, files: number, bytes: number }[] }} StorageSummary
 */

/**
 * "20 GB", "1 day", "No limit".
 * @param {SettingSpec} spec
 * @param {unknown} value
 */
function valueText(spec, value) {
  if (spec.kind === "choice") {
    const option = spec.options.find((o) => o.value === value);
    return option ? t(option.label) : String(value);
  }
  const n = Number(value);
  if (n === 0 && spec.zeroIsNoLimit) return t("settings.noLimit");
  if (n === 0 && spec.zeroLabel) return t(spec.zeroLabel);
  const { amount, unit } = displayValue(n, spec.units);
  return t(unit.amount, { count: amount });
}

/** @param {number} bytes */
const bytesText = (bytes) => {
  const { amount, unit } = displayValue(bytes, BYTE_UNITS);
  return t(unit.amount, { count: amount });
};

// --- Settings ------------------------------------------------------------------------------------

/**
 * One setting's input: an amount with a unit, or a choice. `read` gives the exact stored value or throws a
 * translated problem.
 * @param {SettingSpec} spec
 * @param {unknown} value
 * @param {unknown} fallback the server's default
 * @param {() => void} onchange
 * @returns {{ el: HTMLElement, read: () => unknown }}
 */
function settingInput(spec, value, fallback, onchange) {
  const id = `ct-setting-${spec.key.replace(/\W/g, "-")}`;
  const hints = [spec.hint ? t(spec.hint) : "", t("settings.default", { value: valueText(spec, fallback) })].filter(Boolean).join(" ");
  const field = (/** @type {HTMLElement} */ control) => formRow(t(spec.label), control, { id, hint: hints });
  if (spec.kind === "choice") {
    const select = h(
      "select",
      { class: "ct-input", id, onchange },
      spec.options.map((o) => h("option", { value: o.value, selected: o.value === value }, t(o.label))),
    );
    return { el: field(select), read: () => select.value };
  }
  const split = splitValue(Number(value), spec.units);
  const amount = h("input", { class: "ct-input", id, type: "number", min: "0", step: "any", inputmode: "decimal", required: true, value: String(split.amount) });
  const unit =
    spec.units.length > 1
      ? h(
          "select",
          { class: "ct-input ct-settings__unit", "aria-label": t("settings.unit") },
          spec.units.map((u, i) => h("option", { value: String(i), selected: u === split.unit }, t(u.name))),
        )
      : null;
  const read = () => {
    const chosen = /** @type {Unit} */ (spec.units[unit ? Number(unit.value) : 0]);
    const exact = joinValue(amount.value === "" ? null : Number(amount.value), chosen);
    const problem = settingProblem(spec, exact);
    amount.setAttribute("aria-invalid", problem ? "true" : "false");
    if (problem) throw new FormError(`${t(spec.label)}: ${t(problem.key)}`);
    return exact;
  };
  return {
    el: field(h("div", { class: "ct-settings__amount" }, amount, unit ?? h("span", { class: "ct-muted" }, t(/** @type {Unit} */ (spec.units[0]).name)))),
    read,
  };
}

/**
 * @param {HTMLElement} el
 * @param {string} [message] shown under the save button, after a save
 */
export async function renderSettings(el, message = "") {
  /** @type {{ settings: Record<string, unknown>, defaults: Record<string, unknown> }} */
  const { settings, defaults } = await api("GET", "/settings");
  // The studio models as forms (plan A7): a section of its own, loaded and drawn again on its own.
  const models = h("div", { class: "ct-models__mount", "aria-live": "polite" });
  void mountModels(models, settings);
  // Previews of existing files made again with these settings (ADR-0072 amendment), with the jobs' progress.
  const regenerate = h("div", { class: "ct-regenerate" });
  void mountRegenerate(regenerate);
  const status = h("span", { class: "ct-muted", role: "status" }, message);
  const error = h("p", { class: "ct-form__error", role: "alert" });
  const warning = h("p", { class: "ct-settings__warning" }, t("settings.originalsWarning"));
  /** @type {Map<string, () => unknown>} */
  const readers = new Map();
  /** @type {HTMLSelectElement | null} */
  let originals = null;
  const markWarning = () => warning.classList.toggle("ct-settings__warning--active", originals?.value === "delete");
  const groups = [...new Set(SETTING_SPECS.map((s) => s.group))].map((group) =>
    formSection(
      t(group),
      [
        group === "settings.video" ? h("p", { class: "ct-form__note" }, t("settings.mediaApplies")) : null,
        group === "settings.color" ? h("p", { class: "ct-form__note" }, t("color.intro")) : null,
        ...SETTING_SPECS.filter((s) => s.group === group).flatMap((spec) => {
          const input = settingInput(spec, settings[spec.key], defaults[spec.key], markWarning);
          readers.set(spec.key, input.read);
          if (spec.key === ORIGINALS) originals = input.el.querySelector("select");
          return spec.key === ORIGINALS ? [input.el, warning] : input.el;
        }),
      ],
    ),
  );
  markWarning();
  const save = h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("form.save"));
  const submit = async () => {
    /** @type {Record<string, unknown>} */
    const edited = {};
    for (const [key, read] of readers) edited[key] = read();
    const patch = settingsPatch(settings, edited);
    if (Object.keys(patch).length === 0) {
      status.textContent = t("settings.noChanges");
      return;
    }
    const send = () => api("PATCH", "/settings", patch);
    if (startsDeletingOriginals(settings, patch)) {
      const ok = await confirmAction(t("settings.deleteConfirmTitle"), t("settings.deleteConfirmText"), t("settings.deleteConfirm"), send);
      if (!ok) return;
    } else {
      await send();
    }
    await renderSettings(el, t("settings.saved"));
  };
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.settings"))),
    h("p", { class: "ct-muted" }, t("settings.intro")),
    h(
      "form",
      {
        class: "ct-form ct-settings",
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          save.disabled = true;
          error.textContent = "";
          status.textContent = "";
          try {
            await submit();
          } catch (err) {
            error.textContent = err instanceof FormError ? err.message : errorText(err);
          } finally {
            save.disabled = false;
          }
        },
      },
      groups,
      error,
      h("div", { class: "ct-settings__actions" }, save, status),
    ),
    regenerate,
    models,
  );
}

// --- Regenerating previews -----------------------------------------------------------------------

/** How often open jobs are read again while the section is on screen. */
const JOB_POLL_MS = 3000;

/**
 * The "Regenerate previews" section: a project and/or a date, then a confirmation with the count; below it every
 * recent job with its progress, read again every few seconds while one runs and the page is open (rule 4 of
 * docs/ui-states.md: a long operation stays visible to the end).
 * @param {HTMLElement} el
 */
async function mountRegenerate(el) {
  const project = h("select", { class: "ct-input", id: "ct-regen-project" }, h("option", { value: "" }, t("regenerate.anyProject")));
  const before = h("input", { class: "ct-input", id: "ct-regen-before", type: "date" });
  const problem = h("p", { class: "ct-form__error", role: "alert" });
  const jobs = h("div", { class: "ct-regenerate__list", "aria-live": "polite" });
  /** @type {Map<number, string>} */
  const names = new Map();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let failedReads = 0;
  let reads = 0;
  /** Jobs whose cancel request is on its way: "Cancelling…" until the server answers. */
  const cancelling = new Set();
  /** @type {Map<number, string>} a cancel the server refused, shown on its job until the next one */
  const cancelErrors = new Map();
  /** @param {import("../lib/regenerate.js").FileJob} job */
  const cancelButton = (job) =>
    h(
      "button",
      {
        type: "button",
        class: "ct-button ct-regenerate__cancel",
        title: t("regenerate.cancelHint"),
        disabled: cancelling.has(job.id),
        onclick: async (/** @type {Event} */ e) => {
          // One request per job: a double tap must not send a second one, whose refusal would look like a failure.
          if (cancelling.has(job.id)) return;
          /** @type {HTMLButtonElement} */ (e.currentTarget).disabled = true;
          cancelling.add(job.id);
          cancelErrors.delete(job.id);
          void drawJobs();
          try {
            await cancelJob(job.id);
          } catch (e) {
            cancelErrors.set(job.id, errorText(e));
          } finally {
            cancelling.delete(job.id);
            await drawJobs();
          }
        },
      },
      cancelling.has(job.id) ? t("regenerate.cancelling") : t("regenerate.cancel"),
    );
  const drawJobs = async () => {
    clearTimeout(timer);
    const read = ++reads;
    try {
      const list = await loadJobs();
      // A newer read is on its way: it draws and decides about the next one.
      if (read !== reads) return;
      failedReads = 0;
      render(
        jobs,
        list.length
          ? h(
              "ul",
              { class: "ct-regenerate__jobs" },
              list.slice(0, 10).map((job) => {
                const p = jobProgress(job);
                const fill = h("i");
                fill.style.width = `${Math.round(p.fraction * 100)}%`;
                return h(
                  "li",
                  { class: "ct-regenerate__job" },
                  h("span", {}, h("strong", {}, jobTitle(job, (id) => names.get(id) ?? `#${id}`)), " ", h("span", { class: "ct-muted ct-num" }, new Date(job.createdAt).toLocaleString(locale()))),
                  h("span", { class: "ct-regenerate__bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(job.total), "aria-valuenow": String(job.done + job.failed) }, fill),
                  h(
                    "span",
                    { class: "ct-regenerate__state" },
                    h("span", { class: p.finished ? "ct-muted" : "" }, cancelling.has(job.id) && !p.cancelled ? t("regenerate.cancelling") : p.text),
                    // A job still running may be cancelled; once asked, the line above says how it goes.
                    !p.finished && !p.cancelled ? cancelButton(job) : null,
                  ),
                  cancelErrors.has(job.id) ? h("p", { class: "ct-form__error", role: "alert" }, cancelErrors.get(job.id)) : null,
                  job.errors.length
                    ? h("ul", { class: "ct-regenerate__errors" }, job.errors.map((e) => h("li", {}, t("regenerate.fileError", { file: e.file, reason: e.error ?? t("regenerate.noReason") }))))
                    : null,
                );
              }),
            )
          : h("p", { class: "ct-muted" }, t("regenerate.noJobs")),
      );
      if (list.some((j) => j.finishedAt === null)) timer = setTimeout(again, JOB_POLL_MS);
    } catch (e) {
      if (read !== reads) return;
      // The list on screen stays (rule 9); after a few failed reads in a row, say so and keep trying.
      failedReads++;
      if (failedReads >= 3 || !jobs.childNodes.length) render(jobs, h("p", { class: "ct-form__error" }, errorText(e), " ", t("regenerate.retrying")));
      timer = setTimeout(again, JOB_POLL_MS * 2);
    }
  };
  // Reading stops once the section has left the page (another admin tab, another screen).
  const again = () => {
    if (el.isConnected) void drawJobs();
  };
  const start = h(
    "button",
    {
      type: "button",
      class: "ct-button",
      onclick: async () => {
        problem.textContent = "";
        if (!project.value && !before.value) {
          problem.textContent = t("regenerate.chooseScope");
          return;
        }
        start.disabled = true;
        try {
          const r = await confirmRegenerate({ ...(project.value ? { project: Number(project.value) } : {}), ...(before.value ? { before: before.value } : {}) });
          if (r) await drawJobs();
        } finally {
          start.disabled = false;
        }
      },
    },
    t("regenerate.action"),
  );
  render(
    el,
    formSection(t("regenerate.title"), [
      h("p", { class: "ct-form__note" }, t("regenerate.intro")),
      h(
        "div",
        { class: "ct-form" },
        formRow(t("regenerate.project"), project, { id: "ct-regen-project" }),
        formRow(t("regenerate.before"), before, { id: "ct-regen-before", hint: t("regenerate.beforeHint") }),
      ),
      problem,
      h("div", { class: "ct-form__actions" }, start),
      h("h3", { class: "ct-regenerate__head" }, t("regenerate.jobs")),
      jobs,
    ]),
  );
  void drawJobs();
  try {
    for (const p of await loadProjects()) {
      names.set(p.id, p.name);
      project.append(h("option", { value: String(p.id) }, p.name));
    }
    // Jobs of a project show its name now.
    if (names.size) void drawJobs();
  } catch {
    // Without the list only the date can be chosen; the jobs still show project numbers.
  }
}

// --- Storage -------------------------------------------------------------------------------------

/**
 * @param {HTMLElement} el
 * @param {string} [message] the result of the last move
 */
export async function renderStorage(el, message = "") {
  /** @type {StorageSummary} */
  const summary = await api("GET", "/admin/storage");
  const redraw = () => reload(el, () => renderStorage(el));
  const moved = h("p", { role: "status" }, message);
  const names = summary.storages.map((s) => s.name);
  render(
    el,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title" }, t("admin.storage")),
      names.length > 1 ? button(t("storage.move"), () => void moveFiles(summary).then((text) => text !== null && reload(el, () => renderStorage(el, text)))) : null,
    ),
    h("p", { class: "ct-muted" }, t("storage.intro")),
    moved,
    h(
      "ul",
      { class: "ct-list" },
      summary.storages.map((s) => {
        const result = h("span", { class: "ct-muted", role: "status" });
        const check = h("button", {
          type: "button",
          class: "ct-button",
          onclick: async () => {
            check.disabled = true;
            result.className = "ct-muted";
            result.textContent = t("storage.checking");
            try {
              /** @type {{ ok: boolean, ms: number }} */
              const r = await api("POST", "/admin/storage/check", { storage: s.name });
              result.textContent = t("storage.checkOk", { ms: r.ms });
            } catch (e) {
              result.className = "ct-form__error";
              result.textContent = errorText(e);
            } finally {
              check.disabled = false;
            }
          },
        }, t("storage.check"));
        return h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("code", { class: "ct-admin__name" }, s.name),
            s.name === summary.default ? h("span", { class: "ct-badge ct-badge--on" }, t("storage.default")) : null,
            h("span", { class: "ct-muted" }, t("storage.usage", { count: s.files, bytes: bytesText(s.bytes) })),
            h("span", { class: "ct-admin__choices" }, result),
          ),
          h("div", { class: "ct-admin__actions" }, check),
        );
      }),
    ),
    h("p", {}, button(t("app.reload"), redraw, "ct-button--quiet")),
  );
}

/**
 * Asks where to move files, confirms, and moves them. Resolves to the result text, or null when cancelled.
 * @param {StorageSummary} summary
 * @returns {Promise<string | null>}
 */
async function moveFiles(summary) {
  const names = summary.storages.map((s) => s.name);
  /** @type {{ to: string, from: string, limit: number } | null} */
  let chosen = null;
  const picked = await openForm({
    title: t("storage.move"),
    submitLabel: t("admin.next"),
    fields: [
      { key: "to", label: t("storage.moveTo"), type: "select", value: summary.default, options: names.map((n) => ({ value: n, label: n })) },
      { key: "from", label: t("storage.moveFrom"), type: "select", value: "", options: [{ value: "", label: t("storage.moveFromAny") }, ...names.map((n) => ({ value: n, label: n }))] },
      { key: "limit", label: t("storage.moveLimit"), hint: t("storage.moveLimitHint"), type: "number", value: 1000 },
    ],
    submit: async (v) => {
      if (v.from === v.to) throw new FormError(t("storage.moveSame"));
      const limit = v.limit;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100000) throw new FormError(t("storage.moveBadLimit"));
      chosen = { to: v.to, from: v.from, limit };
    },
  });
  const c = /** @type {{ to: string, from: string, limit: number } | null} */ (chosen);
  if (!picked || !c) return null;
  /** @type {{ queued: number, moved: number } | null} */
  let result = null;
  const ok = await confirmAction(
    t("storage.moveConfirmTitle"),
    c.from ? t("storage.moveConfirmFrom", { limit: c.limit, from: c.from, to: c.to }) : t("storage.moveConfirmAny", { limit: c.limit, to: c.to }),
    t("storage.moveConfirm"),
    async () => {
      result = await api("POST", "/admin/storage/move", { to: c.to, limit: c.limit, ...(c.from ? { from: c.from } : {}) });
    },
  );
  const r = /** @type {{ queued: number, moved: number } | null} */ (result);
  if (!ok || !r) return null;
  return t("storage.moveResult", { queued: r.queued, moved: r.moved });
}
