import { useAtomValue } from 'jotai';
import { useMemo, useSyncExternalStore } from 'react';
import { selectAtom } from 'jotai/utils';
import { useShownAccount } from '../../backend/hooks';
import { useSetSetting } from '../state/hooks/settings';
import { settings, type SettingName } from '../state/preferences';
import { sameValue } from '../state/preferences/same';
import { SETTING_NAMES, definitionOf, type OldStore } from '../state/preferences/table';
import { settingsAtom } from '../state/settings';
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

const NAMES = SETTING_NAMES.filter(
  (name) => name.startsWith('levels.') || name === 'keywords' || name === 'keywordMatch'
);

const lastOf = new Map<string, GlobalNotificationSettings>();

/** The levels and keywords of one account, in the shape the policy engine works with. */
export const globalNotificationSettingsOf = (account: string): GlobalNotificationSettings => {
  const put = <K extends SettingName>(old: OldStore, name: K) =>
    definitionOf(name).toOld(settings.get(name, account), old);
  const now = NAMES.reduce<OldStore>(put, {}).notificationSettings as GlobalNotificationSettings;
  const last = lastOf.get(account);
  if (last && sameValue(last, now)) return last;
  lastOf.set(account, now);
  return now;
};

export const subscribeToNotificationSettings = (listener: () => void): (() => void) => {
  const stops = NAMES.map((name) => settings.subscribe(name, listener));
  return () => stops.forEach((stop) => stop());
};

export const useGlobalNotificationSettings = (): GlobalNotificationSettings => {
  const account = useShownAccount() ?? '';
  return useSyncExternalStore(subscribeToNotificationSettings, () =>
    globalNotificationSettingsOf(account)
  );
};

/**
 * The full settings the policy engine works with, assembled from its two
 * homes: the levels and keywords from the settings (`state/preferences`), and
 * the per-room overrides from this account's own atom.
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

export const updateNotificationDefault = (
  global: GlobalNotificationSettings,
  target: NotificationTarget,
  value: RegularNotificationLevel
): GlobalNotificationSettings => ({
  ...global,
  defaults: {
    ...global.defaults,
    [target]: value,
  },
});

export const updateSpecialNotificationDefault = (
  global: GlobalNotificationSettings,
  kind: SpecialNotificationKind,
  value: SpecialNotificationLevel
): GlobalNotificationSettings => ({
  ...global,
  specials: {
    ...global.specials,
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
