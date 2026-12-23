import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { allRoomsAtom } from '../state/room-list/roomList';

/** The IDs of the rooms the account is in: the same set until they change. */
export const useAllJoinedRoomsSet = (): Set<string> => {
  const roomIds = useAtomValue(allRoomsAtom);
  return useMemo(() => new Set(roomIds), [roomIds]);
};
