import {
  GlobalNotificationSettings,
  NotificationSettings,
  RegularNotificationLevel,
  SpecialNotificationDefaults,
  SpecialNotificationLevel,
} from './types';

export const DEFAULT_REGULAR_NOTIFICATION_LEVELS: NotificationSettings['defaults'] = {
  dm: 'notify_loud',
  encrypted_dm: 'notify_loud',
  room: 'show_unread',
  encrypted_room: 'show_unread',
};

export const DEFAULT_SPECIAL_NOTIFICATION_LEVELS: SpecialNotificationDefaults = {
  user_mention: 'notify_loud',
  display_name: 'notify_loud',
  username: 'notify_loud',
  room_mention: 'notify_silent',
  at_room: 'notify_silent',
  keyword: 'notify_silent',
};

export const DEFAULT_GLOBAL_NOTIFICATION_SETTINGS: GlobalNotificationSettings = {
  defaults: DEFAULT_REGULAR_NOTIFICATION_LEVELS,
  specials: DEFAULT_SPECIAL_NOTIFICATION_LEVELS,
  keywords: [],
  keywordMatchMode: 'whole_word',
};

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  ...DEFAULT_GLOBAL_NOTIFICATION_SETTINGS,
  roomOverrides: {},
};

const REGULAR_SEVERITY: Record<RegularNotificationLevel, number> = {
  ignore: 0,
  show_unread: 1,
  notify_silent: 2,
  notify_loud: 3,
};

const SPECIAL_SEVERITY: Record<SpecialNotificationLevel, number> = {
  disable: 0,
  show_ping: 1,
  notify_silent: 2,
  notify_loud: 3,
};

export const maxRegularNotificationLevel = (
  left: RegularNotificationLevel,
  right: RegularNotificationLevel
): RegularNotificationLevel => (REGULAR_SEVERITY[left] >= REGULAR_SEVERITY[right] ? left : right);

export const maxSpecialNotificationLevel = (
  left: SpecialNotificationLevel,
  right: SpecialNotificationLevel
): SpecialNotificationLevel => (SPECIAL_SEVERITY[left] >= SPECIAL_SEVERITY[right] ? left : right);
