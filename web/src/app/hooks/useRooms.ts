import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  useAccount,
  useReplica,
  useSignIn,
  useStreamItem,
  useStreamValue,
} from '../../backend/hooks';
import { RoomSummary } from '../../backend/protocol.gen';
import { Rooms, encryptedRoomIds, roomIdForAlias } from '../state/rooms';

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

/**
 * Every room of the account, as a list that is a new array whenever any room
 * changes (a name, an alias, new activity) and re-renders the component then:
 * for what is worked out over many rooms, such as a list's order and links.
 */
export const useRoomList = (): readonly RoomSummary[] => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const store = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  return useSyncExternalStore(store.subscribe, store.all);
};

/** The account's rooms that are encrypted. Re-renders, with another set, only when others are. */
export const useEncryptedRooms = (): ReadonlySet<string> => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const store = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  const get = useCallback(() => encryptedRoomIds(store), [store]);
  return useSyncExternalStore(store.subscribe, get);
};

/** One room, re-rendering when it changes. */
export const useRoomSummary = (roomId: string): RoomSummary | undefined =>
  useStreamItem('rooms', {}, useAccount(), roomId);

/** The content of a global account data event; `undefined` while it does not exist. */
export const useAccountDataContent = <T>(type: string): T | undefined =>
  (useStreamValue('accountData', { type }, useAccount()) ?? undefined) as T | undefined;
