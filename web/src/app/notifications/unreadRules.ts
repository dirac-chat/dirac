import type {
  MessageLevel,
  RoomUnreadRule,
  SpecialLevel,
  UnreadRules,
} from '../../backend/protocol.gen';
import type { KeptByBackend } from '../hooks/useNotificationSettings';
import { NotificationSettings, RegularNotificationLevel, SpecialNotificationLevel } from './types';

const LEVELS: Record<RegularNotificationLevel, MessageLevel> = {
  notify_loud: 'notifyLoud',
  notify_silent: 'notifySilent',
  show_unread: 'showUnread',
  ignore: 'ignore',
};

const SPECIAL_LEVELS: Record<SpecialNotificationLevel, SpecialLevel> = {
  notify_loud: 'notifyLoud',
  notify_silent: 'notifySilent',
  show_ping: 'showPing',
  disable: 'disable',
};

/**
 * This device's notification settings as the backend takes them: it matches
 * events against them for the counts every tab and the account's totals
 * show, for the notifications and for what the timeline marks, so the rules
 * live in one place. `kept` where the levels, and the keywords, are what the
 * account's backend says they are.
 */
export const unreadRulesOf = (
  settings: NotificationSettings,
  kept: KeptByBackend = { levels: false, keywords: false }
): UnreadRules => {
  const rooms: RoomUnreadRule[] = Object.keys(settings.roomOverrides)
    .sort()
    .flatMap((roomId) => {
      const override = settings.roomOverrides[roomId];
      const rule: RoomUnreadRule = {
        roomId,
        muted: override.muted === true,
        suppressAtRoom: override.suppressAtRoom === true,
      };
      if (override.regularMessages) rule.level = LEVELS[override.regularMessages];
      if (override.specialMessages) rule.special = SPECIAL_LEVELS[override.specialMessages];
      return rule.muted || rule.suppressAtRoom || rule.level || rule.special ? [rule] : [];
    });
  const { specials } = settings;
  return {
    defaults: {
      dm: LEVELS[settings.defaults.dm],
      encryptedDm: LEVELS[settings.defaults.encrypted_dm],
      room: LEVELS[settings.defaults.room],
      encryptedRoom: LEVELS[settings.defaults.encrypted_room],
    },
    specials: {
      userMention: SPECIAL_LEVELS[specials.user_mention],
      displayName: SPECIAL_LEVELS[specials.display_name],
      username: SPECIAL_LEVELS[specials.username],
      roomMention: SPECIAL_LEVELS[specials.room_mention],
      atRoom: SPECIAL_LEVELS[specials.at_room],
      keyword: SPECIAL_LEVELS[specials.keyword],
    },
    keywords: settings.keywords,
    keywordMatch: settings.keywordMatchMode === 'substring' ? 'substring' : 'wholeWord',
    rooms,
    fromSettings: kept.levels,
    keywordsFromSettings: kept.keywords,
  };
};
