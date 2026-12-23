import { useMemo } from 'react';
import { useAccount, useStreamValue, useStreamValuesOfMany } from '../../backend/hooks';
import { RoomDetails } from '../../backend/protocol.gen';
import { IPowerLevels, PowerLevelActions } from './usePowerLevels';
import { RoomPermissionsAPI, getRoomPermissionsAPI } from './useRoomPermissions';
import { creatorsSupported } from '../utils/matrix';

/** What an open room needs beyond its summary; `undefined` until it has loaded. */
export const useRoomDetails = (roomId: string): RoomDetails | undefined =>
  useStreamValue('room', { roomId }, useAccount());

/**
 * The details of several rooms, by room ID; a room is missing until its
 * details have loaded. Each room's details are a stream of their own.
 */
export const useRoomsDetails = (roomIds: readonly string[]): Map<string, RoomDetails> => {
  const values = useStreamValuesOfMany(
    'room',
    roomIds.map((roomId) => ({ roomId })),
    useAccount()
  );
  return useMemo(() => {
    const map = new Map<string, RoomDetails>();
    values.forEach((details) => {
      if (details) map.set(details.summary.roomId, details);
    });
    return map;
  }, [values]);
};

/**
 * The creators who hold power above every level. `RoomDetails.creators` names
 * whoever created the room in every room version; only from version 12 on
 * (MSC4289) does that make them more than an ordinary user with their level.
 * A room whose version is not known yet has no such creators.
 */
export const privilegedCreators = (
  details: Pick<RoomDetails, 'version' | 'creators'> | undefined
): Set<string> => {
  if (!details?.version || !creatorsSupported(details.version)) return new Set();
  return new Set(details.creators);
};

/**
 * The creators whose power is named in the room's power levels. Where they
 * stand above every level they may not be.
 */
export const namedCreators = (
  details: Pick<RoomDetails, 'version' | 'creators'> | undefined
): readonly string[] => (privilegedCreators(details).size > 0 ? [] : details?.creators ?? []);

/** `privilegedCreators`, kept the same set while the room's creators stay the same. */
export const usePrivilegedCreators = (details: RoomDetails | undefined): Set<string> => {
  const version = details?.version;
  const creators = details?.creators;
  return useMemo(() => privilegedCreators(creators && { creators, version }), [creators, version]);
};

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
      privilegedCreators(details),
      details.powerLevels as IPowerLevels
    );
    return {
      event: (type) => api.event(type, userId),
      stateEvent: (type) => api.stateEvent(type, userId),
      action: (action) => api.action(action, userId),
    };
  }, [details, userId]);
};

/** What anyone may do in a room, by user ID, from its details. */
export const roomPermissions = (details: RoomDetails): RoomPermissionsAPI =>
  getRoomPermissionsAPI(privilegedCreators(details), details.powerLevels as IPowerLevels);
