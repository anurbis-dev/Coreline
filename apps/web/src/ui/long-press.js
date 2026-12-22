// A long press with a finger opens what a right-click opens. Browsers also send their own `contextmenu` for gestures
// that already opened a menu here: Android for a long press (sometimes before our timer), Windows at the keyup of the
// Menu key. Those, and the click that ends a long press, are swallowed so one gesture opens one menu.

export const LONG_PRESS_MS = 500;
const SLOP = 10;
/** How long after the finger lifts the click of a long press is still swallowed. */
const CLICK_MS = 400;
/** How long after the Menu key or Shift+F10 the browser's own `contextmenu` for it is swallowed. */
const KEY_MS = 1500;

/** @type {(() => void) | null} stops the press being watched */
let pending = null;
/** Whether a long press fired and its finger is still down. */
let firedDown = false;
let swallowUntil = -Infinity;
let keyAt = -Infinity;

/**
 * Starts watching a touch press; `onPress` runs if the finger stays still long enough. Mouse and pen are left alone
 * (they have a right button).
 * @param {PointerEvent} e the `pointerdown`
 * @param {(x: number, y: number) => void} onPress
 */
export function watchLongPress(e, onPress) {
  if (e.pointerType !== "touch") return;
  pending?.();
  const x = e.clientX;
  const y = e.clientY;
  const timer = setTimeout(() => {
    stop();
    fired();
    onPress(x, y);
  }, LONG_PRESS_MS);
  const move = (/** @type {PointerEvent} */ ev) => {
    if (ev.pointerId === e.pointerId && Math.hypot(ev.clientX - x, ev.clientY - y) > SLOP) stop();
  };
  const stop = () => {
    clearTimeout(timer);
    if (pending === stop) pending = null;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
    window.removeEventListener("scroll", stop, true);
  };
  pending = stop;
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
  window.addEventListener("scroll", stop, true);
}

/** A long press opened its menu: swallow its click until shortly after the finger lifts. */
function fired() {
  firedDown = true;
  const up = () => {
    firedDown = false;
    swallowUntil = performance.now() + CLICK_MS;
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", up, true);
  };
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
}

/** Whether a click now ends a long press that already opened its menu. */
export function justLongPressed() {
  return firedDown || performance.now() < swallowUntil;
}

/** The Menu key or Shift+F10 just opened a menu here; the browser's own `contextmenu` for it is to be swallowed. */
export function openedByKey() {
  keyAt = performance.now();
}

/**
 * For a `contextmenu` event: whether it belongs to a gesture that already opened a menu (swallow it), else whether
 * the menu is to open now. A touch press still being watched is taken over, so its timer does not open a second menu.
 * @returns {boolean} true when the event is to be swallowed
 */
export function contextMenuTaken() {
  if (justLongPressed() || performance.now() - keyAt < KEY_MS) return true;
  if (pending) {
    pending();
    fired();
  }
  return false;
}
