import { useCallback, useSyncExternalStore } from 'react';

type MediaQueryEntry = {
  mql: MediaQueryList;
  listeners: Set<() => void>;
  handleChange: () => void;
};

// Share one MediaQueryList and change listener per distinct query string across
// the entire app so repeated mounts (e.g. per-message overlays) do not create
// hundreds of duplicate listeners.
const mediaQueryEntries = new Map<string, MediaQueryEntry>();

const getMediaQueryEntry = (query: string): MediaQueryEntry | undefined => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
  const existing = mediaQueryEntries.get(query);
  if (existing) return existing;
  const mql = window.matchMedia(query);
  const listeners = new Set<() => void>();
  const handleChange = () => {
    listeners.forEach((listener) => listener());
  };
  const entry: MediaQueryEntry = { mql, listeners, handleChange };
  mediaQueryEntries.set(query, entry);
  return entry;
};

const subscribeMediaQuery = (query: string, listener: () => void): (() => void) => {
  const entry = getMediaQueryEntry(query);
  if (!entry) return () => undefined;
  if (entry.listeners.size === 0) {
    entry.mql.addEventListener('change', entry.handleChange);
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      entry.mql.removeEventListener('change', entry.handleChange);
      if (mediaQueryEntries.get(query) === entry) {
        mediaQueryEntries.delete(query);
      }
    }
  };
};

const getMediaQuerySnapshot = (query: string): boolean => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return (mediaQueryEntries.get(query)?.mql ?? window.matchMedia(query)).matches;
};

export const useMediaQuery = (query: string): boolean => {
  const subscribe = useCallback(
    (listener: () => void) => subscribeMediaQuery(query, listener),
    [query]
  );
  const getSnapshot = useCallback(() => getMediaQuerySnapshot(query), [query]);

  return useSyncExternalStore(subscribe, getSnapshot, () => false);
};
