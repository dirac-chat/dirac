import { useCallback, useSyncExternalStore } from 'react';
import { Room, RoomStateEvent, UserEvent } from 'matrix-js-sdk';
import { useMatrixClient } from './useMatrixClient';
import { getNotificationDisplayName } from '../notifications/displayName';

export const useRoomDisplayName = (room: Room | null | undefined) => {
  const mx = useMatrixClient();
  const state = room?.currentState;
  const subscribe = useCallback(
    (changed: () => void) => {
      state?.on(RoomStateEvent.Members, changed);
      mx.on(UserEvent.DisplayName, changed);
      return () => {
        state?.removeListener(RoomStateEvent.Members, changed);
        mx.removeListener(UserEvent.DisplayName, changed);
      };
    },
    [mx, state]
  );
  const snapshot = useCallback(() => getNotificationDisplayName(mx, room), [mx, room]);
  return useSyncExternalStore(subscribe, snapshot);
};
