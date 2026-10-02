import { useMemo } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';
import { RoomDetails } from '../../backend/protocol.gen';
import { IPowerLevels, PowerLevelActions } from './usePowerLevels';
import { getRoomPermissionsAPI } from './useRoomPermissions';

/** What an open room needs beyond its summary; `undefined` until it has loaded. */
export const useRoomDetails = (roomId: string): RoomDetails | undefined =>
  useStreamValue('room', { roomId }, useAccount());

/** What the account itself may do in a room. */
export type OwnPermissions = {
  /** Send a message-like event of this type. */
  event(type: string): boolean;
  /** Send a state event of this type. */
  stateEvent(type: string): boolean;
  action(action: PowerLevelActions): boolean;
};

const NOTHING: OwnPermissions = {
  event: () => false,
  stateEvent: () => false,
  action: () => false,
};

export const useOwnPermissions = (details: RoomDetails | undefined): OwnPermissions => {
  const userId = useAccount();
  return useMemo(() => {
    if (!details) return NOTHING;
    const api = getRoomPermissionsAPI(
      new Set(details.creators),
      details.powerLevels as IPowerLevels
    );
    return {
      event: (type) => api.event(type, userId),
      stateEvent: (type) => api.stateEvent(type, userId),
      action: (action) => api.action(action, userId),
    };
  }, [details, userId]);
};
