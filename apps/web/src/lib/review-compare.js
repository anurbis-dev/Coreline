// Version compare on the review screen (ADR-0043): Sight's compare.js, vendored unchanged, hosted here. This module is
// the pure part: which records are "other takes" of an item, and the asset compare.js gets for a review.
// Nothing names a version or a shot (rule 1): the other takes of a record are the records of its type that share its
// first filled single link (in the type's field order) to another type that is not a person, such as a version's
// task, else its shot or asset.

import { extOf, mediaKind, parseAssetId } from "./review-store.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ type: string, id: number }} Ref
 */

/** How many other takes compare offers, newest first. */
export const SIBLINGS = 12;

/**
 * The link that makes records of this type takes of one thing, and its value on this record: the first single link
 * field (schema order) that is filled, points at another type than this one, and not at people. Null when none.
 * @param {Schema} schema
 * @param {string} typeKey
 * @param {Record<string, unknown>} fields the record's values
 * @returns {{ field: Field, value: Ref } | null}
 */
export function siblingLink(schema, typeKey, fields) {
  const type = schema.entityTypes.find((t) => t.key === typeKey);
  if (!type) return null;
  for (const field of type.fields) {
    if (field.type !== "entity" || field.builtin || field.enabled === false || !field.filterable) continue;
    const targets = field.targets ?? field.settings?.targets ?? [];
    if (targets.includes(typeKey) || targets.includes("person")) continue;
    const v = /** @type {any} */ (fields[field.key]);
    if (v && typeof v === "object" && typeof v.type === "string" && Number.isInteger(v.id)) return { field, value: { type: v.type, id: v.id } };
  }
  return null;
}

/**
 * The query for the other takes of a record (newest first), or null when its type has no such link.
 * @param {Schema} schema
 * @param {Ref & { fields: Record<string, unknown> }} record
 */
export function siblingsQuery(schema, record) {
  const link = siblingLink(schema, record.type, record.fields);
  if (!link) return null;
  return {
    type: record.type,
    filter: { and: [{ field: link.field.key, op: "is", value: link.value }, { field: "id", op: "is_not", value: record.id }] },
    sort: [{ field: "created_at", dir: "desc" }],
    limit: SIBLINGS,
  };
}

/**
 * The query for the newest takes made before a record (the partner compare opens with, ADR-0066), or null. With the
 * reviewed file field, only takes that have a file in it count, so the previous take with something to show is found
 * however many takes without one came between.
 * @param {Schema} schema
 * @param {Ref & { fields: Record<string, unknown>, createdAt?: string }} record
 * @param {string | null} [mediaField] the file field under review
 * @param {number} [limit]
 */
export function olderQuery(schema, record, mediaField = null, limit = 3) {
  const q = siblingsQuery(schema, record);
  if (!q || !record.createdAt) return null;
  const media = mediaField ? schema.entityTypes.find((t) => t.key === record.type)?.fields.find((f) => f.key === mediaField) : null;
  // File and image fields take `is_not_null` whether or not they are "filterable" (that flag is about indexes).
  const hasFile = media && (media.type === "file" || media.type === "image") ? [{ field: media.key, op: "is_not_null" }] : [];
  return { ...q, filter: { and: [...q.filter.and, { field: "created_at", op: "lt", value: record.createdAt }, ...hasFile] }, limit };
}

/**
 * The takes compare tries beside an item, best first: the newest ones made before it, then the newest other takes,
 * then its neighbours in the list on screen (before it, then after). Each once; the first that has a picture or a
 * video is opened.
 * @param {Ref} item
 * @param {{ id: number }[]} older newest first
 * @param {{ id: number }[]} siblings newest first
 * @param {Ref[]} list the screening's items ([] on a one-file review)
 * @returns {Ref[]}
 */
export function partnerCandidates(item, older, siblings, list) {
  /** @type {Ref[]} */
  const out = [];
  const add = (/** @type {Ref | undefined} */ r) => {
    if (r && !(r.type === item.type && r.id === item.id) && !out.some((x) => x.type === r.type && x.id === r.id)) out.push(r);
  };
  for (const s of older) add({ type: item.type, id: s.id });
  for (const s of siblings) add({ type: item.type, id: s.id });
  const i = list.findIndex((x) => x.type === item.type && x.id === item.id);
  if (i >= 0) {
    add(list[i - 1]);
    add(list[i + 1]);
  }
  return out;
}

