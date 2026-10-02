import { useCallback, useMemo } from 'react';
import { useCommand } from '../../backend/hooks';
import { useAccountDataContent, useRooms } from './useRooms';
import { DiracPinnedRoomsContent, AccountDataEvent } from '../../types/matrix/accountData';
import { Rooms } from '../state/rooms';

const getPinnedRoomIds = (rooms: Rooms, content?: DiracPinnedRoomsContent): string[] => {
  if (!Array.isArray(content?.room_ids)) return [];

  return Array.from(
    new Set(
      content.room_ids.filter(
        (roomId): roomId is string => typeof roomId === 'string' && !!rooms.get(roomId)
      )
    )
  );
};

export const usePinnedRoomIds = (): string[] => {
  const rooms = useRooms();
  const content = useAccountDataContent<DiracPinnedRoomsContent>(AccountDataEvent.DiracPinnedRooms);

  return useMemo(() => getPinnedRoomIds(rooms, content), [rooms, content]);
};

export const usePinnedRooms = (): Set<string> => {
  const pinnedRoomIds = usePinnedRoomIds();

  return useMemo(() => new Set(pinnedRoomIds), [pinnedRoomIds]);
};

export const usePinnedRoomsActions = () => {
  const rooms = useRooms();
  const command = useCommand();
  const content = useAccountDataContent<DiracPinnedRoomsContent>(AccountDataEvent.DiracPinnedRooms);

  const setPinnedRooms = useCallback(
    async (roomIds: Iterable<string>) => {
      const pinnedRoomIds = Array.from(
        new Set(Array.from(roomIds).filter((roomId) => !!rooms.get(roomId)))
      );

      await command('account.setData', {
        type: AccountDataEvent.DiracPinnedRooms,
        content: { ...(content ?? {}), room_ids: pinnedRoomIds },
      });
    },
    [rooms, command, content]
  );

  const pinRoom = useCallback(
    async (roomId: string) => {
      if (!rooms.get(roomId)) return;

      const pinnedRooms = getPinnedRoomIds(rooms, content);
      if (pinnedRooms.includes(roomId)) return;

      await setPinnedRooms([...pinnedRooms, roomId]);
    },
    [rooms, content, setPinnedRooms]
  );

  const unpinRoom = useCallback(
    async (roomId: string) => {
      const pinnedRooms = getPinnedRoomIds(rooms, content);
      if (!pinnedRooms.includes(roomId)) return;

      await setPinnedRooms(pinnedRooms.filter((id) => id !== roomId));
    },
    [rooms, content, setPinnedRooms]
  );

  return { pinRoom, unpinRoom, setPinnedRooms };
};
