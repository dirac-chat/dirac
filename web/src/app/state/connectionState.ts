import { atom } from 'jotai';
import { SyncState } from 'matrix-js-sdk';

export type ConnectionState = {
  /** Latest `ClientEvent.Sync` state; `null` until the first one arrives. */
  syncState: SyncState | null;
  /** The state that preceded it; `undefined` before the first sync event. */
  previousSyncState: SyncState | null | undefined;
  /**
   * The device reported itself offline and no sync has succeeded since. Sync
   * only notices a dead network when its long poll gives up, so the `offline`
   * event is the fast-fail path in front of it.
   */
  offline: boolean;
};

/**
 * Assumes online. The real `navigator.onLine` sample is taken by
 * `ConnectionStateBinder` in its mount effect, not here: this runs at module
 * import time, and on a cold Android launch the bundle can evaluate before the
 * platform network stack is up — which would seed a bogus `offline` that only
 * an `online` event could clear.
 */
export const initialConnectionState = (): ConnectionState => ({
  syncState: null,
  previousSyncState: undefined,
  offline: false,
});

export const connectionStateAtom = atom<ConnectionState>(initialConnectionState());

export const syncStateConnected = (state: SyncState | null): boolean =>
  state === SyncState.Prepared || state === SyncState.Syncing || state === SyncState.Catchup;

/**
 * Whether the client is connected enough to accept sends. `RECONNECTING`,
 * `ERROR` and `STOPPED` are the disconnected states.
 *
 * A `null` sync state — nothing heard from the client yet — counts as
 * connected. The gate must not flash over the composer during startup, and a
 * send before the client is `PREPARED` is not reachable anyway: the room view
 * only mounts once ClientRoot has seen `PREPARED`.
 */
export const isConnected = ({ syncState, offline }: ConnectionState): boolean => {
  if (offline) return false;
  if (syncState === null) return true;
  return syncStateConnected(syncState);
};

export const connectedAtom = atom((get) => isConnected(get(connectionStateAtom)));
