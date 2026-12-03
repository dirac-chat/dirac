import assert from 'node:assert/strict';
import { test } from 'node:test';
import { announceSessionLeft, onSessionLeft, sessionLeftText } from './sessionLeft';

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

test('a session left before anyone listened is told to the first listener, once', () => {
  announceSessionLeft({ account: '@a:example.org', userId: '@a:example.org', neverReached: true });
  const heard: string[] = [];
  const stop = onSessionLeft((left) => heard.push(left.userId ?? ''));
  assert.deepEqual(heard, ['@a:example.org']);
  announceSessionLeft({ account: '@b:example.org', userId: '@b:example.org' });
  assert.deepEqual(heard, ['@a:example.org', '@b:example.org']);
  stop();
  const later: string[] = [];
  onSessionLeft((left) => later.push(left.userId ?? ''))();
  assert.deepEqual(later, [], 'told once');
});
