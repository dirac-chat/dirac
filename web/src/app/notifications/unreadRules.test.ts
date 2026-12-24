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
    specials: {
      userMention: 'notifyLoud',
      displayName: 'notifyLoud',
      username: 'notifyLoud',
      roomMention: 'notifySilent',
      atRoom: 'notifySilent',
      keyword: 'notifySilent',
    },
    keywords: [],
    keywordMatch: 'wholeWord',
    rooms: [],
    fromSettings: false,
    keywordsFromSettings: false,
  });
});

test('per-room choices travel with the room, and empty ones do not', () => {
  const settings = getDefaultNotificationSettings();
  settings.roomOverrides = {
    '!b:example.org': { muted: true },
    '!a:example.org': { regularMessages: 'notify_silent', specialMessages: 'disable' },
    '!c:example.org': { suppressAtRoom: true },
    '!d:example.org': { suppressAtRoom: false },
  };
  assert.deepEqual(unreadRulesOf(settings).rooms, [
    {
      roomId: '!a:example.org',
      muted: false,
      suppressAtRoom: false,
      level: 'notifySilent',
      special: 'disable',
    },
    { roomId: '!b:example.org', muted: true, suppressAtRoom: false },
    { roomId: '!c:example.org', muted: false, suppressAtRoom: true },
  ]);
});

test('each kind of special message and the keywords are handed over', () => {
  const settings = getDefaultNotificationSettings();
  settings.specials.username = 'disable';
  settings.specials.keyword = 'show_ping';
  settings.keywords = ['deploy', 'Ada'];
  settings.keywordMatchMode = 'substring';
  const rules = unreadRulesOf(settings);
  assert.equal(rules.specials.username, 'disable');
  assert.equal(rules.specials.keyword, 'showPing');
  assert.deepEqual(rules.keywords, ['deploy', 'Ada']);
  assert.equal(rules.keywordMatch, 'substring');
});