/**
 * The screening items "+ Add" offers: at most `n` around the item (the list can hold 1,000; each one is a review read).
 * @param {Ref} item
 * @param {Ref[]} list
 * @param {number} [n]
 * @returns {Ref[]}
 */
export function nearby(item, list, n = SIBLINGS) {
  const i = Math.max(0, list.findIndex((x) => x.type === item.type && x.id === item.id));
  const from = Math.max(0, Math.min(i - Math.floor(n / 2), list.length - n));
  return list.slice(from, from + n);
}

/**
 * The asset compare.js shows for a review's file (Sight's asset shape: id, kind, name, ext, size).
 * @param {string} aid
 * @param {any} file the review's file (`GET /api/review/...` `file`)
 * @param {string | null} [name] the record's name, shown on the layer's chip (else the file's name)
 * @returns {{ id: string, kind: string, name: string, ext: string, width: number, height: number, duration: number } | null}
 */
export function compareAsset(aid, file, name = null) {
  if (!file) return null;
  const kind = mediaKind(file);
  if (kind !== "image" && kind !== "video") return null;
  return {
    id: aid,
    kind,
    name: name || String(file.name ?? ""),
    ext: extOf(file.name),
    width: Number(file.width) || 0,
    height: Number(file.height) || 0,
    duration: Number(file.duration) || 0,
  };
}

/** The most files a stored comparison opens (the file, its 12 other takes and the screening's items around it). */
export const MAX_SESSION = 1 + 2 * SIBLINGS;
const LAYOUT_NAMES = new Set(["swipe", "stack", "grid", "row", "col"]);

/**
 * A comparison stored with a note (Sight's FORMAT.md `compare`, ADR-0111), checked before it is opened: ids that name a
 * Coreline review (`type/id/field`), each once, at most MAX_SESSION; `sel` one of them (else the first); only Sight's
 * layouts, blends and directions; offsets as whole frames. Null when fewer than two files are left: a comparison of
 * one file is no comparison.
 * @param {unknown} raw
 * @returns {{ ids: string[], sel: string, layout?: string, blend?: string, dir?: string, starts?: Record<string, number> } | null}
 */
export function sessionOf(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const s = /** @type {Record<string, any>} */ (raw);
  if (!Array.isArray(s.ids)) return null;
  /** @type {string[]} */
  const ids = [];
  for (const x of s.ids) if (typeof x === "string" && parseAssetId(x) && !ids.includes(x) && ids.length < MAX_SESSION) ids.push(x);
  if (ids.length < 2) return null;
  /** @type {ReturnType<typeof sessionOf> & {}} */
  const out = { ids, sel: typeof s.sel === "string" && ids.includes(s.sel) ? s.sel : /** @type {string} */ (ids[0]) };
  if (LAYOUT_NAMES.has(s.layout)) out.layout = s.layout;
  if (s.blend === "over" || s.blend === "difference") out.blend = s.blend;
  if (s.dir === "x" || s.dir === "y") out.dir = s.dir;
  if (s.starts && typeof s.starts === "object" && !Array.isArray(s.starts)) {
    /** @type {Record<string, number>} */
    const starts = {};
    for (const id of ids) {
      const f = Number(s.starts[id]);
      if (Number.isFinite(f) && f !== 0) starts[id] = Math.round(f);
    }
    if (Object.keys(starts).length) out.starts = starts;
  }
  return out;
}

/**
 * The comparison a note was written in, for "Open in review" (ADR-0111): the note row with this id, or the note whose
 * reply has it, when that note stores a comparison of two or more files. `at` is the note's frame (the selected
 * clip's own time, FORMAT.md `ctx.t`), or null for a picture.
 * @param {readonly any[]} rows the review's live rows
 * @param {string} focus a note or reply id
 * @returns {{ note: string, session: NonNullable<ReturnType<typeof sessionOf>>, at: number | null } | null}
 */
