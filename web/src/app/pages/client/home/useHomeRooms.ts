import { useAtomValue } from 'jotai';
import { useRooms } from '../../../hooks/useRooms';
import { mDirectAtom } from '../../../state/mDirectList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { useOrphanRooms } from '../../../state/hooks/roomSelectors';

export const useHomeRooms = () => {
  const rooms = useRooms();
  const mDirects = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  return useOrphanRooms(rooms, allRoomsAtom, mDirects, roomToParents);
};
