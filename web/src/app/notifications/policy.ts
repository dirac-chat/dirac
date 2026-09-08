import {
  EventNotificationOutcome,
  NotificationSettings,
  NotificationTarget,
  NotificationTraits,
  ResolvedNotificationPolicy,
  RoomNotificationOverride,
  SpecialNotificationKind,
  SpecialNotificationLevel,
} from './types';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  maxSpecialNotificationLevel,
} from './settings';

export const getRoomNotificationOverride = (
  settings: NotificationSettings,
  roomId: string
): RoomNotificationOverride => settings.roomOverrides[roomId] ?? {};

export const resolveNotificationPolicy = (
  settings: NotificationSettings,
  roomId: string,
  target: NotificationTarget
): ResolvedNotificationPolicy => {
  const override = getRoomNotificationOverride(settings, roomId);

  return {
    muted: override.muted === true,
    regularMessages: override.regularMessages ?? settings.defaults[target],
    specialMessages: override.specialMessages,
    suppressAtRoom: override.suppressAtRoom === true,
  };
};

export const getSpecialKinds = (
  traits: NotificationTraits,
  suppressAtRoom: boolean
): SpecialNotificationKind[] => {
  const kinds: SpecialNotificationKind[] = [];
  if (traits.userMention) kinds.push('user_mention');
  if (traits.displayNameMention) kinds.push('display_name');
  if (traits.usernameMention) kinds.push('username');
  if (traits.keywordMatch) kinds.push('keyword');
  if (!suppressAtRoom && traits.roomMention) kinds.push('room_mention');
  if (!suppressAtRoom && traits.atRoomMention) kinds.push('at_room');

  return kinds;
};

export const resolveSpecialNotificationLevel = (
  settings: NotificationSettings,
  policy: ResolvedNotificationPolicy,
  kinds: SpecialNotificationKind[]
): SpecialNotificationLevel => {
  if (policy.specialMessages) {
    return policy.specialMessages;
  }

  return kinds.reduce<SpecialNotificationLevel>(
    (level, kind) => maxSpecialNotificationLevel(level, settings.specials[kind]),
    'disable'
  );
};

export const getDefaultNotificationSettings = (): NotificationSettings => ({
  ...DEFAULT_NOTIFICATION_SETTINGS,
  defaults: { ...DEFAULT_NOTIFICATION_SETTINGS.defaults },
  specials: { ...DEFAULT_NOTIFICATION_SETTINGS.specials },
  keywords: [...DEFAULT_NOTIFICATION_SETTINGS.keywords],
  roomOverrides: {},
});

/** Visual emphasis follows enabled special matches, independently of sound/focus/mute. */
export const shouldHighlightMessage = (
  settings: NotificationSettings,
  roomId: string,
  traits: NotificationTraits
): boolean => {
  // Preserve direct-mention emphasis even when its notifications are disabled.
  if (traits.userMention) return true;
  const policy = resolveNotificationPolicy(settings, roomId, 'room');
  const kinds = getSpecialKinds(traits, policy.suppressAtRoom);
  return kinds.length > 0 && resolveSpecialNotificationLevel(settings, policy, kinds) !== 'disable';
};

export const createRegularNotificationOutcome = (
  level: ResolvedNotificationPolicy['regularMessages']
): EventNotificationOutcome => {
  if (level === 'notify_loud') {
    return {
      effect: 'notify_loud',
      isSpecial: false,
      specialKinds: [],
      sound: true,
      desktopNotification: true,
      highlight: false,
      showRoomUnread: true,
      showRoomBadge: true,
      showRoomPing: false,
      bubbleToSpace: true,
      bubbleToSidebar: true,
      showWhenCollapsed: true,
    };
  }

  if (level === 'notify_silent') {
    return {
      effect: 'notify_silent',
      isSpecial: false,
      specialKinds: [],
      sound: false,
      desktopNotification: true,
      highlight: false,
      showRoomUnread: true,
      showRoomBadge: true,
      showRoomPing: false,
      bubbleToSpace: true,
      bubbleToSidebar: true,
      showWhenCollapsed: true,
    };
  }

  if (level === 'show_unread') {
    return {
      effect: 'show_unread',
      isSpecial: false,
      specialKinds: [],
      sound: false,
      desktopNotification: false,
      highlight: false,
      showRoomUnread: true,
      showRoomBadge: false,
      showRoomPing: false,
      bubbleToSpace: true,
      bubbleToSidebar: true,
      showWhenCollapsed: true,
    };
  }

  return {
    effect: 'local_unread',
    isSpecial: false,
    specialKinds: [],
    sound: false,
    desktopNotification: false,
    highlight: false,
    showRoomUnread: true,
    showRoomBadge: false,
    showRoomPing: false,
    bubbleToSpace: false,
    bubbleToSidebar: false,
    showWhenCollapsed: false,
  };
};

export const createSpecialNotificationOutcome = (
  level: SpecialNotificationLevel,
  specialKinds: SpecialNotificationKind[]
): EventNotificationOutcome => {
  if (level === 'notify_loud') {
    return {
      effect: 'notify_loud',
      isSpecial: true,
      specialKinds,
      sound: true,
      desktopNotification: true,
      highlight: true,
      showRoomUnread: true,
      showRoomBadge: true,
      showRoomPing: true,
      bubbleToSpace: true,
      bubbleToSidebar: true,
      showWhenCollapsed: true,
    };
  }

  if (level === 'notify_silent') {
    return {
      effect: 'notify_silent',
      isSpecial: true,
      specialKinds,
      sound: false,
      desktopNotification: true,
      highlight: true,
      showRoomUnread: true,
      showRoomBadge: true,
      showRoomPing: true,
      bubbleToSpace: true,
      bubbleToSidebar: true,
      showWhenCollapsed: true,
    };
  }

  if (level === 'show_ping') {
    return {
      effect: 'show_ping',
      isSpecial: true,
      specialKinds,
      sound: false,
      desktopNotification: false,
      highlight: true,
      showRoomUnread: true,
      showRoomBadge: true,
      showRoomPing: true,
      bubbleToSpace: true,
      bubbleToSidebar: true,
      showWhenCollapsed: true,
    };
  }

  return {
    effect: 'none',
    isSpecial: true,
    specialKinds,
    sound: false,
    desktopNotification: false,
    highlight: false,
    showRoomUnread: true,
    showRoomBadge: false,
    showRoomPing: false,
    bubbleToSpace: false,
    bubbleToSidebar: false,
    showWhenCollapsed: false,
  };
};
