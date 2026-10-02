import { useMemo } from 'react';
import { AccountDataEvent, MDirectContent } from '../../types/matrix/accountData';
import { useAccountDataContent, useRooms } from './useRooms';
import { useAllJoinedRoomsSet } from './useGetRoom';

/** The users the account has a joined direct chat with. */
export const useDirectUsers = (): string[] => {
  const content = useAccountDataContent<MDirectContent>(AccountDataEvent.Direct);
  const rooms = useRooms();
  const allJoinedRooms = useAllJoinedRoomsSet();

  const users = useMemo(() => {
    if (!content || typeof content !== 'object') return [];

    return Object.keys(content).filter((userId) => {
      const directRooms = content[userId];
      if (!Array.isArray(directRooms)) return false;
      return directRooms.some(
        (roomId) => typeof roomId === 'string' && allJoinedRooms.has(roomId) && !!rooms.get(roomId)
      );
    });
  }, [content, rooms, allJoinedRooms]);

  return users;
};
