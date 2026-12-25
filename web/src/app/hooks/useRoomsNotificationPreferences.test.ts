import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RoomToUnread } from '../../types/matrix/room';
import {
  aggregateNotificationUnread,
  getRoomNotificationMode,
  unreadOfSpaces,
} from './useRoomsNotificationPreferences';

const counts: RoomToUnread = new Map([
  ['!a', { total: 2, highlight: 1, from: null }],
  ['!b', { total: 3, highlight: 0, from: null }],
  ['!own', { total: 5, highlight: 0, from: null, local: true }],
  ['!dot', { total: 0, highlight: 0, from: null }],
  ['!one', { total: 5, highlight: 1, from: new Set(['!a', '!b']) }],
  ['!two', { total: 2, highlight: 1, from: new Set(['!a']) }],
]);

test('rooms are summed up, without those that count for themselves only', () => {
  assert.deepEqual(aggregateNotificationUnread(['!a', '!b', '!own', '!read'], counts), {
    total: 5,
    highlight: 1,
    from: new Set(['!a', '!b']),
  });
  assert.equal(aggregateNotificationUnread(['!own', '!read'], counts), undefined);
});

test('a room with a dot alone still makes its list unread', () => {
  assert.deepEqual(aggregateNotificationUnread(['!dot'], counts), {
    total: 0,
    highlight: 0,
    from: new Set(['!dot']),
  });
});

test('a room in two spaces counts once', () => {
  assert.equal(unreadOfSpaces(['!one', '!two'], counts)?.total, 5);
  assert.equal(unreadOfSpaces([], counts), undefined);
});

test('a muted room is muted, whatever else is set for it', () => {
  const preferences = {
    '!a': { muted: true, regularMessages: 'notify_loud' as const },
    '!b': { regularMessages: 'ignore' as const },
  };
  assert.equal(getRoomNotificationMode(preferences, '!a'), 'muted');
  assert.equal(getRoomNotificationMode(preferences, '!b'), 'ignore');
  assert.equal(getRoomNotificationMode(preferences, '!c'), 'default');
});
