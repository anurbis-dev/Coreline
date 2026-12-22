// A note widget's text (ADR-0074): a small markdown subset read into blocks and inline parts. It is never turned into
// HTML: the page builds elements from these parts with text nodes only, so nothing in the text can become markup, a
// script or a style. Links keep only http(s), mailto and same-site paths; anything else stays text.

/**
 * @typedef {{ t: "text", v: string } | { t: "b", c: Inline[] } | { t: "i", c: Inline[] } | { t: "a", href: string, c: Inline[] }} Inline
 * @typedef {{ t: "h", level: 1 | 2 | 3, c: Inline[] } | { t: "p", c: Inline[] } | { t: "ul", items: Inline[][] } | { t: "ol", items: Inline[][] }} Block
 */

/** The longest text a note keeps (the server's limit). */
export const NOTE_MAX = 4000;

const HEADING = /^(#{1,3})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,3}[.)]\s+(.*)$/;

/**
 * A link target that may be followed: http(s), mailto, or a path on this site. Null for anything else
 * (`javascript:`, `data:`, protocol-relative `//host`, …).
 * @param {string} raw
 * @returns {string | null}
 */
export function safeHref(raw) {
  const url = raw.trim();
  // A path on this site: not "//host", and no backslash (browsers read "/\\host" as "//host").
  if (/^\/(?!\/)/.test(url) && !url.includes("\\")) return url;
  if (/^(https?:\/\/|mailto:)[^\s]+$/i.test(url)) return url;
  return null;
}

/**
 * The inline parts of one line: **bold**, *italic* or _italic_, [text](url). Unclosed marks stay as text.
 * @param {string} text
 * @returns {Inline[]}
 */
export function inline(text) {
  /** @type {Inline[]} */
  const out = [];
  let plain = "";
  const flush = () => {
    if (plain) out.push({ t: "text", v: plain });
    plain = "";
  };
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    if (rest.startsWith("\\") && rest.length > 1 && "\\*_[]()#".includes(rest[1] ?? "")) {
      plain += rest[1];
      i += 2;
      continue;
    }
    if (rest.startsWith("**")) {
      const end = rest.indexOf("**", 2);
      if (end > 2) {
        flush();
        out.push({ t: "b", c: inline(rest.slice(2, end)) });
        i += end + 2;
        continue;
      }
    }
    const mark = rest[0];
    // Underscores inside a word (sh010_comp_v002) are not emphasis, as in CommonMark.
    const wordBefore = /[\p{L}\p{N}]/u.test(text[i - 1] ?? "");
    if ((mark === "*" || (mark === "_" && !wordBefore)) && rest[1] !== mark && rest[1] !== " ") {
      let end = rest.indexOf(mark, 1);
      if (mark === "_") while (end > 0 && /[\p{L}\p{N}]/u.test(rest[end + 1] ?? "")) end = rest.indexOf(mark, end + 1);
      if (end > 1 && rest[end - 1] !== " ") {
        flush();
        out.push({ t: "i", c: inline(rest.slice(1, end)) });
        i += end + 1;
        continue;
      }
    }
    if (mark === "[") {
      const m = /^\[([^\]]+)\]\(([^()\s]+)\)/.exec(rest);
      if (m) {
        const href = safeHref(/** @type {string} */ (m[2]));
        flush();
        if (href) out.push({ t: "a", href, c: inline(/** @type {string} */ (m[1])) });
        else out.push(...inline(/** @type {string} */ (m[1])));
        i += m[0].length;
        continue;
      }
    }
    plain += mark;
    i++;
  }
  flush();
  return out;
}

/**
 * The blocks of a note: headings (#, ##, ###), lists (-, *, + or 1.), and paragraphs (lines joined, a blank line ends
 * one). Lines beyond the note's limit are not read.
 * @param {unknown} text
 * @returns {Block[]}
 */
export function noteBlocks(text) {
  if (typeof text !== "string") return [];
  const lines = text.slice(0, NOTE_MAX).replace(/\r\n?/g, "\n").split("\n");
  /** @type {Block[]} */
  const blocks = [];
  /** @type {string[]} */
  let para = [];
  /** @type {{ t: "ul" | "ol", items: Inline[][] } | null} */
  let list = null;
  const endPara = () => {
    if (para.length) blocks.push({ t: "p", c: inline(para.join(" ")) });
    para = [];
  };
  const endList = () => {
    if (list) blocks.push(list);
    list = null;
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      endPara();
      endList();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      endPara();
      endList();
      blocks.push({ t: "h", level: /** @type {1 | 2 | 3} */ ((heading[1] ?? "#").length), c: inline((heading[2] ?? "").trim()) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      endPara();
      const kind = bullet ? "ul" : "ol";
      if (list && list.t !== kind) endList();
      list ??= { t: kind, items: [] };
      list.items.push(inline(((bullet ?? numbered)?.[1] ?? "").trim()));
      continue;
    }
    // A line under a list item continues it; otherwise it is part of a paragraph.
    if (list && /^\s/.test(raw)) {
      const items = /** @type {{ items: Inline[][] }} */ (list).items;
      items[items.length - 1]?.push({ t: "text", v: " " }, ...inline(line.trim()));
      continue;
    }
    endList();
    para.push(line.trim());
  }
  endPara();
  endList();
  return blocks;
}