export function noteCompare(rows, focus) {
  const id = String(focus ?? "").toLowerCase();
  if (!id) return null;
  for (const r of rows) {
    if (r?.kind !== "note" || r.deleted_at != null || !r.data) continue;
    const replies = Array.isArray(r.data.replies) ? r.data.replies : [];
    if (String(r.id).toLowerCase() !== id && !replies.some((/** @type {any} */ x) => String(x?.id ?? "").toLowerCase() === id)) continue;
    const session = sessionOf(r.data.compare);
    if (!session) return null;
    const t = Number(r.data.ctx?.t);
    return { note: String(r.id).toLowerCase(), session, at: r.data.ctx && Number.isFinite(t) && t >= 0 ? t : null };
  }
  return null;
}

/**
 * What a note written in compare stores beside its text (the annotator's `noteExtra`): the comparison on screen, when
 * it holds two or more files (FORMAT.md `compare`); nothing for a compare of one file.
 * @param {unknown} session compare.js `session()`
 * @returns {{ compare: unknown } | null}
 */
export function compareExtra(session) {
  const s = /** @type {any} */ (session);
  return s && Array.isArray(s.ids) && s.ids.length > 1 ? { compare: s } : null;
}

/**
 * The version compare on screen as its annotator sees it (ADR-0111): the compare, its overlay, the selected layer's
 * viewer (compare.js `onView`) and file, that file's live subscription, and the files annotated while it was open.
 * `onMarks` is told when the selected layer's own marks change (the host's note marks leave those frames to Sight).
 * @typedef {{ cmp: any, el: HTMLElement | null, view: any, aid: string | null, unwatch: (() => void) | null, used: Set<string>, onMarks?: () => void }} CompareContext
 */

/**
 * The compare-specific hooks of Sight's second annotator (Sight's index.html `cmpAnnot`): its notes button and eye in
 * the compare's bar, the compare's one clock instead of a video element, the selected layer's capabilities, and the
 * comparison stored with a new note. `cx` answers the compare on screen (null when none).
 * @param {() => CompareContext | null} cx
 * @param {{ can(aid: string, cap: string): boolean }} store
 * @param {() => any} annot the annotator these hooks are given to (made after them)
 */
export function compareAnnotatorHooks(cx, store, annot) {
  return {
    // The selected layer's review capabilities (ADR-0039): another take may allow less than the file on screen.
    can: (/** @type {string} */ cap) => {
      const aid = cx()?.aid;
      return aid ? store.can(aid, cap) : true;
    },
    // The compare's own bar has the notes button and the eye (compare.js), so its notes read as the review's do.
    notesBtn: () => cx()?.el?.querySelector(".cmp-notesb") ?? null,
    eyeBtn: () => cx()?.el?.querySelector(".cmp-eyeb") ?? null,
    notesBtnShown: () => !!cx()?.cmp?.isOpen(),
    pauseVideo: () => cx()?.cmp?.pause(),
    seekVideo: (/** @type {number} */ time) => {
      const c = cx()?.cmp;
      const id = c?.selectedId();
      if (c && id) c.seekLayer(id, time);
    },
    noteExtra: () => compareExtra(cx()?.cmp?.session()),
    // A press on a swipe split, or Alt+drag, is the compare's.
    passThrough: (/** @type {PointerEvent} */ e) => !!cx()?.cmp?.wantsPress(e),
    stackHasDrawings: () => !!cx()?.cmp?.layersHaveDraws(),
    onHiddenChange: () => cx()?.cmp?.syncDraws(),
    videoTime: () => cx()?.cmp?.selTime(),
    // A note's picture is the whole comparison as shown.
    captureView: (/** @type {number} */ dpr) => cx()?.cmp?.captureView(dpr),
    onModeChange: (/** @type {boolean} */ on) => {
      const c = cx();
      if (!c) return;
      if (on && c.aid) c.used.add(c.aid);
      c.el?.querySelector(".cmp-annb")?.classList.toggle("on", !!on);
      c.cmp?.relayout(); // the notes panel takes the right edge
    },
    // The selected layer's timeline marks and drawings, live, for compare's shared timeline and the other layers.
    marksChanged: () => {
      const c = cx();
      const a = annot();
      if (!c?.aid || !c.cmp || !a || a.loading()) return;
      c.cmp.setMarks(c.aid, a.marks());
      const d = a.drawList();
      c.cmp.setDraws(c.aid, d.items, d.noteIds);
      c.onMarks?.();
    },
  };
}

