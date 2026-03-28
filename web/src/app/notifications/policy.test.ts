import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyNotificationEvent } from './classifier';
import { NotificationSettings, NotificationTraits } from './types';
import { getDefaultNotificationSettings } from './policy';

const regularTraits: NotificationTraits = {
  isRegularMessage: true,
  userMention: false,
  displayNameMention: false,
  usernameMention: false,
  roomMention: false,
  atRoomMention: false,
  keywordMatch: false,
};

test('regular room defaults to show unread', () => {
  const settings = getDefaultNotificationSettings();

  const result = classifyNotificationEvent(settings, '!room:test', 'room', regularTraits);

  assert.equal(result.effect, 'show_unread');
  assert.equal(result.showRoomUnread, true);
  assert.equal(result.showRoomBadge, false);
  assert.equal(result.desktopNotification, false);
  assert.equal(result.sound, false);
});

test('dm defaults to loud notifications', () => {
  const settings = getDefaultNotificationSettings();

  const result = classifyNotificationEvent(settings, '!dm:test', 'dm', regularTraits);

  assert.equal(result.effect, 'notify_loud');
  assert.equal(result.desktopNotification, true);
  assert.equal(result.sound, true);
  assert.equal(result.showRoomBadge, true);
});

test('ignore suppresses bubble-up but keeps room-local unread', () => {
  const settings: NotificationSettings = {
    ...getDefaultNotificationSettings(),
    roomOverrides: {
      '!room:test': {
        regularMessages: 'ignore',
      },
    },
  };

  const result = classifyNotificationEvent(settings, '!room:test', 'room', regularTraits);

  assert.equal(result.effect, 'local_unread');
  assert.equal(result.showRoomUnread, true);
  assert.equal(result.bubbleToSpace, false);
  assert.equal(result.bubbleToSidebar, false);
  assert.equal(result.showWhenCollapsed, false);
});

test('per-room mute suppresses ordinary and special effects', () => {
  const settings: NotificationSettings = {
    ...getDefaultNotificationSettings(),
    roomOverrides: {
      '!room:test': {
        muted: true,
      },
    },
  };

  const specialTraits: NotificationTraits = {
    ...regularTraits,
    userMention: true,
  };

  const result = classifyNotificationEvent(settings, '!room:test', 'room', specialTraits);

  assert.equal(result.effect, 'none');
  assert.equal(result.showRoomUnread, false);
  assert.equal(result.desktopNotification, false);
  assert.equal(result.sound, false);
});

test('special room override applies to all matching special kinds', () => {
  const settings: NotificationSettings = {
    ...getDefaultNotificationSettings(),
    roomOverrides: {
      '!room:test': {
        specialMessages: 'show_ping',
      },
    },
  };

  const specialTraits: NotificationTraits = {
    ...regularTraits,
    userMention: true,
    keywordMatch: true,
  };

  const result = classifyNotificationEvent(settings, '!room:test', 'room', specialTraits);

  assert.equal(result.effect, 'show_ping');
  assert.equal(result.highlight, true);
  assert.equal(result.desktopNotification, false);
  assert.equal(result.sound, false);
  assert.deepEqual(result.specialKinds, ['user_mention', 'keyword']);
});

test('ignore plus show ping keeps mentions in-app only', () => {
  const settings: NotificationSettings = {
    ...getDefaultNotificationSettings(),
    roomOverrides: {
      '!room:test': {
        regularMessages: 'ignore',
        specialMessages: 'show_ping',
      },
    },
  };

  const result = classifyNotificationEvent(settings, '!room:test', 'room', {
    ...regularTraits,
    userMention: true,
  });

  assert.equal(result.effect, 'show_ping');
  assert.equal(result.sound, false);
  assert.equal(result.desktopNotification, false);
  assert.equal(result.bubbleToSpace, true);
});

test('suppress @room removes room-wide pings but leaves direct mentions', () => {
  const settings: NotificationSettings = {
    ...getDefaultNotificationSettings(),
    roomOverrides: {
      '!room:test': {
        suppressAtRoom: true,
      },
    },
  };

  const roomMentionOnly = classifyNotificationEvent(settings, '!room:test', 'room', {
    ...regularTraits,
    roomMention: true,
    atRoomMention: true,
  });
  assert.equal(roomMentionOnly.effect, 'show_unread');

  const directMention = classifyNotificationEvent(settings, '!room:test', 'room', {
    ...regularTraits,
    userMention: true,
    roomMention: true,
  });
  assert.equal(directMention.effect, 'notify_loud');
  assert.deepEqual(directMention.specialKinds, ['user_mention']);
});
