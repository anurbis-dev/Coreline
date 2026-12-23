// Dropping a file on a grid cell (gap audit 2026-12-22, row 10): which drags carry files, and which dropped file a
// file field takes. Pure, tested without a browser; the upload itself is lib/thumbnails.js `uploadFile` (resumable,
// through the storage adapters), and the server checks the write like any other (rule 3).

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ file: File } | { error: string }} DropChoice
 */

/**
 * Whether a drag carries files from outside the page (not text or a dragged element). Only the kinds are known while
 * dragging; the files themselves only on drop.
 * @param {DataTransfer | null} transfer
 */
export function isFileDrag(transfer) {
  return Boolean(transfer && Array.from(transfer.types ?? []).includes("Files"));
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
 * The file a drop gives a field, or why it does not take it. `picture`: the drop is on a thumbnail, which shows
 * pictures (and a video's poster, when the field keeps any file).
 * @param {ArrayLike<File>} files
 * @param {Field} field
 * @param {boolean} picture
 * @returns {DropChoice}
 */
export function chooseDropped(files, field, picture) {
  if (files.length === 0) return { error: "drop.noFile" };
  if (files.length > 1) return { error: "drop.oneFile" };
  const file = /** @type {File} */ (files[0]);
  const mime = file.type || "";
  const image = mime.startsWith("image/");
  if (field.type === "image" && !image) return { error: "drop.notImage" };
  if (picture && !image && !(field.type === "file" && mime.startsWith("video/"))) return { error: "drop.notPicture" };
  return { file };
}
