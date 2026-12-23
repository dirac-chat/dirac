import { useSyncExternalStore } from 'react';

/**
 * Whether something stands over the client's page in the window itself, not
 * as a dialog in the portal: the settings. The page stays as it is under it,
 * hidden and without input, and must not act as if the user looked at it: no
 * message there is read, no key goes to its composer, its call shows no
 * picture.
 */
let covers = 0;
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((listener) => listener());

export const pageCovered = (): boolean => covers > 0;

/** Hears of the page being covered and uncovered; the returned function stops. */
export const onPageCover = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Covers the page until the returned function is called. */
export const coverPage = (): (() => void) => {
  covers += 1;
  tell();
  return () => {
    covers -= 1;
    tell();
  };
};

export const usePageCovered = (): boolean => useSyncExternalStore(onPageCover, pageCovered);
