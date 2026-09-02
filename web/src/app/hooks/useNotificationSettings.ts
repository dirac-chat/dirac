import { useAtomValue } from 'jotai';
import { useMemo } from 'react';
import { Room } from 'matrix-js-sdk';
import { selectAtom } from 'jotai/utils';
import { useSetSetting } from '../state/hooks/settings';
import { Settings, settingsAtom } from '../state/settings';
import {
  useRoomNotificationOverrides,
  useRoomNotificationOverridesAtom,
} from '../state/hooks/roomNotificationOverrides';
import {
  GlobalNotificationSettings,
  NotificationSettings,
  NotificationTarget,
  RoomNotificationOverride,
  RoomNotificationOverrides,
  SpecialNotificationKind,
  RegularNotificationLevel,
  SpecialNotificationLevel,
} from '../notifications/types';

const notificationSettingsSelector = (settings: Settings) => settings.notificationSettings;

export const useGlobalNotificationSettings = (): GlobalNotificationSettings =>
  useAtomValue(selectAtom(settingsAtom, notificationSettingsSelector));

/**
 * The full settings the policy engine works with, assembled from its two
 * homes: the global levels and keywords from the device-wide `settings` blob,
 * and the per-room overrides from this account's own atom.
 */
export const useNotificationSettings = (): NotificationSettings => {
  const globalSettings = useGlobalNotificationSettings();
  const roomOverrides = useRoomNotificationOverrides();

  return useMemo(
    () => ({
      ...globalSettings,
      roomOverrides,
    }),
    [globalSettings, roomOverrides]
  );
};

/**
 * Writer for the global half only. Per-room overrides are not reachable from
 * here — they are written through the `UPDATE` action on the per-account atom
 * (`state/hooks/roomNotificationOverrides.ts`).
 */
export const useSetNotificationSettings = () => useSetSetting(settingsAtom, 'notificationSettings');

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

export const updateNotificationDefault = (
  settings: GlobalNotificationSettings,
  target: NotificationTarget,
  value: RegularNotificationLevel
): GlobalNotificationSettings => ({
  ...settings,
  defaults: {
    ...settings.defaults,
    [target]: value,
  },
});

export const updateSpecialNotificationDefault = (
  settings: GlobalNotificationSettings,
  kind: SpecialNotificationKind,
  value: SpecialNotificationLevel
): GlobalNotificationSettings => ({
  ...settings,
  specials: {
    ...settings.specials,
    [kind]: value,
  },
});

const EMPTY_ROOM_OVERRIDE: RoomNotificationOverride = {};

/**
 * One room's override. Backed by `selectAtom`, so a component only re-renders
 * when *its own* room's override changes — the room menu in every nav item
 * would otherwise re-render on any other room's mute.
 */
export const useRoomNotificationOverride = (roomId: string): RoomNotificationOverride => {
  const roomNotificationOverridesAtom = useRoomNotificationOverridesAtom();
  const selector = useMemo(
    () => (overrides: RoomNotificationOverrides) => overrides[roomId],
    [roomId]
  );
  const override = useAtomValue(selectAtom(roomNotificationOverridesAtom, selector));

  return override ?? EMPTY_ROOM_OVERRIDE;
};
