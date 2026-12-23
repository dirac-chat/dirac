/**
 * What the user points with right now: a finger, or something that hovers (a
 * mouse, a trackpad, a pen held over the screen). A device can have both at
 * once, and an iPad always calls the finger its main one, so the media
 * queries alone cannot tell: they say what is there, this says what is used.
 *
 * It stands on the root element as `data-pointer`. Every `:hover` style is
 * off while it says `touch` (`touchHover.mjs`), since a tap leaves the
 * element under it "hovered" until the next one.
 */
export type PointerInput = 'touch' | 'mouse';

/** A pointer that hovers is there, as the main one or beside the finger. */
export const HOVER_POINTER =
  '(hover: hover) and (pointer: fine), (any-hover: hover) and (any-pointer: fine)';

/** What an event says is in use; nothing for a pen that only touches. */
export const pointerInputOf = (
  event: Pick<PointerEvent, 'type' | 'pointerType' | 'buttons'>
): PointerInput | undefined => {
  if (event.pointerType === 'touch') return 'touch';
  if (event.pointerType === 'mouse') return 'mouse';
  // A pen hovers on some screens and only touches on others.
  if (event.pointerType === 'pen' && event.type === 'pointermove' && event.buttons === 0) {
    return 'mouse';
  }
  return undefined;
};

let current: PointerInput = 'mouse';
const listeners = new Set<() => void>();

export const pointerInput = (): PointerInput => current;

export const onPointerInput = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const note = (next: PointerInput | undefined) => {
  if (!next || next === current) return;
  current = next;
  document.documentElement.dataset.pointer = next;
  listeners.forEach((listener) => listener());
};

// Followed from the page's start, whichever part of the app asks first.
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  current = window.matchMedia?.('(hover: none)').matches ? 'touch' : 'mouse';
  document.documentElement.dataset.pointer = current;
  const follow = (event: PointerEvent) => note(pointerInputOf(event));
  window.addEventListener('pointerdown', follow, { capture: true, passive: true });
  window.addEventListener('pointermove', follow, { capture: true, passive: true });
}
