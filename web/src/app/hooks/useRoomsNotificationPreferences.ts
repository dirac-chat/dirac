import { createContext, useContext, useMemo, useSyncExternalStore } from 'react';
import { Icons, IconSrc } from 'folds';
import { useAtomValue } from 'jotai';
import { mDirectAtom } from '../state/mDirectList';
import { allRoomsAtom } from '../state/room-list/roomList';
import { allInvitesAtom } from '../state/room-list/inviteList';
import { useAccount, useReplica, useSignIn } from '../../backend/hooks';
import { encryptedRoomIds } from '../state/rooms';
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
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const store = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  // Changes only when a room turns encryption on, not with every room change.
  const encryptedRooms = useSyncExternalStore(store.subscribe, () => encryptedRoomIds(store));
  const joinedRooms = useAtomValue(allRoomsAtom);
  const invitedRooms = useAtomValue(allInvitesAtom);
  const directRooms = useAtomValue(mDirectAtom);
  const notificationSettings = useNotificationSettings();

  return useMemo(() => {
    const roomTargets = new Map<string, NotificationTarget>();

    [...joinedRooms, ...invitedRooms].forEach((roomId) => {
      const direct = directRooms.has(roomId);
      const encrypted = encryptedRooms.has(roomId);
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
  }, [encryptedRooms, joinedRooms, invitedRooms, directRooms, notificationSettings]);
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

// The unread state below comes from the backend with this device's rules
// already applied (`notifications.setRules`): muted rooms have none, a room's
// count is what its level shows, and `local` marks what stays in the room's
// own row. These helpers only read it, so the rules live in one place.

export const shouldShowRoomWhenSectionCollapsed = (unread?: Unread): boolean =>
  !!unread && !unread.local;

export const shouldBubbleRoomActivity = (unread?: Unread): boolean => !!unread && !unread.local;

export const getRoomNotificationBadgeCount = (unread?: Unread): number => unread?.total ?? 0;

export const aggregateNotificationUnread = (
  roomIds: string[],
  roomToUnread: RoomToUnread
): Unread | undefined => {
  const aggregate = roomIds.reduce<Unread | undefined>((current, roomId) => {
    const unread = roomToUnread.get(roomId);
    if (!unread || !shouldBubbleRoomActivity(unread)) {
      return current;
    }

    const next = current ?? {
      total: 0,
      highlight: 0,
      from: new Set<string>(),
    };
    next.total += unread.total;
    next.highlight += unread.highlight;
    next.from?.add(roomId);
    return next;
  }, undefined);

  if (!aggregate || aggregate.from?.size === 0) return undefined;
  return aggregate;
};

/** What is unread in several spaces together: a room in more than one of them counts once. */
export const unreadOfSpaces = (
  spaceIds: string[],
  roomToUnread: RoomToUnread
): Unread | undefined => {
  const rooms = spaceIds.flatMap((spaceId) => [...(roomToUnread.get(spaceId)?.from ?? [])]);
  return aggregateNotificationUnread([...new Set(rooms)], roomToUnread);
};

export const getRoomNotificationModeIcon = (mode?: RoomNotificationMode): IconSrc => {
  if (mode === RoomNotificationMode.Mute) return Icons.BellMute;
  if (mode === RoomNotificationMode.NotifyLoud) return Icons.BellRing;
  if (mode === RoomNotificationMode.NotifySilent) return Icons.Bell;
  if (mode === RoomNotificationMode.ShowUnread) return Icons.MessageUnread;
  if (mode === RoomNotificationMode.Ignore) return Icons.EyeBlind;

  return Icons.Bell;
};
