import { useContext, useMemo } from 'react';
import type { ArrangedPlace } from '../../backend/protocol.gen';
import { useCommand } from '../../backend/hooks';
import { AccountDataEvent, DiracPinnedRoomsContent } from '../../types/matrix/accountData';
import { ReadFailuresContext } from '../features/room/NoticeToasts';
import { useAccountDataContent, useRooms } from './useRooms';

/** The pinned rooms that are known here, each once, in the order they were given. */
export const usePinnedRoomIds = (): string[] => {
  const rooms = useRooms();
  const kept = useAccountDataContent<DiracPinnedRoomsContent>(AccountDataEvent.DiracPinnedRooms);

  return useMemo(() => {
    // Any app can have written it, and anything.
    const named: unknown = kept?.room_ids;
    const known = new Set<string>();
    if (Array.isArray(named)) {
      named.forEach((one: unknown) => {
        if (typeof one === 'string' && rooms.get(one)) known.add(one);
      });
    }
    return [...known];
  }, [rooms, kept]);
};

/** What did not work, for a place a room was to have. */
const refusalOf = (to: ArrangedPlace): string => {
  if (to.t === 'on') return 'Could not pin the room.';
  if (to.t === 'out') return 'Could not unpin the room.';
  return 'Could not move the pinned room.';
};

/**
 * What changes the pinned rooms: each gives a room its place among them. What
 * is refused is told, with a way to try again.
 */
export const usePinnedRoomsActions = () => {
  const command = useCommand();
  const report = useContext(ReadFailuresContext);

  return useMemo(() => {
    const movePinnedRoom = async (item: string, to: ArrangedPlace): Promise<void> => {
      const notice = `pin ${item}`;
      const again = () => {
        movePinnedRoom(item, to).catch(() => undefined);
      };
      report(notice);
      try {
        await command('account.arrange', { list: 'pinnedRooms', item, to });
      } catch (error) {
        report(notice, { message: refusalOf(to), retry: again });
        throw error;
      }
    };
    return {
      movePinnedRoom,
      pinRoom: (roomId: string) => movePinnedRoom(roomId, { t: 'on' }),
      unpinRoom: (roomId: string) => movePinnedRoom(roomId, { t: 'out' }),
    };
  }, [command, report]);
};
