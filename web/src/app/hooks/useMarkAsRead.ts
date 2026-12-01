import { useCallback } from 'react';
import { useCommand } from '../../backend/hooks';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { markRoomsRead } from '../utils/markRoomsRead';

/**
 * Marks rooms as read up to their latest event, whether they are open or
 * not. The receipt is private when the user hides their activity. Resolves to
 * the rooms that could not be marked; never rejects.
 */
export const useMarkAsRead = () => {
  const command = useCommand();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');

  return useCallback(
    (roomIds: string | Iterable<string>): Promise<string[]> => {
      const ids = typeof roomIds === 'string' ? [roomIds] : Array.from(roomIds);
      return markRoomsRead(ids, (roomId) =>
        command('room.markRead', { roomId, private: hideActivity })
      );
    },
    [command, hideActivity]
  );
};
