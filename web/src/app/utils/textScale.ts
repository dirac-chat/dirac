/** The class of the page while its text is larger than usual, for what may then take more lines. */
export const LARGE_TEXT = 'large-text';

/** How many px on the screen one is that a layout counts in: the text size can be another. */
export const textScale = (): number =>
  parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;

/**
 * The class of the page while it has a phone's width at the text size in use:
 * for styles, beside their media query, which knows only the window's width.
 */
export const NARROW_PAGE = 'narrow-page';

let roomScale = 1;
const listeners = new Set<() => void>();

/**
 * How much less fits side by side because the text is larger: twice as large,
 * a window has the room of one half as wide. A smaller text changes nothing.
 */
export const getRoomScale = (): number => roomScale;

export const onRoomScale = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Tells what is laid out by the room there is that the text has another size. */
export const textSizeChanged = (): void => {
  const next = Math.max(1, textScale());
  if (next === roomScale) return;
  roomScale = next;
  listeners.forEach((listener) => listener());
};
