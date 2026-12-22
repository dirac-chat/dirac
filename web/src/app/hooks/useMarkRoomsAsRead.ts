import { useCallback, useContext } from 'react';
import { useStore } from 'jotai';
import { useCommand } from '../../backend/hooks';
import { ReadFailuresContext } from '../features/room/NoticeToasts';
import { settingsAtom } from '../state/settings';
import { wasCancelled } from '../utils/quietRetry';
import { markAsReadFailure, roomSetKey } from '../utils/markRoomsRead';

/**
 * Marks the main timeline of every room in a list. As in `useMarkAsRead`, only
 * the user asks for it again.
 */
export const useMarkRoomsAsRead = () => {
  const command = useCommand();
  const reportFailure = useContext(ReadFailuresContext);
  const store = useStore();

  return useCallback(
    (roomIds: string[]) => {
      const ids = [...new Set(roomIds)];
      const key = roomSetKey(ids);

      const run = async (attempt: string[]): Promise<void> => {
        if (attempt.length === 0) return;
        reportFailure(key);
        const failed = await command('rooms.markRead', {
          roomIds: attempt,
          private: store.get(settingsAtom).hideActivity,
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
    [command, reportFailure, store]
  );
};
