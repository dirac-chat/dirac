import { createContext, useContext } from 'react';
import { useNavigate } from 'react-router-dom';
import { RoomDetails } from '../../../backend/protocol.gen';
import { IPowerLevels } from '../../hooks/usePowerLevels';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useSwitchAccount } from '../../hooks/useSwitchAccount';
import { useUserRoomProfileState } from '../../state/hooks/userRoomProfile';
import { usePrivilegedCreators, useRoomDetails } from '../../hooks/useRoomDetails';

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
  const creators = usePrivilegedCreators(details);
  return { roomId, details, powerLevels, creators };
};

/**
 * Where a profile leads: in the account that looks, which opens first if it
 * is not the one open in the app.
 */
export const useProfileLinks = () => {
  const navigate = useNavigate();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const switchTo = useSwitchAccount();
  const who = useUserRoomProfileState()?.who?.account;
  if (!who) {
    return {
      toRoom: (roomId: string) => navigateRoom(roomId),
      toSpace: (spaceId: string) => navigateSpace(spaceId),
      toPath: (path: string) => navigate(path),
    };
  }
  const go = (destination: Parameters<typeof switchTo>[1]) => {
    // The rail says why, if it cannot be opened.
    switchTo(who, destination).catch(() => undefined);
  };
  return {
    toRoom: (roomId: string) => go({ kind: 'room', roomId }),
    toSpace: (spaceId: string) => go({ kind: 'space', spaceId }),
    toPath: (path: string) => go({ kind: 'path', path }),
  };
};
