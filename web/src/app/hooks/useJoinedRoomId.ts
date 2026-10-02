import { useMemo } from 'react';
import { isRoomAlias } from '../utils/matrix';
import { roomIdForAlias } from '../state/rooms';
import { useRooms } from './useRooms';

/** The joined room an ID or alias names, when the account is in it. */
export const useJoinedRoomId = (allRooms: string[], roomIdOrAlias: string): string | undefined => {
  const rooms = useRooms();

  const joinedRoomId = useMemo(() => {
    const roomId = isRoomAlias(roomIdOrAlias)
      ? roomIdForAlias(rooms, roomIdOrAlias)
      : roomIdOrAlias;

    if (roomId && allRooms.includes(roomId)) return roomId;
    return undefined;
  }, [rooms, allRooms, roomIdOrAlias]);

  return joinedRoomId;
};
