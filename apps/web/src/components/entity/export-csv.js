// "Export CSV" of a grid page (ADR-0084): the page's filter, sort, visible columns and groups, or a selection of its
// rows, downloaded as the server streams it. Progress stays on screen until the file is saved, failed or stopped.

import { t } from "../../i18n/index.js";
import { exportColumns, fetchCsv, flattenSort, saveFile } from "../../lib/csv-export.js";
import { ApiError } from "../../lib/api.js";
import { errorText } from "../../lib/form.js";
import { viewFilter } from "../../lib/grid-state.js";
import { visibleColumns } from "../../lib/page-config.js";
import { showError, showMessage, showProgress } from "../../ui/toast.js";
import { listKeys } from "./facets.js";

/** @typedef {import("../ct-grid.js").CtGrid} Page */

/** A wait shorter than this shows no progress: the result follows at once (docs/ui-states.md rule 9). */
const QUIET_MS = 300;

/**
 * The request for what the page shows, or for some of its rows.
 * @param {Page} page
 * @param {number[]} [ids]
 * @returns {object | null} null when there is no column to export
 */
export function exportRequest(page, ids) {
  const type = page.type;
  const config = page.config;
  if (!type || !config) return null;
  const columns = exportColumns(visibleColumns(config), (k) => page.fieldOf(k));
  if (!columns.length) return null;
  const filter = viewFilter(page.state, page.projectId, undefined, listKeys(page.schema, type));
  const sort = flattenSort(config.group, page.state.sort, (k) => page.fieldOf(k));
  return {
    type: type.key,
    ...(filter ? { filter } : {}),
    ...(sort.length ? { sort } : {}),
    columns,
    ...(ids?.length ? { ids } : {}),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

/**
 * Exports the page's rows, or the given ones, and saves the file. One export per page at a time.
 * @param {Page} page
 * @param {number[]} [ids]
 */
export async function exportCsv(page, ids) {
  if (page.exporting) return;
  const body = exportRequest(page, ids);
  if (!body) {
    showError(t("exportCsv.noColumns"));
    return;
  }
  const total = ids?.length ?? page.view?.ids.length ?? 0;
  const controller = new AbortController();
  page.exporting = controller;
  page.drawToolbar();
  page.batch.draw();
  /** @type {ReturnType<typeof showProgress> | null} */
  let progress = null;
  let received = 0;
  const text = () => (received === 0 ? t("exportCsv.preparing") : t("exportCsv.progress", { count: received, total: Math.max(total, received) }));
  const shown = setTimeout(() => {
    progress = showProgress(text(), { onCancel: () => controller.abort(), cancelLabel: t("exportCsv.stop") });
  }, QUIET_MS);
  try {
    const file = await fetchCsv(body, {
      signal: controller.signal,
      onProgress: (rows) => {
        received = rows;
        progress?.update(text());
      },
    });
    saveFile(file.blob, file.name);
    showMessage(t("exportCsv.done", { count: file.rows, name: file.name }));
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") showMessage(t("exportCsv.stopped"));
    else if (e instanceof ApiError && e.code === "busy") showError(t("exportCsv.busy"));
    else if (e instanceof ApiError && e.code === "interrupted") showError(t("exportCsv.interrupted"));
    else showError(t("exportCsv.failed", { reason: errorText(e) }));
  } finally {
    clearTimeout(shown);
    page.exporting = null;
    page.drawToolbar();
    page.batch.draw();
  }
}