/**
 * Annotating in one version compare (ADR-0111): the hooks compare.js takes for it, A / C / Shift+H and the annotator's
 * own keys, and the clean-up when the compare closes. The annotator follows the selected layer: that file's notes are
 * read for the notes button and panel whether drawing or not, and rows written elsewhere reach it live (rule 5).
 * @param {{
 *   annot: any,
 *   watch: (aid: string, apply: (rows: any[]) => void) => () => void,
 *   onShared: (ctx: CompareContext | null) => void,
 *   onNoLayer: () => void,
 *   hotkey: (e: KeyboardEvent, combo: string) => boolean,
 * }} o `onShared` makes the context the page's current one (null on close); `onNoLayer` says the selected layer is hidden
 */
export function compareAnnotating(o) {
  const { annot } = o;
  /** @type {CompareContext} */
  const ctx = { cmp: null, el: null, view: null, aid: null, unwatch: null, used: new Set() };
  let closed = false;
  const bind = () => {
    const view = ctx.view;
    if (!view || closed) return false;
    if (ctx.aid !== view.asset.id) {
      const aid = view.asset.id;
      ctx.aid = aid;
      ctx.unwatch?.();
      ctx.unwatch = o.watch(aid, (rows) => {
        if (!closed && ctx.aid === aid) annot.applyRows(rows);
      });
      annot.setAsset(view.asset);
      annot.refreshCaps?.();
    }
    annot.bind2d(view);
    annot.repaintEye();
    if (annot.isOn() && ctx.aid) ctx.used.add(ctx.aid);
    return true;
  };
  /** @param {boolean} [force] */
  const toggle = (force = undefined) => {
    const want = force ?? !annot.isOn();
    if (!want) return annot.toggle(false);
    if (!bind()) return o.onNoLayer();
    annot.toggle(true);
    if (annot.isOn() && ctx.aid) ctx.used.add(ctx.aid);
  };
  const hooks = {
    onOpen: (/** @type {HTMLElement} */ el) => {
      ctx.el = el;
      o.onShared(ctx);
      annot.mount(el);
    },
    onView: (/** @type {any} */ view) => {
      ctx.view = view;
      // The selected layer hidden: annotating stops (✎ refuses until a layer is shown again).
      if (!view) return annot.toggle(false);
      bind();
    },
    onPlaced: () => annot.viewChanged(),
    onTime: () => annot.followPlayhead?.(),
    drawingsHidden: () => !!annot.hidden(),
    annotPaintsSel: () => !annot.hidden() && !!ctx.view,
    drawList: () => annot.drawList(),
    onDraws: () => annot.repaintEye(),
    onAnnotButton: () => toggle(),
    annotating: () => annot.isOn(),
    abortAnnot: () => annot.abortGesture(),
    snapTime: (/** @type {number} */ time, /** @type {number} */ tol) => annot.snapTime(time, tol),
  };
  /**
   * A key while the compare is open, ahead of the compare's own: the annotator's help owns the keyboard; drawing, its
   * keys come first; A draws, C opens the notes, Shift+H hides the drawings. True when the key was used here.
   * @param {KeyboardEvent} e
   * @param {boolean} typing the key goes to a text box
   */
  const onKey = (e, typing) => {
    if (annot.helpOpen()) {
      annot.onKey(e);
      return true;
    }
    if (annot.isOn() && annot.onKey(e)) return true;
    if (typing) return false;
    if (!e.repeat && o.hotkey(e, "KeyA")) {
      e.preventDefault();
      toggle();
      return true;
    }
    if (!annot.isOn() && (o.hotkey(e, "KeyC") || o.hotkey(e, "Shift+KeyH"))) {
      e.preventDefault();
      annot.onKey(e);
      return true;
    }
    return false;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    annot.unmount();
    ctx.unwatch?.();
    ctx.unwatch = null;
    o.onShared(null);
  };
  return { ctx, hooks, toggle, onKey, close };
}
