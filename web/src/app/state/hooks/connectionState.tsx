import { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import {
  ConnectionState,
  connectedAtom,
  connectionStateAtom,
  initialConnectionState,
  syncStateConnected,
} from '../connectionState';

/**
 * Feeds `connectionStateAtom` from the account's sync state plus the
 * browser's online/offline events. Mount exactly once per account, next to
 * the `SyncStatus` banner.
 */
export function ConnectionStateBinder() {
  const setConnectionState = useSetAtom(connectionStateAtom);
  const sync = useStreamValue('session', {}, useAccount())?.sync ?? null;

  useEffect(() => {
    setConnectionState((current) => {
      // A running sync is proof of a live round trip, so it also lifts the
      // `offline` fast-fail.
      const offline = current.offline && !syncStateConnected(sync);
      if (current.syncState === sync && current.offline === offline) return current;
      return { syncState: sync, previousSyncState: current.syncState, offline };
    });
  }, [sync, setConnectionState]);

  useEffect(() => {
    const setOffline = (offline: boolean) =>
      setConnectionState((current) =>
        current.offline === offline ? current : { ...current, offline }
      );

    // Sample the platform's own state here rather than at module import: the
    // bundle may be evaluated before the network stack is up on a cold launch.
    setOffline(navigator.onLine === false);

    const handleOffline = () => setOffline(true);
    // The interface returning is evidence enough: clear the flag right away
    // instead of waiting for the sync to say so.
    const handleOnline = () => setOffline(false);

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [setConnectionState]);

  // An account swap or a logout must not leave the last account's state behind.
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
