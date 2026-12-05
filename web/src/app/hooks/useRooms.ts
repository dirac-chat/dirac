import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  useAccount,
  useReplica,
  useSignIn,
  useStreamItem,
  useStreamValue,
} from '../../backend/hooks';
import { RoomSummary } from '../../backend/protocol.gen';
import { Rooms, roomIdForAlias } from '../state/rooms';

/**
 * The account's rooms, for looking one up by ID. The object keeps its
 * identity and does not re-render the component when rooms change; use
 * `useRoomSummary` for a room that is shown.
 */
export const useRooms = (): Rooms => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  // The client root keeps this stream open, so the store is always filled.
  return useMemo(() => replica.store('rooms', {}, account, signIn), [replica, account, signIn]);
};

/**
 * The room an alias names among the account's rooms. Re-renders when the
 * answer changes, such as when the room has just been joined.
 */
export const useRoomIdForAlias = (alias: string | undefined): string | undefined => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const store = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  const get = useCallback(() => (alias ? roomIdForAlias(store, alias) : undefined), [store, alias]);
  return useSyncExternalStore(store.subscribe, get);
};

/** One room, re-rendering when it changes. */
export const useRoomSummary = (roomId: string): RoomSummary | undefined =>
  useStreamItem('rooms', {}, useAccount(), roomId);

/** The content of a global account data event; `undefined` while it does not exist. */
export const useAccountDataContent = <T>(type: string): T | undefined =>
  (useStreamValue('accountData', { type }, useAccount()) ?? undefined) as T | undefined;
