import type { MessageLevel, RoomUnreadRule, UnreadRules } from '../../backend/protocol.gen';
import { NotificationSettings, RegularNotificationLevel } from './types';

const LEVELS: Record<RegularNotificationLevel, MessageLevel> = {
  notify_loud: 'notifyLoud',
  notify_silent: 'notifySilent',
  show_unread: 'showUnread',
  ignore: 'ignore',
};

/**
 * The part of this device's notification settings that decides what a room's
 * unread counts are, as the backend takes it. The settings stay on this
 * device; the backend applies them to the counts every tab and the account's
 * totals show, so the rules live in one place.
 */
export const unreadRulesOf = (settings: NotificationSettings): UnreadRules => {
  const rooms: RoomUnreadRule[] = Object.keys(settings.roomOverrides)
    .sort()
    .flatMap((roomId) => {
      const override = settings.roomOverrides[roomId];
      const rule: RoomUnreadRule = { roomId, muted: override.muted === true };
      if (override.regularMessages) rule.level = LEVELS[override.regularMessages];
      if (override.specialMessages) rule.pings = override.specialMessages !== 'disable';
      return rule.muted || rule.level || rule.pings !== undefined ? [rule] : [];
    });
  return {
    defaults: {
      dm: LEVELS[settings.defaults.dm],
      encryptedDm: LEVELS[settings.defaults.encrypted_dm],
      room: LEVELS[settings.defaults.room],
      encryptedRoom: LEVELS[settings.defaults.encrypted_room],
    },
    // A mention pings unless every kind of special message is turned off.
    // The counts come from the push rules' highlight, which does not say
    // what kind of mention it was, so one kind cannot be turned off alone;
    // for the same reason a room's "Suppress @room" is not handed over.
    pings: Object.values(settings.specials).some((level) => level !== 'disable'),
    rooms,
  };
};
