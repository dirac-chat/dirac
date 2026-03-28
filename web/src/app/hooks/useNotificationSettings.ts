import { useAtomValue } from 'jotai';
import { useMemo } from 'react';
import { Room } from 'matrix-js-sdk';
import { selectAtom } from 'jotai/utils';
import { useSetSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import {
  NotificationSettings,
  NotificationTarget,
  RoomNotificationOverride,
  RoomNotificationOverrides,
  SpecialNotificationKind,
  RegularNotificationLevel,
  SpecialNotificationLevel,
} from '../notifications/types';

const notificationSettingsSelector = (settings: { notificationSettings: NotificationSettings }) =>
  settings.notificationSettings;

export const useNotificationSettings = (): NotificationSettings =>
  useAtomValue(selectAtom(settingsAtom, notificationSettingsSelector));

export const useSetNotificationSettings = () =>
  useSetSetting(settingsAtom, 'notificationSettings');

export const resolveNotificationTarget = (
  room: Room,
  directRooms: Set<string>
): NotificationTarget => {
  const encrypted = room.hasEncryptionStateEvent();
  const direct = directRooms.has(room.roomId);

  if (direct && encrypted) return 'encrypted_dm';
  if (direct) return 'dm';
  if (encrypted) return 'encrypted_room';
  return 'room';
};

export const updateRoomNotificationOverride = (
  roomOverrides: RoomNotificationOverrides,
  roomId: string,
  updater: (current: RoomNotificationOverride) => RoomNotificationOverride
): RoomNotificationOverrides => {
  const current = roomOverrides[roomId] ?? {};
  const next = updater(current);
  const hasValues = Object.values(next).some((value) => value !== undefined);

  if (!hasValues) {
    const rest = { ...roomOverrides };
    delete rest[roomId];
    return rest;
  }

  return {
    ...roomOverrides,
    [roomId]: next,
  };
};

export const updateNotificationDefault = (
  settings: NotificationSettings,
  target: NotificationTarget,
  value: RegularNotificationLevel
): NotificationSettings => ({
  ...settings,
  defaults: {
    ...settings.defaults,
    [target]: value,
  },
});

export const updateSpecialNotificationDefault = (
  settings: NotificationSettings,
  kind: SpecialNotificationKind,
  value: SpecialNotificationLevel
): NotificationSettings => ({
  ...settings,
  specials: {
    ...settings.specials,
    [kind]: value,
  },
});

export const updateRoomNotificationSettings = (
  settings: NotificationSettings,
  roomId: string,
  updater: (current: RoomNotificationOverride) => RoomNotificationOverride
): NotificationSettings => ({
  ...settings,
  roomOverrides: updateRoomNotificationOverride(settings.roomOverrides, roomId, updater),
});

export const useRoomNotificationOverride = (roomId: string): RoomNotificationOverride => {
  const notificationSettings = useNotificationSettings();

  return useMemo(
    () => notificationSettings.roomOverrides[roomId] ?? {},
    [notificationSettings.roomOverrides, roomId]
  );
};
