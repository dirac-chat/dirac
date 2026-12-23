/**
 * A finger held still opens the menu a right click opens. Android's webview
 * and Chrome say so themselves with a `contextmenu` event; WebKit on an iPad
 * or iPhone sends none for a finger and shows its own callout instead. There
 * this sends the event, so everything that has a menu has it by touch too.
 */
const HOLD_MS = 500;
const SLOP_PX = 10;
/**
 * WebKit may send the click of a finger let go after a hold all the same, to
 * what has come under it meanwhile: the menu's own entries.
 */
const LATE_CLICK_MS = 700;
/** What a held finger does something else with: place a cursor, slide, play. */
const OWN_HOLD = 'input, textarea, select, video, audio, [contenteditable="true"]';
/** What a finger let go after a hold must not press. */
const PRESSED = 'a, button, [role="button"]:not(img), [role="menuitem"], summary, label';

/** Only this engine has the property, and it sends no `contextmenu`. */
export const holdSendsNoMenu = (): boolean =>
  typeof CSS !== 'undefined' && !!CSS.supports?.('-webkit-touch-callout', 'none');

export const openMenusOnHold = (doc: Document = document): (() => void) => {
  let timer: number | undefined;
  let hold: { target: Element; id: number; x: number; y: number } | undefined;
  /** The hold did something: letting go of it presses nothing. */
  let taken = false;
  /** Until when a click is the hold's, not one of its own. */
  let lateUntil = 0;

  const forget = () => {
    window.clearTimeout(timer);
    hold = undefined;
  };

  const held = () => {
    const current = hold;
    forget();
    if (!current?.target.isConnected) return;
    const opened = !current.target.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: current.x,
        clientY: current.y,
      })
    );
    taken = opened || !!current.target.closest(PRESSED);
  };

  const onStart = (event: TouchEvent) => {
    forget();
    if (event.touches.length !== 1) return;
    taken = false;
    lateUntil = 0;
    const [touch] = event.touches;
    if (!(event.target instanceof Element) || event.target.closest(OWN_HOLD)) return;
    hold = {
      target: event.target,
      id: touch.identifier,
      x: touch.clientX,
      y: touch.clientY,
    };
    timer = window.setTimeout(held, HOLD_MS);
  };
  const onMove = (event: TouchEvent) => {
    if (!hold) return;
    const finger = Array.from(event.touches).find((touch) => touch.identifier === hold?.id);
    if (!finger || Math.hypot(finger.clientX - hold.x, finger.clientY - hold.y) > SLOP_PX) forget();
  };
  const onEnd = (event: TouchEvent) => {
    forget();
    if (!taken || event.type !== 'touchend') return;
    lateUntil = performance.now() + LATE_CLICK_MS;
    if (event.cancelable) event.preventDefault();
  };
  const onClick = (event: MouseEvent) => {
    if (!event.isTrusted || performance.now() > lateUntil) return;
    lateUntil = 0;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const passive = { capture: true, passive: true } as const;
  doc.addEventListener('touchstart', onStart, passive);
  doc.addEventListener('touchmove', onMove, passive);
  doc.addEventListener('touchend', onEnd, { capture: true, passive: false });
  doc.addEventListener('touchcancel', onEnd, passive);
  doc.addEventListener('click', onClick, true);
  // What scrolls or is dragged is not held.
  doc.addEventListener('scroll', forget, passive);
  doc.addEventListener('dragstart', forget, passive);
  return () => {
    forget();
    doc.removeEventListener('touchstart', onStart, true);
    doc.removeEventListener('touchmove', onMove, true);
    doc.removeEventListener('touchend', onEnd, true);
    doc.removeEventListener('touchcancel', onEnd, true);
    doc.removeEventListener('click', onClick, true);
    doc.removeEventListener('scroll', forget, true);
    doc.removeEventListener('dragstart', forget, true);
  };
};
