import { useCallback, useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MatrixClient } from 'matrix-js-sdk';
import { useSyncState } from '../../hooks/useSyncState';
import {
  ConnectionState,
  connectedAtom,
  connectionStateAtom,
  initialConnectionState,
  syncStateConnected,
} from '../connectionState';

type ConnectionStateBinderProps = {
  mx: MatrixClient;
};

/**
 * Feeds `connectionStateAtom` from `ClientEvent.Sync` plus the browser's
 * online/offline events. Mount exactly once per client, next to the
 * `SyncStatus` banner that reads the same atom.
 */
export function ConnectionStateBinder({ mx }: ConnectionStateBinderProps) {
  const setConnectionState = useSetAtom(connectionStateAtom);

  useSyncState(
    mx,
    useCallback(
      (syncState, previousSyncState, data) => {
        setConnectionState((current) => {
          // A connected sync state is proof of a live round trip, so it also
          // lifts the `offline` fast-fail. The SDK re-emits SYNCING after every
          // successful poll, so this is reached even without a state
          // transition. Cache-only emissions are the exception: the startup
          // PREPARED that `syncFromCache` emits involves zero HTTP, so it says
          // nothing about the network — record the state, but never let it
          // clear `offline`.
          const fromCache = data?.fromCache === true;
          const offline = current.offline && (fromCache || !syncStateConnected(syncState));
          if (
            current.syncState === syncState &&
            current.previousSyncState === previousSyncState &&
            current.offline === offline
          ) {
            // Keep the object identity stable: SYNCING → SYNCING repeats on
            // every poll and must not re-render every consumer.
            return current;
          }
          return { syncState, previousSyncState, offline };
        });
      },
      [setConnectionState]
    )
  );

  useEffect(() => {
    const setOffline = (offline: boolean) =>
      setConnectionState((current) =>
        current.offline === offline ? current : { ...current, offline }
      );

    // Sample the platform's own state here rather than at module import: the
    // bundle may be evaluated before the network stack is up on a cold launch.
    setOffline(navigator.onLine === false);

    const handleOffline = () => {
      setOffline(true);
    };
    const handleOnline = () => {
      // Clear the flag right away instead of waiting for a connected sync
      // emission: `retryImmediately` is a no-op unless sync is already in
      // keepalive backoff, so the gate could otherwise stay shut for up to the
      // poll timeout after the network is back. The interface returning is
      // evidence enough — a premature send just lands in the SDK's retry queue,
      // and the failed-send UI covers the worst case. Sync-state-based
      // disconnection (ERROR/RECONNECTING/STOPPED) still gates independently.
      setOffline(false);
      // Cut sync's backoff short so it notices too.
      mx.retryImmediately();
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [mx, setConnectionState]);

  // Client swap / logout must not leave the last client's state behind.
  useEffect(
    () => () => {
      setConnectionState(initialConnectionState());
    },
    [setConnectionState]
  );

  return null;
}

export const useConnectionState = (): ConnectionState => useAtomValue(connectionStateAtom);

export const useConnected = (): boolean => useAtomValue(connectedAtom);
