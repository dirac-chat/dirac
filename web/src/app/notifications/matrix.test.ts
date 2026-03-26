import assert from 'node:assert/strict';
import test from 'node:test';
import { getNotificationTraits } from './matrix';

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
