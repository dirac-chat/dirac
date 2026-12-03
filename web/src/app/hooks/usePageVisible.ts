import { useSyncExternalStore } from 'react';

const subscribe = (listener: () => void) => {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
};

const isVisible = () => document.visibilityState !== 'hidden';

/**
 * Whether the page can be seen: false while its tab is in the background,
 * its window is minimized or the app is not in front.
 */
export const usePageVisible = (): boolean => useSyncExternalStore(subscribe, isVisible);
