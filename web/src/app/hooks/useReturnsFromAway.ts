import { useSyncExternalStore } from 'react';
import { mobileOrTablet } from '../utils/user-agent';

/**
 * How long the page must have been out of sight for what it last heard to be
 * old news: about when the Android app stops syncing in the background, and a
 * phone suspends what is not on its screen.
 */
export const AWAY_MS = 30_000;

let returns = 0;
let hiddenAt: number | undefined;
const listeners = new Set<() => void>();

const onVisibility = () => {
  if (document.visibilityState === 'hidden') {
    hiddenAt ??= Date.now();
    return;
  }
  const away = hiddenAt !== undefined && Date.now() - hiddenAt >= AWAY_MS;
  hiddenAt = undefined;
  if (!away) return;
  returns += 1;
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
  // On a computer the app goes on in the background, and what it heard last
  // is as true after that as before.
  if (!mobileOrTablet()) return () => undefined;
  if (listeners.size === 0) document.addEventListener('visibilitychange', onVisibility);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    document.removeEventListener('visibilitychange', onVisibility);
    hiddenAt = undefined;
  };
};

/**
 * Counts the times a phone's page came back on the screen after the system
 * may have stopped it: whatever it was told before that is to be heard anew.
 */
export const useReturnsFromAway = (): number => useSyncExternalStore(subscribe, () => returns);
