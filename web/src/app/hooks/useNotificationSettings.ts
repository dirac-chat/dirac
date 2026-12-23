import { useAtomValue } from 'jotai';
import { useMemo } from 'react';
import { selectAtom } from 'jotai/utils';
import { Settings, settingsAtom } from '../state/settings';
import {
  useRoomNotificationOverrides,
  useRoomNotificationOverridesAtom,
} from '../state/hooks/roomNotificationOverrides';
import {
  GlobalNotificationSettings,
  NotificationSettings,
  RoomNotificationOverride,
  RoomNotificationOverrides,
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
