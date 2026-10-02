import { useMemo } from 'react';
import { useAccount, useReplica, useStreamItem, useStreamValue } from '../../backend/hooks';
import { RoomSummary } from '../../backend/protocol.gen';
import { Rooms } from '../state/rooms';

/**
 * The account's rooms, for looking one up by ID. The object keeps its
 * identity and does not re-render the component when rooms change; use
 * `useRoomSummary` for a room that is shown.
 */
export const useRooms = (): Rooms => {
  const replica = useReplica();
  const account = useAccount();
  // The client root keeps this stream open, so the store is always filled.
  return useMemo(() => replica.store('rooms', {}, account), [replica, account]);
};

/** One room, re-rendering when it changes. */
export const useRoomSummary = (roomId: string): RoomSummary | undefined =>
  useStreamItem('rooms', {}, useAccount(), roomId);

/** The content of a global account data event; `undefined` while it does not exist. */
export const useAccountDataContent = <T>(type: string): T | undefined =>
  (useStreamValue('accountData', { type }, useAccount()) ?? undefined) as T | undefined;
