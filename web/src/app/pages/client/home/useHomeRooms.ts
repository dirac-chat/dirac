import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useRooms } from '../../../hooks/useRooms';
import { useDirects, useOrphanRooms } from '../../../state/hooks/roomSelectors';
import { mDirectAtom } from '../../../state/mDirectList';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';

/** All direct chats, and the other rooms that are in no space. */
export const useHomeSections = (): { people: string[]; others: string[] } => {
  const rooms = useRooms();
  const directs = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);

  return {
    people: useDirects(rooms, allRoomsAtom, directs),
    others: useOrphanRooms(rooms, allRoomsAtom, directs, roomToParents),
  };
};

/** Every room Home holds. */
export const useHomeRooms = (): string[] => {
  const { people, others } = useHomeSections();
  return useMemo(() => [...people, ...others], [people, others]);
};
