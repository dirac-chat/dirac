import { IPowerLevels, PowerLevelActions, readPowerLevel } from './usePowerLevels';

/** What somebody may do in a room. */
export type RoomPermissionsAPI = {
  /** Send a message-like event of this type. */
  event(type: string, userId: string): boolean;
  /** Send a state event of this type. */
  stateEvent(type: string, userId: string): boolean;
  action(action: PowerLevelActions, userId: string): boolean;
};

/** `creators` are those who stand above every level (`privilegedCreators`). */
export const getRoomPermissionsAPI = (
  creators: Set<string>,
  powerLevels: IPowerLevels
): RoomPermissionsAPI => {
  const reaches = (userId: string, needed: number) =>
    creators.has(userId) || readPowerLevel.user(powerLevels, userId) >= needed;
  return {
    event: (type, userId) => reaches(userId, readPowerLevel.event(powerLevels, type)),
    stateEvent: (type, userId) => reaches(userId, readPowerLevel.state(powerLevels, type)),
    action: (action, userId) => reaches(userId, readPowerLevel.action(powerLevels, action)),
  };
};
