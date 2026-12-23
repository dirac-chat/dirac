import { useCallback } from 'react';
import { useSwitchAccount } from '../../../hooks/useSwitchAccount';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useSettingsPlace } from '../useSettingsPlace';
import { useRoomHere } from './room';

/**
 * Leaves the settings for another room or space of the account, which opens
 * first if it is not the one open in the app.
 */
export const useGoTo = () => {
  const { who, foreign, what } = useRoomHere();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const switchTo = useSwitchAccount();
  const { closeThen } = useSettingsPlace();
  return useCallback(
    (roomId: string, eventId?: string) => {
      closeThen(() => {
        if (foreign) {
          switchTo(
            who.account,
            what === 'space'
              ? { kind: 'space', spaceId: roomId }
              : { kind: 'room', roomId, eventId }
          ).catch(() => undefined);
        } else if (what === 'space') navigateSpace(roomId);
        else navigateRoom(roomId, eventId);
      });
    },
    [who, foreign, what, navigateRoom, navigateSpace, switchTo, closeThen]
  );
};
