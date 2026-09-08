export type RegularNotificationLevel =
  | 'notify_loud'
  | 'notify_silent'
  | 'show_unread'
  | 'ignore';

export type SpecialNotificationLevel =
  | 'notify_loud'
  | 'notify_silent'
  | 'show_ping'
  | 'disable';

export type NotificationTarget =
  | 'dm'
  | 'encrypted_dm'
  | 'room'
  | 'encrypted_room';

export type SpecialNotificationKind =
  | 'user_mention'
  | 'display_name'
  | 'username'
  | 'room_mention'
  | 'at_room'
  | 'keyword';

export type NotificationDefaults = Record<NotificationTarget, RegularNotificationLevel>;

export type SpecialNotificationDefaults = Record<
  SpecialNotificationKind,
  SpecialNotificationLevel
>;

export type RoomNotificationOverride = {
  regularMessages?: RegularNotificationLevel;
  specialMessages?: SpecialNotificationLevel;
  suppressAtRoom?: boolean;
  muted?: boolean;
};

export type RoomNotificationOverrides = Record<string, RoomNotificationOverride>;

export type KeywordMatchMode = 'substring' | 'whole_word';

export type NotificationSettings = {
  defaults: NotificationDefaults;
  specials: SpecialNotificationDefaults;
  keywords: string[];
  keywordMatchMode?: KeywordMatchMode;
  roomOverrides: RoomNotificationOverrides;
};

/**
 * The account-wide half of `NotificationSettings` — everything that is not a
 * per-room override. This is what the device-local `settings` blob stores;
 * the overrides live in their own per-account atom
 * (`state/roomNotificationOverrides.ts`) and are composed back in by
 * `useNotificationSettings`.
 */
export type GlobalNotificationSettings = Omit<NotificationSettings, 'roomOverrides'>;

export type NotificationTraits = {
  isRegularMessage: boolean;
  userMention: boolean;
  displayNameMention: boolean;
  usernameMention: boolean;
  roomMention: boolean;
  atRoomMention: boolean;
  keywordMatch: boolean;
};

export type ResolvedNotificationPolicy = {
  muted: boolean;
  regularMessages: RegularNotificationLevel;
  specialMessages?: SpecialNotificationLevel;
  suppressAtRoom: boolean;
};

export type NotificationEffect =
  | 'none'
  | 'local_unread'
  | 'show_unread'
  | 'show_ping'
  | 'notify_silent'
  | 'notify_loud';

export type EventNotificationOutcome = {
  effect: NotificationEffect;
  isSpecial: boolean;
  specialKinds: SpecialNotificationKind[];
  sound: boolean;
  desktopNotification: boolean;
  highlight: boolean;
  showRoomUnread: boolean;
  showRoomBadge: boolean;
  showRoomPing: boolean;
  bubbleToSpace: boolean;
  bubbleToSidebar: boolean;
  showWhenCollapsed: boolean;
};
