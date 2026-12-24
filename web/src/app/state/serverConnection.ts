import { useSyncExternalStore } from 'react';
import type { ServerConnection } from '../../backend/serverTransport';

/*
 * Whether a page served by a Dirac server reaches it. While the socket is
 * down, nothing the page shows is current: the banner says so.
 */

let state: ServerConnection = 'open';
const listeners = new Set<() => void>();

export const setServerConnection = (next: ServerConnection): void => {
  if (state === next) return;
  state = next;
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Hears when the page loses its Dirac server or the desktop app, and when it is back. */
export const onServerConnection = (hear: (now: ServerConnection) => void): (() => void) =>
  subscribe(() => hear(state));

/** Whether the page lost its Dirac server, which it tries to reach again. */
export const useServerLost = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => state === 'lost',
    () => false
  );
