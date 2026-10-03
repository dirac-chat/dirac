import test from 'node:test';
import assert from 'node:assert/strict';
import { unreadRulesOf } from './unreadRules';
import { getDefaultNotificationSettings } from './policy';

test('the default settings count direct chats and only pings elsewhere', () => {
  assert.deepEqual(unreadRulesOf(getDefaultNotificationSettings()), {
    defaults: {
      dm: 'notifyLoud',
      encryptedDm: 'notifyLoud',
      room: 'showUnread',
      encryptedRoom: 'showUnread',
    },
    pings: true,
    rooms: [],
  });
});

test('per-room choices travel with the room, and empty ones do not', () => {
  const settings = getDefaultNotificationSettings();
  settings.roomOverrides = {
    '!b:example.org': { muted: true },
    '!a:example.org': { regularMessages: 'notify_silent', specialMessages: 'disable' },
    '!c:example.org': { suppressAtRoom: true },
  };
  assert.deepEqual(unreadRulesOf(settings).rooms, [
    { roomId: '!a:example.org', muted: false, level: 'notifySilent', pings: false },
    { roomId: '!b:example.org', muted: true },
  ]);
});

test('mentions stop pinging only when every special kind is off', () => {
  const settings = getDefaultNotificationSettings();
  settings.specials = {
    user_mention: 'disable',
    display_name: 'disable',
    username: 'disable',
    room_mention: 'disable',
    at_room: 'disable',
    keyword: 'show_ping',
  };
  assert.equal(unreadRulesOf(settings).pings, true);
  settings.specials.keyword = 'disable';
  assert.equal(unreadRulesOf(settings).pings, false);
});
