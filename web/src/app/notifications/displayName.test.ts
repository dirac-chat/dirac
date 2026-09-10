import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, MatrixEvent, Room, User, RoomStateEvent, UserEvent } from 'matrix-js-sdk';
import { getNotificationDisplayName, subscribeNotificationDisplayName } from './displayName';

test('many mounted highlights share subscriptions and release them on unmount', () => {
  const mx = createClient({ baseUrl: 'https://example.invalid', userId: '@me:test' });
  const room = new Room('!room:test', mx, '@me:test');
  const roomBefore = room.listenerCount(RoomStateEvent.Members);
  const userBefore = mx.listenerCount(UserEvent.DisplayName);
  let updates = 0;
  const stops = Array.from({ length: 100 }, () =>
    subscribeNotificationDisplayName(mx, room, () => {
      updates += 1;
    })
  );
  assert.equal(room.listenerCount(RoomStateEvent.Members), roomBefore + 1);
  assert.equal(mx.listenerCount(UserEvent.DisplayName), userBefore + 1);
  mx.emit(UserEvent.DisplayName, new MatrixEvent({}), new User('@me:test'));
  assert.equal(updates, 100);
  stops.slice(0, 99).forEach((stop) => stop());
  assert.equal(mx.listenerCount(UserEvent.DisplayName), userBefore + 1);
  stops[99]();
  assert.equal(room.listenerCount(RoomStateEvent.Members), roomBefore);
  assert.equal(mx.listenerCount(UserEvent.DisplayName), userBefore);
});

test('display-name observers follow state replacement after a limited timeline sync', () => {
  const mx = createClient({ baseUrl: 'https://example.invalid', userId: '@me:test' });
  const room = new Room('!room:test', mx, '@me:test', { timelineSupport: true });
  const rename = (displayname: string) =>
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.member',
        state_key: '@me:test',
        room_id: room.roomId,
        content: { membership: 'join', displayname },
      }),
    ]);
  rename('FirstAlias');
  const seen: Array<string | undefined> = [];
  const stop = subscribeNotificationDisplayName(mx, room, () => {
    seen.push(getNotificationDisplayName(mx, room));
  });
  const oldState = room.currentState;
  room.resetLiveTimeline('back', 'forward');
  assert.notEqual(room.currentState, oldState);
  rename('SecondAlias');
  assert.equal(seen[seen.length - 1], 'SecondAlias');
  stop();
  const count = seen.length;
  rename('ThirdAlias');
  assert.equal(seen.length, count);
});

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
