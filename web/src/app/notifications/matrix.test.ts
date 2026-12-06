import assert from 'node:assert/strict';
import test from 'node:test';
import { getNotificationTraits } from './matrix';
import { classifyNotificationEvent } from './classifier';
import { getDefaultNotificationSettings } from './policy';

test('detects direct mentions, room mentions, and keywords together', () => {
  const traits = getNotificationTraits({
    content: {
      body: 'hello @room release train for @alice:test',
      'm.mentions': {
        user_ids: ['@alice:test'],
        room: true,
      },
    },
    myUserId: '@alice:test',
    displayName: 'Alice',
    username: 'alice',
    keywords: ['release train'],
    isRegularMessage: true,
  });

  assert.equal(traits.isRegularMessage, true);
  assert.equal(traits.userMention, true);
  assert.equal(traits.displayNameMention, true);
  assert.equal(traits.usernameMention, true);
  assert.equal(traits.roomMention, true);
  assert.equal(traits.atRoomMention, true);
  assert.equal(traits.keywordMatch, true);
});

test('ignores empty display names and keywords', () => {
  const traits = getNotificationTraits({
    content: {
      body: 'plain message',
    },
    myUserId: '@alice:test',
    displayName: '',
    username: '',
    keywords: [''],
    isRegularMessage: true,
  });

  assert.equal(traits.userMention, false);
  assert.equal(traits.displayNameMention, false);
  assert.equal(traits.usernameMention, false);
  assert.equal(traits.keywordMatch, false);
});

test('an edit uses the mention delta, with the current room policy', () => {
  const content = {
    body: '* Alice Bob @room release',
    'm.mentions': { user_ids: ['@alice:test'] },
    'm.new_content': {
      body: 'Alice Bob @room release',
      'm.mentions': { user_ids: ['@alice:test', '@bob:test'], room: true },
    },
  };
  const settings = getDefaultNotificationSettings();
  const traits = getNotificationTraits({
    content,
    myUserId: '@alice:test',
    displayName: 'Alice',
    username: 'alice',
    keywords: ['release'],
    isRegularMessage: true,
    isEdit: true,
  });
  assert.deepEqual(traits, {
    isRegularMessage: false,
    userMention: true,
    displayNameMention: false,
    usernameMention: false,
    keywordMatch: false,
    roomMention: false,
    atRoomMention: false,
  });
  assert.equal(classifyNotificationEvent(settings, '!room:test', 'room', traits).sound, true);
  settings.roomOverrides['!room:test'] = { muted: true };
  assert.equal(
    classifyNotificationEvent(settings, '!room:test', 'room', traits).desktopNotification,
    false
  );
});

test('edits without a mention delta stay silent even with loud DM defaults and matching text', () => {
  [undefined, {}].forEach((mentions) => {
    const traits = getNotificationTraits({
      content: { body: 'Alice @room release', 'm.mentions': mentions },
      myUserId: '@alice:test',
      displayName: 'Alice',
      username: 'alice',
      keywords: ['release'],
      isRegularMessage: true,
      isEdit: true,
    });
    assert.equal(
      classifyNotificationEvent(getDefaultNotificationSettings(), '!dm:test', 'dm', traits).effect,
      'none'
    );
  });
});
