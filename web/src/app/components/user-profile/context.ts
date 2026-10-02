import { createContext, useContext, useMemo } from 'react';
import { RoomDetails } from '../../../backend/protocol.gen';
import { IPowerLevels } from '../../hooks/usePowerLevels';
import { useRoomDetails } from '../../hooks/useRoomDetails';

/** The room a user's profile is shown for. */
const ProfileRoomContext = createContext<string | null>(null);

export const ProfileRoomProvider = ProfileRoomContext.Provider;

export const useProfileRoomId = (): string => {
  const roomId = useContext(ProfileRoomContext);
  if (!roomId) throw new Error('The profile is not shown for a room');
  return roomId;
};

const NO_POWER_LEVELS: IPowerLevels = {};

export type ProfileRoom = {
  roomId: string;
  details: RoomDetails | undefined;
  powerLevels: IPowerLevels;
  creators: Set<string>;
};

/** The room of the profile with what its power checks read. */
export const useProfileRoom = (): ProfileRoom => {
  const roomId = useProfileRoomId();
  const details = useRoomDetails(roomId);
  const powerLevels = (details?.powerLevels as IPowerLevels | undefined) ?? NO_POWER_LEVELS;
  const creatorList = details?.creators;
  const creators = useMemo(() => new Set(creatorList ?? []), [creatorList]);
  return { roomId, details, powerLevels, creators };
};
