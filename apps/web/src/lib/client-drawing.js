// Drawing on the client review site (ADR-0099 amendment, slice 4b). Sight's annotator (ADR-0037, ADR-0042) runs over
// an in-memory store: the client's strokes live in this page only and never reach the item's review rows, which hold
// the studio's internal notes and drawings. Sending a note flattens the frame on screen and the drawings shown on it
// into one picture (`flattenDrawing`), which the server stores as the client note's attachment.

/** The longest side of a flattened picture, in pixels. */
export const MAX_SIDE = 2000;
/** The quality of the JPEG a flattened picture is sent as (a frame of a film is a photograph, not line art). */
const JPEG_QUALITY = 0.9;

/**
 * The annotator's store contract (Sight's docs/ARCHITECTURE.md "Annotator store"), in memory: rows per asset id,
 * reference pictures as object URLs. Writes always land at once; nothing goes to a server.
 * @param {{ userId: number, fps: (aid: string) => number, mediaUrl: (aid: string) => string }} options
 */
export function createClientDrawStore(options) {
  /** @type {Map<string, Map<string, Record<string, any>>>} */
  const rows = new Map();
  /** @type {Map<string, string>} which asset a row belongs to */
  const owner = new Map();
  /** @type {Map<string, string>} reference pictures (a picture dropped while drawing) */
  const shots = new Map();
  const ok = Promise.resolve({ ok: true, status: 200 });
  const of = (/** @type {string} */ aid) => {
    let m = rows.get(aid);
    if (!m) rows.set(aid, (m = new Map()));
    return m;
  };
  /** @param {string} id @param {Record<string, any>} cols */
  const patch = (id, cols) => {
    const aid = owner.get(id);
    const row = aid ? rows.get(aid)?.get(id) : null;
    // A row that is gone is skipped, never revived (the store contract).
    if (row) for (const [k, v] of Object.entries(cols)) if (v !== undefined) row[k] = v;
  };
  const shotId = () => {
    const b = new Uint8Array(8);
    crypto.getRandomValues(b);
    return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  };
  return {
    kind: "coreline-client",
    // Per account: a queued stroke is never replayed under another client's session.
    queue: { prefix: `coreline-client-annot:u${options.userId}:` },
    /** @param {string} scope @param {string} aid */
    async loadRows(scope, aid) {
      return scope === "asset" ? [...of(aid).values()].map((r) => structuredClone(r)) : [];
    },
    /** @param {any} req */
    writeRow(req) {
      if (req.op === "create" && req.body) {
        const aid = String(req.body.target_asset_id ?? owner.get(req.id) ?? "");
        if (!aid) return Promise.resolve({ ok: false, status: 404 });
        owner.set(req.id, aid);
        of(aid).set(req.id, structuredClone({ ...req.body, id: req.id }));
      } else if (req.op === "patch") patch(req.id, req.body ?? {});
      else if (req.op === "batch") for (const it of req.items ?? []) patch(it.id, it);
      else if (req.op === "delete") {
        rows.get(owner.get(req.id) ?? "")?.delete(req.id);
        owner.delete(req.id);
      }
      return ok;
    },
    setReviewState: async () => ({ ok: true }),
    /** @param {{ id: string }} asset */
    fps: async (asset) => options.fps(asset?.id),
    /** @param {string} aid */
    mediaUrl: (aid) => options.mediaUrl(aid),
    // No exports and no import on the client site: a client sends drawings as notes.
    exportKinds: [],
    /** @param {Blob} blob */
    async putShot(blob) {
      const id = shotId();
      const url = URL.createObjectURL(blob);
      shots.set(id, url);
      return { id, url };
    },
    /** @param {string} id */
    shotUrl: (id) => shots.get(id) ?? "",
    /** @param {string} id */
    shotSrc: (id) => shots.get(id) ?? "",
    /** @param {string} id */
    async shotBlob(id) {
      const url = shots.get(id);
      if (!url) throw new Error(`picture ${id} is gone`);
      return (await fetch(url)).blob();
    },
    /**
     * Forgets rows that went out with a note.
     * @param {string[]} ids
     */
    forget(ids) {
      for (const id of ids) {
        rows.get(owner.get(id) ?? "")?.delete(id);
        owner.delete(id);
      }
    },
  };
}

