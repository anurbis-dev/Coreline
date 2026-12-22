// A long press with a finger opens what a right-click opens. Some browsers also send `contextmenu` for the same press
// (Android), and the press ends in a click: both are swallowed for a moment after the long press fired.

export const LONG_PRESS_MS = 500;
const SLOP = 10;
/** How long after a long press its own `contextmenu` and click are ignored. */
const SWALLOW_MS = 800;

let firedAt = -Infinity;

/**
 * Starts watching a touch press; `onPress` runs if the finger stays still long enough. Mouse and pen are left alone
 * (they have a right button).
 * @param {PointerEvent} e the `pointerdown`
 * @param {(x: number, y: number) => void} onPress
 */
export function watchLongPress(e, onPress) {
  if (e.pointerType !== "touch") return;
  const x = e.clientX;
  const y = e.clientY;
  const timer = setTimeout(() => {
    stop();
    firedAt = performance.now();
    onPress(x, y);
  }, LONG_PRESS_MS);
  const move = (/** @type {PointerEvent} */ ev) => {
    if (ev.pointerId === e.pointerId && Math.hypot(ev.clientX - x, ev.clientY - y) > SLOP) stop();
  };
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
    window.removeEventListener("scroll", stop, true);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
  window.addEventListener("scroll", stop, true);
}

/** Whether a `contextmenu` or click now belongs to a long press that already opened its menu. */
export function justLongPressed() {
  return performance.now() - firedAt < SWALLOW_MS;
}
