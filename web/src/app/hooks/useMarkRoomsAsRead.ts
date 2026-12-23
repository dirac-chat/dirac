import { useCallback, useContext } from 'react';
import { useAccount, useCommand } from '../../backend/hooks';
import { ReadFailuresContext } from '../features/room/NoticeToasts';
import { settings } from '../state/preferences';
import { wasCancelled } from '../utils/quietRetry';
import { markAsReadFailure, roomSetKey } from '../utils/markRoomsRead';

/**
 * Marks the main timeline of every room in a list. As in `useMarkAsRead`, only
 * the user asks for it again.
 */
export const useMarkRoomsAsRead = () => {
  const account = useAccount();
  const command = useCommand();
  const reportFailure = useContext(ReadFailuresContext);

  return useCallback(
    (roomIds: string[]) => {
      const ids = [...new Set(roomIds)];
      const key = roomSetKey(ids);

      const run = async (attempt: string[]): Promise<void> => {
        if (attempt.length === 0) return;
        reportFailure(key);
        const failed = await command('rooms.markRead', {
          roomIds: attempt,
          private: !settings.get('activity', account),
        }).catch((error) => (wasCancelled(error) ? [] : attempt));
        if (failed.length > 0) {
          reportFailure(key, {
            message: markAsReadFailure(failed.length, attempt.length),
            retry: () => run(failed),
          });
        }
      };

      return run(ids);
    },
    [account, command, reportFailure]
  );
};
