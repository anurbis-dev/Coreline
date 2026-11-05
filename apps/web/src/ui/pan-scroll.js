// Panning (ADR-0030): the middle button drags any scrollable area, the left button drags areas marked `data-pan` (grid,
// tab bars), and Shift+wheel scrolls sideways. Touch screens scroll by themselves. A drag that moved does not count as a click.

const NO_PAN = "input, textarea, select, button, a, [contenteditable], [data-no-pan], .ct-pop, dialog";
const THRESHOLD = 5;

/**
 * The nearest scrollable ancestor.
 * @param {Element | null} node
 * @returns {HTMLElement | null}
 */
function scrollableParent(node) {
  for (let el = node; el && el !== document.documentElement; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue;
    const style = getComputedStyle(el);
    const y = /auto|scroll/.test(style.overflowY) && el.scrollHeight > el.clientHeight;
    const x = /auto|scroll/.test(style.overflowX) && el.scrollWidth > el.clientWidth;
    if (x || y) return el;
  }
  return null;
}

/** Adds the listeners; called once when the app starts. */
export function installPanScroll() {
  let suppressClick = false;
  window.addEventListener(
    "mousedown",
    (e) => {
      const target = /** @type {Element} */ (e.target);
      if (e.button === 1) e.preventDefault();
      else if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
      else if (!target.closest("[data-pan]") || target.closest(NO_PAN)) return;
      const scroller = scrollableParent(target);
      if (!scroller) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const startLeft = scroller.scrollLeft;
      const startTop = scroller.scrollTop;
      let moved = false;
      const onMove = (/** @type {MouseEvent} */ ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) > THRESHOLD) {
          moved = true;
          suppressClick = true;
          document.documentElement.classList.add("ct-panning");
        }
        if (moved) {
          ev.preventDefault();
          scroller.scrollLeft = startLeft - dx;
          scroller.scrollTop = startTop - dy;
        }
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        document.documentElement.classList.remove("ct-panning");
        setTimeout(() => (suppressClick = false), 40);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    { capture: true },
  );
  window.addEventListener(
    "click",
    (e) => {
      if (!suppressClick) return;
      suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
    },
    { capture: true },
  );
  // The browser's own middle-button actions (open link in a new tab) stay on links; elsewhere the pan replaces them.
  window.addEventListener(
    "auxclick",
    (e) => {
      if (e.button === 1 && !(/** @type {Element} */ (e.target).closest("a"))) e.preventDefault();
    },
    { capture: true },
  );
  window.addEventListener(
    "wheel",
    (e) => {
      if (!e.shiftKey) return;
      const scroller = scrollableParent(/** @type {Element} */ (e.target));
      if (scroller && scroller.scrollWidth > scroller.clientWidth) {
        e.preventDefault();
        scroller.scrollLeft += e.deltaY || e.deltaX;
      }
    },
    { passive: false },
  );
}
