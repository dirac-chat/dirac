import { useCallback, useContext } from 'react';
import { useCommand } from '../../backend/hooks';
import { ReadFailuresContext } from '../features/room/NoticeToasts';
import { useRooms } from './useRooms';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { diagnostics } from '../utils/diagnostics';
import { wasCancelled } from '../utils/quietRetry';
import { markAsReadFailure, markRoomsRead, roomSetKey } from '../utils/markRoomsRead';

/**
 * Marks rooms as read up to their latest event, whether they are open or
 * not. The receipt is private when the user hides their activity. One room
 * is marked read with its threads; a list of rooms (Home, Direct, a space)
 * has each room's own timeline marked read, as v1.9.3 did. Marking read
 * clears a room's manual unread mark, unless `keepMarkedUnread` (the Inbox's
 * Mark as Read, which v1.9.3 left it to). The backend goes on by itself while
 * the homeserver is away or busy, up to the event that was the latest when it
 * was asked: asking it anew here would read what came since. One room that
 * could not be marked is told of, with a way to try again; a caller with a
 * list tells of its own. Resolves to the rooms that could not be marked; never
 * rejects.
 */
export const useMarkAsRead = () => {
  const command = useCommand();
  const rooms = useRooms();
  const reportFailure = useContext(ReadFailuresContext);
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');

  return useCallback(
    (
      roomIds: string | Iterable<string>,
      options?: { keepMarkedUnread?: boolean }
    ): Promise<string[]> => {
      const mainOnly = typeof roomIds !== 'string';
      const ids = typeof roomIds === 'string' ? [roomIds] : Array.from(roomIds);
      const keepMarkedUnread = options?.keepMarkedUnread ?? false;
      const mark = async (): Promise<string[]> => {
        const failed = await markRoomsRead(ids, (roomId) => {
          const answer = command('room.markRead', {
            roomId,
            private: hideActivity,
            mainOnly,
            keepMarkedUnread,
          });
          diagnostics.read('asked', roomId, undefined, () => rooms.get(roomId)?.unread, answer);
          return answer.catch((error) => {
            if (!wasCancelled(error)) throw error;
          });
        });
        if (!mainOnly) {
          reportFailure(
            roomSetKey(ids),
            failed.length > 0 ? { message: markAsReadFailure(1, 1), retry: mark } : undefined
          );
        }
        return failed;
      };
      return mark();
    },
    [command, rooms, hideActivity, reportFailure]
  );
};
