import { useSyncExternalStore } from 'react';
import { getRoomScale, onRoomScale } from '../utils/textScale';
import { mobileOrTablet } from '../utils/user-agent';
import { closedHeight, isTyping, type ViewportMeasure } from './useKeyboardHeight';

/** Half an iPad is wider than this, and a phone held upright is not. */
const LEAST_WIDTH = 560;
/** A phone on its side is lower than this. */
const LEAST_HEIGHT = 600;

/**
 * Whether a window of this size (px at the text size in use) has room for a
 * call above its chat, where it is too narrow for both side by side.
 */
export const fitsCallAboveChat = (width: number, height: number): boolean =>
  width >= LEAST_WIDTH && height >= LEAST_HEIGHT;

const measure = (): ViewportMeasure => ({
  width: window.innerWidth,
  height: window.innerHeight,
  typing: isTyping(),
});

/**
 * The window's height with the on-screen keyboard closed, after a resize from
 * `last` to `now`, and never more than the screen has that way: a phone turned
 * with its keyboard open gets that of the other side added (`closedHeight`).
 */
export const wholeHeight = (
  whole: number,
  last: ViewportMeasure,
  now: ViewportMeasure,
  screen: { width: number; height: number }
): number => {
  const sides = [screen.width, screen.height];
  // Upright, a window over its keyboard can be wider than it is high: its width alone tells.
  // Its width can be rounded up over the screen's.
  const most = now.width > Math.min(...sides) + 1 ? Math.min(...sides) : Math.max(...sides);
  // A window higher than that has it: the screen (of a foldable that is opened) is told of later.
  return Math.min(
    closedHeight(whole, last, now, Math.max(0, whole - last.height)),
    Math.max(most, now.height)
  );
};

let last: ViewportMeasure | undefined;
let whole = 0;
let fits = false;
const listeners = new Set<() => void>();

const read = () => {
  const now = measure();
  // Without an on-screen keyboard a window is as low as it is made.
  whole = last && mobileOrTablet() ? wholeHeight(whole, last, now, window.screen) : now.height;
  last = now;
  const scale = getRoomScale();
  const next = fitsCallAboveChat(document.body.clientWidth / scale, whole / scale);
  if (next === fits) return;
  fits = next;
  listeners.forEach((tell) => tell());
};

let stop: (() => void) | undefined;
const subscribe = (tell: () => void) => {
  if (listeners.size === 0) {
    window.addEventListener('resize', read);
    const offScale = onRoomScale(read);
    stop = () => {
      window.removeEventListener('resize', read);
      offScale();
      last = undefined;
    };
    read();
  }
  listeners.add(tell);
  return () => {
    listeners.delete(tell);
    if (listeners.size === 0) stop?.();
  };
};

const snapshot = () => {
  if (listeners.size === 0) read();
  return fits;
};

/**
 * Whether the window has room for a call above its chat. It goes by the
 * window, not by the device, and an on-screen keyboard changes nothing: who
 * types keeps what they had.
 */
export const useCallAboveChat = (): boolean => useSyncExternalStore(subscribe, snapshot);
