import assert from 'node:assert/strict';
import test from 'node:test';
import { nameWithUnread, unreadWords } from './unreadWords';

test('a count says what it counts', () => {
  assert.equal(unreadWords({ total: 3, highlight: 0 }), '3 unread messages');
  assert.equal(unreadWords({ total: 1, highlight: 0 }), '1 unread message');
  assert.equal(unreadWords({ total: 2, highlight: 2 }), '2 mentions');
  assert.equal(unreadWords({ total: 1, highlight: 1 }), '1 mention');
  assert.equal(unreadWords({ total: 4, highlight: 1 }), '4 unread messages, 1 mention');
  // A mention the room's rules do not count.
  assert.equal(unreadWords({ total: 0, highlight: 1 }), '1 mention');
});

test('invites are not told as mentions', () => {
  assert.equal(unreadWords({ total: 1, highlight: 1, invites: 1 }), '1 invite');
  assert.equal(
    unreadWords({ total: 6, highlight: 3, invites: 2 }),
    '4 unread messages, 1 mention, 2 invites'
  );
});

test('a mark without a number says that something is unread', () => {
  assert.equal(unreadWords({ total: 0, highlight: 0 }), 'unread');
  assert.equal(unreadWords(undefined), undefined);
});

test('the words stand after the name', () => {
  assert.equal(nameWithUnread('Garden', { total: 2, highlight: 0 }), 'Garden, 2 unread messages');
  assert.equal(nameWithUnread('Garden', { total: 0, highlight: 0 }), 'Garden, unread');
  assert.equal(nameWithUnread('Garden', undefined), 'Garden');
});
