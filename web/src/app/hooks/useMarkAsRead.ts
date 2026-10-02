import { useCallback } from 'react';
import { useCommand } from '../../backend/hooks';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';

/**
 * Marks rooms as read up to their latest event, whether they are open or
 * not. The receipt is private when the user hides their activity.
 */
export const useMarkAsRead = () => {
  const command = useCommand();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');

  return useCallback(
    (roomIds: string | Iterable<string>) => {
      const ids = typeof roomIds === 'string' ? [roomIds] : Array.from(roomIds);
      ids.forEach((roomId) => {
        command('room.markRead', { roomId, private: hideActivity }).catch(() => undefined);
      });
    },
    [command, hideActivity]
  );
};
