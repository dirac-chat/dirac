import { EventNotificationOutcome, NotificationSettings, NotificationTarget, NotificationTraits } from './types';
import {
  createRegularNotificationOutcome,
  createSpecialNotificationOutcome,
  getSpecialKinds,
  resolveNotificationPolicy,
  resolveSpecialNotificationLevel,
} from './policy';

export const classifyNotificationEvent = (
  settings: NotificationSettings,
  roomId: string,
  target: NotificationTarget,
  traits: NotificationTraits
): EventNotificationOutcome => {
  const policy = resolveNotificationPolicy(settings, roomId, target);

  if (policy.muted) {
    return {
      effect: 'none',
      isSpecial: false,
      specialKinds: [],
      sound: false,
      desktopNotification: false,
      highlight: false,
      showRoomUnread: false,
      showRoomBadge: false,
      showRoomPing: false,
      bubbleToSpace: false,
      bubbleToSidebar: false,
      showWhenCollapsed: false,
    };
  }

  const specialKinds = getSpecialKinds(traits, policy.suppressAtRoom);
  if (specialKinds.length > 0) {
    const specialLevel = resolveSpecialNotificationLevel(settings, policy, specialKinds);
    return createSpecialNotificationOutcome(specialLevel, specialKinds);
  }

  if (!traits.isRegularMessage) {
    return {
      effect: 'none',
      isSpecial: false,
      specialKinds: [],
      sound: false,
      desktopNotification: false,
      highlight: false,
      showRoomUnread: false,
      showRoomBadge: false,
      showRoomPing: false,
      bubbleToSpace: false,
      bubbleToSidebar: false,
      showWhenCollapsed: false,
    };
  }

  const outcome = createRegularNotificationOutcome(policy.regularMessages);
  if (outcome.sound || ((target === 'dm' || target === 'encrypted_dm') && outcome.showRoomBadge)) {
    // A DM is directed at the recipient even without an explicit mention.
    outcome.showRoomPing = true;
  }
  return outcome;
};

