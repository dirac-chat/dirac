import { useCallback, useContext, useMemo } from 'react';
import type { ArrangedPlace } from '../../backend/protocol.gen';
import { useCommand } from '../../backend/hooks';
import { ReadFailuresContext } from '../features/room/NoticeToasts';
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

/** What did not work, for a place a room was to have. */
const refusalOf = (to: ArrangedPlace): string => {
  if (to.t === 'on') return 'Could not pin the room.';
  if (to.t === 'out') return 'Could not unpin the room.';
  return 'Could not move the pinned room.';
};

/** What changes the pinned rooms. What is refused is told, with a way to try again. */
export const usePinnedRoomsActions = () => {
  const command = useCommand();
  const reportFailure = useContext(ReadFailuresContext);

  /** Puts a room in its place among the pinned ones, or off them. */
  const arrange = useCallback(
    async (item: string, to: ArrangedPlace) => {
      const key = `pin ${item}`;
      const send = async () => {
        reportFailure(key);
        try {
          await command('account.arrange', { list: 'pinnedRooms', item, to });
        } catch (error) {
          reportFailure(key, {
            message: refusalOf(to),
            retry: () => {
              send().catch(() => undefined);
            },
          });
          throw error;
        }
      };
      await send();
    },
    [command, reportFailure]
  );
  const pinRoom = useCallback((roomId: string) => arrange(roomId, { t: 'on' }), [arrange]);
  const unpinRoom = useCallback((roomId: string) => arrange(roomId, { t: 'out' }), [arrange]);

  return { pinRoom, unpinRoom, movePinnedRoom: arrange };
};
