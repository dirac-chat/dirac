import { useCallback } from 'react';
import { useCommand } from '../../backend/hooks';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { markRoomsRead } from '../utils/markRoomsRead';

/**
 * Marks rooms as read up to their latest event, whether they are open or
 * not. The receipt is private when the user hides their activity. One room
 * is marked read with its threads; a list of rooms (Home, Direct, a space)
 * has each room's own timeline marked read, as v1.9.3 did. Resolves to the
 * rooms that could not be marked; never rejects.
 */
export const useMarkAsRead = () => {
  const command = useCommand();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');

  return useCallback(
    (roomIds: string | Iterable<string>): Promise<string[]> => {
      const mainOnly = typeof roomIds !== 'string';
      const ids = typeof roomIds === 'string' ? [roomIds] : Array.from(roomIds);
      return markRoomsRead(ids, (roomId) =>
        command('room.markRead', { roomId, private: hideActivity, mainOnly })
      );
    },
    [command, hideActivity]
  );
};