/**
 * Whether a drawing shows at the playhead (Sight's review-core ctxVisible): a picture's drawings always, a video's on
 * the frames they were drawn on (and the frames they are held for).
 * @param {any} item
 * @param {number | null} time seconds, null for a picture
 * @param {number} fps
 */
export function shownAt(item, time, fps) {
  if (!item || item.kind === "note" || item.kind === "status") return false;
  const RC = /** @type {any} */ (globalThis).SightReviewCore;
  if (time === null || !RC?.ctxVisible) return true;
  return RC.ctxVisible(item.data?.ctx ?? null, { t: time, fps: fps || 25 });
}

/**
 * The drawings on screen now: the annotator's live drawings shown at the playhead.
 * @param {any} annot the annotator (drawList is part of its API)
 * @param {number | null} time
 * @param {number} fps
 * @returns {any[]}
 */
export function drawingsAt(annot, time, fps) {
  const list = annot?.drawList?.()?.items ?? [];
  return list.filter((/** @type {any} */ it) => shownAt(it, time, fps));
}

/**
 * Flattens the frame on screen and the drawings shown on it into one JPEG: the picture at its own size (at most
 * MAX_SIDE), the drawings in its pixel units (the annotator's document units), and the frame's label burned into the
 * corner so it stays with the picture wherever it goes. When the browser will not read the frame's pixels (media
 * served from another origin without CORS), the drawings go on a dark backdrop and `frameMissing` says so.
 * @param {{ media: HTMLImageElement | HTMLVideoElement, items: any[], width: number, height: number, label?: string }} input
 * @returns {Promise<{ blob: Blob, frameMissing: boolean }>}
 */
export async function flattenDrawing({ media, items, width, height, label = "" }) {
  const RC = /** @type {any} */ (globalThis).SightReviewCore;
  await RC?.imagesReady?.(items);
  const nw = width || (media instanceof HTMLVideoElement ? media.videoWidth : media.naturalWidth) || 1920;
  const nh = height || (media instanceof HTMLVideoElement ? media.videoHeight : media.naturalHeight) || 1080;
  const s = Math.min(1, MAX_SIDE / Math.max(nw, nh));
  const paint = (/** @type {boolean} */ withFrame) => {
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(nw * s));
    cv.height = Math.max(1, Math.round(nh * s));
    const cx = /** @type {CanvasRenderingContext2D} */ (cv.getContext("2d"));
    cx.fillStyle = "#111";
    cx.fillRect(0, 0, cv.width, cv.height);
    if (withFrame) cx.drawImage(media, 0, 0, cv.width, cv.height);
    cx.setTransform(cv.width / nw, 0, 0, cv.height / nh, 0, 0);
    RC?.drawCanvas?.(cx, items);
    cx.setTransform(1, 0, 0, 1, 0, 0);
    if (label) stamp(cx, label, cv.width);
    return cv;
  };
  const encode = (/** @type {HTMLCanvasElement} */ cv) =>
    new Promise((resolve, reject) => {
      try {
        cv.toBlob((b) => (b ? resolve(b) : reject(new Error("the picture could not be encoded"))), "image/jpeg", JPEG_QUALITY);
      } catch (e) {
        reject(e);
      }
    });
  try {
    return { blob: /** @type {Blob} */ (await encode(paint(true))), frameMissing: false };
  } catch (e) {
    // A tainted canvas (SecurityError): the drawings alone, so the note still says where.
    if (!(e instanceof DOMException) || e.name !== "SecurityError") throw e;
    return { blob: /** @type {Blob} */ (await encode(paint(false))), frameMissing: true };
  }
}

