import { createContext, useCallback, useContext, useMemo } from 'react';
import { useAccount, useCommand, useStreamItem } from '../../../backend/hooks';
import { JsonValue, RoomDetails, RoomSummary } from '../../../backend/protocol.gen';
import { IPowerLevels } from '../../hooks/usePowerLevels';
import { usePrivilegedCreators } from '../../hooks/useRoomDetails';
import { RoomPermissionsAPI, getRoomPermissionsAPI } from '../../hooks/useRoomPermissions';

/** The room or space whose settings are open. */
export type SettingsRoom = {
  roomId: string;
  summary: RoomSummary;
  details: RoomDetails;
  /** The joined space the settings were opened in, if any other than the room itself. */
  spaceId?: string;
};

const SettingsRoomContext = createContext<SettingsRoom | null>(null);

export const SettingsRoomProvider = SettingsRoomContext.Provider;

export const useSettingsRoom = (): SettingsRoom => {
  const room = useContext(SettingsRoomContext);
  if (!room) throw new Error('No room has its settings open');
  return room;
};

/** The room's power levels as its settings pages read them. */
export const useSettingsPowerLevels = (): IPowerLevels =>
  useSettingsRoom().details.powerLevels as IPowerLevels;

/** The creators who hold power above every level (none before room version 12). */
export const useSettingsCreators = (): Set<string> =>
  usePrivilegedCreators(useSettingsRoom().details);

/** What anyone may do in the room, by user ID. */
export const useSettingsPermissions = (): RoomPermissionsAPI => {
  const creators = useSettingsCreators();
  const powerLevels = useSettingsPowerLevels();
  return useMemo(() => getRoomPermissionsAPI(creators, powerLevels), [creators, powerLevels]);
};

/**
 * The content of one state event of the room, kept current. `undefined`
 * both while it loads and when the room has no such event.
 */
export const useRoomStateContent = <T>(type: string, stateKey = ''): T | undefined => {
  const { roomId } = useSettingsRoom();
  const event = useStreamItem('roomState', { roomId, type }, useAccount(), stateKey);
  return event?.content as T | undefined;
};

/** Sets a state event of the room. */
export const useSendRoomState = () => {
  const { roomId } = useSettingsRoom();
  const command = useCommand();
  return useCallback(
    (type: string, content: unknown, stateKey = '') =>
      command('room.setState', { roomId, type, stateKey, content: content as JsonValue }),
    [command, roomId]
  );
};
