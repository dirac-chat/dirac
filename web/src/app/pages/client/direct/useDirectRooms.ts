import { useAtomValue } from 'jotai';
import { useRooms } from '../../../hooks/useRooms';
import { mDirectAtom } from '../../../state/mDirectList';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { useDirects } from '../../../state/hooks/roomSelectors';

export const useDirectRooms = () => {
  const rooms = useRooms();
  const mDirects = useAtomValue(mDirectAtom);
  return useDirects(rooms, allRoomsAtom, mDirects);
};
