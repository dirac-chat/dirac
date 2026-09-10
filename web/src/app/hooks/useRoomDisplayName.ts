import { useCallback, useSyncExternalStore } from 'react';
import { Room } from 'matrix-js-sdk';
import { useMatrixClient } from './useMatrixClient';
import {
  getNotificationDisplayName,
  subscribeNotificationDisplayName,
} from '../notifications/displayName';

export const useRoomDisplayName = (room: Room | null | undefined) => {
  const mx = useMatrixClient();
  const subscribe = useCallback(
    (changed: () => void) => subscribeNotificationDisplayName(mx, room, changed),
    [mx, room]
  );
  const snapshot = useCallback(() => getNotificationDisplayName(mx, room), [mx, room]);
  return useSyncExternalStore(subscribe, snapshot);
};
