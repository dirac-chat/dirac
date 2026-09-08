import assert from 'node:assert/strict';
import test from 'node:test';
import { EventType, IContent, MatrixEvent, RelationType } from 'matrix-js-sdk';
import { getNotificationTraits, isNotificationEdit, shouldTrackNotificationEvent } from './matrix';
import { isNotificationEvent } from '../utils/room';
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

const editRelation = { rel_type: RelationType.Replace, event_id: '$original' };
const editEvent = (content: IContent, type = EventType.RoomMessage) =>
  new MatrixEvent({
    event_id: '$edit',
    type,
    sender: '@bob:test',
    content: { 'm.relates_to': editRelation, ...content },
  });

test('edits remain excluded from ordinary unread tracking but enter mention alert delivery', () => {
  const event = editEvent({ 'm.new_content': { body: 'hello' }, 'm.mentions': {} });
  assert.equal(isNotificationEvent(event), false);
  assert.equal(shouldTrackNotificationEvent(event, '@alice:test'), true);
  assert.equal(shouldTrackNotificationEvent(event, '@bob:test'), false);
  assert.equal(shouldTrackNotificationEvent(editEvent({}), '@alice:test'), false);
  const redacted = editEvent({ 'm.new_content': {} });
  redacted.event.unsigned = {
    redacted_because: {
      event_id: '$redaction',
      sender: '@bob:test',
      origin_server_ts: 1,
      type: EventType.RoomRedaction,
      content: {},
      unsigned: {},
    },
  };
  assert.equal(shouldTrackNotificationEvent(redacted, '@alice:test'), false);
});

test('encrypted edits are tracked before decryption and use only the decrypted mention delta', async () => {
  const event = editEvent(
    { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'test' },
    EventType.RoomMessageEncrypted
  );
  assert.equal(isNotificationEdit(event), true);
  assert.equal(shouldTrackNotificationEvent(event, '@alice:test'), true);
  await event.attemptDecryption({
    decryptEvent: async () => ({
      clearEvent: {
        type: EventType.RoomMessage,
        content: {
          body: '* Alice Bob @room release',
          'm.mentions': { user_ids: ['@alice:test'] },
          'm.new_content': {
            body: 'Alice Bob @room release',
            'm.mentions': { user_ids: ['@alice:test', '@bob:test'], room: true },
          },
        },
      },
    }),
  } as unknown as Parameters<MatrixEvent['attemptDecryption']>[0]);
  assert.equal(event.isDecryptionFailure(), false);
  assert.equal(isNotificationEdit(event), true);
  assert.equal(shouldTrackNotificationEvent(event, '@alice:test'), true);
  const settings = getDefaultNotificationSettings();
  const traits = getNotificationTraits({
    content: event.getContent(),
    myUserId: '@alice:test',
    displayName: 'Alice',
    username: 'alice',
    keywords: ['release'],
    isRegularMessage: true,
    isEdit: isNotificationEdit(event),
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
