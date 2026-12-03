import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionLeftText } from './sessionLeft';

test('a session that is tried again says so', () => {
  const text = sessionLeftText({ account: 'a', userId: '@me:example.org' });
  assert.match(text, /^@me:example.org was removed/);
  assert.match(text, /tries again each time it starts/);
});

test('a session this device can never end says why, and that it is not tried again', () => {
  const text = sessionLeftText({ account: 'a', neverReached: true });
  assert.match(text, /^The account was removed/);
  assert.match(text, /does not use a secure connection/);
  assert.match(text, /will not try again/);
  assert.doesNotMatch(text, /tries again/);
});
