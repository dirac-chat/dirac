import { atom } from 'jotai';
import { SyncState } from '../../backend/protocol.gen';

export type ConnectionState = {
  /** What the account's sync is doing; `null` until the backend has said. */
  syncState: SyncState | null;
  /** The state that preceded it; `undefined` before the first one. */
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
  state === 'running' || state === 'idle';

/**
 * Whether the account is connected enough for uploads to make sense. An
 * `error` or `offline` sync is not.
 *
 * A `null` sync state — nothing heard from the backend yet — counts as
 * connected, so that nothing flashes during startup.
 */
export const isConnected = ({ syncState, offline }: ConnectionState): boolean => {
  if (offline) return false;
  if (syncState === null) return true;
  return syncStateConnected(syncState);
};

export const connectedAtom = atom((get) => isConnected(get(connectionStateAtom)));
