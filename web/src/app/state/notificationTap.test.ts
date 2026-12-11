import test from 'node:test';
import assert from 'node:assert/strict';
import { tapDestination } from './notificationTap';

test('a tap opens the room at the event, the invitations, or the account', () => {
  assert.deepEqual(
    tapDestination({
      account: '@ana:example.org',
      opens: 'room',
      roomId: '!hike:example.org',
      eventId: '$e1',
    }),
    { kind: 'room', roomId: '!hike:example.org', eventId: '$e1' }
  );
  assert.deepEqual(tapDestination({ account: '@ana:example.org', opens: 'invites' }), {
    kind: 'invites',
  });
  // Over whatever the account shows.
  assert.deepEqual(tapDestination({ account: '@ana:example.org', opens: 'verification' }), {
    kind: 'home',
  });
  // The account's group of notifications, or a room tap without its room.
  assert.deepEqual(tapDestination({ account: '@ana:example.org', opens: 'account' }), {
    kind: 'home',
  });
  assert.deepEqual(tapDestination({ account: '@ana:example.org', opens: 'room' }), {
    kind: 'home',
  });
});
