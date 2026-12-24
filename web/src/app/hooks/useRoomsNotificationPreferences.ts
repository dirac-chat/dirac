import { createContext, useContext } from 'react';
import { IconSrc, Icons } from 'folds';
import type { RoomToUnread, Unread } from '../../types/matrix/room';
import type { RegularNotificationLevel, RoomNotificationOverrides } from '../notifications/types';
import { useRoomNotificationOverrides } from '../state/hooks/roomNotificationOverrides';

/** What a room does with its regular messages. */
export type RoomNotificationMode = 'default' | 'muted' | RegularNotificationLevel;

/** The rooms' own notification settings, one object for all rows of the lists. */
export const useRoomsNotificationPreferences = useRoomNotificationOverrides;

const RoomsNotificationPreferencesContext = createContext<RoomNotificationOverrides>({});
export const RoomsNotificationPreferencesProvider = RoomsNotificationPreferencesContext.Provider;

export const useRoomsNotificationPreferencesContext = (): RoomNotificationOverrides =>
  useContext(RoomsNotificationPreferencesContext);

export const getRoomNotificationMode = (
  preferences: RoomNotificationOverrides,
  roomId: string
): RoomNotificationMode => {
  const own = preferences[roomId];
  return own?.muted ? 'muted' : own?.regularMessages ?? 'default';
};

const MODE_ICONS: Record<RoomNotificationMode, IconSrc> = {
  default: Icons.Bell,
  muted: Icons.BellMute,
  notify_loud: Icons.BellRing,
  notify_silent: Icons.Bell,
  show_unread: Icons.MessageUnread,
  ignore: Icons.EyeBlind,
};

export const getRoomNotificationModeIcon = (mode: RoomNotificationMode): IconSrc =>
  MODE_ICONS[mode];

/** What rooms show together, without those that count in their own row only. */
export const aggregateNotificationUnread = (
  roomIds: Iterable<string>,
  roomToUnread: RoomToUnread
): Unread | undefined => {
  const from = new Set<string>();
  let total = 0;
  let highlight = 0;
  Array.from(roomIds).forEach((roomId) => {
    const unread = roomToUnread.get(roomId);
    if (!unread || unread.local) return;
    from.add(roomId);
    total += unread.total;
    highlight += unread.highlight;
  });
  return from.size > 0 ? { total, highlight, from } : undefined;
};

/** What spaces show together: a room that is in several of them counts once. */
export const unreadOfSpaces = (
  spaceIds: string[],
  roomToUnread: RoomToUnread
): Unread | undefined =>
  aggregateNotificationUnread(
    new Set(spaceIds.flatMap((spaceId) => [...(roomToUnread.get(spaceId)?.from ?? [])])),
    roomToUnread
  );
