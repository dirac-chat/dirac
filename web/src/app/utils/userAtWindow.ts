/**
 * How long after the last input a window in focus still has somebody at it.
 * Longer than the account's presence takes to turn idle: somebody who reads
 * along for a while gives none, and their other devices stay silent then.
 */
export const AWAY_AFTER_MS = 30 * 60_000;

/** What counts as the user being at the window. */
export const USER_INPUT = [
  'keydown',
  'pointerdown',
  'pointermove',
  'wheel',
  'touchstart',
  'focus',
] as const;

// A window counts as in use from when it is opened.
let lastInputAt = Date.now();
const returned = new Set<() => void>();

/** Whether the user gave input in this window lately. */
export const userAtWindow = (now = Date.now()): boolean => now - lastInputAt < AWAY_AFTER_MS;

/** Whether this window is in front, with the user at it. */
export const windowInFront = (): boolean =>
  document.visibilityState === 'visible' && document.hasFocus() && userAtWindow();

const onInput = () => {
  const wasHere = userAtWindow();
  lastInputAt = Date.now();
  if (!wasHere) Array.from(returned).forEach((tell) => tell());
};

if (typeof window !== 'undefined') {
  const options = { capture: true, passive: true };
  USER_INPUT.forEach((type) => window.addEventListener(type, onInput, options));
}

/** Calls back with the first input after the user was away from the window. */
export const onUserReturn = (tell: () => void): (() => void) => {
  returned.add(tell);
  return () => {
    returned.delete(tell);
  };
};
