// Dropping a file on a grid cell (gap audit 2026-12-22, row 10): which drags carry files, and which dropped file a
// file field takes. Pure, tested without a browser; the upload itself is lib/thumbnails.js `uploadFile` (resumable,
// through the storage adapters), and the server checks the write like any other (rule 3).

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ file: File } | { error: string }} DropChoice
 */

/** Whether a drag started inside the page (a picture dragged from a row also carries "Files" in Chrome). */
let inPage = false;
let watching = false;

/**
 * Notes drags that start inside the page, so they are never taken for files dropped from outside. Installed once.
 * @param {Document | undefined} [doc]
 */
export function watchInPageDrags(doc = globalThis.document) {
  if (!doc || watching) return;
  watching = true;
  doc.addEventListener("dragstart", () => (inPage = true), true);
  for (const end of ["dragend", "drop"]) doc.addEventListener(end, () => setTimeout(() => (inPage = false)), true);
}

/**
 * Whether a drag carries files from outside the page (not text or a dragged element). Only the kinds are known while
 * dragging; the files themselves only on drop.
 * @param {DataTransfer | null} transfer
 */
export function isFileDrag(transfer) {
  return !inPage && Boolean(transfer && Array.from(transfer.types ?? []).includes("Files"));
}

/**
 * For a page that shows drop targets: a file dragged beside them is refused (no drop), so the browser does not open
 * the file in the tab instead of the app. A target that took the drag has already prevented the default.
 * @param {DragEvent} e
 */
export function refuseStrayDrop(e) {
  if (e.defaultPrevented || !isFileDrag(e.dataTransfer)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
}

/**
 * Whether a field can take a dropped file from this reader: a file or image field they may write in this project.
 * The server checks again on the write (a row rule can still refuse a record).
 * @param {Field | null | undefined} field
 */
export function takesDrop(field) {
  return Boolean(field && (field.type === "file" || field.type === "image") && !field.builtin && !field.computed && field.editable !== false && field.enabled !== false);
}

/**
 * The file a drop gives a field, or why it does not take it. A `file` field takes any file: the media worker makes the
 * pictures of what it can read (EXR, DPX and MXF have no MIME type in most browsers, so the type is not a guide). An
 * `image` field takes images only, as the server checks.
 * @param {{ files: ArrayLike<File>, items?: ArrayLike<{ webkitGetAsEntry?: () => { isDirectory: boolean } | null }> }} transfer
 * @param {Field} field
 * @returns {DropChoice}
 */
export function chooseDropped(transfer, field) {
  const { files } = transfer;
  if (files.length === 0) return { error: "drop.noFile" };
  if (files.length > 1) return { error: "drop.oneFile" };
  const file = /** @type {File} */ (files[0]);
  // A folder comes as a file with no type and no size (Chrome); it has nothing to upload.
  if (transfer.items?.[0]?.webkitGetAsEntry?.()?.isDirectory || (file.size === 0 && !file.type)) return { error: "drop.folder" };
  if (field.type === "image" && !(file.type || "").startsWith("image/")) return { error: "drop.notImage" };
  return { file };
}
