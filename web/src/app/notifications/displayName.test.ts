import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, MatrixEvent, Room, User } from 'matrix-js-sdk';
import { getNotificationDisplayName } from './displayName';

test('room profile takes precedence, stays room-scoped, and falls back to global profile', () => {
  const userId = '@username:test';
  const mx = createClient({ baseUrl: 'https://example.invalid', userId });
  const user = new User(userId);
  user.displayName = 'GlobalAlias';
  mx.store.storeUser(user);
  const room = new Room('!room:test', mx, userId);
  const other = new Room('!other:test', mx, userId);
  const rename = (displayname?: string) =>
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.member',
        state_key: userId,
        room_id: room.roomId,
        content: { membership: 'join', displayname },
      }),
    ]);
  assert.equal(getNotificationDisplayName(mx, room), 'GlobalAlias');
  rename('ChannelAlias');
  assert.equal(getNotificationDisplayName(mx, room), 'ChannelAlias');
  assert.equal(getNotificationDisplayName(mx, other), 'GlobalAlias');
  rename('RenamedAlias');
  assert.equal(getNotificationDisplayName(mx, room), 'RenamedAlias');
  rename('');
  assert.equal(getNotificationDisplayName(mx, room), 'GlobalAlias');
  rename(userId);
  assert.equal(getNotificationDisplayName(mx, room), 'GlobalAlias');
});