/**
 * Flattens the model on screen and the drawings shown at its view into one JPEG (ADR-0102), as Sight's annotator
 * composes a 3D view: the viewer's still capture at its size (at most MAX_SIDE), and the drawings in Sight's 3D document
 * units, a frame 1000 units high centred on the view. `capture` renders the model once and returns the viewer's canvas,
 * which is read at once (a WebGL canvas is cleared after the next frame).
 * @param {{ capture: () => HTMLCanvasElement | null, items: any[], label?: string }} input
 * @returns {Promise<{ blob: Blob }>}
 */
export async function flattenView({ capture, items, label = "" }) {
  const RC = /** @type {any} */ (globalThis).SightReviewCore;
  await RC?.imagesReady?.(items);
  const still = capture();
  if (!still || !still.width || !still.height) throw new Error("the view could not be captured");
  const s = Math.min(1, MAX_SIDE / Math.max(still.width, still.height));
  const cv = document.createElement("canvas");
  cv.width = Math.max(1, Math.round(still.width * s));
  cv.height = Math.max(1, Math.round(still.height * s));
  const cx = /** @type {CanvasRenderingContext2D} */ (cv.getContext("2d"));
  cx.fillStyle = "#111";
  cx.fillRect(0, 0, cv.width, cv.height);
  cx.drawImage(still, 0, 0, cv.width, cv.height);
  const sc = cv.height / 1000;
  cx.setTransform(sc, 0, 0, sc, cv.width / 2, cv.height / 2);
  RC?.drawCanvas?.(cx, items);
  cx.setTransform(1, 0, 0, 1, 0, 0);
  if (label) stamp(cx, label, cv.width);
  const blob = await new Promise((resolve, reject) => {
    try {
      cv.toBlob((b) => (b ? resolve(b) : reject(new Error("the picture could not be encoded"))), "image/jpeg", JPEG_QUALITY);
    } catch (e) {
      reject(e);
    }
  });
  return { blob: /** @type {Blob} */ (blob) };
}

/**
 * The frame's label in the picture's top-left corner, white on a dark plate (Sight's frame stamp look).
 * @param {CanvasRenderingContext2D} cx
 * @param {string} text
 * @param {number} width
 */
function stamp(cx, text, width) {
  const size = Math.max(12, Math.round(width / 60));
  const pad = Math.round(size * 0.4);
  cx.font = `${size}px system-ui, sans-serif`;
  cx.textBaseline = "top";
  const w = cx.measureText(text).width + pad * 2;
  cx.fillStyle = "rgba(0, 0, 0, 0.6)";
  cx.fillRect(pad, pad, w, size + pad * 2);
  cx.fillStyle = "#fff";
  cx.fillText(text, pad * 2, pad * 2);
}

/**
 * The frame a time falls on, and its label ("f128 / 0:05+3"), as Sight labels frames.
 * @param {number} time seconds
 * @param {number} fps
 */
export function frameOf(time, fps) {
  const rate = fps > 0 ? fps : 25;
  const RC = /** @type {any} */ (globalThis).SightReviewCore;
  return { frame: Math.round(time * rate), label: RC?.frameLabel ? String(RC.frameLabel(time, rate)) : `f${Math.round(time * rate)}` };
}

/**
 * The picture's file name: the media file's name and the frame, the way Sight names report pictures.
 * @param {string} mediaName
 * @param {string} frameLabel "" for a picture
 */
export function pictureFileName(mediaName, frameLabel) {
  const RC = /** @type {any} */ (globalThis).SightReviewCore;
  const title = [mediaName || "drawing", frameLabel].filter(Boolean).join(" · ");
  return RC?.picFileName ? String(RC.picFileName(title, ".jpg")) : `${title}.jpg`;
}
