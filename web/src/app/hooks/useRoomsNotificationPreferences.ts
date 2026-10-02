import { createContext, useContext, useMemo } from 'react';
import { Icons, IconSrc } from 'folds';
import { useAtomValue } from 'jotai';
import { mDirectAtom } from '../state/mDirectList';
import { allRoomsAtom } from '../state/room-list/roomList';
import { allInvitesAtom } from '../state/room-list/inviteList';
import { useRooms } from './useRooms';
import { RoomToUnread, Unread } from '../../types/matrix/room';
import { useNotificationSettings } from './useNotificationSettings';
import {
  NotificationTarget,
  RegularNotificationLevel,
  ResolvedNotificationPolicy,
  RoomNotificationOverride,
  SpecialNotificationLevel,
} from '../notifications/types';
import { resolveNotificationPolicy } from '../notifications/policy';
import { maxSpecialNotificationLevel } from '../notifications/settings';

export type RoomsNotificationPreferences = {
  roomTargets: Map<string, NotificationTarget>;
  roomOverrides: Record<string, RoomNotificationOverride>;
  resolveRoomPolicy: (roomId: string) => ResolvedNotificationPolicy;
  getEffectiveSpecialLevel: (roomId: string) => SpecialNotificationLevel;
};

const RoomsNotificationPreferencesContext = createContext<RoomsNotificationPreferences | null>(
  null
);
export const RoomsNotificationPreferencesProvider = RoomsNotificationPreferencesContext.Provider;

export const useRoomsNotificationPreferencesContext = (): RoomsNotificationPreferences => {
  const preferences = useContext(RoomsNotificationPreferencesContext);

  if (!preferences) {
    throw new Error('No RoomsNotificationPreferences provided!');
  }

  return preferences;
};

export const useRoomsNotificationPreferences = (): RoomsNotificationPreferences => {
  const rooms = useRooms();
  // The lookup does not change when rooms do; the lists of room IDs do.
  const joinedRooms = useAtomValue(allRoomsAtom);
  const invitedRooms = useAtomValue(allInvitesAtom);
  const directRooms = useAtomValue(mDirectAtom);
  const notificationSettings = useNotificationSettings();

  return useMemo(() => {
    const roomTargets = new Map<string, NotificationTarget>();

    [...joinedRooms, ...invitedRooms].forEach((roomId) => {
      const direct = directRooms.has(roomId);
      const encrypted = rooms.get(roomId)?.encrypted === true;
      let target: NotificationTarget = 'room';
      if (direct && encrypted) target = 'encrypted_dm';
      else if (direct) target = 'dm';
      else if (encrypted) target = 'encrypted_room';
      roomTargets.set(roomId, target);
    });

    const maxGlobalSpecialLevel = Object.values(
      notificationSettings.specials
    ).reduce<SpecialNotificationLevel>(
      (current, level) => maxSpecialNotificationLevel(current, level),
      'disable'
    );

    return {
      roomTargets,
      roomOverrides: notificationSettings.roomOverrides,
      resolveRoomPolicy: (roomId: string) =>
        resolveNotificationPolicy(notificationSettings, roomId, roomTargets.get(roomId) ?? 'room'),
      getEffectiveSpecialLevel: (roomId: string) => {
        const override = notificationSettings.roomOverrides[roomId];
        return override?.specialMessages ?? maxGlobalSpecialLevel;
      },
    };
  }, [rooms, joinedRooms, invitedRooms, directRooms, notificationSettings]);
};

export enum RoomNotificationMode {
  Default = 'Default',
  NotifyLoud = 'NotifyLoud',
  NotifySilent = 'NotifySilent',
  ShowUnread = 'ShowUnread',
  Ignore = 'Ignore',
  Mute = 'Mute',
}

const regularLevelToMode = (
  level: RegularNotificationLevel | undefined
): RoomNotificationMode | undefined => {
  if (!level) return undefined;
  if (level === 'notify_loud') return RoomNotificationMode.NotifyLoud;
  if (level === 'notify_silent') return RoomNotificationMode.NotifySilent;
  if (level === 'show_unread') return RoomNotificationMode.ShowUnread;
  return RoomNotificationMode.Ignore;
};

