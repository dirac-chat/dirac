import { useCallback, useMemo } from 'react';
import type { ArrangedPlace } from '../../backend/protocol.gen';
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
  const command = useCommand();

  /** Puts a room in its place among the pinned ones, or off them. */
  const arrange = useCallback(
    async (item: string, to: ArrangedPlace) => {
      await command('account.arrange', { list: 'pinnedRooms', item, to });
    },
    [command]
  );
  const pinRoom = useCallback((roomId: string) => arrange(roomId, { t: 'on' }), [arrange]);
  const unpinRoom = useCallback((roomId: string) => arrange(roomId, { t: 'out' }), [arrange]);

  return { pinRoom, unpinRoom, movePinnedRoom: arrange };
};
