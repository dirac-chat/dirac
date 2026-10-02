import { useCallback, useMemo } from 'react';
import { useMatrixClient } from './useMatrixClient';
import { useAccountData } from './useAccountData';
import { DiracPinnedRoomsContent, AccountDataEvent } from '../../types/matrix/accountData';

const getPinnedRoomIds = (
  mx: ReturnType<typeof useMatrixClient>,
  content?: DiracPinnedRoomsContent
): string[] => {
  if (!Array.isArray(content?.room_ids)) return [];

  return Array.from(
    new Set(
      content.room_ids.filter(
        (roomId): roomId is string => typeof roomId === 'string' && !!mx.getRoom(roomId)
      )
    )
  );
};

export const usePinnedRoomIds = (): string[] => {
  const mx = useMatrixClient();
  const event = useAccountData(AccountDataEvent.DiracPinnedRooms);

  return useMemo(() => getPinnedRoomIds(mx, event?.getContent<DiracPinnedRoomsContent>()), [mx, event]);
};

export const usePinnedRooms = (): Set<string> => {
  const pinnedRoomIds = usePinnedRoomIds();

  return useMemo(() => new Set(pinnedRoomIds), [pinnedRoomIds]);
};

export const usePinnedRoomsActions = () => {
  const mx = useMatrixClient();
  const event = useAccountData(AccountDataEvent.DiracPinnedRooms);

  const setPinnedRooms = useCallback(
    async (roomIds: Iterable<string>) => {
      const pinnedRoomIds = Array.from(
        new Set(Array.from(roomIds).filter((roomId) => !!mx.getRoom(roomId)))
      );

      await mx.setAccountData(AccountDataEvent.DiracPinnedRooms as any, {
        ...(event?.getContent<DiracPinnedRoomsContent>() ?? {}),
        room_ids: pinnedRoomIds,
      } as any);
    },
    [mx, event]
  );

  const pinRoom = useCallback(
    async (roomId: string) => {
      if (!mx.getRoom(roomId)) return;

      const pinnedRooms = getPinnedRoomIds(mx, event?.getContent<DiracPinnedRoomsContent>());
      if (pinnedRooms.includes(roomId)) return;

      await setPinnedRooms([...pinnedRooms, roomId]);
    },
    [mx, event, setPinnedRooms]
  );

  const unpinRoom = useCallback(
    async (roomId: string) => {
      const pinnedRooms = getPinnedRoomIds(mx, event?.getContent<DiracPinnedRoomsContent>());
      if (!pinnedRooms.includes(roomId)) return;

      await setPinnedRooms(pinnedRooms.filter((id) => id !== roomId));
    },
    [mx, event, setPinnedRooms]
  );

  return { pinRoom, unpinRoom, setPinnedRooms };
};