export const getRoomNotificationMode = (
  preferences: RoomsNotificationPreferences,
  roomId: string
): RoomNotificationMode => {
  const override = preferences.roomOverrides[roomId];
  if (override?.muted) {
    return RoomNotificationMode.Mute;
  }

  return regularLevelToMode(override?.regularMessages) ?? RoomNotificationMode.Default;
};

export const shouldHideRoomActivityOutsideRoom = (
  mode: RoomNotificationMode | undefined
): boolean => mode === RoomNotificationMode.Mute;

export const shouldShowRoomWhenSectionCollapsed = (
  preferences: RoomsNotificationPreferences,
  roomId: string,
  unread?: Unread
): boolean => {
  if (!unread) return false;

  const policy = preferences.resolveRoomPolicy(roomId);
  if (policy.muted) return false;

  if (unread.highlight > 0) {
    return true;
  }

  return policy.regularMessages !== 'ignore';
};

export const shouldBubbleRoomActivity = (
  preferences: RoomsNotificationPreferences,
  roomId: string,
  unread?: Unread
): boolean => {
  if (!unread) return false;

  const policy = preferences.resolveRoomPolicy(roomId);
  if (policy.muted) return false;

  if (unread.highlight > 0) {
    return true;
  }

  return policy.regularMessages !== 'ignore';
};

export const shouldShowRoomNotificationBadge = (
  preferences: RoomsNotificationPreferences,
  roomId: string,
  unread?: Unread
): boolean => {
  if (!unread) return false;

  const policy = preferences.resolveRoomPolicy(roomId);
  if (policy.muted) return false;

  if (unread.highlight > 0) {
    return true;
  }

  return policy.regularMessages === 'notify_loud' || policy.regularMessages === 'notify_silent';
};

export const getRoomNotificationBadgeCount = (
  preferences: RoomsNotificationPreferences,
  roomId: string,
  unread?: Unread
): number =>
  shouldShowRoomNotificationBadge(preferences, roomId, unread) ? unread?.total ?? 0 : 0;

export const getRoomNotificationHighlight = (
  preferences: RoomsNotificationPreferences,
  roomId: string,
  unread?: Unread
): boolean => !!unread && unread.highlight > 0 && !preferences.resolveRoomPolicy(roomId).muted;

export const aggregateNotificationUnread = (
  preferences: RoomsNotificationPreferences,
  roomIds: string[],
  roomToUnread: RoomToUnread
): Unread | undefined => {
  const aggregate = roomIds.reduce<Unread | undefined>((current, roomId) => {
    const unread = roomToUnread.get(roomId);
    if (!shouldBubbleRoomActivity(preferences, roomId, unread)) {
      return current;
    }

    const next = current ?? {
      total: 0,
      highlight: 0,
      from: new Set<string>(),
    };

    const count = getRoomNotificationBadgeCount(preferences, roomId, unread);
    const highlight = getRoomNotificationHighlight(preferences, roomId, unread)
      ? unread?.highlight ?? 0
      : 0;
    next.total += count;
    next.highlight += highlight;
    if (unread) {
      next.from?.add(roomId);
    }

    return next;
  }, undefined);

  if (!aggregate) return undefined;

  if (aggregate.total <= 0 && aggregate.highlight <= 0 && aggregate.from?.size === 0) {
    return undefined;
  }

  if (
    aggregate.total <= 0 &&
    aggregate.highlight <= 0 &&
    aggregate.from &&
    aggregate.from.size > 0
  ) {
    return {
      ...aggregate,
      total: 0,
      highlight: 0,
    };
  }

  return aggregate;
};

export const isRoomActivityMuted = (
  preferences: RoomsNotificationPreferences,
  roomId: string
): boolean => preferences.resolveRoomPolicy(roomId).muted;

export const getRoomNotificationModeIcon = (mode?: RoomNotificationMode): IconSrc => {
  if (mode === RoomNotificationMode.Mute) return Icons.BellMute;
  if (mode === RoomNotificationMode.NotifyLoud) return Icons.BellRing;
  if (mode === RoomNotificationMode.NotifySilent) return Icons.Bell;
  if (mode === RoomNotificationMode.ShowUnread) return Icons.MessageUnread;
  if (mode === RoomNotificationMode.Ignore) return Icons.EyeBlind;

  return Icons.Bell;
};
