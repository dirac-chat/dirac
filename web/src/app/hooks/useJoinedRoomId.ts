import { isRoomAlias } from '../utils/matrix';
import { useRoomIdForAlias } from './useRooms';

/** The ID of the room an ID or an alias names, when it is among `allRooms`. */
export const useJoinedRoomId = (allRooms: string[], roomIdOrAlias: string): string | undefined => {
  const alias = isRoomAlias(roomIdOrAlias) ? roomIdOrAlias : undefined;
  const aliasRoomId = useRoomIdForAlias(alias);
  const roomId = alias ? aliasRoomId : roomIdOrAlias;
  return roomId && allRooms.includes(roomId) ? roomId : undefined;
};
