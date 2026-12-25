import { useAtomValue } from 'jotai';
import { useRooms } from '../../../hooks/useRooms';
import { useDirects, useOrphanRooms } from '../../../state/hooks/roomSelectors';
import { mDirectAtom } from '../../../state/mDirectList';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';

/**
 * What Home's list holds: all direct chats as its people, and as its others
 * the rooms that are in no space.
 */
export const useHomeSections = (): { people: string[]; others: string[] } => {
  const rooms = useRooms();
  const directs = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);

  return {
    people: useDirects(rooms, allRoomsAtom, directs),
    others: useOrphanRooms(rooms, allRoomsAtom, directs, roomToParents),
  };
};

/**
 * What Home stands for outside its list, in a search and on the rail: the
 * rooms that are in no space, without the direct chats.
 */
export const useHomeRooms = (): string[] => useHomeSections().others;
